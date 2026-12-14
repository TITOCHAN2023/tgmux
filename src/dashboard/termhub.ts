/**
 * Web terminal frames: one capture loop per session shared by every viewer, and
 * incremental updates (only changed rows, with scroll detection) plus a periodic full frame.
 */
import type { Line } from './ansi.js';
import type { Screen } from './terminal.js';

export interface FullFrame {
  type: 'frame';
  lines: Line[];
  cols: number;
  rows: number;
  cursor?: { x: number; y: number };
}

export interface DeltaFrame {
  type: 'delta';
  /** Drop this many lines from the top first (the screen scrolled). */
  shift?: number;
  /** Line count after the update. */
  n: number;
  /** [index, line] for every changed line. */
  set: [number, Line][];
  cols: number;
  rows: number;
  cursor?: { x: number; y: number };
}

export type Frame = FullFrame | DeltaFrame;

/** How many lines to look back for a scroll. */
const MAX_SHIFT = 400;

/** Scroll offset k (prev[k + i] === cur[i] for the first lines), or 0. */
export function detectShift(prev: string[], cur: string[]): number {
  if (!prev.length || !cur.length || prev[0] === cur[0]) return 0;
  for (let k = 1; k <= Math.min(MAX_SHIFT, prev.length - 1); k++) {
    const probe = Math.min(3, cur.length, prev.length - k);
    let ok = true;
    for (let i = 0; i < probe && ok; i++) ok = prev[k + i] === cur[i];
    if (ok) return k;
  }
  return 0;
}

/** Per-viewer encoder: remembers what this viewer has and emits the smallest frame. */
export class FrameEncoder {
  private prev: string[] | undefined;
  private prevMeta = '';
  private lastFull = 0;
  private sinceFull = 0;

  constructor(
    private fullEveryMs = 15_000,
    private now: () => number = Date.now,
  ) {}

  /** Next frame for this viewer, or undefined when nothing changed. `keys` = JSON of each line. */
  encode(screen: Screen, keys: string[]): Frame | undefined {
    const meta = JSON.stringify([screen.cols, screen.rows, screen.cursor ?? null]);
    const prev = this.prev;
    const t = this.now();
    if (!prev || t - this.lastFull >= this.fullEveryMs) return this.full(screen, keys, meta, t);
    if (meta === this.prevMeta && prev.length === keys.length && prev.every((k, i) => k === keys[i])) return undefined;
    const shift = detectShift(prev, keys);
    const base = shift ? prev.slice(shift) : prev;
    const set: [number, Line][] = [];
    for (let i = 0; i < keys.length; i++) if (base[i] !== keys[i]) set.push([i, screen.lines[i]]);
    // Mostly new content: a full frame is smaller and simpler.
    if (set.length > keys.length * 0.6) return this.full(screen, keys, meta, t);
    this.prev = keys;
    this.prevMeta = meta;
    this.sinceFull++;
    return { type: 'delta', ...(shift ? { shift } : {}), n: keys.length, set, cols: screen.cols, rows: screen.rows, cursor: screen.cursor };
  }

  private full(screen: Screen, keys: string[], meta: string, t: number): FullFrame {
    this.prev = keys;
    this.prevMeta = meta;
    this.lastFull = t;
    this.sinceFull = 0;
    return { type: 'frame', lines: screen.lines, cols: screen.cols, rows: screen.rows, cursor: screen.cursor };
  }

  /** Force a full frame next time (e.g. the viewer asked for a resync). */
  reset(): void {
    this.prev = undefined;
  }
}

export interface Viewer {
  /** Called with each new capture (shared by every viewer of the session). */
  onScreen(screen: Screen, keys: string[]): void;
  onError(err: unknown): void;
}

interface Loop {
  viewers: Set<Viewer>;
  timer?: NodeJS.Timeout;
  busy: boolean;
  last?: { screen: Screen; keys: string[] };
  /** Capture again right after the running one (input arrived meanwhile). */
  again: boolean;
}

/** One capture loop per session, shared by all its viewers; stops when the last one leaves. */
export class TerminalHub {
  private loops = new Map<string, Loop>();

  constructor(
    private capture: (sid: string) => Promise<Screen>,
    private intervalMs = 400,
  ) {}

  /** Number of capture loops running (tests / stats). */
  get running(): number {
    return this.loops.size;
  }

  viewers(sid: string): number {
    return this.loops.get(sid)?.viewers.size ?? 0;
  }

  subscribe(sid: string, v: Viewer): () => void {
    let loop = this.loops.get(sid);
    if (!loop) {
      loop = { viewers: new Set(), busy: false, again: false };
      this.loops.set(sid, loop);
      const l = loop;
      l.timer = setInterval(() => void this.tick(sid, l), this.intervalMs);
    }
    loop.viewers.add(v);
    // A newcomer gets the latest screen at once (no extra capture), then a fresh one.
    if (loop.last) v.onScreen(loop.last.screen, loop.last.keys);
    void this.tick(sid, loop);
    return () => this.unsubscribe(sid, v);
  }

  private unsubscribe(sid: string, v: Viewer): void {
    const loop = this.loops.get(sid);
    if (!loop) return;
    loop.viewers.delete(v);
    if (!loop.viewers.size) {
      clearInterval(loop.timer);
      this.loops.delete(sid);
    }
  }

  /** Input arrived: capture soon instead of waiting for the next tick. */
  poke(sid: string, delayMs = 60): void {
    const loop = this.loops.get(sid);
    if (loop) setTimeout(() => void this.tick(sid, loop), delayMs);
  }

  private async tick(sid: string, loop: Loop): Promise<void> {
    if (loop.busy) {
      loop.again = true;
      return;
    }
    if (this.loops.get(sid) !== loop) return;
    loop.busy = true;
    try {
      const screen = await this.capture(sid);
      const keys = screen.lines.map((l) => JSON.stringify(l));
      loop.last = { screen, keys };
      for (const v of [...loop.viewers]) v.onScreen(screen, keys);
    } catch (e) {
      for (const v of [...loop.viewers]) v.onError(e);
    } finally {
      loop.busy = false;
      if (loop.again) {
        loop.again = false;
        void this.tick(sid, loop);
      }
    }
  }

  close(): void {
    for (const l of this.loops.values()) clearInterval(l.timer);
    this.loops.clear();
  }
}
