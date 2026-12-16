import type { EntityEdge, EntityNode, EpisodicNode, SourceRef, UUID } from '../model/types.js';
import { isFactActive } from '../model/types.js';

/** Failed episodes, and those tried at least a given number of times (see countFailedEpisodes). */
export interface FailedEpisodes {
  failed: number;
  givenUp: number;
}

/** What a fact row shows of an episode that names its authoritative record (see getEpisodeSources). */
export interface EpisodeSource {
  uuid: UUID;
  name: string;
  writer?: EpisodicNode['writer'];
  sourceRef?: SourceRef;
}

/**
 * Graph persistence boundary.
 *
 * Every method is async: an in-memory implementation could be synchronous, but
 * a database-backed one cannot, and the pipeline must not care which it has.
 */
export interface GroupData {
  episodes: EpisodicNode[];
  entities: EntityNode[];
  facts: EntityEdge[];
}

export interface ViewSnapshot {
  length: number;
  digest: string;
  graph: string;
}

export interface GraphStore {
  readViewSnapshot?(group: string, key: string): Promise<ViewSnapshot | undefined>;
  saveViewSnapshot?(group: string, key: string, ids: string[], snapshot: ViewSnapshot): Promise<void>;
  transfer?(from:string, to:string, data:GroupData): Promise<void>;
  lockTransfer?(): Promise<void>;
  replaceGroup?(group: string, data: GroupData): Promise<void>;
  /** vector length the store accepts, when it is fixed (or already pinned) */
  readonly embeddingDims?: number;

  // episodes
  /** insert, or update an existing uuid in place (status, error, key) */
  addEpisode(ep: EpisodicNode): Promise<void>;
  getEpisode(uuid: UUID): Promise<EpisodicNode | undefined>;
  getEpisodes(groupId?: string): Promise<EpisodicNode[]>;
  /** remove an episode record (used when a failed episode is reprocessed) */
  removeEpisode(uuid: UUID): Promise<void>;
  /**
   * Those of `uuids` in the group that name their authoritative record
   * (source_ref), without their text: one read for the facts of a listing,
   * however many episodes they cite.
   */
  getEpisodeSources(groupId: string, uuids: UUID[]): Promise<EpisodeSource[]>;
  /**
   * The failed episodes of these groups (every group when undefined), and
   * how many of them were tried at least `maxAttempts` times, counted where
   * they are stored. Optional: a caller falls back to getEpisodes().
   */
  countFailedEpisodes?(groupIds: string[] | undefined, maxAttempts: number): Promise<FailedEpisodes>;

  // entities
  upsertEntity(node: EntityNode): Promise<void>;
  getEntity(uuid: UUID): Promise<EntityNode | undefined>;
  findEntityByName(groupId: string, name: string): Promise<EntityNode | undefined>;
  getEntities(groupId?: string, omitVectors?: boolean): Promise<EntityNode[]>;

  // facts
  addFact(edge: EntityEdge): Promise<void>;
  updateFact(edge: EntityEdge): Promise<void>;
  getFact(uuid: UUID): Promise<EntityEdge | undefined>;
  getFacts(groupId?: string, omitVectors?: boolean): Promise<EntityEdge[]>;
  getFactsForEntity(uuid: UUID): Promise<EntityEdge[]>;
  getFactsBetween(a: UUID, b: UUID): Promise<EntityEdge[]>;

  /**
   * The distinct group ids that hold an episode or an entity. Optional: a
   * caller falls back to getEpisodes() + getEntities() without a group.
   */
  listGroups?(): Promise<string[]>;

  /**
   * Run `fn` against a view of this store whose writes commit together or not
   * at all. Optional: a store without it has no partial-write failure mode
   * worth guarding (the in-memory graph).
   */
  transaction?<T>(fn: (tx: GraphStore) => Promise<T>): Promise<T>;
}

/** Stores that can dump/restore themselves as JSON (used by FilePersistence). */
export interface Snapshotable {
  toJSON(): string;
  loadJSON(json: string): void;
}

export function isSnapshotable(store: GraphStore): store is GraphStore & Snapshotable {
  const s = store as Partial<Snapshotable>;
  return typeof s.toJSON === 'function' && typeof s.loadJSON === 'function';
}

/**
 * In-memory graph with adjacency indexes. Fast, dependency-free, and the
 * reference implementation the other backends are tested against.
 *
 * Like the database's vector(N) columns, it pins the embedding dimension: the
 * first vector stored fixes it, and a vector of another length is rejected
 * instead of being scored against an incompatible space.
 */
export class MemoryGraphStore implements GraphStore, Snapshotable {
  private episodes = new Map<UUID, EpisodicNode>();
  private entities = new Map<UUID, EntityNode>();
  private facts = new Map<UUID, EntityEdge>();
  private byName = new Map<string, UUID>();
  private byEntity = new Map<UUID, Set<UUID>>();
  private dims: number | undefined;

  /** pinned by the first vector stored */
  get embeddingDims(): number | undefined {
    return this.dims;
  }

  /** Same failure (and wording) as PostgresStore for a wrong-length vector. */
  private checkDims(embedding?: number[]): void {
    if (!embedding || embedding.length === 0) return;
    if (this.dims === undefined) {
      this.dims = embedding.length;
    } else if (embedding.length !== this.dims) {
      throw new Error(
        `embedding dimension mismatch: store expects ${this.dims}, got ${embedding.length}. ` +
          `Changing the embedding model requires re-indexing (see README).`,
      );
    }
  }

  async transfer(from:string,to:string,data:GroupData) {
    // Called under both group locks. Preserve graph UUIDs and all vectors.
    for (const row of data.episodes) this.episodes.set(row.uuid,{...row,groupId:to});
    for (const row of data.facts) this.facts.set(row.uuid,{...row,groupId:to});
    for (const row of data.entities) {
      this.byName.delete(from+'::'+row.name.toLowerCase());
      this.byName.set(to+'::'+row.name.toLowerCase(),row.uuid);
      this.entities.set(row.uuid,{...row,groupId:to});
    }
  }

  async replaceGroup(group: string, data: GroupData) {
    // No await between removing the old indexes and installing the new ones.
    for (const [id, e] of this.episodes) if (e.groupId === group) this.episodes.delete(id);
    for (const [id, f] of this.facts) if (f.groupId === group) this.facts.delete(id);
    for (const [id, n] of this.entities) {
      if (n.groupId !== group) continue;
      this.entities.delete(id);
      this.byName.delete(group + '::' + n.name.toLowerCase());
      this.byEntity.delete(id);
    }
    for (const e of data.episodes) this.episodes.set(e.uuid, e);
    for (const n of data.entities) {
      this.entities.set(n.uuid, n);
      this.byName.set(group + '::' + n.name.toLowerCase(), n.uuid);
    }
    for (const f of data.facts) {
      this.facts.set(f.uuid, f);
      this.link(f.sourceNodeUuid, f.uuid);
      this.link(f.targetNodeUuid, f.uuid);
    }
  }

  async addEpisode(ep: EpisodicNode): Promise<void> {
    this.episodes.set(ep.uuid, ep);
  }
  async getEpisode(uuid: UUID): Promise<EpisodicNode | undefined> {
    return this.episodes.get(uuid);
  }
  async getEpisodes(groupId?: string): Promise<EpisodicNode[]> {
    return [...this.episodes.values()].filter((e) => !groupId || e.groupId === groupId);
  }
  async removeEpisode(uuid: UUID): Promise<void> {
    this.episodes.delete(uuid);
  }
  async getEpisodeSources(groupId: string, uuids: UUID[]): Promise<EpisodeSource[]> {
    return uuids.flatMap((id) => {
      const e = this.episodes.get(id);
      return e && (e.sourceRef || e.writer) && e.groupId === groupId ? [{ uuid: e.uuid, name: e.name, ...(e.writer && { writer: e.writer }), sourceRef: e.sourceRef }] : [];
    });
  }
  async countFailedEpisodes(groupIds: string[] | undefined, maxAttempts: number): Promise<FailedEpisodes> {
    let failed = 0;
    let givenUp = 0;
    for (const e of this.episodes.values()) {
      if (e.status !== 'failed' || (groupIds && !groupIds.includes(e.groupId))) continue;
      failed++;
      if ((e.attempts ?? 0) >= maxAttempts) givenUp++;
    }
    return { failed, givenUp };
  }

  async upsertEntity(node: EntityNode): Promise<void> {
    this.checkDims(node.nameEmbedding);
    // Mirror the database's UNIQUE (group_id, lower(name)) constraint: a second
    // entity with the same name in the same group updates the existing one.
    // Its uuid stays stable — facts already point at it, and stable identity is
    // what a database would do too.
    const key = `${node.groupId}::${node.name.toLowerCase()}`;
    const existingUuid = this.byName.get(key);
    if (existingUuid && existingUuid !== node.uuid) {
      const existing = this.entities.get(existingUuid);
      if (existing) {
        existing.labels = node.labels;
        existing.summary = node.summary;
        existing.attributes = node.attributes;
        existing.nameEmbedding = node.nameEmbedding ?? existing.nameEmbedding;
        existing.name = node.name;
      }
      return;
    }
    this.entities.set(node.uuid, node);
    this.byName.set(key, node.uuid);
  }

  async getEntity(uuid: UUID): Promise<EntityNode | undefined> {
    return this.entities.get(uuid);
  }
  async findEntityByName(groupId: string, name: string): Promise<EntityNode | undefined> {
    const id = this.byName.get(`${groupId}::${name.toLowerCase()}`);
    return id ? this.entities.get(id) : undefined;
  }
  async getEntities(groupId?: string): Promise<EntityNode[]> {
    return [...this.entities.values()].filter((n) => !groupId || n.groupId === groupId);
  }

  async addFact(edge: EntityEdge): Promise<void> {
    this.checkDims(edge.factEmbedding);
    this.facts.set(edge.uuid, edge);
    this.link(edge.sourceNodeUuid, edge.uuid);
    this.link(edge.targetNodeUuid, edge.uuid);
  }
  async updateFact(edge: EntityEdge): Promise<void> {
    this.checkDims(edge.factEmbedding);
    this.facts.set(edge.uuid, edge);
  }
  private link(entity: UUID, fact: UUID): void {
    let set = this.byEntity.get(entity);
    if (!set) this.byEntity.set(entity, (set = new Set()));
    set.add(fact);
  }
  async getFact(uuid: UUID): Promise<EntityEdge | undefined> {
    return this.facts.get(uuid);
  }
  async getFacts(groupId?: string): Promise<EntityEdge[]> {
    return [...this.facts.values()].filter((f) => !groupId || f.groupId === groupId);
  }
  async getFactsForEntity(uuid: UUID): Promise<EntityEdge[]> {
    const ids = this.byEntity.get(uuid);
    if (!ids) return [];
    return [...ids].map((id) => this.facts.get(id)!).filter(Boolean);
  }
  async getFactsBetween(a: UUID, b: UUID): Promise<EntityEdge[]> {
    return (await this.getFactsForEntity(a)).filter(
      (f) => (f.sourceNodeUuid === b || f.targetNodeUuid === b) && isFactActive(f),
    );
  }

  async listGroups(): Promise<string[]> {
    const ids = new Set<string>();
    for (const e of this.episodes.values()) ids.add(e.groupId);
    for (const n of this.entities.values()) ids.add(n.groupId);
    return [...ids].sort();
  }

  toJSON(): string {
    return JSON.stringify(
      {
        episodes: [...this.episodes.values()],
        entities: [...this.entities.values()],
        facts: [...this.facts.values()],
      },
      null,
      2,
    );
  }

  loadJSON(json: string): void {
    const data = JSON.parse(json, reviveDates) as {
      episodes: EpisodicNode[];
      entities: EntityNode[];
      facts: EntityEdge[];
    };
    this.episodes.clear();
    this.entities.clear();
    this.facts.clear();
    this.byName.clear();
    this.byEntity.clear();
    // a snapshot pins the dimension it was written with (not re-validated:
    // an old snapshot must still load, even if it holds mixed vectors — then
    // the most common length wins, and the ingest pipeline re-embeds the odd
    // records it touches)
    this.dims = mostCommon([
      ...(data.facts ?? []).map((f) => f.factEmbedding?.length),
      ...(data.entities ?? []).map((n) => n.nameEmbedding?.length),
    ]);
    for (const ep of data.episodes ?? []) this.episodes.set(ep.uuid, ep);
    for (const n of data.entities ?? []) {
      this.entities.set(n.uuid, n);
      this.byName.set(`${n.groupId}::${n.name.toLowerCase()}`, n.uuid);
    }
    for (const f of data.facts ?? []) {
      this.facts.set(f.uuid, f);
      this.link(f.sourceNodeUuid, f.uuid);
      this.link(f.targetNodeUuid, f.uuid);
    }
  }
}

/** ISO date strings under known keys back into Date objects. */
const DATE_KEYS = new Set(['validAt', 'invalidAt', 'expiredAt', 'createdAt']);
function reviveDates(k: string, v: unknown): unknown {
  if (typeof v === 'string' && DATE_KEYS.has(k)) return new Date(v);
  return v;
}

/** The most frequent positive length (first seen wins a tie), if any. */
function mostCommon(lengths: (number | undefined)[]): number | undefined {
  const counts = new Map<number, number>();
  for (const n of lengths) if (n) counts.set(n, (counts.get(n) ?? 0) + 1);
  let best: number | undefined;
  for (const [n, c] of counts) if (best === undefined || c > counts.get(best)!) best = n;
  return best;
}
