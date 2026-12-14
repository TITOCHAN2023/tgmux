/**
 * Dashboard-owned per-session flags, kept out of state.json (owned by the session store):
 *   <TGMUX_HOME>/dashboard-state.json  { v: 1, locks: { <sessionId>: { at, by } } }
 *
 * `locked` sessions are skipped by "clean idle". Other packages can read `isLocked()`
 * (e.g. an automatic idle-close) without depending on the dashboard.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

interface State {
  v: 1;
  locks: Record<string, { at: number; by?: string }>;
}

export class SessionMeta {
  private s: State = { v: 1, locks: {} };

  constructor(readonly file: string) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object' && raw.locks && typeof raw.locks === 'object') this.s.locks = raw.locks;
    } catch {
      // absent or unreadable: start empty
    }
  }

  isLocked(id: string): boolean {
    return !!this.s.locks[id];
  }

  setLocked(id: string, on: boolean, by?: string): void {
    if (on) this.s.locks[id] = { at: Date.now(), ...(by ? { by } : {}) };
    else delete this.s.locks[id];
    this.save();
  }

  /** Drop flags of sessions that no longer exist. */
  prune(keep: Set<string>): void {
    let dirty = false;
    for (const id of Object.keys(this.s.locks)) {
      if (!keep.has(id)) {
        delete this.s.locks[id];
        dirty = true;
      }
    }
    if (dirty) this.save();
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.s) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
