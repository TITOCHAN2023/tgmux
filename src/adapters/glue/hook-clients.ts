/**
 * tgmux glue: the hook / statusline clients botmux's hookInstall and `--settings` point at
 * (`<tgmux>/bin/tgmux <subcommand>`, see src/adapters/hook-command.ts). botmux's clients post to its
 * daemon; these call tgmux's IPC (`op: 'hook'`) with the session credentials from the pane env.
 *
 * Every client is a no-op outside a tgmux session (no TGMUX_SESSION): the hooks live in the CLI's
 * global settings, so every other session of that CLI on the machine runs them too.
 *
 *   hook claude-code          PreToolUse(AskUserQuestion) → Telegram question; PermissionRequest → buttons
 *   session-ready             SessionStart → the runner's ready gate (and the CLI's session id)
 *   user-prompt-hook          UserPromptSubmit → no per-turn context in tgmux; empty output
 *   __claude-compaction-v1    PreCompact → noted
 *   __claude-stop-failure-v1  StopFailure → the turn ends with the API error
 *   zcode-lifecycle-hook      ZCode lifecycle → native session id and submit receipts (services/zcode-session-hook.ts)
 *   statusline                Claude statusLine → snapshot for usage (services/statusline-command.ts)
 */
import fs from 'node:fs';
import { callIpc } from '../../ipc.js';
import { paths } from '../../config.js';
import { sessionAuthFromEnv } from '../../turn-cred.js';
import { runAskHook, runPermHook } from '../../ask-hook.js';

/** Subcommand → IPC hook event. */
export const ADAPTER_HOOK_EVENTS: Record<string, string> = {
  'session-ready': 'session-ready',
  'user-prompt-hook': 'user-prompt',
  '__claude-compaction-v1': 'compaction',
  '__claude-stop-failure-v1': 'stop-failure',
};

function readStdin(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

/** `tgmux hook claude-code`: one entry for Claude's AskUserQuestion and PermissionRequest hooks (botmux `hook claude-code`). */
export async function runClaudeCodeHook(): Promise<number> {
  const raw = readStdin();
  let name: unknown;
  try {
    name = JSON.parse(raw || '{}').hook_event_name;
  } catch {
    return 0;
  }
  if (name === 'PermissionRequest') return runPermHook(raw);
  return runAskHook('claude', raw);
}

/** Session-scoped lifecycle hooks: forward the useful payload fields to the daemon. */
export async function runAdapterHook(sub: string): Promise<number> {
  const event = ADAPTER_HOOK_EVENTS[sub];
  const raw = readStdin();
  try {
    const auth = sessionAuthFromEnv(paths.run);
    if (!auth || !event) return 0;
    let p: Record<string, unknown> = {};
    try {
      p = JSON.parse(raw || '{}');
    } catch {}
    const pick = (k: string, max = 2000) => (typeof p[k] === 'string' ? (p[k] as string).slice(0, max) : undefined);
    const payload = {
      session_id: pick('session_id', 128),
      transcript_path: pick('transcript_path', 4096),
      source: pick('source', 64),
      error: pick('error', 64),
      last_assistant_message: pick('last_assistant_message'),
      trigger: pick('trigger', 64),
    };
    await callIpc(paths.sock, { op: 'hook', ...auth, event, payload }, 5000);
  } catch {}
  return 0;
}
