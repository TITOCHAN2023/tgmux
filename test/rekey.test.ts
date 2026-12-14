import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setAuditDir } from '../src/audit.ts';
import { keychainAccount, SecretToolKeychain, systemKeychain } from '../src/keychain.ts';
import { SecretStore } from '../src/secrets.ts';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-rekey-'));
setAuditDir(tmp());

/** A stand-in for libsecret's secret-tool: one file per attribute set (the real one is not installed here). */
function fakeSecretTool(): { bin: string; env: NodeJS.ProcessEnv; ring: string } {
  const dir = tmp();
  const ring = path.join(dir, 'ring');
  const bin = path.join(dir, 'secret-tool');
  fs.writeFileSync(
    bin,
    `#!/bin/sh
d="$FAKE_KEYRING"; mkdir -p "$d"
cmd=$1; shift
key=""
for a in "$@"; do case "$a" in --label=*) ;; *) key="\${key}\${a}_" ;; esac; done
f="$d/$(printf %s "$key" | tr '/' '_')"
case $cmd in
  store) cat > "$f" ;;
  lookup) [ -f "$f" ] && cat "$f" || exit 1 ;;
  clear) rm -f "$f" ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o700 },
  );
  return { bin, ring, env: { PATH: `${dir}:${process.env.PATH}`, FAKE_KEYRING: ring } };
}

test('rekey (key file): new key, same plaintexts, old key no longer works, backups removed', () => {
  const home = tmp();
  const s = new SecretStore(home, {}, null);
  s.set('bot-token', '123:abc');
  s.set('hub-token', 'h-xyz');
  const oldKey = fs.readFileSync(s.keyFile, 'utf8');
  const oldData = fs.readFileSync(s.file, 'utf8');
  const r = s.rekey();
  assert.deepEqual(r, { count: 2, source: 'file' });
  assert.notEqual(fs.readFileSync(s.keyFile, 'utf8'), oldKey);
  assert.notEqual(JSON.parse(fs.readFileSync(s.file, 'utf8')).keyId, JSON.parse(oldData).keyId);
  const fresh = new SecretStore(home, {}, null);
  assert.equal(fresh.get('bot-token'), '123:abc');
  assert.equal(fresh.get('hub-token'), 'h-xyz');
  assert.equal(fs.existsSync(s.backupFile), false);
  assert.equal(fs.existsSync(s.backupKeyFile), false);
  assert.equal(fs.statSync(s.keyFile).mode & 0o777, 0o600);
  // the old key cannot read the new data
  fs.writeFileSync(s.keyFile, oldKey, { mode: 0o600 });
  assert.throws(() => new SecretStore(home, {}, null).get('bot-token'), /different key/);
});

test('rekey cut short after the new key was stored: the backup key still reads the data, a second rekey finishes', () => {
  const home = tmp();
  const s = new SecretStore(home, {}, null);
  s.set('a', 'alpha');
  // Simulate a crash between "store the new key" and "write the data".
  fs.copyFileSync(s.keyFile, s.backupKeyFile);
  fs.copyFileSync(s.file, s.backupFile);
  fs.writeFileSync(s.keyFile, Buffer.alloc(32, 7).toString('base64url') + '\n', { mode: 0o600 });
  const again = new SecretStore(home, {}, null);
  assert.equal(again.get('a'), 'alpha');
  again.rekey();
  assert.equal(new SecretStore(home, {}, null).get('a'), 'alpha');
  assert.equal(fs.existsSync(s.backupKeyFile), false);
});

test('rekey with TGMUX_MASTER_KEY needs TGMUX_NEW_MASTER_KEY and writes no key file', () => {
  const home = tmp();
  const oldEnv = { TGMUX_MASTER_KEY: 'old passphrase, long enough' };
  new SecretStore(home, oldEnv, null).set('x', 'value');
  assert.throws(() => new SecretStore(home, oldEnv, null).rekey(), /TGMUX_NEW_MASTER_KEY/);
  const r = new SecretStore(home, { ...oldEnv, TGMUX_NEW_MASTER_KEY: 'new passphrase, long enough' }, null).rekey();
  assert.equal(r.source, 'env');
  assert.equal(fs.existsSync(path.join(home, 'secrets.key')), false);
  assert.throws(() => new SecretStore(home, oldEnv, null).get('x'), /different key/);
  assert.equal(new SecretStore(home, { TGMUX_MASTER_KEY: 'new passphrase, long enough' }, null).get('x'), 'value');
  assert.throws(() => new SecretStore(home, { TGMUX_MASTER_KEY: 'new passphrase, long enough', TGMUX_NEW_MASTER_KEY: 'new passphrase, long enough' }, null).rekey(), /same/);
});

test('rekey failure (keychain refuses the new key) leaves the old key and data in place', () => {
  const home = tmp();
  const mem = new Map<string, string>();
  let locked = false;
  const kc = {
    name: 'mem',
    get: (a: string) => mem.get(a),
    set: (a: string, v: string) => {
      if (locked) throw new Error('keyring locked');
      mem.set(a, v);
    },
    delete: (a: string) => mem.delete(a),
  };
  const s = new SecretStore(home, {}, kc);
  s.set('a', 'alpha');
  s.setBackend('keychain');
  const keyBefore = [...mem.values()][0];
  const dataBefore = fs.readFileSync(s.file, 'utf8');
  locked = true;
  assert.throws(() => new SecretStore(home, {}, kc).rekey(), /locked/);
  assert.equal([...mem.values()][0], keyBefore);
  assert.equal(fs.readFileSync(s.file, 'utf8'), dataBefore);
  assert.equal(new SecretStore(home, {}, kc).get('a'), 'alpha');
  assert.equal(fs.existsSync(s.backupKeyFile), false, 'restored: no stray copy of the key');
  // setBackend to a refusing keychain does not drop the key file either.
  const home2 = tmp();
  const s2 = new SecretStore(home2, {}, kc);
  s2.set('b', 'bravo');
  assert.throws(() => s2.setBackend('keychain'), /locked/);
  assert.equal(fs.existsSync(s2.keyFile), true);
  assert.equal(new SecretStore(home2, {}, null).get('b'), 'bravo');
});

test('keychain backend via secret-tool: move file -> keychain -> file, rekey inside the keychain', () => {
  const { env, ring } = fakeSecretTool();
  const home = tmp();
  const kc = systemKeychain(env, 'linux');
  assert.ok(kc instanceof SecretToolKeychain);
  const s = new SecretStore(home, env);
  s.set('bot-token', 'T0KEN');
  assert.equal(s.keySource(), 'file');
  assert.deepEqual(s.setBackend('keychain'), { moved: true, keychain: 'libsecret (secret-tool)' });
  assert.equal(fs.existsSync(s.keyFile), false, 'key file removed');
  assert.equal(JSON.parse(fs.readFileSync(s.file, 'utf8')).keyStore, 'keychain');
  assert.equal(fs.readdirSync(ring).length, 1);
  const fresh = new SecretStore(home, env);
  assert.equal(fresh.keySource(), 'keychain');
  assert.equal(fresh.get('bot-token'), 'T0KEN');
  assert.equal(kc!.get(keychainAccount(home))!.length, 43);

  const before = kc!.get(keychainAccount(home));
  assert.equal(fresh.rekey().source, 'keychain');
  assert.notEqual(kc!.get(keychainAccount(home)), before);
  assert.equal(new SecretStore(home, env).get('bot-token'), 'T0KEN');
  assert.equal(fs.existsSync(fresh.backupKeyFile), false);

  // Without the keychain CLI the store says so instead of making up a key.
  assert.throws(() => new SecretStore(home, { PATH: '/nonexistent' }).get('bot-token'), /no keychain CLI/);

  assert.equal(new SecretStore(home, env).setBackend('file').moved, true);
  assert.equal(fs.existsSync(s.keyFile), true);
  assert.equal(fs.readdirSync(ring).length, 0, 'keychain entry cleared');
  assert.equal(new SecretStore(home, {}, null).get('bot-token'), 'T0KEN');
  assert.throws(() => new SecretStore(home, { TGMUX_MASTER_KEY: 'whatever passphrase' }).setBackend('keychain'), /TGMUX_MASTER_KEY is set/);
});

test('keychain backend refuses when no keychain CLI exists', () => {
  const home = tmp();
  const s = new SecretStore(home, { PATH: '/nonexistent' });
  assert.equal(s.keychain(), undefined);
  assert.throws(() => s.setBackend('keychain'), /no keychain CLI/);
});
