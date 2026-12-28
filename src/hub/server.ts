import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { audit } from '../audit.js';
import { log } from '../log.js';
import { LocalHistory } from '../history/local.js';
import { clampLimit, validateEvent, type HistoryEvent, type HistoryQuery } from '../history/types.js';
import type tls from 'node:tls';
import { LeaseStore } from './leases.js';
import { certInfo, normSerial, Pki } from './pki.js';
import { Inbox } from './inbox.js';
import { RateLimiter } from './ratelimit.js';
import { cleanRosterBot, Roster } from './roster.js';
import { FileState, MemoryState, StateLockTimeout, type HubState } from './state.js';
import { scopeAllows, TokenStore, type TokenRec } from './tokens.js';

export interface HubOpts {
  dir: string;
  host?: string;
  port: number;
  retentionDays?: number;
  maxPerChat?: number;
  /** Max request body (bytes). */
  maxBody?: number;
  /** Requests per minute per token (default 600; 0 = no limit). Bursts up to `rateBurst`. */
  ratePerMinute?: number;
  rateBurst?: number;
  /** Failed authentications per minute per client IP before 429 (default 30). */
  authFailPerMinute?: number;
  /**
   * Serve HTTPS directly with this PEM certificate chain and key. With `ca`, every client
   * must also present a certificate signed by it (mutual TLS); serials revoked in
   * `revocations` (default <dir>/pki/index.json, see src/hub/pki.ts) are refused.
   * The files are re-read when they change and on SIGHUP.
   */
  tls?: { cert: string; key: string; ca?: string; revocations?: string };
  /**
   * Keep rate-limit buckets, node last-seen, leases and the roster in locked files under
   * <dir>/state so several hub processes on one data directory share them (default true).
   * false: per-process memory (one hub process only).
   */
  sharedState?: boolean;
  /** Poll interval for credential / certificate files (ms, default 2000; 0 = only SIGHUP). */
  watchMs?: number;
  now?: () => number;
}

/** What the hub knows about one node (= one token), for the status page. */
export interface NodeSeen {
  lastSeen: number;
  ip?: string;
  requests: number;
  cert?: { cn: string; serial: string; notAfter: number };
}

const NODE_WRITE_MS = 15_000;

const MAX_EVENTS = 1000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    msg: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(msg);
  }
}

const tooMany = (retryAfter: number, what: string) => new HttpError(429, `rate limited (${what}); retry after ${retryAfter}s`, { 'retry-after': String(retryAfter) });

function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function intParam(u: URLSearchParams, k: string): number | undefined {
  const v = u.get(k);
  if (v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw new HttpError(400, `bad ${k}`);
  return n;
}

/**
 * Central context hub: stores history for many tgmux daemons.
 *
 *   GET  /healthz                         no auth
 *   POST /v1/events   {events:[...]}      write scope; idempotent by key+rev
 *   GET  /v1/history  ?chat=&bot=&thread=&session=&since=&until=&q=&reply_to=&msg=&limit=
 *                                          (without bot: every bot the token may read)
 *   GET  /v1/search   ?q=&bot=&chat=&reply_to=&limit=   (full-text, across chats the token may read)
 *   POST /v1/bots     {machine, bots:[{id,name,username,agent,capabilities,description}]}   write scope
 *   GET  /v1/bots                          bot roster of every daemon (read scope)
 *   POST /v1/lease    {name, holder, ttlSeconds}   primary/standby lease for a bot (write scope)
 *   POST /v1/lease/release {name, holder}
 *   POST /v1/handoff  {from, fromLabel, to, chatId, threadId?, text}   leave a hand-off for a bot elsewhere (write scope)
 *   POST /v1/inbox    {bots:[id], ack:[id], waitMs}   pick up hand-offs; waits up to 25 s (write scope)
 *   GET  /v1/status                        nodes, last seen, rate-limit use, certificates, leases
 *                                          (admin tokens see every node; others only their own)
 *
 * Every authenticated request is rate limited per token (429 + Retry-After); failed
 * authentications are rate limited per client IP. Plain HTTP by default (bind to
 * 127.0.0.1); `tls` serves HTTPS directly (with `tls.ca`: mutual TLS), or put a TLS
 * reverse proxy in front. Several hub processes may share one data directory: rate
 * limits, leases, node last-seen and the roster are in locked files (src/hub/state.ts).
 */
export interface HubHandle {
  server: http.Server;
  store: LocalHistory;
  tokens: TokenStore;
  roster: Roster;
  leases: LeaseStore;
  state: HubState;
  /** Re-read tokens, revocations and TLS files (SIGHUP does this). */
  reload: () => void;
  /** The /v1/status document as an admin token sees it. */
  status: () => unknown;
}

export function createHubServer(o: HubOpts): HubHandle {
  const now = o.now ?? Date.now;
  const store = new LocalHistory(path.join(o.dir, 'history'));
  const tokens = new TokenStore(o.dir);
  // Shared state: buckets, nodes, leases in <dir>/state; the roster keeps its old file <dir>/bots.json.
  const state: HubState = o.sharedState === false ? new MemoryState() : new FileState(path.join(o.dir, 'state'));
  const roster = new Roster(o.dir, o.now, o.sharedState === false ? new MemoryState() : new FileState(o.dir));
  const leases = new LeaseStore(state, now);
  const inbox = new Inbox(state, now);
  const maxBody = o.maxBody ?? 4 * 1024 * 1024;
  const perMinute = o.ratePerMinute ?? 600;
  const limiter = perMinute > 0 ? new RateLimiter({ perMinute, burst: o.rateBurst, now: o.now, state, name: 'ratelimit' }) : undefined;
  // Failed logins stay per process: a flood of bad tokens must not turn into a flood of locked writes.
  const authFails = new RateLimiter({ perMinute: o.authFailPerMinute ?? 30, burst: o.authFailPerMinute ?? 30, now: o.now });
  const mtls = !!o.tls?.ca;
  const revocationsFile = o.tls?.revocations ?? new Pki(o.dir).indexFile;
  const loadRevoked = (): Set<string> => {
    try {
      const d = JSON.parse(fs.readFileSync(revocationsFile, 'utf8'));
      return new Set((Array.isArray(d?.certs) ? d.certs : []).filter((c: any) => c?.revokedAt && typeof c.serial === 'string').map((c: any) => normSerial(c.serial)));
    } catch {
      return new Set();
    }
  };
  let revoked = mtls ? loadRevoked() : new Set<string>();

  // Node last-seen: written at most every NODE_WRITE_MS per token per process.
  const nodeWritten = new Map<string, number>();
  const seen = (rec: TokenRec, req: http.IncomingMessage, cert?: NodeSeen['cert']) => {
    const t = now();
    if (t - (nodeWritten.get(rec.id) ?? 0) < NODE_WRITE_MS) return;
    nodeWritten.set(rec.id, t);
    try {
      state.update('nodes', () => ({ v: 1, nodes: {} as Record<string, NodeSeen> }), (d) => {
        d.nodes ??= {};
        const n = d.nodes[rec.id] ?? { lastSeen: 0, requests: 0 };
        n.lastSeen = t;
        n.requests++;
        n.ip = req.socket.remoteAddress;
        if (cert) n.cert = cert;
        d.nodes[rec.id] = n;
      });
    } catch (e: any) {
      log('hub: node last-seen not written:', e?.message);
    }
  };

  /** mTLS: the verified client certificate (TLS already refused unknown issuers), or 403 when revoked. */
  const peerCert = (req: http.IncomingMessage): NodeSeen['cert'] | undefined => {
    if (!mtls) return undefined;
    const c = (req.socket as tls.TLSSocket).getPeerCertificate?.();
    if (!c || !c.serialNumber) throw new HttpError(401, 'client certificate required');
    const serial = normSerial(c.serialNumber);
    if (revoked.has(serial)) {
      audit('hub.cert_revoked', { ip: req.socket.remoteAddress, serial, cn: c.subject?.CN });
      throw new HttpError(403, 'client certificate revoked');
    }
    return { cn: String(c.subject?.CN ?? ''), serial, notAfter: Date.parse(c.valid_to) };
  };
  if (o.retentionDays || o.maxPerChat) {
    store.prune({ retentionDays: o.retentionDays, maxPerChat: o.maxPerChat });
    setInterval(() => store.prune({ retentionDays: o.retentionDays, maxPerChat: o.maxPerChat }), 24 * 3600_000).unref();
  }

  const auth = (req: http.IncomingMessage, cost = 1): TokenRec => {
    const ip = req.socket.remoteAddress ?? '?';
    const cert = peerCert(req);
    const h = req.headers.authorization;
    const bearer = typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
    const rec = tokens.verify(bearer);
    if (!rec) {
      audit('hub.auth_failed', { ip, path: req.url?.split('?')[0] });
      const r = authFails.take(ip);
      if (!r.ok) throw tooMany(r.retryAfter, 'too many failed logins from this address');
      throw new HttpError(401, 'unauthorized');
    }
    if (limiter) {
      const r = limiter.take(rec.id, cost);
      if (!r.ok) {
        audit('hub.rate_limited', { tokenId: rec.id, ip, path: req.url?.split('?')[0] });
        throw tooMany(r.retryAfter, 'per-token request rate');
      }
    }
    seen(rec, req, cert);
    return rec;
  };

  const forbid = (rec: TokenRec, req: http.IncomingMessage, why: string): never => {
    audit('hub.forbidden', { tokenId: rec.id, ip: req.socket.remoteAddress, why });
    throw new HttpError(403, why);
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<unknown> => {
    const url = new URL(req.url ?? '/', 'http://hub');
    if (url.pathname === '/healthz' && req.method === 'GET') return { ok: true };

    if (url.pathname === '/v1/events') {
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      const tok = auth(req);
      if (!tok.scope.write) forbid(tok, req, 'token is read-only');
      return writeEvents(tok, req);
    }

    if (url.pathname === '/v1/bots') {
      if (req.method === 'GET') {
        const tok = auth(req);
        if (!tok.scope.read) forbid(tok, req, 'token is write-only');
        return { bots: roster.list((id) => tok.scope.bots.includes('*') || tok.scope.bots.includes(id)) };
      }
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      const tok = auth(req);
      if (!tok.scope.write) forbid(tok, req, 'token is read-only');
      const body = await jsonBody(req);
      const machine = typeof body?.machine === 'string' ? body.machine.trim().slice(0, 64) : '';
      if (!machine || !/^[\w.@-]+$/.test(machine)) throw new HttpError(400, 'machine must be a short label');
      if (!Array.isArray(body?.bots) || body.bots.length > 50) throw new HttpError(400, 'bots must be an array (at most 50)');
      let bots;
      try {
        bots = body.bots.map(cleanRosterBot);
      } catch (e: any) {
        throw new HttpError(400, e?.message || 'bad bot');
      }
      for (const b of bots) if (!tok.scope.bots.includes('*') && !tok.scope.bots.includes(b.id)) forbid(tok, req, `token may not register bot ${b.id}`);
      return { registered: roster.register(tok.id, machine, bots) };
    }

    if (url.pathname === '/v1/lease' || url.pathname === '/v1/lease/release') {
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      const tok = auth(req);
      if (!tok.scope.write) forbid(tok, req, 'token is read-only');
      const body = await jsonBody(req);
      const name = typeof body?.name === 'string' ? body.name : '';
      const holder = typeof body?.holder === 'string' ? body.holder.trim().slice(0, 128) : '';
      if (!/^[\w.-]{1,64}$/.test(name)) throw new HttpError(400, 'name must be a bot id');
      if (!holder || !/^[\w.@:-]+$/.test(holder)) throw new HttpError(400, 'holder must be a short label');
      // A lease is named after the bot it guards: only tokens for that bot may take it.
      if (!tok.scope.bots.includes('*') && !tok.scope.bots.includes(name)) forbid(tok, req, `token may not hold lease ${name}`);
      if (url.pathname === '/v1/lease/release') return { released: leases.release(name, holder) };
      const ttl = Number(body?.ttlSeconds ?? 30);
      if (!Number.isFinite(ttl) || ttl <= 0) throw new HttpError(400, 'bad ttlSeconds');
      const t0 = now();
      const r = leases.acquire(name, holder, ttl * 1000, tok.id);
      if (r.held && r.lease.acquiredAt >= t0) audit('hub.lease_acquired', { name, holder, epoch: r.lease.epoch, tokenId: tok.id });
      const { tokenId: _t, ...lease } = r.lease;
      return { held: r.held, lease, now: now() };
    }

    if (url.pathname === '/v1/handoff') {
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      const tok = auth(req);
      if (!tok.scope.write) forbid(tok, req, 'token is read-only');
      const b = await jsonBody(req);
      const id = (v: unknown) => (typeof v === 'string' && /^[\w.-]{1,64}$/.test(v) ? v : undefined);
      const from = id(b?.from);
      const to = id(b?.to);
      const text = typeof b?.text === 'string' ? b.text.trim() : '';
      if (!from || !to || from === to) throw new HttpError(400, 'from and to must be two bot ids');
      if (!Number.isSafeInteger(b.chatId)) throw new HttpError(400, 'chatId must be a number');
      if (b.threadId !== undefined && !Number.isSafeInteger(b.threadId)) throw new HttpError(400, 'threadId must be a number');
      if (!text || text.length > 8000) throw new HttpError(400, 'text must have 1 to 8000 characters');
      if (!scopeAllows(tok.scope, from, b.chatId)) forbid(tok, req, `token may not hand off as bot ${from} in chat ${b.chatId}`);
      const target = roster.list((x) => x === to).find((x) => x.online);
      if (!target?.acceptsHandoff) throw new HttpError(409, `bot ${to} does not accept hand-offs (offline, or hub.acceptHandoffs is off there)`);
      const fromLabel = typeof b.fromLabel === 'string' ? b.fromLabel.replace(/\s+/g, ' ').trim().slice(0, 64) : '';
      if (!inbox.put({ from, to, fromLabel: fromLabel || from, chatId: b.chatId, ...(b.threadId ? { threadId: b.threadId } : {}), text })) throw new HttpError(429, 'too many hand-offs are waiting');
      audit('hub.handoff', { tokenId: tok.id, from, to, chatId: b.chatId });
      return { queued: true };
    }

    if (url.pathname === '/v1/inbox') {
      if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
      const tok = auth(req);
      if (!tok.scope.write) forbid(tok, req, 'token is read-only');
      const b = await jsonBody(req);
      const list = (v: unknown, max: number): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, max) : []);
      const bots = list(b?.bots, 50);
      if (!bots.length) throw new HttpError(400, 'bots must be a non-empty array');
      for (const x of bots) if (!tok.scope.bots.includes('*') && !tok.scope.bots.includes(x)) forbid(tok, req, `token may not read hand-offs for bot ${x}`);
      const until = Date.now() + Math.min(25_000, Math.max(0, Number(b?.waitMs) || 0));
      let ack = list(b?.ack, 500);
      for (;;) {
        const items = inbox.take(bots, ack, (i) => scopeAllows(tok.scope, i.to, i.chatId));
        ack = [];
        if (items.length || Date.now() >= until || res.destroyed) return { items };
        await new Promise((r) => setTimeout(r, 500));
      }
    }

    if (url.pathname === '/v1/status') {
      if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
      const tok = auth(req);
      if (!tok.scope.read && !tok.scope.admin) forbid(tok, req, 'token is write-only');
      return status(tok);
    }

    if (url.pathname === '/v1/history' || url.pathname === '/v1/search') {
      if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
      // Search scans many chats: it costs more of the token's rate budget.
      const tok = auth(req, url.pathname === '/v1/search' ? 5 : 1);
      if (!tok.scope.read) forbid(tok, req, 'token is write-only');
      const p = url.searchParams;
      const q: HistoryQuery = {
        bot: p.get('bot') || undefined,
        chatId: intParam(p, 'chat'),
        threadId: intParam(p, 'thread'),
        sessionId: p.get('session') || undefined,
        since: intParam(p, 'since'),
        until: intParam(p, 'until'),
        query: p.get('q')?.slice(0, 500) || undefined,
        replyTo: intParam(p, 'reply_to'),
        messageId: intParam(p, 'msg'),
        limit: clampLimit(intParam(p, 'limit')),
      };
      if (q.bot !== undefined && !/^[\w-][\w.-]{0,63}$/.test(q.bot)) throw new HttpError(400, 'bad bot');
      if (url.pathname === '/v1/history') {
        if (q.chatId === undefined) throw new HttpError(400, 'chat is required');
        if (q.bot === undefined && !tok.scope.bots.includes('*') && tok.scope.bots.length === 1) q.bot = tok.scope.bots[0];
        if (q.bot !== undefined && !scopeAllows(tok.scope, q.bot, q.chatId)) forbid(tok, req, `token may not read chat ${q.chatId}`);
      } else if (!q.query && q.replyTo === undefined) throw new HttpError(400, 'q is required');
      const events = await store.query(q, (bot, chatId) => scopeAllows(tok.scope, bot, chatId));
      return { events };
    }
    throw new HttpError(404, 'not found');
  };

  const jsonBody = async (req: http.IncomingMessage): Promise<any> => {
    try {
      return JSON.parse(await readBody(req, maxBody));
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, 'invalid JSON');
    }
  };

  const writeEvents = async (tok: TokenRec, req: http.IncomingMessage): Promise<unknown> => {
    {
      const body = await jsonBody(req);
      const events: unknown[] = Array.isArray(body?.events) ? body.events : [];
      if (!events.length) throw new HttpError(400, 'events must be a non-empty array');
      if (events.length > MAX_EVENTS) throw new HttpError(413, `at most ${MAX_EVENTS} events per request`);
      const bad = events.findIndex((e) => !validateEvent(e));
      if (bad >= 0) throw new HttpError(400, `invalid event at index ${bad}`);
      for (const e of events as HistoryEvent[]) {
        if (!scopeAllows(tok.scope, e.bot, e.chatId)) forbid(tok, req, `token may not write bot ${e.bot} chat ${e.chatId}`);
      }
      return store.appendSync(events as HistoryEvent[]);
    }
  };

  const fileCert = (f: string | undefined) => {
    if (!f) return undefined;
    try {
      const c = certInfo(fs.readFileSync(f));
      return { cn: c.cn, serial: c.serial, notAfter: c.notAfter };
    } catch {
      return undefined;
    }
  };

  /** Hub status; a non-admin token sees only its own node. */
  const status = (tok?: TokenRec) => {
    const admin = !tok || !!tok.scope.admin;
    const nodesDoc = state.read('nodes', () => ({ v: 1, nodes: {} as Record<string, NodeSeen> }));
    const usage = new Map((limiter?.usage() ?? []).map((u) => [u.key, u]));
    const machines = roster.machines();
    const t = now();
    const nodes = tokens
      .list()
      .filter((r) => admin || r.id === tok!.id)
      .map((r) => {
        const n = nodesDoc.nodes?.[r.id];
        const u = usage.get(r.id);
        return {
          tokenId: r.id,
          name: r.name,
          revoked: !!r.revokedAt,
          admin: !!r.scope.admin,
          scope: { bots: r.scope.bots, chats: r.scope.chats, read: r.scope.read, write: r.scope.write },
          lastSeen: n?.lastSeen ?? null,
          ...(admin && n?.ip ? { ip: n.ip } : {}),
          cert: n?.cert ? { ...n.cert, revoked: revoked.has(n.cert.serial) } : null,
          machines: machines.filter((m) => m.tokenId === r.id).map(({ tokenId: _x, ...m }) => m),
          rate: limiter ? { perMinute: perMinute, burst: limiter.burst, available: u ? u.tokens : limiter.burst, usedPct: u ? Math.round((1 - u.tokens / limiter.burst) * 100) : 0 } : null,
        };
      });
    const certs = o.tls
      ? {
          server: fileCert(o.tls.cert) ?? null,
          ca: fileCert(o.tls.ca) ?? null,
          ...(admin && mtls ? { issued: new Pki(o.dir).index().map((c) => ({ ...c, revoked: !!c.revokedAt || revoked.has(normSerial(c.serial)) })) } : {}),
        }
      : null;
    return {
      now: t,
      hub: { tls: !!o.tls, mtls, sharedState: state.shared, rate: limiter ? { perMinute, burst: limiter.burst } : null },
      certs,
      nodes,
      leases: leases
        .list()
        .filter((l) => admin || l.tokenId === tok!.id)
        .map(({ tokenId: _t, ...l }) => ({ ...l, active: l.expiresAt > t })),
    };
  };

  const listener: http.RequestListener = (req, res) => {
    handle(req, res).then(
      (data) => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(data));
      },
      (e) => {
        if (e instanceof StateLockTimeout) e = new HttpError(503, 'hub busy, retry', { 'retry-after': '1' });
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) log('hub error', e?.message);
        if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json', ...(e instanceof HttpError ? e.headers : {}) });
        res.end(JSON.stringify({ error: status === 500 ? 'internal error' : e.message }));
      },
    );
  };
  // Direct TLS (optionally mutual). The PEM files are re-read on change / SIGHUP (reload()).
  const secure = () => ({ cert: fs.readFileSync(o.tls!.cert), key: fs.readFileSync(o.tls!.key), ...(o.tls!.ca ? { ca: fs.readFileSync(o.tls!.ca) } : {}) });
  const server: http.Server = o.tls ? https.createServer({ ...secure(), minVersion: 'TLSv1.2', ...(mtls ? { requestCert: true, rejectUnauthorized: true } : {}) }, listener) : http.createServer(listener);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  const reload = () => {
    tokens.reload();
    if (mtls) revoked = loadRevoked();
    if (o.tls) {
      try {
        (server as https.Server).setSecureContext({ ...secure(), minVersion: 'TLSv1.2' });
      } catch (e: any) {
        log('hub reload: TLS files unreadable, keeping the old ones:', e?.message);
      }
    }
  };
  // Credential hot reload: poll the files (works across atomic renames and editors); SIGHUP forces it.
  const watched = [tokens.file, ...(o.tls ? [o.tls.cert, o.tls.key, ...(o.tls.ca ? [o.tls.ca] : []), ...(mtls ? [revocationsFile] : [])] : [])];
  const watchMs = o.watchMs ?? 2000;
  const onChange = (cur: fs.Stats, prev: fs.Stats) => {
    if (cur.mtimeMs !== prev.mtimeMs || cur.ino !== prev.ino || cur.size !== prev.size) reload();
  };
  if (watchMs > 0) for (const f of watched) fs.watchFile(f, { interval: watchMs, persistent: false }, onChange);
  server.on('close', () => {
    for (const f of watched) fs.unwatchFile(f, onChange);
    store.flushIndex();
  });
  return { server, store, tokens, roster, leases, state, reload, status: () => status() };
}

export function serveHub(o: HubOpts): Promise<http.Server> {
  const { server, reload } = createHubServer(o);
  process.on('SIGHUP', () => {
    log('hub: SIGHUP, reloading tokens and certificates');
    reload();
  });
  const host = o.host ?? '127.0.0.1';
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, host, () => {
      const a = server.address();
      log(`tgmux hub listening on ${o.tls ? 'https' : 'http'}://${typeof a === 'object' && a ? `${a.address}:${a.port}` : host}  (data: ${o.dir})`);
      if (!o.tls && host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        log('WARNING: hub is bound to a non-loopback address over plain HTTP; put a TLS reverse proxy in front.');
      }
      resolve(server);
    });
  });
}
