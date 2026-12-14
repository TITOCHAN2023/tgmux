/**
 * `tgmux hook ask-claude` / `tgmux hook ask-agy`: run by the CLI's PreToolUse hook when the
 * agent asks the user a question. Blocks until the user answers in Telegram, then prints the
 * hook decision. Outside a tgmux session, or when the daemon is unreachable, prints nothing,
 * which both CLIs treat as "no decision" (they show their own terminal picker).
 */
import fs from 'node:fs';
import { paths } from './config.js';
import { callIpc } from './ipc.js';
import { agyAskFromHook, agyHookOutput, claudeAskFromHook, claudeHookOutput } from './runners/ask.js';
import type { AskRequest } from './runners/types.js';

/** How long the daemon waits for an answer before giving up (must stay under the hook timeouts). */
export const ASK_WAIT_MS = 30 * 60_000;

export async function runAskHook(kind: 'claude' | 'agy'): Promise<number> {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {}
  const session = process.env.TGMUX_SESSION;
  const secret = process.env.TGMUX_SECRET;
  if (!session || !secret) return 0;
  let payload: unknown;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return 0;
  }
  const req: AskRequest | null = kind === 'claude' ? claudeAskFromHook(payload) : agyAskFromHook(payload);
  if (!req) return 0;
  let res: { answers?: string[][] | null; reason?: string };
  try {
    res = await callIpc(paths.sock, { op: 'ask', session, secret, agent: kind, questions: req.questions, timeoutMs: ASK_WAIT_MS }, ASK_WAIT_MS + 30_000);
  } catch {
    return 0; // daemon unreachable: let the CLI ask in its own terminal
  }
  const answers = res?.answers ?? undefined;
  const out = kind === 'claude' ? claudeHookOutput(payload, req, answers, res?.reason) : agyHookOutput(req, answers, res?.reason);
  process.stdout.write(out + '\n');
  return 0;
}
