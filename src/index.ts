import { MemoryGraphStore, isSnapshotable, type GraphStore } from './store/memory-store.js';
import { IngestPipeline, mentions } from './pipeline/ingest.js';
import { bm25Scores, cosineSimilarity } from './search/retrieval.js';
import { RANKING, rankingProfile, type RankingProfile, graphDistances, neighboursOf, rerank, type SearchCandidate } from './search/rerank.js';
import { HashEmbedder, MockLLMProvider, type Embedder, type LLMProvider } from './provider/index.js';
import type { EntityEdge, EntityNode, FactWithContext } from './model/types.js';
import { isFactActive, isFactKnown } from './model/types.js';

/**
 * A store that can run retrieval itself (pgvector + Postgres full-text search).
 * When present, search no longer loads every fact into Node.
 */
export interface SearchCapableStore extends GraphStore {
  /** Optional pair for stores that can match names without transferring their vectors. */
  entityNames?(groupId?: string): Promise<Pick<EntityNode, 'name' | 'uuid'>[]>;
  nearestEntityIds?(vector: number[], groupId: string | undefined, minimum: number, limit: number): Promise<string[]>;
  /** activeAt null = no valid-time filter; asOf = knowledge-time cut (default now) */
  searchFactsByVector(
    embedding: number[],
    opts: { groupId?: string; limit?: number; activeAt?: Date | null; asOf?: Date },
  ): Promise<{ edge: EntityEdge; distance: number }[]>;
  searchFactsByText(
    query: string,
    opts: { groupId?: string; limit?: number; activeAt?: Date | null; asOf?: Date },
  ): Promise<{ edge: EntityEdge; score: number }[]>;
  getFactsByUuids(uuids: string[]): Promise<EntityEdge[]>;
  /**
   * Facts touching any of `entityUuids`, under the same group and time filter
   * as the two searches, the most recently learned first (created_at, then
   * uuid: rerank's order for equal scores).
   */
  searchFactsByEntities(
    entityUuids: string[],
    opts: { groupId?: string; limit?: number; activeAt?: Date | null; asOf?: Date },
  ): Promise<EntityEdge[]>;
  /**
   * Every entity linked to one of `entityUuids` by a fact visible under the
   * same filter, without a limit (the list may include `entityUuids` too).
   */
  getNeighbourIds(
    entityUuids: string[],
    opts: { groupId?: string; activeAt?: Date | null; asOf?: Date },
  ): Promise<string[]>;
}

function isSearchCapable(store: GraphStore): store is SearchCapableStore {
  const s = store as Partial<SearchCapableStore>;
  return (
    typeof s.searchFactsByVector === 'function' &&
    typeof s.searchFactsByText === 'function' &&
    typeof s.getFactsByUuids === 'function' &&
    typeof s.searchFactsByEntities === 'function' &&
    typeof s.getNeighbourIds === 'function'
  );
}

export interface SearchOptions {
  /** Internal per-request selection, resolved from authenticated settings. */
  profile?: RankingProfile;
  /** In-process evaluator only. Not accepted by any HTTP or MCP input schema. */
  inspectCandidates?: (rows: readonly SearchCandidate[], distance: ReadonlyMap<string,number>) => void;
  groupId?: string;
  limit?: number;
  /** time travel: only facts true at this instant (valid time, default now) */
  at?: Date;
  /** what the graph knew at this instant (knowledge time, default now) */
  asOf?: Date;
  /** include facts that were true once but no longer */
  includeHistorical?: boolean;
  /**
   * Cosine a result needs when it shares no keyword with the query and is not
   * near an entity the query names (default: MINIZEP_SEARCH_MIN_COSINE, else
   * 0.4). Such results below it are dropped, so an unrelated query can return
   * nothing. -1 keeps everything.
   */
  minCosine?: number;
}

/** Search results plus whether they came from a reduced (keyword-only) ranking. */
export interface SearchResult {
  results: FactWithContext[];
  /** true when the query could not be embedded and only keyword ranking ran */
  degraded: boolean;
}

/** factsAbout with the entity it resolved to and the other plausible matches. */
export interface FactsAboutResult {
  /** the best match for the name, whose facts are returned */
  entity?: EntityNode;
  facts: FactWithContext[];
  /** other entities the name could refer to, best first */
  candidates: EntityNode[];
}

/** name-embedding similarity needed for findEntities' last tier */
const ENTITY_NAME_COSINE = 0.75;

/**
 * Query-to-name similarity for a search query to be about an entity it does
 * not name. Lower than ENTITY_NAME_COSINE: the question's other words pull a
 * whole query away from a bare name ("Who runs Acme?" and "Acme Corporation"
 * score about 0.72 on Qwen3-Embedding-0.6B).
 */
const QUERY_ENTITY_COSINE = 0.7;
/** most entities a query is matched to by name embedding */
const QUERY_ENTITY_MAX = 3;
/** most facts the graph neighbourhood adds to a database search's candidates */
const MAX_NEIGHBOURHOOD_FACTS = 200;

/**
 * Minizep — a minimal temporal knowledge-graph memory for AI agents.
 *
 * Layers (mirroring Graphiti):
 *   L0 episodes  — raw ingested data, full provenance
 *   L1 entities  — extracted nodes with evolving summaries
 *   L1 facts     — edges with validity windows; superseded, never deleted
 *
 * Retrieval: BM25 + cosine, fused with RRF, nudged towards facts near the
 * entities the query names, cut to the relevant ones, filtered by temporal
 * validity.
 */
export class Minizep {
  readonly store: GraphStore;
  readonly ingest: IngestPipeline;
  private readonly llm: LLMProvider;
  // Share only concurrent embeddings, never results, and drop the key when settled.
  private readonly pendingQueries = new Map<string, Promise<number[] | undefined>>();
  /** the embedder used for BOTH document and query vectors — they must match */
  readonly embedder: Embedder;

  readonly profile: RankingProfile;
  /** Explicit threshold > process setting > profile floor. */
  readonly minCosine: number;
  private readonly cosineOverride?: number;

  threshold(profile: RankingProfile): number {
    return this.cosineOverride ?? RANKING[profile].floor;
  }

  constructor(opts?: { store?: GraphStore; llm?: LLMProvider; embedder?: Embedder; replay?: boolean; profile?: RankingProfile }) {
    this.store = opts?.store ?? new MemoryGraphStore();
    this.embedder = opts?.embedder ?? new HashEmbedder();
    this.llm = opts?.llm ?? new MockLLMProvider();
    this.ingest = new IngestPipeline(
      this.store,
      this.llm,
      this.embedder,
      opts?.replay,
    );
    this.profile = rankingProfile(opts?.profile);
    if (process.env.MINIZEP_SEARCH_MIN_COSINE?.trim()) {
      this.cosineOverride = envCosine('MINIZEP_SEARCH_MIN_COSINE', RANKING[this.profile].floor);
    }
    this.minCosine = this.threshold(this.profile);
  }

  /** Re-extract only from approved original texts. No global labels, summaries or edges. */
  async projectSources(notes: import('./model/types.js').EpisodicNode[], prefix?: { length: number; graph: string }) {
    const view = new Minizep({ llm: this.llm, embedder: this.embedder, replay: true, profile: this.profile });
    if (prefix) {
      view.load(prefix.graph);
      // PostgreSQL stores derived data only. Restore the authorized evidence from this read.
      for (const note of notes.slice(0,prefix.length)) await view.store.addEpisode({ ...note, error: undefined });
    }
    for (const note of notes.slice(prefix?.length ?? 0)) {
      const copy = { ...note, error: undefined };
      if (note.status && note.status !== 'processed') {
        await view.store.addEpisode(copy);
        continue;
      }
      await view.store.addEpisode({ ...copy, status: 'pending', attempts: 0 });
      const result = await view.ingest.processEpisode(note.uuid);
      if (result.status !== 'processed') throw new Error('source extraction failed');
      await view.store.addEpisode(copy);
    }
    return view;
  }

  /** Hybrid search over facts (edges). Returns facts with resolved names. */
  async searchFacts(query: string, opts: SearchOptions = {}): Promise<FactWithContext[]> {
    return (await this.searchFactsDetailed(query, opts)).results;
  }

  /**
   * Hybrid search that also reports degradation. Search degrades instead of
   * failing: when the query cannot be embedded (embedding service down), the
   * keyword ranking alone is returned with `degraded: true`.
   *
   * Both backends rank the same way (search/rerank.ts): keyword and vector
   * rankings fused with RRF, plus a bonus for facts on or next to an entity
   * the query names, then a relevance cut.
   */
  async searchFactsDetailed(query: string, opts: SearchOptions = {}): Promise<SearchResult> {
    const profile = opts.profile ?? this.profile;
    const { groupId, limit = 10, at, asOf, includeHistorical = false, minCosine = this.threshold(profile) } = opts;
    // Prefer a store that can run retrieval itself: it avoids loading the whole
    // graph into memory, which is the difference between working at a thousand
    // facts and at a million.
    if (isSearchCapable(this.store)) {
      return this.searchNatively(query, { profile, groupId, limit, at, asOf, includeHistorical, minCosine, inspectCandidates: opts.inspectCandidates });
    }

    const all = await this.store.getFacts(groupId);
    const facts = all.filter((f) => (includeHistorical ? isFactKnown(f, asOf) : isFactActive(f, at, asOf)));
    if (facts.length === 0) return { results: [], degraded: false };

    // the query MUST be embedded by the same model that embedded the facts,
    // otherwise the two vectors live in different spaces and the scores are noise
    const queryVec = await this.embedQuery(query, groupId);

    // ranking 1: BM25 over fact text + entity names
    const entities = await this.store.getEntities(groupId);
    const nameOf = new Map(entities.map((e) => [e.uuid, e.name]));
    const docOf = (f: EntityEdge) => ({
      id: f.uuid,
      text: `${f.name} ${f.fact} ${nameOf.get(f.sourceNodeUuid) ?? ''} ${nameOf.get(f.targetNodeUuid) ?? ''}`,
    });
    const bm25 = bm25Scores(query, facts.map(docOf));
    const byText = facts
      .filter((f) => (bm25.get(f.uuid) ?? 0) > 0)
      .sort((a, b) => bm25.get(b.uuid)! - bm25.get(a.uuid)!);

    // ranking 2: cosine over fact embeddings (skipped when the query has no vector)
    const cosine = new Map<string, number>();
    if (queryVec) {
      for (const f of facts) {
        if (f.factEmbedding?.length) cosine.set(f.uuid, cosineSimilarity(f.factEmbedding, queryVec));
      }
    }
    const byVector = facts
      .filter((f) => (cosine.get(f.uuid) ?? 0) > 0)
      .sort((a, b) => cosine.get(b.uuid)! - cosine.get(a.uuid)!);

    // every visible fact is a candidate here, so the whole graph around the
    // query's entities is in reach
    const anchors = new Set(queryEntities(query, entities, queryVec).map((e) => e.uuid));
    const distance = graphDistances(anchors, neighboursOf(anchors, facts), facts);
    const candidates = mergeCandidates(byText, byVector, facts, cosine);
    opts.inspectCandidates?.(candidates, distance);
    const ranked = rerank(candidates, distance, { limit, minCosine, profile });
    return { results: withContext(ranked, nameOf), degraded: !queryVec };
  }

  /** The query vector, or undefined when the embedder is unavailable. */
  private embedQuery(query: string, groupId?: string): Promise<number[] | undefined> {
    const key = JSON.stringify([groupId, query]);
    const existing = this.pendingQueries.get(key);
    if (existing) return existing;
    const pending = Promise.resolve().then(() => this.embedder.embed(query)).then(v => {
      const dims = this.store.embeddingDims;
      return v?.length && (!dims || v.length === dims) && v.every(Number.isFinite) ? v : undefined;
    }).catch(() => undefined).finally(() => this.pendingQueries.delete(key));
    this.pendingQueries.set(key, pending);
    return pending;
  }

  private async names(groupId?: string) {
    const entities = isSearchCapable(this.store) && this.store.entityNames
      ? await this.store.entityNames(groupId)
      : await this.store.getEntities(groupId);
    return new Map(entities.map(e => [e.uuid, e.name]));
  }

  /**
   * Database-side hybrid retrieval: BM25-ish full-text and pgvector cosine
   * find the candidates, plus the facts around the entities the query names;
   * they are ranked in Node like the in-memory ones.
   */
  private async searchNatively(
    query: string,
    opts: Required<Pick<SearchOptions, 'limit' | 'minCosine'>> & SearchOptions,
  ): Promise<SearchResult> {
    const store = this.store as SearchCapableStore;
    const { groupId, limit, at, asOf, includeHistorical, minCosine, profile } = opts;
    // null activeAt means "do not filter by valid time" (history requested)
    const scope = { groupId, activeAt: includeHistorical ? null : at, asOf };
    const depth = Math.max(limit * 4, 50);

    const embedding = this.embedQuery(query, groupId);
    const nearest = store.nearestEntityIds?.bind(store);
    const names = store.entityNames && nearest ? store.entityNames(groupId) : store.getEntities(groupId);
    const anchorIds = Promise.all([names, embedding]).then(([rows, vector]) => {
      const named = queryEntities(query, rows, nearest ? undefined : vector).map(e => e.uuid);
      if (named.length || !vector || !nearest) return named;
      return nearest(vector, groupId, QUERY_ENTITY_COSINE, QUERY_ENTITY_MAX);
    });
    const [byText, byVector, entities, queryVec, ids] = await Promise.all([
      store.searchFactsByText(query, { ...scope, limit: depth }),
      embedding.then(vector => vector ? store.searchFactsByVector(vector, { ...scope, limit: depth }) : []),
      names, embedding, anchorIds,
    ]);

    // The neighbourhood: facts touching a query entity, then facts touching
    // one of their neighbours, the most recently learned first (the order
    // rerank gives equal scores). No vector is compared here: a hub entity
    // touches most of its group. These facts are candidates too, as every
    // visible fact is in memory; that matters when the embedder is down.
    const anchors = new Set(ids);
    const around: EntityEdge[] = [];
    let neighbours = new Set<string>();
    if (anchors.size > 0) {
      around.push(...(await store.searchFactsByEntities([...anchors], { ...scope, limit: MAX_NEIGHBOURHOOD_FACTS })));
      const room = MAX_NEIGHBOURHOOD_FACTS - around.length;
      if (room > 0) {
        // every fact touching an anchor is in `around`: its other endpoints
        // are all the neighbours, at most one per fact
        neighbours = neighboursOf(anchors, around);
        if (neighbours.size > 0) {
          // the facts already found touch these neighbours too: ask for
          // enough that `room` new ones are left once they are skipped
          const seen = new Set(around.map((f) => f.uuid));
          const next = await store.searchFactsByEntities([...neighbours], { ...scope, limit: room + seen.size });
          around.push(...next.filter((f) => !seen.has(f.uuid)).slice(0, room));
        }
      } else {
        // the first hop was cut: the neighbours come from a query that is
        // not, so that distance 1 is exact for every candidate
        const ids = await store.getNeighbourIds([...anchors], scope);
        neighbours = new Set(ids.filter((id) => !anchors.has(id)));
      }
    }

    // pgvector returned the `depth` nearest facts; those with a positive
    // cosine are ranked, as in memory. Any other candidate is further away,
    // so it ranks after them, by its own cosine
    const cosine = new Map<string, number>(byVector.map((r) => [r.edge.uuid, 1 - r.distance]));
    const vectorRanked = byVector.filter((r) => 1 - r.distance > 0).map((r) => r.edge);
    if (queryVec) {
      const extra = [...byText.map((r) => r.edge), ...around].filter(
        (f) => !cosine.has(f.uuid) && f.factEmbedding?.length,
      );
      for (const f of extra) cosine.set(f.uuid, cosineSimilarity(f.factEmbedding!, queryVec));
      vectorRanked.push(
        ...unique(extra)
          .filter((f) => cosine.get(f.uuid)! > 0)
          .sort((a, b) => cosine.get(b.uuid)! - cosine.get(a.uuid)!),
      );
    }

    // distances from each candidate's own endpoints, whichever search found it
    const others = [...around, ...byVector.map((r) => r.edge)];
    const candidates = mergeCandidates(byText.map((r) => r.edge), vectorRanked, others, cosine);
    const distance = graphDistances(anchors, neighbours, candidates.map((c) => c.edge));
    opts.inspectCandidates?.(candidates, distance);
    const ranked = rerank(candidates, distance, { limit, minCosine, profile });
    const nameOf = new Map(entities.map((e) => [e.uuid, e.name]));
    return { results: withContext(ranked, nameOf), degraded: !queryVec };
  }

  /**
   * Entities a (possibly partial) name refers to, best first: exact
   * case-insensitive matches, then names starting with it (or with a word
   * starting with it), then names containing it, then the nearest names by
   * embedding (cosine >= 0.75). The embedding tier costs a call to the
   * embedding service, so it only runs when no name matches exactly: an exact
   * lookup stays a pure store read, and fast while that service is down.
   */
  async findEntities(name: string, opts: { groupId?: string; limit?: number } = {}): Promise<EntityNode[]> {
    const limit = opts.limit ?? 10;
    const q = name.trim().toLowerCase();
    if (!q) return [];
    const all = await this.store.getEntities(opts.groupId);

    const tier = (e: EntityNode): number => {
      const n = e.name.toLowerCase();
      if (n === q) return 0;
      if (n.startsWith(q) || n.split(/[\s_\-.]+/).some((w) => w.startsWith(q))) return 1;
      if (n.includes(q)) return 2;
      return 3;
    };
    const lexical = all
      .map((e) => ({ e, t: tier(e) }))
      .filter((r) => r.t < 3)
      .sort((a, b) => a.t - b.t || a.e.name.length - b.e.name.length)
      .map((r) => r.e);
    const exact = lexical.length > 0 && tier(lexical[0]) === 0;
    if (lexical.length >= limit || exact) return lexical.slice(0, limit);

    // semantic tier: other spellings, transliterations, abbreviations
    const rest = all.filter((e) => e.nameEmbedding?.length && !lexical.includes(e));
    if (rest.length === 0) return lexical;
    const qVec = await this.embedQuery(name.trim(), opts.groupId);
    if (!qVec) return lexical;
    const semantic = rest
      .map((e) => ({ e, score: cosineSimilarity(e.nameEmbedding!, qVec) }))
      .filter((r) => r.score >= ENTITY_NAME_COSINE)
      .sort((a, b) => b.score - a.score)
      .map((r) => r.e);
    return [...lexical, ...semantic].slice(0, limit);
  }

  /** All facts about one entity, time-filtered. */
  async factsAbout(entityName: string, opts: SearchOptions = {}): Promise<FactWithContext[]> {
    return (await this.factsAboutDetailed(entityName, opts)).facts;
  }

  /**
   * Facts about the entity `entityName` refers to best (resolved with
   * findEntities, so "Alice" finds "Alice Chen"), newest first, plus the other
   * candidates so a caller can disambiguate.
   */
  async factsAboutDetailed(entityName: string, opts: SearchOptions = {}): Promise<FactsAboutResult> {
    const matches = await this.findEntities(entityName, { groupId: opts.groupId, limit: 10 });
    const best = matches[0];
    if (!best) return { facts: [], candidates: [] };
    // without a group, the same name may exist in several groups: all of them
    // are the best match
    const chosen = matches.filter((e) => e.name.toLowerCase() === best.name.toLowerCase());
    const nameOf = await this.names(opts.groupId);
    const seen = new Set<string>();
    const facts: FactWithContext[] = [];
    for (const e of chosen) {
      for (const f of await this.store.getFactsForEntity(e.uuid)) {
        if (seen.has(f.uuid)) continue;
        seen.add(f.uuid);
        const visible = opts.includeHistorical ? isFactKnown(f, opts.asOf) : isFactActive(f, opts.at, opts.asOf);
        if (!visible) continue;
        facts.push({
          fact: f,
          sourceName: nameOf.get(f.sourceNodeUuid) ?? '',
          targetName: nameOf.get(f.targetNodeUuid) ?? '',
        });
      }
    }
    facts.sort((a, b) => factTime(b.fact) - factTime(a.fact));
    return {
      entity: best,
      facts: facts.slice(0, opts.limit ?? 50),
      candidates: matches.filter((e) => !chosen.includes(e)),
    };
  }

  /** Time travel: what was true at instant T (as known at `asOf`, default now)? */
  async factsAt(
    at: Date,
    groupId?: string,
    opts: { asOf?: Date; limit?: number } = {},
  ): Promise<FactWithContext[]> {
    const nameOf = await this.names(groupId);
    return (await this.store.getFacts(groupId))
      .filter((f) => isFactActive(f, at, opts.asOf))
      .slice(0, opts.limit ?? Infinity)
      .map((f) => ({
        fact: f,
        sourceName: nameOf.get(f.sourceNodeUuid) ?? '',
        targetName: nameOf.get(f.targetNodeUuid) ?? '',
      }));
  }

  /** Dump the whole graph as JSON. Only in-memory stores can do this. */
  snapshot(): string {
    if (!isSnapshotable(this.store)) {
      throw new Error('this store is not snapshotable (a database backend persists itself)');
    }
    return this.store.toJSON();
  }

  /** Restore a JSON snapshot. Only in-memory stores can do this. */
  load(json: string): void {
    if (!isSnapshotable(this.store)) {
      throw new Error('this store does not support snapshot loading');
    }
    this.store.loadJSON(json);
  }
}

/** Ranked facts with their endpoint names and scores. */
function withContext(ranked: { edge: EntityEdge; score: number }[], nameOf: Map<string, string>): FactWithContext[] {
  return ranked.map(({ edge: f, score }) => ({
    fact: f,
    sourceName: nameOf.get(f.sourceNodeUuid) ?? f.sourceNodeUuid,
    targetName: nameOf.get(f.targetNodeUuid) ?? f.targetNodeUuid,
    score,
  }));
}

/**
 * The entities a search query is about: those whose name it contains (the
 * rule ingestion uses for the entities a text mentions: whole words for Latin
 * names, anywhere for CJK ones, two characters at least), else the few whose
 * name embedding is nearest the query. As in findEntities, the embedding tier
 * only runs when no name matched: a name that merely shares words with the
 * question can score high by embedding without being what it asks about.
 */
function queryEntities<T extends Pick<EntityNode, 'uuid' | 'name' | 'nameEmbedding'>>(
  query: string, entities: T[], queryVec?: number[],
): T[] {
  const text = fold(query);
  const named = entities.filter((e) => mentions(text, fold(e.name)));
  if (named.length > 0 || !queryVec) return named;
  return entities
    .filter((e) => e.nameEmbedding?.length)
    .map((e) => ({ e, score: cosineSimilarity(e.nameEmbedding!, queryVec) }))
    .filter((r) => r.score >= QUERY_ENTITY_COSINE)
    .sort((a, b) => b.score - a.score)
    .slice(0, QUERY_ENTITY_MAX)
    .map((r) => r.e);
}

/** Case- and width-insensitive form for name matching ("ＧＰＴ" is "gpt"). */
const fold = (s: string) => s.normalize('NFKC').toLowerCase();

/** One candidate per fact, with its place in each ranking. */
function mergeCandidates(
  byText: EntityEdge[],
  byVector: EntityEdge[],
  others: EntityEdge[],
  cosine: Map<string, number>,
): SearchCandidate[] {
  const keywordRank = new Map(byText.map((f, i) => [f.uuid, i + 1]));
  const vectorRank = new Map(byVector.map((f, i) => [f.uuid, i + 1]));
  return unique([...byText, ...byVector, ...others]).map((edge) => ({
    edge,
    keywordRank: keywordRank.get(edge.uuid),
    vectorRank: vectorRank.get(edge.uuid),
    cosine: cosine.get(edge.uuid),
  }));
}

/** The first fact of each uuid, in order. */
function unique(facts: EntityEdge[]): EntityEdge[] {
  const seen = new Set<string>();
  return facts.filter((f) => !seen.has(f.uuid) && seen.add(f.uuid));
}

/** A cosine threshold from the environment, or `fallback` when unset. */
function envCosine(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < -1 || n > 1) throw new Error(`${name} must be a number from -1 to 1, got "${raw}"`);
  return n;
}

/** when a fact starts (or was learned, when its start is unknown) */
function factTime(f: EntityEdge): number {
  return (f.validAt ?? f.createdAt).getTime();
}

export { MemoryGraphStore, isSnapshotable } from './store/memory-store.js';
export type { Snapshotable } from './store/memory-store.js';
export { PostgresStore } from './store/postgres-store.js';
export type { PostgresStoreOptions } from './store/postgres-store.js';
export type { GraphStore } from './store/memory-store.js';
export { FilePersistence } from './store/persistence.js';
export { IngestPipeline } from './pipeline/ingest.js';
export type { IngestResult, IngestOptions, EpisodeInput } from './pipeline/ingest.js';
export * from './model/types.js';
export * from './provider/index.js';
