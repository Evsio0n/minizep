import { Minizep } from '../src/index.js';

// The built-in mock extractor and hash embedder never call an external service.
const zep = new Minizep();

console.log('=== 1. 摄取：Alice 加入 Acme ===');
await zep.ingest.addEpisode({
  groupId: 'demo',
  content: 'Alice works at Acme. Alice likes Bob.',
});

console.log('\n=== 2. 摄取：矛盾信息 —— Alice 离开 Acme ===');
await zep.ingest.addEpisode({
  groupId: 'demo',
  content: 'Alice left Acme.',
});

console.log('\n--- 当前活跃事实 (what is true NOW) ---');
for (const f of await zep.factsAbout('Alice', { groupId: 'demo' })) {
  console.log(
    `  [${f.fact.name}] ${f.sourceName} -> ${f.targetName} | "${f.fact.fact}" | valid: ${f.fact.validAt?.toISOString().slice(0, 10)}`,
  );
}

console.log('\n--- 含历史 (includeHistorical: 被 supersede 的事实也可见) ---');
for (const f of await zep.factsAbout('Alice', { groupId: 'demo', includeHistorical: true })) {
  console.log(
    `  [${f.fact.name}] "${f.fact.fact}" | expiredAt: ${f.fact.expiredAt?.toISOString().slice(0, 10) ?? '-'} invalidAt: ${f.fact.invalidAt?.toISOString().slice(0, 10) ?? '-'}`,
  );
}

console.log('\n=== 3. 时间旅行 ===');
// 摄取一条更早的事实：去年 Alice 在 StartupCo
await zep.ingest.addEpisode({
  groupId: 'demo',
  content: 'Alice works at StartupCo.',
  validAt: new Date('2024-01-15'),
});
const mid2024 = new Date('2024-06-01');
console.log(`--- 2024-06-01 时，Alice 的状态 ---`);
for (const f of await zep.factsAt(mid2024, 'demo')) {
  console.log(`  ${f.sourceName} --${f.fact.name}--> ${f.targetName}  (learned: ${f.fact.createdAt.toISOString().slice(0, 10)})`);
}

console.log('\n=== 4. 混合检索 (BM25 + cosine + RRF) ===');
console.log('  embedder: hash (offline demo)');
for (const q of ['Alice Acme work', '职业 工作 employer', 'who likes whom']) {
  console.log(`  -- query: "${q}"`);
  for (const r of await zep.searchFacts(q, { groupId: 'demo' })) {
    console.log(`     ${r.sourceName} --${r.fact.name}--> ${r.targetName} | "${r.fact.fact}"`);
  }
}

console.log('\n=== 5. 持久化快照 (前 40 行) ===');
const snap = zep.snapshot();
console.log(snap.split('\n').slice(0, 40).join('\n'), '\n... (truncated)');

console.log('\n=== 6. 快照重载 ===');
const zep2 = new Minizep();
zep2.load(snap);
console.log(
  `  重载后: ${(await zep2.store.getEntities()).length} 实体, ${(await zep2.store.getFacts()).length} 事实, ` +
    `${(await zep2.store.getEpisodes()).length} episodes`,
);
