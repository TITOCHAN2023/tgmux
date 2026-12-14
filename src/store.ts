import crypto from 'node:crypto';
import fs from 'node:fs';
import { paths } from './config.js';

export interface Target {
  chatId: number;
  /** Forum topic / private-chat topic id. Undefined for plain chats and the forum "General" topic. */
  threadId?: number;
  /** Bot name (config `bots[].name`) that owns this conversation. Undefined = the primary bot. */
  bot?: string;
}

export interface SessionRec {
  id: string;
  key: string;
  target: Target;
  cwd: string;
  /** Agent id (key of config.agents). */
  agent: string;
  /** The agent's own session/thread id, used to resume. */
  cliSessionId?: string;
  transcriptPath?: string;
  /** Per-session secret for `tgmux send` / hook calls. Never sent to Telegram. */
  secret: string;
  status: 'active' | 'closed';
  createdAt: number;
  updatedAt: number;
}

export interface ChatPrefs {
  cwd?: string;
  agent?: string;
}

interface State {
  sessions: Record<string, SessionRec>;
  /** conversation key -> active session id */
  active: Record<string, string>;
  prefs: Record<string, ChatPrefs>;
}

// ---- multi-bot: conversation keys are `<bot>/<chatId>:<threadId>` (see src/bots.ts)

let primaryBot = 'main';

/** Name of the primary bot; targets without `bot` belong to it. Set once at startup. */
export function setPrimaryBot(name: string): void {
  primaryBot = name;
}

export function getPrimaryBot(): string {
  return primaryBot;
}

export function botOf(t: Target): string {
  return t.bot || primaryBot;
}

export function keyOf(t: Target): string {
  return `${botOf(t)}/${t.chatId}:${t.threadId ?? 0}`;
}

/** Bot name of a conversation key. */
export function botOfKey(key: string): string {
  const i = key.indexOf('/');
  return i > 0 ? key.slice(0, i) : primaryBot;
}

/** Pre-multi-bot state used `<chatId>:<threadId>` keys: move them to the primary bot. */
function migrateKeys(s: State): boolean {
  let changed = false;
  const legacy = (k: string) => !k.includes('/');
  const move = (k: string) => `${primaryBot}/${k}`;
  for (const r of Object.values(s.sessions)) {
    if (!r.target.bot) {
      r.target = { ...r.target, bot: primaryBot };
      changed = true;
    }
    if (legacy(r.key)) {
      r.key = move(r.key);
      changed = true;
    }
  }
  for (const m of [s.active, s.prefs] as Record<string, unknown>[]) {
    for (const k of Object.keys(m)) {
      if (!legacy(k)) continue;
      m[move(k)] ??= m[k];
      delete m[k];
      changed = true;
    }
  }
  return changed;
}

export class Store {
  private s: State;
  private timer?: NodeJS.Timeout;

  constructor(private file = paths.state) {
    this.s = { sessions: {}, active: {}, prefs: {} };
    if (fs.existsSync(file)) {
      this.s = { ...this.s, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      // v0.1 stored `mode` instead of `agent`.
      const legacy = (m: unknown) => (m === 'tmux' ? 'claude' : 'claude-headless');
      for (const r of Object.values(this.s.sessions) as any[]) if (!r.agent) r.agent = legacy(r.mode);
      for (const p of Object.values(this.s.prefs) as any[]) if (p.mode && !p.agent) p.agent = legacy(p.mode);
      // In memory only; the daemon persists it with its next write (read-only CLI uses must not write).
      migrateKeys(this.s);
    }
  }

  activeFor(key: string): SessionRec | undefined {
    const id = this.s.active[key];
    const rec = id ? this.s.sessions[id] : undefined;
    return rec && rec.status === 'active' ? rec : undefined;
  }

  get(id: string): SessionRec | undefined {
    return this.s.sessions[id];
  }

  find(prefix: string): SessionRec | undefined {
    return Object.values(this.s.sessions).find((r) => r.id.startsWith(prefix));
  }

  listActive(): SessionRec[] {
    return Object.values(this.s.sessions).filter((r) => r.status === 'active');
  }

  create(target: Target, cwd: string, agent: string): SessionRec {
    const now = Date.now();
    target = { ...target, bot: botOf(target) };
    const rec: SessionRec = {
      id: crypto.randomUUID(),
      key: keyOf(target),
      target,
      cwd,
      agent,
      secret: crypto.randomBytes(24).toString('hex'),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    const prev = this.activeFor(rec.key);
    if (prev) prev.status = 'closed';
    this.s.sessions[rec.id] = rec;
    this.s.active[rec.key] = rec.id;
    this.save();
    return rec;
  }

  update(rec: SessionRec, patch: Partial<SessionRec>): void {
    Object.assign(rec, patch, { updatedAt: Date.now() });
    this.save();
  }

  close(rec: SessionRec): void {
    rec.status = 'closed';
    rec.updatedAt = Date.now();
    if (this.s.active[rec.key] === rec.id) delete this.s.active[rec.key];
    this.save();
  }

  prefs(key: string): ChatPrefs {
    return (this.s.prefs[key] ||= {});
  }

  setPrefs(key: string, p: ChatPrefs): void {
    this.s.prefs[key] = { ...this.prefs(key), ...p };
    this.save();
  }

  /** Debounced atomic write. */
  save(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 50);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
