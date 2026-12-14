import fs from 'node:fs';
import path from 'node:path';
import { writePrivateFileAtomic } from '../secure-fs.js';
import type { GroupRec, PendingShare, PrivateReplyMode } from './types.js';

interface State {
  v: 1;
  /** conversation key (creator bot) -> record */
  groups: Record<string, GroupRec>;
  /** `<bot>/<chatId>` -> private reply mode set with /reply-mode */
  replyModes: Record<string, PrivateReplyMode>;
  /** request_chat id -> /g waiting for the user to pick a group */
  pending: Record<string, PendingShare>;
}

/** A pending request_chat keyboard is honoured for a day. */
export const PENDING_TTL_MS = 24 * 3600_000;

/** Max records kept; the oldest are dropped (a record only steers routing and titles). */
const MAX_GROUPS = 2000;

/** Conversations created by /g, /t, /tw and private reply modes: `$TGMUX_HOME/groups.json` (0600, atomic). */
export class GroupStore {
  private s: State = { v: 1, groups: {}, replyModes: {}, pending: {} };

  constructor(readonly file: string) {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.s = { v: 1, groups: raw.groups ?? {}, replyModes: raw.replyModes ?? {}, pending: raw.pending ?? {} };
    }
  }

  static at(home: string): GroupStore {
    return new GroupStore(path.join(home, 'groups.json'));
  }

  get(key: string): GroupRec | undefined {
    return this.s.groups[key];
  }

  all(): GroupRec[] {
    return Object.values(this.s.groups);
  }

  put(rec: GroupRec): void {
    this.s.groups[rec.key] = rec;
    const all = Object.values(this.s.groups);
    if (all.length > MAX_GROUPS) {
      all.sort((a, b) => a.createdAt - b.createdAt);
      for (const r of all.slice(0, all.length - MAX_GROUPS)) delete this.s.groups[r.key];
    }
    this.save();
  }

  update(rec: GroupRec, patch: Partial<GroupRec>): void {
    Object.assign(rec, patch);
    this.s.groups[rec.key] = rec;
    this.save();
  }

  remove(key: string): void {
    if (!this.s.groups[key]) return;
    delete this.s.groups[key];
    this.save();
  }

  /** The /g space a message is in: the topic itself, or a whole-chat group (any creator bot). */
  spaceOf(chatId: number, threadId?: number): GroupRec | undefined {
    let whole: GroupRec | undefined;
    for (const r of Object.values(this.s.groups)) {
      if (r.chatId !== chatId) continue;
      if (r.kind === 'topic' && threadId && r.threadId === threadId) return r;
      if (r.kind === 'chat') whole = r;
    }
    return whole;
  }

  // ---- request_chat keyboards waiting for chat_shared

  addPending(p: PendingShare, now = Date.now()): void {
    for (const [k, v] of Object.entries(this.s.pending)) {
      // One open keyboard per user and bot; expired ones go too.
      if ((v.bot === p.bot && v.userId === p.userId) || now - v.createdAt > PENDING_TTL_MS) delete this.s.pending[k];
    }
    this.s.pending[String(p.requestId)] = p;
    this.save();
  }

  pending(requestId: number, now = Date.now()): PendingShare | undefined {
    const p = this.s.pending[String(requestId)];
    return p && now - p.createdAt <= PENDING_TTL_MS ? p : undefined;
  }

  pendingFor(bot: string, userId: number, now = Date.now()): PendingShare | undefined {
    return Object.values(this.s.pending).find((p) => p.bot === bot && p.userId === userId && now - p.createdAt <= PENDING_TTL_MS);
  }

  dropPending(requestId: number): void {
    if (!this.s.pending[String(requestId)]) return;
    delete this.s.pending[String(requestId)];
    this.save();
  }

  /** Real groups (MTProto backend) of a bot: the whole chat is one session. */
  isWholeChat(bot: string, chatId: number): GroupRec | undefined {
    const r = this.s.groups[`${bot}/${chatId}:0`];
    return r?.kind === 'chat' ? r : undefined;
  }

  replyMode(bot: string, chatId: number): PrivateReplyMode | undefined {
    return this.s.replyModes[`${bot}/${chatId}`];
  }

  setReplyMode(bot: string, chatId: number, mode: PrivateReplyMode | undefined): void {
    const k = `${bot}/${chatId}`;
    if (mode) this.s.replyModes[k] = mode;
    else delete this.s.replyModes[k];
    this.save();
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writePrivateFileAtomic(this.file, JSON.stringify(this.s, null, 2) + '\n');
  }
}
