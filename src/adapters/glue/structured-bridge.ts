/**
 * tgmux glue: botmux's structured transcript bridge (worker.ts, the `bridgeSpec` drain loop) reduced to
 * what a tgmux runner needs. The adapter's own `bridgeSpec` finds the transcript (by CLI session id,
 * then by pid) and drains it; this class polls it and turns the events into:
 *   - CoT entries (thinking / tool steps) for the status card,
 *   - the native session id (turn_bind / sourceSessionId),
 *   - the transcript turn terminal (botmux `reliableTurnTerminal`: assistant_final + terminalStatus),
 *   - the agent's last text (only checked for the silent marker, never shown) and context compactions,
 *   - the served model, and the token usage of Codex, Antigravity and Grok.
 * It never writes anything and never turns transcript text into a reply.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { CotEntry } from '../../botmux/types.js';
import { CotFeed } from '../../sendmode/cot.js';
import { AgyUsage, CodexUsage, GrokUsage, recordModel } from '../../runners/usage.js';
import type { RunnerEvents, UsageDelta } from '../../runners/types.js';
import { warn } from '../../log.js';
import type { CodexBridgeEvent } from '../services/codex-transcript.js';
import type { StructuredBridgeSpec } from '../cli/types.js';

export interface BridgeTerminal {
  status: 'completed' | 'failed' | 'ambiguous' | 'aborted';
  error?: string;
}

export interface StructuredBridgeOptions {
  spec: StructuredBridgeSpec;
  /** Adapter id: which usage records the transcript has. */
  cli?: string;
  cwd: string;
  /** A resumed / reattached session: start at the transcript's end (botmux `resume-aware` baseline). */
  baselineExisting: boolean;
  sessionId: () => string | undefined;
  pid: () => number | undefined;
  events: Partial<Pick<RunnerEvents, 'thinking' | 'tool' | 'toolResult'>>;
  onSessionId?: (sid: string) => void;
  onTerminal?: (t: BridgeTerminal) => void;
  /** Usage written after the turn ended (Grok saves its totals last). */
  onLateUsage?: (u: UsageDelta) => void;
  /** The CLI compacted its context (what the first message said may be gone). */
  onCompacted?: () => void;
  pollMs?: number;
}

/** Compaction records: Codex rollouts (`compacted`), Antigravity transcripts (`CHECKPOINT`: "Resuming from a compaction"). */
const COMPACTED = /^\{[^{]*"type":\s*"(?:compacted|CHECKPOINT)"/;

export class StructuredBridge {
  private path?: string;
  /** The native session `path` was found for. */
  private pathSid?: string;
  private offset = 0;
  private state: unknown;
  private timer?: NodeJS.Timeout;
  private feed: CotFeed;
  private codexUsage = new CodexUsage();
  private agyUsage = new AgyUsage();
  private grokUsage = new GrokUsage((file) => {
    if (!this.path) return undefined;
    try {
      return JSON.parse(fs.readFileSync(path.join(path.dirname(this.path), file), 'utf8'));
    } catch {
      return undefined; // not there yet, or being written
    }
  });
  private late?: NodeJS.Timeout;
  private model?: string;
  private turnOpen = false;
  /** A prompt was just written and its record has not been read yet: a final before it is the previous turn's. */
  private awaitingPrompt = false;
  private seesPrompts = false;
  /** The agent's last text of the running turn. */
  lastText?: string;

  constructor(private o: StructuredBridgeOptions) {
    this.feed = new CotFeed(o.events);
  }

  start(): void {
    this.timer = setInterval(() => this.poll(), this.o.pollMs ?? 500);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    clearTimeout(this.late);
  }

  /** The model in use, once the CLI has recorded it. */
  get currentModel(): string | undefined {
    if (this.o.cli === 'grok') return this.grokUsage.model() ?? this.model;
    return this.model;
  }

  get located(): boolean {
    return !!this.path;
  }

  turnStart(): void {
    this.poll(); // anything before the prompt belongs to the previous turn
    this.feed.reset();
    this.lastText = undefined;
    this.awaitingPrompt = this.seesPrompts;
    this.codexUsage.flush();
    this.agyUsage.flush();
    clearTimeout(this.late);
    if (this.o.cli === 'grok') this.grokUsage.baseline();
    this.turnOpen = true;
  }

  /** Read what is left and close the turn: the turn's usage (model, tokens). */
  turnEnd(): UsageDelta | undefined {
    this.poll();
    this.turnOpen = false;
    const grok = this.o.cli === 'grok' ? this.grokUsage.flush() : undefined;
    if (this.o.cli === 'grok' && !grok) {
      this.late = setTimeout(() => {
        const l = this.grokUsage.flush();
        if (l) this.o.onLateUsage?.({ ...l, ...(this.currentModel ? { model: this.currentModel } : {}) });
      }, 2000);
      this.late.unref?.();
    }
    const u: UsageDelta = { ...(this.codexUsage.flush() ?? this.agyUsage.flush() ?? grok ?? {}) };
    const model = this.currentModel;
    if (model) u.model = model;
    return Object.keys(u).length ? u : undefined;
  }

  private locate(): void {
    const sid = this.o.sessionId();
    let p: string | undefined;
    try {
      if (sid) p = this.o.spec.locate.bySessionId(sid, this.o.cwd);
      const pid = this.o.pid();
      // Grok opens an earlier session's files while it starts: with its id known, wait for its own.
      if (!p && pid && this.o.spec.locate.byPid && !(sid && this.o.cli === 'grok')) p = this.o.spec.locate.byPid(pid);
    } catch {}
    this.pathSid = sid;
    if (!p || p === this.path) return;
    this.path = p;
    this.state = undefined;
    this.offset = 0;
    if (this.o.baselineExisting) {
      try {
        this.offset = fs.statSync(p).size;
      } catch {}
    }
  }

  /**
   * Read what is new. `quiet`: the CLI's screen is idle, so a final the parser still holds back is the
   * turn's (Antigravity marks no turn end: its last text only counts once nothing follows it).
   */
  poll(quiet = false): void {
    try {
      // The CLI may turn out to run another session than first assumed.
      if (!this.path || (this.o.cli === 'grok' && this.o.sessionId() !== this.pathSid)) this.locate();
      if (!this.path) return;
      const from = this.offset;
      const r = this.o.spec.drain(this.path, from, { adoptMode: false, state: this.state, ...(quiet ? { flushTrailingFinal: true } : {}) });
      if (r.state !== undefined || this.o.spec.stateCommit === 'drain') this.state = r.state;
      this.offset = r.newOffset;
      const latestModel = (r as { latestModel?: string }).latestModel;
      if (latestModel) this.model = latestModel;
      if (r.newOffset > from) this.scanUsage(this.path, from, r.newOffset);
      for (const e of r.events) this.onEvent(e);
    } catch (e: any) {
      warn('adapter bridge', e?.message);
    }
  }

  private onEvent(e: CodexBridgeEvent): void {
    const sid = e.sourceSessionId;
    if (sid && sid !== this.o.sessionId()) this.o.onSessionId?.(sid);
    if (e.replyModel) this.model = e.replyModel;
    if (e.cotEntries?.length && this.turnOpen) this.feed.push(e.cotEntries as CotEntry[]);
    // botmux: an assistant_final is the turn terminal (Codex: task_complete); terminalStatus marks failures.
    if (e.kind === 'user') {
      this.seesPrompts = true;
      this.awaitingPrompt = false;
    } else if (e.kind === 'assistant_final') {
      if (this.awaitingPrompt && e.terminalStatus !== 'failed') return;
      this.lastText = e.text || undefined;
      const status = e.terminalStatus ?? 'completed';
      this.o.onTerminal?.({ status, error: status === 'failed' ? e.terminalErrorSummary || e.terminalErrorCode : undefined });
    } else if (e.kind === 'turn_aborted') {
      this.o.onTerminal?.({ status: 'aborted' });
    }
  }

  /** Compactions, models, Antigravity's token counts, and for Codex rollouts: `event_msg` token_count → the same accounting as the app-server driver. */
  private scanUsage(file: string, from: number, to: number): void {
    if (to - from > 8 * 1024 * 1024) return;
    let text: string;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(to - from);
        fs.readSync(fd, buf, 0, buf.length, from);
        text = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return;
    }
    for (const line of text.split('\n')) {
      if (COMPACTED.test(line)) this.o.onCompacted?.();
      if (this.o.cli === 'antigravity' ? line.includes('"PLANNER_RESPONSE"') : line.includes('"model"') && line.includes('assistant')) {
        try {
          const o = JSON.parse(line);
          if (this.o.cli === 'antigravity') this.agyUsage.onEntry(o);
          else this.model = recordModel(o) ?? this.model;
        } catch {}
      }
      if (!line.includes('"token_count"')) continue;
      try {
        const o = JSON.parse(line);
        const info = o?.payload?.type === 'token_count' ? o.payload.info : undefined;
        if (!info) continue;
        const conv = (u: any) =>
          u && {
            totalTokens: u.total_tokens,
            inputTokens: u.input_tokens,
            cachedInputTokens: u.cached_input_tokens ?? 0,
            cacheWriteInputTokens: u.cache_write_input_tokens ?? 0,
            outputTokens: u.output_tokens,
            reasoningOutputTokens: u.reasoning_output_tokens ?? 0,
          };
        this.codexUsage.onUpdate({ tokenUsage: { total: conv(info.total_token_usage), last: conv(info.last_token_usage), modelContextWindow: info.model_context_window } });
      } catch {}
    }
  }
}
