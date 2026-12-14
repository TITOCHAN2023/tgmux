/**
 * OS keychain for the master key, through the platform CLIs (no native modules):
 *   - Linux: `secret-tool` (libsecret; GNOME Keyring / KWallet via the Secret Service D-Bus API).
 *     The value goes over stdin.
 *   - macOS: `security` (login keychain). The value goes over stdin of `security -i`, so it
 *     never appears in argv. UNTESTED: written from the man page, no macOS host in CI.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface Keychain {
  readonly name: string;
  get(account: string): string | undefined;
  set(account: string, value: string): void;
  delete(account: string): boolean;
}

const SERVICE = 'tgmux-master-key';
const LABEL = 'tgmux master key';

export class KeychainError extends Error {}

function run(bin: string, args: string[], input: string | undefined, env: NodeJS.ProcessEnv) {
  const r = spawnSync(bin, args, { input, env, encoding: 'utf8', timeout: 20_000 });
  if (r.error) throw new KeychainError(`${bin}: ${r.error.message}`);
  return r;
}

export class SecretToolKeychain implements Keychain {
  readonly name = 'libsecret (secret-tool)';
  constructor(private bin: string, private env: NodeJS.ProcessEnv = process.env) {}

  get(account: string): string | undefined {
    const r = run(this.bin, ['lookup', 'service', SERVICE, 'account', account], undefined, this.env);
    if (r.status !== 0) return undefined;
    const v = r.stdout.trim();
    return v || undefined;
  }

  set(account: string, value: string): void {
    const r = run(this.bin, ['store', `--label=${LABEL}`, 'service', SERVICE, 'account', account], value, this.env);
    if (r.status !== 0) throw new KeychainError(`secret-tool store failed: ${(r.stderr || '').trim().slice(0, 200) || `exit ${r.status}`}`);
  }

  delete(account: string): boolean {
    return run(this.bin, ['clear', 'service', SERVICE, 'account', account], undefined, this.env).status === 0;
  }
}

/** UNTESTED (no macOS here). */
export class MacKeychain implements Keychain {
  readonly name = 'macOS Keychain (security)';
  constructor(private bin: string, private env: NodeJS.ProcessEnv = process.env) {}

  get(account: string): string | undefined {
    const r = run(this.bin, ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], undefined, this.env);
    if (r.status !== 0) return undefined;
    return r.stdout.trim() || undefined;
  }

  set(account: string, value: string): void {
    if (!/^[A-Za-z0-9_-]+$/.test(account) || !/^[A-Za-z0-9_=-]+$/.test(value)) throw new KeychainError('unexpected characters in keychain item');
    // `security -i` reads commands from stdin, keeping the value out of argv.
    const r = run(this.bin, ['-i'], `add-generic-password -U -s ${SERVICE} -a ${account} -l "${LABEL}" -w ${value}\n`, this.env);
    if (r.status !== 0 || /error/i.test(r.stderr || '')) throw new KeychainError(`security add-generic-password failed: ${(r.stderr || '').trim().slice(0, 200)}`);
  }

  delete(account: string): boolean {
    return run(this.bin, ['delete-generic-password', '-s', SERVICE, '-a', account], undefined, this.env).status === 0;
  }
}

/** The platform keychain if its CLI exists, else undefined. */
export function systemKeychain(env: NodeJS.ProcessEnv = process.env, platform = process.platform): Keychain | undefined {
  if (platform === 'darwin') {
    const bin = which('security', env.PATH);
    return bin ? new MacKeychain(bin, env) : undefined;
  }
  const bin = which('secret-tool', env.PATH);
  return bin ? new SecretToolKeychain(bin, env) : undefined;
}

function which(bin: string, PATH = ''): string | undefined {
  for (const dir of PATH.split(path.delimiter).filter(Boolean)) {
    const f = path.join(dir, bin);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return undefined;
}

/** Keychain account for one TGMUX_HOME, so several homes on one machine do not collide. */
export function keychainAccount(home: string): string {
  let real = home;
  try {
    real = fs.realpathSync(home);
  } catch {}
  return 'home-' + crypto.createHash('sha256').update(real).digest('base64url').slice(0, 16);
}
