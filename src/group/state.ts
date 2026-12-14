import fs from 'node:fs';
import path from 'node:path';
import { writePrivateFileAtomic } from '../secure-fs.js';
import type { GroupRec, PrivateReplyMode } from './types.js';

interface State {
  v: 1;
  /** conversation key (creator bot) -> record */
  groups: Record<string, GroupRec>;
  /** `<bot>/<chatId>` -> private reply mode set with /reply-mode */
  replyModes: Record<string, PrivateReplyMode>;
}

/** Max records kept; the oldest are dropped (a record only steers routing and titles). */
const MAX_GROUPS = 2000;

/** Conversations created by /g, /t, /tw and private reply modes: `$TGMUX_HOME/groups.json` (0600, atomic). */
export class GroupStore {
  private s: State = { v: 1, groups: {}, replyModes: {} };

  constructor(readonly file: string) {
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.s = { v: 1, groups: raw.groups ?? {}, replyModes: raw.replyModes ?? {} };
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
