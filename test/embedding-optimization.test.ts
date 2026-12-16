import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Minizep, FallbackEmbedder, OpenAIEmbedder, HashEmbedder } from '../src/index.js';
import { ScriptedLLM, entity, fact } from './helpers.js';

type Row = { index?: number; embedding: number[] };
const provider = (batchSize = 32) => new OpenAIEmbedder('https://mock.invalid', 'text-embedding-3-small', 'dummy', {
  expectedDims: 2, batchSize,
});
const llm = new ScriptedLLM(() => ({
  entities: [entity('Alice'), entity('Acme')],
  facts: [fact('Alice', 'Acme', 'WORKS_AT')],
  invalidations: [],
}));
function stub(t: import('node:test').TestContext, respond: (inputs: string[]) => Row[] | Response) {
  const calls: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body));
    calls.push(input);
    const answer = respond(input);
    return answer instanceof Response ? answer : Response.json({ data: answer });
  });
  return calls;
}

test('batch ingestion uses one request and response indices, including through the fallback chain', async t => {
  const calls = stub(t, inputs => inputs.map((_, index) => ({ index, embedding: [1, index + 1] })).reverse());
  const zep = new Minizep({ llm, embedder: new FallbackEmbedder([provider()]) });
  const result = await zep.ingest.addEpisode({ groupId:'g',content:'Alice works at Acme.' });
  assert.equal(result.status,'processed');
  assert.equal(calls.length,1);
  assert.equal(calls[0].length,3);
  assert.deepEqual((await zep.store.findEntityByName('g','Alice'))?.nameEmbedding,[1,1]);
  assert.deepEqual((await zep.store.getFacts('g'))[0].factEmbedding,[1,3]);
});

test('batch limits and cancellation prevent later requests', async t => {
  const controller = new AbortController();
  const calls = stub(t, inputs => {
    if (inputs[0] === 'stop') controller.abort();
    return inputs.map((_,index) => ({ index,embedding:[1,1] }));
  });
  const e = provider(2);
  assert.deepEqual(await e.embedBatch([]),[]);
  assert.equal((await e.embedBatch(['1','2','3'])).length,3);
  await assert.rejects(e.embedBatch(['stop','4','5'],controller.signal),{name:'AbortError'});
  assert.deepEqual(calls,[['1','2'],['3'],['stop','4']]);
});

test('incomplete or corrupted embedding rows never reach the graph', async t => {
  let data: Row[] = [];
  stub(t, () => data);
  const v = { index:0,embedding:[1,1] };
  for (const bad of [[v], [v,v], [v,{...v,index:3}], [v,{embedding:[1,1]}],
    [v,{index:1,embedding:[1]}], [v,{index:1,embedding:[0,0]}], [v,{index:1,embedding:[NaN,0]}]]) {
    data = bad;
    await assert.rejects(provider().embedBatch(['a','b']), /embeddings API/);
  }
  const zep = new Minizep({ llm, embedder: new FallbackEmbedder([provider()]) });
  const result = await zep.ingest.addEpisode({ groupId:'g',content:'Alice works at Acme.' });
  assert.equal(result.status,'failed');
  assert.equal((await zep.store.getEntities('g')).length,0);
  assert.equal((await zep.store.getFacts('g')).length,0);
});

test('transient HTTP status retries only once, no retry on auth errors, body stays private', async t => {
  let status = 429;
  const calls = stub(t, () => new Response('PRIVATE CONTENT',{status,headers:{'retry-after':'0'}}));
  await assert.rejects(provider().embed('a'), error => String(error).includes('429') && !String(error).includes('PRIVATE'));
  assert.equal(calls.length,2);
  status = 401;
  await assert.rejects(provider().embed('a'),/401/);
  assert.equal(calls.length,3);
});

test('concurrent query embeddings share a request only within one group and never persist', async () => {
  const model = new HashEmbedder(8);
  let queries = 0;
  const zep = new Minizep({llm,embedder:{async embed(text) {
    if (text === 'query') { queries++; await new Promise(resolve => setTimeout(resolve,10)); }
    return model.embed(text);
  }}});
  for (const groupId of ['a','b']) await zep.ingest.addEpisode({groupId,content:'Alice works at Acme.'});
  const search = (groupId:string) => zep.searchFactsDetailed('query',{groupId});
  await Promise.all([search('a'),search('a'),search('b')]);
  assert.equal(queries,2);
  await search('a');
  assert.equal(queries,3);
});

test('wrong query dimension produces keyword-only results',async()=>{
  const zep = new Minizep({llm,embedder:{embed: text => new HashEmbedder(text==='Acme query'?3:8).embed(text)}});
  await zep.ingest.addEpisode({groupId:'g',content:'Alice works at Acme.'});
  const result = await zep.searchFactsDetailed('Acme query',{groupId:'g'});
  assert.ok(result.degraded);
  assert.equal(result.results.length,1);
});

test('passive embedding health follows failures and recovery without issuing probes', async t => {
  let down = true;
  const calls = stub(t, () => down ? new Response('unavailable', {status:401}) : [{index:0,embedding:[1,0]}]);
  const chain = new FallbackEmbedder([provider()]);
  assert.equal(chain.status().state,'unknown');
  await assert.rejects(chain.embed('a'));
  assert.equal(chain.status().state,'degraded');
  down = false;
  await chain.embed('b');
  assert.deepEqual(chain.status(),{state:'ok',dimensions:2});
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(chain.embedBatch(['c'],abort.signal));
  assert.equal(chain.status().state,'ok');
  assert.equal(calls.length,2);
});
