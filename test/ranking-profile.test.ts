import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Minizep } from '../src/index.js';
import { RANKING, rankingProfile, rerank, type SearchCandidate, type RankingProfile } from '../src/search/rerank.js';

function rank(profile: RankingProfile, rows: Partial<SearchCandidate>[], distances: number[] = [], floor?: number) {
  const candidates = rows.map((r,i) => ({
    ...r, edge:{uuid:String(i),createdAt:new Date(0)},
  } as SearchCandidate));
  const d = new Map(distances.map((v,i) => [String(i),v]));
  return rerank(candidates,d,{limit:5,profile,minCosine:floor??RANKING[profile].floor}).map(r=>r.edge.uuid);
}
test('profile selection validates the environment, defaults unchanged',()=>{
  assert.equal(rankingProfile(' '),'balanced');
  assert.throws(()=>rankingProfile('constructor'));
  assert.equal(new Minizep({profile:'recall'}).profile,'recall');
});
test('floor, query gate, direct support, and degraded fallback are separate',()=>{
  const weak = [{keywordRank:1, vectorRank:1, cosine:.15}];
  assert.deepEqual(rank('default',weak),['0']);
  assert.deepEqual(rank('balanced',weak),[]);
  assert.deepEqual(rank('balanced',weak,[0]),['0']);
  assert.deepEqual(rank('recall',weak,[],-1),['0']);
  assert.deepEqual(rank('recall',[{keywordRank:1}]),['0']);
  assert.deepEqual(rank('recall',[{vectorRank:1,cosine:.26}]),['0']);
  assert.deepEqual(rank('balanced',[{vectorRank:1,cosine:.26}]),[]);
  assert.deepEqual(rank('default',[{vectorRank:1,cosine:.31}]),[]);
  assert.deepEqual(rank('balanced',[{vectorRank:1,cosine:.31}]),['0']);
});
test('recall boosts direct support and vector rank without rewarding one-hop hits',()=>{
  const rows=[{keywordRank:1,cosine:.15},{vectorRank:1,cosine:.6},{cosine:.12}];
  assert.deepEqual(rank('default',rows,[1]),['0','1']);
  assert.deepEqual(rank('recall',rows,[1]),['1','0']);
  assert.deepEqual(rank('recall',rows,[1,0,1]),['1','0']);
});
