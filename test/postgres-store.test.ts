import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresStore } from '../src/store/postgres-store.js';
import { runStoreConformance } from './store-conformance.js';
import type { GraphStore } from '../src/store/memory-store.js';
import { isFactActive, isFactKnown, type EntityEdge, type EntityNode } from '../src/model/types.js';
import { Minizep } from '../src/index.js';
import { HashEmbedder } from '../src/provider/interfaces.js';
import { ScriptedLLM, entity, fact } from './helpers.js';
import { sha256 } from '../src/store/access-store.js';
import { AccessControl } from '../src/server/access.js';
import { localPrincipal } from '../src/server/auth.js';
import pg from 'pg';


// Never use the application database for destructive fixtures.
const URL = process.env.MINIZEP_TEST_DATABASE_URL;
const DIMS = 8;
/** Tests own a dedicated schema: they must not disturb real data, and a
 *  leftover vector(N) column from another run must not break them. */
const TEST_SCHEMA = 'minizep_test_store'; // own schema: parallel test files must not truncate each other

/** Reachable? Postgres-backed tests skip (not fail) when no database is up. */
async function reachable(): Promise<boolean> {
  if (!URL) return false;
  try {
    const probe = new PostgresStore({ connectionString: URL, embeddingDims: DIMS, schema: TEST_SCHEMA });
    await probe.health();
    await probe.close();
    return true;
  } catch {
    return false;
  }
}

const available = await reachable();
if (!available) {
  test('postgres conformance (skipped: no database reachable)', { skip: true }, () => {});
} else {
  // each test starts from a clean schema so counts are deterministic
  const fresh = async (): Promise<GraphStore> => {
    const s = new PostgresStore({ connectionString: URL!, embeddingDims: DIMS, schema: TEST_SCHEMA });
    await s.reset();
    return s;
  };
  runStoreConformance('postgres', fresh, async (s) => {
    await (s as PostgresStore).close();
  });

  test('[postgres] an episode whose graph write fails midway commits nothing, and its retry closes the superseded fact', async () => {
    const s = new PostgresStore({ connectionString: URL!, embeddingDims: DIMS, schema: TEST_SCHEMA });
    await s.reset();
    // the connection drops between inserting the new edge and closing the old one
    let failNext = false;
    const updateFact = PostgresStore.prototype.updateFact;
    s.updateFact = async function (this: PostgresStore, edge: EntityEdge) {
      if (failNext) {
        failNext = false;
        throw new Error('connection terminated unexpectedly');
      }
      return updateFact.call(this, edge);
    };
    const llm = new ScriptedLLM(
      (content) => ({
        entities: [entity('Alice'), entity(content.includes('Initech') ? 'Initech' : 'Acme', ['Organization'])],
        facts: [fact('Alice', content.includes('Initech') ? 'Initech' : 'Acme', 'WORKS_AT')],
        invalidations: [],
      }),
      (_c, existing) => existing.map((_, i) => i),
    );
    const zep = new Minizep({ store: s, llm, embedder: new HashEmbedder(DIMS) });
    try {
      await zep.ingest.addEpisode({ groupId: 'tx', content: 'Alice works at Acme', validAt: new Date('2024-01-01') });
      failNext = true;
      const r = await zep.ingest.addEpisode({ groupId: 'tx', content: 'Alice works at Initech', validAt: new Date('2025-01-01') });
      assert.equal(r.status, 'failed');
      assert.deepEqual((await s.getFacts('tx')).map((f) => f.fact), ['Alice --WORKS_AT--> Acme'], 'the new edge rolled back');

      assert.equal((await zep.ingest.retryFailed('tx')).succeeded, 1);
      const byText = new Map((await s.getFacts('tx')).map((f) => [f.fact, f]));
      assert.equal(byText.get('Alice --WORKS_AT--> Acme')!.invalidAt?.toISOString(), '2025-01-01T00:00:00.000Z');
      assert.ok(isFactActive(byText.get('Alice --WORKS_AT--> Initech')!));
    } finally {
      await s.close();
    }
  });

  test('[postgres] vector search returns nearest facts in distance order', async () => {
    const s = new PostgresStore({ connectionString: URL!, embeddingDims: DIMS, schema: TEST_SCHEMA });
    await s.reset();
    try {
      const a: EntityNode = { type: 'entity', uuid: crypto.randomUUID(), groupId: 'v', name: 'Alice', labels: [], summary: '', attributes: {}, createdAt: new Date(), nameEmbedding: [1, 0, 0, 0, 0, 0, 0, 0] };
      const b: EntityNode = { type: 'entity', uuid: crypto.randomUUID(), groupId: 'v', name: 'Acme', labels: [], summary: '', attributes: {}, createdAt: new Date(), nameEmbedding: [0, 1, 0, 0, 0, 0, 0, 0] };
      await s.upsertEntity({ ...a });
      await s.upsertEntity({ ...b });

      const mk = (vec: number[], factText: string) => ({
        type: 'fact' as const, uuid: crypto.randomUUID(), groupId: 'v',
        sourceNodeUuid: a.uuid, targetNodeUuid: b.uuid, name: 'R', fact: factText,
        episodes: [], createdAt: new Date(), attributes: {}, factEmbedding: vec,
      });
      await s.addFact(mk([1, 0, 0, 0, 0, 0, 0, 0], 'exact match'));
      await s.addFact(mk([0, 1, 0, 0, 0, 0, 0, 0], 'orthogonal'));

      const hits = await s.searchFactsByVector([1, 0, 0, 0, 0, 0, 0, 0], { groupId: 'v', limit: 5 });
      assert.equal(hits.length, 2);
      assert.equal(hits[0].edge.fact, 'exact match');
      assert.ok(hits[0].distance < hits[1].distance, 'nearest first');
    } finally {
      await s.close();
    }
  });

  test('[postgres] a wrong-dimension embedding fails loudly instead of scoring garbage', async () => {
    const s = new PostgresStore({ connectionString: URL!, embeddingDims: DIMS, schema: TEST_SCHEMA });
    await s.reset();
    try {
      await assert.rejects(
        () => s.upsertEntity({
          type: 'entity', uuid: crypto.randomUUID(), groupId: 'x', name: 'Bad',
          labels: [], summary: '', attributes: {}, createdAt: new Date(),
          nameEmbedding: [1, 2, 3], // 3 dims, schema expects 8
        }),
        /dimension mismatch/,
      );
    } finally {
      await s.close();
    }
  });

  test('[postgres] the temporal predicate matches isFactActive for every (at, asOf)', async () => {
    const s = new PostgresStore({ connectionString: URL!, embeddingDims: DIMS, schema: TEST_SCHEMA });
    await s.reset();
    try {
      const D = (x: string) => new Date(x);
      const vec = [1, 0, 0, 0, 0, 0, 0, 0];
      const mkEntity = (name: string): EntityNode => ({
        type: 'entity', uuid: crypto.randomUUID(), groupId: 'tp', name, labels: [], summary: '', attributes: {}, createdAt: D('2024-03-01'),
      });
      const a = mkEntity('Alice');
      const b = mkEntity('Acme');
      await s.upsertEntity(a);
      await s.upsertEntity(b);

      const windows: Partial<EntityEdge>[] = [
        {}, // no window at all
        { validAt: D('2024-01-01') },
        { validAt: D('2024-01-01'), invalidAt: D('2025-01-01'), expiredAt: D('2025-06-01') }, // end learned later
        { validAt: D('2024-01-01'), invalidAt: D('2025-01-01') }, // end came with the fact
        { validAt: D('2024-01-01'), invalidAt: D('2030-01-01'), expiredAt: D('2025-06-01') }, // scheduled end
        { validAt: D('2024-01-01'), expiredAt: D('2025-06-01') }, // retracted
        { validAt: D('2024-06-01'), invalidAt: D('2024-06-01'), expiredAt: D('2025-06-01') }, // empty window
        { validAt: D('2029-01-01') }, // starts in the future
      ];
      const facts: EntityEdge[] = windows.map((w, i) => ({
        type: 'fact', uuid: crypto.randomUUID(), groupId: 'tp', sourceNodeUuid: a.uuid, targetNodeUuid: b.uuid,
        name: 'R', fact: `fact ${i}`, episodes: [], createdAt: D('2024-03-01'), attributes: {}, factEmbedding: vec, ...w,
      }));
      for (const f of facts) await s.addFact(f);

      const instants = ['2023-01-01', '2024-02-01', '2024-04-01', '2024-06-01', '2025-03-01', '2025-09-01', '2029-06-01', '2031-01-01'].map(D);
      const ids = (rows: { edge: EntityEdge }[]) => rows.map((r) => r.edge.fact).sort();
      for (const at of instants) {
        for (const asOf of [...instants, undefined]) {
          const expected = facts.filter((f) => isFactActive(f, at, asOf)).map((f) => f.fact).sort();
          const got = ids(await s.searchFactsByVector(vec, { groupId: 'tp', limit: 100, activeAt: at, asOf }));
          assert.deepEqual(got, expected, `at=${at.toISOString()} asOf=${asOf?.toISOString() ?? 'now'}`);
        }
      }
      for (const asOf of instants) {
        const expected = facts.filter((f) => isFactKnown(f, asOf)).map((f) => f.fact).sort();
        const got = ids(await s.searchFactsByVector(vec, { groupId: 'tp', limit: 100, activeAt: null, asOf }));
        assert.deepEqual(got, expected, `history asOf=${asOf.toISOString()}`);
      }
    } finally {
      await s.close();
    }
  });

  test('[postgres] the access store keeps users, grants, tokens and UI sessions, and never a secret', async () => {
    const schema = 'minizep_test_access';
    const admin = new pg.Pool({ connectionString: URL! });
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    const s = new PostgresStore({ connectionString: URL!, embeddingDims: DIMS, schema });
    const store = s.accessStore();
    try {
      assert.equal(await store.countUsers(), 0);
      const access = new AccessControl({ store });
      const bob = await access.createUser(localPrincipal('x'), { name: 'bob' });
      assert.equal(await store.createUser({ name: 'bob', admin: false, disabled: false, defaultGroup: 'bob' }), undefined, 'names are unique');
      await store.createUser({ name: 'alice', admin: false, disabled: false, defaultGroup: 'alice' });
      assert.deepEqual((await store.listUsers()).map((u) => u.name), ['alice', 'bob']);
      assert.equal((await store.updateUser('alice', { admin: true }))?.admin, true);
      assert.equal(await store.updateUser('nobody', { admin: true }), undefined);

      // grants: upserted per (user, pattern), found by the groups they cover
      await store.setGrant('alice', 'bob/notes', 'reader');
      await store.setGrant('alice', 'bob/notes', 'writer');
      const covering = await store.listGrants({ group: 'bob/notes' });
      assert.deepEqual(covering.map((g) => `${g.user}:${g.pattern}:${g.role}`), ['alice:bob/notes:writer', 'bob:bob/*:owner']);
      assert.ok(covering[0].createdAt instanceof Date);
      assert.equal(await store.removeGrant('alice', 'bob/notes'), true);
      assert.equal(await store.removeGrant('alice', 'bob/notes'), false);

      // tokens: found by the hash of the secret, which is stored nowhere
      const found = await store.findTokenBySecretHash(sha256(bob.token));
      assert.deepEqual([found?.id, found?.user, found?.prefix], [bob.record.id, 'bob', bob.token.slice(0, 8)]);
      const { rows } = await admin.query(`SELECT * FROM ${schema}.mz_tokens`);
      assert.ok(!JSON.stringify(rows).includes(bob.token.slice(3)), 'no secret in the table');
      const p = await access.principalFor(bob.token);
      assert.deepEqual([p?.user, p?.defaultGroup, p?.grants], ['bob', 'bob', [{ pattern: 'bob', role: 'owner' }, { pattern: 'bob/*', role: 'owner' }]]);
      const limited = await store.createToken({ user: 'bob', name: 'ro', groups: ['bob/notes'], role: 'reader', defaultGroup: 'bob/notes', expiresAt: new Date(Date.now() + 86_400_000) });
      assert.deepEqual([limited.token.groups, limited.token.role, limited.token.defaultGroup], [['bob/notes'], 'reader', 'bob/notes']);
      const used = new Date('2026-01-02T03:04:05Z');
      await store.touchToken(limited.token.id, used);
      const first = new Date('2026-02-01T00:00:00Z');
      await store.revokeToken(limited.token.id, first);
      const revoked = await store.revokeToken(limited.token.id, new Date());
      assert.deepEqual([revoked?.lastUsedAt, revoked?.revokedAt], [used, first], 'revoking again keeps the first time');
      assert.deepEqual((await store.listTokens({ user: 'bob' })).map((t) => t.name), ['first token', 'ro']);

      // UI sessions: by the hash of the cookie, until they expire
      await store.createUiSession('h1', bob.record.id, new Date(Date.now() + 60_000));
      await store.createUiSession('h2', bob.record.id, new Date(Date.now() - 1));
      assert.equal((await store.getUiSession('h1'))?.tokenId, bob.record.id);
      assert.equal(await store.purgeUiSessions(new Date()), 1);
      await store.deleteUiSession('h1');
      assert.equal(await store.getUiSession('h1'), undefined);
      const concurrent=new AccessControl({store});
      const [a,b]=await Promise.all([access.autoAccount('same'),concurrent.autoAccount('same')]);
      assert.equal(a.user,b.user);
      assert.equal((await store.listUsers()).length,3);
      assert.equal((await store.listGrants({user:a.user})).length,2);
      assert.equal(await store.organization('test','123'),'123');
      assert.equal(await store.organization('test','456'),'123');
      await store.createUiSession('jit',a.tokenId,new Date(Date.now()+60000));
      assert.ok(await store.getUiSession('jit'));
      await access.pauseIdentity(localPrincipal('x'),a.user,true);
      assert.equal(await store.getUiSession('jit'),undefined);
      assert.equal((await store.history())[0].action,'pause');
    } finally {
      await s.close();
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });
}
