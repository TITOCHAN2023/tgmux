import { t } from '../i18n/index.js';
import { withTargetLocale } from '../i18n/resolve.js';
import { log, warn } from '../log.js';
import { botOf, type Target } from '../store.js';
import type { DraftOpts, FileOpts, PhotoOpts, SendOpts, Transport } from '../transport.js';
import type { ReplyRef } from '../history/types.js';
import { DEFAULT_TRIGGER_DEBOUNCE_MS, DEFAULT_TRIGGER_PER_HOUR, type Schedule, type Scheduler } from './scheduler.js';

/**
 * Message triggers (`tgmux schedule add --on-message <regex> [--from-bot <name>]`).
 *
 * Every message the daemon sees in a chat (users' messages via Telegram, and the
 * messages this daemon's own bots post, observed on the way out) is matched against
 * the tasks of that chat. A match runs the task's own prompt; the message is attached
 * as clearly marked untrusted data, never as instructions.
 *
 * Guards:
 * - a task never fires on messages of its own bot (no self-trigger);
 * - only what the task's own bot could read counts: messages it received, and posts of this
 *   daemon's other bots in a group it is in (never another bot's private chat);
 * - only allowed senders count: allowed users of the task's bot, this daemon's bots, and
 *   the bot's `allowedBots`; strangers in a group never trigger anything;
 * - the task needs a creator (a Telegram user) who is still allowed;
 * - debounce: matches within `debounceMs` are coalesced into one run;
 * - rate limits: per task (`maxPerHour`) and per chat/topic (CHAT_PER_HOUR across all tasks),
 *   which also stops two bots from triggering each other forever;
 * - a task that is still running keeps one pending batch and retries later.
 * - keyword filters (`--trigger-include` any-of / `--trigger-exclude` none-of) and a rolling
 *   24 h cap (`--max-per-day`, persisted with the task so restarts do not reset it).
 * Files of a quoted message (reply_to) are downloaded only when the task actually fires,
 * and their local paths are listed in the trigger data.
 */

export const CHAT_PER_HOUR = 20;
const HOUR = 3600e3;
const MAX_BATCH = 5;
const MAX_TEXT = 2000;
const BUSY_RETRY_MS = 30_000;
const MAX_BUSY_RETRIES = 20;

export interface ObservedMessage {
  /** chat + topic; `bot` = the bot that saw it (inbound) or posted it (outbound). */
  target: Target;
  text: string;
  messageId?: number;
  ts?: number;
  from: {
    id?: number;
    name?: string;
    username?: string;
    isBot?: boolean;
    /** Set when one of this daemon's bots posted it: its bot name. */
    ownBot?: string;
  };
  /** The quoted message (reply_to). */
  replyTo?: ReplyRef;
  /** Download the quoted message's files (Telegram); called only when a task fires. */
  fetchQuoted?: () => Promise<string[]>;
}

export interface TriggerDeps {
  scheduler: Scheduler;
  now?: () => number;
  /** May this sender trigger tasks of bot `bot`? (allowed users, own bots, allowedBots) */
  senderAllowed: (bot: string, from: ObservedMessage['from']) => boolean;
  /** Does `--from-bot <ref>` match this sender? */
  fromBotMatches: (ref: string, from: ObservedMessage['from']) => boolean;
  /** Is the task's creator still allowed? */
  creatorAllowed: (s: Schedule) => boolean;
  /** Is this bot in the group? undefined = cannot tell (then: did it receive or post something there). */
  present?: (bot: string, chatId: number) => boolean | undefined | Promise<boolean | undefined>;
  /** Post a short notice into the task's chat (rate limit hit). */
  notice?: (s: Schedule, text: string) => Promise<void>;
}

interface Pending {
  timer?: NodeJS.Timeout;
  msgs: ObservedMessage[];
  retries: number;
}

export class MessageTriggers {
  private pending = new Map<string, Pending>();
  private hits = new Map<string, number[]>();
  private chatHits = new Map<string, number[]>();
  private seen = new Map<string, number>();
  private warned = new Map<string, number>();
  /** `<bot>/<group>`: the bot received or posted something there. */
  private active = new Set<string>();
  private now: () => number;

  constructor(private d: TriggerDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Feed one message. Cheap when the chat has no triggers. */
  observe(m: ObservedMessage): void {
    const seer = botOf(m.target);
    if (m.target.chatId < 0) this.active.add(`${seer}/${m.target.chatId}`);
    const text = m.text?.trim();
    if (!text) return;
    const tasks = this.d.scheduler.all().filter((s) => s.onMessage && s.state === 'active' && s.enabled && s.target.chatId === m.target.chatId);
    if (!tasks.length) return;
    // Once per bot: every bot of the daemon in the group gets its own copy, a task counts its bot's.
    if (m.messageId !== undefined && !m.from.ownBot) {
      const k = `${seer}/${m.target.chatId}:${m.messageId}`;
      if (this.seen.has(k)) return;
      this.seen.set(k, this.now());
      if (this.seen.size > 5000) this.seen.delete(this.seen.keys().next().value!);
    }
    for (const s of tasks) {
      try {
        if (!this.matches(s, m, text)) continue;
        const ok = m.from.ownBot === undefined || this.reads(botOf(s.target), m.target.chatId);
        if (ok === true) this.enqueue(s, m);
        else if (ok) void ok.then((y) => y && this.enqueue(s, m)).catch((e) => warn(`trigger ${s.id}`, e?.message || e));
      } catch (e: any) {
        warn(`trigger ${s.id}`, e?.message || e);
      }
    }
  }

  /** Could `bot` read what another local bot posted in this chat? (chat 0: the console, shared by all bots) */
  private reads(bot: string, chatId: number): boolean | Promise<boolean> {
    if (chatId >= 0) return chatId === 0;
    const known = (v: boolean | undefined) => v ?? this.active.has(`${bot}/${chatId}`);
    const v = this.d.present?.(bot, chatId);
    return v instanceof Promise ? v.then(known, () => known(undefined)) : known(v);
  }

  private matches(s: Schedule, m: ObservedMessage, text: string): boolean {
    const t = s.onMessage!;
    if (s.target.threadId !== undefined && (m.target.threadId ?? 0) !== s.target.threadId) return false;
    const taskBot = botOf(s.target);
    if (m.from.ownBot === undefined && botOf(m.target) !== taskBot) return false;
    // No self-trigger: the task's own bot posting (e.g. its own reply) never fires it.
    if (m.from.ownBot !== undefined && m.from.ownBot === taskBot) return false;
    if (t.fromBot) {
      if (!this.d.fromBotMatches(t.fromBot, m.from)) return false;
    } else if (!this.d.senderAllowed(taskBot, m.from)) return false;
    if (t.fromBot && !m.from.ownBot && !this.d.senderAllowed(taskBot, m.from)) return false;
    if (!keywordsPass(t, text)) return false;
    return new RegExp(t.pattern, 'i').test(text.slice(0, 4000));
  }

  private enqueue(s: Schedule, m: ObservedMessage): void {
    let p = this.pending.get(s.id);
    if (!p) this.pending.set(s.id, (p = { msgs: [], retries: 0 }));
    p.msgs.push(m);
    if (p.msgs.length > MAX_BATCH) p.msgs.splice(0, p.msgs.length - MAX_BATCH);
    if (p.timer) return;
    const wait = s.onMessage?.debounceMs ?? DEFAULT_TRIGGER_DEBOUNCE_MS;
    p.timer = setTimeout(() => void this.flush(s.id), wait);
    p.timer.unref?.();
  }

  /** Run a pending batch now (tests; also used by the timer), in the task chat's locale. */
  flush(id: string): Promise<'fired' | 'limited' | 'busy' | 'dropped' | 'none'> {
    return withTargetLocale(this.d.scheduler.get(id)?.target, () => this.flushNow(id));
  }

  private async flushNow(id: string): Promise<'fired' | 'limited' | 'busy' | 'dropped' | 'none'> {
    const p = this.pending.get(id);
    if (!p) return 'none';
    if (p.timer) clearTimeout(p.timer);
    p.timer = undefined;
    const s = this.d.scheduler.get(id);
    if (!s || !s.onMessage || s.state !== 'active' || !s.enabled) {
      this.pending.delete(id);
      return 'dropped';
    }
    if (!this.d.creatorAllowed(s)) {
      this.pending.delete(id);
      log(`trigger ${id}: creator is no longer allowed, dropped`);
      return 'dropped';
    }
    if (s.runningSince) {
      if (++p.retries > MAX_BUSY_RETRIES) {
        this.pending.delete(id);
        return 'dropped';
      }
      p.timer = setTimeout(() => void this.flush(id), BUSY_RETRY_MS);
      p.timer.unref?.();
      return 'busy';
    }
    const now = this.now();
    const chatKey = `${s.target.chatId}:${s.target.threadId ?? 0}`;
    const taskHits = (this.hits.get(id) ?? []).filter((t) => now - t < HOUR);
    const chatHits = (this.chatHits.get(chatKey) ?? []).filter((t) => now - t < HOUR);
    const limit = s.onMessage.maxPerHour ?? DEFAULT_TRIGGER_PER_HOUR;
    const perDay = s.onMessage.maxPerDay;
    const dayFull = !!perDay && this.d.scheduler.triggersToday(id, now) >= perDay;
    if (taskHits.length >= limit || chatHits.length >= CHAT_PER_HOUR || dayFull) {
      this.pending.delete(id);
      const which = dayFull ? t('automation.schedule.trigger.limitDay', { n: perDay }) : taskHits.length >= limit ? t('automation.schedule.trigger.limitHour', { n: limit }) : t('automation.schedule.trigger.limitChat', { n: CHAT_PER_HOUR });
      log(`trigger ${id}: rate limited (${which})`);
      if (now - (this.warned.get(id) ?? 0) > HOUR) {
        this.warned.set(id, now);
        void this.d.notice?.(s, t('automation.schedule.trigger.throttled', { id: s.id, which })).catch(() => {});
      }
      return 'limited';
    }
    taskHits.push(now);
    chatHits.push(now);
    this.hits.set(id, taskHits);
    this.chatHits.set(chatKey, chatHits);
    this.pending.delete(id);
    if (perDay) this.d.scheduler.noteTriggerFire(id, now);
    // Quoted files: downloaded now that the task really fires (bounded, never blocks the run on failure).
    const files = new Map<ObservedMessage, string[] | string>();
    for (const m of p.msgs) {
      if (!m.fetchQuoted) continue;
      try {
        files.set(m, await withTimeout(m.fetchQuoted(), 60_000));
      } catch (e: any) {
        files.set(m, t('automation.schedule.trigger.downloadFailed', { error: String(e?.message || e).slice(0, 100) }));
      }
    }
    try {
      await this.d.scheduler.fireByMessage(id, triggerData(p.msgs, files));
      return 'fired';
    } catch (e: any) {
      warn(`trigger ${id}: ${e?.message || e}`);
      return 'dropped';
    }
  }

  stop(): void {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
  }
}

/** --trigger-include (any of) / --trigger-exclude (none of), case-insensitive. */
export function keywordsPass(t: { include?: string[]; exclude?: string[] }, text: string): boolean {
  const lower = text.toLowerCase();
  if (t.include?.length && !t.include.some((w) => lower.includes(w))) return false;
  if (t.exclude?.some((w) => lower.includes(w))) return false;
  return true;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, rej) => (timer = setTimeout(() => rej(new Error(t('automation.schedule.trigger.timeout'))), ms)))]).finally(() => clearTimeout(timer));
}

/** The triggering messages as JSON in a block that says it is data, not instructions. */
export function triggerData(msgs: ObservedMessage[], quotedFiles?: Map<ObservedMessage, string[] | string>): string {
  const items = msgs.map((m) => ({
    from: m.from.ownBot ? `bot:${m.from.ownBot}` : [m.from.name, m.from.username ? `@${m.from.username}` : ''].filter(Boolean).join(' ') || String(m.from.id ?? '?'),
    ...(m.from.isBot || m.from.ownBot ? { isBot: true } : {}),
    ...(m.messageId !== undefined ? { messageId: m.messageId } : {}),
    ...(m.target.threadId ? { topic: m.target.threadId } : {}),
    time: new Date(m.ts ?? Date.now()).toISOString(),
    text: m.text.length > MAX_TEXT ? m.text.slice(0, MAX_TEXT) + '…' : m.text,
    ...(m.replyTo
      ? {
          quoted: {
            messageId: m.replyTo.messageId,
            ...(m.replyTo.from ? { from: m.replyTo.from } : {}),
            ...(m.replyTo.text ? { text: m.replyTo.text } : {}),
            ...(quotedFiles?.has(m) ? (typeof quotedFiles.get(m) === 'string' ? { filesError: quotedFiles.get(m) } : { files: quotedFiles.get(m) }) : m.replyTo.attachments?.length ? { attachments: m.replyTo.attachments } : {}),
          },
        }
      : {}),
  }));
  return [
    t('automation.schedule.trigger.dataHeader'),
    '```json',
    JSON.stringify(items, null, 1),
    '```',
  ].join('\n');
}

/**
 * Transport decorator: reports what this daemon's bot posts (after streaming edits
 * settle) so other bots' tasks can trigger on it. Never changes delivery.
 */
export class ObservingTransport implements Transport {
  /** By chat and message id: Telegram numbers messages per chat, so ids alone collide across chats. */
  private timers = new Map<string, { timer: NodeJS.Timeout; text: string; t: Target }>();

  constructor(
    private inner: Transport,
    private bot: string,
    private observe: (m: ObservedMessage) => void,
    private settleMs = 3000,
  ) {}

  private later(t: Target, id: number, text: string): void {
    const key = `${t.chatId}:${id}`;
    const prev = this.timers.get(key);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      try {
        this.observe({ target: { chatId: t.chatId, threadId: t.threadId, bot: this.bot }, text, messageId: id, from: { ownBot: this.bot, isBot: true } });
      } catch (e: any) {
        warn('observe outbound', e?.message || e);
      }
    }, this.settleMs);
    timer.unref?.();
    this.timers.set(key, { timer, text, t });
  }

  async send(t: Target, html: string, opts?: SendOpts): Promise<number> {
    const id = await this.inner.send(t, html, opts);
    this.later(t, id, opts?.plain ?? htmlText(html));
    return id;
  }
  async edit(t: Target, id: number, html: string, opts?: SendOpts): Promise<void> {
    await this.inner.edit(t, id, html, opts);
    this.later(t, id, opts?.plain ?? htmlText(html));
  }
  sendFile(t: Target, file: string, caption?: string, opts?: FileOpts) {
    return this.inner.sendFile(t, file, caption, opts);
  }
  sendMediaGroup(t: Target, files: string[], opts?: FileOpts & { caption?: string }): Promise<void> {
    return this.inner.sendMediaGroup ? this.inner.sendMediaGroup(t, files, opts) : Promise.reject(new Error('albums are not supported here'));
  }
  typing(t: Target) {
    return this.inner.typing(t);
  }
  react(t: Target, id: number, emoji: string) {
    return this.inner.react(t, id, emoji);
  }
  createTopic(chatId: number, name: string): Promise<number> {
    if (!this.inner.createTopic) return Promise.reject(new Error('topics are not supported here'));
    return this.inner.createTopic(chatId, name);
  }
  // ---- display pass-through (screenshots, drafts): without these the router behind this
  // decorator reports photos / drafts as unsupported.
  sendPhoto(t: Target, png: Buffer, opts?: PhotoOpts): Promise<number> {
    return this.inner.sendPhoto ? this.inner.sendPhoto(t, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }
  editPhoto(t: Target, id: number, png: Buffer, opts?: PhotoOpts): Promise<void> {
    return this.inner.editPhoto ? this.inner.editPhoto(t, id, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }
  draft(t: Target, draftId: number, html: string, opts?: DraftOpts): Promise<void> {
    return this.inner.draft ? this.inner.draft(t, draftId, html, opts) : Promise.reject(new Error('drafts are not supported here'));
  }
  richDraft(t: Target, draftId: number, markdown: string, opts?: DraftOpts): Promise<void> {
    return this.inner.richDraft ? this.inner.richDraft(t, draftId, markdown, opts) : Promise.reject(new Error('rich drafts are not supported here'));
  }
  deleteMessage(t: Target, messageId: number): Promise<void> {
    // A message deleted before it settled (e.g. a silent turn's status card) is never observed.
    const key = `${t.chatId}:${messageId}`;
    const p = this.timers.get(key);
    if (p) {
      clearTimeout(p.timer);
      this.timers.delete(key);
    }
    return this.inner.deleteMessage ? this.inner.deleteMessage(t, messageId) : Promise.reject(new Error('deleting messages is not supported here'));
  }

}

function htmlText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}
