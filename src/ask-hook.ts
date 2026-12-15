/**
 * `tgmux hook ask-claude|ask-agy|ask-opencode|perm-claude`: run by a CLI hook (or the tgmux
 * OpenCode plugin) when the agent asks the user something. Blocks until the user answers in
 * Telegram, then prints the hook decision. Outside a tgmux session, or when the daemon is
 * unreachable, prints nothing, which every CLI treats as "no decision" (it shows its own
 * terminal picker / permission dialog).
 */
import fs from 'node:fs';
import { paths } from './config.js';
import { callIpc } from './ipc.js';
import { sessionAuthFromEnv } from './turn-cred.js';
import {
  agyAskFromHook,
  agyHookOutput,
  claudeAskFromHook,
  claudeHookOutput,
  claudePermFromHook,
  claudePermOutput,
  opencodeAskFromHook,
  opencodeHookOutput,
  type PermDecision,
} from './runners/ask.js';
import type { AskRequest } from './runners/types.js';

/** How long the daemon waits for an answer before giving up (must stay under the hook timeouts). */
export const ASK_WAIT_MS = 30 * 60_000;
/** How long a forwarded permission request waits (under the PermissionRequest hook timeout). */
export const PERM_WAIT_MS = 15 * 60_000;

export type AskHookKind = 'claude' | 'agy' | 'opencode';

function readStdin(): string {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export async function runAskHook(kind: AskHookKind, stdin?: string): Promise<number> {
  const raw = stdin ?? readStdin();
  const auth = sessionAuthFromEnv(paths.run);
  if (!auth) return 0;
  let payload: unknown;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return 0;
  }
  const req: AskRequest | null = kind === 'claude' ? claudeAskFromHook(payload) : kind === 'agy' ? agyAskFromHook(payload) : opencodeAskFromHook(payload);
  if (!req) return 0;
  let res: { answers?: string[][] | null; reason?: string };
  try {
    res = await callIpc(paths.sock, { op: 'ask', ...auth, agent: kind, questions: req.questions, timeoutMs: ASK_WAIT_MS }, ASK_WAIT_MS + 30_000);
  } catch {
    return 0; // daemon unreachable: let the CLI ask in its own terminal
  }
  const answers = res?.answers ?? undefined;
  const out =
    kind === 'claude' ? claudeHookOutput(payload, req, answers, res?.reason)
    : kind === 'agy' ? agyHookOutput(req, answers, res?.reason)
    : opencodeHookOutput(req, answers);
  process.stdout.write(out + '\n');
  return 0;
}

/** Claude `PermissionRequest` hook: allow / allow always (this session) / deny from Telegram buttons. */
export async function runPermHook(stdin?: string): Promise<number> {
  const raw = stdin ?? readStdin();
  const auth = sessionAuthFromEnv(paths.run);
  if (!auth) return 0;
  let payload: unknown;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return 0;
  }
  const perm = claudePermFromHook(payload);
  if (!perm) return 0;
  let res: { decision?: PermDecision | null; reason?: string };
  try {
    res = await callIpc(
      paths.sock,
      { op: 'perm', ...auth, agent: 'claude', tool: perm.tool, input: perm.input, always: perm.canAlways, timeoutMs: PERM_WAIT_MS },
      PERM_WAIT_MS + 30_000,
    );
  } catch {
    return 0; // daemon unreachable / not in a turn: Claude shows its own dialog (Notification fallback)
  }
  const out = claudePermOutput(payload, res?.decision ?? undefined, res?.reason);
  if (out) process.stdout.write(out + '\n');
  return 0;
}
