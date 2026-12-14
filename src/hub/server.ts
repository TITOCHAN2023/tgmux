import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { audit } from '../audit.js';
import { log } from '../log.js';
import { LocalHistory } from '../history/local.js';
import { clampLimit, validateEvent, type HistoryEvent, type HistoryQuery } from '../history/types.js';
import { RateLimiter } from './ratelimit.js';
import { cleanRosterBot, Roster } from './roster.js';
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
  /** Serve HTTPS directly with this PEM certificate chain and key. */
  tls?: { cert: string; key: string };
  now?: () => number;
}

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
 *   GET  /v1/history  ?chat=&bot=&thread=&session=&since=&until=&q=&reply_to=&limit=
 *   GET  /v1/search   ?q=&bot=&chat=&reply_to=&limit=   (full-text, across chats the token may read)
 *   POST /v1/bots     {machine, bots:[{id,name,username,agent,capabilities,description}]}   write scope
 *   GET  /v1/bots                          bot roster of every daemon (read scope)
 *
 * Every authenticated request is rate limited per token (429 + Retry-After); failed
 * authentications are rate limited per client IP. Plain HTTP by default (bind to
 * 127.0.0.1); `tls` serves HTTPS directly, or put a TLS reverse proxy in front.
 */
export function createHubServer(o: HubOpts): { server: http.Server; store: LocalHistory; tokens: TokenStore; roster: Roster } {
  const store = new LocalHistory(path.join(o.dir, 'history'));
  const tokens = new TokenStore(o.dir);
  const roster = new Roster(o.dir, o.now);
  const maxBody = o.maxBody ?? 4 * 1024 * 1024;
  const perMinute = o.ratePerMinute ?? 600;
  const limiter = perMinute > 0 ? new RateLimiter({ perMinute, burst: o.rateBurst, now: o.now }) : undefined;
  const authFails = new RateLimiter({ perMinute: o.authFailPerMinute ?? 30, burst: o.authFailPerMinute ?? 30, now: o.now });
  if (o.retentionDays || o.maxPerChat) {
    store.prune({ retentionDays: o.retentionDays, maxPerChat: o.maxPerChat });
    setInterval(() => store.prune({ retentionDays: o.retentionDays, maxPerChat: o.maxPerChat }), 24 * 3600_000).unref();
  }

  const auth = (req: http.IncomingMessage, cost = 1): TokenRec => {
    const ip = req.socket.remoteAddress ?? '?';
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
        limit: clampLimit(intParam(p, 'limit')),
      };
      if (q.bot !== undefined && !/^[\w-][\w.-]{0,63}$/.test(q.bot)) throw new HttpError(400, 'bad bot');
      if (url.pathname === '/v1/history') {
        if (q.chatId === undefined) throw new HttpError(400, 'chat is required');
        if (q.bot === undefined && !tok.scope.bots.includes('*') && tok.scope.bots.length !== 1) throw new HttpError(400, 'bot is required');
        if (q.bot === undefined && !tok.scope.bots.includes('*')) q.bot = tok.scope.bots[0];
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

  const listener: http.RequestListener = (req, res) => {
    handle(req, res).then(
      (data) => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(data));
      },
      (e) => {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) log('hub error', e?.message);
        if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json', ...(e instanceof HttpError ? e.headers : {}) });
        res.end(JSON.stringify({ error: status === 500 ? 'internal error' : e.message }));
      },
    );
  };
  // Direct TLS: read the PEM files once at start (restart the hub after renewing them).
  const server: http.Server = o.tls ? https.createServer({ cert: fs.readFileSync(o.tls.cert), key: fs.readFileSync(o.tls.key), minVersion: 'TLSv1.2' }, listener) : http.createServer(listener);
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.on('close', () => store.flushIndex());
  return { server, store, tokens, roster };
}

export function serveHub(o: HubOpts): Promise<http.Server> {
  const { server } = createHubServer(o);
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
