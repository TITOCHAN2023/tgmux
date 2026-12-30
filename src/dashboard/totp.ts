/** Time-based one-time codes (RFC 6238 over RFC 4226): SHA-1, 30 s steps, 6 digits, as authenticator apps expect. */
import crypto from 'node:crypto';
import { safeEqual } from './auth.js';

export const STEP_S = 30;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of buf) {
    value = (value << 8) | b;
    for (bits += 8; bits >= 5; bits -= 5) out += ALPHABET[(value >>> (bits - 5)) & 31];
    value &= (1 << bits) - 1;
  }
  return bits ? out + ALPHABET[(value << (5 - bits)) & 31] : out;
}

export function fromBase32(s: string): Buffer {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const c of s.toUpperCase().replace(/[\s=-]/g, '')) {
    const i = ALPHABET.indexOf(c);
    if (i < 0) throw new Error('not base32');
    value = (value << 5) | i;
    if ((bits += 5) >= 8) out.push((value >>> (bits -= 8)) & 255);
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

/** 160 random bits, base32. */
export const newSecret = (): string => base32(crypto.randomBytes(20));

export function hotp(key: Buffer, counter: number, digits = 6): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', key).update(msg).digest();
  const n = mac.readUInt32BE(mac[19] & 15) & 0x7fffffff;
  return String(n % 10 ** digits).padStart(digits, '0');
}

export const stepAt = (now: number): number => Math.floor(now / 1000 / STEP_S);

/**
 * The time step a code belongs to (one step of clock drift each way), or undefined. Steps up to `after`
 * are used up: a code works once, and so does every older one. Always compares all three.
 */
export function verifyTotp(secret: string, code: string, now: number, after = 0): number | undefined {
  const key = fromBase32(secret);
  const cur = stepAt(now);
  let hit: number | undefined;
  for (const step of [cur - 1, cur, cur + 1]) {
    if (safeEqual(hotp(key, step), code) && step > after) hit = step;
  }
  return hit;
}

export function otpauthUri(secret: string, account: string): string {
  return `otpauth://totp/${encodeURIComponent(`tgmux:${account}`)}?secret=${secret}&issuer=tgmux&algorithm=SHA1&digits=6&period=${STEP_S}`;
}
