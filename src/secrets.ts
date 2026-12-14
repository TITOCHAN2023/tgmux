import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { InsecureFileError, readPrivateFile, writePrivateFileAtomic } from './secure-fs.js';

/**
 * Encrypted-at-rest secret store.
 *
 *   <home>/secrets.json   { version: 1, keyId, secrets: { name: record } }   (0600)
 *   <home>/secrets.key    32 random bytes, base64url                          (0600, created on first use)
 *
 * Each record is AES-256-GCM with a fresh 96-bit nonce; the record name is bound
 * as additional authenticated data, so ciphertexts cannot be swapped between names.
 * The key can instead come from env TGMUX_MASTER_KEY (32 bytes as base64/base64url/hex,
 * or any passphrase, stretched with scrypt); then no key file is written.
 *
 * Threat model: a key file next to the data protects leaked copies of secrets.json
 * (backups, rsync of the home dir, screenshots of the file) but NOT an attacker running
 * as the same OS user, who can read both files. Keep TGMUX_MASTER_KEY in a separate
 * secret manager if you need the data dir to be safe on its own.
 */

const ALG = 'aes-256-gcm';
const KEY_ENV = 'TGMUX_MASTER_KEY';
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface SecretRecord {
  alg: typeof ALG;
  iv: string;
  tag: string;
  ct: string;
  updatedAt: string;
}

interface StoreFile {
  version: 1;
  keyId: string;
  secrets: Record<string, SecretRecord>;
}

export class SecretStoreError extends Error {}

export function encryptRecord(key: Buffer, name: string, plaintext: string): SecretRecord {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv(ALG, key, iv);
  c.setAAD(Buffer.from(`tgmux-secret:${name}`));
  const ct = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return { alg: ALG, iv: iv.toString('base64url'), tag: c.getAuthTag().toString('base64url'), ct: ct.toString('base64url'), updatedAt: new Date().toISOString() };
}

export function decryptRecord(key: Buffer, name: string, r: SecretRecord): string {
  if (r.alg !== ALG) throw new SecretStoreError(`secret "${name}": unsupported algorithm ${r.alg}`);
  try {
    const d = crypto.createDecipheriv(ALG, key, Buffer.from(r.iv, 'base64url'));
    d.setAAD(Buffer.from(`tgmux-secret:${name}`));
    d.setAuthTag(Buffer.from(r.tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(r.ct, 'base64url')), d.final()]).toString('utf8');
  } catch {
    // Never echo ciphertext or key material.
    throw new SecretStoreError(`secret "${name}" failed authentication (file was modified or the key is wrong)`);
  }
}

/** Parse TGMUX_MASTER_KEY: raw 32-byte key in hex/base64(url), otherwise a passphrase. */
export function keyFromEnv(raw: string): Buffer {
  const s = raw.trim();
  if (/^[0-9a-f]{64}$/i.test(s)) return Buffer.from(s, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) {
    const b = Buffer.from(s.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''), 'base64url');
    if (b.length === 32) return b;
  }
  if (s.length < 12) throw new SecretStoreError(`${KEY_ENV} is too short (use 32 random bytes, or a passphrase of 12+ characters)`);
  return crypto.scryptSync(s, 'tgmux/master-key/v1', 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

function keyIdOf(key: Buffer): string {
  return crypto.createHmac('sha256', key).update('tgmux-key-id').digest('base64url').slice(0, 12);
}

export class SecretStore {
  readonly file: string;
  readonly keyFile: string;
  private key?: Buffer;

  constructor(
    private home: string,
    private env: NodeJS.ProcessEnv = process.env,
  ) {
    this.file = path.join(home, 'secrets.json');
    this.keyFile = path.join(home, 'secrets.key');
  }

  /** Where the key comes from (for diagnostics; never the key itself). */
  keySource(): 'env' | 'file' | 'none' {
    if (this.env[KEY_ENV]?.trim()) return 'env';
    return fs.existsSync(this.keyFile) ? 'file' : 'none';
  }

  private loadKey(create: boolean): Buffer | undefined {
    if (this.key) return this.key;
    const fromEnv = this.env[KEY_ENV];
    if (fromEnv?.trim()) return (this.key = keyFromEnv(fromEnv));
    let exists = true;
    try {
      fs.lstatSync(this.keyFile);
    } catch {
      exists = false;
    }
    if (exists) {
      const b = Buffer.from(readPrivateFile(this.keyFile).trim(), 'base64url');
      if (b.length !== 32) throw new SecretStoreError(`${this.keyFile} is not a valid 32-byte key`);
      return (this.key = b);
    }
    if (!create) return undefined;
    if (fs.existsSync(this.file)) {
      // Data exists but the key is gone: generating a new key would orphan it silently.
      throw new SecretStoreError(`${this.keyFile} is missing but ${this.file} exists; restore the key or set ${KEY_ENV}`);
    }
    const key = crypto.randomBytes(32);
    writePrivateFileAtomic(this.keyFile, key.toString('base64url') + '\n');
    return (this.key = key);
  }

  private read(): StoreFile | undefined {
    try {
      fs.lstatSync(this.file);
    } catch {
      return undefined;
    }
    const raw = readPrivateFile(this.file);
    let parsed: StoreFile;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new SecretStoreError(`${this.file} is not valid JSON`);
    }
    if (parsed?.version !== 1 || typeof parsed.secrets !== 'object') throw new SecretStoreError(`${this.file}: unsupported format`);
    return parsed;
  }

  private checkKey(file: StoreFile, key: Buffer): void {
    if (file.keyId && file.keyId !== keyIdOf(key)) {
      throw new SecretStoreError(
        `${this.file} was encrypted with a different key (${this.keySource() === 'env' ? KEY_ENV : this.keyFile} does not match)`,
      );
    }
  }

  get(name: string): string | undefined {
    const f = this.read();
    const rec = f?.secrets[name];
    if (!f || !rec) return undefined;
    const key = this.loadKey(false);
    if (!key) throw new SecretStoreError(`${this.file} exists but no key: restore ${this.keyFile} or set ${KEY_ENV}`);
    this.checkKey(f, key);
    return decryptRecord(key, name, rec);
  }

  has(name: string): boolean {
    return !!this.read()?.secrets[name];
  }

  list(): { name: string; updatedAt: string }[] {
    const f = this.read();
    return f ? Object.entries(f.secrets).map(([name, r]) => ({ name, updatedAt: r.updatedAt })) : [];
  }

  set(name: string, value: string): void {
    if (!NAME_RE.test(name)) throw new SecretStoreError(`invalid secret name: ${name}`);
    if (!value) throw new SecretStoreError('empty secret');
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const key = this.loadKey(true)!;
    const f = this.read() ?? { version: 1 as const, keyId: keyIdOf(key), secrets: {} };
    this.checkKey(f, key);
    f.keyId = keyIdOf(key);
    f.secrets[name] = encryptRecord(key, name, value);
    writePrivateFileAtomic(this.file, JSON.stringify(f, null, 2) + '\n');
  }

  delete(name: string): boolean {
    const f = this.read();
    if (!f?.secrets[name]) return false;
    delete f.secrets[name];
    writePrivateFileAtomic(this.file, JSON.stringify(f, null, 2) + '\n');
    return true;
  }
}

export { InsecureFileError };
