/**
 * Browser sessions that ended before their time (logout). The cookies are signed, not stored, so this
 * list is what makes a copied one worthless. Entries go once the session would have expired anyway.
 */
import { COOKIE_MAX_AGE_S } from './auth.js';
import { warn } from '../log.js';
import { readPrivateFile, writePrivateFileAtomic } from '../secure-fs.js';

export class RevokedSessions {
  /** Session id → when the entry can go (seconds). */
  private ids = new Map<string, number>();
  /** Sessions from before this time (seconds) are over: set when the list was lost. */
  private before = 0;

  constructor(private file: string, private now: () => number = Date.now) {
    try {
      const f = JSON.parse(readPrivateFile(file));
      this.before = Number(f.before) || 0;
      for (const [id, exp] of Object.entries(f.ids)) this.ids.set(id, Number(exp));
    } catch (e: any) {
      if (e?.code === 'ENOENT') return;
      // Nobody can tell any more who logged out: everybody logs in again.
      warn(`dashboard: ${file} is unusable, all logins end`, e?.message);
      this.before = Math.floor(this.now() / 1000);
      this.save();
    }
  }

  has(id: string, iat: number): boolean {
    return iat < this.before || this.ids.has(id);
  }

  add(ids: string[], ttlS = COOKIE_MAX_AGE_S): void {
    const nowS = Math.floor(this.now() / 1000);
    for (const [k, exp] of this.ids) if (exp < nowS) this.ids.delete(k);
    // A cookie may be dated a minute ahead.
    for (const id of ids) this.ids.set(id, nowS + ttlS + 120);
    this.save();
  }

  private save(): void {
    try {
      writePrivateFileAtomic(this.file, JSON.stringify({ before: this.before, ids: Object.fromEntries(this.ids) }) + '\n');
    } catch (e: any) {
      warn('dashboard: the list of ended logins could not be saved; it lasts until the daemon restarts', e?.message);
    }
  }
}
