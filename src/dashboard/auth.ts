/**
 * Dashboard authentication primitives. Pure functions over an explicit token
 * string / file path, so they can be unit-tested without a daemon.
 *
 * Model (aligned with botmux `dashboard current|rotate`):
 *  - One long-lived admin token in TGMUX_HOME/dashboard-token (0600).
 *  - `/?token=<token>` logs in: the browser gets an HttpOnly, SameSite=Strict
 *    cookie and is redirected to a URL without the token.
 *  - The cookie, the CSRF token and terminal links are all HMACs keyed by the
 *    admin token, so `tgmux dashboard rotate` invalidates every one of them.
 *  - Writable terminal links carry their own per-session, expiring grant.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

export const COOKIE_NAME = 'tgmux_dash';
export const CSRF_HEADER = 'x-tgmux-csrf';
/** How long a browser login stays valid. */
export const COOKIE_MAX_AGE_S = 30 * 24 * 3600;

export function generateToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

/** Constant-time string compare (length leak only). */
export function safeEqual(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    crypto.timingSafeEqual(ab, ab); // keep timing roughly uniform
    return false;
  }
  return crypto.timingSafeEqual(ab, bb);
}

function hmac(key: string, msg: string): string {
  return crypto.createHmac('sha256', key).update(msg).digest('base64url');
}

// ---------------------------------------------------------------- token file

export class UnsafeTokenFileError extends Error {}

/** Read the token; null when absent/empty. Refuses symlinks and group/world-accessible files. */
export function readTokenFile(file: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) throw new UnsafeTokenFileError(`${file} is not a regular file`);
  if (st.mode & 0o077) throw new UnsafeTokenFileError(`${file} is accessible by other users; run: chmod 600 ${file}`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new UnsafeTokenFileError(`${file} is not owned by the current user`);
  }
  const t = fs.readFileSync(file, 'utf8').trim();
  return t || null;
}

/** Atomically replace the token file (0600, never follows a symlink at the destination). */
export function writeTokenFile(file: string, token: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeSync(fd, token + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function loadOrCreateToken(file: string): string {
  const existing = readTokenFile(file);
  if (existing) return existing;
  const t = generateToken();
  writeTokenFile(file, t);
  return t;
}

export function rotateToken(file: string): string {
  readTokenFile(file); // fail closed on an unsafe existing file
  const t = generateToken();
  writeTokenFile(file, t);
  return t;
}

/** Re-reads the token file only when it changed, so `rotate` from the CLI takes effect immediately. */
export class TokenSource {
  private cached: string | null = null;
  private stamp = '';

  constructor(readonly file: string) {}

  current(): string | null {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.file);
    } catch {
      this.cached = null;
      this.stamp = '';
      return null;
    }
    const stamp = `${st.ino}:${st.mtimeMs}:${st.size}:${st.mode}`;
    if (stamp !== this.stamp) {
      try {
        this.cached = readTokenFile(this.file);
      } catch {
        this.cached = null; // unsafe file: nobody gets in
      }
      this.stamp = stamp;
    }
    return this.cached;
  }
}

// ---------------------------------------------------------------- browser session cookie

/**
 * Cookie value: `v1.<issuedAtSeconds>.<random>.<hmac>`. Stateless; dies with the token. The random part
 * keeps one browser's cookie unknown to others who have the token. Cookies from older versions have none.
 */
export function mintSessionCookie(token: string, now = Date.now()): string {
  const body = `${Math.floor(now / 1000)}.${crypto.randomBytes(16).toString('base64url')}`;
  return `v1.${body}.${hmac(token, `session:${body}`)}`;
}

const SESSION_RE = /^v1\.((\d{1,12})(\.[A-Za-z0-9_-]{22})?)\.([A-Za-z0-9_-]{43})$/;
const DEVICE_RE = /^v3\.((\d{1,12})\.[A-Za-z0-9_-]{22}\.([0-9a-f]{8}))\.([A-Za-z0-9_-]{43})$/;

export const hasNonce = (value: string): boolean => !!SESSION_RE.exec(value)?.[3] || DEVICE_RE.test(value);

/**
 * Login with one-time code and device key (device-login.ts): `v3.<iat>.<random>.<device>.<hmac>`. An owner
 * session like v1; naming the device lets the server end it when the device is removed.
 */
export function mintDeviceCookie(token: string, device: string, now = Date.now()): string {
  const body = `${Math.floor(now / 1000)}.${crypto.randomBytes(16).toString('base64url')}.${device}`;
  return `v3.${body}.${hmac(token, `device:${body}`)}`;
}

export function verifySessionCookie(token: string | null, value: string | undefined, now = Date.now()): boolean {
  if (!token || !value) return false;
  const m = SESSION_RE.exec(value);
  if (!m) return false;
  const iat = Number(m[2]);
  const nowS = Math.floor(now / 1000);
  if (iat > nowS + 60 || nowS - iat > COOKIE_MAX_AGE_S) return false;
  return safeEqual(m[4], hmac(token, `session:${m[1]}`));
}

export function buildSetCookie(value: string, secure: boolean): string {
  return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_S}${secure ? '; Secure' : ''}`;
}

export function buildClearCookie(secure: boolean): string {
  return `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/** CSRF token bound to one browser session (cookie) and the current admin token. */
export function csrfFor(token: string, cookie: string): string {
  return hmac(token, `csrf:${cookie}`);
}

export function verifyCsrf(token: string | null, cookie: string | undefined, presented: string | undefined): boolean {
  if (!token || !cookie || !presented) return false;
  return safeEqual(presented, csrfFor(token, cookie));
}

// ---------------------------------------------------------------- same-origin check

type Headers = Record<string, string | string[] | undefined>;

function first(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}

function originOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return u.origin;
  } catch {
    return undefined;
  }
}

/**
 * True when a state-changing browser request comes from our own pages.
 * `Origin` must match this server (Host header, or a configured public URL);
 * without `Origin`, `Sec-Fetch-Site: same-origin` is accepted. Neither → refuse.
 */
export function isSameOrigin(headers: Headers, extraOrigins: string[] = []): boolean {
  const origin = first(headers.origin);
  if (origin) {
    const o = originOf(origin);
    if (!o) return false; // includes "null"
    const host = first(headers.host);
    const allowed = new Set(extraOrigins.map(originOf).filter((x): x is string => !!x));
    if (host) {
      allowed.add(originOf(`http://${host}`) ?? '');
      allowed.add(originOf(`https://${host}`) ?? '');
    }
    return allowed.has(o);
  }
  return first(headers['sec-fetch-site']) === 'same-origin';
}

/** WebSocket handshakes from browsers always carry Origin; a missing one is a non-browser client. */
export function wsOriginAllowed(headers: Headers, extraOrigins: string[] = []): boolean {
  if (first(headers.origin) === undefined) return true;
  return isSameOrigin(headers, extraOrigins);
}

// ---------------------------------------------------------------- terminal grants

export type TermScope = 'read' | 'write';

export interface TermGrant {
  sid: string;
  scope: TermScope;
  /** Expiry, ms since epoch. */
  exp: number;
  nonce: string;
  /** Telegram user it was made for: void once that person may not use the bot any more. */
  uid?: number;
  /** That person was on no list of the bot when the link was made (a guest): only time ends it. */
  guest?: boolean;
  /** Made in a browser session of the dashboard: ends with it. */
  login?: GrantLogin;
}

/** The browser session a link was made in: its id (sessionId), and the device it logged in with. */
export interface GrantLogin {
  id: string;
  iat: number;
  device?: string;
}

/** `t1.<base64url(json)>.<hmac>`; keyed by the admin token so rotation revokes it. */
export function mintTermGrant(token: string, sid: string, scope: TermScope, ttlMs: number, now = Date.now(), uid?: number, guest = false, login?: GrantLogin): { grant: string; exp: number } {
  const g: TermGrant = { sid, scope, exp: now + ttlMs, nonce: crypto.randomBytes(9).toString('base64url'), ...(uid ? { uid, ...(guest ? { guest } : {}) } : {}), ...(login ? { login } : {}) };
  const payload = Buffer.from(JSON.stringify(g)).toString('base64url');
  return { grant: `t1.${payload}.${hmac(token, `term:${payload}`)}`, exp: g.exp };
}

export type GrantCheck = { ok: true; grant: TermGrant } | { ok: false; reason: 'malformed' | 'invalid' | 'expired' | 'session_mismatch' };

export function verifyTermGrant(token: string | null, value: string | undefined, sid: string, now = Date.now()): GrantCheck {
  if (!token || !value || value.length > 1024) return { ok: false, reason: 'malformed' };
  const m = /^t1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!m) return { ok: false, reason: 'malformed' };
  if (!safeEqual(m[2], hmac(token, `term:${m[1]}`))) return { ok: false, reason: 'invalid' };
  let g: TermGrant;
  try {
    g = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof g?.sid !== 'string' || (g.scope !== 'read' && g.scope !== 'write') || !Number.isSafeInteger(g.exp)) {
    return { ok: false, reason: 'malformed' };
  }
  if (g.sid !== sid) return { ok: false, reason: 'session_mismatch' };
  if (now >= g.exp) return { ok: false, reason: 'expired' };
  return { ok: true, grant: g };
}

// ---------------------------------------------------------------- brute-force brake

/** Fixed-window failure counter per key (remote address). */
export class FailureLimiter {
  private hits = new Map<string, { n: number; until: number }>();

  constructor(private max = 10, private windowMs = 60_000) {}

  blocked(key: string, now = Date.now()): boolean {
    const h = this.hits.get(key);
    return !!h && h.until > now && h.n >= this.max;
  }

  fail(key: string, now = Date.now()): void {
    const h = this.hits.get(key);
    if (!h || h.until <= now) this.hits.set(key, { n: 1, until: now + this.windowMs });
    else h.n++;
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.until <= now) this.hits.delete(k);
  }
}

// ---------------------------------------------------------------- Mini App user sessions (additive)
//
// Token logins keep the v1 cookie above and are the host "owner". A Telegram Mini App login
// (src/dashboard/miniapp.ts) gets a v2 cookie that names the Telegram user and the role it had
// at login; the server re-checks that role against the live config on every request, so
// removing someone from allowedUsers / admins takes effect at once. Both kinds die with the token.

/** How long a Mini App login stays valid (the Mini App logs in again whenever it is opened). */
export const USER_COOKIE_MAX_AGE_S = 24 * 3600;

export type UserRole = 'admin' | 'viewer';

export interface SessionInfo {
  kind: 'owner' | 'user';
  role: 'owner' | UserRole;
  userId?: number;
  bot?: string;
  iat: number;
  /** Device of a login with code and device key. */
  device?: string;
  /** Names the initData a Mini App login came from (initTag). */
  init?: string;
}

/** Names one initData, by its verified `hash`; not reversible without the token. */
export const initTag = (token: string, hash: string): string => hmac(token, `init:${hash}`).slice(0, 22);

/**
 * What a session is called in the list of ended ones (revoked.ts). Mini App sessions go by their
 * initData: reloading the page makes several from the same one, and they end together.
 */
export const sessionId = (value: string, s: SessionInfo): string =>
  s.init ? `init:${s.init}` : crypto.createHash('sha256').update(value).digest('base64url');

/** `v2.<iat>.<role>.<userId>.<bot>[.<initTag>].<hmac>`; without the tag: from an older version. */
export function mintUserCookie(token: string, u: { role: UserRole; userId: number; bot: string; init?: string }, now = Date.now()): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(u.bot)) throw new Error('bad bot name');
  if (!Number.isSafeInteger(u.userId) || u.userId <= 0) throw new Error('bad user id');
  const iat = Math.floor(now / 1000);
  const body = `${iat}.${u.role}.${u.userId}.${u.bot}${u.init ? `.${u.init}` : ''}`;
  return `v2.${body}.${hmac(token, `user:${body}`)}`;
}

/** Decode and verify a session cookie of either kind. */
export function readSessionCookie(token: string | null, value: string | undefined, now = Date.now()): SessionInfo | null {
  if (!token || !value) return null;
  if (value.startsWith('v1.')) {
    if (!verifySessionCookie(token, value, now)) return null;
    return { kind: 'owner', role: 'owner', iat: Number(value.split('.')[1]) };
  }
  const nowS = Math.floor(now / 1000);
  if (value.startsWith('v3.')) {
    const d = DEVICE_RE.exec(value);
    if (!d) return null;
    const iat = Number(d[2]);
    if (iat > nowS + 60 || nowS - iat > COOKIE_MAX_AGE_S || !safeEqual(d[4], hmac(token, `device:${d[1]}`))) return null;
    return { kind: 'owner', role: 'owner', iat, device: d[3] };
  }
  const m = /^v2\.((\d{1,12})\.(admin|viewer)\.(\d{1,16})\.([a-z0-9][a-z0-9_-]{0,31})(?:\.([A-Za-z0-9_-]{22}))?)\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!m) return null;
  const iat = Number(m[2]);
  if (iat > nowS + 60 || nowS - iat > USER_COOKIE_MAX_AGE_S) return null;
  if (!safeEqual(m[7], hmac(token, `user:${m[1]}`))) return null;
  const userId = Number(m[4]);
  if (!Number.isSafeInteger(userId)) return null;
  return { kind: 'user', role: m[3] as UserRole, userId, bot: m[5], iat, ...(m[6] ? { init: m[6] } : {}) };
}

export function buildSetUserCookie(value: string, secure: boolean): string {
  // Mini Apps on Telegram Web run in a cross-site iframe; there the page keeps the session in
  // memory and sends it as a header instead (X-Tgmux-Session), so the cookie stays Strict.
  return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${USER_COOKIE_MAX_AGE_S}${secure ? '; Secure' : ''}`;
}

/** Header a Mini App page uses when it cannot rely on cookies (embedded in Telegram Web). */
export const SESSION_HEADER = 'x-tgmux-session';
