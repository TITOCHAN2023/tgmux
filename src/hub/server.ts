import http from 'node:http';
import path from 'node:path';
import { audit } from '../audit.js';
import { log } from '../log.js';
import { LocalHistory } from '../history/local.js';
import { clampLimit, validateEvent, type HistoryEvent, type HistoryQuery } from '../history/types.js';
import { scopeAllows, TokenStore, type TokenRec } from './tokens.js';

export interface HubOpts {
  dir: string;
  host?: string;
  port: number;
  retentionDays?: number;
  maxPerChat?: number;
  /** Max request body (bytes). */
  maxBody?: number;
}

const MAX_EVENTS = 1000;

class HttpError extends Error {
  constructor(
    readonly status: number,
    msg: string,
  ) {
    super(msg);
  }
}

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
 *   GET  /v1/history  ?chat=&bot=&thread=&session=&since=&until=&q=&limit=
 *   GET  /v1/search   ?q=&bot=&chat=&limit=   (across chats the token may read)
 *
 * Plain HTTP; bind to 127.0.0.1 (default) and put a TLS reverse proxy in front for remote use.
 */
export function createHubServer(o: HubOpts): { server: http.Server; store: LocalHistory; tokens: TokenStore } {
  const store = new LocalHistory(path.join(o.dir, 'history'));
  const tokens = new TokenStore(o.dir);
  const maxBody = o.maxBody ?? 4 * 1024 * 1024;
  if (o.retentionDays || o.maxPerChat) {
    store.prune({ retentionDays: o.retentionDays, maxPerChat: o.maxPerChat });
    setInterval(() => store.prune({ retentionDays: o.retentionDays, maxPerChat: o.maxPerChat }), 24 * 3600_000).unref();
  }

  const auth = (req: http.IncomingMessage): TokenRec => {
    const h = req.headers.authorization;
    const bearer = typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
    const rec = tokens.verify(bearer);
    if (!rec) {
      audit('hub.auth_failed', { ip: req.socket.remoteAddress, path: req.url?.split('?')[0] });
      throw new HttpError(401, 'unauthorized');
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
      let body: any;
      try {
        body = JSON.parse(await readBody(req, maxBody));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(400, 'invalid JSON');
      }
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

    if (url.pathname === '/v1/history' || url.pathname === '/v1/search') {
      if (req.method !== 'GET') throw new HttpError(405, 'method not allowed');
      const tok = auth(req);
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
        limit: clampLimit(intParam(p, 'limit')),
      };
      if (q.bot !== undefined && !/^[\w-][\w.-]{0,63}$/.test(q.bot)) throw new HttpError(400, 'bad bot');
      if (url.pathname === '/v1/history') {
        if (q.chatId === undefined) throw new HttpError(400, 'chat is required');
        if (q.bot === undefined && !tok.scope.bots.includes('*') && tok.scope.bots.length !== 1) throw new HttpError(400, 'bot is required');
        if (q.bot === undefined && !tok.scope.bots.includes('*')) q.bot = tok.scope.bots[0];
        if (q.bot !== undefined && !scopeAllows(tok.scope, q.bot, q.chatId)) forbid(tok, req, `token may not read chat ${q.chatId}`);
      } else if (!q.query) throw new HttpError(400, 'q is required');
      const events = await store.query(q, (bot, chatId) => scopeAllows(tok.scope, bot, chatId));
      return { events };
    }
    throw new HttpError(404, 'not found');
  };

  const server = http.createServer((req, res) => {
    handle(req, res).then(
      (data) => {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(data));
      },
      (e) => {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) log('hub error', e?.message);
        if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: status === 500 ? 'internal error' : e.message }));
      },
    );
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  return { server, store, tokens };
}

export function serveHub(o: HubOpts): Promise<http.Server> {
  const { server } = createHubServer(o);
  const host = o.host ?? '127.0.0.1';
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, host, () => {
      const a = server.address();
      log(`tgmux hub listening on http://${typeof a === 'object' && a ? `${a.address}:${a.port}` : host}  (data: ${o.dir})`);
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
        log('WARNING: hub is bound to a non-loopback address over plain HTTP; put a TLS reverse proxy in front.');
      }
      resolve(server);
    });
  });
}
