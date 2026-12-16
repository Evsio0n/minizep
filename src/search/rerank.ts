/**
 * Graph-aware reranking of hybrid-search candidates, shared by the in-memory
 * and the database search paths (after Graphiti's node-distance reranker, but
 * as a bonus on top of the text ranking instead of a replacement for it):
 *
 *   fused score = RRF(keyword rank, vector rank) + proximity bonus
 *
 * where the bonus depends on the fact's graph distance to the entities the
 * query names: 0 when it touches one, 1 when it touches a direct neighbour of
 * one. Then a relevance cut: a candidate with no keyword hit, no proximity and
 * a low cosine is dropped, so an unrelated query can come back empty.
 */
import type { EntityEdge } from '../model/types.js';

/** RRF's k, as in rrfFuseScored: first place in one ranking is worth 1/(k+1). */
export const RRF_K = 60;

// Direct and neighbour weights are fractions of a first-place RRF score.
// The gate applies to the query as a whole, the floor to vector-only candidates.
export const RANKING = {
  default:  { floor: 0.40, k: RRF_K, vector: 1,   direct: 0.125, neighbor: 0.0625, gate: 0 },
  balanced: { floor: 0.30, k: RRF_K, vector: 1,   direct: 0.5,   neighbor: 0.25,   gate: 0.24 },
  recall:   { floor: 0.26, k: 10,    vector: 1.5, direct: 1,     neighbor: 0,      gate: 0.24 },
} as const;
export type RankingProfile = keyof typeof RANKING;
export const DEFAULT_MIN_COSINE = RANKING.balanced.floor;

export function rankingProfile(input = process.env.MINIZEP_SEARCH_PROFILE): RankingProfile {
  const name = input?.trim() || 'balanced';
  if (!Object.hasOwn(RANKING, name)) throw new Error('MINIZEP_SEARCH_PROFILE must be default, balanced or recall');
  return name as RankingProfile;
}

/** One fact a search found, with what each retriever said about it. */
export interface SearchCandidate {
  edge: EntityEdge;
  /** 1-based place in the keyword (BM25) ranking; unset when no query term is in the fact */
  keywordRank?: number;
  /** 1-based place in the vector ranking; unset when the fact was not ranked by vector */
  vectorRank?: number;
  /** cosine between the query and fact vectors; unset without either */
  cosine?: number;
}

/**
 * The neighbours of the entities `anchors`: the other endpoints of the facts
 * in `facts` that touch an anchor. `facts` must be the visible facts (the
 * search's time filter), all of those touching an anchor, so a relationship
 * that ended does not make its entities neighbours.
 */
export function neighboursOf(anchors: ReadonlySet<string>, facts: readonly EntityEdge[]): Set<string> {
  const neighbours = new Set<string>();
  for (const f of facts) {
    const fromSource = anchors.has(f.sourceNodeUuid);
    const fromTarget = anchors.has(f.targetNodeUuid);
    if (fromSource && !fromTarget) neighbours.add(f.targetNodeUuid);
    if (fromTarget && !fromSource) neighbours.add(f.sourceNodeUuid);
  }
  return neighbours;
}

/**
 * Graph distance of each fact in `facts` from the entities `anchors`: 0 for a
 * fact touching an anchor, 1 for a fact touching one of their `neighbours`
 * (neighboursOf). Facts further away are absent. It depends on nothing but
 * each fact's endpoints, so any candidate can be scored, whichever retriever
 * found it.
 */
export function graphDistances(
  anchors: ReadonlySet<string>,
  neighbours: ReadonlySet<string>,
  facts: readonly EntityEdge[],
): Map<string, number> {
  const distance = new Map<string, number>();
  for (const f of facts) {
    if (anchors.has(f.sourceNodeUuid) || anchors.has(f.targetNodeUuid)) distance.set(f.uuid, 0);
    else if (neighbours.has(f.sourceNodeUuid) || neighbours.has(f.targetNodeUuid)) distance.set(f.uuid, 1);
  }
  return distance;
}

/**
 * Fused score for every candidate that passes the relevance cut, best first,
 * at most `limit`. Equal scores go to the most recently learned fact, then by
 * uuid: the backends list candidates in different orders (the database's
 * neighbourhood comes newest first), and that must not change the result.
 */
export function rerank(
  candidates: readonly SearchCandidate[],
  distance: ReadonlyMap<string, number>,
  opts: { limit: number; minCosine: number; profile?: RankingProfile },
): { edge: EntityEdge; score: number }[] {
  const hasVector = candidates.some(c => c.cosine !== undefined);
  // In an outage keep lexical search and the original graph boost available.
  const p = RANKING[hasVector ? opts.profile ?? 'balanced' : 'default'];
  if (p.gate && opts.minCosine > -1 &&
      !candidates.some(c => distance.get(c.edge.uuid) === 0 || (c.cosine ?? -1) >= p.gate)) return [];
  const scored: { edge: EntityEdge; score: number }[] = [];
  for (const c of candidates) {
    const d = distance.get(c.edge.uuid);
    const bonus = (d === 0 ? p.direct : d === 1 ? p.neighbor : 0) / (p.k + 1);
    if (!c.keywordRank && !bonus && !((c.cosine ?? -1) >= opts.minCosine)) continue;
    const score =
      (c.keywordRank ? 1 / (p.k + c.keywordRank) : 0) + (c.vectorRank ? p.vector / (p.k + c.vectorRank) : 0) + bonus;
    scored.push({ edge: c.edge, score });
  }
  return scored.sort((a, b) => b.score - a.score || newestFirst(a.edge, b.edge)).slice(0, opts.limit);
}

/** Most recently learned first, then by uuid (the database's ORDER BY created_at DESC, uuid). */
function newestFirst(a: EntityEdge, b: EntityEdge): number {
  return b.createdAt.getTime() - a.createdAt.getTime() || (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0);
}
