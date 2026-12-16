/**
 * Users, roles and per-group access (docs/ACCESS.md).
 *
 * A user holds grants, (pattern, role) rows: its role in a group is the
 * highest among the grants that match it. An admin needs explicit data grants and
 * manages users. Each API token belongs to one user and may narrow its rights
 * (some groups only, a role cap). This class turns a presented secret or a UI
 * session into a Principal, and serves the endpoints that manage all of this
 * within the caller's own rights. MINIZEP_TOKENS keeps working beside it:
 * those tokens are checked first and never reach the store.
 *
 * Resolve credentials on every request so CLI and cross-process revocations apply immediately.
 */
import type { Delegation } from '../store/access-store.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  ROLES,
  authorize,
  bearerSecret,
  effectiveGrants,
  intersectPatterns,
  matchEnvToken,
  envPrincipal,
  resolveGroup,
  roleIn,
  type AuthResult,
  type Principal,
} from './auth.js';
import { ServiceError } from './service.js';
import { sha256, type AccessStore, type GrantRecord, type NewToken, type TokenRecord, type UserRecord } from '../store/access-store.js';

/** How long a store token's principal is reused before the store is asked again. */
const CACHE_MS = 30_000;
/** last_used_at is written at most this often per token. */
const TOUCH_EVERY_MS = 5 * 60_000;
const DAY_MS = 86_400_000;

/* ---------------- input shapes (REST and the CLI) ---------------- */

const userName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'a user name is 1-64 of a-z, 0-9, ".", "_", "-", starting with a letter or digit');
const groupName = z.string().min(1).max(256).refine((g) => !g.includes('*'), 'a group name cannot contain "*"');
const pattern = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^*]*\*?$/, 'a pattern is a group name, or a prefix ending in "*"');
const role = z.enum(ROLES);
const label = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/);
const tokenOptions = {
  reuse_source: z.string().regex(/^(?:src_|tk_)[a-f0-9]{12,32}$/).optional(),
  source_label: label.optional(),
  model_label: label.optional(),
  read_sources: z.array(z.string().regex(/^(?:src_|tk_|tok_)[a-f0-9]{12,32}$/)).min(1).max(100).optional(),
  name: z.string().max(100).optional(),
  groups: z.array(pattern).min(1).max(100).optional(),
  role: z.enum(['reader', 'writer']).optional(),
  default_group: groupName.optional(),
  expires_days: z.number().int().min(1).max(3650).optional(),
};

export const accessShapes = {
  searchProfile: {
    scope: z.enum(['project', 'token']),
    target: groupName,
    profile: z.enum(['inherit', 'balanced', 'recall']),
  },
  project: { group_id: groupName, set_default: z.boolean().optional() },
  login: { token: z.string().min(1).max(512) },
  myToken: { ...tokenOptions, name: z.string().min(1).max(100) },
  token: tokenOptions,
  member: { user: userName, role },
  removeMember: { user: userName },
  createUser: {
    name: userName,
    admin: z.boolean().optional(),
    default_group: groupName.optional(),
    workspace: z.boolean().optional(),
  },
  updateUser: { admin: z.boolean().optional(), disabled: z.boolean().optional(), default_group: groupName.optional() },
  grant: { user: userName, pattern, role },
  revokeGrant: { user: userName, pattern },
};

type Input<S extends z.ZodRawShape> = z.infer<z.ZodObject<S>>;
export type TokenInput = Input<typeof accessShapes.token>;
export type CreateUserInput = Input<typeof accessShapes.createUser>;

/* ---------------- rows (snake_case, ISO dates; never a secret) ---------------- */

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function userRow(u: UserRecord) {
  return {
    name: u.name,
    admin: u.admin,
    disabled: u.disabled,
    default_group: u.defaultGroup,
    created_at: u.createdAt.toISOString(),
  };
}

export function grantRow(g: GrantRecord) {
  return { user: g.user, pattern: g.pattern, role: g.role, created_at: g.createdAt.toISOString() };
}

function sourceFor(t: TokenRecord) {
  return t.source ?? { id: t.id, label: t.id };
}

function newSource(input: TokenInput) {
  return {
    id: 'src_' + randomBytes(12).toString('hex'),
    label: input.source_label ?? 'MCP',
    model: input.model_label,
    read: input.read_sources,
  };
}

export function tokenRow(t: TokenRecord) {
  return {
    id: t.id,
    user: t.user,
    name: t.name,
    prefix: t.prefix,
    groups: t.groups,
    role: t.role,
    source: sourceFor(t),
    default_group: t.defaultGroup,
    created_at: t.createdAt.toISOString(),
    expires_at: iso(t.expiresAt),
    last_used_at: iso(t.lastUsedAt),
    revoked_at: iso(t.revokedAt),
  };
}

/* ---------------- the access control ---------------- */

export interface AccessOptions {
  listGroups?: () => Promise<string[]>;
  store: AccessStore;
  /** MINIZEP_TOKENS (see auth.parseTokens) */
  tokens?: Map<string, string[]>;
  /** with no env token and no user, serve everyone as one trusted user (local development only) */
  allowAnonymous?: boolean;
  log?: (...args: unknown[]) => void;
  /** clock, for tests */
  now?: () => number;
}

export class AccessControl {
  readonly store: AccessStore;
  private readonly tokens: Map<string, string[]>;
  private readonly allowAnonymous: boolean;
  private readonly log: (...args: unknown[]) => void;
  private readonly now: () => number;
  /** env-token principals by id, which is all their UI sessions keep */
  private readonly envById = new Map<string, Principal>();
  private readonly touched = new Map<string, number>();
  /** UI sessions of env tokens, which have no row to reference: lost at restart */
  private readonly envSessions = new Map<string, { principalId: string; expiresAt: number }>();
  private usersSeen = false;
  private usersCheckedAt = -Infinity;

  private readonly listGroups: () => Promise<string[]>;
  private workspaceQueue = Promise.resolve();
  constructor(opts: AccessOptions) {
    this.listGroups = opts.listGroups ?? (async () => []);
    this.store = opts.store;
    this.tokens = opts.tokens ?? new Map();
    this.allowAnonymous = opts.allowAnonymous ?? false;
    this.log = opts.log ?? (() => undefined);
    this.now = opts.now ?? Date.now;
    for (const [token, groups] of this.tokens) {
      const p = envPrincipal(token, groups);
      this.envById.set(p.id, p);
    }
  }

  /* ---------- authentication ---------- */

  /**
   * The caller of a request with this Authorization header. With no env token
   * and no user it is today's rule: anonymous when allowed, else 401.
   */
  async authenticate(header: string | undefined): Promise<AuthResult> {
    if (this.tokens.size === 0 && !(await this.hasUsers())) return authorize(header, this.tokens, this.allowAnonymous);
    const secret = bearerSecret(header);
    if (!secret) return { ok: false, status: 401, error: 'missing bearer token' };
    const principal = await this.principalFor(secret);
    return principal ? { ok: true, status: 200, principal } : { ok: false, status: 403, error: 'invalid token' };
  }

  /**
   * An env token, else a store token that is neither revoked nor expired, of
   * a user that is not disabled. Anything else is undefined, whatever the reason.
   */
  async principalFor(secret: string): Promise<Principal | undefined> {
    const env = matchEnvToken(secret, this.tokens);
    if (env) return env;
    if (!secret.startsWith('mz_')) return undefined; // not a store token: spare the lookup
    const hash = sha256(secret);
    return this.checked(await this.store.findTokenBySecretHash(hash));
  }

  /**
   * Whether the store has a user: then a request without a token is refused,
   * even in anonymous mode. Asked again every 30 s until one exists.
   */
  async hasUsers(): Promise<boolean> {
    const now = this.now();
    if (!this.usersSeen && now - this.usersCheckedAt >= CACHE_MS) {
      this.usersCheckedAt = now;
      this.usersSeen = (await this.store.countUsers()) > 0;
    }
    return this.usersSeen;
  }

  private async checked(token?: TokenRecord) {
    const principal = token && await this.resolve(token, this.now());
    if (principal) this.touch(principal.id, this.now());
    return principal;
  }

  async activePrincipal(id: string) {
    if (this.envById.has(id)) return this.envById.get(id);
    if (id.startsWith('oe_')) {
      const grant = await this.store.getOAuth(sha256('delegate:'+id),false) as Delegation | undefined;
      const parent = grant && this.envById.get(grant.parent);
      if (!grant || !parent || !roleIn(parent,grant.group)) return undefined;
      const {source,group,role}=grant;
      return { id,defaultGroup:group,admin:false,grants:[{pattern:group,role}],restriction:{groups:[group],role},
        writer:{source_id:source.id,credential_id:id,label:source.label,model:source.model},readSources:source.read };
    }
    const token = await this.store.getToken(id);
    return token && this.resolve(token, this.now());
  }

  private async resolve(token: TokenRecord, now: number): Promise<Principal | undefined> {
    if (token.revokedAt || (token.expiresAt && token.expiresAt.getTime() <= now)) return undefined;
    // Also check ancestors for concurrent issuance during a cascade.
    let ancestor = token;
    for (let depth = 0; ancestor.parentId; depth++) {
      const parent = await this.store.getToken(ancestor.parentId);
      if (depth >= 16 || !parent || parent.user !== token.user || parent.revokedAt ||
          (parent.expiresAt && +parent.expiresAt <= now)) return undefined;
      ancestor = parent;
    }
    const user = await this.store.getUser(token.user);
    if (!user || user.disabled) return undefined;
    const grants = await this.grantsOf(user);
    const source = sourceFor(token);
    const restricted = token.groups !== null || token.role !== null;
    return {
      id: token.id,
      defaultGroup: token.defaultGroup ?? user.defaultGroup,
      grants,
      // a narrowed token of an admin is not an admin: it could otherwise lift its own limits
      admin: user.admin && !restricted,
      user: user.name,
      tokenId: token.id,
      writer: { source_id: source.id, label: source.label, credential_id: token.id, user: user.name, model: source.model },
      readSources: source.read,
      ...(restricted && {
        restriction: { ...(token.groups && { groups: token.groups }), ...(token.role && { role: token.role }) },
      }),
    };
  }

  /** last_used_at, at most once per 5 minutes per token, without holding up the request. */
  private touch(id: string, now: number): void {
    if (now - (this.touched.get(id) ?? -Infinity) < TOUCH_EVERY_MS) return;
    this.touched.set(id, now);
    this.store.touchToken(id, new Date(now)).catch((err) => this.log(`recording the use of ${id} failed:`, (err as Error).message));
  }

  /* ---------- web UI sessions ---------- */

  /** Log in with a token: the session id for the cookie; undefined for a wrong token. */
  async login(secret: string, ttlMs: number): Promise<{ principal: Principal; sid: string; expiresAt: Date } | undefined> {
    const principal = await this.principalFor(secret);
    if (!principal) return undefined;
    const sid = randomBytes(32).toString('base64url');
    const now = this.now();
    const expiresAt = new Date(now + ttlMs);
    if (principal.tokenId) {
      await this.store.createUiSession(sha256(sid), principal.tokenId, expiresAt);
      this.store.purgeUiSessions(new Date(now)).catch((err) => this.log('purging UI sessions failed:', (err as Error).message));
    } else {
      for (const [k, s] of this.envSessions) if (s.expiresAt <= now) this.envSessions.delete(k);
      this.envSessions.set(sha256(sid), { principalId: principal.id, expiresAt: expiresAt.getTime() });
    }
    return { principal, sid, expiresAt };
  }

  /** The caller of a UI session, resolved again from its token: revocations and grant changes apply. */
  async sessionPrincipal(sid: string | undefined): Promise<Principal | undefined> {
    if (!sid) return undefined;
    const hash = sha256(sid);
    const now = this.now();
    const env = this.envSessions.get(hash);
    if (env) return env.expiresAt > now ? this.envById.get(env.principalId) : undefined;
    const session = await this.store.getUiSession(hash);
    if (!session || session.expiresAt.getTime() <= now) return undefined;
    return this.checked(await this.store.getToken(session.tokenId));
  }

  async logout(sid: string | undefined): Promise<void> {
    if (!sid) return;
    const hash = sha256(sid);
    this.envSessions.delete(hash);
    await this.store.deleteUiSession(hash);
  }

  /* ---------- the caller itself ---------- */

  /** GET /v1/me: who the caller is and what it may do (its grants as narrowed by its token). */
  async me(p: Principal) {
    const [user, token] = await Promise.all([
      p.user ? this.store.getUser(p.user) : undefined,
      p.tokenId ? this.store.getToken(p.tokenId) : undefined,
    ]);
    const env = this.envById.get(p.id);
    const tokenInfo = token
      ? { source: sourceFor(token), id: token.id, name: token.name, groups: token.groups, role: token.role, expires_at: iso(token.expiresAt) }
      : env
        ? { id: env.id, name: null, groups: effectiveGrants(env).map((g) => g.pattern), role: 'writer', expires_at: null }
        : null;
    return {
      user: user ? userRow(user) : null,
      admin: p.admin,
      default_group: p.defaultGroup,
      token: tokenInfo && {
        ...tokenInfo, search_profile: (await this.store.getProfiles('token', [p.id])).get(p.id) ?? 'inherit',
      },
      grants: effectiveGrants(p),
    };
  }

  /** The caller's user name: only an account has tokens. */
  private account(p: Principal): string {
    if (p.readSources) throw new ServiceError(403, 'source-limited connections cannot manage tokens');
    if (!p.user) throw new ServiceError(403, 'only a user account has tokens (this token belongs to none)');
    return p.user;
  }

  async registerProject(p: Principal, input: Input<typeof accessShapes.project>) {
    const group = resolveGroup(p, input.group_id, 'manage');
    if (!p.tokenId || group.trim() !== group || /[\x00-\x1f\x7f]/.test(group))
      throw new ServiceError(400, 'use an account and a valid project name');
    const created = await this.store.registerProject(group, input.set_default ? p.tokenId : undefined);
    if (!created) throw new ServiceError(409, 'project is already registered or credential unavailable');
    return { group_id: group, default_group: input.set_default ? group : p.defaultGroup };
  }

  async setSearchProfile(p: Principal, input: Input<typeof accessShapes.searchProfile>) {
    const { scope, target, profile } = input;
    if (!p.tokenId && !this.envById.has(p.id)) throw new ServiceError(403, 'authenticated token required');
    if (scope === 'project') {
      resolveGroup(p, target, 'manage');
    } else if (target !== p.id) {
      // A scoped credential may tune its own searches, never those of a sibling.
      if (!p.user || p.restriction) throw new ServiceError(403, 'cannot edit another token');
      const token = await this.store.getToken(target);
      if (!token || token.user !== p.user) throw new ServiceError(404, 'token not found');
      if (token.revokedAt || (token.expiresAt && +token.expiresAt <= this.now()))
        throw new ServiceError(409, 'inactive token');
    }
    await this.store.setProfile(scope, target, profile === 'inherit' ? null : profile);
    return { scope, target, profile };
  }

  async createOAuthGrant(p:Principal,input:Input<typeof accessShapes.myToken>) {
    if (!this.envById.has(p.id)) return (await this.createMyToken(p,input)).record;
    const group=resolveGroup(p,input.default_group,input.role==='writer'?'write':'read');
    const source=newSource(input);
    if(input.reuse_source) {
      const own=(await this.store.delegations(p.id)).find(g=>g.source.id===input.reuse_source);
      if(!own)throw new ServiceError(403,'unknown source');
      Object.assign(source,{id:own.source.id,label:own.source.label,model:own.source.model});
    }
    const id='oe_'+randomBytes(16).toString('hex');
    const expiry=new Date(this.now()+7*DAY_MS);
    const grant:Delegation={id,parent:p.id,name:input.name,source,group,role:input.read_sources?'reader':input.role??'reader',
      created_at:new Date(this.now()).toISOString(),expires_at:expiry.toISOString()};
    await this.store.putOAuth(sha256('delegate:'+id),grant,expiry);
    return grant;
  }

  async myTokens(p: Principal) {
    if (this.envById.has(p.id)) {
      const grants=await this.store.delegations(p.id);
      return {tokens:grants.map(g=>({id:g.id, name:g.name,groups:[g.group],role:g.role,source:g.source,
        default_group:g.group,created_at:g.created_at,expires_at:g.expires_at,prefix:'OAuth',revoked_at:null,last_used_at:null}))};
    }
    const tokens = (await this.store.listTokens({ user: this.account(p) }))
      .filter(t=>!p.restriction || t.id===p.id);
    const ids = new Set((await this.store.identities()).map(x=>x.tokenId));
    const settings = await this.store.getProfiles('token', tokens.map(t => t.id));
    return { tokens: tokens.map(t => ({ ...tokenRow(t), oidc:ids.has(t.id), search_profile: settings.get(t.id) ?? 'inherit' })) };
  }

  /**
   * A new token of the caller's user that can never do more than the calling
   * token: its groups, role cap and expiry are intersected with the caller's.
   */
  private async sourceBinding(p: Principal, user: string, input: TokenInput) {
    const source = newSource(input);
    if (input.reuse_source) {
      if (p.restriction) throw new ServiceError(403, 'only an unrestricted account can bind an existing source');
      const owned = (await this.store.listTokens({ user })).map(sourceFor).find(s => s.id === input.reuse_source);
      if (!owned) throw new ServiceError(403, 'source unavailable for this account');
      return { ...source, id: owned.id, label: owned.label, model: owned.model };
    }
    return source;
  }

  async createMyToken(p: Principal, input: Input<typeof accessShapes.myToken>) {
    const user = this.account(p);
    const own = p.tokenId ? await this.store.getToken(p.tokenId) : undefined;
    if (!own || own.revokedAt || (own.expiresAt && +own.expiresAt <= this.now()))
      throw new ServiceError(403, 'inactive credential');
    const reach = p.restriction?.groups;
    let groups = input.groups ?? (reach ? [...reach] : null);
    if (groups && reach) {
      groups = [...new Set(groups.flatMap((a) => reach.map((b) => intersectPatterns(a, b))))].filter(
        (g): g is string => g !== undefined,
      );
      if (groups.length === 0) throw new ServiceError(403, 'none of these groups is within reach of this token');
    }
    const cap = p.restriction?.role;
    const role = cap === 'reader' || input.read_sources ? 'reader' : (input.role ?? 'reader');
    const asked = this.expiry(input.expires_days);
    const until = own?.expiresAt ?? null;
    const expiresAt = asked && until ? (asked < until ? asked : until) : (asked ?? until);
    // a 400 names only the grants this caller can see (/v1/me), never the rest of the account's
    const defaultGroup = await this.defaultWithin(await this.existingUser(user), groups, input.default_group ?? null, effectiveGrants(p));
    return this.issue({ user, parentId: p.tokenId, name: input.name, source: await this.sourceBinding(p, user, input), groups, role, defaultGroup, expiresAt });
  }

  async revokeMyToken(p: Principal, id: string) {
    if (this.envById.has(p.id)) {
      const own=(await this.store.delegations(p.id)).find(g=>g.id===id);
      if(!own)throw new ServiceError(404,'token not found');
      await this.store.getOAuth(sha256('delegate:'+id),true);
      return {record:{id,revoked_at:new Date(this.now()).toISOString()}};
    }
    if (p.restriction && p.id!==id) throw new ServiceError(403,'cannot revoke another credential');
    const token = await this.store.getToken(id);
    // another user's token is indistinguishable from a missing one
    if (!token || token.user !== this.account(p)) throw new ServiceError(404, 'token not found');
    return this.revoke(id,p.user);
  }

  /* ---------- group owners ---------- */

  /** Search only for a specific prefix, within an owned project. */
  async candidates(p: Principal, group: string, query: string) {
    ownedGroup(p,group);
    const prefix=query.trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,64}$/.test(prefix)) return {users:[]};
    return {users:(await this.store.listUsers()).filter(u=>!u.disabled && u.name!==p.user &&
      u.name.startsWith(prefix)).slice(0,8).map(u=>u.name)};
  }

  async members(p: Principal, group: string) {
    ownedGroup(p, group);
    const links = new Set((await this.store.identities()).map(i=>i.user));
    return { group_id: group, members: (await this.store.listGrants({ group })).map(g=>({
      ...grantRow(g), oidc:links.has(g.user),
    })) };
  }

  /** Upsert the exact grant (user, group, role). */
  async setMember(p: Principal, group: string, input: Input<typeof accessShapes.member>) {
    ownedGroup(p, group);
    notSelf(p, input.user);
    if ((await this.existingUser(input.user)).disabled) throw new ServiceError(409,'account disabled');
    const grant = await this.store.setGrant(input.user, group, input.role);
    await this.record(p.user,'grant',input.user,group+' · '+input.role);
    return { grant: grantRow(grant) };
  }

  /** Remove the exact grant (user, group); grants by pattern stay (they are listed by members()). */
  async removeMember(p: Principal, group: string, input: Input<typeof accessShapes.removeMember>) {
    ownedGroup(p, group);
    notSelf(p, input.user);
    if (!(await this.store.removeGrant(input.user, group))) {
      throw new ServiceError(404, `user "${input.user}" has no grant on "${group}"`);
    }
    await this.record(p.user,'remove',input.user,group);
    return { removed: true };
  }

  /* ---------- admins ---------- */

  async record(actor: string | undefined, action: string, target: string, detail='') {
    await this.store.audit({actor:actor??'system',action,target,detail,at:new Date(this.now())});
  }

  async history(p: Principal) {
    requireAdmin(p);
    return {events:await this.store.history()};
  }

  async pauseIdentity(p: Principal, user: string, paused: boolean) {
    requireAdmin(p);
    notSelf(p,user);
    if (!await this.store.pauseIdentity(user,paused)) throw new ServiceError(404,'identity unavailable');
    await this.record(p.user,paused?'pause':'resume',user);
    return {paused};
  }

  async autoAccount(key: string) {
    const job=this.workspaceQueue.then(async()=>{
      const known=(await this.store.identities(key))[0];
      if (known) return known;
      const name='u-'+randomBytes(8).toString('hex');
      await this.freeWorkspace(name,name);
      try {
        await this.store.bindIdentity(key,name);
      } catch (error) {
        const winner=(await this.store.identities(key))[0];
        if (!winner) throw error;
        return winner;
      }
      this.usersSeen=true;
      await this.record(undefined,'signup',name);
      return (await this.store.identities(key))[0];
    });
    this.workspaceQueue=job.then(()=>{},()=>{});
    return job;
  }

  async listUsers(p: Principal) {
    requireAdmin(p);
    const links=new Map((await this.store.identities()).map(i=>[i.user,i]));
    const [users, grants, tokens] = await Promise.all([this.store.listUsers(), this.store.listGrants(), this.store.listTokens()]);
    return {
      users: users.map((u) => ({
        ...userRow(u),
        oidc: links.has(u.name) ? {paused:links.get(u.name)!.paused, tokenId:links.get(u.name)!.tokenId} : null,
        grants: grants.filter((g) => g.user === u.name).map(({ pattern, role, createdAt }) => ({ pattern, role, created_at: createdAt.toISOString() })),
        tokens: tokens.filter((t) => t.user === u.name).map(t=>({...tokenRow(t),oidc:links.get(u.name)?.tokenId===t.id})),
      })),
    };
  }

  /**
   * A user with default group `default_group` (else `name`), by default with
   * its workspace there (owner of that group and of its sub-groups, `group/*`),
   * and a first token with all of its rights.
   */
  async createUser(p: Principal, input: CreateUserInput) {
    requireAdmin(p);
    const job = this.workspaceQueue.then(() => this.provision(input));
    this.workspaceQueue = job.then(() => {}, () => {});
    const result=await job;
    await this.record(p.user,'create',input.name,input.admin?'admin':'');
    return result;
  }

  private async provision(input: CreateUserInput) {
    const name = input.name;
    const home = input.default_group ?? name;
    const workspace = input.workspace !== false;
    if (workspace) await this.freeWorkspace(name, home);
    const user = await this.store.createUser({
      name,
      admin: input.admin ?? false,
      disabled: false,
      defaultGroup: home,
    });
    if (!user) throw new ServiceError(409, `user "${name}" already exists`);
    this.usersSeen = true;
    const grants = workspace
      ? [await this.store.setGrant(name, home, 'owner'), await this.store.setGrant(name, `${home}/*`, 'owner')]
      : [];
    const first = await this.issue({ user: name, name: 'first token', groups: null, role: null, defaultGroup: null, expiresAt: null });
    return { user: userRow(user), grants: grants.map(grantRow), ...first };
  }

  async updateUser(p: Principal, name: string, input: Input<typeof accessShapes.updateUser>) {
    requireAdmin(p);
    const user = await this.store.updateUser(name, {
      admin: input.admin,
      disabled: input.disabled,
      defaultGroup: input.default_group,
    });
    if (!user) throw new ServiceError(404, `no user "${name}"`);
    await this.record(p.user,'update',name,JSON.stringify(input));
    return { user: userRow(user) };
  }

  async createToken(p: Principal, name: string, input: TokenInput) {
    requireAdmin(p);
    if (p.user && p.user !== name) throw new ServiceError(403, 'cannot issue credentials for another user');
    const user = await this.existingUser(name);
    const groups = input.groups ?? null;
    return this.issue({
      user: name,
      parentId: p.tokenId,
      name: input.name ?? '',
      groups,
      source: await this.sourceBinding(p, name, input),
      role: input.read_sources ? 'reader' : (input.role ?? 'reader'),
      defaultGroup: await this.defaultWithin(user, groups, input.default_group ?? null),
      expiresAt: this.expiry(input.expires_days),
    });
  }

  async listTokens(p: Principal, filter: { user?: string } = {}) {
    requireAdmin(p);
    return { tokens: (await this.store.listTokens(filter)).map(tokenRow) };
  }

  async revokeToken(p: Principal, id: string) {
    requireAdmin(p);
    return this.revoke(id,p.user);
  }

  async listGrants(p: Principal, filter: { user?: string; group?: string } = {}) {
    requireAdmin(p);
    return { grants: (await this.store.listGrants(filter)).map(grantRow) };
  }

  private requireGrantOwner(p: Principal, input: {user: string; pattern: string}) {
    if (p.grants === 'any') return;
    notSelf(p, input.user);
    if (!effectiveGrants(p).some(g => g.role === 'owner' && intersectPatterns(g.pattern, input.pattern) === input.pattern))
      throw new ServiceError(403, 'owner grant required');
  }

  async setGrant(p: Principal, input: Input<typeof accessShapes.grant>) {
    requireAdmin(p);
    this.requireGrantOwner(p, input);
    await this.existingUser(input.user);
    const grant = await this.store.setGrant(input.user, input.pattern, input.role);
    await this.record(p.user,'grant',input.user,input.pattern+' · '+input.role);
    return { grant: grantRow(grant) };
  }

  async removeGrant(p: Principal, input: Input<typeof accessShapes.revokeGrant>) {
    requireAdmin(p);
    this.requireGrantOwner(p, input);
    if (!(await this.store.removeGrant(input.user, input.pattern))) {
      throw new ServiceError(404, `user "${input.user}" has no grant "${input.pattern}"`);
    }
    await this.record(p.user,'remove',input.user,input.pattern);
    return { removed: true };
  }

  /* ---------- helpers ---------- */

  /** What a user's tokens start from: its explicit grants. */
  private async grantsOf(user: UserRecord): Promise<Principal['grants']> {
    return (await this.store.listGrants({ user: user.name })).map(({ pattern, role }) => ({ pattern, role }));
  }

  /**
   * A workspace must not take over groups others use: as owner of `home` and
   * `home/*` the new user could read their memories and remove their grants.
   * Refused (409) when another user's grant reaches `home` or a group under
   * it, and (400) when `home/*` would be too long to be named as a pattern
   * again. The grants of `name` itself only exist when the name is taken,
   * which the caller reports.
   */
  private async freeWorkspace(name: string, home: string): Promise<void> {
    const below = `${home}/*`;
    if (!pattern.safeParse(below).success) {
      throw new ServiceError(400, 'a workspace needs a default group of at most 254 characters ("<group>/*" is a pattern, at most 256)');
    }
    const reaches = (g: GrantRecord) => g.user !== name && [home, below].some((w) => intersectPatterns(g.pattern, w) !== undefined);
    const users = [...new Set((await this.store.listGrants()).filter(reaches).map((g) => g.user))];
    if (users.length > 0) {
      throw new ServiceError(
        409,
        `group "${home}" or a sub-group already has members (${users.join(', ')}): create the user without a workspace and grant a role`,
      );
    }
    const patterns = [...await this.listGroups(), ...await this.store.projects(), ...Array.from(this.tokens.values()).flat()];
    if (patterns.some(g => [home, below].some(w => intersectPatterns(g, w) !== undefined)))
      throw new ServiceError(409, 'workspace intersects existing data, project or configured credential');
  }

  /**
   * The default group of a new token of `user` within `groups`, checked
   * against what the token could use (its user's grants, narrowed): one that
   * reaches no group, or an explicit default it cannot read, is refused (400).
   * Without an explicit one, a narrowed token that cannot read its user's
   * default gets the first exact group of `groups` it can read, else none
   * (calls then pass group_id). Checked here only: later grant changes are not.
   * `shown` is what the 400 may name (default: all of the user's grants).
   */
  private async defaultWithin(
    user: UserRecord,
    groups: string[] | null,
    asked: string | null,
    shown?: Principal['grants'],
  ): Promise<string | null> {
    const grants = await this.grantsOf(user);
    const restriction = groups ? { groups } : undefined;
    const token: Principal = { id: 'new', defaultGroup: user.defaultGroup, grants, admin: false, restriction };
    if (effectiveGrants(token).length === 0) {
      // only a user's own grants can miss: 'any' meets every pattern
      const named = shown ?? grants;
      const held = named === 'any' ? '*' : named.map((g) => g.pattern).join(', ') || 'none';
      throw new ServiceError(400, `this token would reach none of the groups of "${user.name}" (their grants: ${held})`);
    }
    if (asked !== null) {
      if (!roleIn(token, asked)) throw new ServiceError(400, `default group "${asked}" is outside this token's reach`);
      return asked;
    }
    if (!groups || roleIn(token, user.defaultGroup)) return null;
    return groups.find((g) => !g.includes('*') && roleIn(token, g)) ?? null;
  }

  /** The secret is in this answer only. */
  private async issue(t: NewToken) {
    const { secret, token } = await this.store.createToken(t);
    return { token: secret, record: tokenRow(token) };
  }

  private async revoke(id: string, actor?: string) {
    const token = await this.store.revokeToken(id, new Date(this.now()));
    if (!token) throw new ServiceError(404, 'token not found');
    await this.record(actor,'revoke',token.user,id);
    return { record: tokenRow(token) };
  }

  private expiry(days: number | undefined): Date | null {
    return days === undefined ? null : new Date(this.now() + days * DAY_MS);
  }

  private async existingUser(name: string): Promise<UserRecord> {
    const user = await this.store.getUser(name);
    if (!user) throw new ServiceError(404, `no user "${name}"`);
    return user;
  }
}

function requireAdmin(p: Principal): void {
  if (!p.admin) throw new ServiceError(403, 'admin rights required');
}

/** Member management needs the owner role on the group itself (a name, not a pattern). */
function ownedGroup(p: Principal, group: string): void {
  const r = groupName.safeParse(group);
  if (!r.success) throw new ServiceError(400, `invalid group: ${r.error.issues[0].message}`);
  resolveGroup(p, group, 'manage');
}

/** An owner cannot change their own grants. */
function notSelf(p: Principal, user: string): void {
  if (p.user === user) throw new ServiceError(403, 'you cannot change your own access');
}
