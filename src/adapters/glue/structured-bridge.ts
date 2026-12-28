/**
 * tgmux glue: botmux's structured transcript bridge (worker.ts, the `bridgeSpec` drain loop) reduced to
 * what a tgmux runner needs. The adapter's own `bridgeSpec` finds the transcript (by CLI session id,
 * then by pid) and drains it; this class polls it and turns the events into:
 *   - CoT entries (thinking / tool steps) for the status card,
 *   - the native session id (turn_bind / sourceSessionId),
 *   - the transcript turn terminal (botmux `reliableTurnTerminal`: assistant_final + terminalStatus),
 *   - the agent's last text (only checked for the silent marker, never shown) and context compactions,
 *   - the served model and, for Codex rollouts, token usage (event_msg token_count).
 * It never writes anything and never turns transcript text into a reply.
 */
import fs from 'node:fs';
import type { CotEntry } from '../../botmux/types.js';
import { CotFeed } from '../../sendmode/cot.js';
import { CodexUsage } from '../../runners/usage.js';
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
  cwd: string;
  /** A resumed / reattached session: start at the transcript's end (botmux `resume-aware` baseline). */
  baselineExisting: boolean;
  sessionId: () => string | undefined;
  pid: () => number | undefined;
  events: Partial<Pick<RunnerEvents, 'thinking' | 'tool' | 'toolResult'>>;
  onSessionId?: (sid: string) => void;
  onTerminal?: (t: BridgeTerminal) => void;
  /** The CLI compacted its context (what the first message said may be gone). */
  onCompacted?: () => void;
  pollMs?: number;
}

/** Compaction records: Codex rollouts (`compacted`), Antigravity transcripts (`CHECKPOINT`: "Resuming from a compaction"). */
const COMPACTED = /^\{[^{]*"type":\s*"(?:compacted|CHECKPOINT)"/;

export class StructuredBridge {
  private path?: string;
  private offset = 0;
  private state: unknown;
  private timer?: NodeJS.Timeout;
  private feed: CotFeed;
  private codexUsage = new CodexUsage();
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
    this.turnOpen = true;
  }

  /** Read what is left and close the turn: the turn's usage (model, tokens). */
  turnEnd(): UsageDelta | undefined {
    this.poll();
    this.turnOpen = false;
    const u: UsageDelta = { ...(this.codexUsage.flush() ?? {}) };
    if (this.model) u.model = this.model;
    return Object.keys(u).length ? u : undefined;
  }

  private locate(): void {
    const sid = this.o.sessionId();
    let p: string | undefined;
    try {
      if (sid) p = this.o.spec.locate.bySessionId(sid, this.o.cwd);
      const pid = this.o.pid();
      if (!p && pid && this.o.spec.locate.byPid) p = this.o.spec.locate.byPid(pid);
    } catch {}
    if (!p) return;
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
      if (!this.path) this.locate();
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

  /** Compactions, and for Codex rollouts: `event_msg` token_count → the same accounting as the app-server driver. */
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
