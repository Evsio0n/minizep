import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Minizep} from '../src/index.js';
import {ScriptedLLM, deterministicEmbedder, entity, fact} from './helpers.js';
import {MemoryGraphStore} from '../src/store/memory-store.js';
import type {EpisodicNode} from '../src/model/types.js';

test('four extractions, chronological commits, failed item isolated and other groups untouched',async()=>{
 const old=process.env.MINIZEP_RETRY_EXTRACT_CONCURRENCY;
 process.env.MINIZEP_RETRY_EXTRACT_CONCURRENCY='4';
 const commits:string[]=[];
 class Store extends MemoryGraphStore {
   override async addEpisode(e:EpisodicNode) {
     if(e.attempts===2) commits.push(e.content);
     await super.addEpisode(e);
   }
 }
 try{
  let active=0,peak=0,initial=true;
  const llm=new ScriptedLLM(async (content)=>{
   if(initial)throw Error('first attempt');
   peak=Math.max(peak,++active);
   await new Promise(r=>setTimeout(r,40-Number(content)*3));
   active--;
   if(content==='2')throw Error('isolated');
   return {entities:[entity('Alice'),entity('Acme')],facts:[fact('Alice','Acme','WORKS_AT')],invalidations:[]};
  });
  const z=new Minizep({store:new Store(),llm,embedder:deterministicEmbedder()});
  for(let i=0;i<10;i++){
   await z.ingest.addEpisode({content:String(i),groupId:i===9?'other':'g'});
   await new Promise(r=>setTimeout(r,3));
  }
  initial=false;
  assert.deepEqual(await z.ingest.retryFailed('g'),{retried:9,succeeded:8,stillFailing:1});
  assert.equal(peak,4);
  assert.deepEqual(commits,['0','1','2','3','4','5','6','7','8']);
  assert.equal(llm.calls.length,19);
  assert.equal((await z.store.getFacts('g')).length,1);
  assert.equal((await z.store.getFacts('g'))[0].episodes.length,8);
  assert.equal((await z.store.getEpisodes('other'))[0].attempts,1);
  assert.equal((await z.store.getEpisodes('g')).filter(e=>e.status==='failed').length,1);
 }finally{if(old===undefined)delete process.env.MINIZEP_RETRY_EXTRACT_CONCURRENCY;else process.env.MINIZEP_RETRY_EXTRACT_CONCURRENCY=old}
});
