/**
 * Ported from botmux (MIT), src/services/claude-transcript.ts (classifyClaudeTerminalEvent),
 * src/services/codex-transcript.ts (codexTaskFailureCode), src/utils/cli-usage-limit.ts
 * (detectCliUsageLimit), src/services/provider-retry-hint.ts (parseProviderRetryAtMs),
 * src/services/turn-failure-notice.ts (turnRetryOffer) and src/services/ordinary-recovery-notice.ts
 * (recoveryCauseI18nKey).
 *
 * botmux classifies a failed turn from structured transcript records (`isApiErrorMessage`,
 * `apiErrorStatus`, `error`). tgmux runners only report the error *text* of a failed turn
 * (stream-json `result`, Codex `turn.error.message`, ACP stop reason, a CLI's last stderr lines),
 * so the structured fields are recovered from the text first ("API Error: 529 …" → status 529,
 * `"type":"overloaded_error"` → overloaded) and then run through the same decision order.
 *
 * The result drives the status card: a human reason (never the raw error) in the card, the raw
 * text in an expandable quote, a 🔁 only when retrying can help, and for quota / rate limits the
 * time the provider says it resets (限额已达 → 可重试).
 */

// ─── error codes (botmux names) ───────────────────────────────────────────────

export type FailureCode =
  | 'provider_rate_limited'
  | 'provider_usage_limited'
  | 'provider_authentication_failed'
  | 'provider_permission_denied'
  | 'provider_invalid_request'
  | 'provider_context_overflow'
  | 'provider_image_too_small'
  | 'provider_cancelled'
  | 'provider_unexpected_eof'
  | 'provider_server_error'
  | 'provider_capacity'
  | 'provider_payload_too_large'
  | 'connection_failed'
  | 'cli_exit'
  | 'unknown';

/** Which card state a failure shows (botmux card.status: 限额已达 / 执行失败). */
export type FailureState = 'limited' | 'error';

export interface FailureInfo {
  code: FailureCode;
  state: FailureState;
  /** botmux `retryable`: would retrying possibly help? undefined = not known. */
  retryable?: boolean;
  /** Epoch ms when the provider says the request may be retried (quota reset, Retry-After). */
  retryAtMs?: number;
  /** The provider's own wording of that time ("3pm", "3h20m"), when it gave one. */
  retryLabel?: string;
  /** The raw error text (shown collapsed, never in the header). */
  raw: string;
}

// ─── usage / rate limits (botmux src/utils/cli-usage-limit.ts) ─────────────────

const USAGE_LIMIT_PATTERNS = [
  /\bhit (?:your )?(?:usage )?limits?\b/i,
  /\busage limits?.*(?:reached|exceeded|try again)\b/i,
  /\b(?:quota|limit)[ \t]+(?:reached|exceeded)\b/i,
  /\b(?:reached|exceeded) (?:your )?(?:usage )?(?:limit|quota)\b/i,
  // tgmux: credit / quota exhaustion wordings of the Anthropic and OpenAI APIs.
  /\bcredit balance is too low\b/i,
  /\binsufficient[_ ]quota\b/i,
];

const RATE_LIMIT_PATTERNS = [
  /\brate limits?.*(?:reached|exceeded)\b/i,
  /\brate limited\b/i,
  /status:\s*429\b/i,
  /\b429\s+too many requests\b/i,
  /\bexceeded retry limit\b/i,
  /(?<=^|\n)[ \t]*(?:error:|retry failed after \d+ attempts:)[^\n{]{0,40}?\b429:\s*\{\s*"?code"?\s*:\s*"?429\b/i,
  // tgmux: the error text of a run reaches us without the TUI noise botmux guards against,
  // so Claude's "API Error: 429 …" / `rate_limit_error` envelope counts too.
  /\bapi error:?\s*429\b/i,
  /"type"\s*:\s*"rate_limit_error"/i,
];

const HARD_RATE_LIMIT_WITHOUT_TIME_PATTERNS = [
  /status:\s*429\b/i,
  /\b429\s+too many requests\b/i,
  /\bexceeded retry limit\b/i,
  /(?<=^|\n)[ \t]*(?:error:|retry failed after \d+ attempts:)[^\n{]{0,40}?\b429:\s*\{\s*"?code"?\s*:\s*"?429\b/i,
  /\bapi error:?\s*429\b/i,
  /"type"\s*:\s*"rate_limit_error"/i,
];

/** Quantized cooldown for hard 429-style errors without a parseable clock time. */
export const HARD_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
const HARD_RATE_LIMIT_FALLBACK_LABEL = '5-10 min';

const RETRY_TIME_PATTERNS = [
  /\btry\s+again\s+at\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)\b/i,
  /\bresets?(?:\s+at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)\b/i,
];

function hasPattern(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

function parseMeridiemTime(text: string, now: Date): { retryAtMs: number; retryLabel: string } | null {
  for (const pattern of RETRY_TIME_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const rawHour = Number(match[1]);
    const minute = match[2] === undefined ? 0 : Number(match[2]);
    const meridiem = match[3].toLowerCase().replace(/\./g, '');
    if (!Number.isInteger(rawHour) || rawHour < 1 || rawHour > 12) return null;
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    let hour = rawHour % 12;
    if (meridiem === 'pm') hour += 12;
    const retryAt = new Date(now);
    retryAt.setHours(hour, minute, 0, 0);
    // CLI output only includes a wall-clock time: a passed AM time means tomorrow.
    if (retryAt.getTime() < now.getTime() && hour < 12) retryAt.setDate(retryAt.getDate() + 1);
    return {
      retryAtMs: retryAt.getTime(),
      retryLabel: match[0].replace(/^(?:try\s+again\s+at|resets?(?:\s+at)?)\s+/i, '').trim(),
    };
  }
  return null;
}

/** `2d4h` / `3h20m` / `45s` in milliseconds; units must strictly descend. */
function parseCompoundDuration(label: string): number | null {
  const scales: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
  let duration = 0;
  let previousScale = Infinity;
  for (const part of label.matchAll(/(\d+(?:\.\d+)?)([dhms])/gi)) {
    const scale = scales[part[2]!.toLowerCase()]!;
    if (scale >= previousScale) return null;
    previousScale = scale;
    duration += Number(part[1]) * scale;
  }
  return Number.isSafeInteger(duration) ? duration : null;
}

function parseRelativeReset(text: string, now: Date): { retryAtMs: number; retryLabel: string } | null {
  const match = /\bresets?\s+in\s+((?:\d+(?:\.\d+)?[dhms]\s*)+)(?=$|[.,!;)\]\r\n])/i.exec(text);
  if (!match) return null;
  const label = match[1]!.replace(/\s+/g, '');
  const duration = parseCompoundDuration(label);
  if (duration === null) return null;
  const retryAtMs = now.getTime() + duration;
  if (!Number.isFinite(new Date(retryAtMs).getTime())) return null;
  return { retryAtMs, retryLabel: label };
}

function hardRateLimitFallbackTime(now: Date): { retryAtMs: number; retryLabel: string } {
  const bucketStart = Math.floor(now.getTime() / HARD_RATE_LIMIT_COOLDOWN_MS) * HARD_RATE_LIMIT_COOLDOWN_MS;
  return { retryAtMs: bucketStart + 2 * HARD_RATE_LIMIT_COOLDOWN_MS, retryLabel: HARD_RATE_LIMIT_FALLBACK_LABEL };
}

export interface UsageLimit {
  kind: 'usage' | 'rate';
  /** Unknown for a usage limit that named no reset time. */
  retryAtMs?: number;
  retryLabel?: string;
}

/**
 * botmux detectCliUsageLimit: a quota ("usage limit reached … resets 3pm") or rate limit (429).
 * tgmux difference: a usage limit without a clock time is still a limit (botmux keeps it
 * non-blocking for its screen scanner); it just has no reset time.
 */
export function detectUsageLimit(text: string, now = new Date()): UsageLimit | undefined {
  if (!/again|reset|429|too many requests|rate limit|retry limit|usage limit|quota|limit (?:reached|exceeded)|credit balance|rate_limit/i.test(text)) return undefined;
  const lastRefusalLine = (patterns: RegExp[]): number => {
    let start = -1;
    for (const pattern of patterns) {
      for (const match of text.matchAll(new RegExp(pattern.source, 'gi'))) {
        start = Math.max(start, text.lastIndexOf('\n', match.index! - 1) + 1);
      }
    }
    return start;
  };
  const rateLine = lastRefusalLine(RATE_LIMIT_PATTERNS);
  const usageLine = lastRefusalLine(USAGE_LIMIT_PATTERNS);
  const start = Math.max(rateLine, usageLine);
  if (start < 0) return undefined;
  const latest = text.slice(start);
  const isRate = rateLine >= 0 && rateLine >= usageLine;
  const time = parseMeridiemTime(latest, now) ?? parseRelativeReset(latest, now);
  if (time) return { kind: isRate ? 'rate' : 'usage', retryAtMs: time.retryAtMs, retryLabel: time.retryLabel };
  if (isRate && hasPattern(latest, HARD_RATE_LIMIT_WITHOUT_TIME_PATTERNS)) {
    const fb = hardRateLimitFallbackTime(now);
    return { kind: 'rate', retryAtMs: fb.retryAtMs, retryLabel: fb.retryLabel };
  }
  return { kind: isRate ? 'rate' : 'usage' };
}

// ─── provider retry hint (botmux src/services/provider-retry-hint.ts) ────────

export const PROVIDER_RETRY_HINT_MAX_AHEAD_MS = 6 * 60 * 60 * 1000;
const PROVIDER_RETRY_HINT_MAX_BEHIND_MS = 60 * 60 * 1000;
const SCAN_MAX_CHARS = 8 * 1024;
const ISO_WITH_ZONE = String.raw`(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?\s?(?:Z|UTC|GMT|[+-]\d{2}:?\d{2}))`;
const ABSOLUTE_PHRASE_RE = new RegExp(
  String.raw`\b(?:available|availability|retry(?:ing)?|try\s+again|resets?|recover(?:s|y)?|back|reopens?)\b[^.;\n]{0,40}?\b(?:at|after|by|from|until)\s+` + ISO_WITH_ZONE,
  'gi',
);
const RETRY_AFTER_SECONDS_RE = /\bretry[-_ ]after["']?\s*[:=]\s*["']?(\d{1,6}(?:\.\d+)?)(?!\d|[-:])\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)?\b/gi;
const RETRY_AFTER_HTTP_DATE_RE = /\bretry[-_ ]after["']?\s*[:=]\s*["']?((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT)/gi;
const RELATIVE_RE = /\b(?:try\s+again|retry(?:ing)?)\s+(?:in|after)\s+(\d{1,6}(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/gi;

function unitMs(unit: string | undefined): number {
  const u = (unit ?? 's').toLowerCase();
  if (u === 'ms' || u.startsWith('millisecond')) return 1;
  if (u === 'm' || u.startsWith('min')) return 60_000;
  if (u === 'h' || u.startsWith('hr') || u.startsWith('hour')) return 3_600_000;
  return 1_000;
}

function parseZonedIso(text: string): number | undefined {
  const normalized = text
    .trim()
    .replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T')
    .replace(/\s?(?:UTC|GMT)$/i, 'Z')
    .replace(/\s+(?=[Z+-])/, '')
    .replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : undefined;
}

/** When the provider's error text says the failed request may be retried (latest hint wins). */
export function parseProviderRetryAtMs(text: unknown, observedAtMs: number): number | undefined {
  if (typeof text !== 'string' || !text || !Number.isFinite(observedAtMs)) return undefined;
  const scanned = text.length > SCAN_MAX_CHARS ? text.slice(0, SCAN_MAX_CHARS) : text;
  const candidates: number[] = [];
  for (const match of scanned.matchAll(ABSOLUTE_PHRASE_RE)) {
    const at = parseZonedIso(match[1]!);
    if (at !== undefined) candidates.push(at);
  }
  for (const match of scanned.matchAll(RETRY_AFTER_HTTP_DATE_RE)) {
    const at = Date.parse(match[1]!);
    if (Number.isFinite(at)) candidates.push(at);
  }
  for (const re of [RETRY_AFTER_SECONDS_RE, RELATIVE_RE]) {
    for (const match of scanned.matchAll(re)) {
      const amount = Number(match[1]);
      if (Number.isFinite(amount)) candidates.push(observedAtMs + Math.round(amount * unitMs(match[2])));
    }
  }
  const usable = candidates.filter((at) => at <= observedAtMs + PROVIDER_RETRY_HINT_MAX_AHEAD_MS && at >= observedAtMs - PROVIDER_RETRY_HINT_MAX_BEHIND_MS);
  return usable.length > 0 ? Math.max(...usable) : undefined;
}

// ─── API error classification (botmux classifyClaudeTerminalEvent / codexTaskFailureCode) ──

/** The structured fields of an API-error record, recovered from its rendered text. */
function apiErrorFields(text: string): { status?: number; code: string } {
  const status =
    Number(/\bapi error:?\s*(\d{3})\b/i.exec(text)?.[1]) ||
    Number(/"(?:status|status_code|statusCode)"\s*:\s*(\d{3})\b/.exec(text)?.[1]) ||
    Number(/\b(?:http(?:\/\d+(?:\.\d+)?)?(?: status(?: code)?)?|unexpected status(?: code)?|(?:response )?status(?: code)?)(?:\s*[:=]\s*|\s+)([45]\d\d)\b/i.exec(text)?.[1]) ||
    Number(/^\s*([45]\d\d)(?=:|\s*$|\s+[{<])/.exec(text)?.[1]) ||
    undefined;
  const type = /"type"\s*:\s*"(\w+?)(?:_error)?"\s*[,}]/.exec(text.replace(/"type"\s*:\s*"error"\s*,?/g, ''))?.[1] ?? '';
  return { ...(status ? { status } : {}), code: type.toLowerCase() };
}

const SERVER_SIGNATURE = /(?:connection\s+(?:reset|lost|closed)|econnreset|http2:\s*client\s+connection\s+lost|closed\s+mid-response|internalserverexception|server\s+unavailable|temporarily\s+unavailable|overload(?:ed)?|upstream|rpc error|cancell?ed by backend|gateway|service unavailable|internal server error|socket hang up|stream (?:error|ended))/i;
const CONNECTION_SIGNATURE = /econnrefused|enotfound|eai_again|etimedout|\bnetwork\b|\bsocket\b|timed?\s*out|\btimeout\b|\bdns\b|fetch failed/i;
const CONTEXT_SIGNATURE = /prompt is too long|context[_ ]length[_ ]exceeded|context window|maximum context length|too many tokens|input is too long|exceeds the context/i;

/**
 * Classify the error text of a failed turn. Order follows botmux: rate / usage limit first, then
 * auth, permission, invalid request (context overflow and too-small images have their own code),
 * cancellation, transient server / connection failures; anything else is unknown (retry offered
 * with a caveat, like botmux's `caveated`).
 */
export function classifyFailure(raw: string | undefined, now = new Date()): FailureInfo {
  const text = (raw ?? '').trim();
  const base = { raw: text };
  const limit = text ? detectUsageLimit(text, now) : undefined;
  if (limit) {
    const retryAtMs = limit.retryAtMs ?? parseProviderRetryAtMs(text, now.getTime());
    return {
      ...base,
      code: limit.kind === 'usage' ? 'provider_usage_limited' : 'provider_rate_limited',
      state: 'limited',
      retryable: false,
      ...(retryAtMs !== undefined ? { retryAtMs } : {}),
      ...(limit.retryLabel ? { retryLabel: limit.retryLabel } : {}),
    };
  }
  const { status, code } = apiErrorFields(text);
  const fail = (c: FailureCode, retryable: boolean | undefined): FailureInfo => {
    const retryAtMs = retryable ? parseProviderRetryAtMs(text, now.getTime()) : undefined;
    return { ...base, code: c, state: 'error', ...(retryable !== undefined ? { retryable } : {}), ...(retryAtMs !== undefined ? { retryAtMs } : {}) };
  };
  if (!text) return fail('unknown', undefined);
  if (code.includes('auth') || status === 401 || status === 407 || /invalid[_ -]?(?:api[_ -]?)?key|unauthorized|please run \/login|not logged in|oauth token (?:has )?expired/i.test(text)) {
    return fail('provider_authentication_failed', false);
  }
  if (code.includes('permission') || code.includes('authorization') || status === 403 || /\bforbidden\b/i.test(text)) return fail('provider_permission_denied', false);
  if (status === 413 || /payload too large|request entity too large|body too large|entity too large|request_too_large/i.test(text)) return fail('provider_payload_too_large', false);
  if (CONTEXT_SIGNATURE.test(text)) return fail('provider_context_overflow', false);
  if (code.includes('invalid') || code.includes('terms') || (typeof status === 'number' && status >= 400 && status <= 499) || /invalid_request|invalid request/i.test(text)) {
    if (/image data \d+ failed: Image dimensions are too small/i.test(text)) return fail('provider_image_too_small', false);
    return fail('provider_invalid_request', false);
  }
  if (code.includes('cancel')) return fail('provider_cancelled', false);
  if (/unexpected\s+eof/i.test(text)) return fail('provider_unexpected_eof', true);
  if (/server_overloaded|capacity/i.test(text) && !/rate/i.test(text)) return fail('provider_capacity', true);
  if (code === 'api' || code === 'overloaded' || code === 'server' || (typeof status === 'number' && status >= 500 && status <= 599) || SERVER_SIGNATURE.test(text)) {
    return fail('provider_server_error', true);
  }
  if (CONNECTION_SIGNATURE.test(text)) return fail('connection_failed', true);
  if (/\bexit(?:ed)?\b.*\(?(?:code\s*)?\d+\)?|\bCLI exited\b/i.test(text)) return fail('cli_exit', undefined);
  return fail('unknown', undefined);
}

// ─── how to offer retry (botmux src/services/turn-failure-notice.ts) ──────────

/** safe: nothing ran; caveated: may have half-run (offer, with a warning); none: retrying cannot help. */
export type TurnRetryOffer = 'safe' | 'caveated' | 'none';

/** Codes proving the input never reached the CLI (re-sending duplicates nothing). */
const PRE_EXECUTION_ERROR_CODES: ReadonlySet<string> = new Set(['write_input_threw']);

export function turnRetryOffer(f: Pick<FailureInfo, 'code' | 'retryable'> & { preExecution?: boolean }): TurnRetryOffer {
  if (f.retryable === false) return 'none';
  if (f.preExecution || PRE_EXECUTION_ERROR_CODES.has(f.code)) return 'safe';
  return 'caveated';
}

// ─── human reason (botmux recoveryCauseI18nKey) ───────────────────────────────

/** i18n key of the one-line human reason; codes are a closed set, so no provider text leaks into it. */
export function failureCauseKey(code: FailureCode): string {
  switch (code) {
    case 'provider_server_error':
      return 'turn.failure.cause.providerUnreachable';
    case 'provider_unexpected_eof':
      return 'turn.failure.cause.providerDisconnected';
    case 'provider_rate_limited':
      return 'turn.failure.cause.rateLimited';
    case 'provider_usage_limited':
      return 'turn.failure.cause.quota';
    case 'provider_authentication_failed':
    case 'provider_permission_denied':
      return 'turn.failure.cause.providerAuth';
    case 'provider_invalid_request':
      return 'turn.failure.cause.providerRejected';
    case 'provider_context_overflow':
      return 'turn.failure.cause.contextOverflow';
    case 'provider_image_too_small':
      return 'turn.failure.cause.imageTooSmall';
    case 'provider_capacity':
      return 'turn.failure.cause.capacity';
    case 'provider_payload_too_large':
      return 'turn.failure.cause.payloadTooLarge';
    case 'provider_cancelled':
      return 'turn.failure.cause.cancelled';
    case 'connection_failed':
      return 'turn.failure.cause.connection';
    case 'cli_exit':
      return 'turn.failure.cause.cliExit';
    default:
      return 'turn.failure.cause.unknown';
  }
}
