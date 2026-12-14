import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readPrivateFile, writePrivateFileAtomic } from '../secure-fs.js';

/** What a hub token may do. "*" in bots/chats means any. */
export interface TokenScope {
  bots: string[];
  chats: (number | '*')[];
  read: boolean;
  write: boolean;
  /** May read the hub status (every node, rate-limit usage, certificates). */
  admin?: boolean;
}

export interface TokenRec {
  id: string;
  name: string;
  /** sha256(secret) hex. The token itself is shown once and never stored. */
  hash: string;
  scope: TokenScope;
  createdAt: string;
  revokedAt?: string;
  lastUsedAt?: string;
}

interface TokenFile {
  version: 1;
  tokens: TokenRec[];
}

const hashOf = (secret: string) => crypto.createHash('sha256').update(secret).digest('hex');

/**
 * Bearer tokens for the hub: `tgh_<id>_<secret>`. Only sha256(secret) is stored
 * (the secret is 256 random bits, so a fast hash is enough). The file is re-read
 * when it changes (mtime, size or inode), so `tgmux hub token revoke` takes effect
 * immediately; the hub also calls `reload()` on SIGHUP and when it sees the file change.
 */
export class TokenStore {
  readonly file: string;
  private cache?: { sig: string; data: TokenFile };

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
    const sig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    if (this.cache && this.cache.sig === sig) return this.cache.data;
    const data = JSON.parse(readPrivateFile(this.file)) as TokenFile;
    if (data.version !== 1 || !Array.isArray(data.tokens)) throw new Error(`${this.file}: unsupported format`);
    this.cache = { sig, data };
    return data;
  }

  /** Forget the cached copy: the next verify() reads the file again. */
  reload(): void {
    this.cache = undefined;
  }

  private save(data: TokenFile): void {
    writePrivateFileAtomic(this.file, JSON.stringify(data, null, 2) + '\n');
    this.cache = undefined;
  }

  create(name: string, scope: TokenScope): { token: string; rec: TokenRec } {
    const id = crypto.randomBytes(6).toString('hex');
    const secret = crypto.randomBytes(32).toString('base64url');
    const rec: TokenRec = { id, name, hash: hashOf(secret), scope, createdAt: new Date().toISOString() };
    const data = this.load();
    data.tokens.push(rec);
    this.save(data);
    return { token: `tgh_${id}_${secret}`, rec };
  }

  list(): TokenRec[] {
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

  /** Returns the token record if `bearer` is a valid, unrevoked token. Constant-time hash compare. */
  verify(bearer: string | undefined): TokenRec | undefined {
    const m = bearer?.match(/^tgh_([0-9a-f]{12})_([A-Za-z0-9_-]{43})$/);
    const rec = m ? this.load().tokens.find((t) => t.id === m[1]) : undefined;
    // Always hash, so timing does not reveal whether the id exists.
    const got = Buffer.from(hashOf(m?.[2] ?? 'x'), 'hex');
    const want = Buffer.from(rec?.hash ?? '0'.repeat(64), 'hex');
    const ok = crypto.timingSafeEqual(got, want);
    return ok && rec && !rec.revokedAt ? rec : undefined;
  }
}

export function scopeAllows(s: TokenScope, bot: string, chatId: number): boolean {
  return (s.bots.includes('*') || s.bots.includes(bot)) && (s.chats.includes('*') || s.chats.includes(chatId));
}
