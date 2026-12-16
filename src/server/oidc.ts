import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { sha256 } from '../store/access-store.js';
import type { AccessControl } from './access.js';
import { readCookie, sessionCookie, viaHttps } from './ui.js';
import { sendJson } from './rest.js';

const origin = z.string().url().refine(s => s.startsWith('https://') && new URL(s).origin === s);
const config = z.object({
  issuer: origin, origin, clientId: z.string().min(1),
  signup: z.object({ anchor: z.string().min(1), organization: z.string().min(1) }).strict().optional(),
  // subject -> explicit local account and revocable login credential. No email matching.
  bindings: z.record(z.string().min(1), z.object({ user: z.string().min(1), tokenId: z.string().min(1) })),
}).strict();
const random = () => randomBytes(32).toString('base64url');
const cookie = '__Host-mz_oidc';
const binding = (value: string) => cookie + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=' + (value ? 300 : 0);
interface Flow { browser: string; nonce: string; verifier: string; expires: number; next: string }

/** ZITADEL is upstream of the UI. MCP OAuth clients still require separate consent. */
export class ZitadelLogin {
  private readonly options;
  private readonly keys;
  private readonly flows = new Map<string, Flow>();
  constructor(options: unknown, private readonly access: AccessControl) {
    this.options = config.parse(options);
    const {signup,bindings}=this.options;
    if (signup && (!access.store.persistent && process.env.NODE_ENV==='production' ||
        !Object.hasOwn(bindings,signup.anchor))) throw new Error('OIDC signup requires a trusted binding and persistent storage');
    this.keys = createRemoteJWKSet(new URL('/oauth/v2/keys', this.options.issuer));
  }

  async route(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { issuer, origin, clientId, bindings, signup } = this.options;
    const redirect_uri = origin + '/ui/oidc/callback';
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    const enabled = viaHttps(req) && 'https://' + req.headers.host === origin;
    if (url.pathname === '/ui/api/oidc' && req.method === 'GET') return sendJson(res, 200, {enabled});
    if (!enabled || req.method !== 'GET') return sendJson(res, 403, { error: 'HTTPS login required' });
    const q = url.searchParams;
    if (url.pathname === '/ui/oidc/start') {
      for (const [s,f] of this.flows) if (f.expires <= Date.now()) this.flows.delete(s);
      if (this.flows.size >= 512) return sendJson(res, 429, {error:'login busy'});
      const state = random(), browser = random(), nonce = random(), verifier = random();
      const request = q.get('authorize') ?? '';
      const next = /^[A-Za-z0-9_-]{1,256}$/.test(request) ? '/ui?authorize=' + request : '/ui';
      this.flows.set(state, {browser, nonce, verifier, expires: Date.now()+300000, next});
      const params = new URLSearchParams({client_id: clientId, redirect_uri, state, nonce, scope:signup?'openid urn:zitadel:iam:user:resourceowner':'openid',
        response_type:'code', code_challenge_method:'S256',
        code_challenge:createHash('sha256').update(verifier).digest('base64url')});
      res.writeHead(302, {location: issuer + '/oauth/v2/authorize?' + params, 'set-cookie': binding(browser)});
      return void res.end();
    }
    const state = q.get('state') ?? '', code = q.get('code');
    const flow = this.flows.get(state);
    if (!flow || flow.browser !== readCookie(req,cookie) || flow.expires <= Date.now())
      return sendJson(res, 400, {error:'Invalid or expired login. Return to /ui to retry.'});
    this.flows.delete(state);
    res.setHeader('set-cookie', binding(''));
    try {
      if (!code || q.has('error') || q.getAll('code').length !== 1 || q.getAll('state').length !== 1 ||
          (q.has('iss') && q.get('iss') !== issuer)) throw new Error();
      const response = await fetch(issuer + '/oauth/v2/token', {method:'POST', redirect:'error',
        signal:AbortSignal.timeout(10000), body:new URLSearchParams({grant_type:'authorization_code',
          code, client_id:clientId, code_verifier:flow.verifier, redirect_uri})});
      if (!response.ok) throw new Error();
      const {id_token,access_token} = await response.json() as {id_token:string;access_token?:string};
      const {payload} = await jwtVerify(id_token, this.keys, {issuer, audience:clientId, algorithms:['RS256'],
        requiredClaims:['sub','exp','iat','nonce'], maxTokenAge:'5m', clockTolerance:5});
      if (payload.nonce !== flow.nonce || typeof payload.sub !== 'string' ||
          ((payload.azp !== undefined || (Array.isArray(payload.aud) && payload.aud.length > 1)) && payload.azp !== clientId))
        throw new Error();
      const sub=payload.sub;
      if (!sub || sub.length>255) throw new Error();
      const key=sha256(JSON.stringify([issuer,sub]));
      const fixed=Object.hasOwn(bindings,sub) ? bindings[sub] : undefined;
      const store=this.access.store;
      let account=(await store.identities(key))[0];
      if (fixed) {
        if (!account) {
          await store.bindIdentity(key,fixed.user,fixed.tokenId);
          account=(await store.identities(key))[0];
        }
        if (account?.user!==fixed.user || account.tokenId!==fixed.tokenId) throw new Error();
      }
      if (signup && (!fixed || sub===signup.anchor)) {
        const claim='urn:zitadel:iam:user:resourceowner:';
        let claims=payload;
        if (!claims[claim+'id'] && access_token) {
          const info=await fetch(issuer+'/oidc/v1/userinfo',{redirect:'error',signal:AbortSignal.timeout(8000),
            headers:{authorization:'Bearer '+access_token}});
          if (!info.ok) throw new Error();
          claims=await info.json() as typeof payload;
          if (claims.sub!==sub) throw new Error();
        }
        const org=claims[claim+'id'];
        if (typeof org!=='string' || !org) throw new Error();
        const anchor=sub===signup.anchor && fixed && !account?.paused &&
          (await this.access.activePrincipal(fixed.tokenId))?.admin;
        const pin=anchor && claims[claim+'name']===signup.organization ? org : undefined;
        const allowed=await store.organization(sha256(JSON.stringify([issuer,signup.anchor,signup.organization])),pin);
        if (allowed!==org) {
          res.writeHead(303,{location:'/ui?oidc=organization'});
          return void res.end();
        }
        if (!account) account=await this.access.autoAccount(key);
      }
      if (account && !account.paused && (fixed || signup)) {
        const p = await this.access.activePrincipal(account.tokenId);
        if (p && p.user === account.user && p.tokenId === account.tokenId && !p.restriction) {
          await this.access.record(account.user,'login',account.user,'ZITADEL');
          const sid = random(), seconds = 12*3600;
          await this.access.store.createUiSession(sha256(sid),account.tokenId,new Date(Date.now()+seconds*1000));
          res.writeHead(303, {location: flow.next, 'set-cookie':[binding(''),sessionCookie(sid,seconds,true)]});
          return void res.end();
        }
      }
      res.writeHead(303,{location:'/ui?oidc=unlinked'});
    } catch {
      res.writeHead(303,{location:'/ui?oidc=failed'});
    }
    res.end();
  }
}
