import type { GroupData } from '../store/memory-store.js';
import { createHash } from 'node:crypto';

export function digestGroup(data: GroupData) {
  const hash = createHash('sha256');
  for (const rows of [data.episodes, data.entities, data.facts]) {
    for (const row of [...rows].sort((a,b) => a.uuid.localeCompare(b.uuid))) hash.update(JSON.stringify(row));
  }
  return hash.digest('hex');
}

/** Only whole, independently attributable graph fragments may change scope.
 * Never copy a shared summary or silently pull in an unselected episode. */
export function planTransfer(source: GroupData, target: GroupData, ids: string[]) {
  const selected = new Set(ids);
  const episodes = source.episodes.filter(e=>selected.has(e.uuid));
  const blocks = new Set<string>();
  if (!ids.length || episodes.length!==ids.length) blocks.add('invalid_selection');
  if (episodes.some(e=>e.status && e.status!=='processed')) blocks.add('not_processed');
  if ([...source.episodes,...target.episodes].some(e=>e.status==='pending')) blocks.add('pending');
  const hashes = new Set(target.episodes.filter(e=>e.status!=='forgotten' && e.contentHash)
    .map(e=>JSON.stringify([e.writer?.source_id,e.contentHash])));
  if (episodes.some(e=>e.contentHash && hashes.has(JSON.stringify([e.writer?.source_id,e.contentHash]))))
    blocks.add('duplicate_target');
  const nodes = new Set<string>();
  const depends = (attributes:Record<string,unknown>) => Object.values(attributes).some(v=>typeof v==='string' && selected.has(v));
  const facts = source.facts.filter(f=>f.episodes.some(id=>selected.has(id)) || depends(f.attributes));
  for(const f of facts) {
    if(!f.episodes.length || !f.episodes.every(id=>selected.has(id))) blocks.add('shared_fact');
    if (f.attributes.closedByEpisode && !selected.has(String(f.attributes.closedByEpisode))) blocks.add('history');
    nodes.add(f.sourceNodeUuid);
    nodes.add(f.targetNodeUuid);
  }
  const hasHistory = facts.some(f => f.expiredAt || f.invalidAt || f.attributes.reopenedFrom ||
    f.attributes.reopenedAs || f.attributes.closedByEpisode);
  const entities = source.entities.filter(n=>nodes.has(n.uuid) || depends(n.attributes));
  const targetNames = new Set(target.entities.map(n=>n.name.toLowerCase()));
  for(const n of entities) {
    nodes.add(n.uuid);
    const {createdByEpisode,summaryByEpisode} = n.attributes;
    if (typeof createdByEpisode!=='string' || !selected.has(createdByEpisode) ||
      (n.summary && (typeof summaryByEpisode!=='string' || !selected.has(summaryByEpisode)))) blocks.add('shared_entity');
    if(targetNames.has(n.name.toLowerCase())) blocks.add('name_conflict');
  }
  if(entities.length!==nodes.size) blocks.add('missing_endpoint');
  const edgeIds = new Set(facts.map(f=>f.uuid));
  if(source.facts.some(f=>!edgeIds.has(f.uuid) && (nodes.has(f.sourceNodeUuid)||nodes.has(f.targetNodeUuid))))
    blocks.add('shared_entity');
  // Do not replay a manual correction into another group's context.
  if (hasHistory && blocks.size) blocks.add('history');
  return {data:{episodes,entities,facts}, blocks:[...blocks]};
}
