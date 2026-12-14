/**
 * Ask forwarding: turn each CLI's "ask the user" shape into an AskRequest and the
 * user's answers back into what that CLI expects.
 *
 * Answers are `string[][]`: answers[i] holds the chosen option labels of question i,
 * or a single free-text entry. `undefined` means the user dismissed the questions
 * (or nobody answered in time).
 */
import crypto from 'node:crypto';
import type { AskRequest } from './types.js';

export type AskAnswers = string[][] | undefined;
type Q = AskRequest['questions'][number];

const newId = () => crypto.randomBytes(6).toString('hex');

function str(v: unknown): string {
  return typeof v === 'string' ? v : v == null ? '' : String(v);
}

function joinAnswer(a: string[] | undefined): string {
  return (a ?? []).map((s) => s.trim()).filter(Boolean).join(', ');
}

// ------------------------------------------------------------------ Claude (AskUserQuestion)

/** AskUserQuestion tool input: { questions: [{ question, header?, multiSelect?, options: [{label, description?}] }] }. */
export function claudeAskFromInput(input: unknown, id = newId()): AskRequest | null {
  const qs = (input as any)?.questions;
  if (!Array.isArray(qs) || !qs.length) return null;
  const questions: Q[] = qs.map((q: any) => ({
    question: str(q?.question),
    header: q?.header ? str(q.header) : undefined,
    multiSelect: !!q?.multiSelect,
    // Claude always offers a free-text "Other" answer in its own picker.
    allowOther: true,
    options: (Array.isArray(q?.options) ? q.options : []).map((o: any) =>
      typeof o === 'string' ? { label: o } : { label: str(o?.label), description: o?.description ? str(o.description) : undefined },
    ),
  }));
  return { id, questions };
}

/** `answers` map Claude reads from updatedInput: { [question text]: "label1, label2" }. */
export function claudeAnswerMap(req: AskRequest, answers: string[][]): Record<string, string> {
  const out: Record<string, string> = {};
  req.questions.forEach((q, i) => {
    const a = joinAnswer(answers[i]);
    if (a) out[q.question] = a;
  });
  return out;
}

/** PreToolUse hook payload -> AskRequest (null: not an AskUserQuestion call). */
export function claudeAskFromHook(payload: unknown): AskRequest | null {
  const p = payload as any;
  if (!p || p.tool_name !== 'AskUserQuestion') return null;
  if (p.hook_event_name && p.hook_event_name !== 'PreToolUse') return null;
  return claudeAskFromInput(p.tool_input);
}

/**
 * Hook stdout for Claude. Answered: allow with the answers filled in (the TUI never
 * draws its picker). Dismissed: deny with a reason the model reads.
 * Daemon unreachable: print nothing, so Claude falls back to its own picker.
 */
export function claudeHookOutput(payload: unknown, req: AskRequest, answers: AskAnswers, reason?: string): string {
  if (!answers) {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason || 'The user dismissed these questions in Telegram without answering. Do not assume an answer; continue without it or ask again in plain text.',
      },
    });
  }
  const input = (payload as any)?.tool_input ?? {};
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
      updatedInput: { ...input, answers: claudeAnswerMap(req, answers) },
    },
  });
}

// ------------------------------------------------------------------ Antigravity (ask_question)

/** agy PreToolUse payload: { hookEventName, toolCall: { name: 'ask_question', args: { questions: [{ question, options: string[], is_multi_select? }] } } }. */
export function agyAskFromHook(payload: unknown): AskRequest | null {
  const p = payload as any;
  if (!p || (p.hookEventName !== undefined && p.hookEventName !== 'PreToolUse')) return null;
  const call = p.toolCall;
  if (!call || call.name !== 'ask_question') return null;
  const qs = call.args?.questions;
  if (!Array.isArray(qs) || !qs.length) return null;
  const questions: Q[] = [];
  for (const q of qs) {
    if (!q || typeof q.question !== 'string' || !Array.isArray(q.options)) return null;
    questions.push({
      question: q.question,
      multiSelect: q.is_multi_select === true,
      allowOther: true, // agy's picker always has a "Write-in" row
      options: q.options.map((o: unknown) => ({ label: str(o) })),
    });
  }
  return { id: newId(), questions };
}

/**
 * agy has no way for a PreToolUse hook to supply a tool result; the `reason` of a
 * deny is what reaches the model (see botmux ask-hook/antigravity.ts). So the answer
 * travels in a deny reason, in the "A1: ..." shape agy's own picker returns.
 */
export function agyHookOutput(req: AskRequest, answers: AskAnswers, reason?: string): string {
  if (!answers) {
    return JSON.stringify({
      decision: 'deny',
      reason: reason || 'tgmux showed these questions to the user in Telegram, but they were dismissed without an answer. Do not assume an answer; ask again in your reply if you still need it.',
    });
  }
  const lines = req.questions.map((_, i) => `A${i + 1}: ${joinAnswer(answers[i]) || 'User Skipped'}`);
  return JSON.stringify({
    decision: 'deny',
    reason: [
      'tgmux showed these questions to the user in Telegram instead of the terminal picker, and the user answered there. This is the answer to your ask_question call, not a failure; continue with it:',
      ...lines,
    ].join('\n'),
  });
}

// ------------------------------------------------------------------ Codex (item/tool/requestUserInput)

export interface CodexAsk {
  req: AskRequest;
  ids: string[];
}

/** ToolRequestUserInputParams -> AskRequest. Throws on questions a chat cannot carry (secret input). */
export function codexAskFromParams(params: unknown, id = newId()): CodexAsk {
  const qs = (params as any)?.questions;
  if (!Array.isArray(qs) || !qs.length) throw new Error('requestUserInput has no questions');
  const ids: string[] = [];
  const questions: Q[] = qs.map((q: any, i: number) => {
    if (q?.isSecret) throw new Error('secret questions cannot be forwarded to a Telegram chat');
    ids.push(typeof q?.id === 'string' && q.id ? q.id : `q${i}`);
    const options = Array.isArray(q?.options) ? q.options.map((o: any) => ({ label: str(o?.label), description: o?.description ? str(o.description) : undefined })) : [];
    return {
      question: str(q?.question) || str(q?.header) || `Question ${i + 1}`,
      header: q?.header ? str(q.header) : undefined,
      multiSelect: false,
      // No options = a free-text question; isOther adds a free-text row to a choice.
      allowOther: !options.length || !!q?.isOther,
      options,
    };
  });
  return { req: { id, questions }, ids };
}

/** ToolRequestUserInputResponse. */
export function codexAnswer(ask: CodexAsk, answers: string[][]): { answers: Record<string, { answers: string[] }> } {
  const out: Record<string, { answers: string[] }> = {};
  ask.ids.forEach((qid, i) => {
    out[qid] = { answers: (answers[i] ?? []).filter((s) => s.trim()) };
  });
  return { answers: out };
}

// ------------------------------------------------------------------ helpers for the UI

/** Plain-text rendering of an answer set, for logs and the closed question message. */
export function describeAnswers(req: AskRequest, answers: AskAnswers): string {
  if (!answers) return '（未回答）';
  return req.questions.map((q, i) => `${q.header || q.question}: ${joinAnswer(answers[i]) || '（略過）'}`).join('\n');
}
