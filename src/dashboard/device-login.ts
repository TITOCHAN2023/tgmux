/**
 * Second way to log in to the dashboard: a one-time code (totp.ts) AND a device key (webauthn.ts), both
 * every time. It gives the same session as the token link, so only somebody at a terminal of the host can
 * set it up (`tgmux dashboard otp …`, device-cli.ts). The daemon has no route, message or button for it.
 *
 * Files in <home>/dashboard-login/ (0600), each with one writer, so nothing is lost between two processes:
 *   login.json     terminal   the devices that count, and the address the keys belong to
 *   enroll.json    terminal   hash of the one-time enrolment code
 *   pending.json   daemon     the device that used the code; it counts once the terminal said yes
 *   state.json     daemon     last used code, key counters, lockout, devices the admins know of
 * The secret of the codes is in the encrypted secret store.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { audit } from '../audit.js';
import { log, warn } from '../log.js';
import { readPrivateFile, writePrivateFileAtomic } from '../secure-fs.js';
import { FailureLimiter, safeEqual } from './auth.js';
import { baseUrl, isLoopbackHost, type DashboardSettings } from './settings.js';
import { verifyTotp } from './totp.js';
import { ALGS, verifyAssertion, verifyRegistration, type Alg, type AssertionInput, type NewCredential } from './webauthn.js';

/** Name in the secret store. */
export const OTP_SECRET = 'dashboard-otp';
export const ENROLL_MS = 10 * 60_000;
/** Time to answer a challenge: type the code, then touch the device. */
export const CHALLENGE_MS = 3 * 60_000;
/** Failed logins per address before it has to wait ADDRESS_MS. */
export const ADDRESS_MAX = 5;
export const ADDRESS_MS = 10 * 60_000;
/** Failed logins from anywhere before nobody can log in this way; the wait doubles up to LOCK_MAX_MS. */
export const GLOBAL_MAX = 20;
export const LOCK_MS = 5 * 60_000;
export const LOCK_MAX_MS = 60 * 60_000;
/** After a lockout this many more failures bring the next one. */
const AGAIN = 5;
/** Without failures for this long the count starts again. */
const CALM_MS = 24 * 60 * 60_000;
const MAX_ATTEMPTS = 1000;

// ---------------------------------------------------------------- address

export interface Site {
  origin: string;
  rpId: string;
}

/** Where device keys work: https (or this machine as `localhost`), and a host name instead of an IP address. */
export function loginSite(s: Pick<DashboardSettings, 'host' | 'publicUrl' | 'port'>, port = s.port): Site | { problem: 'ip' | 'http'; url: string } {
  const url = s.publicUrl ?? (isLoopbackHost(s.host) ? `http://localhost:${port}` : baseUrl(s as DashboardSettings, port));
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { problem: 'http', url };
  }
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, ''))) return { problem: 'ip', url };
  if (u.protocol !== 'https:' && u.hostname !== 'localhost') return { problem: 'http', url };
  return { origin: u.origin, rpId: u.hostname };
}

// ---------------------------------------------------------------- files

export interface Device {
  /** Random, so that a session of a removed device never fits a later one. */
  id: string;
  name: string;
  credId: string;
  alg: Alg;
  spki: string;
  signCount: number;
  synced: boolean;
  addedAt: number;
}

export interface LoginFile {
  origin: string;
  rpId: string;
  /** Codes up to this time step are used up (the one typed during the setup). */
  minStep: number;
  devices: Device[];
}

interface EnrollFile {
  hash: string;
  exp: number;
  name?: string;
}

export interface PendingFile {
  /** Hash of the code that was used. */
  hash: string;
  cred: NewCredential;
  name: string;
  remote: string;
  /** Number shown on the device too. */
  check: string;
}

interface StateFile {
  /** Codes up to this step are used up, for the setup whose `minStep` is `base`. */
  lastStep: number;
  base?: number;
  used: Record<string, { n: number; at: number }>;
  lock?: { level: number; until: number };
  /** Devices the admins were told about: id → name. */
  known: Record<string, string>;
}

export class LoginFiles {
  private cached: { stamp: string; value: LoginFile | undefined } = { stamp: '', value: undefined };

  constructor(readonly dir: string) {}

  file(name: 'login' | 'enroll' | 'pending' | 'state'): string {
    return path.join(this.dir, `${name}.json`);
  }

  read<T>(name: 'login' | 'enroll' | 'pending' | 'state'): T | undefined {
    try {
      const v = JSON.parse(readPrivateFile(this.file(name)));
      return v && typeof v === 'object' ? v : undefined;
    } catch (e: any) {
      if (e?.code !== 'ENOENT') warn(`dashboard login: ${name}.json`, e?.message);
      return undefined; // unusable = not set up
    }
  }

  write(name: 'login' | 'enroll' | 'pending' | 'state', v: LoginFile | EnrollFile | PendingFile | StateFile): void {
    writePrivateFileAtomic(this.file(name), JSON.stringify(v, null, 1) + '\n');
  }

  remove(...names: ('login' | 'enroll' | 'pending')[]): void {
    for (const n of names) fs.rmSync(this.file(n), { force: true });
  }

  /** login.json, read again only when it changed: every request of such a session looks at it. */
  login(): LoginFile | undefined {
    let stamp = '';
    try {
      const st = fs.lstatSync(this.file('login'));
      stamp = `${st.ino}:${st.mtimeMs}:${st.size}:${st.mode}`;
    } catch {}
    if (stamp !== this.cached.stamp) {
      const v = stamp ? this.read<LoginFile>('login') : undefined;
      this.cached = { stamp, value: v && Array.isArray(v.devices) ? v : undefined };
    }
    return this.cached.value;
  }
}

// ---------------------------------------------------------------- enrolment code

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** 12 characters, 60 bits: too many to try within ENROLL_MS, few enough to type on a phone. */
export function newEnrollCode(): string {
  const c = [...crypto.randomBytes(12)].map((b) => CODE_ALPHABET[b & 31]).join('');
  return c.replace(/(.{4})(?=.)/g, '$1-');
}

export const hashCode = (code: string): string =>
  crypto.createHash('sha256').update(`enroll:${code.toUpperCase().replace(/[^A-Z0-9]/g, '')}`).digest('hex');

/** Text from a browser that ends up in a terminal or a message: printable characters only. */
export const plain = (s: unknown, max: number): string =>
  String(s ?? '').replace(/[^\p{L}\p{M}\p{N}\p{P}\p{S} ]/gu, '').trim().slice(0, max);

/** "Safari, iPhone" from a User-Agent. */
export function deviceName(ua: string): string {
  const os = /iPhone|iPad|Android|Windows|CrOS|Mac OS X|Linux/.exec(ua)?.[0].replace('Mac OS X', 'Mac').replace('CrOS', 'ChromeOS');
  const br = [['Edg', 'Edge'], ['OPR', 'Opera'], ['SamsungBrowser', 'Samsung Internet'], ['Firefox', 'Firefox'], ['FxiOS', 'Firefox'], ['CriOS', 'Chrome'], ['Chrome', 'Chrome'], ['Safari', 'Safari']].find(([k]) => ua.includes(`${k}/`))?.[1];
  return [br, os].filter(Boolean).join(', ') || '?';
}

// ---------------------------------------------------------------- the daemon's side

export interface From {
  /** What failures are counted by (failureKey). */
  key: string;
  remote: string;
  agent: string;
}

export type Notice =
  | { kind: 'login'; device: string; remote: string; agent: string }
  | { kind: 'lockedAddress'; remote: string; minutes: number }
  | { kind: 'lockedAll'; minutes: number }
  | { kind: 'added' | 'removed'; device: string };

export interface DeviceLoginDeps {
  files: LoginFiles;
  hasSecret(): boolean;
  secret(): string | undefined;
  site(): Site | undefined;
  notify(n: Notice): void;
  now?(): number;
}

interface Attempt {
  kind: 'get' | 'create';
  challenge: string;
  exp: number;
  /** Enrolment: the code it was started with. */
  hash?: string;
}

export type LoginResult = { ok: true; device: Device } | { ok: false; why: 'locked' | 'expired' | 'failed' };

export class DeviceLogin {
  private attempts = new Map<string, Attempt>();
  private byAddress = new FailureLimiter(ADDRESS_MAX, ADDRESS_MS);
  private fails = 0;
  private lastFail = 0;
  private state: StateFile;
  /** Enrolment codes that were used, should the terminal's cleanup be missed. */
  private spent = new Set<string>();
  /** Stands in for the key of an unknown device, so that it takes as long as a known one. */
  private dummy = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  private timer?: NodeJS.Timeout;

  constructor(private d: DeviceLoginDeps) {
    const s = d.files.read<StateFile>('state');
    this.state = { lastStep: Number(s?.lastStep) || 0, base: s?.base, used: s?.used ?? {}, lock: s?.lock, known: s?.known ?? {} };
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  private save(): void {
    this.d.files.write('state', this.state);
  }

  /** The setup, if it can be used at the current address. */
  private ready(): LoginFile | undefined {
    const f = this.d.files.login();
    // Keys belong to one address. If it was changed since (`/dash url`), they do not follow.
    return f && f.devices.length && this.d.site()?.origin === f.origin && this.d.hasSecret() ? f : undefined;
  }

  available(): boolean {
    return !!this.ready();
  }

  /** Is a session of this device still good? Not after `remove` or `off`. */
  active(device: string): boolean {
    return !!this.d.files.login()?.devices.some((x) => x.id === device);
  }

  // ---------------------------------------------------------------- lockout

  private lockedAll(): boolean {
    return (this.state.lock?.until ?? 0) > this.now();
  }

  blocked(key: string): boolean {
    return this.lockedAll() || this.byAddress.blocked(key, this.now());
  }

  private failAddress(from: From): void {
    const now = this.now();
    this.byAddress.fail(from.key, now);
    if (!this.byAddress.blocked(from.key, now)) return;
    audit('dashboard.device_login', { action: 'locked', scope: 'address', remote: from.remote });
    this.d.notify({ kind: 'lockedAddress', remote: from.remote, minutes: ADDRESS_MS / 60_000 });
  }

  private fail(from: From): void {
    const now = this.now();
    this.failAddress(from);
    if (now - this.lastFail > CALM_MS) this.fails = 0;
    this.lastFail = now;
    if (++this.fails < GLOBAL_MAX) return;
    this.fails = GLOBAL_MAX - AGAIN;
    const calm = now - (this.state.lock?.until ?? 0) > CALM_MS;
    const level = calm ? 1 : this.state.lock!.level + 1;
    const ms = Math.min(LOCK_MS * 2 ** (level - 1), LOCK_MAX_MS);
    this.state.lock = { level: Math.min(level, 10), until: now + ms };
    try {
      this.save(); // a restart does not end it
    } catch (e: any) {
      warn('dashboard login: lockout not saved', e?.message);
    }
    warn(`dashboard: login with code and device key locked for ${ms / 60_000} min`);
    audit('dashboard.device_login', { action: 'locked', scope: 'all', minutes: ms / 60_000 });
    this.d.notify({ kind: 'lockedAll', minutes: ms / 60_000 });
  }

  // ---------------------------------------------------------------- challenges

  private open(a: Omit<Attempt, 'challenge' | 'exp'>): { id: string; challenge: string } {
    const now = this.now();
    for (const [k, v] of this.attempts) if (v.exp <= now) this.attempts.delete(k);
    if (this.attempts.size >= MAX_ATTEMPTS) this.attempts.delete(this.attempts.keys().next().value!);
    const id = crypto.randomBytes(16).toString('base64url');
    const challenge = crypto.randomBytes(32).toString('base64url');
    this.attempts.set(id, { ...a, challenge, exp: now + CHALLENGE_MS });
    return { id, challenge };
  }

  /** A challenge can be answered once, right or wrong. */
  private take(id: unknown, kind: Attempt['kind']): Attempt | undefined {
    const a = typeof id === 'string' ? this.attempts.get(id) : undefined;
    if (!a || a.kind !== kind) return undefined;
    this.attempts.delete(id as string);
    return a.exp > this.now() ? a : undefined;
  }

  // ---------------------------------------------------------------- login

  begin(): Record<string, unknown> | undefined {
    const f = this.ready();
    if (!f) return undefined;
    // No list of keys: it would tell anybody which devices there are. The device finds its key by rpId.
    return { ...this.open({ kind: 'get' }), rpId: f.rpId, timeout: CHALLENGE_MS };
  }

  /** Nothing in here waits, so two requests cannot use the same code or slip past the limits. */
  login(body: { id?: unknown; code?: unknown; credential?: { id?: unknown } & AssertionInput }, from: From): LoginResult {
    const f = this.ready();
    if (!f) return { ok: false, why: 'failed' };
    if (this.blocked(from.key)) return { ok: false, why: 'locked' };
    const a = this.take(body?.id, 'get');
    if (!a) return { ok: false, why: 'expired' }; // nothing was tested
    const now = this.now();

    // Both are always checked; the answer does not say which one was wrong.
    if (this.state.base !== f.minStep) (this.state.base = f.minStep), (this.state.lastStep = 0); // a new setup has a new secret
    const secret = this.d.secret();
    const step = secret ? verifyTotp(secret, String(body.code ?? ''), now, Math.max(this.state.lastStep, f.minStep)) : undefined;
    const cred = body.credential;
    const device = f.devices.find((x) => x.credId === cred?.id);
    let counter = 0;
    let reason = device ? '' : 'unknown device';
    try {
      const key = device ? { ...device, signCount: Math.max(device.signCount, this.state.used[device.id]?.n ?? 0) } : { alg: -7 as Alg, spki: this.dummy, signCount: 0 };
      counter = verifyAssertion(cred ?? {}, key, { challenge: a.challenge, origin: f.origin, rpId: f.rpId }).signCount;
    } catch (e: any) {
      reason ||= String(e?.message || e);
    }
    if (step === undefined || !device || reason) {
      audit('dashboard.login', { remote: from.remote, ok: false, via: 'device', code: step !== undefined, reason: reason || 'code', device: device?.id });
      this.fail(from);
      return { ok: false, why: 'failed' };
    }
    this.state.lastStep = step;
    this.state.used = Object.fromEntries(Object.entries({ ...this.state.used, [device.id]: { n: counter, at: now } }).filter(([id]) => f.devices.some((x) => x.id === id)));
    delete this.state.lock;
    this.save(); // throws: no login whose code could be used again
    this.fails = 0;
    audit('dashboard.login', { remote: from.remote, ok: true, via: 'device', device: device.id, name: device.name });
    log(`dashboard: login with code and device key ${device.id} from ${from.remote}`);
    this.d.notify({ kind: 'login', device: device.name, remote: from.remote, agent: from.agent });
    return { ok: true, device };
  }

  // ---------------------------------------------------------------- enrolment (needs a code from the terminal)

  /** The enrolment the terminal is waiting for, if any. */
  private waiting(): EnrollFile | undefined {
    const e = this.d.files.read<EnrollFile>('enroll');
    return e && e.exp > this.now() && !this.spent.has(e.hash) && !this.d.files.read('pending') ? e : undefined;
  }

  enrollBegin(code: unknown, from: From): Record<string, unknown> | 'locked' | 'failed' {
    if (this.byAddress.blocked(from.key, this.now())) return 'locked';
    const hash = hashCode(String(code ?? ''));
    const f = this.d.files.login();
    const e = this.waiting();
    // Nobody asked for a device: there is no code to guess, and strangers cannot make the admins' phones ring.
    if (!e || !f || this.d.site()?.origin !== f.origin) return 'failed';
    if (!safeEqual(hash, e.hash)) {
      audit('dashboard.device_enroll', { action: 'refused', remote: from.remote });
      this.failAddress(from);
      return 'failed';
    }
    return {
      ...this.open({ kind: 'create', hash }),
      rp: { id: f.rpId, name: 'tgmux' },
      user: { id: crypto.randomBytes(16).toString('base64url'), name: `tgmux ${f.rpId}`, displayName: `tgmux ${f.rpId}` },
      algs: ALGS,
      exclude: f.devices.map((x) => x.credId),
      timeout: CHALLENGE_MS,
    };
  }

  /** Hands the new key to the terminal, which has to confirm it. Returns the number both sides show. */
  enrollFinish(body: { id?: unknown; credential?: { clientDataJSON?: unknown; attestationObject?: unknown } }, from: From): { check: string } | undefined {
    const a = this.take(body?.id, 'create');
    const f = this.d.files.login();
    const e = this.waiting();
    if (!a || !e || !safeEqual(a.hash, e.hash) || !f || this.d.site()?.origin !== f.origin) return undefined;
    let cred: NewCredential;
    try {
      cred = verifyRegistration(body.credential ?? {}, { challenge: a.challenge, origin: f.origin, rpId: f.rpId });
      if (f.devices.some((x) => x.credId === cred.credId)) throw new Error('already enrolled');
    } catch (err: any) {
      audit('dashboard.device_enroll', { action: 'refused', remote: from.remote, reason: String(err?.message || err) });
      return undefined;
    }
    this.spent.add(a.hash!);
    const check = String(crypto.createHash('sha256').update(`${cred.credId}:${cred.spki}`).digest().readUInt32BE() % 1_000_000).padStart(6, '0');
    this.d.files.write('pending', { hash: a.hash!, cred, name: e.name || plain(deviceName(from.agent), 60), remote: from.remote, check });
    audit('dashboard.device_enroll', { action: 'waiting', remote: from.remote });
    return { check };
  }

  // ---------------------------------------------------------------- changes made outside the daemon

  /** Tells the admins about every device that came or went, whoever wrote the file. */
  watch(): void {
    const now = Object.fromEntries((this.d.files.login()?.devices ?? []).map((x) => [String(x.id), String(x.name)]));
    const added = Object.keys(now).filter((id) => !Object.hasOwn(this.state.known, id));
    const removed = Object.keys(this.state.known).filter((id) => !Object.hasOwn(now, id));
    if (!added.length && !removed.length) return;
    const was = this.state.known;
    this.state.known = now;
    try {
      this.save();
    } catch (e: any) {
      warn('dashboard login: state not saved', e?.message);
    }
    for (const id of added) this.d.notify({ kind: 'added', device: now[id] });
    for (const id of removed) this.d.notify({ kind: 'removed', device: was[id] });
  }

  start(everyMs = 5000): void {
    this.timer ??= setInterval(() => this.watch(), everyMs).unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** For `tgmux dashboard otp status`. */
export function lockedUntil(files: LoginFiles): number {
  return files.read<StateFile>('state')?.lock?.until ?? 0;
}
export const lastUsed = (files: LoginFiles): Record<string, { at: number }> => files.read<StateFile>('state')?.used ?? {};
