/**
 * The server side of WebAuthn (passkeys) that the dashboard login needs, over node:crypto: read a new
 * credential and check an assertion (https://www.w3.org/TR/webauthn-3/ §7.1, §7.2). Attestation is not
 * asked for and not looked at: the person at the host's terminal confirms the device instead.
 */
import crypto from 'node:crypto';
import { safeEqual } from './auth.js';

export class WebAuthnError extends Error {}
const bad = (why: string): never => {
  throw new WebAuthnError(why);
};

// ---------------------------------------------------------------- CBOR (the subset CTAP2 allows: definite lengths, no tags, no floats)

type Cbor = number | string | Buffer | boolean | null | Cbor[] | Map<Cbor, Cbor>;

/** Reads one item; `end` is where it stops. */
export function readCbor(buf: Buffer, start = 0, depth = 0): { value: Cbor; end: number } {
  if (depth > 6) bad('cbor: too deep');
  let p = start;
  const take = (n: number): Buffer => {
    if (p + n > buf.length) bad('cbor: cut short');
    return buf.subarray(p, (p += n));
  };
  const head = take(1)[0];
  const major = head >> 5;
  const info = head & 31;
  if (major === 7) {
    if (info === 20 || info === 21) return { value: info === 21, end: p };
    if (info === 22) return { value: null, end: p };
    bad('cbor: unsupported value');
  }
  let n = info;
  if (info === 24) n = take(1)[0];
  else if (info === 25) n = take(2).readUInt16BE();
  else if (info === 26) n = take(4).readUInt32BE();
  else if (info > 26) bad('cbor: unsupported length');
  const child = (): Cbor => {
    const r = readCbor(buf, p, depth + 1);
    p = r.end;
    return r.value;
  };
  switch (major) {
    case 0:
      return { value: n, end: p };
    case 1:
      return { value: -1 - n, end: p };
    case 2:
      return { value: Buffer.from(take(n)), end: p };
    case 3:
      return { value: take(n).toString('utf8'), end: p };
    case 4: {
      const list: Cbor[] = [];
      for (let i = 0; i < n; i++) list.push(child());
      return { value: list, end: p };
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let i = 0; i < n; i++) {
        const k = child();
        if ((typeof k !== 'number' && typeof k !== 'string') || map.has(k)) bad('cbor: bad map key');
        map.set(k, child());
      }
      return { value: map, end: p };
    }
    default:
      return bad('cbor: unsupported type');
  }
}

// ---------------------------------------------------------------- keys

/** COSE algorithm numbers offered to the device, best first. */
export const ALGS = [-7, -8, -257] as const;
export type Alg = (typeof ALGS)[number];

/** COSE_Key → SPKI (DER, base64url). OpenSSL checks that an EC point is on the curve. */
export function coseToSpki(key: Cbor): { alg: Alg; spki: string } {
  if (!(key instanceof Map)) return bad('key: not a map');
  const bytes = (label: number, len?: number): string => {
    const v = key.get(label);
    if (!Buffer.isBuffer(v) || (len !== undefined && v.length !== len)) return bad('key: bad parameter');
    return v.toString('base64url');
  };
  const [kty, alg, crv] = [key.get(1), key.get(3), key.get(-1)];
  let jwk: crypto.webcrypto.JsonWebKey;
  if (kty === 2 && alg === -7 && crv === 1) jwk = { kty: 'EC', crv: 'P-256', x: bytes(-2, 32), y: bytes(-3, 32) };
  else if (kty === 1 && alg === -8 && crv === 6) jwk = { kty: 'OKP', crv: 'Ed25519', x: bytes(-2, 32) };
  else if (kty === 3 && alg === -257) jwk = { kty: 'RSA', n: bytes(-1), e: bytes(-2) };
  else return bad('key: unsupported algorithm');
  try {
    const k = crypto.createPublicKey({ key: jwk, format: 'jwk' });
    const bits = k.asymmetricKeyDetails?.modulusLength;
    if (bits !== undefined && (bits < 2048 || bits > 4096)) bad('key: RSA size');
    return { alg, spki: k.export({ type: 'spki', format: 'der' }).toString('base64url') };
  } catch (e) {
    if (e instanceof WebAuthnError) throw e;
    return bad('key: invalid');
  }
}

function verifySignature(alg: Alg, spki: string, data: Buffer, sig: Buffer): boolean {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' });
    return crypto.verify(alg === -8 ? null : 'sha256', data, alg === -7 ? { key, dsaEncoding: 'der' } : key, sig);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- what both ceremonies check

export interface Expected {
  /** base64url, as sent to the page. */
  challenge: string;
  origin: string;
  rpId: string;
}

/** Strict base64url; '' and non-strings are refused. */
export function b64(v: unknown, what: string): Buffer {
  if (typeof v !== 'string' || !v || !/^[A-Za-z0-9_-]+$/.test(v)) return bad(`${what}: not base64url`);
  return Buffer.from(v, 'base64url');
}

function checkClientData(raw: Buffer, type: string, want: Expected): void {
  let c: any;
  try {
    c = JSON.parse(raw.toString('utf8'));
  } catch {
    return bad('clientData: not JSON');
  }
  if (c?.type !== type) bad('clientData: type');
  if (!safeEqual(c.challenge, want.challenge)) bad('clientData: challenge');
  if (c.origin !== want.origin) bad('clientData: origin');
  if (c.crossOrigin === true || c.topOrigin !== undefined) bad('clientData: embedded in another site');
}

interface AuthData {
  signCount: number;
  /** The key can be copied to other devices by the account it belongs to (iCloud Keychain, Google …). */
  synced: boolean;
  attested?: Buffer;
  extensions: boolean;
}

function readAuthData(a: Buffer, rpId: string): AuthData {
  if (a.length < 37) bad('authData: cut short');
  if (!crypto.timingSafeEqual(a.subarray(0, 32), crypto.createHash('sha256').update(rpId).digest())) bad('authData: rpId');
  const flags = a[32];
  if (!(flags & 0x01)) bad('authData: nobody present');
  if (!(flags & 0x04)) bad('authData: person not verified');
  return { signCount: a.readUInt32BE(33), synced: !!(flags & 0x08), ...(flags & 0x40 ? { attested: a.subarray(37) } : {}), extensions: !!(flags & 0x80) };
}

export interface NewCredential {
  credId: string;
  alg: Alg;
  spki: string;
  signCount: number;
  synced: boolean;
}

export function verifyRegistration(r: { clientDataJSON?: unknown; attestationObject?: unknown }, want: Expected): NewCredential {
  checkClientData(b64(r?.clientDataJSON, 'clientData'), 'webauthn.create', want);
  const raw = b64(r.attestationObject, 'attestation');
  const { value, end } = readCbor(raw);
  if (end !== raw.length || !(value instanceof Map)) return bad('attestation: malformed');
  const authData = value.get('authData');
  if (!Buffer.isBuffer(authData)) return bad('attestation: no authData');
  const d = readAuthData(authData, want.rpId);
  const at = d.attested;
  if (!at || at.length < 18) return bad('authData: no credential');
  const len = at.readUInt16BE(16);
  if (!len || len > 1023 || at.length < 18 + len) return bad('authData: credential id');
  const key = readCbor(at, 18 + len);
  if (key.end !== at.length && !d.extensions) bad('authData: trailing bytes');
  return { credId: at.subarray(18, 18 + len).toString('base64url'), ...coseToSpki(key.value), signCount: d.signCount, synced: d.synced };
}

export interface AssertionInput {
  authenticatorData?: unknown;
  clientDataJSON?: unknown;
  signature?: unknown;
}

/** Throws unless the assertion is good. The caller keeps the returned counter. */
export function verifyAssertion(r: AssertionInput, key: { alg: Alg; spki: string; signCount: number }, want: Expected): { signCount: number } {
  const client = b64(r?.clientDataJSON, 'clientData');
  const authData = b64(r.authenticatorData, 'authData');
  const signature = b64(r.signature, 'signature');
  checkClientData(client, 'webauthn.get', want);
  const d = readAuthData(authData, want.rpId);
  if (!verifySignature(key.alg, key.spki, Buffer.concat([authData, crypto.createHash('sha256').update(client).digest()]), signature)) bad('signature');
  // Devices without a counter always say 0. Going back means the key was copied.
  if ((d.signCount || key.signCount) && d.signCount <= key.signCount) bad('counter went back');
  return { signCount: d.signCount };
}
