/** Standalone review surface. No MCP transport, jobs, migrations or provider requests. */
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Minizep } from '../index.js';
import { JobQueue } from '../jobs/queue.js';
import { sha256, type AccessStore } from '../store/access-store.js';
import type { GraphStore } from '../store/memory-store.js';
import { AccessControl, accessShapes } from './access.js';
import { effectiveGrants, type Principal } from './auth.js';
import { MemoryService } from './service.js';
import { createRestHandler, parse, readJsonBody, sendJson } from './rest.js';
import { LoginThrottle, readCookie, sendUiPage, uiRefusal } from './ui.js';

const base = '/review/ui';
const cookie = 'mz_review';
const ttl = 3600;
const allowed = /^\/v1\/(?:groups|status|stats|graph|quality|facts|entities(?:\/[^/]+(?:\/facts)?)?|episodes(?:\/[^/]+)?)$/;

export function createReader(store: GraphStore, accounts: AccessStore, tokens: Map<string,string[]>) {
  const access = new AccessControl({ store: accounts, tokens });
  const zep = new Minizep({store, embedder:{ async embed() { throw new Error('keyword search only'); } }});
  const service = new MemoryService({ zep, jobs:new JobQueue(), storeLabel:'read-only', llmLabel:'disabled' });
  const rest = createRestHandler({ service, access });
  const throttle = new LoginThrottle();
  const sessions = new Map<string,{id:string; until:number}>();
  async function resolve(id: string): Promise<Principal | undefined> {
    const p = await access.activePrincipal(id);
    if (!p) return;
    return {...p, admin:false, restriction:{...p.restriction, role:'reader'}};
  }
  async function identity(p:Principal) {
    const me = await access.me(p);
    return {...me, grants:effectiveGrants(p), preview:true, source_views:!p.readSources,
      token:me.token && {...me.token,role:'reader'}};
  }
  return async (req:IncomingMessage,res:ServerResponse) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Referrer-Policy','no-referrer');
    const reject = (code:number, error:string) => sendJson(res, code,{error});
    try {
      if(uiRefusal(req,new Set())) return reject(403,'invalid origin');
      const url = new URL(req.url ?? '/', 'http://localhost');
      if(url.pathname==='/' && req.method==='GET') {
        res.writeHead(302,{location:base});res.end();return;
      }
      if(url.pathname===base && req.method==='GET') return await sendUiPage(req,res);
      if(!url.pathname.startsWith(base+'/api/')) return reject(404,'not found');
      const path = url.pathname.slice((base+'/api').length);
      const hash = sha256(readCookie(req,cookie) ?? '');
      const now=Date.now();
      for (const [key,row] of sessions) if(row.until<=now) sessions.delete(key);
      const setCookie = (value:string, seconds:number) =>
        res.setHeader('Set-Cookie',cookie+'='+value+'; Path='+base+'; HttpOnly; SameSite=Strict; Max-Age='+seconds);
      if (path==='/logout' && req.method==='POST') {
        sessions.delete(hash);setCookie('',0);return sendJson(res,200,{ok:true});
      }
      if (path==='/login' && req.method==='POST') {
        const address=req.socket.remoteAddress ?? '';
        if(throttle.blockedFor(address)) return reject(429,'too many login attempts');
        const {token}=parse(accessShapes.login,await readJsonBody(req,4096));
        const actor=await access.principalFor(token);
        const p=actor && await resolve(actor.id);
        if(!p){throttle.fail(address);return reject(403,'invalid token');}
        if(sessions.size>=512) return reject(503,'session capacity reached');
        const sid=randomBytes(32).toString('base64url');
        sessions.delete(hash);
        sessions.set(sha256(sid),{id:p.id,until:now+ttl*1000});
        setCookie(sid,ttl);
        return sendJson(res,200,{me:await identity(p)});
      }
      const session=sessions.get(hash);
      const p=session && await resolve(session.id);
      if(!p) return reject(401,'login required');
      if(path==='/me' && req.method==='GET') return sendJson(res,200,await identity(p));
      if(!(req.method==='GET' && allowed.test(path)) && !(req.method==='POST' && path==='/v1/search'))
        return reject(403,'read-only preview');
      // The legacy database has no source binding. Do not run any re-extraction.
      await rest(req,res,new URL(path+url.search,'http://localhost'),p);
    } catch(err) {
      const status=(err as {status?:number}).status;
      reject(status ?? 503,status ? 'invalid request':'read-only preview unavailable');
    }
  };
}
