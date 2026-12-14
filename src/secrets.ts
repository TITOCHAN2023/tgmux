import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { keychainAccount, systemKeychain, type Keychain } from './keychain.js';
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
 * Or the key lives in the OS keychain (`tgmux secret backend keychain`: libsecret secret-tool on
 * Linux, `security` on macOS); secrets.json then carries `keyStore: "keychain"` and no key file exists.
 * `tgmux secret rekey` re-encrypts everything under a new key (backups kept until it succeeded).
 *
 * Threat model: a key file next to the data protects leaked copies of secrets.json
 * (backups, rsync of the home dir, screenshots of the file) but NOT an attacker running
 * as the same OS user, who can read both files. Keep TGMUX_MASTER_KEY in a separate
 * secret manager if you need the data dir to be safe on its own.
 */

const ALG = 'aes-256-gcm';
const KEY_ENV = 'TGMUX_MASTER_KEY';
const NEW_KEY_ENV = 'TGMUX_NEW_MASTER_KEY';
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
  /** Where the master key lives when not in env: absent = secrets.key. */
  keyStore?: 'keychain';
  secrets: Record<string, SecretRecord>;
}

export type KeySource = 'env' | 'keychain' | 'file' | 'none';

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

export function keyIdOf(key: Buffer): string {
  return crypto.createHmac('sha256', key).update('tgmux-key-id').digest('base64url').slice(0, 12);
}

export class SecretStore {
  readonly file: string;
  readonly keyFile: string;
  /** Kept during `rekey` until it succeeded; also used to recover from a rekey cut short. */
  readonly backupFile: string;
  readonly backupKeyFile: string;
  private key?: Buffer;
  private kc?: Keychain | null;

  constructor(
    private home: string,
    private env: NodeJS.ProcessEnv = process.env,
    /** OS keychain; default: the platform's CLI if present (null = none). */
    keychain?: Keychain | null,
  ) {
    this.file = path.join(home, 'secrets.json');
    this.keyFile = path.join(home, 'secrets.key');
    this.backupFile = path.join(home, 'secrets.json.rekey-backup');
    this.backupKeyFile = path.join(home, 'secrets.key.rekey-backup');
    this.kc = keychain;
  }

  keychain(): Keychain | undefined {
    if (this.kc === undefined) this.kc = systemKeychain(this.env) ?? null;
    return this.kc ?? undefined;
  }

  private get account(): string {
    return keychainAccount(this.home);
  }

  /** Where the key comes from (for diagnostics; never the key itself). */
  keySource(): KeySource {
    if (this.env[KEY_ENV]?.trim()) return 'env';
    if (this.readQuiet()?.keyStore === 'keychain') return 'keychain';
    return fs.existsSync(this.keyFile) ? 'file' : 'none';
  }

  /** Human-readable key location. */
  keyLocation(): string {
    const src = this.keySource();
    if (src === 'env') return KEY_ENV;
    if (src === 'keychain') return `keychain: ${this.keychain()?.name ?? '(not available on this host)'}`;
    return this.keyFile;
  }

  private readQuiet(): StoreFile | undefined {
    try {
      return this.read();
    } catch {
      return undefined;
    }
  }

  private loadKey(create: boolean): Buffer | undefined {
    if (this.key) return this.key;
    const fromEnv = this.env[KEY_ENV];
    if (fromEnv?.trim()) return (this.key = keyFromEnv(fromEnv));
    const f = this.read();
    if (f?.keyStore === 'keychain') {
      const kc = this.keychain();
      if (!kc) throw new SecretStoreError(`${this.file} keeps its key in the OS keychain, but no keychain CLI (secret-tool / security) is available`);
      const v = kc.get(this.account);
      if (!v) throw new SecretStoreError(`master key not found in ${kc.name} (account ${this.account}); restore it or set ${KEY_ENV}`);
      const b = Buffer.from(v.trim(), 'base64url');
      if (b.length !== 32) throw new SecretStoreError(`the master key in ${kc.name} is not a valid 32-byte key`);
      return (this.key = b);
    }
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

  private write(f: StoreFile): void {
    writePrivateFileAtomic(this.file, JSON.stringify(f, null, 2) + '\n');
  }

  private checkKey(file: StoreFile, key: Buffer): Buffer {
    if (file.keyId && file.keyId !== keyIdOf(key)) {
      // A rekey cut short between storing the new key and writing the data: the old key is in the backup.
      const old = this.readBackupKey();
      if (old && keyIdOf(old) === file.keyId) return (this.key = old);
      throw new SecretStoreError(
        `${this.file} was encrypted with a different key (${this.keyLocation()} does not match)`,
      );
    }
    return key;
  }

  private readBackupKey(): Buffer | undefined {
    try {
      const b = Buffer.from(readPrivateFile(this.backupKeyFile).trim(), 'base64url');
      return b.length === 32 ? b : undefined;
    } catch {
      return undefined;
    }
  }

  get(name: string): string | undefined {
    const f = this.read();
    const rec = f?.secrets[name];
    if (!f || !rec) return undefined;
    const key = this.loadKey(false);
    if (!key) throw new SecretStoreError(`${this.file} exists but no key: restore ${this.keyFile} or set ${KEY_ENV}`);
    return decryptRecord(this.checkKey(f, key), name, rec);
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
    let key = this.loadKey(true)!;
    const f = this.read() ?? { version: 1 as const, keyId: keyIdOf(key), secrets: {} };
    key = this.checkKey(f, key);
    f.keyId = keyIdOf(key);
    f.secrets[name] = encryptRecord(key, name, value);
    this.write(f);
  }

  delete(name: string): boolean {
    const f = this.read();
    if (!f?.secrets[name]) return false;
    delete f.secrets[name];
    this.write(f);
    return true;
  }

  /**
   * Re-encrypt every secret under a new master key.
   *   - key in a file / keychain: a fresh random key (or `newKey`) replaces it there;
   *   - key from TGMUX_MASTER_KEY: the new key comes from TGMUX_NEW_MASTER_KEY (or `newKey`), and
   *     nothing is stored: put the new value into TGMUX_MASTER_KEY before the next start.
   * Order: backups (data + old key) -> store the new key -> write the data -> verify -> drop backups.
   * On any error the old key and data are put back. If the process dies mid-way, the next read
   * finds the old key in the backup (see checkKey) and a second `rekey` finishes the job.
   */
  rekey(newKey?: string): { count: number; source: KeySource } {
    const f = this.read();
    if (!f) throw new SecretStoreError('no secrets to re-key');
    const source = this.keySource();
    const oldKey = this.checkKey(f, this.loadKey(false) ?? (() => { throw new SecretStoreError('no master key found'); })());
    const plain = Object.entries(f.secrets).map(([name, r]) => [name, decryptRecord(oldKey, name, r)] as const);

    let raw = newKey ?? (source === 'env' ? this.env[NEW_KEY_ENV] : undefined);
    if (source === 'env' && !raw?.trim()) throw new SecretStoreError(`the key comes from ${KEY_ENV}: put the new key into ${NEW_KEY_ENV} and run rekey again`);
    const key = raw?.trim() ? keyFromEnv(raw) : crypto.randomBytes(32);
    if (key.equals(oldKey)) throw new SecretStoreError('the new key is the same as the current one');
    const next: StoreFile = { ...f, keyId: keyIdOf(key), secrets: {} };
    for (const [name, v] of plain) next.secrets[name] = encryptRecord(key, name, v);

    // 1. backups
    writePrivateFileAtomic(this.backupFile, JSON.stringify(f, null, 2) + '\n');
    if (source !== 'env') writePrivateFileAtomic(this.backupKeyFile, oldKey.toString('base64url') + '\n');
    let keyStored = false;
    const restoreKey = () => {
      if (!keyStored) return;
      if (source === 'file') writePrivateFileAtomic(this.keyFile, oldKey.toString('base64url') + '\n');
      else if (source === 'keychain') this.keychain()?.set(this.account, oldKey.toString('base64url'));
    };
    try {
      // 2. new key, 3. data
      if (source === 'file' || source === 'none') {
        writePrivateFileAtomic(this.keyFile, key.toString('base64url') + '\n');
        keyStored = true;
      } else if (source === 'keychain') {
        const kc = this.keychain();
        if (!kc) throw new SecretStoreError('keychain is not available');
        kc.set(this.account, key.toString('base64url'));
        keyStored = true;
        if (kc.get(this.account) !== key.toString('base64url')) throw new SecretStoreError(`${kc.name} did not keep the new key`);
      }
      this.write(next);
      // 4. verify from disk
      const back = this.read()!;
      if (back.keyId !== keyIdOf(key)) throw new SecretStoreError('verification failed (key id)');
      for (const [name, v] of plain) if (decryptRecord(key, name, back.secrets[name]) !== v) throw new SecretStoreError(`verification failed (${name})`);
    } catch (e) {
      try {
        restoreKey();
        writePrivateFileAtomic(this.file, readPrivateFile(this.backupFile));
        // Restored: the backups (one holds the old key) are no longer needed.
        for (const b of [this.backupFile, this.backupKeyFile]) fs.rmSync(b, { force: true });
      } catch {
        // Keep the backups: checkKey() finds the old key there.
      }
      this.key = undefined;
      throw e;
    }
    // 5. success: drop the backups (they hold the old key).
    this.key = source === 'env' ? undefined : key;
    for (const b of [this.backupFile, this.backupKeyFile]) fs.rmSync(b, { force: true });
    return { count: plain.length, source };
  }

  /** Move the master key between the 0600 key file and the OS keychain. */
  setBackend(target: 'keychain' | 'file'): { moved: boolean; keychain?: string } {
    if (this.env[KEY_ENV]?.trim()) throw new SecretStoreError(`${KEY_ENV} is set: the key comes from the environment, there is nothing to move`);
    const cur = this.keySource();
    if ((target === 'keychain' && cur === 'keychain') || (target === 'file' && cur === 'file')) return { moved: false, keychain: this.keychain()?.name };
    const kc = this.keychain();
    if (target === 'keychain' && !kc) throw new SecretStoreError('no keychain CLI found (Linux: secret-tool from libsecret-tools; macOS: security)');
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    let key = this.loadKey(true)!;
    const f = this.read() ?? { version: 1 as const, keyId: keyIdOf(key), secrets: {} };
    key = this.checkKey(f, key);
    const b64 = key.toString('base64url');
    if (target === 'keychain') {
      kc!.set(this.account, b64);
      if (kc!.get(this.account) !== b64) throw new SecretStoreError(`${kc!.name} did not keep the key`);
      this.write({ ...f, keyId: keyIdOf(key), keyStore: 'keychain' });
      fs.rmSync(this.keyFile, { force: true });
    } else {
      writePrivateFileAtomic(this.keyFile, b64 + '\n');
      const { keyStore: _k, ...rest } = f;
      this.write({ ...rest, keyId: keyIdOf(key) });
      kc?.delete(this.account);
    }
    return { moved: true, keychain: kc?.name };
  }
}

export { InsecureFileError };
