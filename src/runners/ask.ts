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
import { t } from '../i18n/index.js';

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

// ------------------------------------------------------------------ Claude PermissionRequest hook

/** What the PermissionRequest hook forwards to the daemon. */
export interface ClaudePerm {
  tool: string;
  input: unknown;
  /** Claude offered "don't ask again" rule updates (permission_suggestions). */
  canAlways: boolean;
}

export type PermDecision = 'allow' | 'always' | 'deny';

/**
 * PermissionRequest payload (verified against Claude Code 2.1.346):
 *   { hook_event_name: 'PermissionRequest', tool_name, tool_input, permission_mode,
 *     permission_suggestions: [{ type: 'addRules' | 'addDirectories' | 'setMode', ..., destination }] }
 * AskUserQuestion is not a permission: the PreToolUse ask hook answers it.
 */
export function claudePermFromHook(payload: unknown): ClaudePerm | null {
  const p = payload as any;
  if (!p || p.hook_event_name !== 'PermissionRequest') return null;
  const tool = typeof p.tool_name === 'string' ? p.tool_name : '';
  if (!tool || tool === 'AskUserQuestion') return null;
  return { tool, input: p.tool_input ?? {}, canAlways: claudePermAlwaysUpdates(payload).length > 0 };
}

/**
 * "Allow always" = Claude's own suggestions, but only for this session: tgmux never writes
 * permission rules into the user's or the project's settings files.
 */
export function claudePermAlwaysUpdates(payload: unknown): Record<string, unknown>[] {
  const s = (payload as any)?.permission_suggestions;
  if (!Array.isArray(s)) return [];
  return s
    .filter((u: any) => u && typeof u === 'object' && typeof u.type === 'string')
    .map((u: any) => ({ ...u, destination: 'session' }));
}

/**
 * Hook stdout. `undefined` (daemon unreachable, request withdrawn): print nothing, so Claude
 * shows its own terminal dialog and the Notification fallback forwards the screen.
 */
export function claudePermOutput(payload: unknown, decision: PermDecision | undefined, reason?: string): string {
  if (!decision) return '';
  if (decision === 'deny') {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: reason || 'The user denied this tool call in Telegram.' },
      },
    });
  }
  const updates = decision === 'always' ? claudePermAlwaysUpdates(payload) : [];
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PermissionRequest',
      decision: { behavior: 'allow', ...(updates.length ? { updatedPermissions: updates } : {}) },
    },
  });
}

/** Short, bounded description of a tool call for the Telegram prompt. */
export function describeToolInput(input: unknown, max = 1500): string {
  if (!input || typeof input !== 'object') return '';
  const i = input as Record<string, unknown>;
  const lines: string[] = [];
  if (typeof i.description === 'string' && i.description.trim()) lines.push(t('core.runners.ask.description', { text: i.description.trim() }));
  if (typeof i.command === 'string') lines.push(`$ ${i.command}`);
  const rest = Object.fromEntries(Object.entries(i).filter(([k]) => k !== 'description' && k !== 'command'));
  if (Object.keys(rest).length) lines.push(JSON.stringify(rest, null, 1));
  const out = lines.join('\n');
  return out.length > max ? out.slice(0, max) + '…' : out;
}

// ------------------------------------------------------------------ OpenCode (question.asked, via the tgmux plugin)

/**
 * Payload the tgmux OpenCode plugin (src/runners/opencode-ask.ts) pipes into `tgmux hook ask-opencode`:
 *   { hook_event_name: 'question.asked', question_id, session_id,
 *     tool_input: { questions: [{ question, header?, options: [{ label, description? }], multiple?, custom? }] } }
 */
export function opencodeAskFromHook(payload: unknown): AskRequest | null {
  const p = payload as any;
  if (!p || p.hook_event_name !== 'question.asked') return null;
  const qs = p.tool_input?.questions;
  if (!Array.isArray(qs) || !qs.length) return null;
  const questions: Q[] = qs.map((q: any, i: number) => {
    const options = (Array.isArray(q?.options) ? q.options : []).map((o: any) =>
      typeof o === 'string' ? { label: o } : { label: str(o?.label), description: o?.description ? str(o.description) : undefined },
    );
    return {
      question: str(q?.question) || str(q?.header) || `Question ${i + 1}`,
      header: q?.header ? str(q.header) : undefined,
      multiSelect: q?.multiple === true,
      // OpenCode accepts any string unless custom is explicitly false.
      allowOther: q?.custom !== false || !options.length,
      options,
    };
  });
  return { id: typeof p.question_id === 'string' ? p.question_id : newId(), questions };
}

/** Plugin directive: `{ answers }` -> POST /question/{id}/reply; `{ reject: true }` -> POST /question/{id}/reject. */
export function opencodeHookOutput(req: AskRequest, answers: AskAnswers): string {
  if (!answers) return JSON.stringify({ reject: true });
  return JSON.stringify({ answers: req.questions.map((_, i) => ((answers[i] ?? []).map((a) => a.trim()).filter(Boolean).length ? (answers[i] ?? []).map((a) => a.trim()).filter(Boolean) : [''])) });
}

// ------------------------------------------------------------------ helpers for the UI

/** Plain-text rendering of an answer set, for logs and the closed question message. */
export function describeAnswers(req: AskRequest, answers: AskAnswers): string {
  if (!answers) return t('core.runners.ask.unanswered');
  return req.questions.map((q, i) => `${q.header || q.question}: ${joinAnswer(answers[i]) || t('core.runners.ask.skipped')}`).join('\n');
}
