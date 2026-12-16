import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// Drive the actual SVG event handlers without needing a browser or a live graph.
const html = readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
const source = html.slice(html.indexOf('class GraphView {'),html.indexOf('\n}',html.indexOf('class GraphView {'))+2);
function fixture() {
  const listeners:Record<string,(event:object)=>void> = {};
  const noop = () => {};
  class Element {
    closest(selector:string) { return selector==='[data-node]' ? this : null; }
    getAttribute() { return 'node'; }
  }
  const scope = {Element, cancelAnimationFrame:noop, setTimeout:noop, flushDeferred:noop, pointerBusy:false,
    G:{ZOOM_MIN:0.1,ZOOM_MAX:4}, clamp:(v:number,min:number,max:number)=>Math.min(max,Math.max(min,v))};
  const graph=Object.create(runInNewContext('('+source+')',scope).prototype);
  const node={uuid:'node',fx:null,fy:null};
  const taps:string[]=[];
  const svg={
    classList:{add:noop,remove:noop}, setPointerCapture:noop, releasePointerCapture:noop,
    getBoundingClientRect:()=>({left:20,top:100}),
    addEventListener:(name:string,fn:(ev:object)=>void)=>{listeners[name]=fn},
  };
  Object.assign(graph,{svg, touches:new Map(), nodes:new Map([['node',node]]), k:1,tx:0,ty:0,
    on:{node:()=>taps.push('node'),background:()=>taps.push('background')},
    host:{focus:noop,addEventListener:noop},tip:{},applyTransform:noop,sim:{setFree:noop,wake:noop},start:noop});
  graph.bind();
  function fire(type:string,id:number,x=0,y=0,onNode=false) {
    listeners[type]({type,button:0,pointerId:id,pointerType:'touch',target:onNode?new Element():svg,
      clientX:x+20,clientY:y+100,preventDefault:noop});
  }
  return {fire,graph,node,taps,scope};
}

test('graph pinch follows the moving midpoint and lifts into a pan without clicking',()=>{
  const {fire,graph,taps,scope}=fixture();
  fire('pointerdown',1,50,80);
  fire('pointerdown',2,150,80);
  fire('pointermove',2,250,80);
  assert.deepEqual([graph.k,graph.tx,graph.ty],[2,-50,-80]);
  fire('pointermove',2,100,80);
  assert.deepEqual([graph.k,graph.tx,graph.ty],[0.5,25,40]);
  fire('pointerup',1);
  fire('pointermove',2,110,100);
  assert.deepEqual([graph.tx,graph.ty],[35,60]);
  fire('pointerup',2);
  assert.deepEqual(taps,[]);
  assert.equal(scope.pointerBusy,false);
});

test('pinch releases a dragged node, handles extra fingers and cancellation, then permits taps',()=>{
  const {fire,graph,node,taps,scope}=fixture();
  fire('pointerdown',1,10,20,true);
  fire('pointermove',1,30,20);
  assert.equal(node.fx,30);
  fire('pointerdown',2,80,20);
  assert.equal(node.fx,null);
  fire('pointermove',2,300,20);
  assert.equal(graph.k,4);
  fire('pointermove',2,31,20);
  assert.equal(graph.k,0.1);
  fire('pointerdown',3,100,20);
  fire('pointercancel',2);
  fire('lostpointercapture',1);
  fire('pointerup',3);
  assert.equal(scope.pointerBusy,false);
  assert.equal(graph.touches.size,0);
  fire('pointerdown',4,50,50,true);
  fire('pointerup',4);
  assert.deepEqual(taps,['node']);
});
