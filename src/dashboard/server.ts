import { decisionBot } from '../decide/service.js';
import { requestBot } from '../access/api.js';
import { botNames, botsOf, canSeeBot, inScope, isGlobalAdmin, primaryOf, seesAllBots, sessionFor, trim } from './scope.js';
import { runBot } from '../workflow/api.js';
import { parseChats } from '../schedule/commands.js';
import { redact, redactArgs, redactText } from './redact.js';
import { usageOf } from './usage.js';
export { redact };
import { driverKind } from '../config.js';
import { audit } from '../audit.js';
import { currentLocale, getDefaultLocale, isLocale, localeInfo, parseLocaleSetting, t, withLocale, type Locale } from '../i18n/index.js';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Config } from '../config.js';
import { expandHome, secrets } from '../config.js';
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
  verifyTermGrant,
  wsOriginAllowed,
  type TermScope,
  buildSetUserCookie,
  mintUserCookie,
  initTag,
  mintDeviceCookie,
  readSessionCookie,
  SESSION_HEADER,
  sessionId,
  type GrantLogin,
  type SessionInfo,
  type UserRole,
} from './auth.js';
import { baseUrl, dashboardSettings, isLoopbackHost, miniAppSettings, type DashboardSettings } from './settings.js';
import { INSTANCE, PING_PATH } from './public-url.js';
// ---- dashboard2: route registry, roles, Mini App login
import { adminsFor, allowedFor } from '../admin.js';
import { ApiError, RouteRegistry, requiredRole, roleAtLeast, routes as sharedRoutes, type Principal, type Role } from './routes.js';
import { DeviceLogin, LoginFiles, loginSite, OTP_SECRET, plain, type From, type Notice } from './device-login.js';
import { RevokedSessions } from './revoked.js';
import { failureKey } from '../api/webhook.js';
import { escapeHtml } from '../render.js';
import { verifyAgainstBots, verifySignature } from './miniapp.js';
import { clientAddress, registerCoreRoutes, type CoreBackend } from './core-api.js';
import type { ScheduleBackend } from '../schedule/index.js';
import { captureScreen, pasteText, sendKeys, sendText, MAX_PASTE, type Screen } from './terminal.js';
import { FrameEncoder, TerminalHub } from './termhub.js';
import { sessionKey } from './shell-gate.js';
import { parseTime } from '../history/cli.js';
import type { UsageGroupBy, UsageSummary } from '../usage/ledger.js';
// ---- data
import type { HistoryEvent } from '../history/types.js';
// ---- integrations (src/api/): pre-auth handler (bearer API, webhooks)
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
  usageSummary?(q: { since?: number; until?: number; by: UsageGroupBy; bot?: string }): UsageSummary;
  // ---- data (read-only API routes; UI can live in its own tab file)
  /** Full-text history search (local store). */
  historySearch?(q: { query?: string; chatId?: number; bot?: string; limit?: number }): Promise<HistoryEvent[]>;
  // ---- integrations (src/api/): runs before login/cookie checks — webhooks (token / HMAC) and the bearer-token API.
  // Their own auth, separate from dashboard cookies; cookie-authenticated routes use the registry instead.
  integrations?: { pre?: ApiHandler };
  // ---- dashboard2 (src/dashboard/core-api.ts): every member optional; missing = feature hidden
  /** Bot tokens for Mini App initData checks. Server-side only: never serialised. */
  botTokens?(): { name: string; token: string }[];
}

/** Everything the dashboard can use (legacy backend + core-api extras). */
export type FullBackend = DashboardBackend & CoreBackend;

export interface DashboardOptions {
  /** Feature routes registered by other packages (default: the process-wide registry). */
  routes?: RouteRegistry;
  /** Ed25519 key that signs initData, hex (tests; default: Telegram's). */
  telegramKey?: string;
  /** Where the secret of the one-time codes is (tests; default: the secret store). */
  otpSecret?: { has(): boolean; get(): string | undefined };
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

/** /assets/<file>.js|css, /assets/tabs/<tab>.js (per-tab modules) and /assets/fonts/<font>.woff2. */
const ASSET_RE = /^\/assets\/((?:tabs\/)?[a-z0-9][a-z0-9-]*(?=\.(?:js|css)$)|fonts\/[a-z0-9-]+(?=\.woff2$))\.(js|css|woff2)$/;
const ASSET_TYPES: Record<string, string> = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', woff2: 'font/woff2' };
/**
 * i18n: the dashboard's UI language for a request: X-Tgmux-Lang header (the page sends it),
 * else the tgmux_lang cookie, else Accept-Language when it is zh* / en, else the process default.
 */
export function requestLocale(req: Pick<http.IncomingMessage, 'headers'>): Locale {
  const h = parseLocaleSetting(String(req.headers['x-tgmux-lang'] ?? ''));
  if (h && h !== 'auto') return h;
  const c = /(?:^|;\s*)tgmux_lang=([^;]+)/.exec(String(req.headers.cookie ?? ''))?.[1];
  const fromCookie = parseLocaleSetting(c ?? '');
  if (fromCookie && fromCookie !== 'auto') return fromCookie;
  const al = String(req.headers['accept-language'] ?? '').split(',')[0]?.trim();
  const fromAl = parseLocaleSetting(al);
  if (fromAl && fromAl !== 'auto' && (req.headers['x-tgmux-lang'] === 'auto' || c === 'auto')) return fromAl;
  return getDefaultLocale();
}

/** Telegram Web runs Mini Apps in an iframe; only /app may be framed, and only by Telegram. */
const MINIAPP_FRAME = "frame-ancestors https://web.telegram.org https://*.telegram.org";

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const SESSION_ID_RE = /^[0-9a-f-]{36}$/;
const HOST_TERM_RE = /^tgmux-host-[0-9a-z]{1,12}$/;
const MAX_FORM_BODY = 16 * 1024;

/** A request's caller: role plus the session value the CSRF token is bound to. */
type Caller = Principal & { session: string; login: GrantLogin };
/** A session cookie that is good right now, and its name in the list of ended ones. */
type LiveSession = SessionInfo & { id: string };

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
  /** Built-in feature routes (core-api.ts); `extRoutes` holds other packages' routes. */
  readonly coreRoutes = new RouteRegistry();
  private extRoutes: RouteRegistry;
  private miniLimiter = new FailureLimiter(20, 60_000);
  private revoked: RevokedSessions;
  /** Login with one-time code and device key (device-login.ts). */
  readonly device: DeviceLogin;
  /** Requests for a challenge, per address: each one keeps some memory. */
  private challengeLimiter = new FailureLimiter(30, 60_000);
  /** initData in use: which clients logged in with it. */
  private initClients = new Map<string, { exp: number; clients: string[] }>();

  constructor(
    private cfg: Config,
    private backend: FullBackend,
    settings?: DashboardSettings,
    private io: TerminalIo = defaultIo,
    private opts: DashboardOptions = {},
  ) {
    this.settings = settings ?? dashboardSettings(cfg);
    this.tokens = new TokenSource(this.settings.tokenFile);
    const dir = path.join(path.dirname(this.settings.tokenFile), 'dashboard-login');
    this.revoked = new RevokedSessions(path.join(dir, 'ended.json'));
    const secret = opts.otpSecret ?? { has: () => secrets().has(OTP_SECRET), get: () => secrets().get(OTP_SECRET) };
    // An unreadable store turns this login off, not the login page.
    const quiet = <T>(fn: () => T): T | undefined => {
      try {
        return fn();
      } catch (e: any) {
        warn('dashboard login: secret store', e?.message);
        return undefined;
      }
    };
    this.device = new DeviceLogin({
      files: new LoginFiles(dir),
      hasSecret: () => quiet(() => secret.has()) ?? false,
      secret: () => quiet(() => secret.get()),
      site: () => {
        const s = loginSite(this.settings, this.port || this.settings.port);
        return 'origin' in s ? s : undefined;
      },
      notify: (n) => this.tellAdmins(n),
    });
    this.extRoutes = opts.routes ?? sharedRoutes;
    this.termHub = new TerminalHub(async (sid) => {
      // Host terminals (owner only) are tmux sessions named tgmux-host-*.
      const name = sid.startsWith('host:') ? this.backend.hostTerminals?.has(sid.slice(5)) && sid.slice(5) : this.backend.terminalOf(sid);
      if (!name) throw new NoTerminal(sid);
      return this.io.capture(name);
    });
    registerCoreRoutes(this.coreRoutes, {
      cfg: this.cfg,
      backend: this.backend,
      settings: this.settings,
      termLink: (id, scope, by, login) => this.termLink(id, scope, by, login),
      hostLink: (name) => `/host/${name}`,
      extRoutes: () => this.extRoutes.list(),
      io: this.io,
    });
  }

  async start(): Promise<number> {
    loadOrCreateToken(this.settings.tokenFile);
    const server = http.createServer((req, res) => {
      // i18n: API messages follow the UI language (header X-Tgmux-Lang / cookie tgmux_lang set by the language switch).
      withLocale(requestLocale(req), () => this.handle(req, res)).catch((e) => {
        warn('dashboard', e?.message || e);
        if (!res.headersSent) this.json(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    server.on('upgrade', (req, socket, head) => this.upgrade(req, socket as any, head));
    server.headersTimeout = 15_000;
    server.requestTimeout = 30_000;
    this.server = server;
    this.device.watch();
    this.device.start();
    return this.listen();
  }

  private async listen(): Promise<number> {
    const server = this.server!;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.settings.port, this.settings.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.port = (server.address() as any).port;
    log(`dashboard listening on ${this.settings.host}:${this.port}`);
    if (!isLoopbackHost(this.settings.host)) warn('dashboard is bound to a non-loopback address; anyone who can reach it only needs the token. Prefer 127.0.0.1 + SSH tunnel or a TLS reverse proxy.');
    return this.port;
  }

  /** Listen on another address without restarting the daemon; back on the old one if that fails. */
  async rebind(host: string, port: number): Promise<void> {
    const s = this.settings;
    if (host === s.host && port === s.port) return;
    const old = { host: s.host, port: s.port };
    const move = async (to: { host: string; port: number }) => {
      if (this.server!.listening) {
        await new Promise<void>((r) => {
          this.server!.close(() => r());
          for (const c of this.wss.clients) c.terminate(); // web terminals reconnect
          this.server!.closeAllConnections?.();
        });
      }
      Object.assign(s, to);
      await this.listen();
    };
    try {
      await move({ host, port });
    } catch (e) {
      await move(old);
      throw e;
    }
  }

  async close(): Promise<void> {
    this.termHub.close();
    this.device.stop();
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    // close() waits for in-flight requests (a sync trigger / webhook can hold one for minutes):
    // drop the connections right away so shutdown never waits on them.
    await new Promise<void>((r) => {
      if (!this.server) return r();
      this.server.close(() => r());
      this.server.closeAllConnections?.();
    });
  }

  baseUrl(): string {
    return baseUrl(this.settings, this.port || this.settings.port);
  }

  /** Writable terminal link (used by /term). The grant rides in the URL fragment, which browsers never send to servers. */
  termLink(sessionId: string, scope: TermScope = 'write', by?: number, login?: GrantLogin): { url: string; minutes: number; exp: number } {
    const token = this.tokens.current();
    if (!token) throw new Error('dashboard token unavailable');
    const minutes = this.settings.termLinkMinutes;
    // A guest is on no list, so leaving a list cannot end their link; the grant says so.
    const guest = !!by && !this.mayUse(by, sessionId);
    const { grant, exp } = mintTermGrant(token, sessionId, scope, minutes * 60_000, undefined, by, guest, login);
    if (guest) audit('dashboard.term_link_guest', { session: sessionId, userId: by, scope });
    return { url: `${this.baseUrl()}/term/${sessionId}#k=${grant}`, minutes, exp };
  }

  // ---------------------------------------------------------------- http

  private botOfSession(id: string): string | undefined {
    const s = this.backend.listSessions().find((x) => x.id === id) ?? this.backend.listClosed?.().find((x) => x.id === id);
    return s && (s.target.bot ?? this.cfg.bots?.[0]?.name ?? 'main');
  }

  /** Is this person still on a list that lets them use the bot of the session? */
  private mayUse(uid: number, sessionId: string): boolean {
    const bot = this.botOfSession(sessionId);
    return !!bot && (this.cfg.admins.includes(uid) || adminsFor(this.cfg, bot).includes(uid) || allowedFor(this.cfg, bot).includes(uid));
  }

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

  private remote(req: http.IncomingMessage): string {
    return req.socket.remoteAddress || '?';
  }

  /** Who a login limiter counts: behind a local proxy or tunnel everybody comes from 127.0.0.1. */
  private peer(req: http.IncomingMessage): string {
    return clientAddress(req, this.remote(req));
  }

  /** Every use of a session value goes through here: signed, not logged out, and its device not removed. */
  private session(value: string | undefined): LiveSession | null {
    const s = readSessionCookie(this.tokens.current(), value);
    if (!s) return null;
    const id = sessionId(value!, s);
    return this.ended({ id, iat: s.iat, device: s.device }) ? null : { ...s, id };
  }

  private ended(l: GrantLogin): boolean {
    return this.revoked.has(l.id, l.iat) || (!!l.device && !this.device.active(l.device));
  }

  private tellAdmins(n: Notice): void {
    const text = (loc: Locale) => {
      const v = Object.fromEntries(Object.entries(n).map(([k, x]) => [k, typeof x === 'number' ? x : escapeHtml(x)]));
      return t(`dashboard.otp.notice.${n.kind}`, v, loc);
    };
    void this.backend.notifyAdmins?.(text).catch((e: any) => warn('dashboard login notice', e?.message));
  }

  /**
   * Caller of a request: the cookie (browser) or the X-Tgmux-Session header (a Mini App
   * embedded in Telegram Web, where cross-site cookies are not sent). Mini App users are
   * re-checked against the live config on every request.
   */
  private caller(req: http.IncomingMessage): Caller | undefined {
    const h = req.headers[SESSION_HEADER];
    const fromHeader = Array.isArray(h) ? h[0] : h;
    const value = fromHeader || parseCookies(req.headers.cookie)[COOKIE_NAME];
    const s = this.session(value);
    if (!s || !value) return undefined;
    const login: GrantLogin = { id: s.id, iat: s.iat, ...(s.device ? { device: s.device } : {}) };
    if (s.kind === 'owner') return { role: 'owner', session: value, login };
    const role = this.userRole(s.userId!, s.bot!);
    // A user may keep a lower role than they logged in with, never a higher one.
    if (!role || (role === 'admin' && s.role === 'viewer')) return role ? { role: 'viewer', userId: s.userId, bot: s.bot, session: value, login } : undefined;
    return { role, userId: s.userId, bot: s.bot, session: value, login };
  }

  /** Role of a Telegram user right now (admins of the bot or globally; allowed users when viewers are on). */
  /** Telegram opens Mini Apps over https only: without an https publicUrl the Telegram login is off. */
  private miniAppOn(): boolean {
    return miniAppSettings(this.cfg).enabled && this.secure() && !!this.backend.botTokens;
  }

  private userRole(uid: number, bot: string): UserRole | undefined {
    const m = miniAppSettings(this.cfg);
    if (!this.miniAppOn()) return undefined;
    if (adminsFor(this.cfg, bot).includes(uid) || this.cfg.admins.includes(uid)) return 'admin';
    if (m.viewers && (allowedFor(this.cfg, bot).includes(uid) || this.cfg.allowedUsers.includes(uid))) return 'viewer';
    return undefined;
  }

  /** Would a login of this person show or manage more than this bot? */
  private reachesBeyond(who: Principal, bot: string): boolean {
    return botNames(this.cfg).some((n) => n !== bot && canSeeBot(this.cfg, who, n));
  }

  /** Chats of bots the caller manages; one that only a schedule names does not count. */
  private async knownChats(who: Principal, bot?: string): Promise<Set<number>> {
    const refs = (await this.backend.chats?.()) ?? [];
    return new Set(refs.filter((r) => !r.scheduleOnly && (bot ? r.bot === bot : canSeeBot(this.cfg, who, r.bot))).map((r) => r.chatId));
  }

  /** Admins of single bots only act on those bots, viewers only read about bots they may use (scope.ts). */
  private scoped(who: Caller, method: string, url: URL, body?: unknown): boolean {
    if (who.role === 'owner' || who.userId === undefined) return true;
    const primary = primaryOf(this.cfg);
    const b = this.backend;
    const bots = botsOf(method, url.pathname, url.searchParams, body, {
      session: (id) => this.botOfSession(id),
      schedule: (id) => {
        const s = b.schedules?.list().find((x) => x.id === id);
        return s && (s.target.bot ?? primary);
      },
      request: requestBot,
      decision: decisionBot,
      run: runBot,
      groupAgents: (bot) => {
        const g = this.cfg.bots?.find((x) => x.name === bot)?.groupCreation;
        return Array.isArray(g?.agents) ? g.agents.map(String) : [];
      },
    });
    // Viewers: the role of the route decides what they can read at all.
    if (who.role === 'viewer') return method === 'POST' || !bots || bots.every((x) => !!x && canSeeBot(this.cfg, who, x));
    return inScope(this.cfg, who.userId, bots);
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
    if (p === PING_PATH && method === 'GET') return this.json(res, 200, { tgmux: INSTANCE });
    const presented = url.searchParams.get('token') ?? url.searchParams.get('t');
    if (presented !== null && (method === 'GET' || method === 'HEAD')) return this.login(req, res, url, presented);

    if (method === 'GET' || method === 'HEAD') {
      if (p === '/') return this.file(res, 'index.html', 'text/html; charset=utf-8');
      if (p === '/app') {
        // Telegram Mini App entry: same shell, framable by Telegram Web only.
        res.removeHeader('X-Frame-Options');
        res.setHeader('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'].replace("frame-ancestors 'none'", MINIAPP_FRAME));
        return this.file(res, 'index.html', 'text/html; charset=utf-8');
      }
      if (/^\/term\/[0-9a-f-]{36}$/.test(p) || /^\/host\/tgmux-host-[0-9a-z]{1,12}$/.test(p)) {
        // Terminal pages may be embedded by our own pages (workbench, monitor room).
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'"));
        return this.file(res, 'term.html', 'text/html; charset=utf-8');
      }
      const cat = /^\/assets\/i18n\/([\w-]{2,10})\.json$/.exec(p);
      if (cat && isLocale(cat[1])) return this.file(res, `i18n/${cat[1]}.json`, 'application/json; charset=utf-8');
      const asset = ASSET_RE.exec(p);
      if (asset) return this.file(res, `${asset[1]}.${asset[2]}`, ASSET_TYPES[asset[2]]);
      if (p === '/favicon.ico') return this.text(res, 404, '');
    }

    if (!p.startsWith('/api/')) return this.text(res, 404, 'not found');
    if (p === '/api/auth/telegram' && method === 'POST') return this.miniAppLogin(req, res);
    if (p.startsWith('/api/auth/device/') && method === 'POST') return this.deviceLogin(req, res, p.slice('/api/auth/device/'.length));
    const who = this.caller(req);
    const cookie = who?.session;

    if (p === '/api/me' && method === 'GET') {
      const token = this.tokens.current();
      if (!who || !token) return this.json(res, 200, { authed: false, miniApp: this.miniAppOn(), deviceLogin: this.device.available(), locale: currentLocale(), defaultLocale: getDefaultLocale() });
      return this.json(res, 200, {
        authed: true,
        csrf: csrfFor(token, who.session),
        role: who.role,
        ...(who.userId ? { userId: who.userId, bot: who.bot, ...(who.role === 'admin' && !isGlobalAdmin(this.cfg, who.userId) ? { bots: (this.cfg.bots ?? []).map((x) => x.name).filter((n) => inScope(this.cfg, who.userId!, [n])) } : {}) } : {}),
        apis: [...this.coreRoutes.list(), ...this.extRoutes.list()],
        // i18n: the request's locale (header / cookie / process default) and the process default, for the UI's initial language.
        locale: currentLocale(),
        defaultLocale: getDefaultLocale(),
      });
    }
    if (!who || !cookie) return this.json(res, 401, { error: 'unauthorized' });
    const need = (r: Role) => roleAtLeast(who.role, r);

    if (method === 'GET') {
      if (!this.scoped(who, method, url)) return this.json(res, 403, { error: t('dashboard.api.otherBot') });
      const mine = (x: { target: { bot?: string } }) => canSeeBot(this.cfg, who, x.target.bot);
      if (p === '/api/sessions') return this.json(res, 200, { sessions: this.backend.listSessions().filter(mine).map((s) => sessionFor(s, who.role)) });
      if (p === '/api/sessions/closed') {
        if (!this.backend.listClosed) return this.json(res, 404, { error: 'not available' });
        return this.json(res, 200, { sessions: this.backend.listClosed().filter(mine).map((s) => sessionFor(s, who.role)) });
      }
      if (p === '/api/schedules') {
        const sb = this.backend.schedules;
        if (!sb) return this.json(res, 404, { error: 'schedules unavailable' });
        // Read-only viewers see when tasks run, not what they say (botmux public read-only).
        const seen = sb.list().filter(mine);
        const list = need('admin') ? seen : seen.map((x: any) => ({ ...x, prompt: t('dashboard.api.adminOnlyPrompt'), precondition: undefined, lastResult: undefined, lastError: undefined, doneNote: undefined }));
        const meta = need('admin') ? sb.meta?.() : undefined;
        return this.json(res, 200, { schedules: list, tz: sb.tz, ...(meta ? { meta: { ...meta, bots: meta.bots.filter((b) => canSeeBot(this.cfg, who, b)) } } : {}) });
      }
      const runs = /^\/api\/schedules\/([0-9a-f]{8})\/runs$/.exec(p);
      if (runs) {
        const sb = this.backend.schedules;
        if (!sb?.runs || !sb.has(runs[1])) return this.json(res, 404, { error: t('dashboard.api.noSchedule') });
        // The output of a precondition is host output, a reason can quote the answer: admins only.
        const list = sb.runs(runs[1]);
        return this.json(res, 200, { runs: need('admin') ? list : list.map((r) => ({ ...r, precondition: undefined, reason: undefined })), tz: sb.tz });
      }
      if (p === '/api/usage') return this.usage(res, url, who);
      // Everything below shows configuration, message content or logs: admins only.
      const legacyAdmin = p === '/api/agents' || p === '/api/config' || p === '/api/history/search' || p === '/api/logs';
      if (legacyAdmin && !need('admin')) return this.json(res, 403, { error: t('dashboard.api.needAdmin') });
      if (p === '/api/agents') return this.json(res, 200, { agents: seesAllBots(this.cfg, who) ? this.agents() : this.agents().map(({ id, description }) => ({ id, description })) });
      if (p === '/api/config') return this.json(res, 200, { config: redact(this.cfg), dashboard: this.publicSettings() });
      if (p === '/api/history/search') {
        if (!this.backend.historySearch) return this.json(res, 404, { error: 'history unavailable' });
        const q = url.searchParams.get('q')?.slice(0, 500) || undefined;
        const chat = url.searchParams.get('chat');
        const chatId = chat ? Number(chat) : undefined;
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
      return this.dispatch(req, res, url, who);
    }

    if (method !== 'POST') return this.json(res, 405, { error: 'method not allowed' });
    // State changes: same-origin + CSRF header bound to this browser session.
    if (!isSameOrigin(req.headers, this.origins())) return this.json(res, 403, { error: 'cross-origin request refused' });
    const csrf = req.headers[CSRF_HEADER];
    if (!verifyCsrf(this.tokens.current(), cookie, Array.isArray(csrf) ? csrf[0] : csrf)) return this.json(res, 403, { error: 'bad csrf token' });
    if (p === '/api/logout') {
      req.resume();
      this.backend.shellGate?.lock(sessionKey(cookie));
      // The cookie is only cleared in this browser; a copy of it has to stop working too.
      const other = this.session(parseCookies(req.headers.cookie)[COOKIE_NAME]);
      this.revoked.add([who.login.id, ...(other ? [other.id] : [])]);
      audit('dashboard.logout', { remote: this.peer(req), role: who.role, userId: who.userId });
      res.setHeader('Set-Cookie', buildClearCookie(this.secure()));
      return this.json(res, 200, { ok: true });
    }
    const legacyPost = /^\/api\/schedules(\/preview|\/[0-9a-f]{8}\/(update|pause|resume|remove|run))?$/.test(p) || /^\/api\/sessions\/[0-9a-f-]{36}\/(resume|close|interrupt|term-link)$/.test(p);
    if (!legacyPost) return this.dispatch(req, res, url, who);
    if (!need('admin')) {
      req.resume();
      return this.json(res, 403, { error: t('dashboard.api.readOnly') });
    }
    // Schedule create / edit / preview carry a JSON body; every other POST has none.
    const withBody = p === '/api/schedules' || p === '/api/schedules/preview' || /^\/api\/schedules\/[0-9a-f]{8}\/update$/.test(p);
    if (Number(req.headers['content-length'] || 0) > (withBody ? MAX_FORM_BODY : 1024)) return this.json(res, 413, { error: 'body too large' });
    if (withBody) return this.scheduleWrite(req, res, url, who);
    req.resume();
    if (!this.scoped(who, method, url)) return this.json(res, 403, { error: t('dashboard.api.otherBot') });
    const sm = /^\/api\/schedules\/([0-9a-f]{8})\/(pause|resume|remove|run)$/.exec(p);
    if (sm) {
      const sb = this.backend.schedules;
      if (!sb || !sb.has(sm[1])) return this.json(res, 404, { error: t('dashboard.api.noSchedule') });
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
    if (!this.backend.isActiveSession(id)) return this.json(res, 404, { error: t('dashboard.api.noSession') });
    if (action === 'close') {
      log(`dashboard: close ${id.slice(0, 8)} from ${this.remote(req)}`);
      return this.json(res, 200, { ok: await this.backend.closeById(id) });
    }
    if (action === 'interrupt') {
      log(`dashboard: interrupt ${id.slice(0, 8)} from ${this.remote(req)}`);
      return this.json(res, 200, { ok: await this.backend.interruptById(id) });
    }
    // term-link: writable link for the browser that is already logged in.
    if (!this.backend.terminalOf(id)) return this.json(res, 409, { error: t('dashboard.api.noTerminal') });
    const link = this.termLink(id, 'write', who.userId, who.login);
    log(`dashboard: writable terminal link for ${id.slice(0, 8)} from ${this.remote(req)}`);
    audit('dashboard.term_link', { session: id, remote: this.remote(req) });
    return this.json(res, 200, { path: link.url.slice(this.baseUrl().length), exp: link.exp });
  }

  /** POST /api/schedules (create), /api/schedules/preview, /api/schedules/:id/update — JSON bodies, after the same auth/CSRF checks. */
  private async scheduleWrite(req: http.IncomingMessage, res: http.ServerResponse, url: URL, who: Caller): Promise<void> {
    const p = url.pathname;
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
    if (!this.scoped(who, 'POST', url, body)) return this.json(res, 403, { error: t('dashboard.api.otherBot') });
    if (who.role !== 'owner' && p !== '/api/schedules/preview') {
      // A precondition is a shell command on the host, outside every sandbox.
      const had: any = p === '/api/schedules' ? undefined : sb.list().find((x) => x.id === p.split('/')[3]);
      const same = (k: string, was: unknown) => body[k] === undefined || String(body[k] ?? '').trim() === String(was ?? '').trim();
      if (!same('precondition', had?.precondition) || (!had?.precondition && !same('ifTimeout', ''))) return this.json(res, 403, { error: t('dashboard.api.ownerPrecondition') });
      // Whose rights the task runs with: whatever a single bot's admin writes runs as themselves.
      if (!isGlobalAdmin(this.cfg, who.userId)) {
        const other = (v: unknown) => v !== undefined && v !== null && String(v).trim() !== '' && Number(v) !== who.userId;
        // The form sends the maker of the task along; that stays as it is.
        const maker = had?.createdBy?.userId;
        if (other(body.runAs) || (other(body.creatorId) && Number(body.creatorId) !== maker) || (had?.runAsSource === 'claim' && other(had.runAs))) return this.json(res, 403, { error: t('dashboard.api.runAsSelf') });
        body.runAs = who.userId;
        if (maker) delete body.creatorId;
        else body.creatorId = who.userId;
        // Only chats the bot itself has seen: another chat may belong to somebody else's bot.
        let to: number[];
        try {
          to = [...(had ? [] : [Number(body.chatId)]), ...(typeof body.chats === 'string' ? parseChats(body.chats).map((x) => x.chatId) : [])];
        } catch (e: any) {
          return this.json(res, 400, { error: String(e?.message || e) });
        }
        const known = to.length ? await this.knownChats(who, String(had ? had.target.bot ?? primaryOf(this.cfg) : body.bot)) : new Set();
        // Chats the task already goes to may stay.
        const kept = new Set(((had?.alsoTo ?? []) as { chatId: number }[]).map((x) => x.chatId));
        const bad = to.find((id) => !known.has(id) && !kept.has(id));
        if (bad !== undefined) return this.json(res, 403, { error: t('dashboard.api.scheduleChat', { id: String(bad) }) });
      }
    }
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
      if (!sb.has(id)) return this.json(res, 404, { error: t('dashboard.api.noSchedule') });
      const v = sb.update(id, body);
      log(`dashboard: schedule update ${id} from ${this.remote(req)}`);
      audit('dashboard.schedule', { id, action: 'update', remote: this.remote(req) });
      return this.json(res, 200, { schedule: v });
    } catch (e: any) {
      return this.json(res, 400, { error: String(e?.message || e) });
    }
  }

  /** Registered routes: built-in features first, then other packages'. Auth (and CSRF for POST) already passed. */
  private async dispatch(req: http.IncomingMessage, res: http.ServerResponse, url: URL, who: Caller): Promise<void> {
    const method = req.method === 'HEAD' ? 'GET' : req.method || 'GET';
    let hit = this.coreRoutes.match(method, url.pathname);
    if (hit === undefined) hit = this.extRoutes.match(method, url.pathname);
    if (!hit || hit === 'method') {
      req.resume();
      return this.json(res, hit ? 405 : 404, { error: hit ? 'method not allowed' : 'not found' });
    }
    const { def, params } = hit;
    if (!roleAtLeast(who.role, requiredRole(def))) {
      req.resume();
      return this.json(res, 403, { error: who.role === 'viewer' ? t('dashboard.api.readOnlyFeature') : t('dashboard.api.needOwner') });
    }
    let body: unknown;
    if (method === 'POST') {
      const limit = def.body ? def.maxBody ?? 64 * 1024 : 1024;
      if (Number(req.headers['content-length'] || 0) > limit) {
        req.resume();
        return this.json(res, 413, { error: 'body too large' });
      }
      if (def.body) {
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
          req.resume();
          return this.json(res, 415, { error: 'expected application/json' });
        }
        try {
          body = JSON.parse((await readBody(req, limit)) || '{}');
        } catch {
          return this.json(res, 400, { error: 'bad JSON body' });
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res, 400, { error: 'bad JSON body' });
      } else req.resume();
    }
    if (!this.scoped(who, method, url, body)) return this.json(res, 403, { error: t('dashboard.api.otherBot') });
    try {
      const allBots = seesAllBots(this.cfg, who);
      const canSee = (bot?: string) => canSeeBot(this.cfg, who, bot);
      let out: any = await def.handler({ req, url, params, body, who: { role: who.role, userId: who.userId, bot: who.bot }, remote: this.remote(req), sessionKey: sessionKey(who.session), login: who.login, canSee, allBots });
      if (method === 'GET') {
        if (!allBots) {
          const known = /^\/api\/(projects|whiteboards)\b/.test(url.pathname) ? await this.knownChats(who) : new Set<number>();
          out = trim(url.pathname, out, canSee, (id) => Number(id) < 0 && known.has(id as number));
        }
        if (url.pathname === '/api/hooks') out = { ...out, hooks: out.hooks.map((h: any) => ({ ...h, target: redactText(String(h.target)) })) };
      }
      return this.json(res, 200, out ?? { ok: true });
    } catch (e: any) {
      if (e instanceof ApiError) return this.json(res, e.status, { error: e.message, ...e.extra });
      if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) return this.json(res, e.status, { error: String(e.message), ...(e.field ? { field: e.field } : {}) });
      throw e;
    }
  }

  /**
   * POST /api/auth/telegram {initData, embedded?}: Telegram Mini App login. initData is checked
   * against each bot's token (HMAC "WebAppData", auth_date freshness); the user must be an admin
   * (or an allowed user when read-only viewers are on). The token itself never leaves the daemon.
   */
  private async miniAppLogin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const who = this.peer(req);
    const m = miniAppSettings(this.cfg);
    if (!this.miniAppOn() || !this.backend.botTokens) {
      req.resume();
      return this.json(res, 404, { error: t('dashboard.api.miniAppOff') });
    }
    if (!isSameOrigin(req.headers, this.origins())) {
      req.resume();
      return this.json(res, 403, { error: 'cross-origin request refused' });
    }
    if (this.miniLimiter.blocked(who)) {
      req.resume();
      return this.json(res, 429, { error: t('dashboard.api.tooMany') });
    }
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
      req.resume();
      return this.json(res, 415, { error: 'expected application/json' });
    }
    let body: any;
    try {
      body = JSON.parse(await readBody(req, 12 * 1024));
    } catch {
      return this.json(res, 400, { error: 'bad JSON body' });
    }
    const token = this.tokens.current();
    if (!token) return this.json(res, 503, { error: 'dashboard token unavailable' });
    const bots = this.backend.botTokens();
    const r = verifyAgainstBots(String(body?.initData ?? ''), bots, { maxAgeS: m.maxAgeS });
    if (!r.ok) {
      this.miniLimiter.fail(who);
      audit('dashboard.login', { remote: who, ok: false, via: 'miniapp', reason: r.reason });
      return this.json(res, 401, { error: r.reason === 'expired' ? t('dashboard.api.initDataExpired') : t('dashboard.api.initDataBad') });
    }
    const role = this.userRole(r.user.id, r.bot);
    if (!role) {
      this.miniLimiter.fail(who);
      audit('dashboard.login', { remote: who, ok: false, via: 'miniapp', userId: r.user.id, bot: r.bot, reason: 'not_allowed' });
      return this.json(res, 403, { error: t('dashboard.api.notAllowed', { id: r.user.id }) });
    }
    // Whoever has a bot's token can make initData for any user. For the primary bot that is the host's
    // own token; another bot's vouches for that bot only, beyond it Telegram's signature has to.
    const id = bots.find((b) => b.name === r.bot)!.token.split(':')[0];
    if (r.bot !== primaryOf(this.cfg) && this.reachesBeyond({ role, userId: r.user.id }, r.bot) && !verifySignature(r.fields, id, this.opts.telegramKey)) {
      this.miniLimiter.fail(who);
      audit('dashboard.login', { remote: who, ok: false, via: 'miniapp', userId: r.user.id, bot: r.bot, reason: 'unsigned' });
      return this.json(res, 403, { error: t('dashboard.api.primaryBotOnly', { bot: primaryOf(this.cfg) }) });
    }
    const init = initTag(token, r.fields.hash);
    if (!this.initDataFree(req, init, r.authDate, who)) {
      audit('dashboard.login', { remote: who, ok: false, via: 'miniapp', userId: r.user.id, bot: r.bot, reason: 'reused' });
      return this.json(res, 401, { error: t('dashboard.api.initDataUsed') });
    }
    const session = mintUserCookie(token, { role, userId: r.user.id, bot: r.bot, init });
    audit('dashboard.login', { remote: who, ok: true, via: 'miniapp', userId: r.user.id, bot: r.bot, role });
    log(`dashboard: Mini App login ${r.user.id} (${role}) via ${r.bot} from ${who}`);
    res.setHeader('Set-Cookie', buildSetUserCookie(session, this.secure()));
    return this.json(res, 200, { ok: true, role, userId: r.user.id, bot: r.bot, csrf: csrfFor(token, session), ...(body?.embedded === true ? { session } : {}) });
  }

  /**
   * May this initData log in (again)? Telegram hands the page the same one on every reload, so a second
   * use is normal, from the same client. Not after a logout, and not from another address or browser,
   * unless that one still has a session made from it (a phone that changed networks).
   */
  private initDataFree(req: http.IncomingMessage, init: string, authDate: number, remote: string): boolean {
    const now = Date.now();
    if (this.revoked.has(`init:${init}`, authDate)) return false;
    for (const [k, v] of this.initClients) if (v.exp <= now) this.initClients.delete(k);
    const client = `${failureKey(remote, undefined)} ${String(req.headers['user-agent'] ?? '')}`;
    const seen = this.initClients.get(init);
    // initData is never accepted for longer than a day.
    if (!seen) this.initClients.set(init, { exp: now + 25 * 3600_000, clients: [client] });
    else if (!seen.clients.includes(client)) {
      if (seen.clients.length >= 20 || this.caller(req)?.login.id !== `init:${init}`) return false;
      seen.clients.push(client);
    }
    return true;
  }

  /**
   * POST /api/auth/device/start|login: one-time code and device key. enroll/start|finish: a new device, with
   * the one-time code from the host's terminal, where it also has to be confirmed (device-cli.ts).
   */
  private async deviceLogin(req: http.IncomingMessage, res: http.ServerResponse, step: string): Promise<void> {
    const refuse = (status: number, error: string) => {
      req.resume();
      return this.json(res, status, { error });
    };
    if (!['start', 'login', 'enroll/start', 'enroll/finish'].includes(step)) return refuse(404, 'not found');
    const site = loginSite(this.settings, this.port || this.settings.port);
    // Exactly the address the keys belong to; browsers always send Origin with a POST.
    if (!('origin' in site) || req.headers.origin !== site.origin) return refuse(403, t('dashboard.otp.wrongAddress'));
    if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return refuse(415, 'expected application/json');
    const remote = this.peer(req);
    const from: From = { key: failureKey(remote, undefined), remote, agent: plain(req.headers['user-agent'], 160) };
    let body: any;
    try {
      body = JSON.parse((await readBody(req, MAX_FORM_BODY)) || '{}');
    } catch {
      return this.json(res, 400, { error: 'bad JSON body' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return this.json(res, 400, { error: 'bad JSON body' });
    const locked = () => this.json(res, 429, { error: t('dashboard.otp.locked') });
    if (step === 'start' || step === 'enroll/start') {
      if (this.challengeLimiter.blocked(from.key)) return locked();
      this.challengeLimiter.fail(from.key);
    }
    if (step === 'enroll/start') {
      const r = this.device.enrollBegin(body.code, from);
      return r === 'locked' ? locked() : r === 'failed' ? this.json(res, 403, { error: t('dashboard.otp.badEnrollCode') }) : this.json(res, 200, r);
    }
    if (step === 'enroll/finish') {
      const r = this.device.enrollFinish(body, from);
      return r ? this.json(res, 200, r) : this.json(res, 403, { error: t('dashboard.otp.enrollFailed') });
    }
    if (!this.device.available()) return this.json(res, 404, { error: t('dashboard.otp.off') });
    if (this.device.blocked(from.key)) return locked();
    if (step === 'start') return this.json(res, 200, this.device.begin());
    const token = this.tokens.current();
    if (!token) return this.json(res, 503, { error: 'dashboard token unavailable' });
    const r = this.device.login(body, from);
    if (!r.ok) return r.why === 'locked' ? locked() : this.json(res, 401, { error: t(r.why === 'expired' ? 'dashboard.otp.expired' : 'dashboard.otp.failed') });
    res.setHeader('Set-Cookie', buildSetCookie(mintDeviceCookie(token, r.device.id), this.secure()));
    return this.json(res, 200, { ok: true });
  }

  private login(req: http.IncomingMessage, res: http.ServerResponse, url: URL, presented: string): void {
    const who = this.peer(req);
    const token = this.tokens.current();
    // The right token always gets in; the limiter only slows down guessing.
    if (!token || !safeEqual(presented, token)) {
      if (this.limiter.blocked(who)) return this.page(res, 429, t('dashboard.page.tooMany'));
      this.limiter.fail(who);
      warn(`dashboard: bad login token from ${who}`);
      audit('dashboard.login', { remote: who, ok: false });
      return this.page(res, 401, t('dashboard.page.badLink'));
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
  private usage(res: http.ServerResponse, url: URL, who: Principal): void {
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
    const s = usageOf(this.backend, { since, until, by }, seesAllBots(this.cfg, who) ? undefined : botNames(this.cfg).filter((b) => canSeeBot(this.cfg, who, b)));
    return s ? this.json(res, 200, s) : this.json(res, 403, { error: t('dashboard.api.otherBot') });
  }

  private publicSettings() {
    const s = this.settings;
    return { host: s.host, port: this.port, publicUrl: s.publicUrl, termLinkMinutes: s.termLinkMinutes };
  }

  private agents() {
    return Object.entries(this.cfg.agents).map(([id, a]) => ({
      id,
      driver: a.driver,
      command: redactArgs(a.command).join(' '),
      description: a.description,
      default: id === this.cfg.defaultAgent,
      modelProxy: !!a.options?.modelProxy,
      tmux: ['claude-tmux', 'codex-tmux', 'tui'].includes(driverKind(a) ?? ''),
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
    // Fonts rarely change; without a cache every page load would flash the fallback font.
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, ...(type === 'font/woff2' ? { 'Cache-Control': 'private, max-age=86400' } : {}) });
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
    const html = `<!doctype html><html lang="${localeInfo(currentLocale()).html}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>tgmux</title><link rel="stylesheet" href="/assets/style.css"><main class="narrow"><h1>tgmux</h1><p>${msg}</p></main></html>`;
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  }

  // ---------------------------------------------------------------- web terminal (WebSocket)

  private upgrade(req: http.IncomingMessage, socket: import('node:net').Socket, head: Buffer): void {
    const reject = (code: number, msg: string) => {
      socket.end(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    // Not `new URL`: it throws on some request lines, and nothing here would catch that.
    const pathname = (req.url || '/').split('?')[0];
    const m = /^\/ws\/term\/([0-9a-f-]{36})$/.exec(pathname);
    const h = /^\/ws\/host\/(tgmux-host-[0-9a-z]{1,12})$/.exec(pathname);
    if ((!m || !SESSION_ID_RE.test(m[1])) && (!h || !HOST_TERM_RE.test(h[1]))) return reject(404, 'Not Found');
    if (!this.hostAllowed(req)) return reject(421, 'Misdirected Request');
    if (!wsOriginAllowed(req.headers, this.origins())) return reject(403, 'Forbidden');
    const sid = m ? m[1] : `host:${h![1]}`;
    const cookieAtConnect = parseCookies(req.headers.cookie)[COOKIE_NAME];
    this.wss.handleUpgrade(req, socket, head, (ws) => this.terminalSession(ws, sid, cookieAtConnect, this.remote(req), requestLocale(req)));
  }

  /** `loc`: the UI language at connect (tgmux_lang cookie; browsers can't set headers on a WebSocket). */
  private terminalSession(ws: WebSocket, sid: string, cookie: string | undefined, who: string, loc: Locale = getDefaultLocale()): void {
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

    const host = sid.startsWith('host:') ? sid.slice(5) : undefined;
    /** Role of the browser session (cookie, or `s` in the auth message for header-mode Mini Apps). */
    const sessionRole = (): Role | undefined => {
      const v = this.session(cookie);
      if (!v) return undefined;
      if (v.kind === 'owner') return 'owner';
      return this.userRole(v.userId!, v.bot!) === 'admin' && v.role === 'admin' ? 'admin' : 'viewer';
    };
    const alive = () => (host ? !!this.backend.hostTerminals?.has(host) : this.backend.isActiveSession(sid));
    /** Current access level: 'write' | 'read' | null. Re-evaluated so rotation and expiry bite on open sockets. */
    const access = (): TermScope | null => {
      const token = this.tokens.current();
      if (!alive()) return null;
      // Host shells: the token owner only, in a browser session unlocked from Telegram (shell-gate.ts).
      if (host) return cookie && sessionRole() === 'owner' && this.backend.shellGate?.open(sessionKey(cookie)) ? 'write' : null;
      if (grant) {
        const g = verifyTermGrant(token, grant, sid);
        if (g.ok) return g.grant.login && this.ended(g.grant.login) ? null : g.grant.uid && !g.grant.guest && !this.mayUse(g.grant.uid, sid) ? null : g.grant.scope;
      }
      const r = sessionRole();
      if (!r || !roleAtLeast(r, 'admin')) return null;
      const v = this.session(cookie);
      return r === 'owner' || inScope(this.cfg, v!.userId!, [this.botOfSession(sid)]) ? 'read' : null;
    };

    const recheck = () => {
      if (ws.readyState !== ws.OPEN) return;
      const a = access();
      if (!a) return bye(4401, !alive() ? 'session_closed' : host ? 'shell_locked' : 'expired');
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
        send({ type: 'error', message: t('dashboard.term.captureFailed', undefined, loc) });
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
        // Header-mode Mini App (no cookies in Telegram Web's iframe) passes its session here.
        if (!cookie && typeof msg.s === 'string' && msg.s.length < 512) cookie = msg.s;
        const a = access();
        if (!a) return bye(4401, host ? 'shell_locked' : grant ? 'invalid_link' : 'unauthorized');
        authed = true;
        writable = a === 'write';
        const g = grant ? verifyTermGrant(this.tokens.current(), grant, sid) : undefined;
        log(`web terminal: ${host ?? sid.slice(0, 8)} opened (${writable ? 'writable' : 'read-only'}) from ${who}`);
        send({ type: 'hello', writable, exp: g?.ok ? g.grant.exp : undefined, session: host ?? sid.slice(0, 8) });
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
      const name = host ?? this.backend.terminalOf(sid);
      if (!name) return bye(4404, 'no_terminal');
      // An empty message is no sign of somebody at the keyboard.
      if (host && (msg.keys?.length || msg.text)) this.backend.shellGate?.touch(sessionKey(cookie!));
      try {
        if (msg.type === 'keys' && Array.isArray(msg.keys)) await this.io.keys(name, msg.keys);
        else if (msg.type === 'text' && typeof msg.text === 'string') await this.io.text(name, msg.text);
        else if (msg.type === 'paste' && typeof msg.text === 'string') await this.io.paste(name, msg.text);
      } catch (e: any) {
        // The message quotes the tmux command, i.e. what was typed.
        warn('web terminal input', e?.code ?? e?.name);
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

/** Start the dashboard if enabled; never throws (a busy port must not take the bot down). */
export async function startDashboard(cfg: Config, backend: FullBackend): Promise<Dashboard | undefined> {
  const s = dashboardSettings(cfg);
  if (!s.enabled) return undefined;
  // UI development / screenshots: fixture versions of the APIs other packages provide.
  if (process.env.TGMUX_DASHBOARD_FIXTURES === '1') {
    const { registerFixtureRoutes } = await import('./fixtures.js');
    const added = registerFixtureRoutes(sharedRoutes);
    if (added.length) warn(`dashboard: FIXTURE data served for ${added.join(', ')} (TGMUX_DASHBOARD_FIXTURES=1)`);
  }
  const d = new Dashboard(cfg, backend, s);
  try {
    await d.start();
    return d;
  } catch (e: any) {
    warn(`dashboard failed to start on ${s.host}:${s.port}: ${e?.message || e}`);
    return undefined;
  }
}
