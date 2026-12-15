// Adapted from botmux (MIT), src/adapters/cli/shared-hints.ts. See THIRD_PARTY_NOTICES.md.
//
// botmux builds its Lark routing envelope here (<botmux_routing>, `botmux send` hints, identity and
// credential blocks). tgmux keeps its own reply path: the routing system prompt and the first-message
// preamble come from src/sendmode/prompts.ts and are computed by the session manager. This module keeps
// the names the ported adapters import and hands them tgmux's text:
//   - buildBotmuxSystemPromptText(): the system prompt the glue (src/adapters/glue/) set for the launch
//     whose buildArgs() is running (claude-code, grok, pi … put it into their system-prompt flag);
//   - BOTMUX_SHELL_HINTS: empty: per-message hints are tgmux's envelope (the glue prepends the routing
//     block to the first message of CLIs without a system-prompt channel, like botmux's session-manager);
//   - runnerIdentityArgs(): no Lark identity to pass.
import type { CliId } from './types.js';

let launchSystemPrompt: string | undefined;

/**
 * tgmux: run `fn` (an adapter's synchronous buildArgs) with `prompt` as the text
 * buildBotmuxSystemPromptText() returns.
 */
export function withTgmuxSystemPrompt<T>(prompt: string, fn: () => T): T {
  const prev = launchSystemPrompt;
  launchSystemPrompt = prompt;
  try {
    return fn();
  } finally {
    launchSystemPrompt = prev;
  }
}

/** botmux: the <botmux_routing> block for CLIs with a system-prompt flag. tgmux: its routing prompt. */
export function buildBotmuxSystemPromptText(_opts: Record<string, unknown> = {}): string {
  return launchSystemPrompt ?? '';
}

/** Per-message shell hints (botmux session-manager envelope). tgmux builds its own envelope. */
export const BOTMUX_SHELL_HINTS: string[] = [];

export function buildBotmuxShellHints(..._a: unknown[]): string[] {
  return [];
}

/** botmux passes the Lark bot identity to runner-based CLIs; tgmux has none to pass. */
export function runnerIdentityArgs(_botName?: string, _botOpenId?: string, _larkAppId?: string): string[] {
  return [];
}

/** botmux: CLIs whose follow-up envelope carries a <session_id> marker. tgmux's envelope always does. */
export function needsFollowUpSessionIdMarker(_cliId: CliId | undefined): boolean {
  return false;
}

export function transcriptPromptTeachesSend(_cliId: string | undefined): boolean {
  return true;
}
