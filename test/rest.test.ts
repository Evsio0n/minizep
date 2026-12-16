import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, call, connect, startServer, waitFor } from './server-helpers.js';

test('rest: requests need a valid bearer token', async () => {
  const srv = await startServer();
  try {
    const none = await api(srv.base, 'GET', '/v1/stats');
    assert.equal(none.status, 401);
    assert.equal(none.headers.get('www-authenticate'), 'Bearer');
    assert.deepEqual(none.body, { error: 'missing bearer token' });
    assert.equal((await api(srv.base, 'GET', '/v1/stats', { token: 'wrong' })).status, 403);
    assert.equal((await api(srv.base, 'GET', '/v1/stats', { token: 'tokA' })).status, 200);
  } finally {
    await srv.close();
  }
});

test('rest: anonymous mode (no tokens configured, explicitly allowed) accepts any group', async () => {
  const srv = await startServer({ tokens: new Map(), allowAnonymous: true });
  try {
    const r = await api(srv.base, 'POST', '/v1/memories', { body: { content: 'Alice works at Acme.', group_id: 'x' } });
    assert.equal(r.status, 201);
    assert.equal(r.body.group_id, 'x');
    const refused = await startServer({ tokens: new Map() });
    try {
      assert.equal((await api(refused.base, 'GET', '/v1/stats')).status, 401);
    } finally {
      await refused.close();
    }
  } finally {
    await srv.close();
  }
});

test('rest: POST /v1/memories reports processed (201), then duplicate (200)', async () => {
  const srv = await startServer();
  try {
    const body = { content: 'Alice works at Acme.', valid_at: '2024-03-01T09:00:00Z', name: 'note', source: 'text' };
    const first = await api(srv.base, 'POST', '/v1/memories', { token: 'tokA', body });
    assert.equal(first.status, 201);
    assert.equal(first.body.status, 'processed');
    assert.equal(first.body.group_id, 'teamA');
    assert.equal(first.body.error, null);
    assert.equal(first.body.facts[0].fact, 'Alice works at Acme');
    assert.equal(first.body.facts[0].valid_at, '2024-03-01T09:00:00.000Z');
    assert.deepEqual(first.body.dropped, { entities: 0, facts: 0, invalidations: 0 });

    const again = await api(srv.base, 'POST', '/v1/memories', { token: 'tokA', body });
    assert.equal(again.status, 200);
    assert.equal(again.body.status, 'duplicate');
    assert.equal(again.body.episode_uuid, first.body.episode_uuid);
  } finally {
    await srv.close();
  }
});

test('rest: idempotency_key makes a resend a duplicate whatever its content', async () => {
  const srv = await startServer();
  try {
    const one = await api(srv.base, 'POST', '/v1/memories', {
      token: 'tokA',
      body: { content: 'Alice works at Acme.', idempotency_key: 'msg-42' },
    });
    const two = await api(srv.base, 'POST', '/v1/memories', {
      token: 'tokA',
      body: { content: 'Alice works at Acme (edited).', idempotency_key: 'msg-42' },
    });
    assert.equal(one.status, 201);
    assert.equal(two.body.status, 'duplicate');
    // keys are per group: another tenant's identical key is unrelated
    const other = await api(srv.base, 'POST', '/v1/memories', {
      token: 'tokB',
      body: { content: 'Bob works at Borealis.', idempotency_key: 'msg-42' },
    });
    assert.equal(other.status, 201);
  } finally {
    await srv.close();
  }
});

test('rest: a failed extraction is 502, keeps the episode and says so', async () => {
  const srv = await startServer();
  try {
    srv.llm.failWith = 'LLM HTTP 500: upstream error';
    const r = await api(srv.base, 'POST', '/v1/memories', { token: 'tokA', body: { content: 'Alice works at Acme.' } });
    assert.equal(r.status, 502);
    assert.equal(r.body.status, 'failed');
    assert.match(r.body.error, /extraction failed: LLM HTTP 500.*stored for retry/);
    const ep = await api(srv.base, 'GET', `/v1/episodes/${r.body.episode_uuid}`, { token: 'tokA' });
    assert.equal(ep.body.episode.status, 'failed');
    assert.match(ep.body.episode.error, /HTTP 500/);

    srv.llm.failWith = null;
    const retry = await api(srv.base, 'POST', '/v1/episodes/retry-failed', { token: 'tokA' });
    assert.equal(retry.status, 200);
    assert.deepEqual(retry.body, { group_id: 'teamA', retried: 1, succeeded: 1, still_failing: 0 });
  } finally {
    await srv.close();
  }
});

test('rest: async ingestion answers 202 with a job to poll', async () => {
  const srv = await startServer();
  try {
    srv.llm.hold();
    const r = await api(srv.base, 'POST', '/v1/memories', {
      token: 'tokA',
      body: { content: 'Alice works at Acme.', async: true },
    });
    assert.equal(r.status, 202);
    assert.equal(r.body.status, 'queued');
    const pending = await api(srv.base, 'GET', `/v1/episodes/${r.body.episode_uuid}`, { token: 'tokA' });
    assert.equal(pending.body.episode.status, 'pending');

    const job = await api(srv.base, 'GET', `/v1/memories/jobs/${r.body.job_id}`, { token: 'tokA' });
    assert.equal(job.status, 200);
    assert.ok(['queued', 'running'].includes(job.body.status));
    assert.equal(job.body.episode_uuid, r.body.episode_uuid);
    assert.equal(job.body.group_id, 'teamA');

    // another tenant cannot see it
    assert.equal((await api(srv.base, 'GET', `/v1/memories/jobs/${r.body.job_id}`, { token: 'tokB' })).status, 404);

    srv.llm.release();
    await waitFor(async () => {
      const j = await api(srv.base, 'GET', `/v1/memories/jobs/${r.body.job_id}`, { token: 'tokA' });
      return j.body.status === 'succeeded';
    });
    const done = await api(srv.base, 'GET', `/v1/memories/jobs/${r.body.job_id}`, { token: 'tokA' });
    assert.equal(done.body.result.status, 'processed');
    assert.equal(done.body.result.facts.length, 1);
    assert.equal((await api(srv.base, 'GET', '/v1/memories/jobs/nope', { token: 'tokA' })).status, 404);
  } finally {
    await srv.close();
  }
});

test('rest: every route applies the token\'s group rules', async () => {
  const srv = await startServer();
  try {
    await api(srv.base, 'POST', '/v1/memories', { token: 'tokB', body: { content: 'Bob works at Borealis.' } });
    const refused: [string, string, unknown?][] = [
      ['POST', '/v1/memories', { content: 'x works at Y.', group_id: 'teamB' }],
      ['POST', '/v1/search', { query: 'Bob', group_id: 'teamB' }],
      ['GET', '/v1/entities?group_id=teamB'],
      ['GET', '/v1/entities/Bob/facts?group_id=teamB'],
      ['GET', '/v1/facts?group_id=teamB'],
      ['GET', '/v1/episodes?group_id=teamB'],
      ['GET', '/v1/episodes/00000000?group_id=teamB'],
      ['POST', '/v1/facts/00000000/invalidate', { reason: 'x', group_id: 'teamB' }],
      ['POST', '/v1/facts/00000000/reopen', { reason: 'x', group_id: 'teamB' }],
      ['POST', '/v1/episodes/retry-failed', { group_id: 'teamB' }],
      ['GET', '/v1/stats?group_id=teamB'],
      ['GET', '/v1/graph?group_id=teamB'],
      ['GET', '/v1/entities/00000000?group_id=teamB'],
    ];
    for (const [method, path, body] of refused) {
      const r = await api(srv.base, method, path, { token: 'tokA', body });
      assert.equal(r.status, 403, `${method} ${path}`);
      assert.deepEqual(r.body, { error: 'group not permitted for this token' }, `${method} ${path}`);
    }
    // the multi-group token may use its second group
    const shared = await api(srv.base, 'GET', '/v1/stats?group_id=shared', { token: 'tokC' });
    assert.equal(shared.status, 200);
    assert.equal(shared.body.group_id, 'shared');
    assert.equal((await srv.zep.store.getEpisodes('teamB')).length, 1, 'team B untouched');
  } finally {
    await srv.close();
  }
});

test('rest: search, entities, facts about an entity, facts at an instant', async () => {
  const srv = await startServer();
  try {
    const tok = { token: 'tokA' };
    await api(srv.base, 'POST', '/v1/memories', {
      ...tok,
      body: { content: 'Alice works at Acme. Alice likes Borealis.', valid_at: '2024-01-15T00:00:00Z' },
    });
    await api(srv.base, 'POST', '/v1/memories', {
      ...tok,
      body: { content: 'Alice left Acme.', valid_at: '2024-06-01T00:00:00Z' },
    });

    const search = await api(srv.base, 'POST', '/v1/search', { ...tok, body: { query: 'Alice Acme' } });
    assert.equal(search.status, 200);
    assert.equal(search.body.degraded, false);
    assert.ok(!search.body.facts.some((f: { relation: string }) => f.relation === 'WORKS_AT'), 'ended: not current');
    const back = await api(srv.base, 'POST', '/v1/search', {
      ...tok,
      body: { query: 'Alice Acme', at: '2024-03-01T00:00:00Z' },
    });
    assert.ok(back.body.facts.some((f: { relation: string }) => f.relation === 'WORKS_AT'), 'true in March');
    const hist = await api(srv.base, 'POST', '/v1/search', {
      ...tok,
      body: { query: 'Alice Acme', include_historical: true, limit: 5 },
    });
    assert.ok(hist.body.facts.some((f: { invalid_at: string }) => f.invalid_at === '2024-06-01T00:00:00.000Z'));

    const entities = await api(srv.base, 'GET', '/v1/entities?query=ac&limit=5', tok);
    assert.deepEqual(entities.body.entities.map((e: { name: string }) => e.name), ['Acme']);

    const about = await api(srv.base, 'GET', '/v1/entities/alice/facts?include_historical=true', tok);
    assert.equal(about.status, 200);
    assert.equal(about.body.entity.name, 'Alice');
    assert.equal(about.body.facts.length, 2);
    const current = await api(srv.base, 'GET', '/v1/entities/Alice/facts', tok);
    assert.deepEqual(current.body.facts.map((f: { relation: string }) => f.relation), ['LIKES']);
    assert.equal((await api(srv.base, 'GET', '/v1/entities/Nobody/facts', tok)).status, 404);

    const march = await api(srv.base, 'GET', '/v1/facts?at=2024-03-01T00:00:00Z', tok);
    assert.equal(march.body.facts.length, 2);
    const july = await api(srv.base, 'GET', '/v1/facts?at=2024-07-01T00:00:00Z&limit=10', tok);
    assert.equal(july.body.facts.length, 1);
    const knownBefore = await api(srv.base, 'GET', `/v1/facts?at=2024-01-20T00:00:00Z&as_of=2000-01-01T00:00:00Z`, tok);
    assert.equal(knownBefore.body.facts.length, 0, 'nothing was known in 2000');

    // the graph at one (at, as_of) instant: active facts only, unless history is asked for
    type Edge = { relation: string; state: string; [k: string]: any };
    const relations = (r: { body: { edges: Edge[] } }) => r.body.edges.map((e) => `${e.relation}:${e.state}`).sort();
    const graphNow = await api(srv.base, 'GET', '/v1/graph', tok);
    assert.equal(graphNow.status, 200);
    assert.deepEqual(relations(graphNow), ['LIKES:active']);
    assert.deepEqual(graphNow.body.counts, { entities: 3, facts: 2, nodes: 2, edges: 1, hidden_edges: 1 });
    assert.deepEqual(graphNow.body.labels, [{ label: 'Organization', count: 2 }, { label: 'Person', count: 1 }]);
    assert.deepEqual(graphNow.body.timeline.valid, ['2024-01-15T00:00:00.000Z', '2024-06-01T00:00:00.000Z']);
    const history = await api(srv.base, 'GET', '/v1/graph?history=true&isolated=1', tok);
    assert.deepEqual(relations(history), ['LIKES:active', 'WORKS_AT:ended']);
    const worksAt = history.body.edges.find((e: Edge) => e.relation === 'WORKS_AT');
    assert.equal(worksAt.ends_at, '2024-06-01T00:00:00.000Z');
    assert.equal(worksAt.reason, 'text states "left"');
    const alice = history.body.nodes.find((n: { name: string }) => n.name === 'Alice');
    assert.deepEqual([alice.label, alice.degree, worksAt.source_uuid], ['Person', 2, alice.uuid]);
    assert.deepEqual(relations(await api(srv.base, 'GET', '/v1/graph?at=2024-03-01T00:00:00Z', tok)), [
      'LIKES:active',
      'WORKS_AT:active',
    ]);
    const believed = await api(srv.base, 'GET', `/v1/graph?history=1&as_of=${worksAt.created_at}`, tok);
    const before = believed.body.edges.find((e: Edge) => e.relation === 'WORKS_AT');
    assert.deepEqual([before.state, before.ends_at, before.revised_later], ['active', null, true]);
    const one = await api(srv.base, 'GET', '/v1/graph?history=1&limit=1', tok);
    assert.deepEqual([relations(one), one.body.truncated], [['LIKES:active'], true]);
    assert.equal((await api(srv.base, 'GET', '/v1/graph?limit=2001', tok)).status, 400);

    // one entity by uuid prefix, with every fact touching it and their evidence
    const node = await api(srv.base, 'GET', `/v1/entities/${alice.uuid.slice(0, 8)}`, tok);
    assert.equal(node.status, 200);
    assert.equal(node.body.entity.name, 'Alice');
    assert.deepEqual(node.body.facts.map((f: Edge) => `${f.relation}:${f.state}`), ['LIKES:active', 'WORKS_AT:ended']);
    assert.equal(node.body.episodes.length, 1, 'the second episode only ended a fact; it is not its evidence');
    assert.equal((await api(srv.base, 'GET', `/v1/entities/${alice.uuid}`, { token: 'tokB' })).status, 404);
    assert.equal((await api(srv.base, 'GET', '/v1/entities/Alice', tok)).status, 400, 'names are not ids');

    // the groups a token may open, and the server's time zone
    const groups = await api(srv.base, 'GET', '/v1/groups', tok);
    assert.equal(groups.body.default_group, 'teamA');
    assert.deepEqual(
      groups.body.groups.map((g: Record<string, unknown>) => ({ ...g, last_episode_at: typeof g.last_episode_at })),
      [{ group_id: 'teamA', role: 'writer', entities: 3, facts: 2, active_facts: 1, episodes: 2, failed_episodes: 0,
        search_profile:'balanced', profile_source:'server', token_profile:'inherit', project_profile:'inherit', min_cosine:0.30,
        last_episode_at: 'string' }],
    );
    assert.equal(typeof (await api(srv.base, 'GET', '/v1/status', tok)).body.timezone, 'string');
  } finally {
    await srv.close();
  }
});

test('rest: episodes list and lookup by prefix', async () => {
  const srv = await startServer();
  try {
    const tok = { token: 'tokA' };
    const one = await api(srv.base, 'POST', '/v1/memories', { ...tok, body: { content: 'Alice works at Acme.' } });
    await new Promise((r) => setTimeout(r, 2));
    await api(srv.base, 'POST', '/v1/memories', { ...tok, body: { content: 'Bob works at Borealis.' } });

    const list = await api(srv.base, 'GET', '/v1/episodes?limit=1', tok);
    assert.equal(list.body.episodes.length, 1);
    assert.equal(list.body.episodes[0].content, 'Bob works at Borealis.', 'newest first');

    const byPrefix = await api(srv.base, 'GET', `/v1/episodes/${one.body.episode_uuid.slice(0, 8)}`, tok);
    assert.equal(byPrefix.status, 200);
    assert.equal(byPrefix.body.episode.uuid, one.body.episode_uuid);
    assert.equal(byPrefix.body.facts[0].source, 'Alice');
    assert.equal((await api(srv.base, 'GET', '/v1/episodes/abc', tok)).status, 400);
    assert.equal((await api(srv.base, 'GET', '/v1/episodes/ffffffff', tok)).status, 404);
    assert.equal(
      (await api(srv.base, 'GET', `/v1/episodes/${one.body.episode_uuid}`, { token: 'tokB' })).status,
      404,
      'another group\'s episode does not exist for this token',
    );
  } finally {
    await srv.close();
  }
});

test('rest: invalidate and reopen a fact, forget an episode, with 400/404/409 for bad requests', async () => {
  const srv = await startServer();
  try {
    const tok = { token: 'tokA' };
    const added = await api(srv.base, 'POST', '/v1/memories', {
      ...tok,
      body: { content: 'Alice works at Acme.', valid_at: '2024-01-01T00:00:00Z' },
    });
    const uuid = added.body.facts[0].uuid as string;
    const path = `/v1/facts/${uuid}/invalidate`;

    assert.equal((await api(srv.base, 'POST', path, { ...tok, body: {} })).status, 400, 'reason is required');
    assert.equal((await api(srv.base, 'POST', path, { ...tok, body: { reason: 'x', at: 'soon' } })).status, 400);
    const early = await api(srv.base, 'POST', path, { ...tok, body: { reason: 'x', at: '2023-01-01T00:00:00Z' } });
    assert.equal(early.status, 409, 'cannot end before it started');
    assert.equal(
      (await api(srv.base, 'POST', '/v1/facts/ffffffff/invalidate', { ...tok, body: { reason: 'x' } })).status,
      404,
    );

    const reopen = `/v1/facts/${uuid}/reopen`;
    assert.equal((await api(srv.base, 'POST', reopen, { ...tok, body: { reason: 'x' } })).status, 409, 'active: nothing to reopen');

    const ok = await api(srv.base, 'POST', path, { ...tok, body: { reason: 'left', at: '2024-05-01T00:00:00Z' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.fact.invalid_at, '2024-05-01T00:00:00.000Z');
    assert.ok(ok.body.fact.expired_at);
    assert.equal((await api(srv.base, 'POST', path, { ...tok, body: { reason: 'again' } })).status, 409);

    // a wrong end is undone by reopening: a corrected copy, here with the real end
    assert.equal((await api(srv.base, 'POST', reopen, { ...tok, body: {} })).status, 400, 'reason is required');
    const endsEarly = { reason: 'x', invalid_at: '2023-06-01T00:00:00Z' };
    assert.equal((await api(srv.base, 'POST', reopen, { ...tok, body: endsEarly })).status, 409, 'cannot end before it started');
    const reopened = await api(srv.base, 'POST', reopen, { ...tok, body: { reason: 'left later', invalid_at: '2024-09-01T00:00:00Z' } });
    assert.equal(reopened.status, 200);
    assert.equal(reopened.body.previous.uuid, uuid);
    assert.match(reopened.body.previous.reason, /^reopened as .*: left later$/);
    assert.deepEqual([reopened.body.fact.valid_at, reopened.body.fact.invalid_at], ['2024-01-01T00:00:00.000Z', '2024-09-01T00:00:00.000Z']);
    assert.equal((await api(srv.base, 'POST', reopen, { ...tok, body: { reason: 'again' } })).status, 409, 'already reopened');

    // the note itself was wrong: forgetting it retracts the copy only it supports
    const forget = `/v1/episodes/${(added.body.episode_uuid as string).slice(0, 8)}/forget`;
    assert.equal((await api(srv.base, 'POST', forget, { ...tok, body: {} })).status, 400, 'reason is required');
    assert.equal((await api(srv.base, 'POST', '/v1/episodes/ffffffff/forget', { ...tok, body: { reason: 'x' } })).status, 404);
    assert.equal((await api(srv.base, 'POST', forget, { token: 'tokB', body: { reason: 'x' } })).status, 404, 'another group');
    assert.equal((await api(srv.base, 'GET', forget, tok)).status, 405);
    const forgot = await api(srv.base, 'POST', forget, { ...tok, body: { reason: 'another Alice' } });
    assert.equal(forgot.status, 200);
    assert.deepEqual(forgot.body.retracted.map((f: { uuid: string }) => f.uuid), [reopened.body.fact.uuid]);
    assert.deepEqual([forgot.body.unlinked, forgot.body.reopened, forgot.body.unmarked_closures], [[], [], []]);
    assert.deepEqual(forgot.body.still_closed, []);
    // it created both entities and wrote their summaries: those go, and nothing is left on them
    const names = (rows: { name: string }[]) => rows.map((e) => e.name).sort();
    assert.deepEqual(forgot.body.restored_summaries.map((e: { summary: string }) => e.summary), ['', '']);
    assert.deepEqual(names(forgot.body.restored_summaries), ['Acme', 'Alice']);
    assert.deepEqual(names(forgot.body.orphaned_entities), ['Acme', 'Alice']);
    assert.deepEqual([forgot.body.episode.status, forgot.body.episode.error], ['forgotten', 'another Alice']);
    assert.equal((await api(srv.base, 'POST', forget, { ...tok, body: { reason: 'again' } })).status, 409, 'already forgotten');

    const stats = await api(srv.base, 'GET', '/v1/stats', tok);
    assert.deepEqual(stats.body.facts, { total: 2, active: 0, historical: 2 });
    assert.deepEqual(stats.body.episodes, { total: 1, pending: 0, processed: 0, failed: 0, given_up: 0, forgotten: 1 });
    assert.deepEqual(stats.body.jobs, { queued: 0, running: 0 });
  } finally {
    await srv.close();
  }
});

test('rest: malformed requests get JSON errors with proper status codes', async () => {
  const srv = await startServer();
  try {
    const tok = { token: 'tokA' };
    const badJson = await api(srv.base, 'POST', '/v1/memories', { ...tok, rawBody: '{"content": ' });
    assert.equal(badJson.status, 400);
    assert.deepEqual(badJson.body, { error: 'request body is not valid JSON' });
    assert.equal((await api(srv.base, 'POST', '/v1/memories', { ...tok, body: ['x'] })).status, 400);
    const missing = await api(srv.base, 'POST', '/v1/memories', { ...tok, body: {} });
    assert.equal(missing.status, 400);
    assert.match(missing.body.error, /content/);
    assert.equal((await api(srv.base, 'GET', '/v1/entities?limit=zero', tok)).status, 400);
    assert.equal((await api(srv.base, 'GET', '/v1/entities?limit=500', tok)).status, 400);
    assert.equal((await api(srv.base, 'GET', '/v1/facts?as_of=later', tok)).status, 400);

    const big = await api(srv.base, 'POST', '/v1/memories', {
      ...tok,
      body: { content: 'x'.repeat(1024 * 1024 + 10) },
    });
    assert.equal(big.status, 413);
    assert.match(big.body.error, /too large/);
    assert.equal(srv.llm.calls, 0);

    const unknown = await api(srv.base, 'GET', '/v1/nothing-here', tok);
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, { error: 'not found' });
    const wrongMethod = await api(srv.base, 'GET', '/v1/memories', tok);
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.get('allow'), 'POST');
    assert.equal((await api(srv.base, 'GET', '/elsewhere')).status, 404);
  } finally {
    await srv.close();
  }
});

test('rest: a name with non-ASCII characters is addressed URL-encoded', async () => {
  const srv = await startServer();
  try {
    const tok = { token: 'tokA' };
    await api(srv.base, 'POST', '/v1/memories', { ...tok, body: { content: '张伟在阿里巴巴工作' } });
    const r = await api(srv.base, 'GET', `/v1/entities/${encodeURIComponent('张伟')}/facts`, tok);
    assert.equal(r.status, 200);
    assert.equal(r.body.entity.name, '张伟');
    assert.equal(r.body.facts[0].target, '阿里巴巴');
  } finally {
    await srv.close();
  }
});

test('rest and MCP share one graph and one job queue', async () => {
  const srv = await startServer();
  try {
    const viaRest = await api(srv.base, 'POST', '/v1/memories', {
      token: 'tokA',
      body: { content: 'Alice works at Acme.', async: true },
    });
    await srv.app.jobs.drain();
    const a = await connect(srv.base, 'tokA');
    const found = await call(a.client, 'search_facts', { query: 'Alice' });
    assert.match(found.text, /Alice --WORKS_AT--> Acme/);
    const job = await call(a.client, 'memory_job_status', { job_id: viaRest.body.job_id });
    assert.match(job.text, /succeeded/);
    const status = await api(srv.base, 'GET', '/v1/status', { token: 'tokA' });
    assert.equal(status.body.sessions, 1, 'the MCP session of this token');
  } finally {
    await srv.close();
  }
});

test('rest: a non-JSON body or a browser origin is refused before anything is stored (cross-site writes)', async () => {
  const srv = await startServer({ tokens: new Map(), allowAnonymous: true });
  try {
    const body = JSON.stringify({ content: 'Alice works at Evilcorp', group_id: 'victim' });
    const simple = await fetch(`${srv.base}/v1/memories`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body });
    assert.equal(simple.status, 415);
    const page = await fetch(`${srv.base}/v1/memories`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
      body,
    });
    assert.equal(page.status, 403);
    assert.equal((await srv.zep.store.getEpisodes('victim')).length, 0);
  } finally {
    await srv.close();
  }
});

test('legacy feed: page through tied entity timestamps and distinguish untagged and withdrawn notes', async () => {
  const srv = await startServer({sourceViews:true});
  try {
    const createdAt = new Date('2025-01-01T00:00:00Z');
    for (let i=0; i<203; i++) {
      await srv.zep.store.upsertEntity({
        type:'entity', groupId:'teamA', uuid:crypto.randomUUID(), name:'Item '+i,
        labels:[], attributes:{}, summary:'', createdAt,
      });
    }
    for (const status of ['processed','failed','forgotten'] as const) {
      await srv.zep.store.addEpisode({
        type:'episode', groupId:'teamA', uuid:crypto.randomUUID(), name:'Legacy',
        source:'text', sourceDescription:'user input', content:'Example', createdAt, validAt:createdAt, status,
      });
    }
    const get = async (path:string) => (await api(srv.base,'GET','/v1/'+path,{token:'tokA'})).body;
    const first = await get('entities?limit=200');
    const last = await get('entities?offset=200&limit=200');
    assert.equal(first.total,203);
    assert.equal(last.entities.length,3);
    assert.equal(new Set([...first.entities,...last.entities].map(e=>e.uuid)).size,203);
    assert.equal((await get('entities?query=Item%20202&offset=0')).total,1);
    const [group] = (await get('groups')).groups;
    assert.equal(group.unknown_source,2);
    assert.equal(group.forgotten_episodes,1);
    assert.deepEqual(group.sources,[]);
    assert.equal((await get('entities?sources=')).total,0);
  } finally { await srv.close(); }
});

test('episode filters and counts apply to all authorized pages before slicing', async () => {
  const srv = await startServer();
  try {
    const get = async (q: string) => (await api(srv.base, 'GET', '/v1/episodes?' + q, { token: 'tokA' })).body;
    for (let i=0; i<104; i++) {
      const date = new Date(Date.UTC(2026,0,1,0,i));
      await srv.zep.store.addEpisode({
        type:'episode', uuid:crypto.randomUUID(), groupId:i===0?'teamB':'teamA', name:'Sample',
        content:'Row '+i, source:'text', sourceDescription:'user input', validAt:date, createdAt:date,
        status:i<2?'failed':i===2?'forgotten':'processed',
        sourceRef:i<=2?{path:'docs/check.md',jobId:'job-'+i}:undefined,
      });
    }
    const all = await get('limit=100');
    assert.equal(all.total,103);
    assert.equal(all.episodes.length,100);
    assert.deepEqual(all.counts,{processed:101,failed:1,forgotten:1,pending:0});
    assert.equal((await get('status=failed')).episodes[0].content,'Row 1');
    const filtered = await get('query=CHECK.md&status=forgotten&reference=job_id');
    assert.equal(filtered.total,1);
    assert.equal(filtered.counts.failed,1);
    assert.equal(filtered.episodes[0].source_ref.job_id,'job-2');
    assert.equal((await get('query=job-0')).total,0);
    assert.equal((await get('reference=none')).total,101);
    assert.equal((await get('as_of=2026-01-01T00:01:30Z')).total,1);
    assert.equal((await get('sources=&status=failed')).failed_in_group,0);
    const {client}=await connect(srv.base,'tokA');
    const result=await call(client,'list_episodes',{reference:'path',status:'failed'});
    assert.equal(result.structured.total,1);
    assert.equal(result.structured.episodes[0].source_ref.path,'docs/check.md');
    await client.close();
  } finally { await srv.close(); }
});
