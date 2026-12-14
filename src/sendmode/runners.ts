/**
 * tmux runners for replyMode "send": no hooks, no transcript, no CLI database.
 *
 *  - Claude Code runs in the generic TuiRunner with a Claude profile: turn end = screen quiet +
 *    composer visible + no "esc to interrupt" (botmux's screen heuristics, no Stop hook).
 *    Per-process flags only: --append-system-prompt (routing), --plugin-dir (skills),
 *    --session-id (so tgmux knows the id to resume without a SessionStart hook),
 *    --allowedTools for tgmux's own commands.
 *  - Other TUI profiles keep their screen / OSC 7501 turn detection; their transcript / database
 *    bridges and usage readers are dropped.
 */
import crypto from 'node:crypto';
import { TuiRunner, tuiProfile, type TuiProfile, type TuiRunnerOptions } from '../runners/tui.js';
import type { AgentSpec } from '../config.js';
import type { Runner, RunnerEvents, RunnerOptions } from '../runners/types.js';

export interface SendRunnerOptions extends TuiRunnerOptions {
  /** `--plugin-dir` with tgmux's skills (Claude). */
  pluginDir?: string;
}

/** tgmux commands Claude may run without a permission prompt (per-process --allowedTools). */
export const CLAUDE_ALLOWED = ['Bash(tgmux send:*)', 'Bash(tgmux history:*)', 'Bash(tgmux skill:*)', 'Bash(tgmux bots:*)'];

/** Claude Code TUI (2.1.x) screen: the composer line sits under a rule; busy shows "esc to interrupt". */
export const CLAUDE_READY = /^\s*❯(?!\s*\d+\.)/m;
export const CLAUDE_BUSY = /esc to interrupt/i;
/** Selection dialogs (permission, AskUserQuestion, plan approval): ask the user in Telegram. */
export const CLAUDE_PROMPT = /^\s*❯\s*\d+\.\s|Enter to select|Esc to cancel/m;

export function claudeSendProfile(o: SendRunnerOptions, sessionId: string | undefined): TuiProfile {
  return {
    argv: (ro: RunnerOptions) => [
      ...ro.command,
      '--permission-mode', ro.permissionMode,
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
    trustPattern: /trust (the files in )?this folder|Yes, I trust|Yes, proceed/i,
    // Routing goes into the system prompt; the first message needs no preamble.
    preamble: false,
  };
}

/** Claude in tmux without hooks. Reports the session id it chose (no SessionStart hook to tell us). */
export class ClaudeSendRunner extends TuiRunner {
  private readonly newId?: string;
  private readonly events: RunnerEvents;

  constructor(o: SendRunnerOptions, ev: RunnerEvents) {
    // A fresh session (or a fork) gets an id from tgmux; a plain resume keeps its own.
    const forking = o.extraArgs.includes('--fork-session');
    const newId = !o.resumeId || forking ? crypto.randomUUID() : undefined;
    super(o, claudeSendProfile(o, newId), ev);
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
  if (spec.driver === 'tui') {
    const profile = stripObservers(tuiProfile(typeof spec.options?.profile === 'string' ? spec.options.profile : undefined));
    if (typeof spec.options?.readyPattern === 'string') profile.readyPattern = new RegExp(spec.options.readyPattern, 'm');
    return new TuiRunner(opts, profile, ev);
  }
  return undefined;
}
