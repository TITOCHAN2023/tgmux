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
  /** Case-insensitive substring match on text, sender name, attachments. */
  query?: string;
  /** Most recent N after filtering (default 50, max 1000). */
  limit?: number;
}

/** Storage backend; a SQLite implementation could replace the JSONL one behind this. */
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
    (e.sessionId === undefined || typeof e.sessionId === 'string')
  );
}

/** Apply filters (except limit) to one event. */
export function matches(e: HistoryEvent, q: HistoryQuery): boolean {
  if (q.bot !== undefined && e.bot !== q.bot) return false;
  if (q.chatId !== undefined && e.chatId !== q.chatId) return false;
  if (q.threadId !== undefined && (e.threadId ?? 0) !== q.threadId) return false;
  if (q.sessionId !== undefined && e.sessionId !== q.sessionId) return false;
  if (q.since !== undefined && e.ts < q.since) return false;
  if (q.until !== undefined && e.ts >= q.until) return false;
  if (q.query) {
    const needle = q.query.toLowerCase();
    const hay = [e.text, e.sender.name, e.sender.username, ...(e.attachments ?? [])].filter(Boolean).join('\n').toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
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
