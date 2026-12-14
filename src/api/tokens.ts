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
  /** Admin: options.env, options.workingDir, and every session (not only the ones it started). */
  admin?: boolean;
}

export interface ApiTokenRec {
  id: string;
  name: string;
  hash: string;
  scope: ApiScope;
  createdAt: string;
  revokedAt?: string;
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
    const rec: ApiTokenRec = { id, name, hash: hashOf(secret), scope, createdAt: new Date().toISOString() };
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
    return ok && rec && !rec.revokedAt ? rec : undefined;
  }
}

export function scopeAllowsBot(s: ApiScope, bot: string): boolean {
  return s.bots.includes('*') || s.bots.includes(bot);
}

export function scopeAllowsChat(s: ApiScope, chatId: number): boolean {
  return s.chats.includes('*') || s.chats.includes(chatId);
}

/** The local host credential: what `tgmux session …` presents over the IPC socket (0600 file under run/). */
export function hostTokenFile(runDir: string): string {
  return path.join(runDir, 'api-host.token');
}

export function mintHostToken(runDir: string): string {
  const t = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  writePrivateFileAtomic(hostTokenFile(runDir), t + '\n');
  return t;
}

export function readHostToken(runDir: string): string | undefined {
  try {
    return readPrivateFile(hostTokenFile(runDir)).trim() || undefined;
  } catch {
    return undefined;
  }
}
