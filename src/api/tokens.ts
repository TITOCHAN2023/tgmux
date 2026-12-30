import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readPrivateFile, writePrivateFileAtomic } from '../secure-fs.js';

/**
 * Bearer tokens for the integration API (trigger, results, headless sessions):
 * `tga_<id>_<secret>`. Like the hub tokens (src/hub/tokens.ts), only sha256(secret) is stored
 * and the token is shown once. The file is re-read when it changes, so revocation is immediate.
 */
export interface ApiScope {
  /** Bot names this token may target ("*" = any). */
  bots: string[];
  /** Real chats it may target; virtual (no-chat) sessions are always allowed. "*" = any. */
  chats: (number | '*')[];
  /** May start turns (POST /api/trigger) and interrupt them. */
  trigger: boolean;
  /** Admin: options.env, options.workingDir, an agent without a sandbox where the bot's own has one, and every session (not only the ones it started). */
  admin?: boolean;
}

export interface ApiTokenRec {
  id: string;
  name: string;
  hash: string;
  scope: ApiScope;
  createdAt: string;
  revokedAt?: string;
  /** Last 4 characters of the secret (shown in the dashboard). */
  hint?: string;
  /** Paused from the dashboard (verify refuses it; can be turned back on). */
  disabled?: boolean;
}

interface TokenFile {
  version: 1;
  tokens: ApiTokenRec[];
}

const hashOf = (secret: string) => crypto.createHash('sha256').update(secret).digest('hex');
const TOKEN_RE = /^tga_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

export class ApiTokenStore {
  readonly file: string;
  private cache?: { mtimeMs: number; data: TokenFile };

  constructor(dir: string) {
    this.file = path.join(dir, 'tokens.json');
  }

  private load(): TokenFile {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.file);
    } catch {
      return { version: 1, tokens: [] };
    }
    if (this.cache && this.cache.mtimeMs === st.mtimeMs) return this.cache.data;
    const data = JSON.parse(readPrivateFile(this.file)) as TokenFile;
    if (data.version !== 1 || !Array.isArray(data.tokens)) throw new Error(`${this.file}: unsupported format`);
    this.cache = { mtimeMs: st.mtimeMs, data };
    return data;
  }

  private save(data: TokenFile): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writePrivateFileAtomic(this.file, JSON.stringify(data, null, 2) + '\n');
    this.cache = undefined;
  }

  create(name: string, scope: ApiScope): { token: string; rec: ApiTokenRec } {
    const id = crypto.randomBytes(6).toString('hex');
    const secret = crypto.randomBytes(32).toString('base64url');
    const rec: ApiTokenRec = { id, name, hash: hashOf(secret), scope, createdAt: new Date().toISOString(), hint: secret.slice(-4) };
    const data = this.load();
    data.tokens.push(rec);
    this.save(data);
    return { token: `tga_${id}_${secret}`, rec };
  }

  list(): ApiTokenRec[] {
    return this.load().tokens;
  }

  revoke(id: string): boolean {
    const data = this.load();
    const t = data.tokens.find((x) => x.id === id || (id.length >= 4 && x.id.startsWith(id)));
    if (!t || t.revokedAt) return false;
    t.revokedAt = new Date().toISOString();
    this.save(data);
    return true;
  }

  /** New secret for the same id (the old token stops working at once). */
  rotate(id: string): string {
    const data = this.load();
    const t = data.tokens.find((x) => x.id === id && !x.revokedAt);
    if (!t) throw new Error('no such active token');
    const secret = crypto.randomBytes(32).toString('base64url');
    Object.assign(t, { hash: hashOf(secret), hint: secret.slice(-4) });
    this.save(data);
    return `tga_${id}_${secret}`;
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const data = this.load();
    const t = data.tokens.find((x) => x.id === id && !x.revokedAt);
    if (!t) return false;
    if (enabled) delete t.disabled;
    else t.disabled = true;
    this.save(data);
    return true;
  }

  /** The record for a valid, unrevoked token. Constant-time hash compare, even for unknown ids. */
  verify(bearer: string | undefined): ApiTokenRec | undefined {
    const m = bearer ? TOKEN_RE.exec(bearer) : null;
    let rec: ApiTokenRec | undefined;
    try {
      rec = m ? this.load().tokens.find((t) => t.id === m[1]) : undefined;
    } catch {
      rec = undefined;
    }
    const got = Buffer.from(hashOf(m?.[2] ?? 'x'), 'hex');
    const want = Buffer.from(rec?.hash ?? '0'.repeat(64), 'hex');
    const ok = crypto.timingSafeEqual(got, want);
    return ok && rec && !rec.revokedAt && !rec.disabled ? rec : undefined;
  }
}

export function scopeAllowsBot(s: ApiScope, bot: string): boolean {
  return s.bots.includes('*') || s.bots.includes(bot);
}

export function scopeAllowsChat(s: ApiScope, chatId: number): boolean {
  return s.chats.includes('*') || s.chats.includes(chatId);
}

/**
 * The local host credential: what host-side CLIs (`tgmux session …`, `tgmux schedule … --chat`)
 * present over the IPC socket. A 0600 file in $TGMUX_HOME/api, next to run/ and not in it: a
 * sandboxed CLI sees (part of) run/, never api/.
 */
export function hostTokenFile(runDir: string): string {
  return path.join(path.dirname(runDir), 'api', 'host.token');
}

export function mintHostToken(runDir: string): string {
  const t = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(path.dirname(hostTokenFile(runDir)), { recursive: true, mode: 0o700 });
  fs.rmSync(path.join(runDir, 'api-host.token'), { force: true }); // where older versions kept it
  writePrivateFileAtomic(hostTokenFile(runDir), t + '\n');
  return t;
}

/** Does an IPC request carry the host credential? (constant time) */
export function isHostCaller(runDir: string, presented: unknown): boolean {
  const want = readHostToken(runDir);
  if (!want || typeof presented !== 'string') return false;
  const a = Buffer.from(want);
  const b = Buffer.from(presented);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function readHostToken(runDir: string): string | undefined {
  // The legacy run/ location: a CLI talking to a daemon that has not been restarted since the upgrade.
  for (const f of [hostTokenFile(runDir), path.join(runDir, 'api-host.token')]) {
    try {
      const t = readPrivateFile(f).trim();
      if (t) return t;
    } catch {}
  }
  return undefined;
}
