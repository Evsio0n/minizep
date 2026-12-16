/**
 * Explicit, billable embedding smoke test. Synthetic inputs only, no database or chat calls.
 * Set MINIZEP_EMBED_URL, MINIZEP_EMBED_MODEL, MINIZEP_EMBED_DIMS and MINIZEP_OPENAI_EMBED_KEY.
 * Run with node --import tsx demo/embedding-smoke.ts
 */
import { Minizep, OpenAIEmbedder, FallbackEmbedder } from '../src/index.js';
import { cosineSimilarity } from '../src/search/retrieval.js';
import { ScriptedLLM, entity, fact } from '../test/helpers.js';
import assert from 'node:assert/strict';

const base = process.env.MINIZEP_EMBED_URL;
const model = process.env.MINIZEP_EMBED_MODEL;
const dims = Number(process.env.MINIZEP_EMBED_DIMS);
if (!base || !model || !Number.isInteger(dims) || dims < 1) throw new Error('Configure URL, model and dimensions first');
const pairs = [
  ['Orchid 使用增量同步備份文件。','怎樣備份文檔？','How are file backups performed?'],
  ['Delta 每週五執行回歸測試。','哪天會做軟件回歸驗證？','When are regression tests scheduled?'],
  ['新成員由技術主管核准存取權限。','新人要找誰申請權限？','Who approves access for new hires?'],
  ['產品圖片儲存在物件儲存服務。','商品相片放在哪裡？','Where do we keep product photos?'],
  ['維護窗口是每週三凌晨兩點。','系統什麼時候例行維護？','When is the maintenance window?'],
  ['所有發票由財務組按月歸檔。','哪個部門保管發票？','Which team archives invoices?'],
  ['應用程式日誌保留三十天。','多久以前的應用日誌會被清除？','How long do we retain application logs?'],
  ['研發團隊決定將介面文件改用繁體中文。','API 說明要用什麼語言？','What language is used for technical documentation?'],
];
const embedder = new OpenAIEmbedder(base, model, undefined, { expectedDims:dims });
const values = pairs.flat();
const started = Date.now();
const vectors = await embedder.embedBatch(values);
const batchMs = Date.now() - started;
const scores = [1,2].map(column => {
  let first = 0, aboveFloor = 0;
  const positive: number[] = [];
  for (let i=0;i<pairs.length;i++) {
    const scores = pairs.map((_,j)=>cosineSimilarity(vectors[i*3+column],vectors[j*3]));
    positive.push(scores[i]);
    if (scores.indexOf(Math.max(...scores)) === i) first++;
    if (scores[i] >= 0.4) aboveFloor++;
  }
  return { first, aboveFloor, min: +Math.min(...positive).toFixed(3) };
});
const llm = new ScriptedLLM(() => ({
  entities: [entity('Orchid'),entity('Delta'),entity('Acme')],
  facts: [fact('Orchid','Delta','USES'),fact('Delta','Acme','SUPPORTS'),fact('Acme','Orchid','TESTS')],
  invalidations: [],
}));
const measured = async (batchSize: number) => {
  const backend = new OpenAIEmbedder(base, model, undefined, {expectedDims:dims,batchSize});
  const zep = new Minizep({llm,embedder:new FallbackEmbedder([backend])});
  const start = Date.now();
  const r = await zep.ingest.addEpisode({groupId:'synthetic',content:'Orchid uses Delta. Delta supports Acme. Acme tests Orchid.'});
  assert.equal(r.status,'processed',r.error);
  const data = [...r.entities.map(e=>e.nameEmbedding!),...r.facts.map(f=>f.factEmbedding!)];
  assert.equal(data.length,6);
  return { ms:Date.now()-start, data };
};
const serial=await measured(1), batch=await measured(32);
const agreement=Math.min(...serial.data.map((v,i)=>cosineSimilarity(v,batch.data[i])));
assert.ok(agreement > 0.999, 'batched vectors differ from single-input vectors');
console.log(JSON.stringify({model,dims, pairs:pairs.length, zh:scores[0], en:scores[1], batchMs,
  serialIngestMs:serial.ms, batchIngestMs:batch.ms, minCosine:agreement}));
