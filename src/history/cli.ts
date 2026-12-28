import { audit } from '../audit.js';
import { timingSafeEqualStr } from '../secure-fs.js';
import type { SessionRec } from '../store.js';
import { clampLimit, MAX_LIMIT, tail, uniqueMessages, type HistoryBackend, type HistoryEvent, type HistoryQuery } from './types.js';
import { t } from '../i18n/index.js';

export type HistoryScope = 'session' | 'topic' | 'chat';

export interface HistoryArgs {
  scope: HistoryScope;
  limit?: number;
  since?: number;
  until?: number;
  query?: string;
  replyTo?: number;
  messageId?: number;
  json: boolean;
}

export const HISTORY_USAGE =
  'tgmux history [--scope session|topic|chat] [--limit N] [--since T] [--until T] [--query text] [--reply-to MSG_ID] [--msg MSG_ID] [--json]\n' +
  '  T: ISO time (2026-12-14T09:00) or relative (30m, 2h, 7d)\n' +
  '  --query: full-text search; every word must occur (case-insensitive, CJK ok), "quoted phrase" stays together\n' +
  '  --reply-to: only messages that quote/reply to that message id\n' +
  '  --msg: only the message with that id';

/** ISO date/time or a relative duration ago ("90s", "30m", "2h", "7d"). */
export function parseTime(s: string, now = Date.now()): number {
  const rel = s.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/i);
  if (rel) {
    const mult = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3, w: 604800e3 }[rel[2].toLowerCase() as 's'];
    return now - Number(rel[1]) * mult;
  }
  if (/^\d{10,13}$/.test(s)) return s.length === 10 ? Number(s) * 1000 : Number(s);
  const t = Date.parse(s);
  if (!Number.isFinite(t)) throw new Error(`bad time: ${s}`);
  return t;
}

export function parseHistoryArgs(argv: string[], now = Date.now()): HistoryArgs {
  const a: HistoryArgs = { scope: 'topic', json: false };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag !== '--json' && seen.has(flag)) throw new Error(`duplicate ${flag}`);
    seen.add(flag);
    switch (flag) {
      case '--scope': {
        const v = val();
        if (v === 'thread') a.scope = 'topic'; // botmux spelling
        else if (v === 'session' || v === 'topic' || v === 'chat') a.scope = v;
        else throw new Error(`--scope must be session, topic or chat`);
        break;
      }
      case '--limit':
      case '-n': {
        const n = Number(val());
        if (!Number.isInteger(n) || n <= 0) throw new Error('--limit must be a positive integer');
        a.limit = clampLimit(n);
        break;
      }
      case '--since':
        a.since = parseTime(val(), now);
        break;
      case '--until':
        a.until = parseTime(val(), now);
        break;
      case '--query':
      case '-q':
        a.query = val();
        break;
      case '--reply-to': {
        const n = Number(val());
        if (!Number.isSafeInteger(n) || n <= 0) throw new Error('--reply-to must be a message id');
        a.replyTo = n;
        break;
      }
      case '--msg': {
        const n = Number(val());
        if (!Number.isSafeInteger(n) || n <= 0) throw new Error('--msg must be a message id');
        a.messageId = n;
        break;
      }
      case '--json':
        a.json = true;
        break;
      default:
        throw new Error(`unknown option ${flag}\n${HISTORY_USAGE}`);
    }
  }
  return a;
}

/** Build the query for a session. The chat/topic always come from the session record, never from the caller. */
export function scopedQuery(rec: SessionRec, bot: string | undefined, a: Omit<HistoryArgs, 'json'>): HistoryQuery {
  const q: HistoryQuery = { bot, chatId: rec.target.chatId, since: a.since, until: a.until, query: a.query, limit: a.limit, ...(a.replyTo ? { replyTo: a.replyTo } : {}), ...(a.messageId ? { messageId: a.messageId } : {}) };
  if (a.scope === 'topic' || a.scope === 'session') q.threadId = rec.target.threadId ?? 0;
  if (a.scope === 'session') q.sessionId = rec.id;
  return q;
}

export interface HistoryIpcReq {
  op: 'history';
  session: string;
  secret: string;
  turn?: string;
  scope?: HistoryScope;
  limit?: number;
  since?: number;
  until?: number;
  query?: string;
  replyTo?: number;
  messageId?: number;
}

/** Daemon side of `tgmux history`: authenticate the session, then read only its own chat/topic. */
export async function handleHistoryIpc(
  req: HistoryIpcReq,
  deps: { getSession: (id: string) => SessionRec | undefined; history?: HistoryBackend; bot?: string; /** Daemon auth (secret or turn token); default: secret only. */ auth?: (req: HistoryIpcReq) => SessionRec; /** Group chats: also read what the other bots there recorded (this daemon's and, through the hub, other machines'). */ shared?: (rec: SessionRec) => boolean },
): Promise<HistoryEvent[]> {
  let rec: SessionRec | undefined;
  if (deps.auth) rec = deps.auth(req);
  else {
    rec = typeof req.session === 'string' ? deps.getSession(req.session) : undefined;
    if (!rec || typeof req.secret !== 'string' || !timingSafeEqualStr(rec.secret, req.secret)) {
      audit('ipc.auth_failed', { op: 'history', session: String(req.session).slice(0, 64) });
      throw new Error('unknown session or bad secret');
    }
  }
  if (!deps.history) throw new Error('history is disabled in config (history.enabled = false)');
  const scope: HistoryScope = req.scope === 'session' || req.scope === 'chat' ? req.scope : 'topic';
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const q = scopedQuery(rec, deps.bot, {
    scope,
    limit: clampLimit(num(req.limit)),
    since: num(req.since),
    until: num(req.until),
    query: typeof req.query === 'string' ? req.query.slice(0, 500) : undefined,
    replyTo: Number.isSafeInteger(req.replyTo) && req.replyTo! > 0 ? req.replyTo : undefined,
    messageId: Number.isSafeInteger(req.messageId) && req.messageId! > 0 ? req.messageId : undefined,
  });
  audit('history.read', { session: rec.id, scope, chatId: rec.target.chatId, threadId: rec.target.threadId ?? 0 });
  if (scope !== 'session' && rec.target.chatId < 0 && deps.shared?.(rec)) {
    // Several records of one message count once, so ask for more than the limit.
    const all = await deps.history.query({ ...q, bot: undefined, limit: Math.min(MAX_LIMIT, clampLimit(q.limit) * 4) });
    return tail(uniqueMessages(all, deps.bot), q.limit);
  }
  return deps.history.query(q);
}

function fmtTime(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function formatEvents(events: HistoryEvent[]): string {
  if (!events.length) return t('integrations.history.none');
  return events
    .map((e) => {
      const who = e.direction === 'out' ? (e.sender.name ? `bot ${e.sender.name}` : 'bot') : e.sender.name || (e.sender.username ? '@' + e.sender.username : `user ${e.sender.id ?? '?'}`);
      const att = e.attachments?.length ? `\n  ${t('integrations.history.attachments', { files: e.attachments.join(', ') })}` : '';
      const quote = e.replyTo
        ? `\n  ${t('integrations.history.replyTo', { id: e.replyTo.messageId })}${e.replyTo.from ? t('integrations.history.replyFrom', { from: e.replyTo.from }) : ''}${e.replyTo.text ? t('integrations.history.replyText', { text: e.replyTo.text.replace(/\s+/g, ' ').slice(0, 120) }) : ''}${e.replyTo.attachments?.length ? t('integrations.history.replyAttachments', { n: e.replyTo.attachments.length }) : ''}`
        : '';
      const topic = e.threadId ? ` #${e.threadId}` : '';
      return `[${fmtTime(e.ts)}${topic}] ${who}${e.messageId ? ` (msg ${e.messageId})` : ''}: ${e.text}${quote}${att}`;
    })
    .join('\n');
}
