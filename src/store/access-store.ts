/**
 * Storage of users, grants, API tokens and web UI sessions (server/access.ts
 * says what they mean). Two implementations: in memory (tests, and a server
 * without a database, where they last as long as the process) and Postgres,
 * next to the graph in the same database and schema.
 *
 * No secret is stored: a token is found by the sha256 of its secret, a UI
 * session by the sha256 of its cookie.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { matchesPattern, type Role } from '../server/auth.js';

export interface UserRecord {
  name: string;
  admin: boolean;
  disabled: boolean;
  defaultGroup: string;
  createdAt: Date;
}

export interface GrantRecord {
  user: string;
  pattern: string;
  role: Role;
  createdAt: Date;
}

export interface TokenRecord {
  parentId?: string;
  source?: { id: string; label: string; model?: string; read?: string[] };
  /** tk_ + 12 hex characters: names the token in listings and sessions */
  id: string;
  user: string;
  /** a label for people */
  name: string;
  /** the first 8 characters of the secret, to recognise it */
  prefix: string;
  /** the token only reaches groups matching one of these (null: every group of its user) */
  groups: string[] | null;
  /** the highest role it acts with (null: its user's) */
  role: 'reader' | 'writer' | null;
  defaultGroup: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
}

export type NewToken = Pick<TokenRecord, 'parentId' | 'source' | 'user' | 'name' | 'groups' | 'role' | 'defaultGroup' | 'expiresAt'>;

export interface UiSessionRecord {
  tokenId: string;
  expiresAt: Date;
}

export type SearchScope = 'project' | 'token';
export type SearchOverride = 'balanced' | 'recall';
export interface SearchSettings {
  getProfiles(scope: SearchScope, ids: string[]): Promise<Map<string, SearchOverride>>;
  setProfile(scope: SearchScope, id: string, profile: SearchOverride | null): Promise<void>;
}

export type Delegation = {
  id:string; parent:string; name:string; group:string; created_at:string; expires_at:string;
  source:NonNullable<TokenRecord['source']>; role:'reader'|'writer';
};

export type Identity = { key: string; user: string; tokenId: string; paused: boolean };
export type Audit = { actor: string; action: string; target: string; detail: string; at: Date };
export interface AccessStore extends SearchSettings {
  organization(key: string, pin?: string): Promise<string | undefined>;
  identities(key?: string): Promise<Identity[]>;
  bindIdentity(key: string, name: string, existingToken?: string): Promise<void>;
  pauseIdentity(user: string, paused: boolean): Promise<boolean>;
  audit(event: Audit): Promise<void>;
  history(): Promise<Audit[]>;
  delegations(parent: string): Promise<Delegation[]>;
  putOAuth(hash: string, data: unknown, expiresAt: Date): Promise<void>;
  getOAuth(hash: string, consume: boolean): Promise<unknown>;
  /** false: users and tokens are gone when the process exits */
  readonly persistent: boolean;
  registerProject(group: string, defaultFor?: string): Promise<boolean>;
  projects(): Promise<string[]>;
  countUsers(): Promise<number>;
  /** undefined when the name is taken */
  createUser(user: Omit<UserRecord, 'createdAt'>): Promise<UserRecord | undefined>;
  getUser(name: string): Promise<UserRecord | undefined>;
  listUsers(): Promise<UserRecord[]>;
  /** undefined when there is no such user */
  updateUser(name: string, patch: Partial<Pick<UserRecord, 'admin' | 'disabled' | 'defaultGroup'>>): Promise<UserRecord | undefined>;
  /** insert, or change the role of the existing (user, pattern) grant */
  setGrant(user: string, pattern: string, role: Role): Promise<GrantRecord>;
  /** false when there was no such grant */
  removeGrant(user: string, pattern: string): Promise<boolean>;
  /** one user's grants, or every grant whose pattern matches `group` */
  listGrants(filter?: { user?: string; group?: string }): Promise<GrantRecord[]>;
  /** the only time the secret is seen */
  createToken(token: NewToken): Promise<{ secret: string; token: TokenRecord }>;
  findTokenBySecretHash(hash: string): Promise<TokenRecord | undefined>;
  getToken(id: string): Promise<TokenRecord | undefined>;
  listTokens(filter?: { user?: string }): Promise<TokenRecord[]>;
  /** undefined when there is no such token; revoking again keeps the first time */
  revokeToken(id: string, at: Date): Promise<TokenRecord | undefined>;
  touchToken(id: string, at: Date): Promise<void>;
  createUiSession(sidHash: string, tokenId: string, expiresAt: Date): Promise<void>;
  getUiSession(sidHash: string): Promise<UiSessionRecord | undefined>;
  deleteUiSession(sidHash: string): Promise<void>;
  /** drop the expired sessions; answers how many */
  purgeUiSessions(now: Date): Promise<number>;
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A new token's id and secret (mz_ + 32 random bytes as base64url), and what is kept of the secret. */
function mint(): { id: string; secret: string; hash: string; prefix: string } {
  const secret = `mz_${randomBytes(32).toString('base64url')}`;
  return { id: `tk_${randomBytes(6).toString('hex')}`, secret, hash: sha256(secret), prefix: secret.slice(0, 8) };
}

const byName = (a: { name: string }, b: { name: string }) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const byGrant = (a: GrantRecord, b: GrantRecord) =>
  a.user < b.user ? -1 : a.user > b.user ? 1 : a.pattern < b.pattern ? -1 : a.pattern > b.pattern ? 1 : 0;
const byCreation = (a: TokenRecord, b: TokenRecord) => a.createdAt.getTime() - b.createdAt.getTime();
const inGroup = (group: string | undefined) => (g: GrantRecord) => group === undefined || matchesPattern(g.pattern, group);

/* ---------------- in memory ---------------- */

export class MemoryAccessStore implements AccessStore {
  readonly persistent = false;
  private readonly orgs = new Map<string,string>();
  private readonly links = new Map<string,Identity>();
  private readonly events: Audit[] = [];
  async audit(event: Audit) { this.events.unshift(event); this.events.length = Math.min(100,this.events.length); }
  async history() { return [...this.events]; }
  async organization(key: string, pin?: string) {
    if (pin && !this.orgs.has(key)) this.orgs.set(key,pin);
    return this.orgs.get(key);
  }
  async identities(key?: string) {
    return [...this.links.values()].filter(x => !key || x.key === key).map(x => ({...x}));
  }
  async bindIdentity(key: string, name: string, existingToken?: string) {
    if (this.links.has(key)) return;
    if ([...this.links.values()].some(x=>x.user===name)) throw new Error('identity conflict');
    let tokenId = existingToken;
    if (!tokenId) {
      if (!await this.createUser({name,defaultGroup:name,admin:false,disabled:false})) throw new Error('name taken');
      await this.setGrant(name,name,'owner');
      await this.setGrant(name,name+'/*','owner');
      tokenId = (await this.createToken({user:name,name:'ZITADEL UI',role:null,groups:null,expiresAt:null,defaultGroup:null})).token.id;
    }
    this.links.set(key,{key,user:name,tokenId,paused:false});
  }
  async pauseIdentity(user: string, paused: boolean) {
    const link = [...this.links.values()].find(x=>x.user===user);
    if (!link) return false;
    link.paused = paused;
    if (paused) for (const [k,s] of this.sessions) if (s.tokenId===link.tokenId) this.sessions.delete(k);
    return true;
  }
  private readonly projectIds = new Set<string>();
  async registerProject(group: string, defaultFor?: string) {
    if (this.projectIds.has(group)) return false;
    if (defaultFor) {
      const t = this.tokens.get(defaultFor);
      if (!t || t.revokedAt) return false;
      t.defaultGroup = group;
    }
    this.projectIds.add(group);
    return true;
  }
  async projects() { return [...this.projectIds]; }
  async delegations(parent: string) {
    const rows: Delegation[] = [];
    for (const row of this.oauth.values()) {
      const grant=row.value as Delegation;
      if (grant.parent===parent && +row.expiresAt>Date.now()) rows.push(grant);
    }
    return rows;
  }
  private readonly oauth = new Map<string, { value: unknown; expiresAt: Date }>();

  async putOAuth(hash: string, value: unknown, expiresAt: Date) {
    for (const [k,row] of this.oauth) if (+row.expiresAt <= Date.now()) this.oauth.delete(k);
    if (this.oauth.size >= 16384) throw new Error('OAuth capacity reached');
    this.oauth.set(hash, { value, expiresAt });
  }

  async getOAuth(hash: string, consume: boolean) {
    const row = this.oauth.get(hash);
    if (consume) this.oauth.delete(hash);
    return row && +row.expiresAt > Date.now() ? row.value : undefined;
  }

  private readonly profiles = new Map<string, SearchOverride>();
  async getProfiles(scope: SearchScope, ids: string[]) {
    const result = new Map<string, SearchOverride>();
    for (const id of ids) {
      const profile = this.profiles.get(scope + ':' + id);
      if (profile) result.set(id, profile);
    }
    return result;
  }

  async setProfile(scope: SearchScope, id: string, profile: SearchOverride | null) {
    const key = scope + ':' + id;
    if (profile) this.profiles.set(key, profile);
    else this.profiles.delete(key);
  }

  private readonly users = new Map<string, UserRecord>();
  private readonly grants = new Map<string, GrantRecord>();
  private readonly tokens = new Map<string, TokenRecord & { hash: string }>();
  private readonly sessions = new Map<string, UiSessionRecord>();

  async countUsers() {
    return this.users.size;
  }

  async createUser(user: Omit<UserRecord, 'createdAt'>) {
    if (this.users.has(user.name)) return undefined;
    const record = { ...user, createdAt: new Date() };
    this.users.set(user.name, record);
    return { ...record };
  }

  async getUser(name: string) {
    const u = this.users.get(name);
    return u && { ...u };
  }

  async listUsers() {
    return [...this.users.values()].map((u) => ({ ...u })).sort(byName);
  }

  async updateUser(name: string, patch: Partial<Pick<UserRecord, 'admin' | 'disabled' | 'defaultGroup'>>) {
    const u = this.users.get(name);
    if (!u) return undefined;
    if (patch.disabled) for (const [k,s] of this.sessions) if (this.tokens.get(s.tokenId)?.user===name) this.sessions.delete(k);
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) Object.assign(u, { [k]: v });
    return { ...u };
  }

  async setGrant(user: string, pattern: string, role: Role) {
    const key = JSON.stringify([user, pattern]);
    const grant = { user, pattern, role, createdAt: this.grants.get(key)?.createdAt ?? new Date() };
    this.grants.set(key, grant);
    return { ...grant };
  }

  async removeGrant(user: string, pattern: string) {
    return this.grants.delete(JSON.stringify([user, pattern]));
  }

  async listGrants(filter: { user?: string; group?: string } = {}) {
    return [...this.grants.values()]
      .filter((g) => filter.user === undefined || g.user === filter.user)
      .filter(inGroup(filter.group))
      .map((g) => ({ ...g }))
      .sort(byGrant);
  }

  async createToken(t: NewToken) {
    const { id, secret, hash, prefix } = mint();
    const token = { ...t, id, prefix, hash, createdAt: new Date(), lastUsedAt: null, revokedAt: null };
    this.tokens.set(id, token);
    return { secret, token: withoutHash(token) };
  }

  async findTokenBySecretHash(hash: string) {
    const t = [...this.tokens.values()].find((x) => x.hash === hash);
    return t && withoutHash(t);
  }

  async getToken(id: string) {
    const t = this.tokens.get(id);
    return t && withoutHash(t);
  }

  async listTokens(filter: { user?: string } = {}) {
    return [...this.tokens.values()]
      .filter((t) => filter.user === undefined || t.user === filter.user)
      .map(withoutHash)
      .sort(byCreation);
  }

  async revokeToken(id: string, at: Date) {
    const t = this.tokens.get(id);
    if (!t) return undefined;
    t.revokedAt ??= at;
    for (const child of this.tokens.values()) {
      if (child.parentId === id && !child.revokedAt) await this.revokeToken(child.id, at);
    }
    return withoutHash(t);
  }

  async touchToken(id: string, at: Date) {
    const t = this.tokens.get(id);
    if (t) t.lastUsedAt = at;
  }

  async createUiSession(sidHash: string, tokenId: string, expiresAt: Date) {
    this.sessions.set(sidHash, { tokenId, expiresAt });
  }

  async getUiSession(sidHash: string) {
    const s = this.sessions.get(sidHash);
    if (s && [...this.links.values()].some(l=>l.tokenId===s.tokenId && l.paused)) return undefined;
    return s && { ...s };
  }

  async deleteUiSession(sidHash: string) {
    this.sessions.delete(sidHash);
  }

  async purgeUiSessions(now: Date) {
    let n = 0;
    for (const [k, s] of this.sessions) {
      if (s.expiresAt <= now) {
        this.sessions.delete(k);
        n++;
      }
    }
    return n;
  }
}

function withoutHash({ hash: _hash, ...t }: TokenRecord & { hash: string }): TokenRecord {
  return { ...t, groups: t.groups && [...t.groups] };
}

/* ---------------- Postgres ---------------- */

/**
 * The access tables in the graph's database and schema (the pool's
 * search_path), created on first use. Users are never deleted, only
 * disabled, so grants and tokens simply reference them.
 */
export class PostgresAccessStore implements AccessStore {
  readonly persistent = true;
  async audit(e: Audit) {
    await this.query('INSERT INTO mz_access_events(actor,action,target,detail,at) VALUES ($1,$2,$3,$4,$5)',
      [e.actor,e.action,e.target,e.detail,e.at]);
  }
  async history(): Promise<Audit[]> {
    return (await this.query('SELECT actor,action,target,detail,at FROM mz_access_events ORDER BY id DESC LIMIT 100')).rows;
  }
  async organization(key: string, pin?: string) {
    if (pin) await this.query('INSERT INTO mz_oidc_org VALUES ($1,$2) ON CONFLICT DO NOTHING',[key,pin]);
    return (await this.query('SELECT org FROM mz_oidc_org WHERE key=$1',[key])).rows[0]?.org as string | undefined;
  }
  async identities(key?: string): Promise<Identity[]> {
    return (await this.query('SELECT key,user_name AS "user", token_id AS "tokenId",paused FROM mz_identities WHERE $1::text IS NULL OR key=$1',[key??null])).rows;
  }
  async bindIdentity(key: string, name: string, existingToken?: string) {
    if (existingToken) {
      await this.query(`INSERT INTO mz_identities(key,user_name,token_id)
        SELECT $1,user_name,id FROM mz_tokens WHERE user_name=$2 AND id=$3 ON CONFLICT(key) DO NOTHING`,[key,name,existingToken]);
      return;
    }
    // All four writes commit together. A concurrent first login losing the unique
    // identity constraint rolls back its whole workspace, including the token.
    const {id,hash}=mint();
    await this.query(`WITH account AS (
        INSERT INTO mz_users(name,default_group) VALUES ($2,$2) RETURNING name
      ), grants AS (
        INSERT INTO mz_grants(user_name,pattern,role)
        SELECT name,name||suffix,'owner' FROM account CROSS JOIN (VALUES (''),('/*')) AS x(suffix)
      ), login AS (
        INSERT INTO mz_tokens(id,user_name,name,secret_hash,prefix)
        SELECT $3,name,'ZITADEL UI',$4,'OIDC' FROM account RETURNING id,user_name
      ) INSERT INTO mz_identities(key,user_name,token_id) SELECT $1,user_name,id FROM login`,[key,name,id,hash]);
  }
  async pauseIdentity(user: string, paused: boolean) {
    const r=await this.query(`WITH changed AS (
      UPDATE mz_identities SET paused=$2 WHERE user_name=$1 RETURNING token_id
    ), expired AS (
      DELETE FROM mz_ui_sessions WHERE $2 AND token_id IN (SELECT token_id FROM changed)
    ) SELECT * FROM changed`,[user,paused]);
    return r.rows.length===1;
  }
  private ready: Promise<void> | null = null;

  constructor(
    private readonly pool: Pick<Pool, 'query'>,
    private readonly schema: string,
    private readonly readOnly = false,
  ) {}

  private ensure(): Promise<void> {
    if (this.readOnly) return Promise.resolve();
    this.ready ??= (async () => {
      await this.pool.query(`CREATE SCHEMA IF NOT EXISTS ${this.schema}`);
      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS mz_oauth (
          key_hash TEXT PRIMARY KEY,
          payload JSONB NOT NULL,
          expires_at TIMESTAMPTZ NOT NULL
        );
        CREATE INDEX IF NOT EXISTS mz_oauth_expiry ON mz_oauth (expires_at);
        CREATE TABLE IF NOT EXISTS mz_projects (group_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS mz_search_profiles (
          scope TEXT NOT NULL CHECK (scope IN ('project','token')),
          target TEXT NOT NULL,
          profile TEXT NOT NULL CHECK (profile IN ('balanced','recall')),
          PRIMARY KEY (scope, target)
        );
        CREATE TABLE IF NOT EXISTS mz_users (
          name TEXT PRIMARY KEY,
          admin BOOLEAN NOT NULL DEFAULT false,
          disabled BOOLEAN NOT NULL DEFAULT false,
          default_group TEXT NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS mz_grants (
          user_name TEXT NOT NULL REFERENCES mz_users(name),
          pattern TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('reader', 'writer', 'owner')),
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (user_name, pattern)
        );
        CREATE TABLE IF NOT EXISTS mz_tokens (
          id TEXT PRIMARY KEY,
          user_name TEXT NOT NULL REFERENCES mz_users(name),
          name TEXT NOT NULL DEFAULT '',
          secret_hash TEXT NOT NULL UNIQUE,
          prefix TEXT NOT NULL,
          groups TEXT[],
          role TEXT CHECK (role IN ('reader', 'writer')),
          default_group TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          expires_at TIMESTAMPTZ,
          last_used_at TIMESTAMPTZ,
          revoked_at TIMESTAMPTZ
        );
        ALTER TABLE mz_tokens ADD COLUMN IF NOT EXISTS source_config JSONB;
        ALTER TABLE mz_tokens ADD COLUMN IF NOT EXISTS parent_id TEXT REFERENCES mz_tokens(id);
        CREATE INDEX IF NOT EXISTS mz_tokens_parent ON mz_tokens(parent_id);
        CREATE INDEX IF NOT EXISTS mz_tokens_user ON mz_tokens (user_name);
        CREATE TABLE IF NOT EXISTS mz_oidc_org (key TEXT PRIMARY KEY, org TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS mz_identities (
          key TEXT PRIMARY KEY, user_name TEXT UNIQUE NOT NULL REFERENCES mz_users(name),
          token_id TEXT UNIQUE NOT NULL REFERENCES mz_tokens(id), paused BOOLEAN NOT NULL DEFAULT false
        );
        CREATE TABLE IF NOT EXISTS mz_access_events (
          id BIGSERIAL PRIMARY KEY, actor TEXT NOT NULL, action TEXT NOT NULL,
          target TEXT NOT NULL, detail TEXT NOT NULL, at TIMESTAMPTZ NOT NULL
        );
        CREATE TABLE IF NOT EXISTS mz_ui_sessions (
          sid_hash TEXT PRIMARY KEY,
          token_id TEXT NOT NULL REFERENCES mz_tokens(id),
          created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          expires_at TIMESTAMPTZ NOT NULL
        );
      `);
    })().catch((err: unknown) => {
      // a transient failure must not break the store for good: the next call retries
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  async registerProject(group: string, defaultFor?: string) {
    const result = await this.query(
      `WITH created AS (
         INSERT INTO mz_projects(group_id)
         SELECT $1 WHERE $2::text IS NULL OR EXISTS
           (SELECT 1 FROM mz_tokens WHERE id=$2 AND revoked_at IS NULL FOR UPDATE)
         ON CONFLICT DO NOTHING RETURNING group_id
       ), changed AS (
         UPDATE mz_tokens SET default_group=$1 WHERE id=$2 AND EXISTS (SELECT 1 FROM created)
       ) SELECT group_id FROM created`, [group, defaultFor ?? null]);
    return result.rows.length === 1;
  }

  async projects(): Promise<string[]> {
    return (await this.query('SELECT group_id FROM mz_projects')).rows.map(row => row.group_id);
  }

  async getProfiles(scope: SearchScope, ids: string[]) {
    const result = new Map<string, SearchOverride>();
    if (!ids.length) return result;
    if (this.readOnly) {
      const exists = await this.query("SELECT to_regclass('mz_search_profiles') AS relation");
      if (!exists.rows[0].relation) return result;
    }
    const r = await this.query(
      'SELECT target, profile FROM mz_search_profiles WHERE scope=$1 AND target=ANY($2::text[])', [scope, ids]);
    for (const row of r.rows) result.set(row.target, row.profile);
    return result;
  }

  async setProfile(scope: SearchScope, id: string, profile: SearchOverride | null) {
    if (profile === null) {
      await this.query('DELETE FROM mz_search_profiles WHERE scope=$1 AND target=$2', [scope, id]);
    } else {
      await this.query(
        `INSERT INTO mz_search_profiles (scope,target,profile) VALUES ($1,$2,$3)
         ON CONFLICT (scope,target) DO UPDATE SET profile=EXCLUDED.profile`, [scope,id,profile]);
    }
  }

  async delegations(parent:string): Promise<Delegation[]> {
    const r=await this.query("SELECT payload FROM mz_oauth WHERE payload->>'parent'=$1 AND expires_at>now()",[parent]);
    return r.rows.map(row=>row.payload);
  }

  async putOAuth(hash: string, value: unknown, expiresAt: Date) {
    await this.query('DELETE FROM mz_oauth WHERE expires_at<=now()');
    await this.query('INSERT INTO mz_oauth (key_hash,payload,expires_at) VALUES ($1,$2,$3)',
      [hash, JSON.stringify(value), expiresAt]);
  }

  async getOAuth(hash: string, consume: boolean) {
    // DELETE RETURNING makes refresh tokens one-use even across processes.
    const result = await this.query(consume
      ? 'DELETE FROM mz_oauth WHERE key_hash=$1 AND expires_at>now() RETURNING payload'
      : 'SELECT payload FROM mz_oauth WHERE key_hash=$1 AND expires_at>now()', [hash]);
    return result.rows[0]?.payload;
  }

  private async query(sql: string, params: unknown[] = []) {
    await this.ensure();
    return this.pool.query(sql, params);
  }

  async countUsers() {
    const r = await this.query('SELECT count(*) AS n FROM mz_users');
    return Number(r.rows[0].n);
  }

  async createUser(user: Omit<UserRecord, 'createdAt'>) {
    const r = await this.query(
      `INSERT INTO mz_users (name, admin, disabled, default_group) VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO NOTHING RETURNING *`,
      [user.name, user.admin, user.disabled, user.defaultGroup],
    );
    return r.rows[0] ? rowToUser(r.rows[0]) : undefined;
  }

  async getUser(name: string) {
    const r = await this.query('SELECT * FROM mz_users WHERE name = $1', [name]);
    return r.rows[0] ? rowToUser(r.rows[0]) : undefined;
  }

  async listUsers() {
    const r = await this.query('SELECT * FROM mz_users ORDER BY name COLLATE "C"');
    return r.rows.map(rowToUser);
  }

  async updateUser(name: string, patch: Partial<Pick<UserRecord, 'admin' | 'disabled' | 'defaultGroup'>>) {
    const r = await this.query(
      `WITH expired AS (
         DELETE FROM mz_ui_sessions WHERE $3 AND token_id IN (SELECT id FROM mz_tokens WHERE user_name=$1)
       ) UPDATE mz_users SET admin = COALESCE($2, admin), disabled = COALESCE($3, disabled),
              default_group = COALESCE($4, default_group)
        WHERE name = $1 RETURNING *`,
      [name, patch.admin ?? null, patch.disabled ?? null, patch.defaultGroup ?? null],
    );
    return r.rows[0] ? rowToUser(r.rows[0]) : undefined;
  }

  async setGrant(user: string, pattern: string, role: Role) {
    const r = await this.query(
      `INSERT INTO mz_grants (user_name, pattern, role) VALUES ($1, $2, $3)
       ON CONFLICT (user_name, pattern) DO UPDATE SET role = EXCLUDED.role RETURNING *`,
      [user, pattern, role],
    );
    return rowToGrant(r.rows[0]);
  }

  async removeGrant(user: string, pattern: string) {
    const r = await this.query('DELETE FROM mz_grants WHERE user_name = $1 AND pattern = $2', [user, pattern]);
    return (r.rowCount ?? 0) > 0;
  }

  async listGrants(filter: { user?: string; group?: string } = {}) {
    // few rows: the pattern match runs here, the same code as the in-memory store's
    const r = await this.query(
      'SELECT * FROM mz_grants WHERE $1::text IS NULL OR user_name = $1 ORDER BY user_name COLLATE "C", pattern COLLATE "C"',
      [filter.user ?? null],
    );
    return r.rows.map(rowToGrant).filter(inGroup(filter.group));
  }

  async createToken(t: NewToken) {
    const { id, secret, hash, prefix } = mint();
    const r = await this.query(
      `INSERT INTO mz_tokens (id, user_name, name, secret_hash, prefix, groups, role, default_group, expires_at, source_config, parent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [id, t.user, t.name, hash, prefix, t.groups, t.role, t.defaultGroup, t.expiresAt, t.source ?? null, t.parentId ?? null],
    );
    return { secret, token: rowToToken(r.rows[0]) };
  }

  async findTokenBySecretHash(hash: string) {
    const r = await this.query('SELECT * FROM mz_tokens WHERE secret_hash = $1', [hash]);
    return r.rows[0] ? rowToToken(r.rows[0]) : undefined;
  }

  async getToken(id: string) {
    const r = await this.query('SELECT * FROM mz_tokens WHERE id = $1', [id]);
    return r.rows[0] ? rowToToken(r.rows[0]) : undefined;
  }

  async listTokens(filter: { user?: string } = {}) {
    const r = await this.query(
      'SELECT * FROM mz_tokens WHERE $1::text IS NULL OR user_name = $1 ORDER BY created_at, id',
      [filter.user ?? null],
    );
    return r.rows.map(rowToToken);
  }

  async revokeToken(id: string, at: Date) {
    const r = await this.query(
      `WITH RECURSIVE descendants(id) AS (
         SELECT id FROM mz_tokens WHERE id=$1
         UNION SELECT t.id FROM mz_tokens t JOIN descendants d ON t.parent_id=d.id
       ), revoked AS (
         UPDATE mz_tokens SET revoked_at=COALESCE(revoked_at,$2)
         WHERE id IN (SELECT id FROM descendants) RETURNING *
       ) SELECT * FROM revoked WHERE id=$1`,
      [id, at],
    );
    return r.rows[0] ? rowToToken(r.rows[0]) : undefined;
  }

  async touchToken(id: string, at: Date) {
    if (this.readOnly) return;
    await this.query('UPDATE mz_tokens SET last_used_at = $2 WHERE id = $1', [id, at]);
  }

  async createUiSession(sidHash: string, tokenId: string, expiresAt: Date) {
    await this.query('INSERT INTO mz_ui_sessions (sid_hash, token_id, expires_at) VALUES ($1, $2, $3)', [
      sidHash,
      tokenId,
      expiresAt,
    ]);
  }

  async getUiSession(sidHash: string) {
    const r = await this.query('SELECT token_id, expires_at FROM mz_ui_sessions s WHERE sid_hash = $1 AND NOT EXISTS (SELECT 1 FROM mz_identities i WHERE i.token_id=s.token_id AND i.paused)', [sidHash]);
    const row = r.rows[0];
    return row ? { tokenId: row.token_id as string, expiresAt: row.expires_at as Date } : undefined;
  }

  async deleteUiSession(sidHash: string) {
    await this.query('DELETE FROM mz_ui_sessions WHERE sid_hash = $1', [sidHash]);
  }

  async purgeUiSessions(now: Date) {
    const r = await this.query('DELETE FROM mz_ui_sessions WHERE expires_at <= $1', [now]);
    return r.rowCount ?? 0;
  }
}

type Row = Record<string, any>;

function rowToUser(r: Row): UserRecord {
  return { name: r.name, admin: r.admin, disabled: r.disabled, defaultGroup: r.default_group, createdAt: r.created_at };
}

function rowToGrant(r: Row): GrantRecord {
  return { user: r.user_name, pattern: r.pattern, role: r.role, createdAt: r.created_at };
}

function rowToToken(r: Row): TokenRecord {
  return {
    ...(r.parent_id && {parentId: r.parent_id}),
    id: r.id,
    user: r.user_name,
    name: r.name,
    prefix: r.prefix,
    groups: r.groups,
    role: r.role,
    source: r.source_config ?? undefined,
    defaultGroup: r.default_group,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    lastUsedAt: r.last_used_at,
    revokedAt: r.revoked_at,
  };
}
