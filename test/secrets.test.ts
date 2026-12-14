import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { decryptRecord, encryptRecord, keyFromEnv, SecretStore } from '../src/secrets.ts';
import { InsecureFileError, writePrivateFileAtomic } from '../src/secure-fs.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-sec-'));

test('round-trip, 0600 files, no plaintext on disk, fresh nonce per write', () => {
  const home = tmp();
  const s = new SecretStore(home, {});
  s.set('bot-token', '123:ABC-very-secret');
  assert.equal(s.get('bot-token'), '123:ABC-very-secret');
  assert.equal(fs.statSync(s.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(s.keyFile).mode & 0o777, 0o600);
  const raw = fs.readFileSync(s.file, 'utf8');
  assert.ok(!raw.includes('very-secret'));
  const iv1 = JSON.parse(raw).secrets['bot-token'].iv;
  s.set('bot-token', '123:ABC-very-secret');
  assert.notEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')).secrets['bot-token'].iv, iv1);
  // a fresh instance (new process) reads it back
  assert.equal(new SecretStore(home, {}).get('bot-token'), '123:ABC-very-secret');
  assert.deepEqual(s.list().map((r) => r.name), ['bot-token']);
  assert.ok(s.delete('bot-token'));
  assert.equal(s.get('bot-token'), undefined);
});

test('tampered ciphertext, tag or swapped record name is detected', () => {
  const home = tmp();
  const s = new SecretStore(home, {});
  s.set('a', 'alpha');
  s.set('b', 'bravo');
  const f = JSON.parse(fs.readFileSync(s.file, 'utf8'));
  const orig = structuredClone(f);
  const ct = Buffer.from(f.secrets.a.ct, 'base64url');
  ct[0] ^= 1;
  f.secrets.a.ct = ct.toString('base64url');
  writePrivateFileAtomic(s.file, JSON.stringify(f));
  assert.throws(() => s.get('a'), /failed authentication/);
  // swap records between names (AAD binds the name)
  const sw = structuredClone(orig);
  sw.secrets.a = orig.secrets.b;
  writePrivateFileAtomic(s.file, JSON.stringify(sw));
  assert.throws(() => s.get('a'), /failed authentication/);
  // error messages never contain the plaintext
  try {
    s.get('a');
  } catch (e: any) {
    assert.ok(!e.message.includes('bravo'));
  }
});

test('refuses group/world-readable or symlinked files', () => {
  const home = tmp();
  const s = new SecretStore(home, {});
  s.set('x', 'y');
  fs.chmodSync(s.file, 0o644);
  assert.throws(() => new SecretStore(home, {}).get('x'), InsecureFileError);
  fs.chmodSync(s.file, 0o600);
  fs.chmodSync(s.keyFile, 0o640);
  assert.throws(() => new SecretStore(home, {}).get('x'), InsecureFileError);
  fs.chmodSync(s.keyFile, 0o600);
  // symlinked store
  const other = tmp();
  fs.renameSync(s.file, path.join(other, 'real.json'));
  fs.symlinkSync(path.join(other, 'real.json'), s.file);
  assert.throws(() => new SecretStore(home, {}).get('x'), /symlink/);
});

test('missing key with existing data is an error, not a silent new key', () => {
  const home = tmp();
  const s = new SecretStore(home, {});
  s.set('x', 'y');
  fs.unlinkSync(s.keyFile);
  assert.throws(() => new SecretStore(home, {}).get('x'), /no key/);
  assert.throws(() => new SecretStore(home, {}).set('z', 'w'), /missing/);
  assert.ok(!fs.existsSync(s.keyFile));
});

test('TGMUX_MASTER_KEY: no key file, wrong key is reported clearly', () => {
  const home = tmp();
  const env = { TGMUX_MASTER_KEY: 'correct horse battery staple' };
  const s = new SecretStore(home, env);
  s.set('x', 'y');
  assert.ok(!fs.existsSync(s.keyFile));
  assert.equal(s.keySource(), 'env');
  assert.equal(new SecretStore(home, env).get('x'), 'y');
  assert.throws(() => new SecretStore(home, { TGMUX_MASTER_KEY: 'a different passphrase' }).get('x'), /different key/);
  assert.equal(keyFromEnv('00'.repeat(32)).length, 32);
  assert.throws(() => keyFromEnv('short'), /too short/);
});

test('record helpers bind the name', () => {
  const key = Buffer.alloc(32, 7);
  const r = encryptRecord(key, 'n', 'v');
  assert.equal(decryptRecord(key, 'n', r), 'v');
  assert.throws(() => decryptRecord(key, 'm', r));
});
