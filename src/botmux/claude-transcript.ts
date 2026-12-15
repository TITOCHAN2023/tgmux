// Ported from botmux (MIT), src/services/claude-transcript.ts: the TranscriptEvent shape, the serving-model
// reader and extractCotEntries (the CoT side channel). The reply / turn-settlement machinery is not ported.
// See THIRD_PARTY_NOTICES.
import { boundSubjectForTransport, subjectFromInputObject } from './cot-subject.js';
import { existsSync, openSync, readSync, closeSync, statSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { unwrapClaudePastedContent } from '../adapters/utils/prompt-display-strip.js';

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

// ---- Submit-fingerprint search (botmux src/services/claude-transcript.ts, stringifyUserContent ..
// findJsonlsContainingExactContent): the claude-code adapter confirms a paste landed with it.


/**
 * True when a user-role event carries ONLY tool_result blocks — Claude
 * Code's representation of "tool returned this output" between an
 * assistant tool_use and the assistant's continuation. Both the bridge
 * attribution queue and the on-disk fingerprint search must skip these:
 *
 *   - the queue would treat tool output as fresh local input and disable
 *     collection mid-turn,
 *   - the fingerprint search would false-positive on log content that
 *     happens to contain the Lark fingerprint substring (e.g. a short
 *     "hello" message hijacked by an unrelated jsonl whose tool_result
 *     dumped a log line containing "hello"). Re-exported by
 *     bridge-turn-queue.ts so both consumers share the same predicate
 *     and never drift apart.
 */
export function isPureToolResultUserEvent(content: unknown): boolean {
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every((block: any) => block?.type === 'tool_result');
}

/**
 * Stringify a transcript user event's content to a flat string. Handles
 * both legacy bare-string content and the array-of-blocks form.
 *
 * Lives here (not in bridge-turn-queue.ts) so the in-process attribution
 * state machine and the on-disk fingerprint search use *exactly* the
 * same text — otherwise multi-line / array-content Lark messages stop
 * matching one path or the other and bridges silently break.
 */
export function stringifyUserContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content as any[]) {
    if (typeof block?.text === 'string') parts.push(block.text);
    else if (typeof block?.content === 'string') parts.push(block.content);
  }
  return parts.join('\n');
}

/**
 * Collapse whitespace + trim. This is the stable identity normalisation used
 * when a Lark mark or a persisted fingerprint/hash is created. Keep literal
 * backslashes significant: removing them here would make distinct inputs
 * collide and would make pre-upgrade journal entries impossible to migrate
 * (their line breaks have already been collapsed to spaces).
 */
/**
 * Invisible control/joiner/BiDi characters stripped by `sanitizeClaudeInput`
 * before writing prompts to Claude Code's PTY. Shared by prompt fingerprinting,
 * hook composer-prefix safety checks, and submit-failure composer matching so
 * every side normalises the exact same character class.
 */
export const CLAUDE_STRIPPED_INVISIBLE_RE = /[\u200B-\u200D\u2060\uFEFF\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

export function normaliseForFingerprint(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * Normalisation candidates for input read back from a CLI transcript.
 * The first two candidates preserve the original raw-text contract: legacy
 * identity, then at most one backslash dropped before each LF/CRLF. Consumers
 * such as Cursor rely on those exact positions for soft-newline attribution.
 *
 * Claude's real pasted_content transport shell adds unwrapped legacy/residue
 * variants only after those raw candidates. Residue variants are comparison-only:
 * never use them to create a mark, a persisted hash, or consumption evidence.
 * Exact-consumption roles are exposed separately by the candidate-set view below,
 * rather than inferred from an appended candidate's array position. A genuine
 * line-ending backslash remains significant in the raw first candidate throughout.
 */
export function normaliseTranscriptFingerprintCandidateSet(s: string): {
  candidates: string[];
  /** Complete values that may prove exact consumption (never residue variants). */
  exactCandidates: string[];
} {
  const legacy = normaliseForFingerprint(s);
  const withoutSoftNewlineResidue = normaliseForFingerprint(s.replace(/\\(?=\r?\n)/g, ''));
  const candidates = withoutSoftNewlineResidue === legacy ? [legacy] : [legacy, withoutSoftNewlineResidue];
  const exactCandidates = [legacy];
  const unwrapped = unwrapClaudePastedContent(s);
  if (unwrapped !== s) {
    const unwrappedLegacy = normaliseForFingerprint(unwrapped);
    const unwrappedWithoutResidue = normaliseForFingerprint(unwrapped.replace(/\\(?=\r?\n)/g, ''));
    for (const candidate of [unwrappedLegacy, unwrappedWithoutResidue]) {
      if (!candidates.includes(candidate)) candidates.push(candidate);
    }
    if (!exactCandidates.includes(unwrappedLegacy)) exactCandidates.push(unwrappedLegacy);
  }
  return { candidates, exactCandidates };
}

export function normaliseTranscriptFingerprintCandidates(s: string): string[] {
  return normaliseTranscriptFingerprintCandidateSet(s).candidates;
}

/**
 * Find the most recently-modified `.jsonl` file in a Claude Code project
 * directory.
 *
 * `acceptCandidate` lets callers narrow the candidate set — the bridge's
 * quiet-mtime fallback passes a trust-set predicate so a sibling Claude
 * pane writing in the same project dir cannot hijack the watcher.
 * Without it any actively-written sibling jsonl wins the mtime race and
 * the bridge enters a flap loop with the pid resolver pulling it back.
 *
 * Returns null when the directory doesn't exist, has no jsonl files, or
 * every candidate was rejected by `acceptCandidate`.
 */
export function findLatestJsonl(
  dir: string,
  opts?: { acceptCandidate?: (path: string) => boolean },
): string | null {
  if (!existsSync(dir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const accept = opts?.acceptCandidate;
  let latestPath: string | null = null;
  let latestMtime = -Infinity;
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const full = join(dir, name);
    if (accept && !accept(full)) continue;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (st.mtimeMs > latestMtime) {
        latestMtime = st.mtimeMs;
        latestPath = full;
      }
    } catch {
      // File disappeared between readdir and stat — ignore.
    }
  }
  return latestPath;
}

/**
 * Search every `.jsonl` file in `dir` for one whose contents include the
 * given fingerprint. Used by the bridge watcher to detect a session
 * switch (`/clear` / `/resume`) caused by the user's pane: when a Lark
 * message is pending and its content fingerprint shows up in a NEW jsonl
 * file, that file is the user's current session and we should switch.
 *
 * Pinning the switch decision to fingerprint match (rather than mtime)
 * avoids hijacking by sibling Claude Code panes in the same project
 * directory — they'll write busy jsonls but won't ever contain our Lark
 * fingerprint.
 *
 * Optional `excludePath` skips the file we're already watching so the
 * caller's "did it change?" comparison is cheap.
 *
 * Reads only the trailing 1 MB of each candidate (fingerprints land near
 * the end of the jsonl when Claude has just written them) — long-lived
 * sessions can grow to tens of MB so a full read would be wasteful.
 * Callers should still gate on "an unstarted pending turn exists" rather
 * than calling this on every poll tick.
 */
export interface JsonlFingerprintSearchOptions {
  /** Skip the file the caller is already watching/checking. */
  excludePath?: string;
  /** Ignore older files when the caller is looking for a just-written submit. */
  minMtimeMs?: number;
  /** Drop events whose `timestamp` field is older than this (millis since
   *  epoch). Defends against short fingerprints ("hello", "test") matching
   *  old user lines in unrelated sibling jsonls — file mtime alone isn't
   *  enough since a sibling Claude pane could be actively writing. Events
   *  with no parseable timestamp are dropped as well (see
   *  {@link eventAtOrAfter}). */
  minEventTimestampMs?: number;
  /** Also match Claude Code type-ahead enqueue events, whose content is not role:user. */
  includeQueueOperations?: boolean;
  /** Called on each normalized transcript candidate. When supplied, this
   *  replaces the legacy substring predicate so callers can require stronger
   *  exact-payload proof without changing other fingerprint consumers. */
  candidateMatcher?: (candidate: string) => boolean;
  /** Called on each candidate that already passed the fingerprint match.
   *  Returning `false` skips the candidate and continues searching older
   *  files in the directory (mtime-descending walk). Used by the bridge
   *  watcher to reject sibling-pane jsonls whose sessionId we don't trust,
   *  without losing the chance to find a legitimate /clear rotation buried
   *  under a busier sibling. Default (no callback): accept the first
   *  fingerprint match like the original behaviour. */
  acceptCandidate?: (path: string) => boolean;
  /** Also scan Task/Agent subagent transcripts at
   *  `<projectDir>/<sessionId>/subagents/*.jsonl`. While the TUI is viewing a
   *  subagent, Claude Code hands a submitted prompt to THAT agent and records
   *  it only in its jsonl — the session jsonl the bridge is watching gets no
   *  record of it, so the top-level-only scan reports a false
   *  submit_unconfirmed although the prompt landed. Subagent candidates only
   *  accept the records Claude writes for a human message forwarded to the
   *  agent (see jsonlTailMatchFingerprint). Only `<uuid>/subagents/` is
   *  descended (one level), matching Claude Code's on-disk layout, so
   *  unrelated nested directories are not walked. Callers that PIN the matched
   *  path as the new bridge target must leave this off: a subagent jsonl must
   *  never replace the session jsonl as the watched transcript. */
  includeSubagentTranscripts?: boolean;
  /** Also match `attachment(queued_command)` records (text in
   *  `attachment.prompt`), except task notifications. A prompt handed to a
   *  RUNNING subagent is only ever written this way, once the agent takes its
   *  next step. Independent of includeSubagentTranscripts, which only widens
   *  the file set: this widens what counts as a submit record in every
   *  scanned file, so callers that pin the matched path or treat a match as
   *  session-switch evidence must leave it off. */
  includeQueuedCommandAttachments?: boolean;
}

/** True when the event carries a parseable timestamp at or after `floorMs`.
 *  An event without one cannot be placed after the floor: Claude Code writes
 *  `api-request-blob` records (a copy of a request's user content, no
 *  timestamp) next to the original prompt, so letting them through matched a
 *  new Lark turn against an hours-old identical prompt in another session's
 *  file. */
function eventAtOrAfter(ev: { timestamp?: unknown }, floorMs: number): boolean {
  if (typeof ev.timestamp !== 'string') return false;
  const evMs = Date.parse(ev.timestamp);
  return Number.isFinite(evMs) && evMs >= floorMs;
}

/** Scan a single jsonl file's tail for a Lark message fingerprint. Same
 *  parsing rules as `findJsonlContainingFingerprint` (decode role:user content,
 *  optionally also queue-operation/enqueue, normalise whitespace, then
 *  substring-match the fingerprint). Used by the claude-code adapter when
 *  the pid resolver has just switched to a rotated jsonl that may already
 *  contain the just-submitted user event. */
export function jsonlContainsFingerprint(
  path: string,
  fingerprint: string,
  opts?: {
    includeQueueOperations?: boolean;
    minEventTimestampMs?: number;
    candidateMatcher?: (candidate: string) => boolean;
  },
): boolean {
  if (fingerprint.length === 0 || !existsSync(path)) return false;
  let size: number;
  try { size = statSync(path).size; } catch { return false; }
  if (size === 0) return false;
  const includeQueueOps = opts?.includeQueueOperations ?? false;
  const minEventTimestampMs = opts?.minEventTimestampMs;
  const len = Math.min(size, 1024 * 1024);
  let buf: Buffer;
  try {
    const fd = openSync(path, 'r');
    try {
      buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  // Skip the leading partial line when we read a strict tail (size > len).
  const startIdx = size > len ? 1 : 0;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let ev: any;
    try { ev = JSON.parse(line); } catch { continue; }
    if (!ev || typeof ev !== 'object') continue;
    // Per-event timestamp guard: short fingerprints would otherwise
    // false-match old user events in unrelated sibling jsonls (file
    // mtime can be recent if a sibling Claude pane is actively writing
    // its own turns). We compare against `event.timestamp` rather than
    // file mtime to be precise.
    if (minEventTimestampMs !== undefined && !eventAtOrAfter(ev, minEventTimestampMs)) continue;
    const role = ev.message?.role ?? ev.type;
    let lineText = '';
    if (role === 'user') {
      // Skip pure tool_result events — Claude Code records them as
      // role:user but they're internal turn machinery, not the user's
      // actual prompt. A tool_result that dumps log output containing
      // the fingerprint substring would otherwise hijack the search.
      if (isPureToolResultUserEvent(ev.message?.content)) continue;
      lineText = stringifyUserContent(ev.message?.content);
    } else if (
      includeQueueOps &&
      ev.type === 'queue-operation' &&
      ev.operation === 'enqueue'
    ) {
      lineText = typeof ev.content === 'string' ? ev.content : stringifyUserContent(ev.content);
    } else {
      continue;
    }
    const candidates = normaliseTranscriptFingerprintCandidates(lineText);
    if (opts?.candidateMatcher
      ? candidates.some(opts.candidateMatcher)
      : candidates.some(candidate => candidate.length > 0 && candidate.includes(fingerprint))) return true;
  }
  return false;
}

/** A Claude Code session directory is named by the session uuid; subagent
 *  transcripts live directly under `<uuid>/subagents/`. Matching this shape
 *  (instead of descending every subdirectory) keeps the fingerprint fan-out
 *  bounded when a project dir accumulates unrelated nested folders. */
const SESSION_SUBDIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Tail-scan one jsonl file for the fingerprint. Mirrors the event-decoding
 *  rules used everywhere else: role:user text (pure tool_result events
 *  skipped), optionally queue-operation enqueue and queued_command
 *  attachments, whitespace-normalised substring match, with a per-event
 *  timestamp guard. Returns:
 *  - 'match' when a fingerprint-bearing event was found,
 *  - 'veto' when a match was found but acceptCandidate rejected the file,
 *  - 'none' otherwise. */
function jsonlTailMatchFingerprint(
  path: string,
  fingerprint: string,
  opts: JsonlFingerprintSearchOptions,
  requireForwardedSubagentMessage = false,
): 'match' | 'veto' | 'none' {
  let hit = false;
  try {
    const fd = openSync(path, 'r');
    try {
      const size = statSync(path).size;
      // Read at most the trailing 1MB — fingerprints land near the end
      // of the jsonl when Claude just wrote them. Cheaper than reading
      // an entire long-lived session.
      const len = Math.min(size, 1024 * 1024);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const text = buf.toString('utf8');
      // We must NOT do a raw includes() here: Claude writes user content
      // as a JSON-encoded string, so any newline in the Lark message is
      // serialized as `\n` on disk while our fingerprint has it
      // collapsed to a single space. Parse each complete jsonl line,
      // pick role:user events, and apply the same stringify+normalise
      // we use in BridgeTurnQueue.ingest. Skip the leading partial line
      // when we read a strict tail (size > len), since it likely begins
      // mid-line.
      const lines = text.split('\n');
      const startIdx = size > len ? 1 : 0;
      for (let i = startIdx; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        let ev: any;
        try { ev = JSON.parse(line); } catch { continue; }
        if (!ev || typeof ev !== 'object') continue;
        // Per-event timestamp guard — see jsonlContainsFingerprint for
        // the full rationale. Required to keep short fingerprints
        // ("hello", "test") from matching old user lines in unrelated
        // sibling jsonls.
        if (opts.minEventTimestampMs !== undefined && !eventAtOrAfter(ev, opts.minEventTimestampMs)) continue;
        const role = ev.message?.role ?? ev.type;
        let text = '';
        if (role === 'user') {
          // A subagent transcript opens with its task instruction and also
          // gets meta user records that no human sent (system reminders, task
          // notifications, messages from the parent agent), any of which may
          // quote the same text. Only a human message forwarded to the agent
          // proves this submission landed: Claude writes it (when the message
          // resumes a stopped agent) with isMeta and origin.kind 'human'.
          if (requireForwardedSubagentMessage && !(ev.isMeta === true && ev.origin?.kind === 'human')) continue;
          // Skip pure tool_result events — see jsonlContainsFingerprint
          // for the full rationale; in short, tool_result content is
          // log output, not user input, and would false-match short
          // fingerprints like "hello" in unrelated jsonls.
          if (isPureToolResultUserEvent(ev.message?.content)) continue;
          text = stringifyUserContent(ev.message?.content);
        } else if (
          opts.includeQueueOperations &&
          // Subagent candidates accept only the forwarded-human shapes.
          !requireForwardedSubagentMessage &&
          ev.type === 'queue-operation' &&
          ev.operation === 'enqueue'
        ) {
          text = typeof ev.content === 'string' ? ev.content : stringifyUserContent(ev.content);
        } else if (
          opts.includeQueuedCommandAttachments &&
          ev.type === 'attachment' &&
          ev.attachment?.type === 'queued_command' &&
          ev.attachment.commandMode !== 'task-notification'
        ) {
          // A running subagent also receives queued_command records from its
          // parent agent (origin 'coordinator') and task notifications.
          if (requireForwardedSubagentMessage && ev.attachment.origin?.kind !== 'human') continue;
          const prompt = ev.attachment.prompt;
          text = typeof prompt === 'string' ? prompt : stringifyUserContent(prompt);
        } else {
          continue;
        }
        const candidates = normaliseTranscriptFingerprintCandidates(text);
        if (opts.candidateMatcher
          ? candidates.some(opts.candidateMatcher)
          : candidates.some(candidate => candidate.length > 0 && candidate.includes(fingerprint))) {
          hit = true;
          break;
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch { /* unreadable — treat as no match */ }
  if (!hit) return 'none';
  return opts.acceptCandidate && !opts.acceptCandidate(path) ? 'veto' : 'match';
}

export function findJsonlContainingFingerprint(
  dir: string,
  fingerprint: string,
  excludePathOrOptions?: string | JsonlFingerprintSearchOptions,
): string | null {
  if (!existsSync(dir) || fingerprint.length === 0) return null;
  const opts: JsonlFingerprintSearchOptions =
    typeof excludePathOrOptions === 'string'
      ? { excludePath: excludePathOrOptions }
      : (excludePathOrOptions ?? {});
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  // Walk newest-first so a recently-rotated jsonl is found before older
  // ones; if two files contain the fingerprint (rare, e.g. user pasted
  // the same message into two panes) we prefer the more recent.
  const candidates: Array<{ path: string; mtime: number; subagent: boolean }> = [];
  const addCandidateFile = (full: string, mtimeMs: number, subagent = false): void => {
    if (opts.excludePath && full === opts.excludePath) return;
    if (opts.minMtimeMs !== undefined && mtimeMs < opts.minMtimeMs) return;
    candidates.push({ path: full, mtime: mtimeMs, subagent });
  };
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile()) {
        if (name.endsWith('.jsonl')) addCandidateFile(full, st.mtimeMs);
        continue;
      }
      // Subagent transcripts: <projectDir>/<session-uuid>/subagents/*.jsonl.
      // A prompt submitted while the TUI views a subagent lands in the
      // SUBAGENT's jsonl, not the session jsonl. Only this exact shape is
      // descended (one level) — see SESSION_SUBDIR_RE.
      if (!st.isDirectory() || !opts.includeSubagentTranscripts) continue;
      if (!SESSION_SUBDIR_RE.test(name)) continue;
      const subDir = join(full, 'subagents');
      let subEntries: string[];
      try {
        subEntries = readdirSync(subDir);
      } catch {
        continue;
      }
      for (const subName of subEntries) {
        if (!subName.endsWith('.jsonl')) continue;
        const subFull = join(subDir, subName);
        try {
          const subSt = statSync(subFull);
          if (subSt.isFile()) addCandidateFile(subFull, subSt.mtimeMs, true);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  for (const { path, subagent } of candidates) {
    // A veto moves on to the next-older candidate instead of returning null
    // after the first fingerprint hit (sibling-pane hijack guard).
    if (jsonlTailMatchFingerprint(path, fingerprint, opts, subagent) === 'match') return path;
  }
  return null;
}

/**
 * Stronger sibling-pane recovery anchor than the substring fingerprint
 * search. Walks every `.jsonl` in `dir` and returns the paths whose
 * trailing 1MB contains a user/queue event whose normalised text is
 * EXACTLY equal to `normalisedContent` (not a substring), respecting
 * `excludePath`, `minMtimeMs`, `minEventTimestampMs`,
 * `includeQueueOperations`, and `acceptCandidate` the same way as
 * `findJsonlContainingFingerprint`.
 *
 * Returns *all* matches in mtime-descending order — callers must
 * abstain when the result has length > 1, since multiple files containing
 * the same exact normalised content cannot be disambiguated without
 * stronger evidence (and forcing a switch would risk picking the wrong
 * pane). The caller's typical pattern is:
 *
 *   - 1 match → switch to it (legitimate post-/clear recovery)
 *   - 0 matches → no recovery this tick; wait for stronger signal
 *   - >1 match → log and abstain; surface a diagnostic to the user
 *
 * Used by the bridge fingerprint fallback's recovery path for in-pane
 * `/clear`: substring matches risk hijacking on short fingerprints (the
 * literal text "test" matches "run tests" / "test bridge"), but full
 * equality on a Lark message we just wrote is a much stronger anchor.
 */
export function findJsonlsContainingExactContent(
  dir: string,
  normalisedContent: string,
  options?: JsonlFingerprintSearchOptions,
): string[] {
  if (!existsSync(dir) || normalisedContent.length === 0) return [];
  const opts: JsonlFingerprintSearchOptions = options ?? {};
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const candidates: Array<{ path: string; mtime: number }> = [];
  for (const name of entries) {
    if (!name.endsWith('.jsonl')) continue;
    const full = join(dir, name);
    if (opts.excludePath && full === opts.excludePath) continue;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      if (opts.minMtimeMs !== undefined && st.mtimeMs < opts.minMtimeMs) continue;
      candidates.push({ path: full, mtime: st.mtimeMs });
    } catch { /* ignore */ }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const matches: string[] = [];
  for (const { path } of candidates) {
    if (opts.acceptCandidate && !opts.acceptCandidate(path)) continue;
    try {
      const fd = openSync(path, 'r');
      try {
        const size = statSync(path).size;
        const len = Math.min(size, 1024 * 1024);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        const text = buf.toString('utf8');
        const lines = text.split('\n');
        const startIdx = size > len ? 1 : 0;
        let hit = false;
        for (let i = startIdx; i < lines.length; i++) {
          const line = lines[i].trim();
          if (!line) continue;
          let ev: any;
          try { ev = JSON.parse(line); } catch { continue; }
          if (!ev || typeof ev !== 'object') continue;
          if (opts.minEventTimestampMs !== undefined && !eventAtOrAfter(ev, opts.minEventTimestampMs)) continue;
          const role = ev.message?.role ?? ev.type;
          let raw = '';
          if (role === 'user') {
            if (isPureToolResultUserEvent(ev.message?.content)) continue;
            raw = stringifyUserContent(ev.message?.content);
          } else if (
            opts.includeQueueOperations &&
            ev.type === 'queue-operation' &&
            ev.operation === 'enqueue'
          ) {
            raw = typeof ev.content === 'string' ? ev.content : stringifyUserContent(ev.content);
          } else {
            continue;
          }
          if (normaliseTranscriptFingerprintCandidates(raw).includes(normalisedContent)) {
            hit = true;
            break;
          }
        }
        if (hit) matches.push(path);
      } finally {
        closeSync(fd);
      }
    } catch { /* unreadable — skip */ }
  }
  return matches;
}
