// Ported from botmux (MIT), src/services/claude-transcript.ts: the TranscriptEvent shape, the serving-model
// reader and extractCotEntries (the CoT side channel). The reply / turn-settlement machinery is not ported.
// See THIRD_PARTY_NOTICES.
import { boundSubjectForTransport, subjectFromInputObject } from './cot-subject.js';

/** Subset of Claude Code's JSONL event shape we care about. */
export interface TranscriptEvent {
  type?: string;
  subtype?: string;
  uuid?: string;
  /** Parent record UUID in Claude Code's conversation tree (`null` on a root record). */
  parentUuid?: string | null;
  /** Request identifier present on `type:"api-request"` records. */
  id?: string;
  /** Present on user interrupt records when Claude Code cancels an active message. */
  interruptedMessageId?: string;
  sessionId?: string;
  timestamp?: string;
  message?: {
    /** Claude Code gives all persisted blocks of one response the same ID. */
    id?: string;
    role?: string;
    content?: unknown;
    /** Claude's API stop reason. `tool_use` is an intra-turn pause; terminal
     * reasons such as `end_turn` / `stop_sequence` close the logical turn. */
    stop_reason?: string | null;
    /** Model that actually served this reply (e.g. `claude-opus-4-8`). Claude
     *  Code writes the placeholder `<synthetic>` on records no model produced:
     *  API-error records (`isApiErrorMessage:true`), local tool calls, and the
     *  bridge-resume placeholder (`isApiErrorMessage:false`, text "No response requested.",
     *  usage all zero, no `requestId`) — see {@link isSyntheticNoModelReplyEvent}. */
    model?: string;
    /** API usage of the request this assistant record answers. */
    usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  };
  /** `type:"api-request"` records (Claude Code ≥2.1.304): which loop sent the
   *  request; the main conversation's are `repl_main_thread`. */
  querySource?: string;
  /** Who put a user record's prompt in (Claude Code ≥2.1.3xx): `human` for one
   *  typed into the CLI, `plugin` for one a plugin injected, … */
  origin?: { kind?: string };
  /** API-error records. When the model call fails, Claude Code writes a
   *  `type:"assistant"` line with `isApiErrorMessage:true` and a machine
   *  `error` code (e.g. "rate_limit", "server_error", "authentication_failed",
   *  "unknown") plus the HTTP `apiErrorStatus`. These carry a human-readable
   *  text block ("You've hit your session limit · resets 10:40pm"), so they
   *  must be excluded from assistant-reply forwarding (they are not a model
   *  answer) and, for rate_limit, routed to usage-limit detection instead. */
  error?: string;
  errorDetails?: unknown;
  isApiErrorMessage?: boolean;
  apiErrorStatus?: number;
  /** Present on `type:"attachment"` lines. The bridge attribution queue
   *  treats `attachment.type === "queued_command"` as a turn-start signal —
   *  Claude writes one of these the moment it dequeues a type-ahead
   *  submission, immediately before the assistant's reply for that turn
   *  starts streaming. `prompt` carries the same content the user typed;
   *  shape is usually `string` but we tolerate the message-style array form
   *  via stringifyUserContent. */
  attachment?: {
    type?: string;
    prompt?: unknown;
    commandMode?: string;
    /** A peer Agent report is internal context, not a newly submitted prompt. */
    origin?: { kind?: string };
    /** Hook event / name for hook_* attachments (e.g. `Stop`, `PostToolUse`). */
    hookEvent?: string;
    hookName?: string;
    /** Content array/text carried by `hook_additional_context` / `hook_error_during_execution`. */
    content?: unknown;
    /** Blocking payload carried by `hook_blocking_error`. */
    blockingError?: unknown;
    /** Stop reason carried by `hook_stopped_continuation`. */
    message?: string;
  };
  /** Present on `type:"system", subtype:"stop_hook_summary"` records. */
  hookErrors?: unknown;
  /** Indices in `hookErrors` produced by non-blocking hook failures (Claude Code ≥2.1.332). */
  failedHookErrorIndexes?: unknown;
  /** Additional contexts returned by Stop hooks (triggers continuation when non-empty). */
  hookAdditionalContext?: unknown;
  /** True when a Stop hook returned `{"continue":false}` and halted continuation. */
  preventedContinuation?: boolean;
  /** Stop reason reported by `stop_hook_summary`. */
  stopReason?: string;
  /** Present on `type:"system"` model-switch records (see
   *  {@link parseClaudeModelFallbackEvent}). `scope:"local"` marks a sub-agent /
   *  side-question fallback that leaves the main session model untouched. */
  scope?: string;
  trigger?: string;
  originalModel?: string;
  fallbackModel?: string;
  apiRefusalCategory?: string;
  /** Claude Code writes `isMeta:true` on internal user records (tool results,
   *  slash-command wrappers, compact summaries). Most are NOT real prompts and
   *  stay filtered by isMeaningfulUserEvent, but the built-in scheduler's fire
   *  record additionally carries `turnOrigin:"scheduled"` and DOES start a
   *  real model turn — see {@link isScheduledTurnStartEvent}. */
  isMeta?: boolean;
  /** Turn-origin discriminator written by Claude Code ≥2.1.281. The built-in
   *  CronCreate scheduler fires turns as user records with
   *  `turnOrigin:"scheduled"` (plus `scheduledTaskId` / `scheduledFireId`).
   *  Older builds (≤2.1.280) omit it; those fires are recognised via
   *  `promptSource === "system"` — see {@link isScheduledTurnStartEvent}. */
  turnOrigin?: string;
  /** Provenance of a user record. Built-in scheduler fire records on older
   *  Claude Code builds (≤2.1.280) carry `promptSource:"system"` but no
   *  turnOrigin. NOTE this field is NOT unique to scheduler fires (cross-
   *  session messages, task_notification on some builds also set it), so it
   *  is only consulted after the isMeta guard AND with scheduledFireId set. */
  promptSource?: string;
  scheduledTaskId?: string;
  scheduledFireId?: string;
  /** Sidechain (sub-agent / Task tool) records and compact-boundary summary
   *  records — both excluded from meaningful turn attribution. */
  isSidechain?: boolean;
  isCompactSummary?: boolean;
  /** Present on `type:"system", subtype:"compact_boundary"` lines (`manual` vs `auto`). */
  compactMetadata?: { trigger?: string };
  /** Claude Code ≥2.1.259 stamps this on a `model_refusal_fallback` copied into
   *  a FORKED session: the record is history the fork inherited, and the switch
   *  it describes does NOT apply to this conversation. Treated as positive
   *  evidence of "no notice here", exactly like a non-Fable switch. */
  neutralizedByFork?: boolean;
  /** Structured result Claude Code stores next to a tool_result (`user` lines).
   *  Background launches are read from here — see {@link backgroundTaskLaunches}. */
  toolUseResult?: unknown;
  /** `type:"queue-operation"` lines: `enqueue` / `dequeue` / `remove` on Claude
   *  Code's input queue, with the queued text in the top-level `content`.
   *  `remove` records additionally carry the queued item's `commandUuid`
   *  (and often its `deliveryId`); `enqueue` / `dequeue` carry neither. */
  operation?: string;
  content?: unknown;
  commandUuid?: string;
  deliveryId?: string;
}

/**
 * True when an event is Claude Code's structured rate-limit record: an
 * `isApiErrorMessage` line whose machine `error` code is "rate_limit" (429).
 * This is the authoritative "we are rate limited" signal — far more reliable
 * than scraping the TUI, and it lands exactly at the turn's terminal boundary.
 * The caller turns this into a `limited` session state via
 * structuredRateLimitState(); it must NOT be forwarded as an assistant reply.
 */
export function isTranscriptRateLimitEvent(ev: TranscriptEvent): boolean {
  if (!ev || typeof ev !== 'object') return false;
  return ev.error === 'rate_limit' || ev.apiErrorStatus === 429;
}

/** Normalise a model id for comparison: drop a trailing context-window suffix
 *  and lower-case. `originalModel` is written as `claude-fable-5-1[1m]` while an
 *  assistant record's `message.model` is the bare `claude-fable-5-1`; without
 *  this the "user switched back" check can never fire. */
export function normalizeClaudeModelId(value: string | undefined): string | undefined {
  const normalized = value?.trim().replace(/\[[^\]]*\]$/, '').trim().toLowerCase();
  return normalized || undefined;
}

/** True when `ev` is an actual conversation record of the given role (`user` or
 *  `assistant`). Rejects non-conversation records that embed a nested
 *  `message.role` (e.g. Claude Code 2.1.330 `type: "api-request-blob"` carrying
 *  `message.role: "user"` or `"assistant"`), while still accepting synthetic
 *  records that omit `ev.type`. */
export function hasTranscriptRole(
  ev: TranscriptEvent | null | undefined,
  role: 'user' | 'assistant',
): boolean {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.type !== undefined && ev.type !== role) return false;
  return (ev.message?.role ?? ev.type) === role;
}

/** Model that actually served an assistant record. Sub-agent output, API-error
 *  placeholders and Claude's `<synthetic>` sentinel are not the main session's
 *  model, so they yield undefined rather than a false "model changed". */
export function servingModelFromAssistantEvent(ev: TranscriptEvent): string | undefined {
  if (!ev || typeof ev !== 'object' || isClaudeApiRequestBlob(ev)) return undefined;
  if ((ev as any).isSidechain === true) return undefined;
  if (ev.isApiErrorMessage === true || isTranscriptRateLimitEvent(ev)) return undefined;
  if (!hasTranscriptRole(ev, 'assistant')) return undefined;
  const model = ev.message?.model?.trim();
  if (!model || model === '<synthetic>') return undefined;
  return model;
}

/** Claude Code >= 2.1.31x logs copied request messages as `type:"api-request-blob"`
 *  with no `uuid` or `timestamp`, carrying `message.role: "user" | "assistant"`.
 *  These are wire-level debug blobs, never conversation turn events. */
export function isClaudeApiRequestBlob(ev: TranscriptEvent | null | undefined): boolean {
  return !!ev && typeof ev === 'object' && ev.type === 'api-request-blob';
}

/** Per-entry truncation caps for the CoT tool timeline. Tool args (Write
 *  contents, long prompts) and results (file reads, command output) can be
 *  hundreds of KB — the bubble only needs a recognisable preview.
 *  args 截断不再影响气泡标题：标题用的 `subject` 在截断之前从完整 input 上
 *  单独提取（见 extractCotEntries）。 */
const COT_TOOL_ARGS_MAX_CHARS = 600;
const COT_TOOL_RESULT_MAX_CHARS = 800;

function truncateForCot(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** One node of the native CoT message. Mirrors `CotEntry` in types.ts —
 *  redeclared structurally here to keep this module dependency-free. */
export type TranscriptCotEntry =
  | { kind: 'thinking'; text: string }
  /** Interim assistant narration (a `text` block that is not the turn's
   *  closing answer). Kept distinct from `thinking`: see CotEntry. */
  | { kind: 'text'; text: string }
  | {
    kind: 'tool_call'; id: string; name: string; args: string;
    /** 截断前从完整 input 提取的单行主题（≤1000）；无可用字段时不带此键。 */
    subject?: string;
  }
  | { kind: 'tool_result'; id: string; result: string };

/** Flatten a tool_result block's content (string, or array of text blocks)
 *  to a display string. Non-text blocks (images) are skipped. */
function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b: any) => b.text)
    .join('\n');
}

/**
 * Extract the CoT (thinking process) entries from one transcript event, in
 * content-block order:
 *   - assistant events → `thinking` blocks, `text` blocks and `tool_use`
 *     blocks (id + name + JSON-stringified input, truncated);
 *   - user events → `tool_result` blocks (tool_use_id + flattened text,
 *     truncated).
 * Returns [] for events carrying neither. Sidechain / error filtering is the
 * caller's job (bridge-turn-queue applies it before attribution).
 *
 * `text` blocks are the model's mid-turn narration. They are deliberately
 * INCLUDED even though the turn's closing answer is a `text` block too: the
 * transcript is consumed as a stream, so "is this the last one" is not
 * knowable at extraction time, and a bubble that repeats the final answer at
 * its tail is far cheaper than one that silently drops every interim line —
 * without them a turn with extended thinking off (Claude Code's default)
 * renders as a bare row of tool nodes. Per-entry length is left uncapped like
 * `thinking`; the worker's accumulated cap bounds the payload.
 */
export function extractCotEntries(event: TranscriptEvent): TranscriptCotEntry[] {
  const content = event.message?.content;
  if (!Array.isArray(content)) return [];
  const entries: TranscriptCotEntry[] = [];
  for (const block of content as any[]) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
      entries.push({ kind: 'thinking', text: block.thinking });
    } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      entries.push({ kind: 'text', text: block.text });
    } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
      // 主题必须在 stringify + 截断之前从对象上取：截断后的 JSON 解析不出来。
      const subject = boundSubjectForTransport(subjectFromInputObject(block.input));
      let args = '';
      try { args = block.input === undefined ? '' : JSON.stringify(block.input); } catch { /* unserialisable input — show none */ }
      entries.push({
        kind: 'tool_call', id: block.id, name: block.name,
        args: truncateForCot(args, COT_TOOL_ARGS_MAX_CHARS),
        ...(subject ? { subject } : {}),
      });
    } else if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
      const result = stringifyToolResultContent(block.content);
      entries.push({ kind: 'tool_result', id: block.tool_use_id, result: truncateForCot(result, COT_TOOL_RESULT_MAX_CHARS) });
    }
  }
  return entries;
}
