/** Decisions asked by sessions ($TGMUX_HOME/decisions.json). */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writePrivateFileAtomic } from '../secure-fs.js';
import type { Target } from '../store.js';

export type DecisionState = 'pending' | 'answered' | 'cancelled';

export interface DecisionOption {
  key: string;
  label: string;
}

export interface Decision {
  id: string;
  /** Asking session, its bot and conversation (the answer goes back there). */
  sessionId: string;
  bot: string;
  target: Target;
  sessionTitle?: string;
  agent?: string;
  question: string;
  options: DecisionOption[];
  recommend?: string;
  reason?: string;
  context?: string;
  /** Dedupe key: asking again with the same key (same session) updates the pending decision. */
  key?: string;
  state: DecisionState;
  createdAt: number;
  updatedAt: number;
  /** The Telegram card (steward chat, or the asking chat when no steward chat is set). */
  card?: { target: Target; messageId: number };
  answer?: { choice?: string; text?: string; by?: number; byName?: string; via: 'telegram' | 'dashboard' | 'cli'; at: number };
  delivery?: { ok: boolean; at: number; error?: string };
}

const MAX_KEEP = 500;

export class DecisionStore {
  private file: string;
  private cache?: { mtime: number; list: Decision[] };

  constructor(home: string) {
    this.file = path.join(home, 'decisions.json');
  }

  all(): Decision[] {
    let mtime = 0;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      return [];
    }
    if (this.cache?.mtime === mtime) return structuredClone(this.cache.list);
    let list: Decision[] = [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw?.decisions)) list = raw.decisions.filter((d: any) => d && typeof d.id === 'string');
    } catch {}
    this.cache = { mtime, list };
    return structuredClone(list);
  }

  get(id: string): Decision | undefined {
    return this.all().find((d) => d.id === id);
  }

  private save(list: Decision[]): void {
    // Keep every pending decision, and the newest closed ones.
    const pending = list.filter((d) => d.state === 'pending');
    const closed = list.filter((d) => d.state !== 'pending').sort((a, b) => b.updatedAt - a.updatedAt).slice(0, Math.max(0, MAX_KEEP - pending.length));
    const keep = [...pending, ...closed].sort((a, b) => a.createdAt - b.createdAt);
    writePrivateFileAtomic(this.file, JSON.stringify({ v: 1, decisions: keep }, null, 2) + '\n');
    this.cache = undefined;
  }

  /** Insert, or update a pending decision with the same session + key. */
  upsert(d: Omit<Decision, 'id' | 'state' | 'createdAt' | 'updatedAt'>): { decision: Decision; updated: boolean } {
    const list = this.all();
    const now = Date.now();
    const same = d.key ? list.find((x) => x.state === 'pending' && x.sessionId === d.sessionId && x.key === d.key) : undefined;
    if (same) {
      Object.assign(same, d, { card: same.card, updatedAt: now });
      this.save(list);
      return { decision: same, updated: true };
    }
    let id: string;
    do id = crypto.randomBytes(4).toString('hex');
    while (list.some((x) => x.id === id));
    const rec: Decision = { ...d, id, state: 'pending', createdAt: now, updatedAt: now };
    list.push(rec);
    this.save(list);
    return { decision: rec, updated: false };
  }

  update(id: string, fn: (d: Decision) => void): Decision | undefined {
    const list = this.all();
    const d = list.find((x) => x.id === id);
    if (!d) return undefined;
    fn(d);
    d.updatedAt = Date.now();
    this.save(list);
    return d;
  }
}
