import type { GroupData } from '../store/memory-store.js';
import type { EpisodicNode } from '../model/types.js';

function segments(e: EpisodicNode) {
  const ref = e.sourceRef;
  const parts: string[] = [];
  if (ref?.path) parts.push(...ref.path.replaceAll('\\','/').split('/').slice(0,-1));
  if (ref?.url) {
    try {
      const url = new URL(ref.url);
      const path = url.pathname.split('/').filter(Boolean);
      if (['github.com','gitlab.com','bitbucket.org'].includes(url.hostname)) {
        if (path[1]) parts.push(decodeURIComponent(path[1]).replace(/\.git$/i,''));
      } else parts.push(...path.slice(0,-1).map(x=>decodeURIComponent(x)));
    } catch { /* malformed references do not suggest destinations */ }
  }
  return new Set(parts.filter(Boolean).map(x=>x.toLowerCase()));
}

/** Classification is a review aid. Do not infer a writer or change a grant. */
export function inspectQuality(group:string, data:GroupData, allowed:string[]) {
  const linked = new Set(data.facts.flatMap(f=>[f.sourceNodeUuid,f.targetNodeUuid]));
  const isolated = data.entities.filter(n=>!linked.has(n.uuid)).map(n=>({
    id:n.uuid, name:n.name, has_summary:!!n.summary.trim(),
  }));
  const active = data.episodes.filter(e=>e.status!=='forgotten').sort((a,b)=>+b.createdAt- +a.createdAt);
  const duplicates = new Map<string,string[]>();
  const notes = active.map(e=>{
    const text = e.content.trim().toLowerCase();
    if (text && (e.status ?? 'processed')==='processed') {
      const ids = duplicates.get(text) ?? [];
      ids.push(e.uuid);
      duplicates.set(text,ids);
    }
    const parts = segments(e);
    const candidates = allowed.filter(g=>parts.has(g.split('/').at(-1)!.toLowerCase()));
    const target = candidates.length===1 && candidates[0]!==group ? candidates[0] : undefined;
    return {id:e.uuid, name:e.name, failed:e.status==='failed', unknown:!e.writer, target,
      match:target?.split('/').at(-1), reference:!!e.sourceRef,
      path:e.sourceRef?.path};
  });
  const sets = [...duplicates.values()].filter(d=>d.length>1);
  return {group_id:group, notes, isolated, duplicates:sets, forgotten:data.episodes.length-active.length};
}
