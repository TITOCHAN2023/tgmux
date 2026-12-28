import { messageIdentity, type HistoryEvent, type HistoryQuery } from './history/types.js';
import { wallOf } from './schedule/cron.js';
import { botOf, keyOf, type Target } from './store.js';
import { t } from './i18n/index.js';

/**
 * Group context sharing (botmux parity). Every bot records the group messages it can see
 * (history), even when it was not addressed. When a bot is next addressed in a group
 * chat/topic, its prompt is prefixed with a compact digest of what it missed since its
 * last turn there: messages from people and from the other bots of this daemon, oldest
 * first, with attribution, bounded by count and characters. Its own messages are never
 * included.
 *
 * Telegram privacy mode: with privacy mode on (the BotFather default) a bot in a group only
 * receives commands, @mentions and replies to it, so its own history lacks the rest. The
 * digest also reads what the daemon's other bots recorded, which helps when at least one of
 * them can read all messages (privacy mode off, or a group admin).
 *
 * Edits and deletions: an edited message is recorded again with a higher revision, so the
 * digest shows the edited text. The Bot API sends no update when a message is deleted in a
 * group or private chat (only for business connections), so a deleted message stays in the
 * digest until it ages out; tgmux cannot detect deletions.
 */

export interface GroupContextConfig {
  /** Default true. */
  enabled?: boolean;
  /** Most messages in one digest (default 20, max 200). */
  maxMessages?: number;
  /** Most characters in one digest (default 4000, max 24000). */
  maxChars?: number;
}

export interface GroupContextBot {
  /** Bot name (config). */
  name: string;
  /** Bot id as used in history records. */
  historyId: string;
  username?: string;
}

export interface GroupContextDeps {
  cfg?: GroupContextConfig;
  query: (q: HistoryQuery & { bot: string }) => Promise<HistoryEvent[]>;
  bots: () => GroupContextBot[];
  /** Bots of other machines whose records the hub lets us read. */
  others?: () => Promise<GroupContextBot[]>;
  tz: string;
  now?: () => number;
  /** Chat-level override (`/context-sharing on|off`); undefined = config default. */
  enabledFor?: (t: Target) => boolean | undefined;
}

const MAX_ONE = 600;
const LOOKBACK_MS = 7 * 86400e3;
/** Records may arrive this much after the message was sent. */
const OVERLAP_MS = 15_000;

export function groupContextSettings(cfg?: GroupContextConfig): Required<GroupContextConfig> {
  const clamp = (v: unknown, def: number, lo: number, hi: number) => (Number.isFinite(v) ? Math.min(Math.max(Math.floor(v as number), lo), hi) : def);
  return { enabled: cfg?.enabled !== false, maxMessages: clamp(cfg?.maxMessages, 20, 1, 200), maxChars: clamp(cfg?.maxChars, 4000, 200, 24000) };
}

export class GroupContext {
  /** Per chat/topic: when the bot last took a turn, and which recent messages it was already shown. */
  private last = new Map<string, number>();
  private shown = new Map<string, Set<string>>();
  private now: () => number;
  readonly settings: Required<GroupContextConfig>;

  constructor(private d: GroupContextDeps) {
    this.now = d.now ?? Date.now;
    this.settings = groupContextSettings(d.cfg);
  }

  /** The bot took a turn in this chat/topic: later digests start from here. */
  seen(t: Target): void {
    this.last.set(keyOf(t), this.now());
  }

  /** Digest of messages the bot of `m.target` missed, or undefined. Never throws on empty history. */
  async digest(m: { target: Target; messageId?: number }): Promise<string | undefined> {
    const tgt = m.target;
    if (!(this.d.enabledFor?.(tgt) ?? this.settings.enabled)) return undefined;
    if (tgt.chatId >= 0) return undefined; // private chats have nothing to miss
    const self = botOf(tgt);
    const own = this.d.bots();
    const me = own.find((b) => b.name === self);
    if (!me) return undefined;
    const far = (await this.d.others?.().catch(() => [])) ?? [];
    const bots = [...own, ...far.filter((b) => !own.some((o) => o.historyId === b.historyId))];
    const thread = tgt.threadId ?? 0;
    const floor = this.now() - LOOKBACK_MS;
    const lists = await Promise.all(bots.map((b) => this.d.query({ bot: b.historyId, chatId: tgt.chatId, threadId: thread, since: floor, limit: 300 }).catch(() => [] as HistoryEvent[])));
    const mine = lists[bots.indexOf(me)];
    // Since the last turn: in memory, else the bot's last message there (after a restart).
    let since = this.last.get(keyOf(tgt));
    if (since === undefined) {
      const lastOut = mine.filter((e) => e.direction === 'out').pop();
      since = lastOut?.ts ?? floor;
    }
    const peers = new Map(bots.map((b) => [b.historyId, b]));
    // Telegram times are whole seconds and records arrive a little later (from another machine: later
    // still), so look a bit further back and skip what was shown before.
    const from = since === floor ? floor : since - (this.last.has(keyOf(tgt)) ? OVERLAP_MS : 0);
    const shown = this.shown.get(keyOf(tgt)) ?? new Set<string>();
    if (m.messageId !== undefined) shown.add(tgt.chatId <= -1_000_000_000_000 ? `${tgt.chatId}:${m.messageId}` : `${me.historyId}:${tgt.chatId}:${m.messageId}`);
    // The message being answered, also as the other bots recorded it.
    for (const e of mine) if (m.messageId !== undefined && e.messageId === m.messageId && e.direction === 'in') shown.add(messageIdentity(e));
    const seenMsg = new Set<string>();
    const picked: { e: HistoryEvent; label: string }[] = [];
    lists.forEach((events, i) => {
      const owner = bots[i];
      for (const e of events) {
        if (e.ts <= from || (m.messageId !== undefined && e.messageId === m.messageId && e.direction === 'in')) continue;
        if (e.direction === 'out' && owner === me) continue; // never its own messages
        const text = e.text.trim();
        if (!text && !e.attachments?.length) continue;
        if (e.direction === 'in' && /^\/\w/.test(text)) continue; // commands are noise
        if (e.direction === 'in') {
          // The same message recorded by several bots.
          const k = messageIdentity(e);
          if (seenMsg.has(k) || shown.has(k) || shown.has(e.key)) continue;
          seenMsg.add(k);
          picked.push({ e, label: personLabel(e) });
        } else {
          if (shown.has(e.key)) continue;
          seenMsg.add(e.key);
          const p = peers.get(e.bot) ?? owner;
          picked.push({ e, label: t('core.groupContext.botLabel', { name: p.username ? '@' + p.username : p.name }) });
        }
      }
    });
    for (const k of seenMsg) shown.add(k);
    while (shown.size > 1000) shown.delete(shown.values().next().value!);
    this.shown.set(keyOf(tgt), shown);
    if (!picked.length) return undefined;
    picked.sort((a, b) => a.e.ts - b.e.ts || (a.e.messageId ?? 0) - (b.e.messageId ?? 0));
    return this.render(picked);
  }

  private render(all: { e: HistoryEvent; label: string }[]): string {
    const { maxMessages, maxChars } = this.settings;
    const lines = all.slice(-maxMessages).map(({ e, label }) => {
      let text = e.text.replace(/\s+/g, ' ').trim();
      if (text.length > MAX_ONE) text = text.slice(0, MAX_ONE) + '…';
      const files = e.attachments?.length ? t('core.groupContext.attachments', { n: e.attachments.length }) : '';
      return t('core.groupContext.line', { time: hhmm(e.ts, this.d.tz), label, text, files });
    });
    // Drop the oldest lines until it fits.
    let total = lines.reduce((n, l) => n + l.length + 1, 0);
    while (lines.length > 1 && total > maxChars) total -= lines.shift()!.length + 1;
    if (lines.length === 1 && lines[0].length > maxChars) lines[0] = lines[0].slice(0, maxChars) + '…';
    const omitted = all.length - lines.length;
    return [
      t('core.groupContext.header', { n: all.length, omitted: omitted ? t('core.groupContext.omitted', { n: omitted }) : '' }),
      ...lines,
      t('core.groupContext.footer'),
    ].join('\n');
  }
}

function personLabel(e: HistoryEvent): string {
  const n = e.sender.name || (e.sender.id !== undefined ? `user ${e.sender.id}` : t('core.groupContext.someone'));
  return `${n}${e.sender.username ? ` (@${e.sender.username})` : ''}${e.sender.isBot ? t('core.groupContext.isBot') : ''}`;
}

function hhmm(ms: number, tz: string): string {
  const w = wallOf(ms, tz);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(w.mo)}/${p(w.d)} ${p(w.h)}:${p(w.mi)}`;
}
