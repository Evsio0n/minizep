/**
 * The operations behind every MCP tool and REST endpoint.
 *
 * Both transports are thin: they validate input with the shapes below, call
 * one method here and format the plain-JSON result (snake_case, ISO dates).
 * Every method takes the caller's Principal and resolves the memory group
 * through auth.resolveGroup() with what it needs (read, or write for the
 * methods that change the memory), so no endpoint can forget the tenant or
 * role check.
 */
import {inspectQuality} from './quality.js';
import {digestGroup,planTransfer} from './transfer.js';
import { createHash, randomUUID } from 'node:crypto';
import type { GroupData } from '../store/memory-store.js';
import type { SearchSettings } from '../store/access-store.js';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Minizep } from '../index.js';
import type { EntityEdge, EntityNode, EpisodicNode, FactState, FactWithContext, SourceRef } from '../model/types.js';
import { factView, isFactActive } from '../model/types.js';
import { displayTimeZone } from '../util/time.js';
import { InvalidationError, type EpisodeInput, type IngestResult } from '../pipeline/ingest.js';
import type { Job, JobQueue } from '../jobs/queue.js';
import { effectiveGrants, matchesPattern, permits, resolveGroup, roleIn, unrestricted, type Principal } from './auth.js';

/** A request that cannot be served, with the HTTP status that says why. */
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** What the service needs from FilePersistence (a database store makes it a no-op). */
export interface SnapshotWriter {
  schedule(zep: Minizep): void;
  save(zep: Minizep): Promise<void>;
  flush(zep: Minizep): Promise<void>;
}

export interface ServiceOptions {
  searchSettings?: SearchSettings;
  audit?: (event: object) => void;
  sourceViews?: boolean;
  projects?: () => Promise<string[]>;
  refreshOwner?: (id: string) => Promise<Principal | undefined>;
  zep: Minizep;
  jobs: JobQueue;
  persistence?: SnapshotWriter;
  llmLabel?: string;
  storeLabel?: string;
  /**
   * The background retry gives a failed episode up after this many attempts
   * (default 3); retry_failed still takes it.
   */
  retryMax?: number;
  retryIntervalMs?: number;
}

/** Failed episodes one background retry pass takes at most. */
const RETRY_BATCH = 5;

/** The methodology the memory_guide tool and GET /v1/guide return; resolves from src/server and dist/server alike. */
const GUIDE = new URL('../../docs/MEMORY-GUIDE.md', import.meta.url);

/* ---------------- result rows ---------------- */

export interface FactRow {
  uuid: string;
  relation: string;
  source: string;
  target: string;
  source_uuid: string;
  target_uuid: string;
  fact: string;
  valid_at: string | null;
  invalid_at: string | null;
  created_at: string;
  expired_at: string | null;
  /** episodes this fact was extracted from, oldest first */
  episodes: string[];
  /** fused retrieval score, on search results only */
  score: number | null;
  /** why the fact was ended or retracted (attributes.invalidatedBy) */
  reason: string | null;
  /** the supporting episodes that name their authoritative record, oldest first; absent when none does */
  sources?: FactSource[];
  writers?: { episode: string; source_id: string; label: string }[];
}

/** Where an episode's authoritative record is (EpisodicNode.sourceRef), as the API spells it. */
export interface SourceRefRow {
  path?: string;
  commit?: string;
  job_id?: string;
  url?: string;
  sha256?: string;
}

/** A supporting episode of a fact, with the record it points to. */
export interface FactSource {
  episode: string;
  name: string;
  source_ref: SourceRefRow;
}

/** A fact as the graph shows it at one (at, as_of) instant. */
export interface GraphEdge extends Omit<FactRow, 'score'> {
  state: FactState;
  /** invalid_at as it was known at as_of (null: no end known then) */
  ends_at: string | null;
  /** a correction made after as_of exists (expired_at > as_of) */
  revised_later: boolean;
}

export interface GraphNode extends EntityRow {
  /** the first label that is not "Entity", else "Entity" */
  label: string;
  /** number of returned edges touching this node */
  degree: number;
}

export interface EntityRow {
  uuid: string;
  name: string;
  labels: string[];
  summary: string;
  created_at: string;
}

export interface EpisodeRow {
  uuid: string;
  group_id: string;
  name: string;
  source: string;
  source_description: string;
  content: string;
  valid_at: string;
  created_at: string;
  /** records written before statuses were persisted count as processed */
  status: 'pending' | 'processed' | 'failed' | 'forgotten';
  /** why it failed, or why it was forgotten */
  error: string | null;
  /** processing attempts so far (retries included) */
  attempts: number;
  /** Authenticated origin, independent of the supplied document reference. */
  writer?: EpisodicNode['writer'];
  source_ref: SourceRefRow | null;
}

export interface JobRow {
  id: string;
  status: Job['status'];
  /**
   * queued, waiting_for_group_lock, extracting, embedding, judging, writing
   * (see IngestStage), then done, failed or cancelled
   */
  stage: string;
  /** e.g. "held by job 1a2b3c4d", "LLM attempt 2, max_tokens=16000", "3/7 facts" */
  stage_detail: string | null;
  label: string;
  group_id: string | null;
  episode_uuid: string | null;
  created_at: string;
  /** when it left the queue (it may still wait for the group's lock) */
  started_at: string | null;
  finished_at: string | null;
  /** since it was queued, until it finished or now */
  elapsed_ms: number;
  error: string | null;
  result: unknown;
}

export interface AddMemoryOutcome {
  /** 'queued': async mode, the episode is stored as pending and a job will process it */
  status: 'processed' | 'failed' | 'duplicate' | 'queued';
  group_id: string;
  episode_uuid: string;
  job_id: string | null;
  error: string | null;
  entities: string[];
  facts: FactRow[];
  reinforced: FactRow[];
  invalidated: FactRow[];
  /**
   * known entities a longer mention of the text was filed under ("unified
   * KEEP" under "KEEP"): they may be different things, worth a check
   */
  resolved: { mention: string; entity: string }[];
  /**
   * extracted candidates discarded: entities that are only a literal value with
   * no fact on them, facts and invalidations naming an unresolvable entity
   */
  dropped: { entities: number; facts: number; invalidations: number };
}

const iso = (d: Date | undefined): string | null => (d ? d.toISOString() : null);

export function factRow(r: FactWithContext): FactRow {
  const f = r.fact;
  return {
    uuid: f.uuid,
    relation: f.name,
    source: r.sourceName,
    target: r.targetName,
    source_uuid: f.sourceNodeUuid,
    target_uuid: f.targetNodeUuid,
    fact: f.fact,
    valid_at: iso(f.validAt),
    invalid_at: iso(f.invalidAt),
    created_at: f.createdAt.toISOString(),
    expired_at: iso(f.expiredAt),
    episodes: [...f.episodes],
    score: r.score ?? null,
    reason: typeof f.attributes?.invalidatedBy === 'string' ? f.attributes.invalidatedBy : null,
  };
}

/** The fact row plus its state at (at, asOf); undefined when it was not known at asOf. */
function graphEdge(r: FactWithContext, at: Date, asOf: Date): GraphEdge | undefined {
  const view = factView(r.fact, at, asOf);
  if (!view) return undefined;
  const { score: _score, ...row } = factRow(r);
  return { ...row, state: view.state, ends_at: iso(view.endsAt), revised_later: view.revisedLater };
}

/** The first label that is not the generic "Entity" (the graph colours by it). */
function primaryLabel(labels: readonly string[]): string {
  return labels.find((l) => l !== 'Entity') ?? 'Entity';
}

const STATE_ORDER: Record<FactState, number> = { active: 0, future: 1, ended: 2, retracted: 3 };

/** Plain code-unit order (ISO timestamps sort chronologically this way). */
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** At most `n` items spread evenly over the sorted list, keeping its first and last. */
function spread<T>(sorted: T[], n: number): T[] {
  if (sorted.length <= n) return sorted;
  return Array.from({ length: n }, (_, i) => sorted[Math.round((i * (sorted.length - 1)) / (n - 1))]);
}

/** Distinct instants as sorted ISO strings. */
function instants(dates: (Date | undefined)[]): string[] {
  return [...new Set(dates.filter((d): d is Date => !!d).map((d) => d.getTime()))]
    .sort((a, b) => a - b)
    .map((ms) => new Date(ms).toISOString());
}

function entityRow(e: EntityNode): EntityRow {
  return { uuid: e.uuid, name: e.name, labels: e.labels, summary: e.summary, created_at: e.createdAt.toISOString() };
}

function writerCounts(episodes: EpisodicNode[]) {
  const sources = new Map<string, { id: string; label: string; model?: string; count: number }>();
  for (const e of episodes) {
    const w = e.writer;
    if (!w || e.status === 'forgotten') continue;
    const row = sources.get(w.source_id) ?? { id: w.source_id, label: w.label, model: w.model, count: 0 };
    row.count++;
    sources.set(row.id, row);
  }
  return [...sources.values()].sort((a,b) => b.count - a.count || cmp(a.id,b.id));
}

function episodeRow(e: EpisodicNode): EpisodeRow {
  return {
    uuid: e.uuid,
    group_id: e.groupId,
    name: e.name,
    source: e.source,
    ...(e.writer && { writer: e.writer }),
    source_description: e.sourceDescription,
    content: e.content,
    valid_at: e.validAt.toISOString(),
    created_at: e.createdAt.toISOString(),
    status: e.status ?? 'processed',
    error: e.error ?? null,
    attempts: e.attempts ?? 0,
    source_ref: e.sourceRef ? sourceRefRow(e.sourceRef) : null,
  };
}

function sourceRefRow(r: SourceRef): SourceRefRow {
  const { jobId, ...rest } = r;
  return { ...rest, ...(jobId !== undefined ? { job_id: jobId } : {}) };
}

function sourceRefOf(r: SourceRefRow): SourceRef {
  const { job_id, ...rest } = r;
  return { ...rest, ...(job_id !== undefined ? { jobId: job_id } : {}) };
}

function jobRow(j: Job, stageDetail = j.stageDetail): JobRow {
  return {
    id: j.id,
    status: j.status,
    stage: j.stage,
    stage_detail: stageDetail ?? null,
    label: j.label,
    group_id: j.group ?? null,
    episode_uuid: j.ref ?? null,
    created_at: j.createdAt.toISOString(),
    started_at: iso(j.startedAt),
    finished_at: iso(j.finishedAt),
    elapsed_ms: (j.finishedAt ?? new Date()).getTime() - j.createdAt.getTime(),
    error: j.error ?? null,
    result: j.result ?? null,
  };
}

/** How a job's processing names itself to a job waiting behind it for the group's lock. */
const jobHolder = (j: Job) => `job ${j.id.slice(0, 8)}`;

/** Why a finished job cannot be cancelled, and what to do instead. */
function finishedJob(j: Job): string {
  const ep = j.ref ? ` ${j.ref.slice(0, 8)}` : '';
  const why = `job ${j.id.slice(0, 8)} already ${j.status}: a finished job cannot be cancelled`;
  if (j.status === 'succeeded') return `${why}; forget_episode${ep} takes back what it wrote`;
  if (j.status === 'failed') return `${why}; its episode${ep} is kept as failed for a retry: forget_episode it if it is not wanted`;
  return why;
}

/* ---------------- input shapes (shared by MCP tools and REST) ---------------- */

const groupId = z.string().optional().describe("Memory namespace (default: the token's default group)");
const instant = (what: string) => z.string().optional().describe(`ISO-8601 instant: ${what}`);
const asOf = instant('what the graph knew at that time (knowledge time, default now)');
/**
 * Bounded: a source_ref names a record, it does not hold it. One line: it is
 * printed into the fact lines every reader of the group gets, where a line
 * break would let a writer add a fact line of its own. Checked with refine,
 * not regex: a regex becomes a JSON Schema "pattern" in the tool list, and
 * OpenAI refuses every tool when one pattern uses \p{...}.
 */
const ONE_LINE = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const refField = (max: number, what: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !ONE_LINE.test(v), 'no line breaks or control characters')
    .optional()
    .describe(what);
const sourceRef = z
  .strictObject({
    path: refField(500, 'Path of the file, e.g. docs/results/cp8.md'),
    commit: refField(100, 'Commit the file is read at'),
    job_id: refField(100, 'Job, run or array id, e.g. "slurm 866"'),
    url: refField(2000, 'URL of the record'),
    sha256: refField(128, 'Checksum of the file'),
  })
  .refine((r) => Object.values(r).some((v) => v !== undefined), 'give at least one of path, commit, job_id, url, sha256')
  .optional()
  .describe(
    'The authoritative record this note summarises: shown on its facts, never sent to the extraction LLM',
  );

export const shapes = {
  move: { reextract:z.boolean().optional(), group_id:z.string().min(1).max(256),target_group:z.string().min(1).max(256),episode_ids:z.array(z.string().uuid()).min(1).max(500) },
  executeMove: { preview_id:z.string().uuid(),approval:z.string().min(1).max(256) },
  previewDeletion: {
    group_id: z.string().min(1).max(256),
    episode_ids: z.array(z.string().uuid()).min(1).max(500).optional(),
    clear_group: z.boolean().optional(),
  },
  confirmDeletion: { preview_id: z.string().uuid() },
  addMemory: {
    content: z.string().min(1).describe('The text to remember (a message, note, or document excerpt)'),
    group_id: groupId,
    valid_at: instant('when this happened in the real world (defaults to now)'),
    source: z.enum(['text', 'json', 'markdown']).optional(),
    name: z.string().optional().describe('Short label for this episode'),
    idempotency_key: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Caller-chosen key: a resend with the same key is a duplicate, whatever its content'),
    source_ref: sourceRef,
    async: z
      .boolean()
      .optional()
      .describe(
        'Store the episode and return a job id immediately instead of waiting. ' +
          'Extraction typically takes 1-2 minutes with a reasoning model; poll memory_job_status ' +
          '(cancel_job stops it).',
      ),
  },
  cancelJob: {
    job_id: z.string().min(1).describe('The job id add_memory returned, or a prefix of at least 8 characters'),
  },
  search: {
    query: z.string().min(1),
    group_id: groupId,
    limit: z.number().int().min(1).max(50).optional(),
    at: instant('return only facts true at that time'),
    as_of: asOf,
    include_historical: z.boolean().optional().describe('Include facts that are no longer true'),
  },
  factsAbout: {
    entity: z.string().min(1).describe('Entity name, e.g. "Alice" (partial names are resolved)'),
    group_id: groupId,
    at: instant('return only facts true at that time'),
    as_of: asOf,
    include_historical: z.boolean().optional(),
    limit: z.number().int().min(1).max(100).optional(),
  },
  factsAt: {
    at: instant('the valid time to look at (default now)'),
    as_of: asOf,
    group_id: groupId,
    limit: z.number().int().min(1).max(1000).optional().describe('Maximum facts returned (default 100)'),
  },
  entities: {
    offset: z.number().int().min(0).optional(),
    query: z.string().optional().describe('Substring of the name or summary'),
    group_id: groupId,
    limit: z.number().int().min(1).max(200).optional(),
  },
  episodes: {
    query: z.string().max(500).optional().describe('Substring of title, content, note ID or evidence reference'),
    status: z.enum(['pending', 'processed', 'failed', 'forgotten']).optional(),
    format: z.enum(['text','json','markdown']).optional(),
    reference: z.enum(['any','none','path','url','job_id','commit','sha256']).optional(),
    as_of: asOf,
    source_id: z.string().max(100).optional(),
    offset: z.number().int().min(0).optional(),
    group_id: groupId,
    limit: z.number().int().min(1).max(100).optional(),
  },
  episode: {
    id: z.string().min(1).describe('Episode uuid, or a prefix of at least 8 characters'),
    group_id: groupId,
  },
  invalidateFact: {
    uuid: z.string().min(1).describe('Fact uuid, or a prefix of at least 8 characters'),
    reason: z.string().min(1).describe('Why the fact no longer holds (kept for auditing)'),
    at: instant('when it stopped being true (default now)'),
    retract: z.boolean().optional().describe('The fact was never true: remove it from every point in time'),
    group_id: groupId,
  },
  reopenFact: {
    uuid: z.string().min(1).describe('Fact uuid, or a prefix of at least 8 characters'),
    reason: z.string().min(1).describe('Why the fact still holds (kept for auditing)'),
    invalid_at: instant('when it really stopped being true, if it did (default: still true)'),
    group_id: groupId,
  },
  forgetEpisode: {
    id: z.string().min(1).describe('Episode uuid, or a prefix of at least 8 characters'),
    reason: z.string().min(1).describe('Why the note is wrong or not wanted (kept for auditing)'),
    group_id: groupId,
  },
  group: {
    group_id: groupId,
  },
  graph: {
    group_id: groupId,
    at: instant('the valid time to look at (default now)'),
    as_of: asOf,
    history: z.boolean().optional().describe('Also facts that are not active at `at`, each with its state'),
    isolated: z
      .boolean()
      .optional()
      .describe('Also entities known at `as_of` that no returned fact touches, newest first, up to `limit` nodes in all'),
    limit: z.number().int().min(1).max(2000).optional().describe('Maximum facts returned (default 500)'),
  },
  entity: {
    id: z.string().min(1).describe('Entity uuid, or a prefix of at least 8 characters'),
    group_id: groupId,
    at: instant('the valid time the fact states refer to (default now)'),
    as_of: asOf,
  },
};

type Input<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;
export type AddMemoryInput = Input<typeof shapes.addMemory>;
export type SearchInput = Input<typeof shapes.search>;
export type FactsAboutInput = Input<typeof shapes.factsAbout>;
export type FactsAtInput = Input<typeof shapes.factsAt>;
export type EntitiesInput = Input<typeof shapes.entities>;
export type EpisodesInput = Input<typeof shapes.episodes>;
export type EpisodeInputShape = Input<typeof shapes.episode>;
export type InvalidateFactInputShape = Input<typeof shapes.invalidateFact>;
export type ReopenFactInputShape = Input<typeof shapes.reopenFact>;
export type ForgetEpisodeInputShape = Input<typeof shapes.forgetEpisode>;
export type CancelJobInput = Input<typeof shapes.cancelJob>;
export type GroupInput = Input<typeof shapes.group>;
export type GraphInput = Input<typeof shapes.graph>;
export type EntityInput = Input<typeof shapes.entity>;

/** An ISO-8601 instant from a request, or undefined when absent. */
function parseInstant(value: string | undefined, field: string): Date | undefined {
  if (value === undefined || value === '') return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new ServiceError(400, `invalid ${field}: expected an ISO-8601 timestamp`);
  return d;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MIN_PREFIX = 8;

/** The one record whose uuid is `id` or starts with it (at least 8 characters). */
function pickByPrefix<T extends { uuid: string }>(rows: T[], id: string, what: string): T {
  const matches = rows.filter((r) => r.uuid.startsWith(id));
  if (matches.length === 0) throw new ServiceError(404, `${what} not found`);
  if (matches.length > 1) {
    throw new ServiceError(400, `ambiguous ${what} id: ${matches.length} match "${id}", give more characters`);
  }
  return matches[0];
}

function normaliseId(raw: string, what: string): string {
  const id = raw.trim().toLowerCase();
  if (id.length < MIN_PREFIX) {
    throw new ServiceError(400, `${what} id must be a uuid or a prefix of at least ${MIN_PREFIX} characters`);
  }
  return id;
}

/* ---------------- the service ---------------- */

export class MemoryService {
  private readonly refreshOwner?: ServiceOptions['refreshOwner'];
  private readonly projects?: () => Promise<string[]>;
  private projected = false;
  private activeReplays = 0;
  readonly sourceViews: boolean;
  private readonly projections = new Map<string, { digest: string; pending: Promise<MemoryService> }>();
  private readonly searchSettings?: SearchSettings;
  private readonly audit?: ServiceOptions['audit'];
  readonly zep: Minizep;
  readonly jobs: JobQueue;
  readonly llmLabel: string;
  readonly storeLabel: string;
  readonly retryMax: number;
  readonly retryIntervalMs?: number;
  private readonly persistence?: SnapshotWriter;
  /** synchronous ingestions in progress: shutdown waits for them like for jobs */
  private readonly inflight = new Set<Promise<unknown>>();
  /** a background retry pass is running (the next tick skips instead of piling up) */
  private sweeping = false;
  /** the background retry was stopped (shutdown): a pass under way takes no further episode */
  private retryStopped = false;

  constructor(opts: ServiceOptions) {
    this.sourceViews = opts.sourceViews ?? false;
    this.projects = opts.projects;
    this.refreshOwner = opts.refreshOwner;
    this.searchSettings = opts.searchSettings;
    this.audit = opts.audit;
    this.zep = opts.zep;
    this.jobs = opts.jobs;
    this.persistence = opts.persistence;
    this.llmLabel = opts.llmLabel ?? 'unknown';
    this.storeLabel = opts.storeLabel ?? 'unknown';
    this.retryMax = opts.retryMax ?? 3;
    this.retryIntervalMs = opts.retryIntervalMs;
  }

  async quality(p:Principal, input:GroupInput) {
    const group = resolveGroup(p,input.group_id);
    const view = await this.readView(p,group);
    const allowed = (await this.visibleGroups(p)) ?? (await this.storedGroups());
    const projects = (await this.projects?.() ?? []).filter(g=>permits(p,g));
    const names = [...new Set([...allowed,...projects,group])];
    return inspectQuality(group,await view.cleanupData(group,true),names);
  }

  private readonly moves = new Map<string, {
    actor:string; from:string; to:string; ids:string[]; digest:string; until:number; reextract:boolean;
  }>();

  private checkMove(p:Principal, from:string, to:string) {
    if (!p.tokenId || p.readSources) throw new ServiceError(403,'owner login required');
    if (!from || !to || from===to || from.includes('*') || to.includes('*'))
      throw new ServiceError(400,'choose two different projects');
    for(const g of [from,to]) {
      resolveGroup(p,g,'manage');
      const jobs = this.jobs.statsFor(j=>j.group===g);
      if(jobs.running || jobs.queued) throw new ServiceError(409,'wait for active jobs');
    }
  }

  async previewMove(p:Principal, input:Input<typeof shapes.move>) {
    const {group_id:from,target_group:to,episode_ids:ids}=input;
    this.checkMove(p,from,to);
    const [source,target]=await Promise.all([this.cleanupData(from),this.cleanupData(to)]);
    const {data,blocks:initial}=planTransfer(source,target,ids);
    const canSplit=initial.length>0 && initial.every(k=>['shared_entity','shared_fact','name_conflict'].includes(k));
    const reextract=canSplit && input.reextract===true;
    const blocks=reextract?[]:initial;
    const preview_id=randomUUID();
    const now=Date.now();
    for(const [id,plan] of this.moves) if(plan.until<=now) this.moves.delete(id);
    if (this.moves.size>=256) throw new ServiceError(429,'too many previews');
    if (!blocks.length) this.moves.set(preview_id,{
      actor:p.id,from,to,reextract,ids:[...ids],digest:digestGroup(source)+digestGroup(target),until:now+300000,
    });
    return {from,to,blocks,can_split:canSplit,reextract,preview_id:blocks.length?null:preview_id,notes:data.episodes.map(e=>({id:e.uuid,name:e.name})),
      entities:data.entities.length, facts:data.facts.length};
  }

  async executeMove(p:Principal, input:Input<typeof shapes.executeMove>) {
    const item=this.moves.get(input.preview_id);
    if(!item || item.actor!==p.id || item.until<=Date.now()) throw new ServiceError(404,'preview expired');
    const {from,to,ids,digest}=item;
    if(input.approval!==to) throw new ServiceError(400,'destination does not match');
    this.checkMove(p,from,to);
    this.moves.delete(input.preview_id);
    // No provider call while holding graph or SQL locks. Verify both digests again at commit.
    let rebuilt: {source:GroupData;target:GroupData} | undefined;
    if(item.reextract){
      const source=await this.cleanupData(from),target=await this.cleanupData(to);
      if(digestGroup(source)+digestGroup(target)!==digest) throw new ServiceError(409,'preview changed');
      const selected=new Set(ids);
      const clean=await this.zep.ingest.subtract(from,source,source.episodes.filter(e=>!selected.has(e.uuid)));
      const merged=await this.zep.ingest.mergeSelected(to,target,source.episodes.filter(e=>selected.has(e.uuid)));
      rebuilt={source:clean,target:merged};
    }
    await this.zep.ingest.withTransferLocks(from,to,async store=>{
      if(!store.transfer) throw new ServiceError(409,'store does not support transfers');
      const read = async (g:string) => ({episodes:await store.getEpisodes(g), entities:await store.getEntities(g), facts:await store.getFacts(g)});
      const source=await read(from), target=await read(to);
      const {data,blocks}=planTransfer(source,target,ids);
      if ((!rebuilt && blocks.length) || digestGroup(source)+digestGroup(target)!==digest)
        throw new ServiceError(409,'project changed, preview again');
      const actor=await this.refreshOwner?.(item.actor);
      if(!actor || item.until<=Date.now()) throw new ServiceError(403,'expired or revoked');
      this.checkMove(actor,from,to);
      if (rebuilt) {
        if (!store.replaceGroup) throw new ServiceError(409,'cannot rebuild this store');
        await store.replaceGroup(from,rebuilt.source);
        await store.replaceGroup(to,rebuilt.target);
      } else await store.transfer(from,to,data);
    });
    this.projections.clear();
    this.jobs.purgeFinished(from);
    this.audit?.({action:'move',actor:p.id,from,to,count:ids.length,reextracted:item.reextract});
    await this.persistence?.save(this.zep);
    return {from,to,moved:ids.length};
  }

  private readonly deletions = new Map<string, {
    owner: string; group: string; ids?: string[]; digest: string; expires: number; approved: boolean;
  }>();

  private deletionInfo(group: string, data: GroupData, ids?: string[]) {
    const selected = new Set(ids);
    const retained = ids ? data.episodes.filter(e => !selected.has(e.uuid)) : [];
    if (ids && selected.size !== data.episodes.length - retained.length)
      throw new ServiceError(409, 'selection changed or outside this project');
    const {queued, running} = this.jobs.statsFor(j => j.group === group);
    if (queued || running || data.episodes.some(e => e.status === 'pending'))
      throw new ServiceError(409, 'wait for pending writes to finish before cleanup');
    const summary = {
      group_id: group, delete_episodes: data.episodes.length - retained.length, retain_episodes: retained.length,
      replace_facts: data.facts.length, replace_entities: data.entities.length,
      effect: retained.length ? 'Remove selected evidence and its exclusive relations. Preserve shared facts and unrelated history. Unverifiable summaries are cleared.'
        : 'Permanently erase all project notes, entities and facts. Keep permissions, settings and subgroups.',
      episode_ids: ids,
    };
    return { retained, digest: digestGroup(data), summary };
  }

  private async cleanupData(group: string, omitVectors = false) {
    const store = this.zep.store;
    return { episodes: await store.getEpisodes(group), entities: await store.getEntities(group,omitVectors), facts: await store.getFacts(group,omitVectors) };
  }

  async previewDeletion(p: Principal, input: Input<typeof shapes.previewDeletion>) {
    const group = resolveGroup(p, input.group_id, 'manage');
    if (!p.tokenId || p.readSources) throw new ServiceError(403, 'sign in as a project owner');
    if ((input.clear_group === true) === !!input.episode_ids)
      throw new ServiceError(400, 'choose either explicit episode_ids or clear_group=true');
    const { digest, summary } = this.deletionInfo(group, await this.cleanupData(group), input.episode_ids);
    for (const [id, item] of this.deletions) if (item.expires <= Date.now()) this.deletions.delete(id);
    if (this.deletions.size >= 512) throw new ServiceError(429, 'too many pending previews');
    const preview_id = randomUUID();
    this.deletions.set(preview_id, { owner: p.id, group, ids: input.episode_ids, digest, expires: Date.now() + 300000, approved: false });
    return { ...summary, preview_id, review: '/ui?deletion=' + preview_id };
  }

  private deletion(p: Principal, id: string) {
    const plan = this.deletions.get(id);
    if (!plan || plan.owner !== p.id || plan.expires <= Date.now() || p.readSources)
      throw new ServiceError(404, 'unknown or expired preview for this credential');
    resolveGroup(p, plan.group, 'manage');
    return plan;
  }

  async reviewDeletion(p: Principal, id: string, approval?: string) {
    const plan = this.deletion(p, id);
    const { digest, summary } = this.deletionInfo(plan.group, await this.cleanupData(plan.group), plan.ids);
    if (digest !== plan.digest) throw new ServiceError(409, 'group changed, preview again');
    if (approval === plan.group) plan.approved = true;
    return summary;
  }

  async confirmDeletion(p: Principal, id: string) {
    const plan = this.deletion(p, id);
    if (!plan.approved) throw new ServiceError(403, 'approve this preview on the web first');
    this.deletions.delete(id);
    await this.zep.ingest.replaceAfterDeletion(plan.group, async data => {
      const { retained, digest } = this.deletionInfo(plan.group, data, plan.ids);
      if (digest !== plan.digest || plan.expires <= Date.now()) throw new ServiceError(409, 'preview changed or expired');
      return retained;
    }, async () => {
      const owner = await this.refreshOwner?.(plan.owner);
      if (!owner || owner.readSources || !permits(owner, plan.group, 'manage') || plan.expires <= Date.now())
        throw new ServiceError(403, 'approval expired or owner access revoked');
    });
    this.projections.clear();
    this.jobs.purgeFinished(plan.group);
    this.audit?.({action:plan.ids?'delete':'clear',actor:p.id,group:plan.group,count:plan.ids?.length});
    await this.persistence?.save(this.zep);
    return { group_id: plan.group, deleted: true };
  }

  /* ---------- ingestion ---------- */

  async addMemory(p: Principal, input: AddMemoryInput): Promise<AddMemoryOutcome> {
    const group = resolveGroup(p, input.group_id, 'write');
    const episodeInput: EpisodeInput = {
      groupId: group,
      writer: p.writer,
      content: input.content,
      source: input.source,
      name: input.name,
      validAt: parseInstant(input.valid_at, 'valid_at'),
      idempotencyKey: input.idempotency_key,
      ...(input.source_ref ? { sourceRef: sourceRefOf(input.source_ref) } : {}),
    };

    if (!input.async) {
      const result = await this.track(this.zep.ingest.addEpisode(episodeInput));
      this.persistence?.schedule(this.zep);
      return this.outcome(group, result);
    }

    // durable before the job id is handed out: the episode is stored as
    // pending (and snapshotted), so a crash or shutdown cannot lose it
    const { episode, duplicate } = await this.track(this.zep.ingest.saveEpisode(episodeInput));
    if (duplicate) return this.outcome(group, { ...emptyResult(episode), status: 'duplicate', duplicate: true });
    const job = this.enqueue(episode, 'add_memory');
    await this.persistence?.save(this.zep);
    return { ...(await this.outcome(group, emptyResult(episode))), status: 'queued', job_id: job.id };
  }

  /**
   * Re-enqueue the episodes a previous process saved but never processed.
   * Legacy records without a status count as processed and are left alone.
   */
  async recoverPending(): Promise<number> {
    const pending = await this.zep.ingest.recoverPending();
    for (const ep of pending) this.enqueue(ep, 'recover');
    return pending.length;
  }

  async retryFailed(p: Principal, input: GroupInput) {
    const group = resolveGroup(p, input.group_id, 'write');
    const r = await this.track(this.zep.ingest.retryFailed(group));
    this.persistence?.schedule(this.zep);
    return { group_id: group, retried: r.retried, succeeded: r.succeeded, still_failing: r.stillFailing };
  }

  /**
   * One pass of the background retry, over every group: the oldest failed
   * episodes tried fewer than `retryMax` times, at most `batch` of them, each
   * through the group's lock like any processing. A pass while another is
   * still running does nothing. A retry holds the group's lock for as long as
   * its LLM calls take, so it stays out of the way of a user's write: a group
   * with an async write queued or running is left for a later pass, and a
   * retry under way gives way to any write that comes in for its group (its
   * LLM calls are aborted, and the episode stays failed without counting the
   * attempt, for a later pass).
   */
  async retrySweep(batch = RETRY_BATCH): Promise<{ retried: number; succeeded: number; still_failing: number }> {
    if (this.sweeping) return { retried: 0, succeeded: 0, still_failing: 0 };
    this.sweeping = true;
    try {
      const r = await this.track(
        this.zep.ingest.retryFailed(undefined, {
          maxAttempts: this.retryMax,
          limit: batch,
          background: true,
          skipGroup: (group) => {
            const { queued, running } = this.jobs.statsFor((j) => j.group === group);
            return this.retryStopped || queued + running > 0;
          },
        }),
      );
      if (r.retried) this.persistence?.schedule(this.zep);
      return { retried: r.retried, succeeded: r.succeeded, still_failing: r.stillFailing };
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Run retrySweep every `everyMs` (0: never) until the returned function is
   * called, which also cancels the retry under way and ends its pass (the
   * episodes stay failed, for the next start). The timer does not keep the
   * process alive; a pass in progress is waited for by drain() like any
   * ingestion.
   */
  retryEvery(everyMs: number, log: (msg: string) => void = () => undefined): () => void {
    if (everyMs <= 0) return () => undefined;
    const timer = setInterval(() => {
      this.retrySweep().then(
        (r) => {
          if (r.retried) {
            log(`retried ${r.retried} failed episode(s): ${r.succeeded} succeeded, ${r.still_failing} still failing`);
          }
        },
        (err) => log(`background retry failed: ${(err as Error)?.message ?? err}`),
      );
    }, everyMs);
    timer.unref();
    return () => {
      clearInterval(timer);
      this.retryStopped = true;
      this.zep.ingest.cancelBackground();
    };
  }

  /**
   * A job processing a saved episode; a failed extraction fails the job. The
   * job shows the stage the pipeline reports, and cancelJob aborts it.
   */
  private enqueue(episode: EpisodicNode, label: string): Job {
    const group = episode.groupId;
    return this.jobs.submit(
      `${label}:${group}`,
      async (job, signal) => {
        try {
          const r = await this.zep.ingest.processEpisode(episode.uuid, {
            signal,
            holder: jobHolder(job),
            onProgress: ({ stage, detail }) => {
              job.stage = stage;
              job.stageDetail = detail;
            },
          });
          if (r.status === 'failed') {
            throw new Error(`extraction failed: ${r.error ?? 'unknown error'} (episode stored for retry)`);
          }
          if (r.episode.status === 'forgotten') throw new Error('the episode was forgotten before it was processed');
          return await this.outcome(group, r);
        } finally {
          this.persistence?.schedule(this.zep);
        }
      },
      { group, ref: episode.uuid },
    );
  }

  job(p: Principal, rawId: string): JobRow {
    return this.jobRow(this.findJob(p, rawId));
  }

  listJobs(p: Principal, limit = 20): JobRow[] {
    return this.jobs.list(limit, (j) => this.canSee(p, j)).map((j) => this.jobRow(j));
  }

  /**
   * Stop an async write that has not finished, for a caller that may write to
   * its group. A queued job never runs; a running one is aborted, and its
   * pipeline writes nothing after that (its writes are atomic). Its episode
   * is then kept as 'forgotten', "cancelled before processing" (no LLM call
   * had started) or "cancelled while processing". A finished job is a 409,
   * and so is one whose writes were under way: forget_episode takes those
   * back.
   */
  async cancelJob(p: Principal, input: CancelJobInput) {
    const job = this.findJob(p, input.job_id);
    if (job.group === undefined || job.ref === undefined) throw new ServiceError(409, 'only a memory write can be cancelled');
    const group = resolveGroup(p, job.group, 'write');
    if (job.status !== 'queued' && job.status !== 'running') throw new ServiceError(409, finishedJob(job));
    // read in the same tick as the abort below: the stage cannot move in between
    const started = job.stage !== 'queued' && job.stage !== 'waiting_for_group_lock';
    const settled = await this.jobs.cancel(job.id, new Error(`cancelled ${started ? 'while' : 'before'} processing`));
    if (settled?.status !== 'cancelled') throw new ServiceError(409, finishedJob(job));
    try {
      const episode = await this.zep.ingest.cancelEpisode(job.ref, { groupId: group, reason: job.error ?? 'cancelled' });
      this.persistence?.schedule(this.zep);
      return { group_id: group, job: this.jobRow(job), episode: episodeRow(episode) };
    } catch (err) {
      throw asServiceError(err);
    }
  }

  /** The job the caller may see whose id is `rawId` or starts with it (at least 8 characters). */
  private findJob(p: Principal, rawId: string): Job {
    const id = rawId.trim().toLowerCase();
    const exact = this.jobs.get(id);
    if (exact && this.canSee(p, exact)) return exact;
    if (id.length >= MIN_PREFIX) {
      const matches = this.jobs.list(Infinity, (j) => j.id.startsWith(id) && this.canSee(p, j));
      if (matches.length === 1) return matches[0];
    }
    // someone else's job is indistinguishable from a missing one
    throw new ServiceError(404, 'job not found');
  }

  /** The job's row; one waiting for its group's lock says what holds it now. */
  private jobRow(j: Job): JobRow {
    const holder = j.stage === 'waiting_for_group_lock' && j.group ? this.zep.ingest.lockHolder(j.group) : undefined;
    // (for a moment after it enters, the job holds the lock itself)
    return jobRow(j, holder && holder !== jobHolder(j) ? `held by ${holder}` : j.stageDetail);
  }

  private canSee(p: Principal, job: Job): boolean {
    if (p.readSources) return false;
    return job.group === undefined ? unrestricted(p) : permits(p, job.group, 'read');
  }

  /* ---------- queries ---------- */

  // Never use the unfiltered graph to answer a restricted request. Single-flight
  // replay is bounded, keyed by the exact evidence set and rechecked on reads.
  private async materialize(group: string, key: string, notes: EpisodicNode[], digest:string,
    fingerprint: (notes:EpisodicNode[])=>string) {
    const store = this.zep.store;
    const prior = this.projections.get(key);
    let prefix = await store.readViewSnapshot?.(group,key);
    if (!store.readViewSnapshot && prior) {
      const previous = await prior.pending.catch(()=>null);
      if (previous) prefix = {length:(await previous.zep.store.getEpisodes(group)).length,
        digest:prior.digest, graph:previous.zep.snapshot()};
    }
    if (prefix && (prefix.length>notes.length || prefix.digest!==fingerprint(notes.slice(0,prefix.length))))
      prefix=undefined;
    const view = await this.zep.projectSources(notes,prefix);
    if (notes.length && store.saveViewSnapshot && prefix?.digest!==digest) {
      const graph = JSON.stringify({entities:await view.store.getEntities(group),facts:await view.store.getFacts(group)});
      await store.saveViewSnapshot(group,key,notes.map(n=>n.uuid),{length:notes.length,digest,graph});
    }
    return view;
  }

  private async readView(p: Principal, requested?: string): Promise<MemoryService> {
    const group = resolveGroup(p, requested);
    if (!p.readSources) return this;
    if (!this.sourceViews) throw new ServiceError(403, 'source-limited access: use list_episodes and get_episode');
    const selected = async () => (await this.zep.store.getEpisodes(group))
      .filter(e => this.readable(p, e))
      .sort((a,b) => +a.createdAt - +b.createdAt || cmp(a.uuid,b.uuid));
    const fingerprint = (notes: EpisodicNode[]) => createHash('sha256').update(JSON.stringify(notes)).digest('hex');
    const notes = await selected();
    // Unknown IDs do not produce distinct caches or extra model work.
    const key = createHash('sha256').update(JSON.stringify([
      'v1',group, this.zep.store.embeddingDims, process.env.MINIZEP_EMBED_MODEL,
      process.env.MINIZEP_LLM_MODEL, [...new Set(notes.map(e=>e.writer!.source_id))].sort(),
    ])).digest('hex');
    const digest = fingerprint(notes);
    let item = this.projections.get(key);
    if (item?.digest !== digest) {
      if (this.activeReplays >= 4) throw new ServiceError(503, 'Source views busy. Retry or use list_episodes.');
      this.activeReplays++;
      if (this.projections.size >= 24) this.projections.delete(this.projections.keys().next().value!);
      const pending = this.materialize(group,key,notes,digest,fingerprint).then(zep => {
        const isolated = new MemoryService({ zep, jobs: this.jobs, retryMax: this.retryMax, searchSettings: this.searchSettings });
        isolated.projected = true;
        return isolated;
      }).finally(() => { this.activeReplays--; });
      item = { digest, pending };
      this.projections.set(key, item);
    }
    try {
      const view = await item.pending;
      if (digest === fingerprint(await selected()) && this.projections.get(key) === item) {
        if (p.tokenId && this.refreshOwner) {
          const current = await this.refreshOwner(p.tokenId);
          if (!current || !permits(current, group) ||
              (current.readSources && notes.some(e => !current.readSources!.includes(e.writer!.source_id)))) {
            throw new ServiceError(403, 'source access changed');
          }
        }
        return view;
      }
    } catch (err) {
      if (err instanceof ServiceError) throw err;
      if (this.projections.get(key) === item) this.projections.delete(key);
    }
    throw new ServiceError(503, 'Source view unavailable. Retry or use list_episodes.');
  }

  private readable(p: Principal, e: EpisodicNode) {
    return !p.readSources || (!!e.writer && p.readSources.includes(e.writer.source_id) && e.status !== 'forgotten');
  }

  /** Resolve on every request. Never mutate the shared engine or cache a token's preference in an MCP session. */
  private async profiles(p: Principal, groups: string[]) {
    const [tokens, projects] = await Promise.all([
      this.searchSettings?.getProfiles('token', [p.id]),
      this.searchSettings?.getProfiles('project', groups),
    ]);
    const token = tokens?.get(p.id);
    return (group: string) => {
      const project = projects?.get(group);
      const profile = token ?? project ?? this.zep.profile;
      return {
        search_profile: profile,
        profile_source: token ? 'token' : project ? 'project' : 'server',
        token_profile: token ?? 'inherit',
        project_profile: project ?? 'inherit',
        min_cosine: this.zep.threshold(profile),
      };
    };
  }

  async search(p: Principal, input: SearchInput) {
    const view = await this.readView(p, input.group_id);
    return view.searchInView(p, input);
  }

  private async searchInView(p: Principal, input: SearchInput) {
    const group = resolveGroup(p, input.group_id);
    const settings = (await this.profiles(p, [group]))(group);
    const { results, degraded } = await this.zep.searchFactsDetailed(input.query, {
      profile: settings.search_profile,
      groupId: group,
      limit: input.limit ?? 10,
      at: parseInstant(input.at, 'at'),
      asOf: parseInstant(input.as_of, 'as_of'),
      includeHistorical: input.include_historical ?? false,
    });
    return { group_id: group, ...settings, degraded, facts: await this.withSources(results.map(factRow), group) };
  }

  async factsAbout(p: Principal, input: FactsAboutInput) {
    const view = await this.readView(p, input.group_id);
    return view.factsAboutInView(p, input);
  }

  private async factsAboutInView(p: Principal, input: FactsAboutInput) {
    const group = resolveGroup(p, input.group_id);
    const r = await this.zep.factsAboutDetailed(input.entity, {
      groupId: group,
      at: parseInstant(input.at, 'at'),
      asOf: parseInstant(input.as_of, 'as_of'),
      includeHistorical: input.include_historical ?? false,
      limit: input.limit ?? 50,
    });
    return {
      group_id: group,
      entity: r.entity ? entityRow(r.entity) : null,
      facts: await this.withSources(r.facts.map(factRow), group),
      candidates: r.candidates.map(entityRow),
    };
  }

  async factsAt(p: Principal, input: FactsAtInput) {
    const view = await this.readView(p, input.group_id);
    return view.factsAtInView(p, input);
  }

  private async factsAtInView(p: Principal, input: FactsAtInput) {
    const group = resolveGroup(p, input.group_id);
    const at = parseInstant(input.at, 'at') ?? new Date();
    const rows = await this.zep.factsAt(at, group, {
      asOf: parseInstant(input.as_of, 'as_of'),
      limit: input.limit ?? 100,
    });
    return { group_id: group, at: at.toISOString(), facts: await this.withSources(rows.map(factRow), group) };
  }

  async entities(p: Principal, input: EntitiesInput) {
    const view = await this.readView(p, input.group_id);
    return view.entitiesInView(p, input);
  }

  private async entitiesInView(p: Principal, input: EntitiesInput) {
    const group = resolveGroup(p, input.group_id);
    const q = input.query?.toLowerCase();
    const rows = (await this.zep.store.getEntities(group,true))
      .filter((e) => !q || e.name.toLowerCase().includes(q) || e.summary.toLowerCase().includes(q))
      .sort((a,b) => +a.createdAt - +b.createdAt || cmp(a.uuid,b.uuid));
    const start = input.offset ?? 0;
    const page = rows.slice(start, start + (input.limit ?? 50));
    return { group_id: group, total: rows.length, entities: page.map(entityRow) };
  }

  async episodes(p: Principal, input: EpisodesInput) {
    const group = resolveGroup(p, input.group_id);
    const q = input.query?.trim().toLowerCase();
    const known = parseInstant(input.as_of, 'as_of');
    const visible = (await this.zep.store.getEpisodes(group)).filter(e => this.readable(p, e));
    const failedInGroup = visible.filter(e => e.status === 'failed').length;
    // Derive counts after authorization and before slicing. No hidden source
    // can influence counts, including when searching by a reference.
    const matches = visible.filter(e => {
      if (known && e.createdAt > known) return false;
      if (input.format && e.source !== input.format) return false;
      if (input.source_id && (e.writer?.source_id ?? 'unknown') !== input.source_id) return false;
      const ref = e.sourceRef && sourceRefRow(e.sourceRef);
      const key = input.reference;
      if (key === 'none' && ref) return false;
      if (key === 'any' && !ref) return false;
      if (key && key !== 'any' && key !== 'none' && !ref?.[key]) return false;
      return !q || [e.uuid,e.name,e.content,...Object.values(ref ?? {})]
        .some(value => typeof value === 'string' && value.toLowerCase().includes(q));
    });
    const counts = { processed: 0, pending: 0, failed: 0, forgotten: 0 };
    for (const e of matches) counts[e.status ?? 'processed']++;
    const rows = matches.filter(e => !input.status || (e.status ?? 'processed') === input.status)
      .sort((a,b) => +b.createdAt - +a.createdAt || cmp(a.uuid,b.uuid));
    const offset = input.offset ?? 0;
    return {
      group_id: group, total: rows.length, counts, failed_in_group: failedInGroup,
      episodes: rows.slice(offset, offset + (input.limit ?? 20))
        .map(e => episodeRow(p.readSources ? { ...e, error: undefined } : e)),
    };
  }

  /** One episode with the facts it produced (first evidence) and reinforced. */
  async episode(p: Principal, input: EpisodeInputShape) {
    if (!this.sourceViews || !p.readSources) return this.episodeInView(p, input);
    // Keep raw evidence available during a provider outage.
    const view = await this.readView(p, input.group_id).catch(err => {
      if (err instanceof ServiceError && err.status === 503) return this;
      throw err;
    });
    return view.episodeInView(p, input);
  }

  private async episodeInView(p: Principal, input: EpisodeInputShape) {
    const group = resolveGroup(p, input.group_id);
    if (p.readSources && !this.projected) {
      const id = normaliseId(input.id, 'episode');
      const visible = (await this.zep.store.getEpisodes(group)).filter(e => this.readable(p, e));
      const e = pickByPrefix(visible, id, 'episode');
      return { episode: episodeRow({ ...e, error: undefined }), facts: [], reinforced: [] };
    }
    const episode = await this.findEpisode(group, input.id);
    const mine = (await this.zep.store.getFacts(group,true)).filter((f) => f.episodes.includes(episode.uuid));
    const rows = await this.withNames(mine);
    return {
      episode: episodeRow(episode),
      facts: rows.filter((r) => r.episodes[0] === episode.uuid),
      reinforced: rows.filter((r) => r.episodes[0] !== episode.uuid),
    };
  }

  async invalidateFact(p: Principal, input: InvalidateFactInputShape) {
    const group = resolveGroup(p, input.group_id, 'write');
    const id = normaliseId(input.uuid, 'fact');
    const at = parseInstant(input.at, 'at');
    const uuid = UUID_RE.test(id) ? id : pickByPrefix(await this.zep.store.getFacts(group,true), id, 'fact').uuid;
    try {
      const fact = await this.zep.ingest.invalidateFact(uuid, {
        groupId: group,
        at,
        reason: input.reason,
        retract: input.retract ?? false,
      });
      this.persistence?.schedule(this.zep);
      return { group_id: group, fact: (await this.withNames([fact]))[0] };
    } catch (err) {
      throw asServiceError(err);
    }
  }

  /**
   * Undo a wrong end or retraction: the old record is retracted and kept in
   * history, and the returned `fact` is its corrected copy (a new uuid).
   */
  async reopenFact(p: Principal, input: ReopenFactInputShape) {
    const group = resolveGroup(p, input.group_id, 'write');
    const id = normaliseId(input.uuid, 'fact');
    const invalidAt = parseInstant(input.invalid_at, 'invalid_at');
    const uuid = UUID_RE.test(id) ? id : pickByPrefix(await this.zep.store.getFacts(group,true), id, 'fact').uuid;
    try {
      const r = await this.zep.ingest.reopenFact(uuid, { groupId: group, reason: input.reason, invalidAt });
      this.persistence?.schedule(this.zep);
      const [fact, previous] = await this.withNames([r.fact, r.previous]);
      return { group_id: group, fact, previous };
    } catch (err) {
      throw asServiceError(err);
    }
  }

  /**
   * Take back what one episode contributed (see IngestPipeline.forgetEpisode):
   * the facts only it supported are retracted, the others lose it as
   * evidence, the facts it closed are reopened unless a later value still
   * holds, the summaries it wrote last are put back, and it becomes
   * 'forgotten'.
   */
  async forgetEpisode(p: Principal, input: ForgetEpisodeInputShape) {
    const group = resolveGroup(p, input.group_id, 'write');
    const episode = await this.findEpisode(group, input.id);
    try {
      const r = await this.zep.ingest.forgetEpisode(episode.uuid, { groupId: group, reason: input.reason });
      this.projections.clear();
      this.persistence?.schedule(this.zep);
      const [retracted, unlinked, stillClosed, unmarked, copies, previous] = await Promise.all(
        [
          r.retracted,
          r.unlinked,
          r.stillClosed,
          r.unmarked,
          r.reopened.map((x) => x.fact),
          r.reopened.map((x) => x.previous),
        ].map((edges) => this.withNames(edges)),
      );
      return {
        group_id: group,
        episode: episodeRow(r.episode),
        retracted,
        unlinked,
        reopened: copies.map((fact, i) => ({ fact, previous: previous[i] })),
        still_closed: stillClosed,
        unmarked_closures: unmarked,
        restored_summaries: r.summaries.map(entityRow),
        orphaned_entities: r.orphaned.map(entityRow),
      };
    } catch (err) {
      throw asServiceError(err);
    }
  }

  /** docs/MEMORY-GUIDE.md, read on every call (edits need no restart). */
  async guide(): Promise<string> {
    try {
      return await readFile(GUIDE, 'utf8');
    } catch {
      throw new ServiceError(404, 'the memory guide is not installed (docs/MEMORY-GUIDE.md is missing)');
    }
  }

  async stats(p: Principal, input: GroupInput) {
    const view = await this.readView(p, input.group_id);
    return view.statsInView(p, input);
  }

  private async statsInView(p: Principal, input: GroupInput) {
    const group = resolveGroup(p, input.group_id);
    const [episodes, entities, facts] = await Promise.all([
      this.zep.store.getEpisodes(group),
      this.zep.store.getEntities(group,true),
      this.zep.store.getFacts(group,true),
    ]);
    const now = new Date();
    const active = facts.filter((f) => isFactActive(f, now)).length;
    const byStatus = (s: EpisodeRow['status']) => episodes.filter((e) => (e.status ?? 'processed') === s).length;
    return {
      group_id: group,
      episodes: {
        total: episodes.length,
        pending: byStatus('pending'),
        processed: byStatus('processed'),
        failed: byStatus('failed'),
        given_up: this.givenUp(episodes),
        forgotten: byStatus('forgotten'),
      },
      entities: entities.length,
      facts: { total: facts.length, active, historical: facts.length - active },
      // scoped to the group: a token must not learn how busy other tenants are
      jobs: this.jobs.statsFor((j) => !p.readSources && j.group === group),
    };
  }

  /**
   * Nodes and edges of one group at one bi-temporal instant, for the graph
   * view. Without `history` only active facts are returned; with it, every
   * fact known at `as_of`, each with its state. `labels` and `timeline` cover
   * the whole group, so colours and time ticks stay put while time moves.
   */
  async graph(p: Principal, input: GraphInput) {
    const view = await this.readView(p, input.group_id);
    return view.graphInView(p, input);
  }

  private async graphInView(p: Principal, input: GraphInput) {
    const group = resolveGroup(p, input.group_id);
    const at = parseInstant(input.at, 'at') ?? new Date();
    const asOf = parseInstant(input.as_of, 'as_of') ?? new Date();
    const history = input.history ?? false;
    const limit = input.limit ?? 500;
    const [facts, entities] = await Promise.all([this.zep.store.getFacts(group,true), this.zep.store.getEntities(group,true)]);
    const byId = new Map(entities.map((e) => [e.uuid, e]));

    let edges: GraphEdge[] = [];
    for (const f of facts) {
      const source = byId.get(f.sourceNodeUuid);
      const target = byId.get(f.targetNodeUuid);
      if (!source || !target) continue; // not drawable
      const edge = graphEdge({ fact: f, sourceName: source.name, targetName: target.name }, at, asOf);
      if (edge && (history || edge.state === 'active')) edges.push(edge);
    }
    // active first, then the most recently learned
    edges.sort(
      (a, b) =>
        Number(b.state === 'active') - Number(a.state === 'active') || cmp(b.created_at, a.created_at),
    );
    const matching_edges = edges.length;
    const edgesTruncated = edges.length > limit;
    if (edgesTruncated) edges = edges.slice(0, limit);

    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.source_uuid, (degree.get(e.source_uuid) ?? 0) + 1);
      degree.set(e.target_uuid, (degree.get(e.target_uuid) ?? 0) + 1);
    }
    // isolated entities only fill the room `limit` leaves in the node count,
    // most recently learned first: a group of thousands of entities must not
    // become thousands of nodes
    const isolated =
      input.isolated === true ? entities.filter((e) => !degree.has(e.uuid) && e.createdAt <= asOf) : [];
    const room = Math.max(0, limit - degree.size);
    const keep = new Set(
      isolated
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, room)
        .map((e) => e.uuid),
    );
    const truncated = edgesTruncated || isolated.length > keep.size;
    const shown = entities.filter((e) => degree.has(e.uuid) || keep.has(e.uuid));
    const nodes: GraphNode[] = shown.map((e) => ({
      ...entityRow(e),
      label: primaryLabel(e.labels),
      degree: degree.get(e.uuid) ?? 0,
    }));

    const labelCounts = new Map<string, number>();
    for (const e of entities) {
      const label = primaryLabel(e.labels);
      labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
    }
    const labels = [...labelCounts]
      .sort(([a], [b]) => Number(b === 'Entity') - Number(a === 'Entity') || cmp(a, b))
      .map(([label, count]) => ({ label, count }));

    return {
      group_id: group,
      at: at.toISOString(),
      as_of: asOf.toISOString(),
      history,
      nodes,
      edges,
      labels,
      timeline: {
        valid: spread(instants(facts.flatMap((f) => [f.validAt, f.invalidAt])), 1000),
        known: spread(instants(facts.flatMap((f) => [f.createdAt, f.expiredAt])), 1000),
      },
      counts: {
        entities: entities.length,
        facts: facts.length,
        nodes: nodes.length,
        edges: edges.length,
        hidden_edges: facts.length - edges.length,
      },
      matching_edges,
      truncated,
    };
  }

  /**
   * One entity by uuid (or a prefix of at least 8 characters), with every
   * fact touching it that was known at `as_of`, each with its state at `at`,
   * and the episodes those facts came from.
   */
  async entity(p: Principal, input: EntityInput) {
    const view = await this.readView(p, input.group_id);
    return view.entityInView(p, input);
  }

  private async entityInView(p: Principal, input: EntityInput) {
    const group = resolveGroup(p, input.group_id);
    const id = normaliseId(input.id, 'entity');
    const at = parseInstant(input.at, 'at') ?? new Date();
    const asOf = parseInstant(input.as_of, 'as_of') ?? new Date();
    const entity = UUID_RE.test(id)
      ? await this.zep.store.getEntity(id).then((e) => (e && e.groupId === group ? e : undefined))
      : pickByPrefix(await this.zep.store.getEntities(group,true), id, 'entity');
    if (!entity) throw new ServiceError(404, 'entity not found');

    const touching = (await this.zep.store.getFactsForEntity(entity.uuid)).filter((f) => f.groupId === group);
    const names = await this.nameMap(touching, new Map([[entity.uuid, entity.name]]));
    const facts = touching
      .map((f) => {
        const named = { fact: f, sourceName: names.get(f.sourceNodeUuid)!, targetName: names.get(f.targetNodeUuid)! };
        return graphEdge(named, at, asOf);
      })
      .filter((e): e is GraphEdge => e !== undefined)
      .sort(
        (a, b) =>
          STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
          cmp(b.valid_at ?? '', a.valid_at ?? '') || // newest start first, unknown starts last
          cmp(b.created_at, a.created_at),
      );

    const ids = [...new Set(facts.flatMap((f) => f.episodes))];
    const episodes = (await Promise.all(ids.map((uuid) => this.zep.store.getEpisode(uuid))))
      .filter((e): e is EpisodicNode => !!e && e.groupId === group && e.createdAt <= asOf)
      .sort((a, b) => b.validAt.getTime() - a.validAt.getTime());
    return {
      group_id: group,
      at: at.toISOString(),
      as_of: asOf.toISOString(),
      entity: { ...entityRow(entity), label: primaryLabel(entity.labels), attributes: entity.attributes ?? {} },
      facts,
      episodes: episodes.slice(0, 50).map((e) => ({
        uuid: e.uuid,
        name: e.name,
        source: e.source,
        valid_at: e.validAt.toISOString(),
        created_at: e.createdAt.toISOString(),
        status: e.status ?? 'processed',
      })),
      episodes_truncated: episodes.length > 50,
    };
  }

  /**
   * The groups the caller may open, most recently active first, with its
   * role in each: see visibleGroups(); for a caller allowed any group, every
   * group that holds data.
   */
  async groups(p: Principal) {
    const known = (await this.visibleGroups(p)) ?? (await this.storedGroups());
    const projects = this.projects ? await this.projects() : [];
    const ids = [...new Set([...known, ...projects.filter(g => permits(p, g))])];
    const now = new Date();
    const profiles = await this.profiles(p, ids);
    const rows = await Promise.all(
      ids.map(async (group) => {
        const projected = p.readSources && this.sourceViews ? await this.readView(p, group).catch(err => {
          if (err instanceof ServiceError && err.status === 503) return null;
          throw err;
        }) : null;
        const store = (projected ?? this).zep.store;
        const rawOnly = p.readSources && !projected;
        const [episodes, entities, facts] = await Promise.all([
          store.getEpisodes(group).then(rows => rows.filter(e => this.readable(p, e))),
          rawOnly ? [] : store.getEntities(group,true),
          rawOnly ? [] : store.getFacts(group,true),
        ]);
        const last = episodes.reduce<Date | undefined>((m, e) => (!m || e.createdAt > m ? e.createdAt : m), undefined);
        return {
          group_id: group,
          role: roleIn(p, group)!,
          ...profiles(group),
          ...(rawOnly && { raw_only: true }),
          ...(this.sourceViews && {
            sources: writerCounts(episodes),
            unknown_source: episodes.filter(e => !e.writer && e.status !== 'forgotten').length,
            forgotten_episodes: episodes.filter(e => e.status === 'forgotten').length,
          }),
          entities: entities.length,
          facts: facts.length,
          active_facts: facts.filter((f) => isFactActive(f, now)).length,
          episodes: episodes.length,
          failed_episodes: episodes.filter((e) => e.status === 'failed').length,
          last_episode_at: iso(last),
        };
      }),
    );
    rows.sort(
      (a, b) =>
        cmp(b.last_episode_at ?? '', a.last_episode_at ?? '') || cmp(a.group_id, b.group_id),
    );
    return { default_group: p.defaultGroup, bound_group: p.boundGroup ?? null, groups: rows,
      server_profile: this.zep.profile, token_profile: profiles(p.defaultGroup).token_profile };
  }

  /** Server details for an authenticated caller (what /health used to expose). */
  async status(p: Principal) {
    return {
      ok: true,
      source_views: this.sourceViews,
      embedding: this.zep.embedder.status?.(),
      retry_interval_ms: this.retryIntervalMs,
      store: this.storeLabel,
      llm: this.llmLabel,
      default_group: p.defaultGroup,
      /** the patterns the caller may read (null: any group) */
      groups: unrestricted(p) ? null : effectiveGrants(p).map((g) => g.pattern),
      jobs: this.jobs.statsFor((j) => this.canSee(p, j)),
      /** over the caller's groups: failed episodes, and those the background retry gave up on */
      episodes: p.readSources ? null : await this.failures(p),
      /** the zone relative dates in ingested text are resolved in */
      timezone: displayTimeZone(),
    };
  }

  /**
   * Failed and given-up episodes over the caller's groups, counted by the
   * store (the web UI polls /v1/status: no episode is loaded for it). Null
   * when the store cannot answer: the status still does.
   */
  private async failures(p: Principal): Promise<{ failed: number; given_up: number } | null> {
    const store = this.zep.store;
    try {
      const groups = await this.visibleGroups(p);
      if (store.countFailedEpisodes) {
        const counts = await store.countFailedEpisodes(groups, this.retryMax);
        return { failed: counts.failed, given_up: counts.givenUp };
      }
      const episodes = groups
        ? (await Promise.all(groups.map((g) => store.getEpisodes(g)))).flat()
        : await store.getEpisodes();
      return { failed: episodes.filter((e) => e.status === 'failed').length, given_up: this.givenUp(episodes) };
    } catch {
      return null;
    }
  }

  /**
   * The groups the caller may read: its exact grants (held or empty), every
   * stored group a pattern of its grants matches, and its default group, when
   * readable. Undefined for a caller allowed any group.
   */
  private async visibleGroups(p: Principal): Promise<string[] | undefined> {
    if (unrestricted(p) && !p.readSources) return undefined;
    const patterns = [...effectiveGrants(p).map((g) => g.pattern), p.defaultGroup];
    const exact = patterns.filter((g) => !g.endsWith('*'));
    const stored = !p.readSources && patterns.length > exact.length ? await this.storedGroups() : [];
    const matched = stored.filter((g) => patterns.some((pattern) => pattern.endsWith('*') && matchesPattern(pattern, g)));
    return [...new Set([...exact, ...matched])].filter((g) => permits(p, g));
  }

  /** Every group that holds an episode or an entity. */
  private async storedGroups(): Promise<string[]> {
    const store = this.zep.store;
    if (store.listGroups) return store.listGroups();
    const [episodes, entities] = await Promise.all([store.getEpisodes(), store.getEntities()]);
    return [...new Set([...episodes.map((e) => e.groupId), ...entities.map((e) => e.groupId)])];
  }

  /* ---------- lifecycle ---------- */

  /**
   * Wait until no job is queued or running and no synchronous ingestion is in
   * flight. False when `timeoutMs` passed first (the unfinished episodes stay
   * pending and are recovered at the next start).
   */
  async drain(timeoutMs = Infinity): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (!(await this.jobs.drain(deadline - Date.now()))) return false;
      if (this.inflight.size === 0) return true;
      if (!(await settledBefore([...this.inflight], deadline))) return false;
    }
  }

  /** Drain (bounded) and write the snapshot; the last step before exit. */
  async shutdown(timeoutMs = Infinity): Promise<boolean> {
    const drained = await this.drain(timeoutMs);
    await this.persistence?.flush(this.zep);
    return drained;
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inflight.add(work);
    const done = () => this.inflight.delete(work);
    work.then(done, done);
    return work;
  }

  /* ---------- helpers ---------- */

  /** The episode of `group` whose uuid is `rawId` or starts with it. */
  private async findEpisode(group: string, rawId: string): Promise<EpisodicNode> {
    const id = normaliseId(rawId, 'episode');
    const episode = UUID_RE.test(id)
      ? await this.zep.store.getEpisode(id).then((e) => (e && e.groupId === group ? e : undefined))
      : pickByPrefix(await this.zep.store.getEpisodes(group), id, 'episode');
    if (!episode) throw new ServiceError(404, 'episode not found');
    return episode;
  }

  /** Failed episodes the background retry no longer takes (retry_failed still does). */
  private givenUp(episodes: EpisodicNode[]): number {
    return episodes.filter((e) => e.status === 'failed' && (e.attempts ?? 0) >= this.retryMax).length;
  }

  private async outcome(group: string, r: IngestResult): Promise<AddMemoryOutcome> {
    const known = new Map(r.entities.map((e) => [e.uuid, e.name]));
    const [facts, reinforced, invalidated] = await Promise.all(
      [r.facts, r.reinforced, r.invalidated].map((edges) => this.withNames(edges, known)),
    );
    return {
      status: r.status,
      group_id: group,
      episode_uuid: r.episode.uuid,
      job_id: null,
      error: r.error ?? null,
      entities: r.entities.map((e) => e.name),
      facts,
      reinforced,
      invalidated,
      resolved: r.resolved.map((x) => ({ mention: x.mention, entity: x.name })),
      dropped: { ...r.dropped },
    };
  }

  /** Fact rows with endpoint names (looking up only the entities not already known) and sources. */
  private async withNames(edges: EntityEdge[], known = new Map<string, string>()): Promise<FactRow[]> {
    const names = await this.nameMap(edges, known);
    const rows = edges.map((f) =>
      factRow({ fact: f, sourceName: names.get(f.sourceNodeUuid)!, targetName: names.get(f.targetNodeUuid)! }),
    );
    return edges.length ? this.withSources(rows, edges[0].groupId) : rows;
  }

  /**
   * The rows with `sources`: the supporting episodes that name their
   * authoritative record (source_ref), oldest first. A row none of whose
   * episodes names one is left as it is.
   */
  private async withSources(rows: FactRow[], group: string): Promise<FactRow[]> {
    const ids = [...new Set(rows.flatMap((r) => r.episodes))];
    if (ids.length === 0) return rows;
    const cited = new Map((await this.zep.store.getEpisodeSources(group, ids)).map((e) => [e.uuid, e]));
    if (cited.size === 0) return rows;
    return rows.map((r) => {
      const sources = r.episodes.flatMap((id) => {
        const e = cited.get(id);
        return e?.sourceRef ? [{ episode: e.uuid, name: e.name, source_ref: sourceRefRow(e.sourceRef) }] : [];
      });
      const writers = r.episodes.flatMap(episode => {
        const w = cited.get(episode)?.writer;
        return w ? [{ episode, source_id: w.source_id, label: w.label }] : [];
      });
      return { ...r, ...(sources.length && { sources }), ...(writers.length && { writers }) };
    });
  }

  /** uuid -> name for every endpoint of `edges` (a missing entity shows its uuid). */
  private async nameMap(edges: EntityEdge[], known = new Map<string, string>()): Promise<Map<string, string>> {
    const names = new Map(known);
    for (const f of edges) {
      for (const id of [f.sourceNodeUuid, f.targetNodeUuid]) {
        if (!names.has(id)) names.set(id, (await this.zep.store.getEntity(id))?.name ?? id);
      }
    }
    return names;
  }
}

/** A manual correction the record's state refuses is a 404 or a 409. */
function asServiceError(err: unknown): unknown {
  if (err instanceof InvalidationError) return new ServiceError(err.code === 'not_found' ? 404 : 409, err.message);
  return err;
}

function emptyResult(episode: EpisodicNode): IngestResult {
  return {
    episode,
    status: 'processed',
    entities: [],
    facts: [],
    reinforced: [],
    invalidated: [],
    resolved: [],
    dropped: { entities: 0, facts: 0, invalidations: 0 },
  };
}

/** Did every promise settle before `deadline` (epoch ms, may be Infinity)? */
async function settledBefore(work: Promise<unknown>[], deadline: number): Promise<boolean> {
  const all = Promise.allSettled(work).then(() => true);
  const remaining = deadline - Date.now();
  if (remaining === Infinity) return all;
  if (remaining <= 0) return false;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), remaining);
  });
  try {
    return await Promise.race([all, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
