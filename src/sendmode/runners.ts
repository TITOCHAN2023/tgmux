/**
 * tmux runners for replyMode "send" (no hooks, no transcript, no CLI database as reply source).
 *
 * Every CLI with a botmux adapter (src/adapters/) runs through the AdapterRunner in send mode,
 * including agents whose config still names the tmux driver the adapter replaced (see
 * adapterCliFor in src/config.ts). What is left here: TUI profiles without an adapter (Gemini,
 * generic TUIs) keep their screen / OSC 7501 turn detection, with their transcript / database
 * readers dropped as reply sources, and the Claude screen patterns the adapter glue reuses.
 */
import { TuiRunner, tuiProfile, type TuiProfile, type TuiRunnerOptions } from '../runners/tui.js';
import type { AgentSpec } from '../config.js';
import type { Runner, RunnerEvents } from '../runners/types.js';

export interface SendRunnerOptions extends TuiRunnerOptions {
  /** `--plugin-dir` with tgmux's skills (Claude). */
  pluginDir?: string;
  /** Read the CoT side channel (bot option `cotEnabled`, default true). false = read nothing at all. */
  cot?: boolean;
}

/** tgmux commands Claude may run without a permission prompt (per-process --allowedTools). */
export const CLAUDE_ALLOWED = ['Bash(tgmux send:*)', 'Bash(tgmux history:*)', 'Bash(tgmux skill:*)', 'Bash(tgmux bots:*)', 'Bash(tgmux rename:*)', 'Bash(tgmux list:*)', 'Bash(tgmux peers:*)', 'Bash(tgmux ask:*)'];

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

/** Same TUI profile without anything that reads the CLI's own files. */
export function stripObservers(p: TuiProfile): TuiProfile {
  const { transcript: _t, db: _d, usage: _u, ...rest } = p;
  return rest;
}

/**
 * The runner for a tmux agent without a CLI adapter in send mode (TUI profiles such as Gemini or a
 * generic TUI), or undefined to use the default one (headless drivers).
 */
export function sendModeRunner(spec: AgentSpec, opts: SendRunnerOptions, ev: RunnerEvents): Runner | undefined {
  if (spec.driver !== 'tui') return undefined;
  const name = typeof spec.options?.profile === 'string' ? spec.options.profile : undefined;
  const profile = stripObservers(tuiProfile(name));
  if (typeof spec.options?.readyPattern === 'string') profile.readyPattern = new RegExp(spec.options.readyPattern, 'm');
  return new TuiRunner(opts, profile, ev);
}
