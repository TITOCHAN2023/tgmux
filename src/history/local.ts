import fs from 'node:fs';
import path from 'node:path';
import { appendPrivate, readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';
import { IndexCache } from './fts.js';
import { clampLimit, tail, type HistoryBackend, type HistoryEvent, type HistoryQuery } from './types.js';

export interface Retention {
  /** Drop events older than this many days (0 = keep forever). */
  retentionDays?: number;
  /** Keep at most this many messages per chat (0 = unlimited). */
  maxPerChat?: number;
}

/**
 * Append-only JSONL store, one file per (bot, chat):  <dir>/<bot>/<chatId>.jsonl
 * Each line is a full event version. Reads collapse by key keeping the highest rev,
 * so edits and replays are cheap appends. A per-file key→rev index (built lazily)
 * makes appends idempotent. Reads and full-text search go through a per-file on-disk
 * inverted index (src/history/fts.ts), a cache that is rebuilt from the JSONL when needed.
 */
export class LocalHistory implements HistoryBackend {
  private index = new Map<string, Map<string, number>>();
  private fts = new IndexCache();

  constructor(readonly dir: string) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  private fileOf(bot: string, chatId: number): string {
    if (!/^[\w.-]{1,64}$/.test(bot) || bot.startsWith('.')) throw new Error(`invalid bot id: ${bot}`);
    if (!Number.isSafeInteger(chatId)) throw new Error(`invalid chat id: ${chatId}`);
    return path.join(this.dir, bot, `${chatId}.jsonl`);
  }

  private readFile(file: string): HistoryEvent[] {
    const out: HistoryEvent[] = [];
    for (const line of readNoFollow(file).split('\n')) {
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // A torn last line after a crash: skip it.
      }
    }
    return out;
  }

  private indexOf(file: string): Map<string, number> {
    let idx = this.index.get(file);
    if (!idx) {
      idx = new Map();
      for (const e of this.readFile(file)) if ((idx.get(e.key) ?? -Infinity) < e.rev) idx.set(e.key, e.rev);
      this.index.set(file, idx);
    }
    return idx;
  }

  async append(events: HistoryEvent[]): Promise<{ accepted: number; duplicates: number }> {
    return this.appendSync(events);
  }

  appendSync(events: HistoryEvent[]): { accepted: number; duplicates: number } {
    let accepted = 0;
    let duplicates = 0;
    const byFile = new Map<string, { lines: string[]; revs: Map<string, number> }>();
    for (const e of events) {
      const file = this.fileOf(e.bot, e.chatId);
      const add = byFile.get(file) ?? { lines: [], revs: new Map<string, number>() };
      const prev = add.revs.get(e.key) ?? this.indexOf(file).get(e.key);
      if (prev !== undefined && prev >= e.rev) {
        duplicates++;
        continue;
      }
      accepted++;
      add.revs.set(e.key, e.rev);
      add.lines.push(JSON.stringify(e));
      byFile.set(file, add);
    }
    // Known only once written: after a failed write (disk full) the sender's retry must not count as a duplicate.
    for (const [file, add] of byFile) {
      appendPrivate(file, add.lines.join('\n') + '\n');
      const idx = this.indexOf(file);
      for (const [key, rev] of add.revs) idx.set(key, rev);
    }
    return { accepted, duplicates };
  }

  /** All events of one chat, collapsed to the latest rev per key. */
  private chatEvents(bot: string, chatId: number): HistoryEvent[] {
    const latest = new Map<string, HistoryEvent>();
    for (const e of this.readFile(this.fileOf(bot, chatId))) {
      const p = latest.get(e.key);
      if (!p || p.rev < e.rev) latest.set(e.key, e);
    }
    return [...latest.values()];
  }

  private bots(): string[] {
    try {
      return fs.readdirSync(this.dir, { withFileTypes: true }).filter((d) => d.isDirectory() && /^[\w-][\w.-]{0,63}$/.test(d.name)).map((d) => d.name);
    } catch {
      return [];
    }
  }

  private chats(bot: string): number[] {
    try {
      return fs
        .readdirSync(path.join(this.dir, bot))
        .map((f) => f.match(/^(-?\d+)\.jsonl$/))
        .filter((m): m is RegExpMatchArray => !!m)
        .map((m) => Number(m[1]));
    } catch {
      return [];
    }
  }

  /** Optional allow-list applied while scanning (used by the hub for token scopes). */
  async query(q: HistoryQuery, allow?: (bot: string, chatId: number) => boolean): Promise<HistoryEvent[]> {
    return this.querySync(q, allow);
  }

  querySync(q: HistoryQuery, allow?: (bot: string, chatId: number) => boolean): HistoryEvent[] {
    const out: HistoryEvent[] = [];
    const limit = clampLimit(q.limit);
    const bots = q.bot !== undefined ? [q.bot] : this.bots();
    for (const bot of bots) {
      const chats = q.chatId !== undefined ? [q.chatId] : this.chats(bot);
      for (const chatId of chats) {
        if (allow && !allow(bot, chatId)) continue;
        out.push(...this.fts.of(this.fileOf(bot, chatId)).select(q, limit));
      }
    }
    return tail(out, limit);
  }

  /** Persist index caches now (shutdown). */
  flushIndex(): void {
    this.fts.saveAll();
  }

  /** Rewrite each chat file keeping only the latest rev of events within retention. */
  prune(r: Retention, now = Date.now()): { removed: number } {
    let removed = 0;
    for (const bot of this.bots()) {
      for (const chatId of this.chats(bot)) {
        const file = this.fileOf(bot, chatId);
        const before = this.readFile(file).length;
        let evs = this.chatEvents(bot, chatId).sort((a, b) => a.ts - b.ts);
        const latest = evs.length; // edits are extra revision lines of one message
        if (r.retentionDays && r.retentionDays > 0) evs = evs.filter((e) => e.ts >= now - r.retentionDays! * 86_400_000);
        if (r.maxPerChat && r.maxPerChat > 0 && evs.length > r.maxPerChat) evs = evs.slice(-r.maxPerChat);
        if (evs.length === before) continue;
        // Rewriting also compacts superseded revisions; only dropped messages count as removed.
        removed += latest - evs.length;
        if (!evs.length) fs.unlinkSync(file);
        else writePrivateFileAtomic(file, evs.map((e) => JSON.stringify(e)).join('\n') + '\n');
        this.index.delete(file);
        this.fts.drop(file);
      }
    }
    return { removed };
  }

  async close(): Promise<void> {
    this.flushIndex();
  }
}
