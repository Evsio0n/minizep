/**
 * The HTTP server as a factory: MCP (Streamable HTTP) on /mcp, the REST API
 * on /v1/*, an unauthenticated liveness probe on /health and, when enabled,
 * the web UI on /ui (see ui.ts), all sharing one Minizep instance, job queue
 * and persistence.
 *
 * `http.ts` is the CLI around this; tests start it in-process on an ephemeral
 * port with fake providers.
 */
import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';

import type { Minizep } from '../index.js';
import { JobQueue } from '../jobs/queue.js';
import { MemoryAccessStore, type AccessStore } from '../store/access-store.js';
import { AccessControl, accessShapes } from './access.js';
import { ZitadelLogin } from './oidc.js';
import { McpOAuth } from './oauth.js';
import { bearerSecret, bindGroup, permits, isAnonymous, type Principal } from './auth.js';
import { bindOnce, listenWithRetry, parseHosts, type RetryOptions, type RetryingListen } from './listen.js';
import { createRestHandler, parse, readJsonBody, sendJson } from './rest.js';
import { shapes, MemoryService, type SnapshotWriter } from './service.js';
import { SessionRegistry } from './sessions.js';
import { registerTools, SERVER_INFO, serverOptionsFor } from './tools.js';
import {
  LoginThrottle,
  SESSION_COOKIE,
  clientAddress,
  readCookie,
  sendUiPage,
  sessionCookie,
  uiPrincipal,
  uiRefusal,
  viaHttps,
  type UiOptions,
} from './ui.js';

export interface HttpAppOptions {
  zep: Minizep;
  /** token -> permitted groups, first = default (see auth.parseTokens) */
  tokens: Map<string, string[]>;
  /** users, grants and tokens (default: in memory, gone at exit) */
  access?: AccessStore;
  /** with no token configured and no user, serve everyone as one trusted user (local development only) */
  allowAnonymous?: boolean;
  /** serve the web UI on /ui: with a login, or without one for fixed groups (see ui.ts) */
  ui?: UiOptions;
  oauth?: unknown;
  oidc?: unknown;
  sourceViews?: boolean;
  jobs?: JobQueue;
  persistence?: SnapshotWriter;
  llmLabel?: string;
  storeLabel?: string;
  /** MCP sessions idle longer than this are closed (default 30 min) */
  sessionTtlMs?: number;
  /** at most this many MCP sessions; the longest idle is evicted for a new one (default 256) */
  maxSessions?: number;
  /** how long close() waits for queued ingestion (default 120 s) */
  drainTimeoutMs?: number;
  /** every this many ms, failed episodes are retried in the background (default 600000; 0 = never) */
  retryIntervalMs?: number;
  /** the background retry gives an episode up after this many attempts (default 3) */
  retryMax?: number;
  /** backoff for listen addresses that do not exist yet */
  listenRetry?: Omit<RetryOptions, 'onRetry'>;
  log?: (...args: unknown[]) => void;
}

interface McpSession {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  /** who the tools act for: refreshed from every request's authentication */
  principal: Principal;
  /** the group bound at initialize, which the instructions name: kept for every later request (see inSession) */
  boundGroup?: string;
  close(): Promise<void>;
}

export interface HttpApp {
  /** the request listener (usable with any node:http server) */
  handler: (req: IncomingMessage, res: ServerResponse) => void;
  service: MemoryService;
  access: AccessControl;
  jobs: JobQueue;
  sessions: SessionRegistry<McpSession>;
  /**
   * Re-enqueue episodes a previous process left pending and start the
   * background retry of failed ones (first call only), then listen on every
   * host. Resolves with the addresses bound now; a host whose address does not
   * exist yet keeps being retried in the background. Rejects on any other bind
   * error.
   */
  listen(hosts: string | string[], port: number): Promise<AddressInfo[]>;
  /** the addresses currently listening */
  addresses(): AddressInfo[];
  /**
   * Stop the background retry and listening, close MCP sessions, wait for
   * queued ingestion (bounded) and flush persistence. Resolves false when the
   * drain timed out: those episodes stay pending and are recovered at the next
   * start.
   */
  close(opts?: { drainTimeoutMs?: number }): Promise<boolean>;
}

/** A JSON-RPC error body, which is what MCP clients expect from /mcp. */
const rpcError = (message: string, code = -32000) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

export function createHttpApp(opts: HttpAppOptions): HttpApp {
  const log = opts.log ?? (() => undefined);
  const jobs = opts.jobs ?? new JobQueue();
  const store = opts.access ?? new MemoryAccessStore();
  const service = new MemoryService({
    searchSettings: store,
    audit: event => log('memory audit',JSON.stringify(event)),
    sourceViews: opts.sourceViews,
    projects: () => access.store.projects(),
    refreshOwner: id => access.activePrincipal(id),
    zep: opts.zep,
    jobs,
    persistence: opts.persistence,
    llmLabel: opts.llmLabel,
    storeLabel: opts.storeLabel,
    retryMax: opts.retryMax,
    retryIntervalMs: opts.retryIntervalMs ?? 600_000,
  });
  const access = new AccessControl({
    listGroups: () => opts.zep.store.listGroups?.() ?? Promise.reject(new Error("group listing unavailable")),
    store,
    tokens: opts.tokens,
    allowAnonymous: opts.allowAnonymous,
    log,
  });
  opts.zep.ingest.authorizeWriter = async episode => {
    const writer = episode.writer;
    if (!writer) return true;
    const current = await access.activePrincipal(writer.credential_id);
    return !!current && current.writer?.source_id === writer.source_id && permits(current, episode.groupId, 'write');
  };
  if (opts.oauth && (!opts.ui || opts.ui.groups || opts.allowAnonymous)) throw new Error('OAuth requires UI login and authenticated MCP');
  if (opts.oidc && (!opts.ui || opts.ui.groups || opts.allowAnonymous)) throw new Error('OIDC requires authenticated UI');
  const oidc = opts.oidc ? new ZitadelLogin(opts.oidc, access) : undefined;
  const oauth = opts.oauth ? new McpOAuth(opts.oauth, access) : undefined;
  const sessions = new SessionRegistry<McpSession>({ ttlMs: opts.sessionTtlMs, maxSessions: opts.maxSessions });
  sessions.startSweeping();
  const rest = createRestHandler({
    service,
    access,
    sessionsOf: (p) => sessions.countFor(p.id),
    log,
  });

  const ui: UiState | undefined = opts.ui && {
    principal: opts.ui.groups && uiPrincipal(opts.ui.groups),
    hosts: new Set(opts.ui.hosts ?? []),
    sessionMs: (opts.ui.sessionDays ?? 30) * 86_400_000,
    throttle: new LoginThrottle(),
  };

  const servers: Server[] = [];
  const retries: RetryingListen[] = [];
  let recovered = false;
  let closing: Promise<boolean> | undefined;
  let stopRetrying: () => void = () => undefined;

  /** A new MCP server + transport acting for `principal`; registered once initialised. */
  async function openSession(principal: Principal, onReady: () => void): Promise<McpSession> {
    const server = new McpServer(SERVER_INFO, serverOptionsFor(principal, service.sourceViews));
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.add(id, principal.id, session);
        onReady();
      },
    });
    const session: McpSession = {
      server,
      transport,
      principal,
      ...(principal.boundGroup !== undefined ? { boundGroup: principal.boundGroup } : {}),
      close: () => server.close(),
    };
    registerTools(server, { service, principal: () => session.principal });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    return session;
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse, principal: Principal): Promise<void> {
    let body: unknown;
    if (req.method === 'POST') {
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = (err as { status?: number }).status ?? 400;
        const tooLarge = status === 413;
        return sendJson(res, status, rpcError((err as Error).message, tooLarge ? -32600 : -32700), tooLarge ? { connection: 'close' } : {});
      }
    }

    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string' && sessionId) {
      // a GET is the client's standing SSE stream: it does not keep the session alive
      const found = sessions.acquire(sessionId, principal.id, req.method !== 'GET');
      // 404 tells a client to start a new session; 403: someone else's session
      if (!found.ok) return sendJson(res, found.status, rpcError(found.error, found.status === 404 ? -32001 : -32000));
      // the same token, but its grants may have changed since the session began
      const caller = inSession(principal, found.handle.boundGroup);
      if (!caller.ok) {
        found.release();
        return sendJson(res, caller.status, rpcError(caller.error));
      }
      found.handle.principal = caller.principal;
      res.on('close', found.release);
      await found.handle.transport.handleRequest(req, res, body);
      return;
    }

    const initialize = Array.isArray(body) ? body.some((m) => isInitializeRequest(m)) : isInitializeRequest(body);
    if (req.method !== 'POST' || !initialize) {
      return sendJson(res, 400, rpcError('Bad Request: mcp-session-id header is required'));
    }
    if (!sessions.reserve()) return sendJson(res, 503, rpcError('too many sessions, try again later'));
    let registered = false;
    try {
      const session = await openSession(principal, () => {
        registered = true;
      });
      await session.transport.handleRequest(req, res, body);
      if (!registered) await session.close();
    } finally {
      if (!registered) sessions.unreserve();
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // the Host header is client-controlled; only the path matters here
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (oauth && (url.pathname.startsWith('/oauth/') || url.pathname.startsWith('/.well-known/oauth-'))) {
      await oauth.route(req, res, url);
      return;
    }
    if (url.pathname === '/health') {
      // liveness only: server details are for authenticated callers (/v1/status)
      return sendJson(res, 200, { ok: true });
    }
    if (ui && (url.pathname === '/' || url.pathname === '/ui' || url.pathname.startsWith('/ui/'))) {
      return handleUi(req, res, url, ui);
    }
    const isMcp = url.pathname === '/mcp';
    const isRest = url.pathname === '/v1' || url.pathname.startsWith('/v1/');
    if (!isMcp && !isRest) return sendJson(res, 404, { error: 'not found' });

    const key = bearerSecret(req.headers.authorization);
    const auth = isMcp && oauth && key?.startsWith('mzo_')
      ? await oauth.authenticate(key) : await access.authenticate(req.headers.authorization);
    if (auth.ok && isAnonymous(auth.principal) && !fromLocalClient(req)) {
      // anonymous (development) mode: without a token a browser page could
      // write into the graph cross-site, or read it via DNS rebinding
      return sendJson(res, 403, { error: 'anonymous mode only serves local, non-browser clients' });
    }
    if (!auth.ok) {
      return sendJson(res, auth.status, { error: auth.error }, auth.status === 401 ? { 'www-authenticate': isMcp && oauth ? oauth.www : 'Bearer' } : {});
    }
    if (closing) return sendJson(res, 503, { error: 'server is shutting down' });
    // bind the connection to a project's group (auth.bindGroup): /mcp?group=, else the
    // X-Minizep-Group header (clients that cannot change the URL, and REST); an MCP
    // session keeps the binding of its initialize (see inSession)
    const header = req.headers['x-minizep-group'];
    const group = (isMcp ? url.searchParams.get('group') : null) ?? (typeof header === 'string' ? header : null);
    let principal = auth.principal;
    if (group !== null) {
      const bound = bindGroup(principal, group);
      const error = `group "${group}" not permitted for this token`;
      if (!bound) return sendJson(res, 403, isMcp ? rpcError(error) : { error });
      principal = bound;
    }
    if (isRest) return rest(req, res, url, principal);
    return handleMcp(req, res, principal);
  }

  /**
   * The UI page and its API. uiRefusal() keeps every UI request to its own
   * page on an allowed Host; the API then acts as the logged-in token, or as
   * the fixed principal of the UI without login.
   */
  async function handleUi(req: IncomingMessage, res: ServerResponse, url: URL, ui: UiState): Promise<void> {
    const refused = uiRefusal(req, ui.hosts);
    if (refused) return sendJson(res, 403, { error: refused });
    const path = url.pathname;
    if (oidc && ['/ui/oidc/start','/ui/oidc/callback','/ui/api/oidc'].includes(path))
      return oidc.route(req, res, url);
    if (path === '/ui/api/oidc') return sendJson(res, 200, {enabled:false});
    if (path === '/ui/api' || path.startsWith('/ui/api/')) {
      if (closing) return sendJson(res, 503, { error: 'server is shutting down' });
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('cache-control', 'no-store');
      if (path === '/ui/api/v1' || path.startsWith('/ui/api/v1/')) {
        const principal = ui.principal ?? (await access.sessionPrincipal(readCookie(req, SESSION_COOKIE)));
        if (!principal) return sendJson(res, 401, { error: 'login required' });
        return rest(req, res, new URL(path.slice('/ui/api'.length) + url.search, 'http://localhost'), principal);
      }
      return handleUiSession(req, res, path, ui).catch((err) => {
        const status = (err as { status?: unknown }).status;
        if (typeof status !== 'number') throw err;
        sendJson(res, status, { error: (err as Error).message });
      });
    }
    // The page lives at /ui, so the relative "ui/api/v1" it calls resolves to
    // /ui/api/v1 (also behind a path prefix). "/" and "/ui/" lead there.
    const target = path === '/ui' ? 'page' : path === '/' ? 'ui' : path === '/ui/' ? '../ui' : undefined;
    if (!target) return sendJson(res, 404, { error: 'not found' });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'method not allowed (use GET)' }, { allow: 'GET, HEAD' });
    }
    if (target === 'page') return sendUiPage(req, res);
    res.writeHead(302, { location: target + url.search, 'cache-control': 'no-cache', 'content-length': '0' });
    res.end();
  }

  /**
   * /ui/api/login, /logout and /me. Without login (MINIZEP_UI_GROUPS) /me
   * answers the fixed principal and there is nothing to log in to.
   */
  async function handleUiSession(req: IncomingMessage, res: ServerResponse, path: string, ui: UiState): Promise<void> {
    if (path === '/ui/api/transfer' && req.method==='POST') {
      const p=await access.sessionPrincipal(readCookie(req,SESSION_COOKIE));
      if(!p) return sendJson(res,401,{error:'login required'});
      if(!req.headers.origin) return sendJson(res,403,{error:'browser login required'});
      const body=await readJsonBody(req) as Record<string,unknown>;
      if(body?.action==='preview') return sendJson(res,200,await service.previewMove(p,parse(shapes.move,body)));
      if(body?.action==='execute') return sendJson(res,200,await service.executeMove(p,parse(shapes.executeMove,body)));
      return sendJson(res,400,{error:'invalid transfer action'});
    }
    if (path === '/ui/api/deletion' && req.method === 'POST') {
      const p = await access.sessionPrincipal(readCookie(req, SESSION_COOKIE));
      if (!p || !req.headers.origin) return sendJson(res, 403, { error: 'browser login required' });
      const body = await readJsonBody(req) as Record<string, unknown>;
      if (body?.action === 'preview') return sendJson(res, 200, await service.previewDeletion(p, parse(shapes.previewDeletion, body)));
      const { preview_id } = parse(shapes.confirmDeletion, body);
      const review = await service.reviewDeletion(p, preview_id, typeof body.approval === 'string' ? body.approval : undefined);
      if (body.action === 'execute') return sendJson(res, 200, await service.confirmDeletion(p, preview_id));
      return sendJson(res, 200, review);
    }
    if (oauth && path === '/ui/api/oauth' && req.method === 'POST') {
      const p = await access.sessionPrincipal(readCookie(req, SESSION_COOKIE));
      if (!p || req.headers.origin !== oauth.issuer) return sendJson(res, 403, { error: 'login and same origin required' });
      return oauth.consent(p, await readJsonBody(req), res);
    }
    const method = path === '/ui/api/me' ? 'GET' : path === '/ui/api/login' || path === '/ui/api/logout' ? 'POST' : undefined;
    if (!method) return sendJson(res, 404, { error: 'not found' });
    if (req.method !== method) return sendJson(res, 405, { error: `method not allowed (use ${method})` }, { allow: method });
    const sid = readCookie(req, SESSION_COOKIE);
    if (path === '/ui/api/me') {
      const principal = ui.principal ?? (await access.sessionPrincipal(sid));
      if (!principal) return sendJson(res, 401, { error: 'login required' });
      return sendJson(res, 200, { ...await access.me(principal), ...(service.sourceViews && {source_views: true}) });
    }
    if (ui.principal) return sendJson(res, 404, { error: 'this UI has no login (MINIZEP_UI_GROUPS)' });
    if (path === '/ui/api/logout') {
      await access.logout(sid);
      return sendJson(res, 200, { ok: true }, { 'set-cookie': sessionCookie('', 0, viaHttps(req)) });
    }

    const address = clientAddress(req);
    const wait = ui.throttle.blockedFor(address);
    if (wait > 0) {
      return sendJson(res, 429, { error: 'too many failed logins: try again later' }, { 'retry-after': String(Math.ceil(wait / 1000)) });
    }
    const { token } = parse(accessShapes.login, await readJsonBody(req));
    const login = await access.login(token, ui.sessionMs);
    if (!login) {
      ui.throttle.fail(address);
      return sendJson(res, 403, { error: 'invalid token' });
    }
    const body = { me: { ...await access.me(login.principal), ...(service.sourceViews && {source_views: true}) }, expires_at: login.expiresAt.toISOString() };
    return sendJson(res, 200, body, { 'set-cookie': sessionCookie(login.sid, Math.floor(ui.sessionMs / 1000), viaHttps(req)) });
  }

  /** No Origin header (not a browser page) and a loopback Host. */
  function fromLocalClient(req: IncomingMessage): boolean {
    if (req.headers.origin !== undefined) return false;
    const host = (req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
  }

  const handler = (req: IncomingMessage, res: ServerResponse) => {
    route(req, res).catch((err) => {
      log(`${req.method} ${req.url?.split('?')[0]} failed:`, (err as Error)?.stack ?? err);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    });
  };

  const addresses = () =>
    servers.filter((s) => s.listening).map((s) => s.address() as AddressInfo);

  async function listen(hostsArg: string | string[], port: number): Promise<AddressInfo[]> {
    if (!recovered) {
      recovered = true;
      const n = await service.recoverPending();
      if (n) log(`re-enqueued ${n} pending episode(s) from a previous run`);
      stopRetrying = service.retryEvery(opts.retryIntervalMs ?? 600_000, log);
    }
    const hosts = Array.isArray(hostsArg) ? hostsArg : parseHosts(hostsArg);
    const bound: AddressInfo[] = [];
    for (const host of hosts) {
      const server = createServer(handler);
      servers.push(server);
      const attempt = listenWithRetry(() => bindOnce(server, port, host), {
        ...opts.listenRetry,
        onRetry: (err, delay) => log(`${host}:${port} is not available yet (${err.code}); retrying in ${delay}ms`),
      });
      retries.push(attempt);
      const addr = await attempt.first;
      if (addr) {
        bound.push(addr);
        log(`listening on ${describe(addr, !!ui)}`);
      } else {
        attempt.bound.then(
          (a) => log(`listening on ${describe(a, !!ui)}`),
          () => undefined,
        );
      }
    }
    return bound;
  }

  function close(closeOpts: { drainTimeoutMs?: number } = {}): Promise<boolean> {
    closing ??= (async () => {
      stopRetrying();
      for (const r of retries) r.cancel();
      const stopped = servers.map(
        (s) =>
          new Promise<void>((resolve) => {
            if (!s.listening) return resolve();
            s.close(() => resolve());
            s.closeIdleConnections();
          }),
      );
      await sessions.closeAll();
      const drained = await service.shutdown(closeOpts.drainTimeoutMs ?? opts.drainTimeoutMs ?? 120_000);
      for (const s of servers) s.closeAllConnections();
      await Promise.all(stopped);
      return drained;
    })();
    return closing;
  }

  return { handler, service, access, jobs, sessions, listen, addresses, close };
}

interface UiState {
  /** the fixed caller of the UI without login; undefined: visitors log in */
  principal?: Principal;
  hosts: ReadonlySet<string>;
  sessionMs: number;
  throttle: LoginThrottle;
}

/**
 * The caller of a request in an MCP session bound (or not) at initialize. The
 * binding is the session's, as its instructions say: a request without one
 * keeps it (403 once the token may no longer read the group), and one naming
 * another group is refused, never switched to silently.
 */
function inSession(
  p: Principal,
  bound: string | undefined,
): { ok: true; principal: Principal } | { ok: false; status: number; error: string } {
  if (p.boundGroup === bound) return { ok: true, principal: p };
  if (p.boundGroup === undefined) {
    const kept = bindGroup(p, bound!);
    if (kept) return { ok: true, principal: kept };
    return { ok: false, status: 403, error: `group "${bound}" not permitted for this token` };
  }
  const session = bound === undefined ? 'is not bound to a group' : `is bound to group "${bound}"`;
  return { ok: false, status: 400, error: `this session ${session}: start a new session to bind group "${p.boundGroup}"` };
}

function describe(a: AddressInfo, ui: boolean): string {
  const host = a.family === 'IPv6' ? `[${a.address}]` : a.address;
  return `http://${host}:${a.port} (mcp: /mcp, rest: /v1, health: /health${ui ? ', ui: /ui' : ''})`;
}
