import { audit } from '../audit.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Config } from '../config.js';
import { expandHome } from '../config.js';
import { log, recentLogs, warn } from '../log.js';
import type { ClosedSessionView, SessionView } from '../manager.js';
import {
  buildClearCookie,
  buildSetCookie,
  COOKIE_NAME,
  csrfFor,
  CSRF_HEADER,
  FailureLimiter,
  isSameOrigin,
  loadOrCreateToken,
  mintSessionCookie,
  mintTermGrant,
  parseCookies,
  safeEqual,
  TokenSource,
  verifyCsrf,
  verifySessionCookie,
  verifyTermGrant,
  wsOriginAllowed,
  type TermScope,
} from './auth.js';
import { baseUrl, dashboardSettings, isLoopbackHost, type DashboardSettings } from './settings.js';
import type { ScheduleBackend } from '../schedule/index.js';
import { captureScreen, pasteText, sendKeys, sendText, MAX_PASTE, type Screen } from './terminal.js';
import { FrameEncoder, TerminalHub } from './termhub.js';
import { parseTime } from '../history/cli.js';
import type { UsageGroupBy, UsageSummary } from '../usage/ledger.js';
// ---- data
import type { HistoryEvent } from '../history/types.js';
import type { WorkflowEngine } from '../workflow/engine.js';
import { listWorkflows } from '../workflow/spec.js';
// ---- integrations (src/api/): until the route registry (feat/dashboard2) lands
import type { ApiHandler } from '../api/http.js';

const WEB_DIR = fileURLToPath(new URL('../../web/dashboard/', import.meta.url));

/** What the dashboard needs from the Manager. */
export interface DashboardBackend {
  listSessions(): SessionView[];
  closeById(id: string): Promise<boolean>;
  interruptById(id: string): Promise<boolean>;
  terminalOf(id: string): string | undefined;
  isActiveSession(id: string): boolean;
  /** Schedules tab (src/schedule/); absent = no schedules API. */
  schedules?: ScheduleBackend;
  /** Closed sessions (已關閉 view) and resuming one; absent = no such view. */
  listClosed?(): ClosedSessionView[];
  resumeById?(id: string): Promise<{ ok: boolean; message: string }>;
  /** Usage ledger summary (read-only). */
  usageSummary?(q: { since?: number; until?: number; by: UsageGroupBy }): UsageSummary;
  // ---- data (read-only API routes; UI can live in its own tab file)
  /** Workflows (src/workflow/): definitions and runs. */
  workflows?: { dir: string; engine: WorkflowEngine };
  /** Full-text history search (local store). */
  historySearch?(q: { query?: string; chatId?: number; bot?: string; limit?: number }): Promise<HistoryEvent[]>;
  // ---- integrations (src/api/): `pre` runs before login/cookie checks (webhooks, bearer API); `authed` after the cookie check
  integrations?: { pre?: ApiHandler; authed?: ApiHandler };
}

const USAGE_GROUPS: UsageGroupBy[] = ['day', 'agent', 'chat', 'session', 'model'];

/** Terminal I/O; swapped out in tests. */
export interface TerminalIo {
  capture: typeof captureScreen;
  keys: typeof sendKeys;
  text: typeof sendText;
  paste: typeof pasteText;
}

const defaultIo: TerminalIo = { capture: captureScreen, keys: sendKeys, text: sendText, paste: pasteText };

const STATIC: Record<string, [string, string]> = {
  '/assets/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/assets/term.js': ['term.js', 'text/javascript; charset=utf-8'],
  '/assets/style.css': ['style.css', 'text/css; charset=utf-8'],
};

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const SESSION_ID_RE = /^[0-9a-f-]{36}$/;
const MAX_FORM_BODY = 16 * 1024;

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export class Dashboard {
  readonly settings: DashboardSettings;
  readonly tokens: TokenSource;
  private server?: http.Server;
  private wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PASTE + 4096 });
  private limiter = new FailureLimiter();
  /** One capture loop per session, shared by all its web terminal viewers. */
  readonly termHub: TerminalHub;
  private port = 0;

  constructor(
    private cfg: Config,
    private backend: DashboardBackend,
    settings?: DashboardSettings,
    private io: TerminalIo = defaultIo,
  ) {
    this.settings = settings ?? dashboardSettings(cfg);
    this.tokens = new TokenSource(this.settings.tokenFile);
    this.termHub = new TerminalHub(async (sid) => {
      const name = this.backend.terminalOf(sid);
      if (!name) throw new NoTerminal(sid);
      return this.io.capture(name);
    });
  }

  async start(): Promise<number> {
    loadOrCreateToken(this.settings.tokenFile);
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((e) => {
        warn('dashboard', e?.message || e);
        if (!res.headersSent) this.json(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    server.on('upgrade', (req, socket, head) => this.upgrade(req, socket as any, head));
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.settings.port, this.settings.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as any).port;
    log(`dashboard listening on ${this.settings.host}:${this.port}`);
    if (!isLoopbackHost(this.settings.host)) warn('dashboard is bound to a non-loopback address; anyone who can reach it only needs the token. Prefer 127.0.0.1 + SSH tunnel or a TLS reverse proxy.');
    return this.port;
  }

  async close(): Promise<void> {
    this.termHub.close();
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server?.closeAllConnections?.();
  }

  baseUrl(): string {
    return baseUrl(this.settings, this.port || this.settings.port);
  }

  /** Writable terminal link (used by /term). The grant rides in the URL fragment, which browsers never send to servers. */
  termLink(sessionId: string, scope: TermScope = 'write'): { url: string; minutes: number; exp: number } {
    const token = this.tokens.current();
    if (!token) throw new Error('dashboard token unavailable');
    const minutes = this.settings.termLinkMinutes;
    const { grant, exp } = mintTermGrant(token, sessionId, scope, minutes * 60_000);
    return { url: `${this.baseUrl()}/term/${sessionId}#k=${grant}`, minutes, exp };
  }

  // ---------------------------------------------------------------- http

  private origins(): string[] {
    return this.settings.publicUrl ? [this.settings.publicUrl] : [];
  }

  /** DNS-rebinding guard: on a loopback bind without publicUrl, only loopback Host names are served. */
  private hostAllowed(req: http.IncomingMessage): boolean {
    if (this.settings.publicUrl || !isLoopbackHost(this.settings.host)) return true;
    const host = req.headers.host;
    if (!host) return false;
    try {
      return isLoopbackHost(new URL(`http://${host}`).hostname);
    } catch {
      return false;
    }
  }

  private secure(): boolean {
    return !!this.settings.publicUrl?.startsWith('https://');
  }

  private cookieOf(req: http.IncomingMessage): string | undefined {
    const v = parseCookies(req.headers.cookie)[COOKIE_NAME];
    return verifySessionCookie(this.tokens.current(), v) ? v : undefined;
  }

  private remote(req: http.IncomingMessage): string {
    return req.socket.remoteAddress || '?';
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (!this.hostAllowed(req)) return this.text(res, 421, 'misdirected request');
    const url = new URL(req.url || '/', 'http://x');
    const p = url.pathname;
    const method = req.method || 'GET';
    // ---- integrations (src/api/): webhooks (own token / HMAC) and the bearer-token API
    if (this.backend.integrations?.pre && (await this.backend.integrations.pre(req, res, url, { remote: this.remote(req) }))) return;

    // Login: `?token=` (or botmux-style `?t=`) on any page.
    const presented = url.searchParams.get('token') ?? url.searchParams.get('t');
    if (presented !== null && (method === 'GET' || method === 'HEAD')) return this.login(req, res, url, presented);

    if (method === 'GET' || method === 'HEAD') {
      if (p === '/') return this.file(res, 'index.html', 'text/html; charset=utf-8');
      if (/^\/term\/[0-9a-f-]{36}$/.test(p)) return this.file(res, 'term.html', 'text/html; charset=utf-8');
      if (STATIC[p]) return this.file(res, STATIC[p][0], STATIC[p][1]);
      if (p === '/favicon.ico') return this.text(res, 404, '');
    }

    if (!p.startsWith('/api/')) return this.text(res, 404, 'not found');
    const cookie = this.cookieOf(req);

    if (p === '/api/me' && method === 'GET') {
      const token = this.tokens.current();
      return this.json(res, 200, cookie && token ? { authed: true, csrf: csrfFor(token, cookie) } : { authed: false });
    }
    if (!cookie) return this.json(res, 401, { error: 'unauthorized' });
    // ---- integrations (src/api/): connectors admin + the trigger / results API for the web UI
    if (this.backend.integrations?.authed) {
      const csrfH = req.headers[CSRF_HEADER];
      const csrfOk = method === 'GET' || (isSameOrigin(req.headers, this.origins()) && verifyCsrf(this.tokens.current(), cookie, Array.isArray(csrfH) ? csrfH[0] : csrfH));
      if (await this.backend.integrations.authed(req, res, url, { cookie: true, csrfOk, remote: this.remote(req) })) return;
    }

    if (method === 'GET') {
      if (p === '/api/sessions') return this.json(res, 200, { sessions: this.backend.listSessions() });
      if (p === '/api/sessions/closed') {
        if (!this.backend.listClosed) return this.json(res, 404, { error: 'not available' });
        return this.json(res, 200, { sessions: this.backend.listClosed() });
      }
      if (p === '/api/schedules') {
        const sb = this.backend.schedules;
        return sb ? this.json(res, 200, { schedules: sb.list(), tz: sb.tz, ...(sb.meta ? { meta: sb.meta() } : {}) }) : this.json(res, 404, { error: 'schedules unavailable' });
      }
      const runs = /^\/api\/schedules\/([0-9a-f]{8})\/runs$/.exec(p);
      if (runs) {
        const sb = this.backend.schedules;
        if (!sb?.runs || !sb.has(runs[1])) return this.json(res, 404, { error: '找不到這個定時任務' });
        return this.json(res, 200, { runs: sb.runs(runs[1]), tz: sb.tz });
      }
      if (p === '/api/agents') return this.json(res, 200, { agents: this.agents() });
      if (p === '/api/config') return this.json(res, 200, { config: redact(this.cfg), dashboard: this.publicSettings() });
      if (p === '/api/usage') return this.usage(res, url);
      // ---- data: workflows and history search (GET only)
      if (p === '/api/workflows') {
        const wf = this.backend.workflows;
        return wf ? this.json(res, 200, { dir: wf.dir, workflows: listWorkflows(wf.dir), runs: wf.engine.list(undefined, 50) }) : this.json(res, 404, { error: 'workflows unavailable' });
      }
      const wfRun = /^\/api\/workflows\/runs\/([0-9a-f]{4,8})$/.exec(p);
      if (wfRun) {
        const wf = this.backend.workflows;
        try {
          return wf ? this.json(res, 200, { run: wf.engine.get(wfRun[1]) }) : this.json(res, 404, { error: 'workflows unavailable' });
        } catch (e: any) {
          return this.json(res, 404, { error: e?.message || 'not found' });
        }
      }
      if (p === '/api/history/search') {
        if (!this.backend.historySearch) return this.json(res, 404, { error: 'history unavailable' });
        const q = url.searchParams.get('q')?.slice(0, 500) || undefined;
        const chat = url.searchParams.get('chat');
        const chatId = chat ? Number(chat) : undefined;
        if (!q && chatId === undefined) return this.json(res, 400, { error: 'q or chat is required' });
        if (chatId !== undefined && !Number.isSafeInteger(chatId)) return this.json(res, 400, { error: 'bad chat' });
        const bot = url.searchParams.get('bot') || undefined;
        if (bot !== undefined && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(bot)) return this.json(res, 400, { error: 'bad bot' });
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        return this.json(res, 200, { events: await this.backend.historySearch({ query: q, chatId, bot, limit }) });
      }
      if (p === '/api/logs') {
        const n = Math.min(1000, Math.max(1, Number(url.searchParams.get('n')) || 200));
        return this.json(res, 200, { lines: recentLogs(n) });
      }
      return this.json(res, 404, { error: 'not found' });
    }

    if (method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });
    // State changes: same-origin + CSRF header bound to this browser session.
    if (!isSameOrigin(req.headers, this.origins())) return this.json(res, 403, { error: 'cross-origin request refused' });
    const csrf = req.headers[CSRF_HEADER];
    if (!verifyCsrf(this.tokens.current(), cookie, Array.isArray(csrf) ? csrf[0] : csrf)) return this.json(res, 403, { error: 'bad csrf token' });
    // Schedule create / edit / preview carry a JSON body; every other POST has none.
    const withBody = p === '/api/schedules' || p === '/api/schedules/preview' || /^\/api\/schedules\/[0-9a-f]{8}\/update$/.test(p);
    if (Number(req.headers['content-length'] || 0) > (withBody ? MAX_FORM_BODY : 1024)) return this.json(res, 413, { error: 'body too large' });
    if (withBody) return this.scheduleWrite(req, res, p);
    req.resume();

    if (p === '/api/logout') {
      res.setHeader('Set-Cookie', buildClearCookie(this.secure()));
      return this.json(res, 200, { ok: true });
    }
    const sm = /^\/api\/schedules\/([0-9a-f]{8})\/(pause|resume|remove|run)$/.exec(p);
    if (sm) {
      const sb = this.backend.schedules;
      if (!sb || !sb.has(sm[1])) return this.json(res, 404, { error: '找不到這個定時任務' });
      try {
        await sb.action(sm[1], sm[2] as 'pause' | 'resume' | 'remove' | 'run');
      } catch (e: any) {
        return this.json(res, 409, { error: String(e?.message || e) });
      }
      log(`dashboard: schedule ${sm[2]} ${sm[1]} from ${this.remote(req)}`);
      audit('dashboard.schedule', { id: sm[1], action: sm[2], remote: this.remote(req) });
      return this.json(res, 200, { ok: true });
    }
    const rm = /^\/api\/sessions\/([0-9a-f-]{36})\/resume$/.exec(p);
    if (rm) {
      if (!this.backend.resumeById) return this.json(res, 404, { error: 'not available' });
      const r = await this.backend.resumeById(rm[1]);
      log(`dashboard: resume ${rm[1].slice(0, 8)} from ${this.remote(req)}: ${r.ok ? 'ok' : r.message}`);
      audit('dashboard.resume', { session: rm[1], ok: r.ok, remote: this.remote(req) });
      return this.json(res, r.ok ? 200 : 409, r.ok ? { ok: true, message: r.message } : { error: r.message });
    }
    const m = /^\/api\/sessions\/([0-9a-f-]{36})\/(close|interrupt|term-link)$/.exec(p);
    if (!m) return this.json(res, 404, { error: 'not found' });
    const [, id, action] = m;
    if (!this.backend.isActiveSession(id)) return this.json(res, 404, { error: '找不到這個會話（可能已關閉）' });
    if (action === 'close') {
      log(`dashboard: close ${id.slice(0, 8)} from ${this.remote(req)}`);
      return this.json(res, 200, { ok: await this.backend.closeById(id) });
    }
    if (action === 'interrupt') {
      log(`dashboard: interrupt ${id.slice(0, 8)} from ${this.remote(req)}`);
      return this.json(res, 200, { ok: await this.backend.interruptById(id) });
    }
    // term-link: writable link for the browser that is already logged in.
    if (!this.backend.terminalOf(id)) return this.json(res, 409, { error: '這個會話目前沒有運作中的 tmux 終端' });
    const link = this.termLink(id, 'write');
    log(`dashboard: writable terminal link for ${id.slice(0, 8)} from ${this.remote(req)}`);
    audit('dashboard.term_link', { session: id, remote: this.remote(req) });
    return this.json(res, 200, { path: link.url.slice(this.baseUrl().length), exp: link.exp });
  }

  /** POST /api/schedules (create), /api/schedules/preview, /api/schedules/:id/update — JSON bodies, after the same auth/CSRF checks. */
  private async scheduleWrite(req: http.IncomingMessage, res: http.ServerResponse, p: string): Promise<void> {
    const sb = this.backend.schedules;
    if (!sb?.create || !sb.update || !sb.preview) {
      req.resume();
      return this.json(res, 404, { error: 'schedules unavailable' });
    }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
      req.resume();
      return this.json(res, 415, { error: 'expected application/json' });
    }
    let body: any;
    try {
      body = JSON.parse(await readBody(req, MAX_FORM_BODY));
    } catch {
      return this.json(res, 400, { error: 'bad JSON body' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res, 400, { error: 'bad JSON body' });
    try {
      if (p === '/api/schedules/preview') {
        return this.json(res, 200, { ...sb.preview(String(body.spec ?? ''), body.workdays ? (typeof body.calendar === 'string' && body.calendar.trim()) || true : undefined), tz: sb.tz });
      }
      if (p === '/api/schedules') {
        const v = sb.create(body);
        log(`dashboard: schedule create ${v.id} from ${this.remote(req)}`);
        audit('dashboard.schedule', { id: v.id, action: 'create', remote: this.remote(req) });
        return this.json(res, 200, { schedule: v });
      }
      const id = p.split('/')[3];
      if (!sb.has(id)) return this.json(res, 404, { error: '找不到這個定時任務' });
      const v = sb.update(id, body);
      log(`dashboard: schedule update ${id} from ${this.remote(req)}`);
      audit('dashboard.schedule', { id, action: 'update', remote: this.remote(req) });
      return this.json(res, 200, { schedule: v });
    } catch (e: any) {
      return this.json(res, 400, { error: String(e?.message || e) });
    }
  }

  private login(req: http.IncomingMessage, res: http.ServerResponse, url: URL, presented: string): void {
    const who = this.remote(req);
    if (this.limiter.blocked(who)) return this.page(res, 429, '嘗試次數過多，請稍後再試。');
    const token = this.tokens.current();
    if (!token || !safeEqual(presented, token)) {
      this.limiter.fail(who);
      warn(`dashboard: bad login token from ${who}`);
      audit('dashboard.login', { remote: who, ok: false });
      return this.page(res, 401, '登入連結無效或已輪換。請在主機上執行 <code>tgmux dashboard</code> 取得新連結。');
    }
    audit('dashboard.login', { remote: who, ok: true });
    url.searchParams.delete('token');
    url.searchParams.delete('t');
    const clean = url.pathname + (url.searchParams.size ? `?${url.searchParams}` : '');
    res.setHeader('Set-Cookie', buildSetCookie(mintSessionCookie(token), this.secure()));
    res.writeHead(303, { Location: clean.startsWith('/') && !clean.startsWith('//') ? clean : '/' });
    res.end();
  }

  /** GET /api/usage?since=7d&until=&by=day — read-only ledger summary. */
  private usage(res: http.ServerResponse, url: URL): void {
    if (!this.backend.usageSummary) return this.json(res, 404, { error: 'usage ledger unavailable' });
    const by = (url.searchParams.get('by') || 'day') as UsageGroupBy;
    if (!USAGE_GROUPS.includes(by)) return this.json(res, 400, { error: 'bad by' });
    let since: number;
    let until: number | undefined;
    try {
      since = parseTime(url.searchParams.get('since') || '7d');
      const u = url.searchParams.get('until');
      until = u ? parseTime(u) : undefined;
    } catch {
      return this.json(res, 400, { error: 'bad time' });
    }
    if (Date.now() - since > 366 * 86400_000) return this.json(res, 400, { error: 'range too large (max 366 days)' });
    return this.json(res, 200, this.backend.usageSummary({ since, until, by }));
  }

  private publicSettings() {
    const s = this.settings;
    return { host: s.host, port: this.port, publicUrl: s.publicUrl, termLinkMinutes: s.termLinkMinutes };
  }

  private agents() {
    return Object.entries(this.cfg.agents).map(([id, a]) => ({
      id,
      driver: a.driver,
      command: a.command.join(' '),
      description: a.description,
      default: id === this.cfg.defaultAgent,
      tmux: a.driver === 'claude-tmux' || a.driver === 'codex-tmux' || a.driver === 'tui',
      path: resolveExecutable(a.command[0]),
    }));
  }

  private file(res: http.ServerResponse, name: string, type: string): void {
    let body: Buffer;
    try {
      body = fs.readFileSync(path.join(WEB_DIR, name));
    } catch {
      return this.text(res, 404, 'not found');
    }
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length });
    res.end(body);
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    const s = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(s) });
    res.end(s);
  }

  private text(res: http.ServerResponse, status: number, body: string): void {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(body);
  }

  /** Minimal static message page (fixed strings only). */
  private page(res: http.ServerResponse, status: number, msg: string): void {
    const html = `<!doctype html><html lang="zh-Hant-TW"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>tgmux</title><link rel="stylesheet" href="/assets/style.css"><main class="narrow"><h1>tgmux</h1><p>${msg}</p></main></html>`;
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  }

  // ---------------------------------------------------------------- web terminal (WebSocket)

  private upgrade(req: http.IncomingMessage, socket: import('node:net').Socket, head: Buffer): void {
    const reject = (code: number, msg: string) => {
      socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const m = /^\/ws\/term\/([0-9a-f-]{36})$/.exec(new URL(req.url || '/', 'http://x').pathname);
    if (!m || !SESSION_ID_RE.test(m[1])) return reject(404, 'Not Found');
    if (!this.hostAllowed(req)) return reject(421, 'Misdirected Request');
    if (!wsOriginAllowed(req.headers, this.origins())) return reject(403, 'Forbidden');
    const sid = m[1];
    const cookieAtConnect = parseCookies(req.headers.cookie)[COOKIE_NAME];
    this.wss.handleUpgrade(req, socket, head, (ws) => this.terminalSession(ws, sid, cookieAtConnect, this.remote(req)));
  }

  private terminalSession(ws: WebSocket, sid: string, cookie: string | undefined, who: string): void {
    let grant: string | undefined;
    let writable = false;
    let authed = false;
    let unsubscribe: (() => void) | undefined;
    let authTimer2: NodeJS.Timeout | undefined;
    const enc = new FrameEncoder();

    const send = (o: unknown) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(o));
    const bye = (code: number, reason: string) => {
      send({ type: 'closed', reason });
      ws.close(code, reason);
    };

    /** Current access level: 'write' | 'read' | null. Re-evaluated so rotation and expiry bite on open sockets. */
    const access = (): TermScope | null => {
      const token = this.tokens.current();
      if (!this.backend.isActiveSession(sid)) return null;
      if (grant) {
        const g = verifyTermGrant(token, grant, sid);
        if (g.ok) return g.grant.scope;
      }
      return verifySessionCookie(token, cookie) ? 'read' : null;
    };

    const recheck = () => {
      if (ws.readyState !== ws.OPEN) return;
      const a = access();
      if (!a) return bye(4401, this.backend.isActiveSession(sid) ? 'expired' : 'session_closed');
      if (writable && a !== 'write') {
        writable = false;
        send({ type: 'mode', writable: false, reason: 'expired' });
      }
    };

    // Frames come from the session's shared capture loop; each viewer gets its own diff.
    const viewer = {
      onScreen: (screen: Screen, keys: string[]) => {
        if (ws.readyState !== ws.OPEN) return;
        const f = enc.encode(screen, keys);
        if (f) send(f);
      },
      onError: (e: any) => {
        if (e instanceof NoTerminal) return bye(4404, 'no_terminal');
        send({ type: 'error', message: '擷取畫面失敗' });
        warn('web terminal capture', e?.message);
      },
    };

    const authTimer = setTimeout(() => {
      if (!authed) bye(4401, 'auth_timeout');
    }, 5000);

    ws.on('message', async (data, isBinary) => {
      if (isBinary) return;
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!authed) {
        if (msg?.type !== 'auth') return bye(4400, 'expected_auth');
        clearTimeout(authTimer);
        if (typeof msg.k === 'string' && msg.k) grant = msg.k;
        const a = access();
        if (!a) return bye(4401, grant ? 'invalid_link' : 'unauthorized');
        authed = true;
        writable = a === 'write';
        const g = grant ? verifyTermGrant(this.tokens.current(), grant, sid) : undefined;
        log(`web terminal: ${sid.slice(0, 8)} opened (${writable ? 'writable' : 'read-only'}) from ${who}`);
        send({ type: 'hello', writable, exp: g?.ok ? g.grant.exp : undefined, session: sid.slice(0, 8) });
        authTimer2 = setInterval(recheck, 2000);
        unsubscribe = this.termHub.subscribe(sid, viewer);
        return;
      }
      // The client lost track (missed frame, tab woke up): next frame is a full one.
      if (msg?.type === 'resync') return enc.reset();
      if (!['keys', 'text', 'paste'].includes(msg?.type)) return;
      // Writes re-check the grant every time (expiry / rotation / session close).
      if (!writable || access() !== 'write') {
        writable = false;
        return send({ type: 'mode', writable: false, reason: 'read_only' });
      }
      const name = this.backend.terminalOf(sid);
      if (!name) return bye(4404, 'no_terminal');
      try {
        if (msg.type === 'keys' && Array.isArray(msg.keys)) await this.io.keys(name, msg.keys);
        else if (msg.type === 'text' && typeof msg.text === 'string') await this.io.text(name, msg.text);
        else if (msg.type === 'paste' && typeof msg.text === 'string') await this.io.paste(name, msg.text);
      } catch (e: any) {
        warn('web terminal input', e?.message);
      }
      this.termHub.poke(sid);
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      clearInterval(authTimer2);
      unsubscribe?.();
    });
    ws.on('error', () => {});
  }
}

/** The session has no live tmux pane (any more). */
class NoTerminal extends Error {}

/** Absolute path of an executable, or null. */
export function resolveExecutable(cmd: string | undefined): string | null {
  if (!cmd) return null;
  const ok = (f: string) => {
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return fs.statSync(f).isFile();
    } catch {
      return false;
    }
  };
  if (cmd.includes('/')) {
    const f = path.resolve(expandHome(cmd));
    return ok(f) ? f : null;
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const f = path.join(dir, cmd);
    if (ok(f)) return f;
  }
  return null;
}

const SECRET_KEY_RE = /(token|secret|passw|api[-_]?key|access[-_]?key|credential|cookie|auth|private)/i;

/** Deep copy with secret-looking values and env maps masked. */
export function redact(v: unknown, key = ''): unknown {
  if (key && SECRET_KEY_RE.test(key) && v !== null && typeof v !== 'object') return '••••••';
  if (Array.isArray(v)) {
    // Command-line style arrays: mask the value after a secret-looking flag (--api-key X, --token=X).
    return v.map((x, i) => {
      if (typeof x === 'string') {
        if (/^--?[\w-]+=/.test(x) && SECRET_KEY_RE.test(x.split('=')[0])) return `${x.split('=')[0]}=••••••`;
        const prev = v[i - 1];
        if (typeof prev === 'string' && /^--?[\w-]+$/.test(prev) && SECRET_KEY_RE.test(prev)) return '••••••';
      }
      return redact(x);
    });
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (/^env$/i.test(k) && x && typeof x === 'object') {
        out[k] = Object.fromEntries(Object.keys(x).map((ek) => [ek, '••••••']));
      } else out[k] = redact(x, k);
    }
    return out;
  }
  return v;
}

/** Start the dashboard if enabled; never throws (a busy port must not take the bot down). */
export async function startDashboard(cfg: Config, backend: DashboardBackend): Promise<Dashboard | undefined> {
  const s = dashboardSettings(cfg);
  if (!s.enabled) return undefined;
  const d = new Dashboard(cfg, backend, s);
  try {
    await d.start();
    return d;
  } catch (e: any) {
    warn(`dashboard failed to start on ${s.host}:${s.port}: ${e?.message || e}`);
    return undefined;
  }
}
