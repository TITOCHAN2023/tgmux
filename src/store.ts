import crypto from 'node:crypto';
import type { LocaleSetting } from './i18n/types.js';
import fs from 'node:fs';
import { paths } from './config.js';
import type { UsageTotals } from './usage/ledger.js';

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
  /** Real path of `cwd` when a sandboxed session first started. */
  realCwd?: string;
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
  /** Set when the session is closed (kept so /sessions and /resume can find it). */
  closedAt?: number;
  /** Name given with /rename, or taken from the /g group (then numbered: "name", "name 1", "name 2" …). */
  title?: string;
  /** The user chose the title (/rename): neither the group nor the agent changes it. */
  titleByUser?: boolean;
  /** Last prompt sent to the CLI (for /retry), with attachment paths appended. */
  lastPrompt?: string;
  /** Forked from another session (/fork). `native`: the CLI forks the parent's context itself. */
  forkOf?: { sessionId: string; cliSessionId?: string; native: boolean };
  /** Cumulative token usage reported by the CLI since tgmux spawned it (usage ledger totals). */
  usage?: UsageTotals;
  /** Latest context-window measurement reported by the CLI. */
  context?: { used: number; window?: number };
  /** /display: live terminal screenshots while a turn runs (tmux-backed sessions). Default hidden. */
  display?: 'hidden' | 'screenshot';
  /** Telegram user who started the latest turn (`tgmux send --dm caller`). */
  callerId?: number;
  /** Model override for this session (scheduled task --model); passed to the CLI at launch. */
  model?: string;
  /** Reasoning effort (scheduled task --reasoning-effort): Claude --effort, Codex model_reasoning_effort. */
  effort?: string;
  /** /fork requests queued while this session was busy (persisted so a daemon restart keeps them). */
  pendingForks?: { target: Target; task: string; at?: number; by?: number }[];
  /** A turn in flight (cleared when it ends): lets a daemon restart pick the reply up again. */
  turn?: TurnState;
  // ---- chat features (package B)
  /** Telegram user who started the session (topic starter; /relay owner, close-own-session). */
  ownerId?: number;
  /** /modelpin: model / effort explicitly pinned to this session (survives restart and resume). */
  modelPinned?: boolean;
  /** /idlecompact: send /compact after `minutes` idle (default 55). */
  idleCompact?: { on: boolean; minutes?: number };
  /** Last /compact sent by idle-compact (no second compact without new activity). */
  idleCompactAt?: number;
}

/** In-flight turn, persisted so a restarted daemon can finish the same reply. */
export interface TurnState {
  startedAt: number;
  /** Reply messages (edit mode) or the native draft id (private-chat streaming). */
  msgIds: number[];
  draftId?: number;
  replyTo?: number;
  /** Person the turn acts for (a daemon restart must not lose or swap them). */
  callerId?: number;
  starterId?: number;
  people?: number[];
  /** Agent that ran the turn and how the reply streamed. */
  agent: string;
  stream: 'native' | 'edit';
  /** sendmode: which `tgmux send` calls this turn made (restart recovery without a transcript). */
  send?: import('./sendmode/turn.js').SendTurnSnapshot;
  /** Claude tmux: transcript and byte offset where the turn started (re-read after a restart). */
  transcript?: string;
  offset?: number;
}

/** Chat-wide (all topics) preferences. */
export interface ChatSettings {
  /** /lang: this chat's UI language (src/i18n/types.ts, or auto); unset = the bot / global config. */
  locale?: LocaleSetting;
  /** Show tool-call lines in replies (/cot). Default true. */
  cot?: boolean;
  /** /context-sharing on|off: overrides config groupContext.enabled for this chat (stored under the primary bot). */
  contextSharing?: boolean;
  // ---- chat features (package B)
  /** /mention-mode: overrides the bot default for this group. */
  mentionMode?: 'always' | 'topic' | 'never' | 'ambient';
  /** /oncall bind: everyone in the group may talk; new sessions start in `dir`. */
  oncall?: { dir: string; by?: number; at: number; auto?: boolean };
  /** /oncall unbind (or released): never auto-bound again by defaultOncall. */
  oncallReleased?: boolean;
  /** /card pin on|off: overrides the bot's pinStreamingCard here. */
  cardPin?: boolean;
  /** Message id of the status card this bot pinned (unpinned when the next one is pinned). */
  pinnedCard?: number;
  /** Group messages that arrive while a turn runs wait for it to end (serial processing). */
  serial?: boolean;
  /** Close sessions here after this many idle minutes (0/undefined = never; locked sessions are kept). */
  idleCloseMinutes?: number;
  /** Assistant mode: the owner of this group (the user who added the bot, or /assistant claim). */
  assistantOwner?: number;
  /** /peers off: sessions of other chats cannot list, read or ask the sessions here. */
  peersOff?: boolean;
  /** /project enable: this bot is the controller of the group's project. */
  projectMode?: boolean;
}

export interface ChatPrefs {
  cwd?: string;
  agent?: string;
  /** /model, /effort without a session: used by the next session here. */
  model?: string;
  effort?: string;
}

interface State {
  sessions: Record<string, SessionRec>;
  /** conversation key -> active session id */
  active: Record<string, string>;
  prefs: Record<string, ChatPrefs>;
  /** chatId -> chat-wide settings. */
  chats: Record<string, ChatSettings>;
  /** State schema version. */
  v?: number;
}

/** Closed sessions kept for /sessions and /resume; older ones are dropped. */
const MAX_CLOSED = 500;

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

/** A topic nobody has: what a new one would start with. */
export const NEW_TOPIC = 2 ** 31 - 1;

export function keyOf(t: Target): string {
  return `${botOf(t)}/${t.chatId}:${t.threadId ?? 0}`;
}

/** Bot name of a conversation key. */
export function botOfKey(key: string): string {
  const i = key.indexOf('/');
  return i > 0 ? key.slice(0, i) : primaryBot;
}

/** Target of a conversation key (`<bot>/<chatId>:<threadId>`). */
export function targetOfKey(key: string): Target {
  const m = /^(?:([^/]+)\/)?(-?\d+):(\d+)$/.exec(key);
  if (!m) return { chatId: 0, bot: botOfKey(key) };
  return { chatId: Number(m[2]), ...(Number(m[3]) ? { threadId: Number(m[3]) } : {}), bot: m[1] || primaryBot };
}

/** Key of chat-wide settings (`chats` map): per bot, like everything else. */
function chatKey(chatId: number, bot?: string): string {
  return `${bot || primaryBot}/${chatId}`;
}

/** Pre-multi-bot state used `<chatId>:<threadId>` / `<chatId>` keys: move them to the primary bot. */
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
  for (const m of [s.active, s.prefs, s.chats] as Record<string, unknown>[]) {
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

  /** Default name of a new session (src/group/service.ts: the name of its /g group). */
  nameFor?: (target: Target) => string | undefined;

  constructor(private file = paths.state) {
    this.s = { sessions: {}, active: {}, prefs: {}, chats: {}, v: 2 };
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.s = { ...this.s, ...raw, v: raw.v ?? 1 };
      this.s.chats ||= {};
      // v0.1 stored `mode` instead of `agent`.
      const legacy = (m: unknown) => (m === 'tmux' ? 'claude' : 'claude-headless');
      for (const r of Object.values(this.s.sessions) as any[]) if (!r.agent) r.agent = legacy(r.mode);
      for (const p of Object.values(this.s.prefs) as any[]) if (p.mode && !p.agent) p.agent = legacy(p.mode);
      // v2: closed sessions carry closedAt; title / lastPrompt / usage are optional.
      if ((this.s.v ?? 1) < 2) {
        for (const r of Object.values(this.s.sessions)) if (r.status === 'closed' && !r.closedAt) r.closedAt = r.updatedAt;
        this.s.v = 2;
      }
      // Multi-bot keys. In memory only; the daemon persists it with its next write (read-only CLI uses must not write).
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

  listAll(): SessionRec[] {
    return Object.values(this.s.sessions);
  }

  listActive(): SessionRec[] {
    return Object.values(this.s.sessions).filter((r) => r.status === 'active');
  }

  /** Closed sessions of every chat and bot, most recently closed first (dashboard). */
  listClosed(): SessionRec[] {
    return Object.values(this.s.sessions)
      .filter((r) => r.status === 'closed')
      .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));
  }

  /** Every session (active and closed) of one chat and bot, all topics, newest first. */
  listForChat(chatId: number, bot?: string): SessionRec[] {
    const b = bot || primaryBot;
    return Object.values(this.s.sessions)
      .filter((r) => r.target.chatId === chatId && botOf(r.target) === b)
      .sort((a, b) => (b.closedAt ?? b.updatedAt) - (a.closedAt ?? a.updatedAt));
  }

  /** Sessions forked from `parentId` (/forklist), oldest first. */
  listForks(parentId: string): SessionRec[] {
    return Object.values(this.s.sessions)
      .filter((r) => r.forkOf?.sessionId === parentId)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Make a closed session the active one of its conversation again (closing whatever is active there). */
  reopen(rec: SessionRec): void {
    const prev = this.activeFor(rec.key);
    if (prev && prev.id !== rec.id) this.markClosed(prev);
    rec.status = 'active';
    rec.closedAt = undefined;
    rec.updatedAt = Date.now();
    this.s.active[rec.key] = rec.id;
    this.save();
  }

  chatSettings(chatId: number, bot?: string): ChatSettings {
    return this.s.chats[chatKey(chatId, bot)] ?? {};
  }

  setChatSettings(chatId: number, p: ChatSettings, bot?: string): void {
    this.s.chats[chatKey(chatId, bot)] = { ...this.chatSettings(chatId, bot), ...p };
    this.save();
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
    const name = this.nameFor?.(target);
    if (name) rec.title = this.freeTitle(name);
    const prev = this.activeFor(rec.key);
    if (prev) this.markClosed(prev);
    this.s.sessions[rec.id] = rec;
    this.s.active[rec.key] = rec.id;
    this.save();
    return rec;
  }

  /** `name`, or `name 1`, `name 2` … when another session (open or closed) has it. */
  freeTitle(name: string, self?: SessionRec): string {
    const base = Array.from(name.replace(/\s+/g, ' ').trim()).slice(0, 58).join('');
    const taken = new Set(Object.values(this.s.sessions).filter((r) => r !== self).map((r) => r.title));
    let title = base;
    for (let n = 1; taken.has(title); n++) title = `${base} ${n}`;
    return title;
  }

  /**
   * Name the sessions `mine` selects after their group: those without a name, and those that still have
   * the group's `old` name. A name given with /rename stays. Does not count as activity (updatedAt).
   */
  nameSessions(mine: (r: SessionRec) => boolean, name: string, old?: string): void {
    const base = old && Array.from(old.replace(/\s+/g, ' ').trim()).slice(0, 58).join('');
    const numbered = (title: string) => title.startsWith(`${base} `) && /^\d+$/.test(title.slice(base!.length + 1));
    const follows = (r: SessionRec) => !r.titleByUser && (!r.title || (!!base && (r.title === base || numbered(r.title))));
    const list = Object.values(this.s.sessions).filter((r) => follows(r) && mine(r)).sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || a.createdAt - b.createdAt);
    if (!list.length || (old === name && list.every((r) => r.title))) return;
    if (old !== undefined && old !== name) for (const r of list) r.title = undefined;
    for (const r of list) r.title ??= this.freeTitle(name, r);
    this.save();
  }

  update(rec: SessionRec, patch: Partial<SessionRec>): void {
    Object.assign(rec, patch, { updatedAt: Date.now() });
    this.save();
  }

  // ---- integrations (src/api/headless.ts): move an idle session to another conversation (headless publish / bind)
  rebind(rec: SessionRec, target: Target): void {
    const t = { ...target, bot: botOf(target) };
    const key = keyOf(t);
    const prev = this.activeFor(key);
    if (prev && prev.id !== rec.id) throw new Error('that conversation already has an active session');
    if (this.s.active[rec.key] === rec.id) delete this.s.active[rec.key];
    Object.assign(rec, { target: t, key, updatedAt: Date.now() });
    this.s.active[key] = rec.id;
    this.save();
  }

  close(rec: SessionRec): void {
    this.markClosed(rec);
    if (this.s.active[rec.key] === rec.id) delete this.s.active[rec.key];
    this.save();
  }

  private markClosed(rec: SessionRec): void {
    const now = Date.now();
    rec.status = 'closed';
    rec.closedAt = now;
    rec.updatedAt = now;
    this.pruneClosed();
  }

  private pruneClosed(): void {
    const closed = Object.values(this.s.sessions).filter((r) => r.status === 'closed');
    if (closed.length <= MAX_CLOSED) return;
    closed.sort((a, b) => (a.closedAt ?? a.updatedAt) - (b.closedAt ?? b.updatedAt));
    for (const r of closed.slice(0, closed.length - MAX_CLOSED)) delete this.s.sessions[r.id];
  }

  prefs(key: string): ChatPrefs {
    return (this.s.prefs[key] ||= {});
  }

  /** Every chat-wide settings entry (dashboard, idle close). Keys are `<bot>/<chatId>`. */
  allChatSettings(): { bot: string; chatId: number; s: ChatSettings }[] {
    return Object.entries(this.s.chats).map(([k, s]) => ({ bot: k.slice(0, k.indexOf('/')), chatId: Number(k.slice(k.indexOf('/') + 1)), s }));
  }

  /** Drop the per-conversation cwd of every conversation of one chat (/oncall bind takes effect). */
  clearChatCwd(chatId: number, bot?: string): void {
    const prefix = `${bot || primaryBot}/${chatId}:`;
    for (const [k, p] of Object.entries(this.s.prefs)) if (k.startsWith(prefix) && p.cwd) delete p.cwd;
    this.save();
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
