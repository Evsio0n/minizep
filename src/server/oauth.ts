/** OAuth for pre-registered clients and dynamically registered loopback apps.
 * The durable permission is an ordinary revocable account token. Its secret is
 * discarded. Only hashed bearer and refresh handles are stored. Consent and PKCE challenges are short-lived.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { sha256 } from '../store/access-store.js';
import { accessShapes, type AccessControl } from './access.js';
import { resolveGroup, type AuthResult, type Principal } from './auth.js';
import { readJsonBody, sendJson } from './rest.js';

const client = z.object({ id: z.string().min(1).max(128), name: z.string().min(1).max(80), redirect: z.string().url() });
const config = z.object({ issuer: z.string().url(), clients: z.array(client).default([]), dynamic: z.boolean().default(false) });
const registration = z.object({
  client_name: z.string().trim().min(1).max(80).optional(),
  redirect_uris: z.array(z.string().url().max(512)).min(1).max(4),
  token_endpoint_auth_method: z.literal('none').optional(),
});
function loopback(uri: string) {
  const u = new URL(uri);
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) &&
    !!u.port && !u.username && !u.password && !u.hash && !u.search && !uri.includes('\\');
}
type Request = { client: z.infer<typeof client>; state: string; challenge: string };
type Grant = { id: string; clientId: string; until: number };
const secret = () => randomBytes(32).toString('base64url');
const challenge = (v: string) => createHash('sha256').update(v).digest('base64url');

class Expiring<T> {
  private rows = new Map<string, { value: T; expires: number }>();
  issue(value: T, seconds: number, prefix = '') {
    const now = Date.now();
    for (const [key, row] of this.rows) if (row.expires <= now) this.rows.delete(key);
    if (this.rows.size >= 4096) throw new Error('OAuth capacity reached');
    const key = prefix + secret();
    this.rows.set(sha256(key), { value, expires: now + seconds * 1000 });
    return key;
  }
  get(key: string, consume = false) {
    const hash = sha256(key);
    const row = this.rows.get(hash);
    if (consume) this.rows.delete(hash);
    return row && row.expires > Date.now() ? row.value : undefined;
  }
}

export class McpOAuth {
  readonly issuer: string;
  private readonly clients: z.infer<typeof client>[];
  private readonly requests = new Expiring<Request>();
  private readonly codes = new Expiring<Request & { parent: string; options: Parameters<AccessControl['createMyToken']>[1] }>();
  private readonly dynamic: boolean;
  private readonly registered = new Map<string, { start: number; count: number }>();

  private handle(kind: string, key: string) {
    return sha256(JSON.stringify([this.issuer, kind, key]));
  }

  private async issue(kind: string, data: Grant, ttl: number) {
    const key = (kind === 'access' ? 'mzo_' : 'mzr_') + secret();
    await this.access.store.putOAuth(this.handle(kind,key), data, new Date(Date.now()+ttl*1000));
    return key;
  }

  private async register(req: IncomingMessage, res: ServerResponse) {
    const peer = req.socket.remoteAddress ?? '';
    const now = Date.now();
    for (const [id,row] of this.registered) if (now-row.start > 60000) this.registered.delete(id);
    const budget = this.registered.get(peer) ?? { start:now, count:0 };
    this.registered.set(peer,budget);
    if (++budget.count>40) return sendJson(res,429,{error:'temporarily_unavailable'});
    const result = registration.safeParse(await readJsonBody(req,8192).catch(()=>null));
    if (!result.success || !result.data.redirect_uris.every(loopback))
      return sendJson(res,400,{error:'invalid_client_metadata'});
    const id='local_'+secret();
    const name=result.data.client_name ?? 'Local MCP';
    const redirects=result.data.redirect_uris;
    await this.access.store.putOAuth(this.handle('client',id), {name, redirects}, new Date(now+90*86400000));
    return sendJson(res,201,{client_id:id, client_id_issued_at:Math.floor(now/1000),client_name:name,
      token_endpoint_auth_method:'none', redirect_uris:redirects, grant_types:['authorization_code','refresh_token'], response_types:['code']});
  }

  constructor(input: unknown, private readonly access: AccessControl) {
    const options = config.parse(input);
    this.issuer = options.issuer;
    this.clients = options.clients;
    this.dynamic = options.dynamic;
    if (!this.dynamic && !this.clients.length) throw new Error('no OAuth clients configured');
    if (new URL(this.issuer).origin !== this.issuer) throw new Error('OAuth issuer must be an origin without trailing slash');
    for (const address of [this.issuer, ...this.clients.map(c => c.redirect)]) {
      const u = new URL(address);
      if (u.username || u.password || u.hash ||
          !(u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))) {
        throw new Error('OAuth requires HTTPS or loopback HTTP');
      }
    }
  }

  get www() { return 'Bearer resource_metadata="' + this.issuer + '/.well-known/oauth-protected-resource/mcp"'; }

  async authenticate(value: string): Promise<AuthResult> {
    const grant = await this.access.store.getOAuth(this.handle('access',value), false) as Grant | undefined;
    const principal = grant && grant.until > Date.now() ? await this.access.activePrincipal(grant.id) : undefined;
    return principal ? { ok: true, status: 200, principal } : { ok: false, status: 401, error: 'invalid_token' };
  }

  async route(req: IncomingMessage, res: ServerResponse, url: URL) {
    const base = this.issuer;
    const path = url.pathname;
    const resource = base + '/mcp';
    res.setHeader('cache-control', 'no-store');
    const fail = (error = 'invalid_request') => sendJson(res, 400, { error });
    if (this.dynamic && path === '/oauth/register' && req.method==='POST') return this.register(req,res);
    if (req.method === 'GET') {
      if (['/.well-known/oauth-protected-resource/mcp','/.well-known/oauth-protected-resource'].includes(path)) {
        return sendJson(res, 200, { resource, authorization_servers: [base], bearer_methods_supported: ['header'] });
      }
      if (path === '/.well-known/oauth-authorization-server') {
        return sendJson(res, 200, { issuer: base, authorization_endpoint: base + '/oauth/authorize',
          ...(this.dynamic && {registration_endpoint:base+'/oauth/register'}),
          token_endpoint: base + '/oauth/token', response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'] });
      }
      if (path === '/oauth/authorize') {
        const q = url.searchParams;
        const idClient = q.get('client_id') || '';
        const redirect = q.get('redirect_uri') || '';
        let c = this.clients.find(c => c.id === idClient && c.redirect === redirect);
        if (!c && this.dynamic && idClient.startsWith('local_')) {
          const row = await this.access.store.getOAuth(this.handle('client',idClient),false) as {name:string;redirects:string[]} | undefined;
          if (row?.redirects.includes(redirect) && loopback(redirect)) c = { id:idClient,name:row.name,redirect };
        }
        const hash = q.get('code_challenge') ?? '';
        if (!c || q.get('response_type') !== 'code' || q.get('resource') !== resource || q.get('scope') ||
            q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(hash)) return fail();
        const id = this.requests.issue({ client: c, state: q.get('state') ?? '', challenge: hash }, 300);
        res.writeHead(302, { location: base + '/ui?authorize=' + id, 'referrer-policy': 'no-referrer' });
        return res.end();
      }
    }
    if (path !== '/oauth/token' || req.method !== 'POST') return sendJson(res, 404, { error: 'not found' });
    if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return fail();
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 8192) return fail();
    }
    const q = new URLSearchParams(body);
    if (q.get('resource') !== resource || q.get('scope')) return fail('invalid_target');
    let grant: Grant | undefined;
    if (q.get('grant_type') === 'authorization_code') {
      const item = this.codes.get(q.get('code') ?? '', true);
      const verifier = q.get('code_verifier') ?? '';
      if (item && item.client.redirect === q.get('redirect_uri') && /^[\w.~\-]{43,128}$/.test(verifier)
          && item.challenge === challenge(verifier) && item.client.id === q.get('client_id')) {
        const parent = await this.access.activePrincipal(item.parent);
        if (!parent) return fail('invalid_grant');
        try {
          resolveGroup(parent, item.options.default_group, item.options.role === 'writer' ? 'write' : 'read');
          const record = await this.access.createOAuthGrant(parent, item.options);
          grant = { id: record.id, clientId: item.client.id, until: Date.parse(record.expires_at!) };
        } catch (err) {
          if (err instanceof Error && 'status' in err) return fail('invalid_grant');
          throw err;
        }
      }
    } else if (q.get('grant_type') === 'refresh_token') {
      const refresh = q.get('refresh_token') ?? '';
      grant = await this.access.store.getOAuth(this.handle('refresh',refresh),true) as Grant | undefined;
    }
    if (!grant || grant.clientId !== q.get('client_id') || grant.until <= Date.now() ||
        !(await this.access.activePrincipal(grant.id))) return fail('invalid_grant');
    const ttl = Math.min(900, Math.floor((grant.until - Date.now()) / 1000));
    if (ttl < 1) return fail('invalid_grant');
    return sendJson(res, 200, { token_type: 'Bearer', expires_in: ttl,
      access_token: await this.issue('access', grant, ttl),
      refresh_token: await this.issue('refresh', grant, Math.ceil((grant.until-Date.now())/1000)) });
  }

  async consent(p: Principal, body: unknown, res: ServerResponse) {
    const data = z.object({ request: z.string(), action: z.enum(['inspect','approve','deny']),
      group: accessShapes.token.default_group, role: accessShapes.token.role,
      reuse_source: accessShapes.token.reuse_source, source_label: accessShapes.token.source_label, model_label: accessShapes.token.model_label,
      read_sources: accessShapes.token.read_sources }).safeParse(body);
    if (!data.success || (!p.tokenId && !p.id.startsWith('tok_')) || p.readSources) return sendJson(res, 403, { error: 'A signed-in account is required' });
    const input = data.data;
    const item = this.requests.get(input.request);
    if (!item) return sendJson(res, 400, { error: 'Expired request. Reconnect from the client.' });
    if (input.action === 'inspect') return sendJson(res, 200, { name: item.client.name, redirect: item.client.redirect,
      registered_locally:item.client.id.startsWith('local_') });
    const target = new URL(item.client.redirect);
    if (item.state) target.searchParams.set('state', item.state);
    target.searchParams.set('iss', this.issuer);
    if (input.action === 'deny') {
      this.requests.get(input.request, true);
      target.searchParams.set('error', 'access_denied');
    }
    else {
      const group = input.group;
      if (!group || !group.trim() || !input.source_label || (input.read_sources && input.role === 'writer')) {
        return sendJson(res, 400, { error: 'Select one project, source and compatible role' });
      }
      resolveGroup(p, group, input.role === 'writer' ? 'write' : 'read');
      this.requests.get(input.request, true);
      // A cancelled request or failed PKCE exchange must not create a credential.
      target.searchParams.set('code', this.codes.issue({ ...item, parent: p.id, options: {
        name: 'OAuth · ' + item.client.name, groups: [group], default_group: group, role: input.role ?? 'reader',
        reuse_source: input.reuse_source, source_label: input.source_label, model_label: input.model_label, read_sources: input.read_sources, expires_days: 7,
      } }, 60));
    }
    return sendJson(res, 200, { redirect: target.href });
  }
}
