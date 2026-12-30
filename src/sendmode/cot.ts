/**
 * replyMode "send": the read-only CoT side channel (botmux worker.ts "Thinking (CoT) side-channel").
 *
 * Replies still come only from `tgmux send`. This module tails what the CLI writes anyway (Claude's
 * transcript JSONL and OpenCode's database; Codex and Antigravity come through their adapter bridges) purely for
 * display: thinking text and tool steps go into the status card / native draft, the observed model
 * and token usage into the header and footer. It never writes CLI config or hooks, never turns
 * transcript text into a reply (narration `text` entries are dropped), and is best-effort: when the
 * transcript cannot be found nothing changes.
 *
 * Parsing is botmux's own code (src/botmux/, ported verbatim where practical): extractCotEntries
 * (Claude), the Codex App CoT collector, the JSONL cursor. This file only
 * adapts botmux `CotEntry` values to tgmux runner events and adds the per-turn cap.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CotEntry } from '../botmux/types.js';
import { extractCotEntries, servingModelFromAssistantEvent, type TranscriptEvent } from '../botmux/claude-transcript.js';
import { scanJsonlFromOffset } from '../botmux/jsonl-cursor.js';
import { ClaudeTranscriptUsage } from '../runners/usage.js';
import { summarizeTool, type RunnerEvents, type UsageDelta } from '../runners/types.js';
import { opencodeDbBridge, sqliteEngine, type OpencodeCotBridge } from '../runners/opencode-db.js';
import { warn } from '../log.js';

/**
 * Hard cap on the CoT text shown per turn (botmux THINKING_ACCUMULATED_CAP): past it the timeline
 * just ends with one "…" node; tool steps keep their own limit in the card.
 */
export const COT_ACCUMULATED_CAP = 60_000;

type Sink = Partial<Pick<RunnerEvents, 'thinking' | 'tool' | 'toolResult'>>;

/** botmux `CotEntry` → tgmux runner events, with the per-turn cap. `text` (narration) is dropped. */
export class CotFeed {
  private chars = 0;
  private capped = false;
  private lastThinking = false;

  constructor(
    private sink: Sink,
    private cap = COT_ACCUMULATED_CAP,
  ) {}

  /** A new turn: the cap starts over. */
  reset(): void {
    this.chars = 0;
    this.capped = false;
    this.lastThinking = false;
  }

  /** `ok`: tool results whose success is known (Claude is_error); others count as success unless marked ✗. */
  push(entries: readonly CotEntry[], ok?: ReadonlyMap<string, boolean>): void {
    for (const e of entries) {
      try {
        this.one(e, ok);
      } catch (err: any) {
        warn('cot entry', err?.message); // cosmetic: never stop the turn
      }
    }
  }

  private budget(n: number): boolean {
    if (this.capped) return false;
    if (this.chars + n > this.cap) {
      this.capped = true;
      this.sink.thinking?.('\n…');
      return false;
    }
    this.chars += n;
    return true;
  }

  private one(e: CotEntry, ok?: ReadonlyMap<string, boolean>): void {
    switch (e.kind) {
      case 'thinking': {
        const text = typeof e.text === 'string' ? e.text.trim() : '';
        if (!text || !this.budget(text.length)) return;
        this.sink.thinking?.(this.lastThinking ? `\n\n${text}` : text);
        this.lastThinking = true;
        return;
      }
      case 'tool_call': {
        if (typeof e.id !== 'string' || typeof e.name !== 'string') return;
        const summary = e.subject ? `🔧 ${e.name}: ${e.subject.split('\n')[0].slice(0, 160)}` : summarizeTool(e.name, parseArgs(e.args));
        if (!this.budget(summary.length)) return;
        this.lastThinking = false;
        this.sink.tool?.(summary, e.id);
        return;
      }
      case 'tool_result': {
        if (typeof e.id !== 'string') return;
        const known = ok?.get(e.id);
        this.sink.toolResult?.(e.id, known ?? !/^\s*✗/.test(String(e.result ?? '')));
        return;
      }
      default:
        return; // `text`: the agent's narration is never shown as (or instead of) the reply
    }
  }
}

function parseArgs(args: string): unknown {
  try {
    return JSON.parse(args);
  } catch {
    return {};
  }
}

/** One CLI's side channel, driven by the runner around each turn. */
export interface CotChannel {
  /** Before the prompt is submitted: skip what was written in between, restart the cap. */
  turnStart(): void;
  /** Read what is there now (turn end, before the runner reports it). */
  drain(): void;
  /** The agent's last text since turnStart, when nothing else followed it. Only checked for the silent marker. */
  lastText?(): string | undefined;
  /** Usage (and model) of the turn that just ended. */
  flushUsage?(): UsageDelta | undefined;
  /** The CLI recorded the end of the running turn (OpenCode 2). */
  ended?(): { error?: string } | undefined;
  /** The model in use, once the CLI has recorded it. */
  model?(): string | undefined;
  stop(): void;
}

export interface CotContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Native session id when known (Claude --session-id / resume, agy --conversation, OpenCode --session). */
  sessionId?: string;
  /** The native session id as the runner knows it now (OpenCode: learned from the first submit). */
  currentId?: () => string | undefined;
  /** Marker in the first prompt (tgmux_instructions) for CLIs whose session id must be discovered. */
  marker: string;
  startedAt: number;
}

/** Thinking, tool steps and the observed model, per turn. */
export type CotEvents = Sink & { usage?(u: UsageDelta): void };

const POLL_MS = 700;

/** Incremental JSONL reader on botmux's jsonl-cursor; the file may appear later. */
class JsonlTail {
  file?: string;
  private offset = 0;
  private timer?: NodeJS.Timeout;

  constructor(
    private locate: () => string | undefined,
    private onLine: (line: string) => void,
    fromEnd: boolean,
  ) {
    this.bind(fromEnd);
    this.timer = setInterval(() => this.read(), POLL_MS);
    this.timer.unref?.();
  }

  /** Find the file. One that exists when the tail starts is history (read from its end). */
  private bind(fromEnd: boolean): boolean {
    if (this.file) return true;
    let f: string | undefined;
    try {
      f = this.locate();
    } catch {
      f = undefined;
    }
    if (!f) return false;
    this.file = f;
    try {
      this.offset = fromEnd ? fs.statSync(f).size : 0;
    } catch {
      this.offset = 0;
    }
    return true;
  }

  read(discard = false): void {
    if (!this.bind(false) || !this.file) return;
    try {
      const st = fs.lstatSync(this.file);
      if (st.isSymbolicLink()) return;
      const size = st.size;
      if (size < this.offset) this.offset = 0; // rewritten
      if (size === this.offset) return;
      const r = scanJsonlFromOffset(this.file, this.offset, { onLine: discard ? undefined : (l) => this.line(l) });
      if (r) this.offset = r.newOffset;
    } catch {
      // read / stat race: next poll
    }
  }

  private line(l: string): void {
    try {
      this.onLine(l);
    } catch (e: any) {
      warn('cot line', e?.message);
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** `$CLAUDE_CONFIG_DIR` or `~/.claude` of the CLI's environment. */
function claudeConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude');
}

/** `<config>/projects/<any>/<sessionId>.jsonl` (the project folder name is Claude's escaped cwd). */
export function findClaudeTranscript(sessionId: string, env: NodeJS.ProcessEnv): string | undefined {
  if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) return undefined;
  const root = path.join(claudeConfigDir(env), 'projects');
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return undefined;
  }
  for (const d of dirs) {
    const f = path.join(root, d, `${sessionId}.jsonl`);
    // Not a link: a sandboxed session could lead us to the transcript of another project.
    if (fs.lstatSync(f, { throwIfNoEntry: false })?.isFile()) return f;
  }
  return undefined;
}

/** Claude Code: the session's transcript JSONL (botmux extractCotEntries + serving model + usage). */
export function claudeCot(ctx: CotContext, ev: CotEvents, opts: { cap?: number } = {}): CotChannel | undefined {
  const sid = ctx.sessionId;
  if (!sid) return undefined;
  const feed = new CotFeed(ev, opts.cap);
  const usage = new ClaudeTranscriptUsage();
  let model: string | undefined;
  let last: string | undefined;
  const existed = !!findClaudeTranscript(sid, ctx.env);
  const tail = new JsonlTail(
    () => findClaudeTranscript(sid, ctx.env),
    (line) => {
      if (!line.trim()) return;
      const e = JSON.parse(line) as TranscriptEvent & { isSidechain?: boolean };
      if (!e || typeof e !== 'object' || e.isSidechain === true || e.isApiErrorMessage === true) return;
      usage.onEntry(e);
      model = servingModelFromAssistantEvent(e) ?? model;
      const role = e.message?.role ?? e.type;
      if (role !== 'assistant' && role !== 'user') return;
      for (const b of role === 'assistant' && Array.isArray(e.message?.content) ? (e.message!.content as any[]) : []) {
        if (b?.type === 'text' && typeof b.text === 'string') last = b.text;
        else if (b?.type === 'tool_use') last = undefined;
      }
      // A user record only contributes tool results (its prompt is never a CoT node).
      const entries = extractCotEntries(e).filter((x) => (role === 'user' ? x.kind === 'tool_result' : x.kind !== 'tool_result'));
      const ok = new Map<string, boolean>();
      for (const b of Array.isArray(e.message?.content) ? (e.message!.content as any[]) : []) {
        if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') ok.set(b.tool_use_id, !b.is_error);
      }
      feed.push(entries, ok);
    },
    existed,
  );
  return {
    turnStart: () => {
      tail.read(true);
      feed.reset();
      last = undefined;
    },
    drain: () => tail.read(),
    lastText: () => last,
    flushUsage: () => {
      const u = usage.flush();
      if (u && model && !u.model) u.model = model;
      return u;
    },
    model: () => model,
    stop: () => tail.stop(),
  };
}

/**
 * OpenCode (1.17+ SQLite: session / message / part): reasoning parts and tool parts of the running
 * turn, read-only through the same query engine as observe mode (OpenCode 1 and 2 databases).
 */
export function opencodeCot(ctx: CotContext, ev: CotEvents, opts: { cap?: number; db?: OpencodeCotBridge } = {}): CotChannel | undefined {
  const db = opts.db ?? opencodeDbBridge();
  if (!sqliteEngine()) return undefined; // the database itself may only appear with the first session
  const feed = new CotFeed(ev, opts.cap);
  let sid = ctx.sessionId;
  let since = Date.now();
  const seen = new Set<string>();
  let lastUsage: UsageDelta | undefined;
  let ended: { error?: string } | undefined;
  const poll = (): void => {
    try {
      sid = ctx.currentId?.() ?? sid ?? db.discover(ctx.startedAt, ctx.marker);
      if (!sid) return;
      const t = db.cot(sid, since - 1000);
      lastUsage = t.usage ?? lastUsage;
      if (t.ended && t.ended.at >= since) ended = { error: t.ended.error };
      const fresh = t.entries.filter((e) => {
        const key = e.kind === 'tool_result' ? `r:${e.id}` : e.kind === 'tool_call' ? `c:${e.id}` : `t:${e.key}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      feed.push(fresh.map(({ key: _k, ...e }) => e as CotEntry));
    } catch (e: any) {
      warn('opencode cot', e?.message);
    }
  };
  const timer = setInterval(poll, 2000);
  timer.unref?.();
  return {
    turnStart: () => {
      since = Date.now();
      seen.clear();
      ended = undefined;
      lastUsage = undefined;
      feed.reset();
    },
    drain: poll,
    flushUsage: () => {
      const u = lastUsage;
      lastUsage = undefined;
      return u;
    },
    model: () => lastUsage?.model,
    ended: () => ended,
    stop: () => clearInterval(timer),
  };
}
