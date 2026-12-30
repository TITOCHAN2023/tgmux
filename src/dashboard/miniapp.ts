/**
 * Telegram Mini App (Web App) login: validate `initData` exactly as
 * https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app describes.
 *
 *   data_check_string = every received field except `hash`, sorted by key, "key=value" joined by "\n"
 *   secret_key        = HMAC_SHA256(key = "WebAppData", message = bot_token)
 *   valid             = hex(HMAC_SHA256(key = secret_key, message = data_check_string)) == hash
 *
 * plus an `auth_date` freshness check. That proves only that somebody with the bot's token made it;
 * `signature` (Ed25519, Telegram's own key) proves that Telegram did.
 * The bot token never leaves the daemon: the
 * browser sends initData, the server answers with a session.
 */
import crypto from 'node:crypto';

export interface MiniAppUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export type InitDataCheck =
  | { ok: true; user: MiniAppUser; authDate: number; fields: Record<string, string> }
  | { ok: false; reason: 'malformed' | 'no_hash' | 'bad_hash' | 'expired' | 'future' | 'no_user' };

/** Max initData size we accept (Telegram's is well under 4 KiB). */
export const MAX_INIT_DATA = 8192;

/** HMAC_SHA256(key = "WebAppData", message = botToken). */
export function webAppSecret(botToken: string): Buffer {
  return crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
}

/** Every field except `hash`, sorted by key, `key=value` lines. Values are the URL-decoded originals. */
export function dataCheckString(fields: Record<string, string>): string {
  return Object.keys(fields)
    .filter((k) => k !== 'hash')
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join('\n');
}

/** Parse the raw query string. Duplicate keys make it malformed (Telegram never sends them). */
export function parseInitData(initData: string): Record<string, string> | undefined {
  if (typeof initData !== 'string' || !initData || initData.length > MAX_INIT_DATA) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(initData)) {
    if (Object.hasOwn(out, k)) return undefined;
    out[k] = v;
  }
  return out;
}

/** Sign fields the way Telegram does (tests, fixtures). */
export function signInitData(fields: Record<string, string>, botToken: string): string {
  const hash = crypto.createHmac('sha256', webAppSecret(botToken)).update(dataCheckString(fields)).digest('hex');
  return new URLSearchParams({ ...fields, hash }).toString();
}

export function verifyInitData(initData: string, botToken: string, opts: { maxAgeS: number; now?: number }): InitDataCheck {
  const fields = parseInitData(initData);
  if (!fields) return { ok: false, reason: 'malformed' };
  const hash = fields.hash;
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'no_hash' };
  const want = crypto.createHmac('sha256', webAppSecret(botToken)).update(dataCheckString(fields)).digest();
  if (!crypto.timingSafeEqual(want, Buffer.from(hash, 'hex'))) return { ok: false, reason: 'bad_hash' };
  const authDate = Number(fields.auth_date);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) return { ok: false, reason: 'malformed' };
  const nowS = Math.floor((opts.now ?? Date.now()) / 1000);
  if (authDate > nowS + 60) return { ok: false, reason: 'future' };
  if (nowS - authDate > opts.maxAgeS) return { ok: false, reason: 'expired' };
  let user: MiniAppUser | undefined;
  try {
    user = fields.user ? JSON.parse(fields.user) : undefined;
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) return { ok: false, reason: 'no_user' };
  return { ok: true, user, authDate, fields };
}

/** Telegram's production key for `signature` (core.telegram.org/bots/webapps, "for third-party use"). */
export const TELEGRAM_KEY = 'e7bf03a2fa4602af4580703d88dda5bb59f32ed8b02a56c187fe7d34caed242d';
/** DER header of a raw Ed25519 public key (SPKI). */
const ED25519_SPKI = '302a300506032b6570032100';

/** Did Telegram itself sign these fields for this bot? */
export function verifySignature(fields: Record<string, string>, botId: string, publicKey = TELEGRAM_KEY): boolean {
  const sig = fields.signature;
  if (!sig || !/^[A-Za-z0-9_-]{86}$/.test(sig) || !/^\d+$/.test(botId)) return false;
  const { signature: _s, ...rest } = fields;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(ED25519_SPKI + publicKey, 'hex'), format: 'der', type: 'spki' });
    return crypto.verify(null, Buffer.from(`${botId}:WebAppData\n${dataCheckString(rest)}`), key, Buffer.from(sig, 'base64url'));
  } catch {
    return false;
  }
}

/** Try each bot's token (multi-bot daemons); the first that validates wins. */
export function verifyAgainstBots(initData: string, bots: { name: string; token: string }[], opts: { maxAgeS: number; now?: number }): (InitDataCheck & { ok: true; bot: string }) | Exclude<InitDataCheck, { ok: true }> {
  let last: Exclude<InitDataCheck, { ok: true }> = { ok: false, reason: 'bad_hash' };
  for (const b of bots) {
    const r = verifyInitData(initData, b.token, opts);
    if (r.ok) return { ...r, bot: b.name };
    // A good hash with a stale date is the real answer; keep looking only on hash mismatches.
    if (r.reason !== 'bad_hash') return r;
    last = r;
  }
  return last;
}

/** Default freshness window for initData (seconds). */
export const DEFAULT_INIT_MAX_AGE_S = 3600;
