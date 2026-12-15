/**
 * One-time pairing codes: `tgmux setup` / `tgmux pair` mint a short code, the
 * owner DMs `/pair <code>` to the bot, and their Telegram user id is added to
 * allowedUsers (the first paired user also becomes an admin).
 *
 * Only a salted hash of the code is stored ($TGMUX_HOME/pairing.json, 0600).
 * Wrong guesses are rate-limited per user, and the code is burned after too
 * many wrong guesses overall.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureHome, paths } from './config.js';
import { ownList } from './access/opts.js';
import { t } from './i18n/index.js';

export const PAIR_TTL_MS = 10 * 60_000;
/** Wrong attempts a single user may make inside USER_WINDOW_MS. */
export const USER_MAX_FAILS = 5;
export const USER_WINDOW_MS = 15 * 60_000;
/** Wrong attempts (all users together) after which the active code is burned. */
export const CODE_MAX_FAILS = 10;

// No 0/O/1/I: codes get read aloud and retyped on phones.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LEN = 8;

interface PairingFile {
  salt: string;
  hash: string;
  expiresAt: number;
  failures: number;
}

export function pairingFile(): string {
  return path.join(paths.home, 'pairing.json');
}

function hashCode(salt: string, code: string): string {
  return crypto.createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

/** Upper-case and drop separators so `abcd-efgh`, `ABCD EFGH` and `ABCDEFGH` all match. */
export function normalizeCode(s: string): string {
  return s.toUpperCase().replace(/[\s\-_]/g, '');
}

export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Create a new code (replacing any previous one). Returns the plain code; only its hash is stored. */
export function mintPairingCode(now = Date.now(), ttlMs = PAIR_TTL_MS): { code: string; expiresAt: number } {
  ensureHome();
  let code = '';
  const bytes = crypto.randomBytes(CODE_LEN);
  for (let i = 0; i < CODE_LEN; i++) code += ALPHABET[bytes[i] % ALPHABET.length];
  const salt = crypto.randomBytes(16).toString('hex');
  const rec: PairingFile = { salt, hash: hashCode(salt, code), expiresAt: now + ttlMs, failures: 0 };
  writeAtomic(pairingFile(), JSON.stringify(rec) + '\n');
  return { code, expiresAt: rec.expiresAt };
}

function readPairing(): PairingFile | undefined {
  try {
    return JSON.parse(fs.readFileSync(pairingFile(), 'utf8'));
  } catch {
    return undefined;
  }
}

export function clearPairingCode(): void {
  try {
    fs.unlinkSync(pairingFile());
  } catch {}
}

/** Active (unexpired) code info, for `tgmux status` / doctor. Never returns the code. */
export function activePairing(now = Date.now()): { expiresAt: number } | undefined {
  const p = readPairing();
  return p && p.expiresAt > now ? { expiresAt: p.expiresAt } : undefined;
}

export type PairResult =
  | { ok: true; admin: boolean }
  | { ok: false; reason: 'no-code' | 'expired' | 'wrong' | 'burned' | 'rate-limited'; retryInMs?: number };

/** Per-user sliding window of wrong attempts. Lives in the daemon's memory. */
export class PairLimiter {
  private fails = new Map<number, number[]>();
  private awaiting = new Map<number, number>();

  /** Remember that `user` sent a bare /pair; their next message (within 5 minutes) is the code. */
  awaitCode(user: number, now = Date.now()): void {
    this.awaiting.set(user, now);
  }

  takeAwaiting(user: number, now = Date.now()): boolean {
    const t = this.awaiting.get(user);
    this.awaiting.delete(user);
    return t !== undefined && now - t < 5 * 60_000;
  }
  constructor(private max = USER_MAX_FAILS, private windowMs = USER_WINDOW_MS) {}

  private recent(user: number, now: number): number[] {
    const arr = (this.fails.get(user) || []).filter((t) => now - t < this.windowMs);
    if (arr.length) this.fails.set(user, arr);
    else this.fails.delete(user);
    return arr;
  }

  /** ms until this user may try again, or 0. */
  blockedFor(user: number, now = Date.now()): number {
    const arr = this.recent(user, now);
    return arr.length >= this.max ? arr[0] + this.windowMs - now : 0;
  }

  fail(user: number, now = Date.now()): void {
    this.fails.set(user, [...this.recent(user, now), now]);
  }

  reset(user: number): void {
    this.fails.delete(user);
  }
}

/**
 * Check `code` for `userId`. On success the code is consumed and the user is
 * written into config.json (allowedUsers, and admins if there is none yet).
 */
export function redeemPairingCode(userId: number, code: string, limiter: PairLimiter, now = Date.now(), bot?: string): PairResult {
  const wait = limiter.blockedFor(userId, now);
  if (wait > 0) return { ok: false, reason: 'rate-limited', retryInMs: wait };

  const p = readPairing();
  if (!p) {
    limiter.fail(userId, now);
    return { ok: false, reason: 'no-code' };
  }
  if (p.expiresAt <= now) {
    clearPairingCode();
    limiter.fail(userId, now);
    return { ok: false, reason: 'expired' };
  }
  const want = Buffer.from(p.hash, 'hex');
  const got = Buffer.from(hashCode(p.salt, normalizeCode(code)), 'hex');
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) {
    limiter.fail(userId, now);
    p.failures = (p.failures || 0) + 1;
    if (p.failures >= CODE_MAX_FAILS) {
      clearPairingCode();
      return { ok: false, reason: 'burned' };
    }
    writeAtomic(pairingFile(), JSON.stringify(p) + '\n');
    return { ok: false, reason: 'wrong' };
  }
  clearPairingCode();
  limiter.reset(userId);
  const { admin } = addAllowedUser(userId, bot);
  return { ok: true, admin };
}

/**
 * Read-modify-write config.json with the atomic 0600 writer, keeping every field the
 * callback does not touch as written (pairing, /admin).
 */
export function updateConfigFile<T>(mutate: (raw: Record<string, any>) => T): T {
  ensureHome();
  let raw: Record<string, any> = {};
  if (fs.existsSync(paths.config)) raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  const out = mutate(raw);
  writeAtomic(paths.config, JSON.stringify(raw, null, 2) + '\n');
  return out;
}

/**
 * Add a user to config.json, keeping every other field as written. The user goes into the global
 * lists, which every bot of the daemon without a list of its own reads (pair once, use every bot).
 * Only a bot with its own non-empty `bots[].allowedUsers` / `bots[].admins` gets the user there
 * instead: that bot is deliberately kept separate.
 */
export function addAllowedUser(userId: number, bot?: string): { admin: boolean } {
  return updateConfigFile((raw) => {
    const entry = bot && Array.isArray(raw.bots) ? raw.bots.find((b: any) => String(b?.name).toLowerCase() === bot.toLowerCase()) : undefined;
    const usersOwner = entry && ownList(entry.allowedUsers) ? entry : raw;
    const users: number[] = (usersOwner.allowedUsers || []).map(Number).filter(Number.isFinite);
    if (!users.includes(userId)) users.push(userId);
    usersOwner.allowedUsers = users;
    const adminsOwner = entry && ownList(entry.admins) ? entry : raw;
    const admins: number[] = (adminsOwner.admins || []).map(Number).filter(Number.isFinite);
    const admin = admins.length === 0 || admins.includes(userId);
    if (admins.length === 0) admins.push(userId);
    adminsOwner.admins = admins;
    return { admin };
  });
}

/** Bot reply text for a pairing attempt. */
export function pairReplyText(r: PairResult, userId: number): string {
  if (r.ok) {
    return t('chat.pairing.ok', { id: userId, admin: r.admin ? t('chat.pairing.okAdmin') : '' });
  }
  switch (r.reason) {
    case 'rate-limited':
      return t('chat.pairing.rateLimited', { min: Math.ceil((r.retryInMs || 0) / 60_000) });
    case 'no-code':
      return t('chat.pairing.noCode');
    case 'expired':
      return t('chat.pairing.expired');
    case 'burned':
      return t('chat.pairing.burned');
    default:
      return t('chat.pairing.wrong');
  }
}

/**
 * Entry point for tg.ts: if `text` is a `/pair` command from a not-yet-allowed
 * user, redeem it and return the reply; otherwise undefined.
 */
export function handlePairMessage(text: string, userId: number, limiter: PairLimiter, now = Date.now(), bot?: string): { paired: boolean; reply: string } | undefined {
  const m = text.trim().match(/^\/pair(?:@\w+)?(?:\s+([\s\S]*))?$/i);
  let code: string;
  if (m) {
    code = (m[1] || '').trim();
    if (!code) {
      // Bare /pair (e.g. tapped from the command menu): take the next message as the code.
      limiter.awaitCode(userId, now);
      return { paired: false, reply: t('chat.pairing.askCode') };
    }
  } else if (limiter.takeAwaiting(userId, now) && /^[A-Za-z0-9][A-Za-z0-9 _-]{3,20}$/.test(text.trim())) {
    code = text.trim();
  } else {
    return undefined;
  }
  const r = redeemPairingCode(userId, code, limiter, now, bot);
  return { paired: r.ok, reply: pairReplyText(r, userId) };
}
