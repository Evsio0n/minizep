import { createHash } from 'node:crypto';
import { MemoryGraphStore, type GraphStore, type GroupData } from '../store/memory-store.js';
import type {
  Embedder,
  ExtractedEntity,
  ExtractedFact,
  ExtractedInvalidation,
  ExtractionResult,
  KnownEntity,
  KnownFact,
  LLMCallContext,
  LLMProvider,
} from '../provider/interfaces.js';
import type { EntityEdge, EntityNode, EpisodicNode, SourceRef } from '../model/types.js';
import { isFactActive, uuid } from '../model/types.js';
import { KeyedMutex } from '../util/mutex.js';
import { contentHash, idempotencyKey } from '../util/hash.js';
import { cosineSimilarity } from '../search/retrieval.js';

/** What one ingestion actually changed — surfaced to callers (CLI, MCP tools). */
export interface IngestResult {
  episode: EpisodicNode;
  /** 'duplicate': an identical episode had already been processed; nothing ran */
  status: 'processed' | 'failed' | 'duplicate';
  /** entities created or updated by this episode */
  entities: EntityNode[];
  /** edges created (deduped repeats are not listed) */
  facts: EntityEdge[];
  /** facts refreshed because the same statement was repeated */
  reinforced: EntityEdge[];
  /**
   * known entities the extraction filed a longer mention under ("unified
   * KEEP" under "KEEP"): the writer is told, as they may be different things
   */
  resolved: { mention: string; name: string }[];
  /** existing facts closed by this episode (terminations / contradictions) */
  invalidated: EntityEdge[];
  /**
   * extracted candidates discarded: entities that are only a literal value
   * (an address, a number, a URL, a version) with no fact on them, and facts
   * and invalidations naming an entity that could not be resolved
   */
  dropped: { entities: number; facts: number; invalidations: number };
  /** true when processing failed and the episode was stored for retry */
  failed?: boolean;
  /** why processing failed (present when failed === true) */
  error?: string;
  /** true when this exact episode had already been ingested into this group */
  duplicate?: boolean;
}

/** One episode to ingest. */
export interface EpisodeInput {
  groupId: string;
  content: string;
  source?: EpisodicNode['source'];
  writer?: EpisodicNode['writer'];
  sourceDescription?: string;
  /** when it happened in the real world (default: now) */
  validAt?: Date;
  name?: string;
  /**
   * Caller-supplied idempotency key. Replaces the default key (normalised
   * content + UTC day of validAt): a resend with the same key is a duplicate
   * whatever its content or date.
   */
  idempotencyKey?: string;
  /** the authoritative record the note summarises (kept on the episode, never sent to the LLM) */
  sourceRef?: SourceRef;
}

/** What a manual invalidation should do to a fact. */
export interface InvalidateFactInput {
  /** the fact must belong to this group (otherwise it is reported as not found) */
  groupId: string;
  /** real-world instant the fact stopped being true (default now); ignored when retracting */
  at?: Date;
  /** why, kept on the fact for auditing */
  reason: string;
  /** the fact was never true: empty its window instead of ending it */
  retract?: boolean;
}

/** How a wrongly ended or retracted fact is reopened. */
export interface ReopenFactInput {
  /** the fact must belong to this group (otherwise it is reported as not found) */
  groupId: string;
  /** why the fact still holds, kept on both records for auditing */
  reason: string;
  /** real-world instant it did stop being true, if it did (default: still true) */
  invalidAt?: Date;
}

/** How an episode is forgotten. */
export interface ForgetEpisodeInput {
  /** the episode must belong to this group (otherwise it is reported as not found) */
  groupId: string;
  /** why, kept on the episode and on every fact it changes */
  reason: string;
}

/** What forgetting an episode changed. */
export interface ForgetResult {
  /** the episode, now 'forgotten' (its text is kept) */
  episode: EpisodicNode;
  /** facts it was the only evidence for: retracted, kept in history */
  retracted: EntityEdge[];
  /** facts with other evidence: it was taken off their evidence list */
  unlinked: EntityEdge[];
  /**
   * facts it had closed: `fact` is the reopened copy, `previous` the closed
   * record, now retracted. A later value that still holds in a one-value slot
   * (see forgetEpisode) ends the copy where it begins.
   */
  reopened: { fact: EntityEdge; previous: EntityEdge }[];
  /**
   * facts it had closed that stay closed: a value other episodes still
   * support takes over at or before the end it gave them (another episode
   * states the same change); left for the caller to check (reopen_fact)
   */
  stillClosed: EntityEdge[];
  /**
   * facts closed without a closedByEpisode marker (by a build before it
   * existed) at the moment this episode's facts were written: probably closed
   * by it, left as they are for the caller to check (reopen_fact)
   */
  unmarked: EntityEdge[];
  /** entities whose summary it wrote last: the summary it replaced is back */
  summaries: EntityNode[];
  /** entities it created that are left with no fact and no summary (they are kept) */
  orphaned: EntityNode[];
}

type PreparedExtraction = { ok: true; value: ExtractionResult } | { ok: false; error: unknown };

/** Which failed episodes retryFailed takes. */
export interface RetryOptions {
  /** only episodes tried fewer times than this (default: every failed one) */
  maxAttempts?: number;
  /** at most this many, oldest first (default: all) */
  limit?: number;
  /**
   * Leave the episodes of a group alone when this says so. Asked again before
   * each episode: a write may come in for its group while another is retried.
   */
  skipGroup?: (groupId: string) => boolean;
  /**
   * Background work (the retry sweep): an episode being retried gives way to
   * anything else that wants its group's lock, a write above all. Its LLM
   * calls are aborted, it stays failed as it was (the attempt is not
   * counted), and the group's other episodes are left for a later pass.
   */
  background?: boolean;
}

/** Why a background retry stopped: other work wanted its group (see RetryOptions.background). */
class CancelledError extends Error {}

/**
 * Where the processing of an episode is, in the order the stages come:
 * waiting for the group's lock, the extraction call, embedding the new names
 * and facts, resolving each fact against the graph (the contradiction judge),
 * the writes.
 */
export type IngestStage = 'waiting_for_group_lock' | 'extracting' | 'embedding' | 'judging' | 'writing';

export interface IngestProgress {
  stage: IngestStage;
  /** e.g. "LLM attempt 2, max_tokens=16000" while extracting, "3/7 facts" while judging */
  detail?: string;
}

/** How processEpisode runs for a job (see MemoryService.enqueue). */
export interface ProcessOptions {
  /**
   * Cancels the processing: while it waits for the group's lock it gives up
   * its place at once; once it runs, its LLM request is aborted and it starts
   * no other call and no write (writes already under way finish: they are
   * one transaction). Either way it throws the signal's reason and leaves the
   * episode as it was.
   */
  signal?: AbortSignal;
  /** told each stage as it begins, and each LLM request (in memory only, for display) */
  onProgress?: (p: IngestProgress) => void;
  /** what work waiting for the group's lock is told holds it meanwhile (see lockHolder), e.g. "job 1a2b3c4d" */
  holder?: string;
}

/** A manual invalidation, reopen or forget that cannot be applied, with why. */
export class InvalidationError extends Error {
  constructor(
    message: string,
    readonly code: 'not_found' | 'conflict',
  ) {
    super(message);
  }
}

export interface IngestOptions {
  /**
   * Skip an episode already processed in the same group (default true).
   * The key is the normalised content plus the UTC day of validAt (or the
   * explicit idempotencyKey), so re-sending the same note is a no-op while the
   * same sentence on another day is a new episode.
   */
  idempotent?: boolean;
}

/** same endpoints + relation and fact texts at least this similar: one fact */
const PARAPHRASE_COSINE = 0.92;
/** one reply, same source and target, other relation, same dates, fact texts at least this similar: one fact */
const REPEAT_COSINE = 0.95;
/** known entities sent to the LLM beyond the ones named in the text */
const MAX_RANKED_ENTITIES = 50;
/** entities named in the text that are sent to the LLM */
const MAX_MENTIONED_ENTITIES = 200;
/** active relationships sent to the LLM, and the entities they are read from */
const MAX_KNOWN_FACTS = 50;
const MAX_FACT_ENTITIES = 30;
/** how much of a long episode is embedded to rank known entities */
const RANKING_TEXT_CHARS = 2000;

/**
 * Ingestion pipeline, mirroring Graphiti's add_episode():
 *   1. persist the episode as 'pending' (L0 provenance)
 *   2. LLM extraction of candidate entities, facts and invalidations, with the
 *      episode's validAt as the reference time for relative dates
 *   3. node resolution: dedupe against existing entities by name; a literal
 *      value (an address, a number) that no fact uses is not an entity
 *   4. every embedding (entity names + facts) is computed
 *   5. edge resolution, still in memory:
 *        a. paraphrase dedupe: within the reply (one statement with the same
 *           dates under several relations), then against the graph,
 *           including out-of-order (older) episodes
 *        b. contradiction detection -> temporal supersede
 *           (old fact gets invalidAt/expiredAt, NEVER deleted)
 *        c. explicit invalidations -> close the named relation, no new edge
 *   6. only then is anything written, and the episode marked 'processed'
 *
 * Production guarantees:
 *   - serialised per group: calls for the same group run one at a time, so
 *     graph mutations never interleave across await points; different groups
 *     ingest concurrently
 *   - idempotent: the same episode in the same group is processed once
 *   - failure-isolated: ANY error after the episode is saved (LLM, embeddings,
 *     store) marks it 'failed' with the reason; nothing is written before the
 *     last fallible step, and a failed or pending episode is retried in place
 */
export class IngestPipeline {
  /** held while an episode is processed (seconds: LLM + embeddings) */
  private readonly locks = new KeyedMutex();
  /**
   * held only while an episode is looked up and saved, so an async add does not
   * wait behind an extraction that is running for the same group
   */
  private readonly saveLocks = new KeyedMutex();
  /** per group, the background retry holding or waiting for its lock (see RetryOptions.background) */
  private readonly yielding = new Map<string, AbortController>();
  /** per group, what holds its lock now (see lockHolder) */
  private readonly holders = new Map<string, string>();
  /**
   * episodes being processed right now (see cancelEpisode): claimed under the
   * save lock, together with the read the processing starts from
   */
  private readonly processing = new Set<string>();

  constructor(
    private store: GraphStore,
    private llm: LLMProvider,
    private embedder: Embedder,
    private replay = false,
  ) {}

  /** HTTP servers can recheck the original credential on recovery and before committing. */
  authorizeWriter?: (episode: EpisodicNode) => Promise<boolean>;

  async withTransferLocks(from:string,to:string,run:(store:GraphStore)=>Promise<void>) {
    const [a,b]=[from,to].sort();
    if(a===b) throw new Error('same project');
    const inside=async (store:GraphStore)=>{
      await store.lockTransfer?.();
      await run(store);
    };
    return this.exclusive(a,'project transfer',()=>this.exclusive(b,'project transfer',()=>
      this.saveLocks.run(a,()=>this.saveLocks.run(b,()=>this.store.transaction
        ? this.store.transaction(inside) : inside(this.store)))));
  }

  /** Use the existing temporal withdrawal logic on a private copy before pruning.
   * Surviving evidence, unrelated manual corrections and UUIDs remain intact.
   * This path never calls a provider. */
  async subtract(group: string, data: GroupData, retained: EpisodicNode[]): Promise<GroupData> {
    if (!retained.length) return { episodes: [], entities: [], facts: [] };
    const keep = new Set(retained.map(e => e.uuid));
    const removed = data.episodes.filter(e => !keep.has(e.uuid)).sort((a,b)=> +b.createdAt - +a.createdAt);
    const gone = new Set(removed.map(e=>e.uuid));
    const shadow = new MemoryGraphStore();
    shadow.loadJSON(JSON.stringify(data));
    const pipeline = new IngestPipeline(shadow, this.llm, this.embedder);
    for (const note of removed) {
      if (note.status !== 'forgotten') await pipeline.forgetEpisode(note.uuid, {groupId:group, reason:'removed'});
    }
    const closedByRemoved = new Set(data.facts.filter(f=>gone.has(String(f.attributes.closedByEpisode))).map(f=>f.uuid));
    const facts = (await shadow.getFacts(group)).filter(f =>
      !f.episodes.length || f.episodes.some(id => keep.has(id)));
    const liveIds = new Set(facts.map(f=>f.uuid));
    const linked = new Set<string>();
    const affected = new Set<string>();
    for (const f of data.facts) if (f.episodes.some(id=>gone.has(id))) {
      affected.add(f.sourceNodeUuid);
      affected.add(f.targetNodeUuid);
    }
    for (const f of facts) {
      f.episodes = f.episodes.filter(id=>keep.has(id));
      linked.add(f.sourceNodeUuid);
      linked.add(f.targetNodeUuid);
      const a = f.attributes;
      if (closedByRemoved.has(f.uuid)) {
        delete a.closedBy;
        delete a.previousReason;
      }
      if (gone.has(String(a.closedByEpisode))) {
        delete a.closedByEpisode;
        delete a.invalidatedBy;
        delete a.previousReason;
        delete a.previousEnd;
      }
      for (const field of ['reopenedFrom','reopenedAs']) {
        if (a[field] && !liveIds.has(String(a[field]))) delete a[field];
      }
      // A removed correction can appear in the reason for a superseded revision.
      for (const field of ['reopenReason','invalidatedBy','closedBy','previousReason']) {
        if (typeof a[field]==='string' && removed.some(e=>String(a[field]).includes(e.uuid.slice(0,8))))
          delete a[field];
      }
    }
    const original = new Map(data.entities.map(e=>[e.uuid,e]));
    const entities = (await shadow.getEntities(group)).filter(n=>{
      const old = original.get(n.uuid)!.attributes;
      const created = gone.has(String(old.createdByEpisode));
      const summarized = gone.has(String(old.summaryByEpisode));
      if (created) delete n.attributes.createdByEpisode;
      if (summarized) {
        // An unversioned previous summary cannot establish independent evidence.
        n.summary = '';
        delete n.attributes.summaryByEpisode;
      }
      if (created || summarized || affected.has(n.uuid)) delete n.attributes.previousSummary;
      return linked.has(n.uuid) || !!n.summary.trim() || !(created || summarized || affected.has(n.uuid));
    });
    return {episodes:retained,entities,facts};
  }

  /** Only selected originals enter the target's extraction context. No source
   * summaries, manual notes or unrelated evidence are sent to the new group. */
  async mergeSelected(group: string, existing: GroupData, selected: EpisodicNode[]): Promise<GroupData> {
    const shadow = new MemoryGraphStore();
    shadow.loadJSON(JSON.stringify(existing));
    const pipeline = new IngestPipeline(shadow, this.llm, this.embedder);
    for (const note of [...selected].sort((a,b)=>+a.createdAt- +b.createdAt || a.uuid.localeCompare(b.uuid))) {
      const moved = {...note,groupId:group};
      await shadow.addEpisode({...moved, status:'pending',attempts:0});
      const result = await pipeline.processEpisode(note.uuid);
      if (result.status !== 'processed') throw new Error('target extraction failed; both projects unchanged');
      await shadow.addEpisode(moved);
    }
    return {episodes:await shadow.getEpisodes(group),entities:await shadow.getEntities(group),facts:await shadow.getFacts(group)};
  }

  async replaceAfterDeletion(group: string, prepare: (data: GroupData) => Promise<EpisodicNode[]>, verify: () => Promise<void>) {
    return this.exclusive(group, 'project cleanup', () => this.saveLocks.run(group, async () => {
      const read = async (store:GraphStore) => ({
        episodes: await store.getEpisodes(group),
        entities: await store.getEntities(group),
        facts: await store.getFacts(group),
      });
      const original = await read(this.store);
      const next = await this.subtract(group, original, await prepare(original));
      const commit = async (store: GraphStore) => {
        if (!store.replaceGroup) throw new Error('store does not support cleanup');
        await store.lockTransfer?.();
        await prepare(await read(store));
        await verify();
        await store.replaceGroup(group,next);
      };
      if (this.store.transaction) await this.store.transaction(commit);
      else await commit(this.store);
    }));
  }

  /** Save + process, as one serialised step for the group. */
  async addEpisode(input: EpisodeInput, options: IngestOptions = {}): Promise<IngestResult> {
    return this.exclusive(input.groupId, 'a synchronous add_memory', async () => {
      const { episode, duplicate } = await this.saveLocks.run(input.groupId, async () => {
        const saved = await this.saveLocked(input, options);
        if (!saved.duplicate) this.processing.add(saved.episode.uuid);
        return saved;
      });
      if (duplicate) return duplicateResult(episode);
      try {
        return await this.processLocked(episode);
      } finally {
        this.processing.delete(episode.uuid);
      }
    });
  }

  /**
   * Persist the episode as 'pending' without processing it, so the raw text
   * is durable before any slow or fallible work starts (async ingestion).
   * When idempotent, an already-processed episode with the same key is
   * returned as a duplicate, and a failed or pending one is reused in place.
   */
  async saveEpisode(
    input: EpisodeInput,
    options: IngestOptions = {},
  ): Promise<{ episode: EpisodicNode; duplicate: boolean }> {
    return this.saveLocks.run(input.groupId, () => this.saveLocked(input, options));
  }

  /**
   * Process a saved episode (a no-op 'duplicate' when it is already processed,
   * or was forgotten before it was: the result's episode says which).
   */
  async processEpisode(episodeUuid: string, options: ProcessOptions = {}): Promise<IngestResult> {
    const { signal, onProgress } = options;
    const saved = await this.store.getEpisode(episodeUuid);
    if (!saved) throw new Error(`episode ${episodeUuid} not found`);
    onProgress?.({ stage: 'waiting_for_group_lock' });
    const holder = options.holder ?? `the processing of episode ${episodeUuid.slice(0, 8)}`;
    return this.exclusive(saved.groupId, holder, () => this.processSaved(saved, signal, onProgress), signal);
  }

  /** Only ever executed while holding the group's lock. */
  private async processSaved(
    saved: EpisodicNode,
    signal?: AbortSignal,
    onProgress?: ProcessOptions['onProgress'],
    prepared?: PreparedExtraction,
  ): Promise<IngestResult> {
    try {
      // re-read under the lock: another caller may have processed it meanwhile.
      // Claimed in the same save-lock turn, so a cancel (cancelEpisode) either
      // forgets it before this read or finds it claimed, never in between
      const episode = await this.saveLocks.run(saved.groupId, async () => {
        this.processing.add(saved.uuid);
        const current = await this.store.getEpisode(saved.uuid);
        if (!current || current.groupId !== saved.groupId) throw new Error('episode was removed or moved');
        return current;
      });
      return isProcessed(episode) || episode.status === 'forgotten'
        ? duplicateResult(episode)
        : await this.processLocked(episode, signal, onProgress, prepared);
    } finally {
      this.processing.delete(saved.uuid);
    }
  }

  /**
   * What holds the group's lock now, as its caller named it (a job, the
   * background retry of an episode, a correction), for a job waiting on it;
   * undefined when nothing does.
   */
  lockHolder(groupId: string): string | undefined {
    return this.holders.get(groupId);
  }

  /**
   * Run `fn` under the group's lock, ahead of a background retry of the group:
   * that one is cancelled (see RetryOptions.background), also while it still
   * waits for the lock, so a write never waits for its LLM calls.
   */
  private exclusive<T>(groupId: string, holder: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.yielding.get(groupId)?.abort(new CancelledError(`gave way to other work on group ${groupId}`));
    return this.locked(groupId, holder, fn, signal);
  }

  /**
   * Run `fn` under the group's lock, which `holder` then holds (see
   * lockHolder). `signal` aborted while `fn` still waits for the lock gives
   * up its place at once with the signal's reason, and `fn` never runs.
   */
  private locked<T>(groupId: string, holder: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let entered = false;
    const run = this.locks.run(groupId, async () => {
      signal?.throwIfAborted();
      entered = true;
      this.holders.set(groupId, holder);
      try {
        return await fn();
      } finally {
        this.holders.delete(groupId);
      }
    });
    if (!signal) return run;
    return new Promise<T>((resolve, reject) => {
      const giveUp = () => {
        if (!entered) reject(signal.reason);
      };
      signal.addEventListener('abort', giveUp, { once: true });
      run.then(resolve, reject).finally(() => signal.removeEventListener('abort', giveUp));
    });
  }

  /**
   * Retry one failed episode as background work (see RetryOptions.background):
   * 'cancelled' when something else wanted the group meanwhile.
   */
  private async retryInBackground(ep: EpisodicNode): Promise<IngestResult | 'cancelled'> {
    const ctl = new AbortController();
    this.yielding.set(ep.groupId, ctl);
    try {
      const holder = `the background retry of episode ${ep.uuid.slice(0, 8)}`;
      return await this.locked(ep.groupId, holder, () => this.processSaved(ep, ctl.signal), ctl.signal);
    } catch (err) {
      if (err === ctl.signal.reason) return 'cancelled';
      throw err;
    } finally {
      if (this.yielding.get(ep.groupId) === ctl) this.yielding.delete(ep.groupId);
    }
  }

  /** Cancel the background retries in progress (at shutdown: they stay failed, for the next start). */
  cancelBackground(): void {
    for (const ctl of this.yielding.values()) ctl.abort(new CancelledError('shutting down'));
  }

  /**
   * Re-process episodes whose processing previously failed, in place, oldest
   * first.
   *
   * Failed episodes hold raw text that was never turned into graph facts; this
   * is the recovery path for an LLM or embedding outage. A failed retry keeps
   * the same record with a fresh error. Every retry counts as an attempt; the
   * background retry passes `maxAttempts` and `limit` to leave the episodes
   * that keep failing alone and to take a few at a time, and `skipGroup` and
   * `background` to stay out of the way of a user's write.
   */
  async retryFailed(
    groupId?: string,
    options: RetryOptions = {},
  ): Promise<{ retried: number; succeeded: number; stillFailing: number }> {
    const skip = (ep: EpisodicNode) => options.skipGroup?.(ep.groupId) === true;
    const failed = (await this.store.getEpisodes(groupId))
      .filter((e) => e.status === 'failed' && (e.attempts ?? 0) < (options.maxAttempts ?? Infinity) && !skip(e))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, options.limit ?? Infinity);
    let retried = 0;
    let succeeded = 0;
    let stillFailing = 0;
    // Manual backlogs can opt into bounded lookahead within one group.
    // Each window sees the same initial context. Resolution, invalidations and
    // writes still see all preceding commits. Background cancellation stays serial.
    const width = Number(process.env.MINIZEP_RETRY_EXTRACT_CONCURRENCY ?? 1);
    if (groupId && !options.background && !options.skipGroup &&
        Number.isInteger(width) && width >= 2 && width <= 4) {
      for (let i = 0; i < failed.length; i += width) {
        const batch = failed.slice(i, i + width);
        await this.exclusive(groupId, 'retry_failed extraction batch', async () => {
          const ready = await Promise.all(batch.map(async (ep) => {
            const current = await this.store.getEpisode(ep.uuid);
            if (current?.status !== 'failed' || current.groupId !== groupId ||
                current.attempts !== ep.attempts) return;
            const run = new EpisodeRun(this.store, this.llm, this.embedder, current);
            try {
              if (current.writer && this.authorizeWriter && !(await this.authorizeWriter(current)))
                throw new Error('original writer no longer authorized');
              return { current, extraction: { ok: true as const, value: await run.extract() } };
            } catch (error) {
              return { current, extraction: { ok: false as const, error } };
            }
          }));
          for (const item of ready) {
            if (!item) continue;
            const res = await this.processSaved(item.current, undefined, undefined, item.extraction);
            if (res.duplicate) continue;
            retried++;
            if (res.status === 'failed') stillFailing++;
            else succeeded++;
          }
        });
      }
      return { retried, succeeded, stillFailing };
    }
    // the groups a retry gave way in: their other episodes wait for a later pass
    const yielded = new Set<string>();
    for (const ep of failed) {
      if (skip(ep) || yielded.has(ep.groupId)) continue;
      const res = options.background
        ? await this.retryInBackground(ep)
        : await this.processEpisode(ep.uuid, { holder: `retry_failed of episode ${ep.uuid.slice(0, 8)}` });
      if (res === 'cancelled') {
        yielded.add(ep.groupId);
        continue;
      }
      retried++;
      if (res.status === 'failed') stillFailing++;
      else succeeded++;
    }
    return { retried, succeeded, stillFailing };
  }

  /**
   * Episodes saved but never processed (e.g. the process died with work
   * queued). Servers re-enqueue these at startup; oldest first.
   */
  async recoverPending(groupId?: string): Promise<EpisodicNode[]> {
    return (await this.store.getEpisodes(groupId))
      .filter((e) => e.status === 'pending')
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  /**
   * Close a fact by hand (an operator or agent correcting the graph), under
   * the group's lock so a concurrent episode cannot write back a stale copy.
   *
   * Ending sets invalidAt to `at`, which must fall inside the fact's window.
   * Retracting empties the window (invalidAt = validAt, or no valid-time end
   * at all when the start is unknown): the fact was never true. Either way
   * expiredAt records when the system learned it, so as_of queries still show
   * what was believed before.
   */
  async invalidateFact(factUuid: string, input: InvalidateFactInput): Promise<EntityEdge> {
    return this.exclusive(input.groupId, `invalidate_fact of fact ${factUuid.slice(0, 8)}`, async () => {
      const found = await this.store.getFact(factUuid);
      if (!found || found.groupId !== input.groupId) throw new InvalidationError('fact not found', 'not_found');
      if (isRetracted(found)) throw new InvalidationError('fact is already retracted', 'conflict');
      const f: EntityEdge = { ...found, attributes: withoutEpisodeClosure(found.attributes) };
      const now = new Date();

      if (input.retract) {
        f.invalidAt = f.validAt;
        f.attributes.retracted = true;
      } else {
        const at = input.at ?? now;
        // an end in the past is history: moving it would rewrite what as_of
        // queries report was known (one row per fact); retract to correct it
        if (f.invalidAt && (f.invalidAt <= at || f.invalidAt <= now)) {
          throw new InvalidationError(
            `fact already ended at ${f.invalidAt.toISOString()} (retract it to correct the record)`,
            'conflict',
          );
        }
        if (f.validAt && at <= f.validAt) {
          throw new InvalidationError(
            `fact started at ${f.validAt.toISOString()}, it cannot end at or before that (retract it instead)`,
            'conflict',
          );
        }
        f.invalidAt = at;
      }
      f.expiredAt = now;
      f.attributes.invalidatedBy = input.reason.slice(0, 120);
      await this.store.updateFact(f);
      return f;
    });
  }

  /**
   * Undo a wrong end or retraction (an ingestion that closed a fact that is
   * still true), under the group's lock.
   *
   * One row holds one belief, so the wrongly closed row is not edited back:
   * it is retracted (empty window, expiredAt now; a row that is already
   * retracted keeps its retraction) and a corrected copy is inserted with the
   * same endpoints, relation, text, start, evidence and embedding, created
   * now, open or ending at `invalidAt`. as_of before now finds the old row and
   * not the copy, as_of from now on the copy and never the old row. As with
   * any retraction of an ended fact, an as_of between the wrong end and the
   * reopen sees the old row without that end (one row cannot hold both the end
   * and its withdrawal); the end and its reason stay in the old row's
   * attributes (closedAt, closedBy).
   */
  async reopenFact(factUuid: string, input: ReopenFactInput): Promise<{ fact: EntityEdge; previous: EntityEdge }> {
    return this.exclusive(input.groupId, `reopen_fact of fact ${factUuid.slice(0, 8)}`, async () => {
      const found = await this.store.getFact(factUuid);
      if (!found || found.groupId !== input.groupId) throw new InvalidationError('fact not found', 'not_found');
      const reopenedAs = found.attributes?.reopenedAs;
      if (typeof reopenedAs === 'string') {
        throw new InvalidationError(`fact was already reopened as ${reopenedAs}`, 'conflict');
      }
      const now = new Date();
      const retracted = isRetracted(found);
      // an end still in the future counts too: a change "effective next
      // Monday" can supersede a fact that stays true
      if (!retracted && !found.invalidAt) {
        throw new InvalidationError('fact has no end and is not retracted: nothing to reopen', 'conflict');
      }
      if (input.invalidAt && found.validAt && input.invalidAt <= found.validAt) {
        throw new InvalidationError(
          `fact started at ${found.validAt.toISOString()}, it cannot end at or before that`,
          'conflict',
        );
      }

      const { fact: copy, previous } = reopened(found, input.reason, input.invalidAt, now);
      const commit = async (store: GraphStore) => {
        await store.updateFact(previous);
        await store.addFact(copy);
      };
      if (this.store.transaction) await this.store.transaction(commit);
      else await commit(this.store);
      return { fact: copy, previous };
    });
  }

  /**
   * Take back what one episode contributed, under both of the group's locks
   * (no episode is processed, and none of the same text saved, meanwhile):
   *   - a fact it was the only evidence for is retracted, as invalidateFact
   *     with retract does (as_of before now still finds it); one that another
   *     episode outdated too, so forgetting that episode does not reopen it;
   *   - a fact with other evidence only loses it from its evidence list;
   *   - a fact it closed (attributes.closedByEpisode) is reopened, as
   *     reopenFact does: its end before the episode, if it had one, comes
   *     back, unless another value of a one-value slot that still holds
   *     begins earlier (see nextValue): the copy ends there, and when that
   *     value begins at or before the end the episode gave, the fact stays
   *     closed (`stillClosed`). A fact it outdated (an empty window, see
   *     EpisodeRun.outdate) is reopened the same way, and stays closed while
   *     such a value holds where it was recorded to start;
   *   - a summary it wrote last (attributes.summaryByEpisode) is put back to
   *     the one it replaced; the entities it created that are left with no
   *     fact and no summary are reported (`orphaned`), not deleted;
   *   - the episode becomes 'forgotten' and keeps its text; the same text sent
   *     again later is a new episode, processed afresh.
   * Labels, and a summary another episode rewrote since, are left as they
   * are. Closures written before the marker existed are only reported
   * (`unmarked`). A pending or failed episode can be forgotten too: it is
   * then never processed.
   */
  async forgetEpisode(episodeUuid: string, input: ForgetEpisodeInput): Promise<ForgetResult> {
    return this.exclusive(input.groupId, `forget_episode of episode ${episodeUuid.slice(0, 8)}`, () =>
      this.saveLocks.run(input.groupId, async () => {
        const found = await this.store.getEpisode(episodeUuid);
        if (!found || found.groupId !== input.groupId) throw new InvalidationError('episode not found', 'not_found');
        if (found.status === 'forgotten') throw new InvalidationError('episode is already forgotten', 'conflict');
        const id = found.uuid;
        const now = new Date();
        const reason = input.reason.slice(0, 120);
        const why = `forgotten episode ${id.slice(0, 8)}: ${reason}`.slice(0, 120);
        const facts = await this.store.getFacts(input.groupId);
        // the instants this episode's run wrote its new facts: a closure the run
        // made carries the same instant as its expiredAt
        const written = new Set(
          facts.filter((f) => f.episodes[0] === id && !f.attributes?.reopenedFrom).map((f) => f.createdAt.getTime()),
        );

        // the facts it was the only evidence for, which are retracted below
        const onlyHere = (f: EntityEdge) => f.episodes.length > 0 && f.episodes.every((e) => e === id);

        const result: ForgetResult = {
          episode: found,
          retracted: [],
          unlinked: [],
          reopened: [],
          stillClosed: [],
          unmarked: [],
          summaries: [],
          orphaned: [],
        };
        for (const f of facts) {
          const cited = f.episodes.includes(id);
          const others = f.episodes.filter((e) => e !== id);
          // (an outdated fact is closed with an empty window, see EpisodeRun.outdate)
          const closed =
            !!f.invalidAt && (!isRetracted(f) || isOutdated(f)) && typeof f.attributes?.reopenedAs !== 'string';
          if (cited && others.length === 0) {
            // a retracted fact has nothing left to take back, except one another
            // episode outdated: that episode could still reopen it, with only
            // this forgotten one as evidence, so it loses that episode's marker
            const outdated = closed && isOutdated(f);
            if (isRetracted(f) && !outdated) continue;
            const { outdatedWhenWritten: _outdated, ...attributes } = withoutEpisodeClosure(f.attributes);
            result.retracted.push({
              ...f,
              invalidAt: f.validAt,
              // (an outdated fact has not been believed since it was outdated)
              expiredAt: outdated ? f.expiredAt : now,
              attributes: { ...attributes, retracted: true, invalidatedBy: why },
            });
            continue;
          }
          const kept = cited ? { ...f, episodes: others } : f;
          if (closed && f.attributes?.closedByEpisode === id) {
            const before = validDate(new Date(String(f.attributes.previousEnd ?? '')));
            // a value that still holds after this forget, later in the same
            // one-value slot, ends the fact where it begins
            const next = nextValue(f, facts, onlyHere);
            const end = earliest(before && (!f.validAt || before > f.validAt) ? before : undefined, next?.validAt);
            const replaced = isOutdated(f)
              ? // a value that still holds where the outdated fact was recorded to start
                otherValues(f, facts, onlyHere).some((g) => covers(g, f.validAt!))
              : !!next && !!end && !!f.invalidAt && end <= f.invalidAt;
            if (replaced) {
              // it takes over where the episode ended the fact (another
              // episode states the same change): the end stands on its own
              if (cited) result.unlinked.push(kept);
              result.stillClosed.push(kept);
              continue;
            }
            // an end its text did not state keeps its reason: the one it had
            // before the episode, or the value it now runs into
            const previousReason = f.attributes.previousReason;
            const endedBy =
              end && sameInstant(end, before) && typeof previousReason === 'string'
                ? previousReason
                : end && next && sameInstant(end, next.validAt)
                  ? `runs into ${next.uuid.slice(0, 8)}: ${next.fact}`
                  : undefined;
            const pair = reopened(kept, why, end, now, endedBy);
            // the closed record keeps the evidence it had
            result.reopened.push({ ...pair, previous: { ...pair.previous, episodes: f.episodes } });
            continue;
          }
          if (cited) result.unlinked.push(kept);
          if (closed && f.attributes?.closedByEpisode === undefined && written.has(f.expiredAt?.getTime() ?? NaN)) {
            result.unmarked.push(kept);
          }
        }

        // what it wrote into entities: the summary it replaced comes back, and
        // an entity it created with nothing left on it is reported
        const gone = new Set(result.retracted.map((f) => f.uuid));
        const used = new Set(
          facts
            .filter((f) => !isRetracted(f) && !gone.has(f.uuid))
            .flatMap((f) => [f.sourceNodeUuid, f.targetNodeUuid]),
        );
        for (const e of await this.store.getEntities(input.groupId)) {
          let node = e;
          if (e.attributes?.summaryByEpisode === id) {
            const { summaryByEpisode: _by, previousSummary, ...rest } = e.attributes;
            // (an entity it created had no summary before)
            const before = typeof previousSummary === 'string' ? previousSummary : '';
            if (before !== e.summary) {
              node = { ...e, summary: before, attributes: rest };
              result.summaries.push(node);
            }
          }
          if (e.attributes?.createdByEpisode === id && !node.summary && !used.has(e.uuid)) result.orphaned.push(node);
        }
        result.episode = { ...found, status: 'forgotten', error: reason };

        const commit = async (store: GraphStore) => {
          for (const f of [...result.retracted, ...result.unlinked]) await store.updateFact(f);
          for (const r of result.reopened) {
            await store.updateFact(r.previous);
            await store.addFact(r.fact);
          }
          for (const e of result.summaries) await store.upsertEntity(e);
          await store.addEpisode(result.episode);
        };
        if (this.store.transaction) await this.store.transaction(commit);
        else await commit(this.store);
        return result;
      }),
    );
  }

  /**
   * Mark an episode whose processing was cancelled before it wrote anything
   * (cancel_job) 'forgotten' with `reason`, so it is never processed. Under
   * the save lock only: it has nothing in the graph to take back, and a
   * cancel must not wait behind another episode's LLM calls. One already
   * forgotten is returned as it is; one processed, or being processed right
   * now (the same text was sent again), is left alone with a conflict.
   */
  async cancelEpisode(episodeUuid: string, input: ForgetEpisodeInput): Promise<EpisodicNode> {
    return this.saveLocks.run(input.groupId, async () => {
      const found = await this.store.getEpisode(episodeUuid);
      if (!found || found.groupId !== input.groupId) throw new InvalidationError('episode not found', 'not_found');
      if (found.status === 'forgotten') return found;
      const id = found.uuid.slice(0, 8);
      if (isProcessed(found) || this.processing.has(found.uuid)) {
        throw new InvalidationError(
          `episode ${id} was ${isProcessed(found) ? 'processed' : 'taken up'} by another write of the same text; ` +
            'forget_episode it if it is not wanted',
          'conflict',
        );
      }
      const episode: EpisodicNode = { ...found, status: 'forgotten', error: input.reason.slice(0, 120) };
      await this.store.addEpisode(episode);
      return episode;
    });
  }

  /** Only ever executed while holding the group's save lock. */
  private async saveLocked(
    input: EpisodeInput,
    options: IngestOptions,
  ): Promise<{ episode: EpisodicNode; duplicate: boolean }> {
    const now = new Date();
    const validAt = input.validAt ?? now;
    const key = idempotencyKey(input.content, validAt, input.idempotencyKey);

    if (options.idempotent !== false) {
      // a forgotten episode is kept for audit only: the same text again is new
      const matches = (await this.store.getEpisodes(input.groupId)).filter(
        (e) => e.status !== 'forgotten' && sameEpisode(e, key, input, validAt),
      );
      const done = matches.find(isProcessed);
      if (done) return { episode: done, duplicate: true };
      const unfinished = matches[0];
      if (unfinished) {
        // an earlier attempt failed or never ran: process that record again
        // instead of piling up a second copy of the same episode. A pending one
        // is returned untouched: it may be processing right now (saving does
        // not wait for that), and rewriting it could undo 'processed'.
        if (unfinished.status === 'failed') {
          unfinished.status = 'pending';
          unfinished.error = undefined;
          // a resend may add the record it comes from
          if (input.sourceRef) unfinished.sourceRef = input.sourceRef;
          await this.store.addEpisode(unfinished);
        }
        return { episode: unfinished, duplicate: false };
      }
    }

    const episode: EpisodicNode = {
      type: 'episode',
      uuid: uuid(),
      groupId: input.groupId,
      name: input.name ?? input.content.slice(0, 60),
      source: input.source ?? 'text',
      ...(input.writer && { writer: input.writer }),
      sourceDescription: input.sourceDescription ?? 'user input',
      content: input.content,
      validAt,
      createdAt: now,
      status: 'pending',
      contentHash: key,
      ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
    };
    await this.store.addEpisode(episode);
    return { episode, duplicate: false };
  }

  /**
   * Only ever executed while holding the group's lock, on an episode the
   * caller claimed (see processing). A cancelled run (`signal`: a background
   * retry giving way, see RetryOptions.background, or a cancelled job) throws
   * the signal's reason and leaves the episode as it was.
   */
  private async processLocked(
    episode: EpisodicNode,
    signal?: AbortSignal,
    onProgress?: ProcessOptions['onProgress'],
    prepared?: PreparedExtraction,
  ): Promise<IngestResult> {
    const attempts = episode.attempts;
    // counted when the attempt starts, stored with its outcome below
    episode.attempts = (attempts ?? 0) + 1;
    try {
      signal?.throwIfAborted();
      // the 'processed' mark commits with the graph writes: a retry must never
      // find half an episode already in the graph
      const verify = async () => {
        if (episode.writer && this.authorizeWriter && !(await this.authorizeWriter(episode))) {
          throw new Error('original writer no longer authorized');
        }
      };
      await verify();
      const run = new EpisodeRun(this.store, this.llm, this.embedder, episode, signal, onProgress, verify, this.replay);
      if (prepared && !prepared.ok) throw prepared.error;
      const outcome = await run.execute(async (store) => {
        episode.status = 'processed';
        episode.error = undefined;
        await store.addEpisode(episode);
      }, prepared?.value);
      return { episode, status: 'processed', ...outcome };
    } catch (err) {
      if (signal?.aborted && err === signal.reason) {
        // nothing was written (the store's copy may be this very object)
        episode.attempts = attempts;
        throw err;
      }
      // failure isolation: keep the raw episode (it is the most valuable thing
      // we hold), mark it failed, and report — retryFailed() picks it up later
      episode.status = 'failed';
      episode.error = ((err as Error)?.message ?? String(err)).slice(0, 500);
      await this.store.addEpisode(episode);
      return { ...emptyResult(episode), status: 'failed', failed: true, error: episode.error };
    }
  }
}

/** Legacy records (status never persisted) were processed by the old pipeline. */
function isProcessed(ep: EpisodicNode): boolean {
  return ep.status === 'processed' || ep.status === undefined;
}

function sameEpisode(e: EpisodicNode, key: string, input: EpisodeInput, validAt: Date): boolean {
  if (e.writer?.source_id !== input.writer?.source_id) return false;
  if (e.contentHash === key) return true;
  // records written before the key carried the day: bare content hash
  return (
    !input.idempotencyKey &&
    e.contentHash === contentHash(input.content) &&
    utcDay(e.validAt) === utcDay(validAt)
  );
}

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

function emptyResult(episode: EpisodicNode): Omit<IngestResult, 'status'> {
  return {
    episode,
    entities: [],
    facts: [],
    reinforced: [],
    resolved: [],
    invalidated: [],
    dropped: { entities: 0, facts: 0, invalidations: 0 },
  };
}

function duplicateResult(episode: EpisodicNode): IngestResult {
  return { ...emptyResult(episode), status: 'duplicate', duplicate: true };
}

/** SCREAMING_SNAKE_CASE, so "works at" and "WORKS_AT" name the same relation. */
function normaliseRelation(relation: string | undefined): string {
  const r = (relation ?? '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  return r || 'RELATES_TO';
}

const sameRelation = (f: EntityEdge, relation: string) => normaliseRelation(f.name) === relation;

/**
 * Relations that hold one target at a time for their source (employer, title,
 * home, manager): a new target is checked against the old one whether or not
 * the extraction marked it with replacesPrevious, so a backfilled or plainly
 * worded value ("Alice is CTO at Acme") cannot leave two current values.
 */
const SINGLE_VALUED = new Set(['WORKS_AT', 'HAS_ROLE', 'HAS_TITLE', 'LIVES_IN', 'REPORTS_TO']);

function validDate(d: unknown): Date | undefined {
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d : undefined;
}

const sameInstant = (a: Date | undefined, b: Date | undefined) => a?.getTime() === b?.getTime();

/**
 * Does the text name the entity? Latin-script names must match whole words
 * ("AI" is not in "said"); scripts written without spaces (CJK) match anywhere.
 * Only Latin letters and digits continue a Latin word, so "Alice在Acme工作"
 * names both Alice and Acme.
 */
export function mentions(text: string, name: string): boolean {
  if (name.length < 2) return false;
  if (!/^[\p{Script=Latin}\p{N}\p{P}\s]+$/u.test(name)) return text.includes(name);
  for (let i = text.indexOf(name); i !== -1; i = text.indexOf(name, i + 1)) {
    if (!isWordChar(text[i - 1]) && !isWordChar(text[i + name.length])) return true;
  }
  return false;
}

const isWordChar = (c: string | undefined) => !!c && /[\p{Script=Latin}\p{M}\p{N}_]/u.test(c);

const LITERAL_VALUES = [
  /^\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?$/, // IPv4, with a port
  /^\[?[\da-f]*:[\da-f]*:[\da-f:.]*\]?(?::\d{1,5})?$/i, // IPv6 ("::1", "[fe80::1]:8080")
  /^[+-]?\d+(?:[.,]\d+)*$/, // a bare number
  /^https?:\/\/\S+$/i, // a URL
  /^v?\d+(?:\.\d+)+(?:-[\w.]+)?$/i, // a version ("v1.2.3", "2.0.1-rc1")
];

/**
 * The extraction's mention of a known entity when it is the entity's name
 * plus a word of its own ("unified KEEP", "KEEP 試驗模型", "KEEP(749)" for
 * "KEEP"): a qualified name that may be another thing. The name must stand
 * apart in it (see standsApart), so a longer spelling ("PostgreSQL" for
 * "Postgres"), a possessive ("KEEP's") or a file path of it
 * ("eval/mechanism_eval_v1.py") is not flagged, nor is a shorter or
 * differently spelled mention (an abbreviation, an alias).
 */
export function widerMention(mention: string | undefined, name: string): string | undefined {
  const m = mention?.trim();
  const n = name.trim().toLowerCase();
  if (!m || !n || m.length <= n.length) return undefined;
  const lower = m.toLowerCase();
  for (let i = lower.indexOf(n); i !== -1; i = lower.indexOf(n, i + 1)) {
    const end = i + n.length;
    const rest = (lower.slice(0, i) + lower.slice(end)).replace(/['’]s\b/u, '');
    if (/[\p{L}\p{N}]/u.test(rest) && standsApart(lower[i - 1], lower[i]) && standsApart(lower[end], lower[end - 1])) {
      return m;
    }
  }
  return undefined;
}

/**
 * Does the name end where `c` sits next to `edge`, its own first or last
 * character: nothing, a space, dash or bracket, or a change between CJK and
 * other scripts. An apostrophe, dot, slash or letter continues it.
 */
function standsApart(c: string | undefined, edge: string | undefined): boolean {
  return !c || /[\s\p{Pd}\p{Ps}\p{Pe}]/u.test(c) || isCjk(c) !== isCjk(edge);
}

const isCjk = (c: string | undefined) =>
  !!c && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c);

/** Is the name only a literal value, which the extraction prompt says is never an entity? */
function isLiteralValue(name: string): boolean {
  const s = name.trim();
  return LITERAL_VALUES.some((re) => re.test(s));
}

/** Does the fact's (half-open) window contain instant t? */
function covers(f: EntityEdge, t: Date): boolean {
  return (!f.validAt || f.validAt <= t) && (!f.invalidAt || t < f.invalidAt);
}

const DAY_MS = 86_400_000;

/** An empty window, or expired without any valid-time end: never true. */
function isRetracted(f: EntityEdge): boolean {
  if (f.invalidAt) return !!f.validAt && f.invalidAt <= f.validAt;
  return !!f.expiredAt;
}

/**
 * Is f's start only the moment its note was written (attributes.startFromEpisode,
 * see EpisodeRun.window)? The note says the fact held then, not that it began
 * then, so a change dated earlier can still end it (see EpisodeRun.outdate).
 * Records written before the marker existed count as dated.
 */
const startDefaulted = (f: EntityEdge) => f.attributes?.startFromEpisode === true;

/** The attributes with startFromEpisode set when `fromEpisode`, and absent otherwise. */
function withStart(attributes: Record<string, unknown> | undefined, fromEpisode: boolean): Record<string, unknown> {
  const { startFromEpisode: _start, ...rest } = attributes ?? {};
  return fromEpisode ? { ...rest, startFromEpisode: true } : rest;
}

/** Emptied by a change dated before its defaulted start (see EpisodeRun.outdate). */
const isOutdated = (f: EntityEdge) => f.attributes?.outdatedWhenWritten === true;

/** Attributes that say how a fact was closed, which a reopened copy does not inherit. */
const CLOSURE_ATTRIBUTES = new Set([
  'invalidatedBy',
  'retracted',
  'reopenedAs',
  'closedBy',
  'closedAt',
  'closedByEpisode',
  'previousEnd',
  'previousReason',
  'outdatedWhenWritten',
]);

/**
 * The attributes without the marker of an ingestion's closure: a fact closed
 * by hand afterwards is no longer the episode's to reopen.
 */
function withoutEpisodeClosure(attributes: Record<string, unknown> | undefined): Record<string, unknown> {
  const { closedByEpisode: _episode, previousEnd: _end, previousReason: _reason, ...rest } = attributes ?? {};
  return rest;
}

/**
 * The later value of f's slot (its source and relation), one that is not
 * retracted and not `gone`, that begins first. Only for a slot that holds one
 * value at a time (SINGLE_VALUED, or either fact flagged replacesPrevious):
 * other relations hold several records at once, of the same target too. A
 * value starting at f's own start counts when it was written after f; with
 * f's start unknown, one starting at or after f's end.
 */
function nextValue(f: EntityEdge, facts: EntityEdge[], gone: (g: EntityEdge) => boolean): EntityEdge | undefined {
  let next: EntityEdge | undefined;
  for (const g of otherValues(f, facts, gone)) {
    const after = f.validAt
      ? g.validAt! > f.validAt || (sameInstant(g.validAt, f.validAt) && g.createdAt > f.createdAt)
      : !!f.invalidAt && g.validAt! >= f.invalidAt;
    if (after && (!next || g.validAt! < next.validAt!)) next = g;
  }
  return next;
}

/**
 * The other records of f's slot with a start, not retracted and not `gone`,
 * when that slot holds one value at a time (see nextValue); none otherwise.
 */
function otherValues(f: EntityEdge, facts: EntityEdge[], gone: (g: EntityEdge) => boolean): EntityEdge[] {
  const relation = normaliseRelation(f.name);
  return facts.filter(
    (g) =>
      g !== f &&
      !!g.validAt &&
      g.sourceNodeUuid === f.sourceNodeUuid &&
      sameRelation(g, relation) &&
      !isRetracted(g) &&
      !gone(g) &&
      (SINGLE_VALUED.has(relation) || f.attributes?.replacesPrevious === true || g.attributes?.replacesPrevious === true),
  );
}

/**
 * The two rows of a reopen (see reopenFact): the closed row retracted (an
 * existing retraction is kept) and a copy created now with the same
 * endpoints, relation, text, start, evidence and embedding, open or ending at
 * `invalidAt` (for `endedBy`, when given).
 */
function reopened(
  found: EntityEdge,
  why: string,
  invalidAt: Date | undefined,
  now: Date,
  endedBy?: string,
): { fact: EntityEdge; previous: EntityEdge } {
  const reason = why.slice(0, 120);
  const retracted = isRetracted(found);
  const kept = Object.fromEntries(Object.entries(found.attributes ?? {}).filter(([k]) => !CLOSURE_ATTRIBUTES.has(k)));
  const copy: EntityEdge = {
    ...found,
    uuid: uuid(),
    episodes: [...found.episodes],
    factEmbedding: found.factEmbedding ? [...found.factEmbedding] : undefined,
    invalidAt,
    createdAt: now,
    expiredAt: undefined,
    attributes: {
      ...kept,
      reopenedFrom: found.uuid,
      reopenReason: reason,
      ...(invalidAt && endedBy ? { invalidatedBy: endedBy.slice(0, 120) } : {}),
    },
  };
  const previous: EntityEdge = {
    ...found,
    attributes: {
      ...found.attributes,
      retracted: true,
      reopenedAs: copy.uuid,
      invalidatedBy: `reopened as ${copy.uuid.slice(0, 8)}: ${reason}`.slice(0, 120),
      ...(typeof found.attributes?.invalidatedBy === 'string' ? { closedBy: found.attributes.invalidatedBy } : {}),
      ...(!retracted && found.invalidAt ? { closedAt: found.invalidAt.toISOString() } : {}),
    },
  };
  if (!retracted) {
    previous.invalidAt = found.validAt;
    previous.expiredAt = now;
  }
  return { fact: copy, previous };
}

/** A fact that is true now, or scheduled to become true later. */
function isLive(f: EntityEdge, now: Date): boolean {
  return isFactActive(f, now) || (!!f.validAt && f.validAt > now && isFactActive(f, f.validAt));
}

function connects(f: EntityEdge, a: EntityNode, b: EntityNode): boolean {
  return (
    (f.sourceNodeUuid === a.uuid && f.targetNodeUuid === b.uuid) ||
    (f.sourceNodeUuid === b.uuid && f.targetNodeUuid === a.uuid)
  );
}

function earliest(a: Date | undefined, b: Date | undefined): Date | undefined {
  if (!a) return b;
  if (!b) return a;
  return a <= b ? a : b;
}

/**
 * Which existing facts does the provider say are ended, and which does it say
 * the candidate only restates? Accepts a verdict ({ended, same}), the index
 * list of the earlier contract and the boolean of the old one (true = all).
 * `same` is undefined when the provider did not tell restatements apart.
 */
function readVerdict<T>(answer: unknown, existing: T[]): { ended: T[]; same?: T[] } {
  if (answer && typeof answer === 'object' && !Array.isArray(answer)) {
    const v = answer as { ended?: unknown; same?: unknown };
    return { ended: pickIndexes(v.ended, existing), ...(Array.isArray(v.same) ? { same: pickIndexes(v.same, existing) } : {}) };
  }
  return { ended: answer === true ? existing : pickIndexes(answer, existing) };
}

function pickIndexes<T>(indexes: unknown, existing: T[]): T[] {
  if (!Array.isArray(indexes)) return [];
  const picked = new Set<T>();
  for (const i of indexes) {
    if (Number.isInteger(i) && i >= 0 && i < existing.length) picked.add(existing[i as number]);
  }
  return [...picked];
}

interface FactPlan {
  cand: ExtractedFact;
  src: EntityNode;
  tgt: EntityNode;
  relation: string;
  text: string;
}

/**
 * One episode's processing. Everything is resolved against working copies of
 * the affected entities and facts; the store is only written in write(), after
 * every LLM and embedding call has succeeded.
 */
class EpisodeRun {
  private readonly now: Date;
  // Keep projected deep links stable when a view is rebuilt after a cache miss.
  private projectedId(kind: string, ...parts: string[]) {
    if (!this.replay) return uuid();
    const h = createHash('sha256').update(JSON.stringify([kind, this.episode.uuid, ...parts])).digest('hex');
    return [h.slice(0,8), h.slice(8,12), '8'+h.slice(13,16), 'a'+h.slice(17,20), h.slice(20,32)].join('-');
  }
  private readonly groupId: string;
  /** working copies by lower-case name (store-loaded ones are cloned) */
  private byName = new Map<string, EntityNode>();
  private newEntities = new Set<string>();
  private dirtyEntities = new Set<EntityNode>();
  private touched: EntityNode[] = [];
  /** working copies of every fact loaded or created, by uuid */
  private work = new Map<string, EntityEdge>();
  private loadedFor = new Set<string>();
  private created = new Set<EntityEdge>();
  private dirtyFacts = new Set<EntityEdge>();
  private reinforced: EntityEdge[] = [];
  /** known entities reused for a longer mention that contains their name (see widerMention) */
  private resolvedFrom = new Map<EntityNode, string>();
  private invalidated: EntityEdge[] = [];
  private dropped = { entities: 0, facts: 0, invalidations: 0 };
  private vectors = new Map<string, number[]>();
  /** the facts this episode states (see recordsStint) */
  private plans: FactPlan[] = [];
  /**
   * The episode's date says no more than when the note was written: the caller
   * gave no valid_at, or one within a day of when the episode was saved (an
   * agent stamping the current time or today's date). An earlier valid_at, or a
   * later one, dates what the text is about (a document, an event) and counts
   * as a known date.
   */
  private readonly datedWhenWritten: boolean;
  /** names the episode in the LLM provider's log lines, cancels its calls and counts its requests */
  private readonly callContext: LLMCallContext;
  /** the stage reported last, and the LLM requests sent in it */
  private stage?: IngestProgress & { requests: number };

  constructor(
    private store: GraphStore,
    private llm: LLMProvider,
    private embedder: Embedder,
    private episode: EpisodicNode,
    /** cancels the run until its writes begin (see IngestPipeline.processLocked) */
    private signal?: AbortSignal,
    private onProgress?: ProcessOptions['onProgress'],
    private verify?: () => Promise<void>,
    private replay = false,
  ) {
    this.now = replay ? episode.createdAt : new Date();
    this.groupId = episode.groupId;
    this.callContext = {
      episodeId: episode.uuid,
      groupId: episode.groupId,
      ...(signal ? { signal } : {}),
      ...(onProgress ? { onRequest: (maxTokens: number) => this.requested(maxTokens) } : {}),
    };
    this.datedWhenWritten = Math.abs(episode.validAt.getTime() - episode.createdAt.getTime()) < DAY_MS;
  }

  private report(stage: IngestProgress['stage'], detail?: string): void {
    this.stage = { stage, detail, requests: 0 };
    this.onProgress?.({ stage, detail });
  }

  /** An LLM request of the current stage goes out (retries included): which one, with what budget. */
  private requested(maxTokens: number): void {
    const at = this.stage;
    if (!at) return;
    const llm = `LLM attempt ${++at.requests}, max_tokens=${maxTokens}`;
    this.onProgress?.({ stage: at.stage, detail: at.detail ? `${at.detail}, ${llm}` : llm });
  }

  /** `finish` runs in the same transaction as the graph writes (when the store has one). */
  async execute(finish?: (store: GraphStore) => Promise<void>, prepared?: ExtractionResult): Promise<Omit<IngestResult, 'episode' | 'status'>> {
    this.report('extracting');
    const extraction = prepared ?? await this.extract();
    this.signal?.throwIfAborted();

    const names = (rows: { sourceName: string; targetName: string }[]) =>
      new Set(rows.flatMap((f) => [f.sourceName, f.targetName]).map((n) => (n ?? '').trim().toLowerCase()));
    const endpoints = names(extraction.facts ?? []);
    const related = new Set([...endpoints, ...names(extraction.invalidations ?? [])]);
    for (const cand of extraction.entities ?? []) await this.resolveEntity(cand, endpoints, related);
    const plans: FactPlan[] = [];
    for (const cand of extraction.facts ?? []) {
      const plan = await this.planFact(cand);
      if (plan) plans.push(plan);
      else this.dropped.facts++;
    }
    // (collapsing repeats below keeps every endpoint pair, so `plans` already
    // tells which entities a kept fact uses)
    this.dropUnusedLiterals(plans);

    // every vector before any write: an embedding outage must not leave half
    // an episode in the graph
    this.report('embedding');
    // Keep each episode isolated. Include only new names and planned facts,
    // deduplicated against earlier context lookups and each other.
    const pending = new Set<string>();
    for (const node of this.dirtyEntities) if (!node.nameEmbedding?.length) pending.add(node.name);
    for (const plan of plans) pending.add(plan.text);
    const texts = [...pending].filter(text => !this.vectors.has(text));
    if (texts.length && this.embedder.embedBatch) {
      const vectors = await this.embedder.embedBatch(texts, this.signal);
      this.signal?.throwIfAborted();
      if (vectors.length !== texts.length) throw new Error('incomplete embedding batch');
      const dims = this.store.embeddingDims ?? vectors[0]?.length;
      for (const [i, text] of texts.entries()) {
        const v = vectors[i];
        if (!v?.length || v.length !== dims || !v.every(Number.isFinite))
          throw new Error('invalid vector or embedding dimension mismatch in batch');
        this.vectors.set(text, v);
      }
    }
    for (const node of this.dirtyEntities) {
      if (!node.nameEmbedding?.length) node.nameEmbedding = await this.vector(node.name);
    }
    for (const plan of plans) await this.vector(plan.text);
    this.plans = plans;

    // an invalidation that dates the end of a note's value before the note was
    // written empties that note first (see applyInvalidation), so none of this
    // episode's facts runs into it; the others are applied after them
    for (const inv of extraction.invalidations ?? []) await this.applyInvalidation(inv, true);
    const resolving = this.collapseRepeats(plans);
    for (const [i, plan] of resolving.entries()) {
      this.report('judging', `${i + 1}/${resolving.length} facts`);
      await this.resolveFact(plan);
    }
    for (const inv of extraction.invalidations ?? []) await this.applyInvalidation(inv);

    await this.repairStaleVectors();
    // the last point to give way: the writes below are not cut short
    this.signal?.throwIfAborted();
    await this.verify?.();
    this.signal?.throwIfAborted();
    this.report('writing');
    const commit = async (store: GraphStore) => {
      await this.write(store);
      await finish?.(store);
    };
    if (this.store.transaction) await this.store.transaction(commit);
    else await commit(this.store);
    return {
      entities: this.touched,
      facts: [...this.created],
      reinforced: this.reinforced,
      resolved: [...this.resolvedFrom]
        .filter(([node]) => this.touched.includes(node))
        .map(([node, mention]) => ({ mention, name: node.name })),
      invalidated: this.invalidated,
      dropped: this.dropped,
    };
  }

  /* ---------------- extraction ---------------- */

  async extract(): Promise<ExtractionResult> {
    const content = this.episode.content;
    const lower = content.toLowerCase();
    const all = await this.store.getEntities(this.groupId);

    // entities the text names (longest first: "Alice Chen" before "Alice")
    const mentioned = all
      .filter((e) => mentions(lower, e.name.toLowerCase()))
      .sort((a, b) => b.name.length - a.name.length)
      .slice(0, MAX_MENTIONED_ENTITIES);
    // plus the others most similar to the text, so "she"/"the company" and
    // other spellings can still be resolved to an existing entity
    const mentionedSet = new Set(mentioned);
    const others = all.filter((e) => !mentionedSet.has(e));
    const ranked = others.length <= MAX_RANKED_ENTITIES ? others : await this.rankBySimilarity(others);
    const relevant = [...mentioned, ...ranked];

    const known: KnownEntity[] = relevant.map((e) => ({ name: e.name, summary: e.summary }));
    const knownFacts = await this.knownFacts(relevant.slice(0, MAX_FACT_ENTITIES), all);
    // a run cancelled meanwhile starts no LLM call
    this.signal?.throwIfAborted();
    return this.llm.extract(
      content,
      known.map((e) => e.name),
      knownFacts,
      { referenceTime: this.episode.validAt, knownEntities: known, context: this.callContext },
    );
  }

  private async rankBySimilarity(entities: EntityNode[]): Promise<EntityNode[]> {
    const withVectors = entities.filter((e) => e.nameEmbedding?.length);
    if (withVectors.length === 0) return [];
    const q = await this.vector(this.episode.content.slice(0, RANKING_TEXT_CHARS));
    return withVectors
      .map((e) => ({ e, score: cosineSimilarity(e.nameEmbedding!, q) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_RANKED_ENTITIES)
      .map((r) => r.e);
  }

  /**
   * The live facts around the relevant entities, so a termination can name
   * the exact relation it closes (and the ones that depended on it) instead
   * of inventing one.
   */
  private async knownFacts(entities: EntityNode[], all: EntityNode[]): Promise<KnownFact[]> {
    const nameOf = new Map(all.map((e) => [e.uuid, e.name]));
    const seen = new Set<string>();
    const out: KnownFact[] = [];
    for (const e of entities) {
      for (const f of await this.store.getFactsForEntity(e.uuid)) {
        if (out.length >= MAX_KNOWN_FACTS) return out;
        if (seen.has(f.uuid) || !isLive(f, this.now)) continue;
        seen.add(f.uuid);
        out.push({
          sourceName: nameOf.get(f.sourceNodeUuid) ?? '',
          targetName: nameOf.get(f.targetNodeUuid) ?? '',
          relation: f.name,
          fact: f.fact,
          validAt: f.validAt,
        });
      }
    }
    return out;
  }

  /* ---------------- entities ---------------- */

  /** Working copy of an entity by name: resolved earlier, or cloned from the store. */
  private async lookup(name: string): Promise<EntityNode | undefined> {
    const key = name.trim().toLowerCase();
    if (!key) return undefined;
    const cached = this.byName.get(key);
    if (cached) return cached;
    const stored = await this.store.findEntityByName(this.groupId, name.trim());
    if (!stored) return undefined;
    const node = structuredClone(stored);
    this.byName.set(key, node);
    return node;
  }

  private async resolveEntity(cand: ExtractedEntity, factEndpoints: Set<string>, related: Set<string>): Promise<void> {
    const name = (cand.name ?? '').trim();
    if (!name) return;
    const summary = (cand.summary ?? '').trim();
    const labels = cand.labels ?? [];
    let node = await this.lookup(name);
    // the LLM sometimes echoes every known entity it was shown: one this text
    // neither mentions nor relates is not updated (its summary would drift)
    if (node && !related.has(name.toLowerCase()) && !mentions(this.episode.content, name)) return;
    // a known name chosen for a longer mention may be a different, qualified
    // thing ("unified KEEP" is not "KEEP"): kept, and flagged to the writer
    const wider = node && !this.newEntities.has(node.uuid) ? widerMention(cand.mention, node.name) : undefined;
    if (node && wider) this.resolvedFrom.set(node, wider);
    if (node) {
      // merge: keep node, extend labels, and only replace the summary with a
      // real one (an empty candidate summary must never erase what we know)
      const merged = [...new Set([...node.labels, ...labels])];
      const rewrites = !!summary && summary !== node.summary;
      // the episode that stated the summary last owns it, with the one it
      // replaced, for forgetEpisode to put back; restating another episode's
      // summary word for word takes it over, so forgetting that one keeps it
      const owner = node.attributes?.summaryByEpisode;
      const takesOver = !!summary && owner !== this.episode.uuid && (rewrites || owner !== undefined);
      const changed = merged.length !== node.labels.length || takesOver || rewrites || !node.nameEmbedding?.length;
      node.labels = merged;
      if (takesOver) {
        node.attributes = { ...node.attributes, summaryByEpisode: this.episode.uuid, previousSummary: node.summary };
      }
      if (summary) node.summary = summary;
      if (changed) this.dirtyEntities.add(node);
    } else {
      // a bare name with nothing said about it and no fact attached (e.g. the
      // endpoint of an invalidation that is not in the graph) is not an entity
      if (!summary && labels.length === 0 && !factEndpoints.has(name.toLowerCase())) return;
      node = {
        type: 'entity',
        uuid: this.projectedId('entity', name),
        groupId: this.groupId,
        name,
        labels: [...labels],
        summary,
        // for forgetEpisode: which episode created it and wrote its summary
        attributes: {
          createdByEpisode: this.episode.uuid,
          ...(summary ? { summaryByEpisode: this.episode.uuid } : {}),
        },
        createdAt: this.now,
      };
      this.byName.set(name.toLowerCase(), node);
      this.newEntities.add(node.uuid);
      this.dirtyEntities.add(node);
    }
    if (!this.touched.includes(node)) this.touched.push(node);
  }

  /**
   * An entity named only by a literal value ("192.0.2.10:8080", "4242", a URL)
   * is noise unless a fact uses it as an endpoint: it is not written, and is
   * counted as dropped.
   */
  private dropUnusedLiterals(plans: FactPlan[]): void {
    const used = new Set(plans.flatMap((p) => [p.src, p.tgt]));
    this.touched = this.touched.filter((node) => {
      if (used.has(node) || !isLiteralValue(node.name)) return true;
      this.dirtyEntities.delete(node);
      // a new one is forgotten, so an invalidation naming it is dropped too
      if (this.newEntities.delete(node.uuid)) this.byName.delete(node.name.toLowerCase());
      this.dropped.entities++;
      return false;
    });
  }

  /* ---------------- facts ---------------- */

  private async planFact(cand: ExtractedFact): Promise<FactPlan | undefined> {
    const src = await this.lookup(cand.sourceName ?? '');
    const tgt = await this.lookup(cand.targetName ?? '');
    if (!src || !tgt) return undefined;
    const relation = normaliseRelation(cand.relation);
    const text = (cand.fact ?? '').trim() || `${src.name} ${relation} ${tgt.name}`;
    return { cand, src, tgt, relation, text };
  }

  /**
   * One reply can state the same thing twice between the same pair, under two
   * relation names. Between the same source and target, an identical or
   * near-identical sentence under another relation with the same validity
   * window is one fact: the first one is kept. Sentences that differ in their
   * dates ("from 2015 to 2017", "from 2019 to 2021") stay separate facts, and
   * repeats under the same relation are left to resolveFact, which merges
   * them in time.
   */
  private collapseRepeats(plans: FactPlan[]): FactPlan[] {
    const kept: FactPlan[] = [];
    for (const plan of plans) {
      const vec = this.vectors.get(plan.text)!;
      const { validAt, invalidAt } = this.window(plan.cand);
      const repeat = kept.some((k) => {
        if (k.src !== plan.src || k.tgt !== plan.tgt || k.relation === plan.relation) return false;
        const w = this.window(k.cand);
        if (!sameInstant(w.validAt, validAt) || !sameInstant(w.invalidAt, invalidAt)) return false;
        return k.text === plan.text || cosineSimilarity(this.vectors.get(k.text)!, vec) >= REPEAT_COSINE;
      });
      if (!repeat) kept.push(plan);
    }
    return kept;
  }

  /** Working copies of every fact touching the entity (cloned from the store once). */
  private async factsOf(entity: EntityNode): Promise<EntityEdge[]> {
    if (!this.loadedFor.has(entity.uuid)) {
      this.loadedFor.add(entity.uuid);
      if (!this.newEntities.has(entity.uuid)) {
        for (const f of await this.store.getFactsForEntity(entity.uuid)) {
          if (!this.work.has(f.uuid)) this.work.set(f.uuid, structuredClone(f));
        }
      }
    }
    return [...this.work.values()].filter(
      (f) => f.sourceNodeUuid === entity.uuid || f.targetNodeUuid === entity.uuid,
    );
  }

  /**
   * The candidate's validity window, and whether its start is only the
   * episode's date (the text gave none). When the episode is also only dated
   * by when it was written (datedWhenWritten), the start is not known at all:
   * the new edge says so (attributes.startFromEpisode). A window never ends
   * before it starts:
   *   - an end at or before the episode with no start given leaves the start
   *     unknown ("worked there until 2023")
   *   - a start and end on the same instant (dates at day, month or year
   *     precision collapse) held on at least that day
   *   - an end before an explicit start is contradictory: the end is kept, so
   *     a relationship the text says is over is never taken for a current one
   */
  private window(cand: ExtractedFact): { validAt?: Date; invalidAt?: Date; datedByEpisode: boolean } {
    const start = validDate(cand.validAt);
    const end = validDate(cand.invalidAt);
    if (!start) {
      if (end && end <= this.episode.validAt) return { invalidAt: end, datedByEpisode: false };
      return { validAt: this.episode.validAt, invalidAt: end, datedByEpisode: true };
    }
    if (end && end.getTime() === start.getTime()) {
      return { validAt: start, invalidAt: new Date(start.getTime() + DAY_MS), datedByEpisode: false };
    }
    if (end && end < start) return { invalidAt: end, datedByEpisode: false };
    return { validAt: start, invalidAt: end, datedByEpisode: false };
  }

  private async resolveFact(plan: FactPlan): Promise<void> {
    const { src, tgt, relation, text } = plan;
    const { validAt, invalidAt, datedByEpisode } = this.window(plan.cand);
    // the start is only when the note was written (see datedWhenWritten)
    const startFromEpisode = datedByEpisode && this.datedWhenWritten;
    const vec = this.vectors.get(text)!;
    // the instant this statement speaks about
    const t = validAt ?? new Date(invalidAt!.getTime() - 1);

    const pool = await this.factsOf(src);
    const sameSlot = (f: EntityEdge) => f.sourceNodeUuid === src.uuid && sameRelation(f, relation);
    // every record of this (source, relation, target), active or historical
    const records = pool.filter((f) => sameSlot(f) && f.targetNodeUuid === tgt.uuid && !isRetracted(f));
    // the same statement: identical text, or a close paraphrase
    const isSame = (f: EntityEdge) =>
      f.fact === text || (!!f.factEmbedding?.length && cosineSimilarity(f.factEmbedding, vec) >= PARAPHRASE_COSINE);
    // does the record hold at t? A statement dated only by its episode, made
    // on the day the relationship ended, still describes that relationship
    const holds = (f: EntityEdge) =>
      covers(f, t) || (datedByEpisode && !!f.invalidAt && f.invalidAt.getTime() === t.getTime());

    // a. the same statement over t just gains this episode as evidence — this
    //    is what keeps an older, backfilled document from resurrecting a
    //    relation that has since ended
    const covering = records.find((f) => isSame(f) && holds(f));
    if (covering) return this.reinforce(covering, invalidAt, text);

    // the later records of this relationship, nearest first
    const laterRecords = validAt
      ? records.filter((f) => f.validAt && f.validAt > validAt).sort((a, b) => a.validAt!.getTime() - b.validAt!.getTime())
      : [];
    const later = laterRecords[0];
    if (later && validAt && isSame(later) && !(invalidAt && invalidAt < later.validAt!)) {
      // evidence that `later` really began at its validAt: something in the
      // same slot ended in between (a transition)
      const transition = pool.some(
        (f) => f !== later && sameSlot(f) && !!f.invalidAt && f.invalidAt > validAt && f.invalidAt <= later.validAt!,
      );
      if (!transition) {
        // the candidate is earlier evidence for the same relationship, and
        // its start is the record's start now
        later.validAt = validAt;
        later.attributes = withStart(later.attributes, startFromEpisode);
        return this.reinforce(later, invalidAt, text);
      }
    }

    // a new edge. It ends where the text says, or earlier where another record
    // says it cannot go on: an end the text did not state carries its reason
    // (invalidatedBy, which reopen_fact keeps as closedBy)
    let end = invalidAt;
    let endedBy: string | undefined;
    const capAt = (at: Date | undefined, f: EntityEdge, how: string) => {
      if (!at || (end && end <= at)) return;
      end = at;
      endedBy = `${how} ${f.uuid.slice(0, 8)}: ${f.fact}`.slice(0, 120);
    };
    // an earlier stint must not overlap a later record of the same statement
    // (one not merged above: a transition lies between them), nor one in a slot
    // that holds one value at a time (the rule of otherValues: either record
    // may say so, also one behind a nearer record that does not). Other
    // relations hold several records of the same target at once (a result
    // dated only by its day sorts before that day's other records on the same
    // dataset): the judge tells how a later record bounds this one (below)
    for (const f of laterRecords) {
      if (
        isSame(f) ||
        plan.cand.replacesPrevious === true ||
        SINGLE_VALUED.has(relation) ||
        f.attributes?.replacesPrevious === true
      ) {
        capAt(f.validAt, f, 'runs into');
      }
    }

    // records of this relationship over t that say something else ("Bob is a
    // senior developer at Initech" vs "Bob works at Initech"). They are
    // contradiction candidates below, except one that ended exactly at t: it
    // is over already, so this statement can only be more evidence for it.
    const restated = records.filter((f) => !this.created.has(f) && !isSame(f) && holds(f));

    // b. contradictions: the facts between the same pair that are live now or
    //    held at validAt (a backfilled statement can replace a value that has
    //    since ended). The facts in the same slot with another target are
    //    candidates only for a relation that holds one target at a time (a new
    //    employer, home or title changes target, not endpoints): one of
    //    SINGLE_VALUED, one the extraction marked with replacesPrevious, or
    //    one where such a fact began after this statement's start (a document
    //    added late). Most relations hold several values at once (evaluated on
    //    several datasets, uses several tools). A statement with an unknown
    //    start cannot end anything. The later records of this relationship are
    //    shown also when they have ended: they bound this one (below).
    let ended: EntityEdge[] = [];
    // the records shown to the judge, and the ones it said this statement only
    // restates (undefined when it was not asked or did not tell them apart)
    let shown: EntityEdge[] = [];
    let restates: EntityEdge[] | undefined;
    if (validAt) {
      const flagged = plan.cand.replacesPrevious === true;
      const oneValue = flagged || SINGLE_VALUED.has(relation);
      const exclusive = (f: EntityEdge) =>
        oneValue || (f.attributes?.replacesPrevious === true && !!f.validAt && f.validAt > validAt);
      shown = pool.filter(
        (f) =>
          !this.created.has(f) &&
          !isRetracted(f) &&
          !(records.includes(f) && isSame(f)) &&
          (isLive(f, this.now) || covers(f, validAt) || laterRecords.includes(f)) &&
          (connects(f, src, tgt) || (sameSlot(f) && f.targetNodeUuid !== tgt.uuid && exclusive(f))),
      );
      if (shown.length > 0) {
        this.signal?.throwIfAborted();
        const answer: unknown = await this.llm.detectContradiction(
          { sourceName: src.name, targetName: tgt.name, fact: text, relation, validAt, replacesPrevious: flagged },
          shown.map((f) => ({ fact: f.fact, validAt: f.validAt, invalidAt: f.invalidAt })),
          this.callContext,
        );
        ({ ended, same: restates } = readVerdict(answer, shown));
      }
    }

    // a record of this relationship that the statement does not end is the
    // same relationship described differently: it gains the evidence (and an
    // end the text states) instead of a second edge. For a record that has
    // ended, a new open edge would bring the relation back. When the judge
    // told restatements apart, a record it saw and did not call one holds
    // alongside this statement (another job evaluated on the same dataset):
    // the statement becomes a fact of its own, within that record's known end.
    const kept = restated.filter((f) => !ended.includes(f));
    const alongside = restates ? kept.filter((f) => shown.includes(f) && !restates.includes(f)) : [];
    const same = kept.find((f) => !alongside.includes(f));
    if (same) return this.reinforce(same, invalidAt, text);
    for (const f of alongside) capAt(f.invalidAt, f, 'ends with');
    // a later record of this relationship that the judge saw and did not end:
    // one it says this statement restates is that relationship going on, so
    // this is its earlier stint. Any other holds alongside, within its known
    // end, also when the judge did not tell restatements apart: that neither
    // cuts off a record the judge did not call the same (a result on the same
    // dataset) nor brings back a relation known to be over
    for (const f of laterRecords) {
      if (!shown.includes(f) || ended.includes(f)) continue;
      if (restates?.includes(f)) capAt(f.validAt, f, 'runs into');
      else capAt(f.invalidAt, f, 'ends with');
    }

    // (`ended` is only filled when validAt is known)
    for (const old of ended) {
      if (old.validAt && old.validAt > validAt!) {
        // an older statement cannot end a newer fact: it ends where that one
        // begins. That holds for a note whose start is only when it was written
        // too: a value that conflicts with it may come from a document added
        // late as well as from a correction learned late, and only a text that
        // dates the end of the note's value tells them apart (see applyInvalidation)
        capAt(old.validAt, old, 'runs into');
        continue;
      }
      const at = this.endFor(old, validAt!);
      if (!at) continue;
      // the new fact takes over from the old one, so it cannot outlive the
      // old one's known end either
      capAt(old.invalidAt, old, 'ends with');
      this.close(old, at, `superseded by: ${text}`);
    }

    const edge: EntityEdge = {
      type: 'fact',
      uuid: this.projectedId('fact', src.uuid, tgt.uuid, relation, text, String(this.created.size)),
      groupId: this.groupId,
      sourceNodeUuid: src.uuid,
      targetNodeUuid: tgt.uuid,
      name: relation,
      fact: text,
      factEmbedding: vec,
      episodes: [this.episode.uuid],
      validAt,
      invalidAt: end,
      createdAt: this.now,
      attributes: withStart(
        {
          // kept so that an older value added later still ends where this one began
          ...(plan.cand.replacesPrevious === true ? { replacesPrevious: true } : {}),
          ...(endedBy ? { invalidatedBy: endedBy } : {}),
          ...this.resolvedEndpoints(src, tgt),
        },
        startFromEpisode,
      ),
    };
    this.work.set(edge.uuid, edge);
    this.created.add(edge);
  }

  /** attributes.resolvedFrom of a new fact with an endpoint filed from a longer mention (see widerMention) */
  private resolvedEndpoints(src: EntityNode, tgt: EntityNode): { resolvedFrom?: { source?: string; target?: string } } {
    const source = this.resolvedFrom.get(src);
    const target = this.resolvedFrom.get(tgt);
    if (!source && !target) return {};
    return { resolvedFrom: { ...(source ? { source } : {}), ...(target ? { target } : {}) } };
  }

  /** Record this episode as evidence; an end stated by the text closes an open edge. */
  private reinforce(edge: EntityEdge, end: Date | undefined, text: string): void {
    if (!this.created.has(edge)) {
      if (!edge.episodes.includes(this.episode.uuid)) edge.episodes = [...edge.episodes, this.episode.uuid];
      this.dirtyFacts.add(edge);
      if (!this.reinforced.includes(edge)) this.reinforced.push(edge);
    }
    if (end && !edge.invalidAt && (!edge.validAt || end > edge.validAt)) {
      this.close(edge, end, `ended per: ${text}`);
    }
  }

  /**
   * Where a change dated `at` ends fact f, or undefined when it cannot: f
   * started after `at` (an older statement cannot end a newer fact; an
   * invalidation may outdate one whose start was only when its note was
   * written, see applyInvalidation) or had already ended by then. When f
   * starts exactly at `at` — coarse dates collide: "March 2024" is 2024-03-01
   * for both the old and the new value — it ends when this episode was
   * written (the change had happened by then), or failing that right after
   * its start, so it keeps a non-empty window and stays in history instead of
   * vanishing.
   */
  private endFor(f: EntityEdge, at: Date): Date | undefined {
    if (f.invalidAt && f.invalidAt <= at) return undefined;
    if (!f.validAt || f.validAt < at) return at;
    if (f.validAt > at) return undefined;
    const written = this.episode.validAt;
    const end = written > f.validAt ? written : new Date(f.validAt.getTime() + 1);
    return f.invalidAt && f.invalidAt <= end ? undefined : end;
  }

  /**
   * End a fact at `at` (real-world time; never the wall clock). Callers make
   * sure the window stays non-empty (see endFor). A fact created by this same
   * episode simply carries its end; an existing one is also expired now.
   */
  private close(f: EntityEdge, at: Date, reason: string): void {
    // the end the fact had before this episode, and why (a cap's "runs into",
    // see resolveFact), for forgetEpisode to restore
    const again = this.invalidated.includes(f);
    const before = again ? f.attributes.previousEnd : f.invalidAt?.toISOString();
    const why = again ? f.attributes.previousReason : f.invalidAt ? f.attributes.invalidatedBy : undefined;
    f.invalidAt = at;
    if (this.created.has(f)) {
      // the text states this end: a cap's reason (see resolveFact) no longer applies
      const { invalidatedBy: _cap, ...rest } = f.attributes;
      f.attributes = rest;
      return;
    }
    f.expiredAt = this.now;
    f.attributes = {
      ...withoutEpisodeClosure(f.attributes),
      invalidatedBy: reason.slice(0, 120),
      closedByEpisode: this.episode.uuid,
      ...(before ? { previousEnd: before } : {}),
      ...(typeof why === 'string' ? { previousReason: why } : {}),
    };
    this.dirtyFacts.add(f);
    if (!this.invalidated.includes(f)) this.invalidated.push(f);
  }

  /**
   * An end dated before the start of an existing fact whose start was only
   * when its note was written (startFromEpisode, see applyInvalidation): the
   * note was out of date already when it was written ("home is X" noted today,
   * "moved from X to Y in July" learned since). It held at no instant from its
   * recorded start on, and when it really began is unknown: its window is
   * emptied at that start, as a retraction does, and it is marked
   * outdatedWhenWritten. The row stays in history (as_of before now still
   * finds it), closed by this episode for forgetEpisode to reopen.
   */
  private outdate(f: EntityEdge, reason: string): void {
    this.close(f, f.validAt!, `outdated when written; ${reason}`);
    f.attributes = { ...f.attributes, outdatedWhenWritten: true };
  }

  /**
   * c. explicit invalidation: close existing relations WITHOUT creating a
   * redundant "LEFT/QUIT/ENDED" edge (the fix for termination modeling).
   *
   * It outdates (see outdate) a fact whose start was only when its note was
   * written and that begins after the end, when the text says the note's
   * value had ended by then: it dates that end itself (not the episode's date
   * standing in for a missing one: a document added late may end whatever
   * the extraction was shown as current), names the relation (not a plain
   * "they parted ways", which would empty every relation of the pair), and
   * does not also record a stint of that relation between the pair that is
   * over by then ("worked there from 2015 to 2017, left in 2017": the end of
   * that stint says nothing about a note written since). Otherwise such a
   * fact is left alone, as an older statement leaves any newer fact.
   * `outdatedOnly`: only outdate (the pass before this episode's facts are
   * resolved).
   */
  private async applyInvalidation(inv: ExtractedInvalidation, outdatedOnly = false): Promise<void> {
    const src = await this.lookup(inv.sourceName ?? '');
    const tgt = await this.lookup(inv.targetName ?? '');
    if (!src || !tgt) {
      if (!outdatedOnly) this.dropped.invalidations++;
      return;
    }
    const stated = validDate(inv.invalidAt);
    const end = stated ?? this.episode.validAt;
    const reason = inv.reason ?? this.episode.content.slice(0, 120);
    // when the LLM named a relation, prefer it; otherwise close all relations
    // between this pair (a plain "they parted ways" statement)
    const relation = inv.relation ? normaliseRelation(inv.relation) : undefined;
    const outdates = !!stated && !!relation && !this.recordsStint(src, tgt, relation, stated);
    for (const f of await this.factsOf(src)) {
      if (!connects(f, src, tgt) || (relation && !sameRelation(f, relation)) || isRetracted(f)) continue;
      // an edge this text just introduced ends only if it began strictly before
      if (this.created.has(f) && !(f.validAt && f.validAt < end)) continue;
      // its value had ended before the note that started it was even written
      if (outdates && startDefaulted(f) && f.validAt && end < f.validAt) {
        this.outdate(f, reason);
        continue;
      }
      if (outdatedOnly) continue;
      // only a fact that was still true at `end` can end there: an older
      // episode cannot end a newer, dated fact, and an earlier end is kept
      const at = this.endFor(f, end);
      if (at) this.close(f, at, reason);
    }
  }

  /** Does this episode state a stint of `relation` between the pair (either way) that is over by `end`? */
  private recordsStint(a: EntityNode, b: EntityNode, relation: string, end: Date): boolean {
    return this.plans.some((p) => {
      const between =
        (p.src.uuid === a.uuid && p.tgt.uuid === b.uuid) || (p.src.uuid === b.uuid && p.tgt.uuid === a.uuid);
      const until = between && p.relation === relation ? this.window(p.cand).invalidAt : undefined;
      return !!until && until <= end;
    });
  }

  /* ---------------- embeddings & writes ---------------- */

  private async vector(text: string): Promise<number[]> {
    let v = this.vectors.get(text);
    if (!v) {
      v = await this.embedder.embed(text);
      if (!v?.length) throw new Error('embedder returned an empty vector');
      this.vectors.set(text, v);
    }
    return v;
  }

  /**
   * Records written under another embedding model (or by the old hash
   * fallback) carry vectors of another length, which the store would reject
   * halfway through the writes, on this and every retry. Whatever this episode
   * rewrites is re-embedded with the current model instead, which also
   * repairs the index one record at a time.
   */
  private async repairStaleVectors(): Promise<void> {
    const dims = this.store.embeddingDims ?? this.vectors.values().next().value?.length;
    if (!dims) return;
    for (const node of this.dirtyEntities) {
      if (node.nameEmbedding?.length && node.nameEmbedding.length !== dims) {
        node.nameEmbedding = await this.vector(node.name);
      }
    }
    for (const f of this.dirtyFacts) {
      if (f.factEmbedding?.length && f.factEmbedding.length !== dims) f.factEmbedding = await this.vector(f.fact);
    }
  }

  private async write(store: GraphStore): Promise<void> {
    // a wrong-length vector would be rejected halfway through the writes;
    // refuse the whole episode up front instead
    const outgoing = [
      ...[...this.dirtyEntities].map((n) => n.nameEmbedding),
      ...[...this.created, ...this.dirtyFacts].map((f) => f.factEmbedding),
    ];
    let dims = this.store.embeddingDims;
    for (const v of outgoing) {
      if (!v?.length) continue;
      dims ??= v.length;
      if (v.length !== dims) {
        throw new Error(
          `embedding dimension mismatch: store expects ${dims}, got ${v.length}. ` +
            `Changing the embedding model requires re-indexing (see README).`,
        );
      }
    }

    for (const node of this.dirtyEntities) await store.upsertEntity(node);
    for (const edge of this.created) await store.addFact(edge);
    for (const edge of this.dirtyFacts) await store.updateFact(edge);
  }
}
