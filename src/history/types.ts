/** One stored chat message (inbound from a user or outbound from the bot). */
export interface HistoryEvent {
  /** Idempotency key, unique per message: `${bot}:${chatId}:${messageId}` (or a random suffix when there is no id). */
  key: string;
  /** Version of this message; edits carry a higher rev. Upserts keep the highest rev. */
  rev: number;
  /** Bot id (Telegram bot user id, or "console"). */
  bot: string;
  chatId: number;
  /** Forum topic id; 0 / absent = main chat. */
  threadId?: number;
  messageId?: number;
  direction: 'in' | 'out';
  sender: { id?: number; name?: string; username?: string; isBot?: boolean };
  /** Plain text (HTML stripped for outbound). */
  text: string;
  /** Local paths of downloaded files, or `telegram:<kind>:<name>` refs for files not downloaded. */
  attachments?: string[];
  /** Message time (ms since epoch). */
  ts: number;
  /** tgmux session id active in this chat/topic when the message was recorded. */
  sessionId?: string;
  /** Optional: which daemon recorded it (multi-machine hubs). */
  host?: string;
  /** The message this one quotes / replies to (Telegram reply_to_message). */
  replyTo?: ReplyRef;
}

/** A quoted message: its id plus a short excerpt so the record stands alone. */
export interface ReplyRef {
  messageId: number;
  /** First characters of the quoted text (or caption). */
  text?: string;
  /** Display name / @username of the quoted message's sender. */
  from?: string;
  /** Attachment refs of the quoted message (`telegram:<kind>:<name>` or local paths once downloaded). */
  attachments?: string[];
}

export interface HistoryQuery {
  bot?: string;
  /** Required for history reads; optional for search. */
  chatId?: number;
  /** undefined = any topic; 0 = main chat only. */
  threadId?: number;
  sessionId?: string;
  since?: number;
  until?: number;
  /**
   * Full-text search on text, sender name, attachments and the quoted excerpt: whitespace-separated
   * terms, all must occur (case-insensitive substring); "double quotes" keep a phrase together.
   */
  query?: string;
  /** Only messages that reply to this message id. */
  replyTo?: number;
  /** Only this message. */
  messageId?: number;
  /** Most recent N after filtering (default 50, max 1000). */
  limit?: number;
}

/**
 * Storage backend. The default (and only) implementation is JSONL with an on-disk
 * inverted index for full-text search (src/history/fts.ts); see docs in README for why
 * it is not SQLite.
 */
export interface HistoryBackend {
  append(events: HistoryEvent[]): Promise<{ accepted: number; duplicates: number }>;
  query(q: HistoryQuery): Promise<HistoryEvent[]>;
  close(): Promise<void>;
}

export const MAX_LIMIT = 1000;
export const DEFAULT_LIMIT = 50;

export function validateEvent(e: any): e is HistoryEvent {
  return (
    !!e &&
    typeof e === 'object' &&
    typeof e.key === 'string' &&
    e.key.length > 0 &&
    e.key.length <= 200 &&
    Number.isFinite(e.rev) &&
    typeof e.bot === 'string' &&
    /^[\w.-]{1,64}$/.test(e.bot) &&
    Number.isSafeInteger(e.chatId) &&
    (e.threadId === undefined || Number.isSafeInteger(e.threadId)) &&
    (e.messageId === undefined || Number.isSafeInteger(e.messageId)) &&
    (e.direction === 'in' || e.direction === 'out') &&
    typeof e.sender === 'object' &&
    e.sender !== null &&
    typeof e.text === 'string' &&
    e.text.length <= 100_000 &&
    (e.attachments === undefined || (Array.isArray(e.attachments) && e.attachments.every((a: unknown) => typeof a === 'string'))) &&
    Number.isFinite(e.ts) &&
    (e.sessionId === undefined || typeof e.sessionId === 'string') &&
    (e.replyTo === undefined || validReplyRef(e.replyTo))
  );
}

function validReplyRef(r: any): boolean {
  return (
    !!r &&
    typeof r === 'object' &&
    Number.isSafeInteger(r.messageId) &&
    (r.text === undefined || (typeof r.text === 'string' && r.text.length <= 2000)) &&
    (r.from === undefined || (typeof r.from === 'string' && r.from.length <= 200)) &&
    (r.attachments === undefined || (Array.isArray(r.attachments) && r.attachments.length <= 20 && r.attachments.every((a: unknown) => typeof a === 'string')))
  );
}

/** Search terms of a query: whitespace-separated words, "quoted phrases" kept whole; lowercased. */
export function parseTerms(q: string | undefined): string[] {
  if (!q) return [];
  const out: string[] = [];
  for (const m of q.matchAll(/"([^"]*)"|(\S+)/g)) {
    const t = (m[1] ?? m[2] ?? '').trim().toLowerCase();
    if (t) out.push(t);
  }
  return out;
}

/** The searchable text of an event (what full-text search and the index see). */
export function searchText(e: HistoryEvent): string {
  return [e.text, e.sender?.name, e.sender?.username, ...(e.attachments ?? []), e.replyTo?.text, e.replyTo?.from].filter(Boolean).join('\n').toLowerCase();
}

/** Apply filters (except limit) to one event. */
export function matches(e: HistoryEvent, q: HistoryQuery): boolean {
  if (q.bot !== undefined && e.bot !== q.bot) return false;
  if (q.chatId !== undefined && e.chatId !== q.chatId) return false;
  if (q.threadId !== undefined && (e.threadId ?? 0) !== q.threadId) return false;
  if (q.sessionId !== undefined && e.sessionId !== q.sessionId) return false;
  if (q.since !== undefined && e.ts < q.since) return false;
  if (q.until !== undefined && e.ts >= q.until) return false;
  if (q.replyTo !== undefined && e.replyTo?.messageId !== q.replyTo) return false;
  if (q.messageId !== undefined && e.messageId !== q.messageId) return false;
  const terms = parseTerms(q.query);
  if (terms.length) {
    const hay = searchText(e);
    if (!terms.every((t) => hay.includes(t))) return false;
  }
  return true;
}

/**
 * Which message an event is about, whoever recorded it. Every bot in a group records the messages it sees.
 * In supergroups (-100…) they carry the same id; in basic groups each bot counts for itself, so sender,
 * time and text have to do.
 */
export function messageIdentity(e: HistoryEvent): string {
  if (e.messageId !== undefined && e.chatId <= -1_000_000_000_000) return `${e.chatId}:${e.messageId}`;
  const who = e.sender.id ?? e.sender.name;
  if (e.direction === 'in' && e.chatId < 0 && who !== undefined) return `${e.chatId}:${who}:${e.ts}:${e.text}`;
  return e.key;
}

/** One event per message; `prefer` (a bot id) wins over what other bots recorded, then the newest text. */
export function uniqueMessages(events: HistoryEvent[], prefer?: string): HistoryEvent[] {
  const by = new Map<string, HistoryEvent>();
  for (const e of events) {
    const k = messageIdentity(e);
    const p = by.get(k);
    if (!p || (p.bot !== prefer && (e.bot === prefer || p.rev < e.rev))) by.set(k, e);
  }
  return [...by.values()];
}

export function clampLimit(n: number | undefined): number {
  if (!n || !Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

/** Sort by time and keep the newest `limit` (returned oldest first). */
export function tail(events: HistoryEvent[], limit: number | undefined): HistoryEvent[] {
  events.sort((a, b) => a.ts - b.ts || (a.messageId ?? 0) - (b.messageId ?? 0));
  return events.slice(-clampLimit(limit));
}
