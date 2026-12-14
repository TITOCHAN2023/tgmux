import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { warn } from '../log.js';
import { appendPrivate, readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';
import type { RosterBot } from '../hub/roster.js';
import type { HistoryEvent, HistoryQuery } from './types.js';

const BATCH = 200;

export interface HubClientOpts {
  url: string;
  /** The bearer token, or a getter (re-read per request, so a rotated token file takes effect at once). */
  token: string | (() => string);
  /** Spool file for events not yet accepted by the hub. */
  spool: string;
  timeoutMs?: number;
  /** Retry backoff bounds. */
  minRetryMs?: number;
  maxRetryMs?: number;
  fetchImpl?: typeof fetch;
}

export class HubError extends Error {
  constructor(
    msg: string,
    readonly status?: number,
    /** Seconds from a 429's Retry-After header. */
    readonly retryAfter?: number,
  ) {
    super(msg);
  }
}

/**
 * Pushes events to a tgmux hub. Every event first goes to a local spool file
 * (append-only JSONL); a flush sends the spool in batches and drops what the hub
 * accepted. If the hub is down the spool keeps growing and is retried with
 * exponential backoff, so nothing is lost across daemon restarts. The hub's
 * POST /v1/events is idempotent by key+rev, so replays after a crash are harmless.
 */
export class HubClient {
  private base: string;
  private flushing?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private backoff: number;
  private closed = false;
  private fetch: typeof fetch;

  constructor(private o: HubClientOpts) {
    this.base = o.url.replace(/\/+$/, '');
    this.backoff = o.minRetryMs ?? 2000;
    this.fetch = o.fetchImpl ?? fetch;
    fs.mkdirSync(path.dirname(o.spool), { recursive: true, mode: 0o700 });
  }

  private async req(method: string, p: string, body?: unknown): Promise<any> {
    let res: Response;
    try {
      res = await this.fetch(this.base + p, {
        method,
        headers: { authorization: `Bearer ${typeof this.o.token === 'function' ? this.o.token() : this.o.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 10_000),
      });
    } catch (e: any) {
      throw new HubError(`hub unreachable: ${e?.cause?.code || e?.message || e}`);
    }
    const text = await res.text();
    let data: any;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text.slice(0, 200) };
    }
    if (!res.ok) {
      const ra = Number(res.headers.get('retry-after'));
      throw new HubError(`hub ${method} ${p}: HTTP ${res.status} ${data?.error ?? ''}`.trim(), res.status, Number.isFinite(ra) && ra > 0 ? ra : undefined);
    }
    return data;
  }

  /** Queue events for the hub and trigger a flush (does not wait for the network). */
  enqueue(events: HistoryEvent[]): void {
    if (!events.length) return;
    appendPrivate(this.o.spool, events.map((e) => JSON.stringify(e)).join('\n') + '\n');
    void this.flush();
  }

  pending(): number {
    return readNoFollow(this.o.spool).split('\n').filter(Boolean).length;
  }

  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.doFlush().finally(() => {
        this.flushing = undefined;
      });
    }
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    const lines = readNoFollow(this.o.spool).split('\n').filter(Boolean);
    if (!lines.length) return;
    let sent = 0;
    try {
      while (sent < lines.length) {
        const chunk = lines.slice(sent, sent + BATCH);
        const events = chunk.flatMap((l) => {
          try {
            return [JSON.parse(l)];
          } catch {
            return []; // torn line: drop it
          }
        });
        if (events.length) await this.req('POST', '/v1/events', { events });
        sent += chunk.length;
      }
      this.backoff = this.o.minRetryMs ?? 2000;
    } catch (e: any) {
      // 4xx other than 408/429 will never succeed as-is; keep the data but say so loudly.
      if (e instanceof HubError && e.status && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) {
        warn('hub rejected events (check token scope); keeping them in the spool:', e.message);
      } else {
        warn('hub push failed, will retry:', e?.message);
      }
      // 429: wait at least as long as the hub asked.
      if (e instanceof HubError && e.retryAfter) this.backoff = Math.max(this.backoff, Math.min(e.retryAfter * 1000, this.o.maxRetryMs ?? 5 * 60_000));
      this.scheduleRetry();
    } finally {
      if (sent) this.dropSent(sent);
    }
  }

  /** Remove the first `n` lines. Re-read synchronously so lines appended during the flush survive. */
  private dropSent(n: number): void {
    const now = readNoFollow(this.o.spool).split('\n').filter(Boolean);
    const rest = now.slice(n);
    writePrivateFileAtomic(this.o.spool, rest.length ? rest.join('\n') + '\n' : '');
  }

  private scheduleRetry(): void {
    if (this.closed || this.timer) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, this.o.maxRetryMs ?? 5 * 60_000);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, wait);
    this.timer.unref?.();
  }

  async query(q: HistoryQuery): Promise<HistoryEvent[]> {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ bot: q.bot, chat: q.chatId, thread: q.threadId, session: q.sessionId, since: q.since, until: q.until, q: q.query, reply_to: q.replyTo, limit: q.limit })) {
      if (v !== undefined && v !== '') p.set(k, String(v));
    }
    const data = await this.req('GET', `/v1/history?${p}`);
    return data.events ?? [];
  }

  /** Full-text search across the chats this token may read (GET /v1/search). */
  async search(q: Omit<HistoryQuery, 'chatId'> & { chatId?: number }): Promise<HistoryEvent[]> {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ bot: q.bot, chat: q.chatId, q: q.query, reply_to: q.replyTo, limit: q.limit })) {
      if (v !== undefined && v !== '') p.set(k, String(v));
    }
    const data = await this.req('GET', `/v1/search?${p}`);
    return data.events ?? [];
  }

  // ---- cross-machine bot roster (src/hub/roster.ts)
  /** Register this daemon's bots (heartbeat). */
  async registerBots(machine: string, bots: RosterBot[]): Promise<void> {
    await this.req('POST', '/v1/bots', { machine, bots });
  }

  async listBots(): Promise<(RosterBot & { machine: string; seenAt: number; online: boolean })[]> {
    const data = await this.req('GET', '/v1/bots');
    return Array.isArray(data.bots) ? data.bots : [];
  }

  // ---- primary / standby (hub.primary): a lease per bot
  async lease(name: string, holder: string, ttlSeconds: number): Promise<{ held: boolean; lease: { holder: string; expiresAt: number; epoch: number }; now: number }> {
    return this.req('POST', '/v1/lease', { name, holder, ttlSeconds });
  }

  async releaseLease(name: string, holder: string): Promise<boolean> {
    const r = await this.req('POST', '/v1/lease/release', { name, holder });
    return !!r.released;
  }

  /** GET /v1/status (admin tokens: every node; others: their own). */
  async status(): Promise<any> {
    return this.req('GET', '/v1/status');
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    await this.flush().catch(() => {});
  }
}

export interface HubTlsFiles {
  /** CA that signed the hub's certificate (a private CA, e.g. from tgmux hub cert init). */
  ca?: string;
  /** Client certificate and key for mutual TLS (tgmux hub cert issue). */
  cert?: string;
  key?: string;
}

/**
 * A minimal fetch over node:https with a private CA and / or a client certificate (Node's
 * global fetch cannot take either without undici). The PEM files are read on every request,
 * so a renewed certificate is used without a restart.
 */
export function tlsFetch(files: HubTlsFiles): typeof fetch {
  const f = (async (input: string | URL, init: RequestInit = {}) => {
    const u = new URL(String(input));
    if (u.protocol !== 'https:') return fetch(input, init);
    const body = typeof init.body === 'string' ? init.body : undefined;
    return await new Promise<Response>((resolve, reject) => {
      const req = https.request(
        u,
        {
          method: init.method ?? 'GET',
          headers: { ...(init.headers as Record<string, string>), ...(body ? { 'content-length': String(Buffer.byteLength(body)) } : {}) },
          ...(files.ca ? { ca: fs.readFileSync(files.ca) } : {}),
          ...(files.cert ? { cert: fs.readFileSync(files.cert) } : {}),
          ...(files.key ? { key: fs.readFileSync(files.key) } : {}),
          minVersion: 'TLSv1.2',
          signal: init.signal ?? undefined,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const headers = new Headers();
            for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v);
            resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 500, headers }));
          });
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }) as typeof fetch;
  return f;
}
