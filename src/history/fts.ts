import fs from 'node:fs';
import { warn } from '../log.js';
import { writePrivateFileAtomic } from '../secure-fs.js';
import { matches, parseTerms, searchText, type HistoryEvent, type HistoryQuery } from './types.js';

/**
 * On-disk inverted index for one JSONL history file (full-text search without SQLite).
 *
 * The JSONL file stays the source of truth; the index is a disposable cache next to it
 * (`<chat>.fts`, 0600). It holds:
 * - a doc table: byte offset/length of every line plus the fields the filters need
 *   (key, rev, ts, topic, session, reply-to), so time/topic/session filters and "latest
 *   revision per key" never parse the JSONL;
 * - postings: character bigram -> ascending line ordinals (delta varints, base64 on disk).
 *   Bigrams (not words) so CJK text without spaces and 2-character queries ("部署") work,
 *   and any substring of 2+ characters can be looked up.
 *
 * A query intersects the postings of all its terms' bigrams, reads only those lines, and
 * re-checks every candidate with the exact `matches()` filter, so the index can only
 * narrow the scan, never change results. It catches up incrementally from its byte
 * watermark (the JSONL is append-only), and rebuilds from scratch when the file was
 * rewritten (prune: new inode or a shorter file) or the cache is unreadable.
 */

const VERSION = 1;
/** Index the first this-many characters of a message (bot replies can be long); longer docs are always candidates. */
const MAX_INDEX_CHARS = 20_000;
const SAVE_DELAY_MS = 5_000;
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

interface Doc {
  off: number;
  len: number;
  key: string;
  rev: number;
  ts: number;
  /** Topic (0 = main chat). */
  th: number;
  sid?: string;
  rt?: number;
  /** Text longer than MAX_INDEX_CHARS: only the head is indexed, so it is always a candidate. */
  long?: boolean;
}

type DocRow = [number, number, string, number, number, number, string | 0, number | 0, 0 | 1];

interface IndexFile {
  v: number;
  ino: number;
  size: number;
  docs: DocRow[];
  post: Record<string, string>;
}

/** Bigrams (2 code points, no whitespace) of lowercased text. */
export function bigrams(s: string, out = new Set<string>()): Set<string> {
  const cps = Array.from(s);
  for (let i = 0; i + 1 < cps.length; i++) {
    const a = cps[i];
    const b = cps[i + 1];
    if (/\s/.test(a) || /\s/.test(b)) continue;
    out.add(a + b);
  }
  return out;
}

function encodeVarints(ns: number[]): string {
  const bytes: number[] = [];
  let prev = 0;
  for (const n of ns) {
    let d = n - prev;
    prev = n;
    while (d >= 0x80) {
      bytes.push((d & 0x7f) | 0x80);
      d = Math.floor(d / 128);
    }
    bytes.push(d);
  }
  return Buffer.from(bytes).toString('base64');
}

function decodeVarints(b64: string): number[] {
  const buf = Buffer.from(b64, 'base64');
  const out: number[] = [];
  let prev = 0;
  let cur = 0;
  let mul = 1;
  for (const byte of buf) {
    cur += (byte & 0x7f) * mul;
    if (byte & 0x80) mul *= 128;
    else {
      prev += cur;
      out.push(prev);
      cur = 0;
      mul = 1;
    }
  }
  return out;
}

/** Intersect ascending arrays. */
function intersect(a: number[], b: number[]): number[] {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push(a[i]);
      i++;
      j++;
    } else if (a[i] < b[j]) i++;
    else j++;
  }
  return out;
}

export class ChatIndex {
  private docs: Doc[] = [];
  private post = new Map<string, number[] | string>();
  /** key -> ordinal of its highest rev. */
  private latest = new Map<string, number>();
  private ino = -1;
  private size = 0;
  private loaded = false;
  private dirty = false;
  private saveTimer?: NodeJS.Timeout;
  lastUsed = 0;

  constructor(
    readonly file: string,
    readonly idxFile: string,
  ) {}

  private reset(): void {
    this.docs = [];
    this.post = new Map();
    this.latest = new Map();
    this.size = 0;
  }

  private load(st: fs.Stats): void {
    this.loaded = true;
    let raw: string;
    try {
      const fd = fs.openSync(this.idxFile, fs.constants.O_RDONLY | NOFOLLOW);
      try {
        raw = fs.readFileSync(fd, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return; // no index yet
    }
    try {
      const d = JSON.parse(raw) as IndexFile;
      if (d.v !== VERSION || d.ino !== st.ino || !(d.size <= st.size) || !Array.isArray(d.docs)) return;
      this.ino = d.ino;
      this.size = d.size;
      this.docs = d.docs.map(([off, len, key, rev, ts, th, sid, rt, long]) => ({ off, len, key, rev, ts, th, ...(sid ? { sid } : {}), ...(rt ? { rt } : {}), ...(long ? { long: true } : {}) }));
      this.post = new Map(Object.entries(d.post ?? {}));
      this.docs.forEach((doc, i) => this.noteLatest(doc, i));
    } catch (e: any) {
      warn(`history index ${this.idxFile} unreadable, rebuilding:`, e?.message);
      this.reset();
    }
  }

  private noteLatest(doc: Doc, i: number): void {
    const p = this.latest.get(doc.key);
    if (p === undefined || this.docs[p].rev < doc.rev) this.latest.set(doc.key, i);
  }

  private postings(bg: string): number[] {
    const v = this.post.get(bg);
    if (v === undefined) return [];
    if (typeof v === 'string') {
      const arr = decodeVarints(v);
      this.post.set(bg, arr);
      return arr;
    }
    return v;
  }

  private addDoc(e: HistoryEvent, off: number, len: number): void {
    const i = this.docs.length;
    const hay = searchText(e);
    const doc: Doc = {
      off,
      len,
      key: e.key,
      rev: e.rev,
      ts: e.ts,
      th: e.threadId ?? 0,
      ...(e.sessionId ? { sid: e.sessionId } : {}),
      ...(e.replyTo?.messageId ? { rt: e.replyTo.messageId } : {}),
      ...(hay.length > MAX_INDEX_CHARS ? { long: true } : {}),
    };
    this.docs.push(doc);
    this.noteLatest(doc, i);
    for (const bg of bigrams(hay.length > MAX_INDEX_CHARS ? hay.slice(0, MAX_INDEX_CHARS) : hay)) {
      const list = this.postings(bg);
      if (!this.post.has(bg)) this.post.set(bg, list);
      list.push(i);
    }
  }

  /** Bring the index up to date with the JSONL file. */
  sync(): void {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(this.file);
    } catch {
      if (this.docs.length || this.size) this.reset();
      this.ino = -1;
      return;
    }
    if (!st.isFile()) throw new Error(`${this.file} is not a regular file`);
    if (!this.loaded) this.load(st);
    if (st.ino !== this.ino || st.size < this.size) {
      this.reset();
      this.ino = st.ino;
      this.dirty = true;
    }
    if (st.size === this.size) return;
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | NOFOLLOW);
    let buf: Buffer;
    try {
      buf = Buffer.alloc(st.size - this.size);
      let got = 0;
      while (got < buf.length) {
        const n = fs.readSync(fd, buf, got, buf.length - got, this.size + got);
        if (n <= 0) break;
        got += n;
      }
      buf = buf.subarray(0, got);
    } finally {
      fs.closeSync(fd);
    }
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(0x0a, start);
      if (nl < 0) break; // incomplete last line: wait for its newline
      const len = nl - start;
      if (len > 0) {
        try {
          const e = JSON.parse(buf.toString('utf8', start, nl)) as HistoryEvent;
          if (e && typeof e.key === 'string') this.addDoc(e, this.size + start, len);
        } catch {
          // torn line after a crash: skip it (same as a full scan)
        }
      }
      start = nl + 1;
    }
    if (start > 0) {
      this.size += start;
      this.dirty = true;
    }
    this.scheduleSave();
  }

  /** Line ordinals that may match the query terms (undefined = no pruning possible). */
  private candidates(terms: string[]): Set<number> | undefined {
    let cand: number[] | undefined;
    for (const t of terms) {
      for (const bg of bigrams(t)) {
        const p = this.postings(bg);
        cand = cand === undefined ? p.slice() : intersect(cand, p);
        if (!cand.length) break;
      }
      if (cand && !cand.length) break;
    }
    if (cand === undefined) return undefined;
    const set = new Set(cand);
    // Long docs are only partly indexed: never prune them.
    this.docs.forEach((d, i) => d.long && set.add(i));
    return set;
  }

  /**
   * Events of this chat matching `q` (latest revision per key), newest `limit` of them,
   * oldest first. Reads only candidate lines.
   */
  select(q: HistoryQuery, limit: number): HistoryEvent[] {
    this.sync();
    this.lastUsed = Date.now();
    const terms = parseTerms(q.query);
    const cand = terms.length ? this.candidates(terms) : undefined;
    const picked: Doc[] = [];
    const idEnd = q.messageId !== undefined ? `${q.messageId}` : undefined;
    for (const [key, i] of this.latest) {
      if (idEnd && !key.endsWith(idEnd)) continue; // keys end with the message id; matches() checks it exactly
      const d = this.docs[i];
      if (cand && !cand.has(i)) continue;
      if (q.threadId !== undefined && d.th !== q.threadId) continue;
      if (q.sessionId !== undefined && d.sid !== q.sessionId) continue;
      if (q.since !== undefined && d.ts < q.since) continue;
      if (q.until !== undefined && d.ts >= q.until) continue;
      if (q.replyTo !== undefined && d.rt !== q.replyTo) continue;
      picked.push(d);
    }
    picked.sort((a, b) => b.ts - a.ts || b.off - a.off);
    const out: HistoryEvent[] = [];
    if (!picked.length) return out;
    const fd = fs.openSync(this.file, fs.constants.O_RDONLY | NOFOLLOW);
    try {
      for (const d of picked) {
        if (out.length >= limit) break;
        const buf = Buffer.alloc(d.len);
        fs.readSync(fd, buf, 0, d.len, d.off);
        let e: HistoryEvent;
        try {
          e = JSON.parse(buf.toString('utf8'));
        } catch {
          continue;
        }
        if (matches(e, q)) out.push(e);
      }
    } finally {
      fs.closeSync(fd);
    }
    return out.reverse();
  }

  /** Number of messages (latest revisions) in the index. */
  count(): number {
    this.sync();
    return this.latest.size;
  }

  private scheduleSave(): void {
    if (!this.dirty || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.save();
    }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  save(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.dirty || this.ino < 0) return;
    const post: Record<string, string> = {};
    for (const [bg, v] of this.post) post[bg] = typeof v === 'string' ? v : encodeVarints(v);
    const data: IndexFile = {
      v: VERSION,
      ino: this.ino,
      size: this.size,
      docs: this.docs.map((d) => [d.off, d.len, d.key, d.rev, d.ts, d.th, d.sid ?? 0, d.rt ?? 0, d.long ? 1 : 0]),
      post,
    };
    try {
      writePrivateFileAtomic(this.idxFile, JSON.stringify(data));
      this.dirty = false;
    } catch (e: any) {
      warn(`history index ${this.idxFile} not saved:`, e?.message);
    }
  }

  /** Forget everything and remove the cache file (after the JSONL was rewritten). */
  drop(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    this.reset();
    this.ino = -1;
    this.loaded = true;
    this.dirty = false;
    fs.rmSync(this.idxFile, { force: true });
  }
}

/** Index cache for many chat files, with a cap on how many are kept in memory. */
export class IndexCache {
  private map = new Map<string, ChatIndex>();

  constructor(private max = 200) {}

  of(file: string): ChatIndex {
    let ix = this.map.get(file);
    if (!ix) {
      ix = new ChatIndex(file, file.replace(/\.jsonl$/, '.fts'));
      this.map.set(file, ix);
      if (this.map.size > this.max) {
        const old = [...this.map.values()].filter((x) => x !== ix).sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (old) {
          old.save();
          this.map.delete(old.file);
        }
      }
    }
    return ix;
  }

  drop(file: string): void {
    const ix = this.map.get(file);
    if (ix) ix.drop();
    else fs.rmSync(file.replace(/\.jsonl$/, '.fts'), { force: true });
    this.map.delete(file);
  }

  saveAll(): void {
    for (const ix of this.map.values()) ix.save();
  }
}
