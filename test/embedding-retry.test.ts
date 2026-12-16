import {test} from 'node:test';
import assert from 'node:assert/strict';
import {OpenAIEmbedder} from '../src/provider/openai-embedder.js';
test('embedding retries transient upstream failures only and stops after three attempts',async t=>{
 const client=new OpenAIEmbedder('http://127.0.0.1','test','test');
 let codes=[500,503,200];
 const mock=t.mock.method(globalThis,'fetch',async()=>{
   const status=codes.shift()??500;
   return new Response(JSON.stringify({data:[{embedding:[1,2]}]}),{status});
 });
 assert.deepEqual(await client.embed('a'),[1,2]);
 assert.equal(mock.mock.callCount(),3);
 codes=[401,200];
 await assert.rejects(client.embed('b'),/401/);
 assert.equal(mock.mock.callCount(),4);
 codes=[500,500,500,200];
 await assert.rejects(client.embed('c'),/500/);
 assert.equal(mock.mock.callCount(),7);
});
