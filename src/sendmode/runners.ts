/**
 * tmux runners for replyMode "send": no hooks, no transcript, no CLI database.
 *
 *  - Claude Code runs in the generic TuiRunner with a Claude profile: turn end = screen quiet +
 *    composer visible + no "esc to interrupt" (botmux's screen heuristics, no Stop hook).
 *    Per-process flags only: --append-system-prompt (routing), --plugin-dir (skills),
 *    --session-id (so tgmux knows the id to resume without a SessionStart hook),
 *    --allowedTools for tgmux's own commands.
 *  - Codex (codex-tmux): the app-server + `codex --remote` hybrid stays (thread id, /rename, /fork,
 *    tool events, collab agents and usage come over the protocol), but input is typed into the TUI
 *    and the turn ends on the screen like botmux's codex TUI driver (composer `›`, no
 *    "esc to interrupt"), held while the app-server still reports the turn running.
 *  - Other TUI profiles keep their screen / OSC 7501 turn detection; their transcript / database
 *    bridges are dropped as reply sources.
 *  - CoT side channel (src/sendmode/cot.ts, botmux parity): Claude's transcript, agy's transcript and
 *    OpenCode's database are tailed read-only for thinking, tool steps, model and usage, never for
 *    the reply. Codex's comes over its app-server protocol (botmux CodexAppCotCollector).
 */
import crypto from 'node:crypto';
import { TuiRunner, tuiProfile, type TuiProfile, type TuiRunnerOptions } from '../runners/tui.js';
import { CodexTmuxRunner } from '../runners/codex.js';
import { tmuxHasSession, TMUX_SOCKET } from '../runners/tmux.js';
import type { AgentSpec } from '../config.js';
import type { Runner, RunnerEvents, RunnerOptions, TurnEnd } from '../runners/types.js';
import { CodexAppCotCollector } from '../botmux/codex-app-cot.js';
import { agyCot, claudeCot, CotFeed, opencodeCot, type CotChannel, type CotContext, type CotEvents } from './cot.js';
import { warn } from '../log.js';

export interface SendRunnerOptions extends TuiRunnerOptions {
  /** `--plugin-dir` with tgmux's skills (Claude). */
  pluginDir?: string;
  /** Read the CoT side channel (bot option `cotEnabled`, default true). false = read nothing at all. */
  cot?: boolean;
}

export type CotFactory = (ctx: CotContext, ev: CotEvents) => CotChannel | undefined;

/**
 * A TUI runner with the read-only CoT side channel: the channel is started with the runner, skips
 * to the end before each prompt, and is drained (usage and model flushed) right before the turn end
 * is reported. Any failure leaves the runner exactly as without it.
 */
export class CotTuiRunner extends TuiRunner {
  private cot?: CotChannel;
  private readonly cotEv: RunnerEvents;
  private readonly startedAtMs = Date.now();

  constructor(
    private readonly co: SendRunnerOptions,
    profile: TuiProfile,
    ev: RunnerEvents,
    private readonly cotFactory?: CotFactory,
    private readonly cotSession?: string,
  ) {
    const self: { r?: CotTuiRunner } = {};
    super(co, profile, {
      ...ev,
      turnEnd: (info: TurnEnd) => (self.r ? self.r.endTurnWithCot(info) : ev.turnEnd(info)),
      exit: (code, detail) => {
        self.r?.stopCot();
        ev.exit(code, detail);
      },
    });
    self.r = this;
    this.cotEv = ev;
  }

  async start(): Promise<void> {
    await super.start();
    if (!this.cotFactory || this.co.cot === false) return;
    try {
      this.cot = this.cotFactory(
        { cwd: this.co.cwd, env: this.co.env, sessionId: this.cotSession ?? this.co.resumeId, marker: `tgmux:${this.co.sessionName}`, startedAt: this.startedAtMs },
        { thinking: (d) => this.cotEv.thinking?.(d), tool: (s, id) => this.cotEv.tool(s, id), toolResult: (id, ok) => this.cotEv.toolResult?.(id, ok) },
      );
    } catch (e: any) {
      warn('cot side channel', e?.message);
    }
  }

  async send(text: string): Promise<void> {
    try {
      this.cot?.turnStart();
    } catch {}
    return super.send(text);
  }

  private endTurnWithCot(info: TurnEnd): void {
    try {
      this.cot?.drain();
      const u = this.cot?.flushUsage?.();
      if (u) this.cotEv.usage?.(u);
    } catch (e: any) {
      warn('cot side channel', e?.message);
    }
    this.cotEv.turnEnd(info);
  }

  private stopCot(): void {
    try {
      this.cot?.stop();
    } catch {}
    this.cot = undefined;
  }

  async stop(): Promise<void> {
    this.stopCot();
    await super.stop();
  }
}

/** tgmux commands Claude may run without a permission prompt (per-process --allowedTools). */
export const CLAUDE_ALLOWED = ['Bash(tgmux send:*)', 'Bash(tgmux history:*)', 'Bash(tgmux skill:*)', 'Bash(tgmux bots:*)'];

/** Claude Code TUI (2.1.x) screen: the composer line sits under a rule; busy shows "esc to interrupt". */
export const CLAUDE_READY = /^\s*❯(?!\s*\d+\.)/m;
export const CLAUDE_BUSY = /esc to interrupt/i;
/** Selection dialogs (permission, AskUserQuestion, plan approval): ask the user in Telegram. */
export const CLAUDE_PROMPT = /^\s*❯\s*\d+\.\s|Enter to select|Esc to cancel/m;
/**
 * Claude's footer while background work runs ("2 background tasks", "1 shell running", …).
 * Best effort: matched only in the bottom lines of the screen; not verified on every Claude build.
 */
export const CLAUDE_BACKGROUND = /\b(\d+)\s+(?:background\s+(?:tasks?|agents?|shells?|jobs?)|(?:local\s+)?(?:agents?|shells?|tasks?|bash(?:es)?)\s+running)\b/i;

/** Codex TUI (0.16x) screen, as botmux's codex driver: composer `›` (not a numbered menu), busy line. */
export const CODEX_READY = /[›»](?!\s*\d+\.)|\d+% (?:context )?left/;
export const CODEX_BUSY = /esc to interrupt/i;
/** Approval / selection dialogs of the Codex TUI. */
export const CODEX_PROMPT = /Would you like to (?:run|make|apply|allow)|Yes, (?:proceed|and don't ask)|^\s*[›»]\s*\d+\.\s/m;

export function claudeSendProfile(o: SendRunnerOptions, sessionId: string | undefined): TuiProfile {
  return {
    argv: (ro: RunnerOptions) => [
      ...ro.command,
      '--permission-mode', ro.permissionMode,
      // Same as botmux: a process-scoped --settings (never written to disk) skips the one-time
      // bypass-mode warning, which otherwise defaults to "No, exit".
      ...(ro.permissionMode === 'bypassPermissions' && !ro.extraArgs.includes('--settings')
        ? ['--settings', JSON.stringify({ skipDangerousModePermissionPrompt: true })]
        : []),
      '--append-system-prompt', ro.systemPrompt,
      ...(o.pluginDir ? ['--plugin-dir', o.pluginDir] : []),
      '--allowedTools', ...CLAUDE_ALLOWED,
      ...(ro.resumeId ? ['--resume', ro.resumeId] : []),
      ...(sessionId ? ['--session-id', sessionId] : []),
      ...ro.extraArgs,
    ],
    input: 'bracketed',
    readyPattern: CLAUDE_READY,
    busyPattern: CLAUDE_BUSY,
    promptPattern: CLAUDE_PROMPT,
    // Folder trust, and the one-time warning shown when the configured mode is bypassPermissions.
    trustPattern: /trust (the files in )?this folder|Yes, I trust|Yes, proceed|Bypass Permissions mode[\s\S]*Yes, I accept/i,
    // Routing goes into the system prompt; the first message needs no preamble.
    preamble: false,
    backgroundPattern: CLAUDE_BACKGROUND,
  };
}

/** Screen side of the Codex send runner (the `tui` window). `busy`: the app-server's turn state. */
export function codexSendProfile(busy: () => boolean): TuiProfile {
  return {
    argv: (ro: RunnerOptions) => [...ro.command],
    input: 'bracketed',
    readyPattern: CODEX_READY,
    busyPattern: CODEX_BUSY,
    promptPattern: CODEX_PROMPT,
    // The routing block is the thread's developer instructions (protocol), not a first-message preamble.
    preamble: false,
    busy,
  };
}

/**
 * codex-tmux in send mode: CodexTmuxRunner for the protocol side (screenTurns: it never ends a
 * turn itself) plus a TuiRunner on the `tui` window for input and turn ends.
 */
export class CodexSendRunner implements Runner {
  readonly persistent = true;
  readonly setNameWhileBusy = true;
  readonly proto: CodexTmuxRunner;
  private screen?: TuiRunner;
  private screenReady?: Promise<void>;
  private exited = false;

  constructor(private o: SendRunnerOptions, private ev: RunnerEvents) {
    const drop = () => {};
    this.proto = new CodexTmuxRunner(
      o,
      {
        init: (id, file) => ev.init(id, file),
        // Protocol text is not the reply in send mode (the agent runs `tgmux send`).
        text: drop,
        textBreak: drop,
        tool: (sum, id) => ev.tool(sum, id),
        toolResult: (id, ok) => ev.toolResult?.(id, ok),
        // Thinking comes from botmux's CodexAppCotCollector below (public reasoning summaries and
        // commentary, paragraph-chunked); raw reasoning deltas stay out, as in botmux.
        thinking: () => {},
        // Only before the TUI window exists (first turn of a fresh thread): the protocol ends it.
        turnEnd: (info) => ev.turnEnd(info),
        exit: (code, detail) => this.exit(code, detail),
        permission: ev.permission && ((r) => ev.permission!(r)),
        usage: (u) => ev.usage?.(u),
        ask: ev.ask && ((r) => ev.ask!(r)),
        title: (n) => ev.title?.(n),
        background: (n) => ev.background?.(n),
      },
      // --no-alt-screen: the conversation stays in the pane's scrollback (sentinel check, screenshots).
      { tuiFlags: ['--no-alt-screen'] },
    );
    if (o.cot !== false) {
      const collector = new CodexAppCotCollector();
      const feed = new CotFeed({ thinking: (d) => ev.thinking?.(d) });
      this.proto.observe = (method, params) => {
        try {
          if (method === 'turn/started') {
            collector.reset();
            feed.reset();
            return;
          }
          // Tool steps already come from the protocol runner (with their ids); only thinking here.
          feed.push(collector.observe(method, params ?? {}).filter((e) => e.kind === 'thinking'));
        } catch (e: any) {
          warn('codex cot', e?.message);
        }
      };
    }
  }

  async start(): Promise<void> {
    let mode: 'fresh' | 'reattach' = tmuxHasSession(this.o.sessionName) ? 'reattach' : 'fresh';
    this.proto.onTui = () => {
      this.screenReady = this.attachScreen(mode).catch((e) => {
        this.screenReady = undefined;
        throw e;
      });
    };
    await this.proto.start();
    mode = 'fresh'; // a window opened later (after the first turn) is new
    await this.screenReady;
  }

  /** Watch the `tui` window: input goes there and turns end on its screen. */
  private async attachScreen(mode: 'fresh' | 'reattach'): Promise<void> {
    const screen = new TuiRunner(
      { ...this.o, window: 'tui', external: mode },
      codexSendProfile(() => this.proto.protocolBusy),
      {
        init: () => {},
        text: () => {},
        textBreak: () => {},
        tool: () => {},
        turnEnd: (info) => {
          this.proto.flushUsage();
          this.ev.turnEnd(info);
          if (this.proto.runningAgents) this.ev.background?.(this.proto.runningAgents);
        },
        exit: (code, detail) => this.exit(code, detail),
        prompt: (m) => this.ev.prompt?.(m),
      },
    );
    this.proto.useScreenTurns(true);
    this.screen = screen;
    await screen.start();
  }

  async send(text: string): Promise<void> {
    if (!this.screen && this.screenReady) await this.screenReady;
    // A fresh thread has no TUI yet (it opens after the first turn): the first prompt goes over the protocol.
    if (!this.screen) return this.proto.send(text);
    await this.screen.send(text);
  }

  turnStarted(): void {
    this.screen?.turnStarted();
  }

  async interrupt(): Promise<boolean> {
    if (!this.screen) return this.proto.interrupt();
    await this.proto.interrupt().catch(() => false);
    return this.screen.interrupt();
  }

  async stop(): Promise<void> {
    this.exited = true;
    await this.screen?.stop();
    await this.proto.stop();
  }

  private exit(code: number | null, detail?: string): void {
    if (this.exited) return;
    this.exited = true;
    this.ev.exit(code, detail);
  }

  alive(): boolean {
    return !this.exited && this.proto.alive();
  }

  answerPermission(id: string, optionId: string): void {
    this.proto.answerPermission(id, optionId);
  }

  answerAsk(id: string, answers: string[][] | undefined): void {
    this.proto.answerAsk(id, answers);
  }

  setName(name: string): Promise<boolean> {
    return this.proto.setName(name);
  }

  capture(lines: number): Promise<string> {
    return this.screen ? this.screen.capture(lines) : Promise.resolve('');
  }

  sendKeys(...keys: string[]): Promise<void> {
    return this.screen ? this.screen.sendKeys(...keys) : Promise.resolve();
  }

  attachCommand(): string {
    return `tmux -L ${TMUX_SOCKET} attach -t ${this.o.sessionName}`;
  }
}

/** Claude in tmux without hooks. Reports the session id it chose (no SessionStart hook to tell us). */
export class ClaudeSendRunner extends CotTuiRunner {
  private readonly newId?: string;
  private readonly events: RunnerEvents;

  constructor(o: SendRunnerOptions, ev: RunnerEvents) {
    // A fresh session (or a fork) gets an id from tgmux; a plain resume keeps its own.
    const forking = o.extraArgs.includes('--fork-session');
    const newId = !o.resumeId || forking ? crypto.randomUUID() : undefined;
    super(o, claudeSendProfile(o, newId), ev, (ctx, cev) => claudeCot(ctx, cev), newId ?? o.resumeId);
    this.newId = newId;
    this.events = ev;
  }

  async start(): Promise<void> {
    await super.start();
    if (this.newId) this.events.init(this.newId);
  }
}

/** Same TUI profile without anything that reads the CLI's own files. */
export function stripObservers(p: TuiProfile): TuiProfile {
  const { transcript: _t, db: _d, usage: _u, ...rest } = p;
  return rest;
}

/** The runner for a tmux agent in send mode, or undefined to use the default one (headless drivers). */
export function sendModeRunner(spec: AgentSpec, opts: SendRunnerOptions, ev: RunnerEvents): Runner | undefined {
  if (spec.driver === 'claude-tmux') return new ClaudeSendRunner(opts, ev);
  if (spec.driver === 'codex-tmux') return new CodexSendRunner(opts, ev);
  if (spec.driver === 'tui') {
    const name = typeof spec.options?.profile === 'string' ? spec.options.profile : undefined;
    const profile = stripObservers(tuiProfile(name));
    if (typeof spec.options?.readyPattern === 'string') profile.readyPattern = new RegExp(spec.options.readyPattern, 'm');
    const cot: CotFactory | undefined = name === 'agy' ? (ctx, cev) => agyCot(ctx, cev) : name === 'opencode' ? (ctx, cev) => opencodeCot(ctx, cev) : undefined;
    return cot ? new CotTuiRunner(opts, profile, ev, cot) : new TuiRunner(opts, profile, ev);
  }
  return undefined;
}
