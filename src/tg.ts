import fs from 'node:fs';
import { keepPolling } from './polling.js';
import { loopbackHint } from './dashboard/public-url.js';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { autoRetry } from '@grammyjs/auto-retry';
import { Bot, GrammyError, InlineKeyboard, InputFile, type Context, type Transformer } from 'grammy';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { accessEvents, adminCommand, adminsFor, allowedFor } from './admin.js';
import { ownList } from './access/opts.js';
import { audit } from './audit.js';
import type { Config } from './config.js';
import { paths } from './config.js';
import { log, warn } from './log.js';
import { Manager, UserError } from './manager.js';
import { handlePairMessage, PairLimiter } from './pairing.js';
import { escapeHtml } from './render.js';
import { isRichUnsupported, richState } from './rich.js';
import { botOf, type Target } from './store.js';
import type { ReplyRef } from './history/types.js';
import type { DraftOpts, FileOpts, PhotoOpts, SendOpts, Transport } from './transport.js';
import type { CommandMeta, RouteMessage } from './group/types.js';
import type { ChatCmdCtx, ChatTgHooks, UserRef, Verdict } from './chatcmd/types.js';
// ---- events (src/events.ts) / integrations (src/hooks/telegram.ts, src/voice/)
import { onMyChatMember } from './hooks/telegram.js';
import { getDefaultLocale, localeInfo, SUPPORTED_LOCALES, t, withLocale, type Locale } from './i18n/index.js';
import { rememberLanguageCode } from './i18n/resolve.js';
import { batchMarkdown, InboundCoalescer } from './inbound.js'; // ---- chatcore

const MAX_DOWNLOAD = 20 * 1024 * 1024; // Bot API getFile limit

type TgMessage = NonNullable<Context['message']>;

/** Per-call limit for Telegram API calls once the daemon is shutting down. */
export const SHUTDOWN_API_TIMEOUT_MS = 3000;
let shutdownApiMs = 0;

/**
 * The daemon is shutting down: from now on every Telegram API call (card flushes, bot.stop's last
 * getUpdates, retries included) gives up after `ms`, so a slow Telegram / proxy cannot hold the
 * exit past the service manager's kill timeout. `0` lifts the bound (tests).
 */
export function boundTelegramCalls(ms = SHUTDOWN_API_TIMEOUT_MS): void {
  shutdownApiMs = ms;
}

/** grammY transformer: bounds calls while shutting down (installed outermost, so auto-retry waits count). */
export const shutdownTimeout: Transformer = (prev, method, payload, signal) => {
  const ms = shutdownApiMs;
  if (!ms) return prev(method, payload, signal);
  const limit = AbortSignal.timeout(ms);
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error(`telegram ${method}: no answer within ${ms} ms during shutdown`)), ms);
    timer.unref?.();
  });
  // grammY types its signal with the abort-controller polyfill; at runtime it is Node's AbortSignal.
  const sig = (signal ? AbortSignal.any([signal as unknown as AbortSignal, limit]) : limit) as unknown as typeof signal;
  return Promise.race([prev(method, payload, sig), expired]).finally(() => clearTimeout(timer));
};

export function proxyAgent(): HttpsProxyAgent<string> | undefined {
  const p = process.env.TGMUX_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY;
  return p && /^https?:/.test(p) ? new HttpsProxyAgent(p) : undefined;
}

function keyboard(opts?: SendOpts): InlineKeyboard | undefined {
  if (!opts?.buttons) return undefined;
  const kb = new InlineKeyboard();
  opts.buttons.forEach((row, i) => {
    if (i) kb.row();
    for (const b of row) kb.text(b.text, b.data);
  });
  return kb;
}

function draftFlags(o?: DraftOpts): { can_stop?: boolean; keep_on_stop?: boolean } {
  return { ...(o?.canStop ? { can_stop: true } : {}), ...(o?.keepOnStop ? { keep_on_stop: true } : {}) };
}

function isParseError(e: unknown): boolean {
  return e instanceof GrammyError && /can't parse entities|unsupported start tag|can't find end/i.test(e.description);
}

/** ---- chatcore: sent as a photo (album-capable) rather than a document. */
export function isPhotoFile(file: string): boolean {
  try {
    return /\.(png|jpe?g|webp)$/i.test(file) && fs.statSync(file).size < 10 * 1024 * 1024;
  } catch {
    return false;
  }
}

function isNotModified(e: unknown): boolean {
  return e instanceof GrammyError && /message is not modified/i.test(e.description);
}

export class TelegramTransport implements Transport {
  constructor(private bot: Bot) {}

  private thread(t: Target) {
    return t.threadId ? { message_thread_id: t.threadId } : {};
  }

  async send(t: Target, html: string, opts?: SendOpts): Promise<number> {
    if (opts?.rich) return this.sendRich(t, html, opts);
    const base = {
      ...this.thread(t),
      reply_markup: keyboard(opts),
      link_preview_options: { is_disabled: true },
      ...(opts?.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
    };
    try {
      const m = await this.bot.api.sendMessage(t.chatId, html, { ...base, parse_mode: 'HTML' });
      return m.message_id;
    } catch (e) {
      if (!isParseError(e)) throw e;
      const m = await this.bot.api.sendMessage(t.chatId, opts?.plain ?? html.replace(/<[^>]+>/g, ''), base);
      return m.message_id;
    }
  }

  async edit(t: Target, id: number, html: string, opts?: SendOpts): Promise<void> {
    if (opts?.rich) return this.editRich(t, id, html, opts);
    const base = { reply_markup: keyboard(opts), link_preview_options: { is_disabled: true } };
    try {
      await this.bot.api.editMessageText(t.chatId, id, html, { ...base, parse_mode: 'HTML' });
    } catch (e) {
      if (isNotModified(e)) return;
      if (!isParseError(e)) throw e;
      await this.bot.api
        .editMessageText(t.chatId, id, opts?.plain ?? html.replace(/<[^>]+>/g, ''), base)
        .catch((e2) => {
          if (!isNotModified(e2)) throw e2;
        });
    }
  }

  async sendFile(t: Target, file: string, caption?: string, opts?: FileOpts): Promise<void> {
    const extra = {
      ...this.thread(t),
      ...(caption ? { caption: caption.slice(0, 1024), ...(opts?.html ? { parse_mode: 'HTML' as const } : {}) } : {}),
      ...(opts?.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
    };
    const go = async (x: typeof extra) => {
      const input = new InputFile(fs.createReadStream(file), path.basename(file));
      if (isPhotoFile(file)) await this.bot.api.sendPhoto(t.chatId, input, x);
      else await this.bot.api.sendDocument(t.chatId, input, x);
    };
    try {
      await go(extra);
    } catch (e) {
      // ---- chatcore: an HTML caption Telegram cannot parse goes out as plain text
      if (!opts?.html || !isParseError(e)) throw e;
      await go({ ...extra, caption: caption!.replace(/<[^>]+>/g, '').slice(0, 1024), parse_mode: undefined } as typeof extra);
    }
  }

  /** ---- chatcore: images of one answer as an album (2–10 per call). */
  async sendMediaGroup(t: Target, files: string[], opts?: FileOpts & { caption?: string }): Promise<void> {
    const media = files.slice(0, 10).map((f, i) => ({
      type: 'photo' as const,
      media: new InputFile(fs.createReadStream(f), path.basename(f)),
      ...(i === 0 && opts?.caption ? { caption: opts.caption.slice(0, 1024), parse_mode: 'HTML' as const } : {}),
    }));
    await this.bot.api.sendMediaGroup(t.chatId, media, {
      ...this.thread(t),
      ...(opts?.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
    });
  }

  async typing(t: Target): Promise<void> {
    await this.bot.api.sendChatAction(t.chatId, 'typing', this.thread(t));
  }

  async react(t: Target, id: number, emoji: string): Promise<void> {
    await this.bot.api.setMessageReaction(t.chatId, id, [{ type: 'emoji', emoji: emoji as any }]);
  }

  /** /fork: works in forum supergroups (bot needs "manage topics") and private chats with topics; throws elsewhere. */
  async createTopic(chatId: number, name: string): Promise<number> {
    const t = await this.bot.api.createForumTopic(chatId, name.slice(0, 128));
    return t.message_thread_id;
  }

  // ---- display (src/display.ts)
  async sendPhoto(t: Target, png: Buffer, opts?: PhotoOpts): Promise<number> {
    const m = await this.bot.api.sendPhoto(t.chatId, new InputFile(png, 'screen.png'), {
      ...this.thread(t),
      reply_markup: keyboard(opts),
      ...(opts?.caption ? { caption: opts.caption.slice(0, 1000), parse_mode: 'HTML' as const } : {}),
    });
    return m.message_id;
  }

  async editPhoto(t: Target, id: number, png: Buffer, opts?: PhotoOpts): Promise<void> {
    try {
      await this.bot.api.editMessageMedia(
        t.chatId,
        id,
        { type: 'photo', media: new InputFile(png, 'screen.png'), ...(opts?.caption ? { caption: opts.caption.slice(0, 1000), parse_mode: 'HTML' as const } : {}) },
        { reply_markup: keyboard(opts) },
      );
    } catch (e) {
      if (!isNotModified(e)) throw e;
    }
  }

  async draft(t: Target, draftId: number, html: string, opts?: DraftOpts): Promise<void> {
    await this.bot.api.sendMessageDraft(t.chatId, draftId, html, { ...this.thread(t), ...(html ? { parse_mode: 'HTML' as const } : {}), ...draftFlags(opts) });
  }

  async deleteMessage(t: Target, id: number): Promise<void> {
    await this.bot.api.deleteMessage(t.chatId, id);
  }

  // ---- Bot API 10.1 rich messages (src/rich.ts)
  private rich<T>(fn: () => Promise<T>): Promise<T> {
    return fn().catch((e) => {
      if (isRichUnsupported(e)) richState.unsupported = true;
      throw e;
    });
  }

  private async sendRich(t: Target, markdown: string, opts?: SendOpts): Promise<number> {
    const m = await this.rich(() =>
      this.bot.api.sendRichMessage(t.chatId, { markdown }, {
        ...this.thread(t),
        reply_markup: keyboard(opts),
        ...(opts?.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
      }),
    );
    return m.message_id;
  }

  private async editRich(t: Target, id: number, markdown: string, opts?: SendOpts): Promise<void> {
    try {
      await this.rich(() => this.bot.api.editMessageText(t.chatId, id, { markdown }, { reply_markup: keyboard(opts) }));
    } catch (e) {
      if (!isNotModified(e)) throw e;
    }
  }

  async richDraft(t: Target, draftId: number, markdown: string, opts?: DraftOpts): Promise<void> {
    // Not through this.rich(): a refused rich *draft* (private-chat only method) says nothing about rich messages.
    await this.bot.api.sendRichMessageDraft(t.chatId, draftId, { markdown }, { ...this.thread(t), ...draftFlags(opts) });
  }
}

/** Where a message belongs: the chat, plus the topic if it was posted inside one. */
function targetOf(msg: Context['message'], bot?: string): Target | undefined {
  if (!msg) return undefined;
  const threadId = msg.is_topic_message ? msg.message_thread_id : undefined;
  return { chatId: msg.chat.id, threadId, ...(bot ? { bot } : {}) };
}

/** Optional integration points (history recording etc.); all fields optional. */
export interface TelegramHooks {
  /** Another process polls this bot (409); polling is retried. */
  onPollConflict?: () => void;
  /** A group became a supergroup: its chat id changed. */
  onChatMoved?: (from: number, to: number) => void;
  /** Wrap the Telegram transport (e.g. a history-recording decorator). */
  wrapTransport?: (tx: Transport) => Transport;
  /** Every user message the bot sees from an allowed user, plus unaddressed group messages (ambient context). */
  onInbound?: (m: {
    target: Target;
    messageId: number;
    from: { id: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean };
    text: string;
    attachments?: string[];
    ts: number;
    // ---- data (src/history, src/schedule/triggers.ts)
    /** The quoted message (reply_to), if any. */
    replyTo?: ReplyRef;
    /** Downloads the quoted message's files (lazy: only message triggers that fire call it). */
    fetchQuoted?: () => Promise<string[]>;
    /** Set for edited_message updates: a newer revision of an already recorded message. */
    editedAt?: number;
  }) => void;
  /** Inline-button callbacks by data prefix (`<prefix>:...`), e.g. schedule claim; return the toast text. */
  callbacks?: Record<string, (data: string, userId: number) => Promise<string>>;
  /** Bot and chat of whatever a button acts on: clients can send any button data, so it is checked. */
  buttonOwner?: (data: string) => { bot: string; chatId: number } | undefined;
  // ---- multi-bot / automation (src/bots.ts, src/schedule/)
  /** Which configured bot this is; its allowedUsers override the global list. */
  bot?: { name: string; allowedUsers?: number[]; allowedBots?: number[]; ownIds?: () => Set<number> };
  /** Extra slash commands handled outside the Manager (e.g. /schedule); return HTML ('' = already replied / nothing to say). */
  commands?: Record<string, (target: Target, arg: string, userId: number, meta?: CommandMeta) => Promise<string>>;
  // ---- /g group creation (src/group/)
  /** Extra "is this message for me" rule (a /g topic or real group: every message goes to the session). */
  addressed?: (target: Target, rawText: string, from?: { id: number; is_bot?: boolean }) => boolean;
  /** Called before a non-command message reaches the Manager; true = consumed (private reply modes). Must not block. */
  route?: (m: RouteMessage) => boolean;
  /** An operator created a forum topic by hand (before `chat.topicCreated`). */
  topicCreated?: (target: Target, name: string, userId: number) => Promise<void>;
  /** An operator closed / reopened a forum topic. Must not block. */
  topicState?: (target: Target, state: 'closed' | 'reopened') => void;
  /** Called after login with the bot's identity and a membership probe. */
  onReady?: (info: {
    id: number;
    username: string;
    canPost: (chatId: number) => Promise<boolean | undefined>;
    /** getMe can_read_all_group_messages: false = privacy mode on (groups: only commands, mentions, replies). */
    canReadAll?: boolean;
    /** Is the bot an admin of the chat (admins see every message even with privacy mode on)? */
    isAdmin?: (chatId: number) => Promise<boolean | undefined>;
    /** Raw Bot API (grammY) for features outside the Transport, e.g. /g topics (src/group/). */
    api?: Bot['api'];
  }) => void;
  /** false: the caller restores and shuts down the shared Manager itself (several bots). */
  lifecycle?: boolean;
  // ---- chat features (src/chatcmd/): guests, mention mode, oncall, roles, pickers, feedback ...
  chat?: ChatTgHooks;
  // ---- extensions (src/plugins/): extra menu entries (plugin slash commands), re-sent when they change
  menuExtra?: () => MenuCommand[];
  watchMenu?: (changed: () => void) => () => void;
  // ---- integrations (src/voice/index.ts)
  /** Voice / audio messages: speech to text. `text` goes in front of the prompt; `error` is replied and the message dropped. */
  transcribe?: (m: { target: Target; files: string[]; kind: 'voice' | 'audio'; messageId: number }) => Promise<{ text?: string; error?: string }>;
}

/** tgmux's own commands (Manager + /admin + /term); anything else unknown goes to the CLI. */
const MANAGER_COMMANDS = new Set(['start', 'help', 'new', 'stop', 'status', 'cd', 'mode', 'cli', 'agent', 'attach', 'term', 'close', 'screenshot', 'shot', 'display', 'sessions', 'resume', 'retry', 'rename', 'restart', 'fork', 'forklist', 'cot', 'usage', 'admin']);

/** Users @-mentioned in a message (entities), and whether someone other than `me` is. */
function mentionsOf(msg: NonNullable<Context['message']>, me: { id: number; username?: string }): { users: UserRef[]; others: boolean } {
  const text = msg.text ?? msg.caption ?? '';
  const ents = msg.entities ?? msg.caption_entities ?? [];
  const users: UserRef[] = [];
  let others = false;
  for (const e of ents) {
    if (e.type === 'mention') {
      const u = text.slice(e.offset + 1, e.offset + e.length);
      if (u.toLowerCase() !== (me.username ?? '').toLowerCase()) {
        others = true;
        users.push({ username: u });
      }
    } else if (e.type === 'text_mention' && e.user) {
      if (e.user.id !== me.id) {
        others = true;
        users.push({ id: e.user.id, username: e.user.username, name: [e.user.first_name, e.user.last_name].filter(Boolean).join(' ') });
      }
    }
  }
  return { users, others };
}

/**
 * The message this one quotes. In forum topics every message implicitly "replies" to the
 * topic's service message; that is not a quote.
 */
export function quotedRef(msg: NonNullable<Context['message']>): ReplyRef | undefined {
  const r = msg.reply_to_message;
  if (!r || r.forum_topic_created || (msg.is_topic_message && r.message_id === msg.message_thread_id)) return undefined;
  const text = (msg.quote?.text ?? r.text ?? r.caption ?? '').slice(0, 500);
  const from = r.from ? [r.from.first_name, r.from.last_name].filter(Boolean).join(' ') || (r.from.username ? `@${r.from.username}` : String(r.from.id)) : undefined;
  const files = fileRefs(r as NonNullable<Context['message']>);
  return { messageId: r.message_id, ...(text ? { text } : {}), ...(from ? { from } : {}), ...(files.length ? { attachments: files } : {}) };
}

/** One line in front of the prompt: which message the user quoted. */
export function quotePrefix(r: ReplyRef, ownMessage: boolean): string {
  const excerpt = r.text ? t('chat.tg.quote.excerpt', { text: r.text.replace(/\s+/g, ' ').slice(0, ownMessage ? 120 : 300), more: r.text.length > (ownMessage ? 120 : 300) ? '…' : '' }) : '';
  const files = r.attachments?.length ? t('chat.tg.quote.files') : '';
  const who = ownMessage ? t('chat.tg.quote.own') : r.from ? t('chat.tg.quote.from', { from: r.from }) : '';
  return t('chat.tg.quote.line', { id: r.messageId, who, excerpt, files });
}

/** /g: what command hooks get to know about the message (src/group/types.ts). */
function commandMeta(msg: NonNullable<Context['message']>, raw: string): CommandMeta {
  const r = msg.reply_to_message;
  // In forums every topic message "replies" to the topic's first message; that is not a quote.
  const quoted = r && !(msg.is_topic_message && r.message_id === msg.message_thread_id) && !r.forum_topic_created ? r : undefined;
  const from = msg.from;
  return {
    messageId: msg.message_id,
    chatType: msg.chat.type,
    isForum: msg.chat.type === 'supergroup' ? !!msg.chat.is_forum : undefined,
    chatTitle: 'title' in msg.chat ? msg.chat.title : undefined,
    rawText: raw,
    fromName: from ? [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username : undefined,
    hasMedia: fileRefs(msg).length > 0,
    ...(quoted ? { replyTo: { messageId: quoted.message_id, text: quoted.text ?? quoted.caption, hasMedia: fileRefs(quoted as any).length > 0, fromBot: !!quoted.from?.is_bot } } : {}),
  };
}

/** Attachment refs for messages whose files were not downloaded. */
function fileRefs(msg: NonNullable<Context['message']>): string[] {
  const out: string[] = [];
  if (msg.photo?.length) out.push('telegram:photo');
  if (msg.document) out.push(`telegram:document:${msg.document.file_name ?? ''}`);
  if (msg.video) out.push('telegram:video');
  if (msg.audio) out.push(`telegram:audio:${msg.audio.file_name ?? ''}`);
  if (msg.voice) out.push('telegram:voice');
  if (msg.sticker) out.push(`telegram:sticker:${msg.sticker.emoji ?? ''}`);
  return out;
}

export async function runTelegram(cfg: Config, token: string, makeManager: (tx: Transport) => Manager, hooks: TelegramHooks = {}): Promise<() => Promise<void>> {
  const agent = proxyAgent();
  // TGMUX_TELEGRAM_API: a local Bot API server (or a fake one in tests) instead of api.telegram.org.
  const apiRoot = process.env.TGMUX_TELEGRAM_API?.replace(/\/+$/, '') || undefined;
  const bot = new Bot(token, { client: { apiRoot, baseFetchConfig: agent ? { agent, compress: true } : { compress: true } } });
  bot.api.config.use(autoRetry({ maxRetryAttempts: 3, maxDelaySeconds: 30 }));
  bot.api.config.use(shutdownTimeout);
  const rawTx = new TelegramTransport(bot);
  const tx = hooks.wrapTransport ? hooks.wrapTransport(rawTx) : rawTx;
  const manager = makeManager(tx);

  await bot.init();
  const me = bot.botInfo;
  log(`telegram: logged in as @${me.username}`);
  hooks.onReady?.({
    id: me.id,
    username: me.username ?? '',
    canPost: async (chatId) => {
      try {
        await bot.api.getChat(chatId);
        return true;
      } catch (e) {
        return e instanceof GrammyError && (e.error_code === 400 || e.error_code === 403) ? false : undefined;
      }
    },
    canReadAll: me.can_read_all_group_messages,
    isAdmin: async (chatId) => {
      try {
        const m = await bot.api.getChatMember(chatId, me.id);
        return m.status === 'administrator' || m.status === 'creator';
      } catch {
        return undefined;
      }
    },
    api: bot.api,
  });
  // Read live from the config on every check: a user paired through any bot of this daemon (global
  // list) is allowed on every bot without a non-empty list of its own; /admin revoke applies at once.
  // The bot's entry in the live config (pairing / /admin edit it), else the options it was started with.
  const users = (): number[] => (cfg.bots?.some((b) => String(b.name).toLowerCase() === String(hooks.bot?.name).toLowerCase()) || !ownList(hooks.bot?.allowedUsers) ? allowedFor(cfg, hooks.bot?.name) : hooks.bot!.allowedUsers!);
  const allowed = { has: (uid: number) => users().includes(uid) };
  const allowedBots = new Set(hooks.bot?.allowedBots ?? []);
  if (!users().length) warn('allowedUsers is empty: every message will be refused. Run `tgmux pair` and DM the bot /pair <code>.');
  const pairLimiter = new PairLimiter();

  const mentionRe = new RegExp(`@${me.username}\\b`, 'gi');

  const addressed = (msg: TgMessage, text: string, target: Target): boolean => {
    if (msg.chat.type === 'private') return true;
    if (text.startsWith('/')) return true;
    if (mentionRe.test(text)) return true;
    mentionRe.lastIndex = 0;
    if (msg.reply_to_message?.from?.id === me.id) return true;
    if (hooks.addressed?.(target, text, msg.from)) return true; // /g: the whole topic / group is one session
    // Inside a forum topic that already has a session, every message continues it.
    return !!target.threadId && manager.hasSession(target);
  };

  // i18n: every update runs in its chat's locale (/lang, bot / global config, language_code when "auto").
  bot.use((ctx, next) => {
    const chatId = ctx.chat?.id ?? ctx.from?.id;
    if (chatId === undefined) return next();
    const code = ctx.from?.is_bot ? undefined : ctx.from?.language_code;
    rememberLanguageCode(chatId, hooks.bot?.name, code);
    const loc = typeof manager.localeFor === 'function' ? manager.localeFor({ chatId, ...(hooks.bot?.name ? { bot: hooks.bot.name } : {}) }, code) : getDefaultLocale();
    return withLocale(loc, next);
  });

  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data;
    const owner = hooks.buttonOwner?.(data);
    if (owner && (owner.bot !== botOf({ chatId: 0, bot: hooks.bot?.name }) || (!allowed.has(ctx.from.id) && !/^g[cr]:/.test(data) && owner.chatId !== ctx.callbackQuery.message?.chat.id))) {
      audit('button.refused', { bot: hooks.bot?.name, owner: owner.bot, userId: ctx.from.id, kind: data.split(':')[0] });
      return ctx.answerCallbackQuery({ text: t('chat.tg.unauthorized') });
    }
    // ---- chat features: guests may press some buttons (feedback, send buttons, questions); grant cards check operate themselves.
    const ch = hooks.chat;
    if (ch) {
      const operator = allowed.has(ctx.from.id);
      const m = ctx.callbackQuery.message;
      const prefix = data.split(':')[0];
      const tgt: Target = { chatId: m?.chat.id ?? ctx.from.id, ...(m && 'is_topic_message' in m && m.is_topic_message ? { threadId: m.message_thread_id } : {}), ...(hooks.bot?.name ? { bot: hooks.bot.name } : {}) };
      if (!operator && ch.blocked(tgt, ctx.from.id, false)) return ctx.answerCallbackQuery({ text: t('chat.tg.unauthorized') });
      if (!operator && !(ch.guestCallback(prefix) && ch.talk(tgt, ctx.from.id, false).ok) && prefix !== 'gc' && prefix !== 'gr') return ctx.answerCallbackQuery({ text: t('chat.tg.unauthorized') });
      try {
        const r = await ch.callback(data, {
          bot: hooks.bot?.name ?? '',
          userId: ctx.from.id,
          operator,
          chatId: m?.chat.id,
          threadId: tgt.threadId,
          messageId: m?.message_id,
          keyboard: (m as any)?.reply_markup?.inline_keyboard,
        });
        if (r) {
          if (r.keyboard && m) await ctx.editMessageReplyMarkup({ reply_markup: { inline_keyboard: r.keyboard as any } }).catch(() => {});
          return ctx.answerCallbackQuery({ text: r.toast.slice(0, 190) });
        }
      } catch (e: any) {
        return ctx.answerCallbackQuery({ text: t('chat.tg.error', { msg: e?.message || e }).slice(0, 190) });
      }
      if (!operator && !['sb', 'aq'].includes(prefix)) return ctx.answerCallbackQuery({ text: t('chat.tg.unauthorized') });
    } else if (!allowed.has(ctx.from.id)) return ctx.answerCallbackQuery({ text: t('chat.tg.unauthorized') });
    const cb = hooks.callbacks?.[data.split(':')[0]];
    if (cb) return ctx.answerCallbackQuery({ text: (await cb(data, ctx.from.id).catch((e) => t('chat.tg.error', { msg: e?.message || e }))).slice(0, 190) });
    // display: 🖥 runs the /term flow (the writable link only ever goes to a private chat).
    if (data.startsWith('term:')) {
      const target = manager.sessionTarget(data.slice(5));
      if (!target) return ctx.answerCallbackQuery({ text: t('chat.tg.sessionClosed') });
      await ctx.answerCallbackQuery({ text: t('chat.tg.termGenerating') });
      await sendTermLink(bot, tx, manager, target, ctx.from.id);
      return;
    }
    return ctx.answerCallbackQuery({ text: await manager.onButton(data, ctx.from.id, [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || ctx.from.username) });
  });

  // ---- chatcore: albums and bursts of forwards become one turn (src/inbound.ts)
  const coalescer = new InboundCoalescer<TgMessage>((items) => {
    const primary = items.find((m) => !m.forward_origin && (m.text ?? m.caption)) ?? items.find((m) => m.caption) ?? items[0];
    void withLocale(localeOfMsg(primary), () => onIncoming(primary, items)).catch((e) => warn('telegram handler error', e?.message || e));
  });
  const localeOfMsg = (m: TgMessage): Locale => {
    const code = m.from?.is_bot ? undefined : m.from?.language_code;
    return typeof manager.localeFor === 'function' ? manager.localeFor({ chatId: m.chat.id, ...(hooks.bot?.name ? { bot: hooks.bot.name } : {}) }, code) : getDefaultLocale();
  };
  /** ---- chatcore: message ids that started or joined a turn (an edit may trigger the rest once; botmux triggered-message-store). */
  const triggered = new BoundedIds();

  bot.on('message', async (ctx) => {
    const msg = ctx.message;
    // Sent in the old group as well as (migrate_from_chat_id) in the new one; either is enough.
    if (msg.migrate_to_chat_id) return hooks.onChatMoved?.(msg.chat.id, msg.migrate_to_chat_id);
    if (msg.migrate_from_chat_id) return hooks.onChatMoved?.(msg.migrate_from_chat_id, msg.chat.id);
    if (!msg.from || (msg.from.is_bot && (hooks.bot?.ownIds?.().has(msg.from.id) || !allowedBots.has(msg.from.id)))) return;
    if (!(typeof msg.text === 'string' && msg.text.startsWith('/')) && coalescer.offer(msg)) return;
    await onIncoming(msg);
  });

  /** One message (or a merged album / forward burst: `batch`, primary included) from a user. */
  async function onIncoming(msg: TgMessage, batch?: TgMessage[]): Promise<void> {
    const target = targetOf(msg, hooks.bot?.name);
    if (!target || !msg.from) return;
    // An admin menu that waited for this private chat to exist ("chat not found") is set now.
    if (msg.chat.type === 'private' && !msg.from.is_bot) void menus.seen(msg.from.id).catch(() => {});
    // Bots of this daemon hand off in-process; other bots only if listed (Bot API 10.0 bot-to-bot).
    if (msg.from.is_bot && (hooks.bot?.ownIds?.().has(msg.from.id) || !allowedBots.has(msg.from.id))) return;
    const items = batch && batch.length > 1 ? batch : [msg];
    const raw = msg.text ?? msg.caption ?? '';
    // ---- chat features: blocked users are dropped silently; who is who for /grant @username
    const ch = hooks.chat;
    const isOperator = allowed.has(msg.from.id) || (msg.from.is_bot && allowedBots.has(msg.from.id));
    if (ch) {
      ch.observe(msg.from);
      if (ch.blocked(target, msg.from.id, isOperator)) return;
    }
    if (target.threadId && (msg.forum_topic_closed || msg.forum_topic_reopened)) {
      if (isOperator) hooks.topicState?.(target, msg.forum_topic_closed ? 'closed' : 'reopened');
      return;
    }
    if (msg.forum_topic_created && target.threadId) {
      if (isOperator) await hooks.topicCreated?.(target, msg.forum_topic_created.name, msg.from.id).catch((e) => warn('topic adopt', e?.message));
      if (ch) {
        await ch.topicCreated(target, msg.forum_topic_created.name, msg.from.id, isOperator).catch((e) => warn('topic created', e?.message));
        return;
      }
    }
    // ---- data: quoted message (reply_to), recorded and offered to triggers / the prompt
    const replyTo = quotedRef(msg);
    const fetchQuoted = replyTo?.attachments?.length
      ? () =>
          downloadAttachments(bot, token, msg.reply_to_message as any, agent).then((r) => {
            if (!r.files.length && r.failed.length) throw new Error(r.failed.map((f) => f.reason).join('; '));
            return r.files;
          })
      : undefined;
    const record = (attachments?: string[]) => {
      try {
        hooks.onInbound?.({ target, messageId: msg.message_id, from: msg.from!, text: raw, attachments, ts: msg.date * 1000, replyTo, fetchQuoted });
      } catch (e: any) {
        warn('record inbound', e?.message);
      }
    };
    const mentioned = ch ? mentionsOf(msg, { id: me.id, username: me.username }) : undefined;
    let isAddressed = addressed(msg, raw, target);
    mentionRe.lastIndex = 0;
    // ---- chatcore: spoken to directly (private chat, @bot, reply to the bot): a no-reply turn keeps its card
    const direct = msg.chat.type === 'private' || new RegExp(`@${me.username}\\b`, 'i').test(raw) || msg.reply_to_message?.from?.id === me.id;
    // chat features: mention mode (always / topic / never / ambient), 1-person groups without @.
    let explicit = isAddressed;
    if (ch && msg.chat.type !== 'private') {
      const continues = !!target.threadId && manager.hasSession(target);
      const strict = raw.startsWith('/') || new RegExp(`@${me.username}\\b`, 'i').test(raw) || msg.reply_to_message?.from?.id === me.id || !!hooks.addressed?.(target, raw, msg.from);
      explicit = strict;
      isAddressed = strict || (await ch.implicit(target, { continues, mentionsOthers: !!mentioned?.others, chatType: msg.chat.type }));
    }
    if (!isAddressed) {
      // Ambient group context (only visible with privacy mode off); never strangers' DMs.
      if (msg.chat.type !== 'private') record(fileRefs(msg));
      return;
    }

    // chat features: guests (grants, oncall, p2pOpen) may talk; unauthorised @ in a group opens a request card.
    let verdict: Verdict = { ok: isOperator, operator: isOperator, via: isOperator ? 'operator' : undefined };
    if (ch && isOperator && msg.chat.type !== 'private') ch.talk(target, msg.from.id, true); // defaultOncall: a user of the bot speaks here
    if (ch && !isOperator) {
      verdict = ch.talk(target, msg.from.id, false);
      if (!verdict.ok) {
        if (msg.chat.type !== 'private') {
          record(fileRefs(msg));
          if (!explicit) return; // implicit (no @): stay quiet
          audit('user.refused', { userId: msg.from.id, username: msg.from.username, chatId: msg.chat.id, chatType: msg.chat.type });
          const out = await ch.request({ target, userId: msg.from.id, name: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' '), username: msg.from.username, messageId: msg.message_id, text: raw.replace(mentionRe, '').trim(), chatType: msg.chat.type }).catch((e) => void warn('grant request', e?.message));
          mentionRe.lastIndex = 0;
          if (out) await tx.send(target, out, { replyTo: msg.message_id }).catch(() => {});
          return;
        }
        // Private chats: pairing first (below); otherwise maybe a request to the admins.
      }
    }

    if (!verdict.ok && !allowed.has(msg.from.id) && !(msg.from.is_bot && allowedBots.has(msg.from.id))) {
      const pair = msg.chat.type === 'private' ? handlePairMessage(raw, msg.from.id, pairLimiter, Date.now(), hooks.bot?.name) : undefined;
      if (pair) {
        log(`pairing attempt by user ${msg.from.id}: ${pair.paired ? 'ok' : 'refused'}`);
        audit('pairing.attempt', { userId: msg.from.id, username: msg.from.username, ok: pair.paired });
        if (pair.paired) {
          // Mirror config.json live: the global list every bot without its own list reads, or this
          // bot's own non-empty list (pairing.ts wrote it to the same place).
          const users = allowedFor(cfg, hooks.bot?.name);
          if (!users.includes(msg.from.id)) users.push(msg.from.id);
          // pairing.ts made the first paired user an admin in config.json; mirror it live.
          const admins = adminsFor(cfg, hooks.bot?.name);
          if (!admins.length) {
            admins.push(msg.from.id);
            accessEvents.emit('admins');
          }
        }
        await bot.api.sendMessage(msg.chat.id, pair.reply);
        return;
      }
      log(`refused user ${msg.from.id} in chat ${msg.chat.id}`);
      audit('user.refused', { userId: msg.from.id, username: msg.from.username, chatId: msg.chat.id, chatType: msg.chat.type });
      if (msg.chat.type === 'private') {
        // chat features: grantRequestToOwnerDm sends the admins a request card.
        const req = ch ? await ch.request({ target, userId: msg.from.id, name: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' '), username: msg.from.username, messageId: msg.message_id, text: raw, chatType: msg.chat.type }).catch(() => '') : '';
        await bot.api.sendMessage(msg.chat.id, req ? t('chat.tg.refused.withRequest', { req: req.replace(/<[^>]+>/g, ''), id: msg.from.id }) : t('chat.tg.refused.plain', { id: msg.from.id }));
      }
      return;
    }

    let text = raw.replace(mentionRe, '').trim();
    let cmd = text.match(/^\/([a-z_]+)(?:@\w+)?\s*([\s\S]*)$/i);
    // data: `/context-sharing` style names map to the `context_sharing` hook when one exists
    // (Telegram command entities stop at "-"); otherwise unchanged (group's `reply` + "-mode").
    const hy = text.match(/^\/([a-z_]+(?:-[a-z_]+)+)(?:@\w+)?\s*([\s\S]*)$/i);
    if (hy && hooks.commands?.[hy[1].toLowerCase().replace(/-/g, '_')]) cmd = [hy[0], hy[1].replace(/-/g, '_'), hy[2]] as unknown as RegExpMatchArray;
    // ---- chat features: /mention-mode etc., guards for guests, multi-line command cascades
    if (ch) {
      if (hy && ch.has(hy[1].toLowerCase().replace(/-/g, '_'))) cmd = [hy[0], hy[1].replace(/-/g, '_'), hy[2]] as unknown as RegExpMatchArray;
      const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
      if (cmd && verdict.operator && lines.length > 1 && lines.every((l) => /^\/[a-z_][\w-]*/i.test(l))) {
        record(fileRefs(msg));
        void (async () => {
          for (const line of lines.slice(0, 10)) {
            const m = line.match(/^\/([a-z_][\w-]*)(?:@\w+)?\s*([\s\S]*)$/i)!;
            const name = m[1].toLowerCase().replace(/-/g, '_');
            const c: ChatCmdCtx = { userId: msg.from!.id, operator: true, verdict, chatType: msg.chat.type, messageId: msg.message_id, mentions: [] };
            let out: string | undefined;
            if (ch.has(name)) out = await ch.command(target, name, m[2].trim(), c);
            else if (hooks.commands?.[name]) out = await hooks.commands[name](target, m[2].trim(), msg.from!.id, commandMeta(msg, line));
            else out = await manager.command(target, name, m[2].trim(), { id: msg.from!.id }).catch((e) => escapeHtml(e?.message || String(e)));
            if (out) await tx.send(target, out).catch(() => {});
            if (out === undefined) {
              const refused = ch.passthrough(target, m[1].toLowerCase(), verdict);
              if (refused) {
                await tx.send(target, refused).catch(() => {});
                continue;
              }
              await manager.onMessage({ target, text: line, fromId: msg.from!.id }).catch((e) => warn('cascade', e?.message));
              await ch.waitIdle(target);
            }
          }
        })().catch((e) => warn('cascade', e?.message));
        return;
      }
      if (cmd) {
        const name = cmd[1].toLowerCase();
        const known = MANAGER_COMMANDS.has(name) || !!hooks.commands?.[name] || ch.has(name);
        if (!verdict.operator) {
          const refused = known ? ch.guard(target, name, cmd[2], verdict, true, msg.from.id) : ch.guard(target, name, cmd[2], verdict, false, msg.from.id) ?? ch.passthrough(target, name, verdict);
          if (refused) {
            record(fileRefs(msg));
            await tx.send(target, refused, { replyTo: msg.message_id });
            return;
          }
        }
        if (ch.has(name)) {
          record(fileRefs(msg));
          const r = msg.reply_to_message;
          const quoted = r && !(msg.is_topic_message && r.message_id === msg.message_thread_id) && !r.forum_topic_created && r.from && r.from.id !== me.id ? r.from : undefined;
          const c: ChatCmdCtx = {
            userId: msg.from.id,
            operator: verdict.operator,
            verdict,
            chatType: msg.chat.type,
            isForum: msg.chat.type === 'supergroup' ? !!msg.chat.is_forum : undefined,
            messageId: msg.message_id,
            fromName: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' '),
            username: msg.from.username,
            mentions: mentioned?.users ?? [],
            ...(quoted ? { replyUser: { id: quoted.id, username: quoted.username, name: [quoted.first_name, quoted.last_name].filter(Boolean).join(' ') } } : {}),
          };
          const out = await ch.command(target, name, cmd[2].trim(), c).catch((e) => escapeHtml(t('chat.tg.error', { msg: e?.message || e })));
          if (out) await tx.send(target, out);
          return;
        }
      }
    }
    if (cmd?.[1].toLowerCase() === 'term') {
      await sendTermLink(bot, tx, manager, target, msg.from.id);
      return;
    }
    if (cmd?.[1].toLowerCase() === 'admin') {
      record(fileRefs(msg));
      const out = await adminCommand(
        {
          cfg,
          sessions: () => manager.listSessions(),
          closeById: (id) => manager.closeById(id, t('chat.tg.adminKillReason')),
          dm: async (uid, html) => {
            await bot.api.sendMessage(uid, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
          },
        },
        { userId: msg.from.id, target, isPrivate: msg.chat.type === 'private', bot: hooks.bot?.name },
        cmd[2],
      ).catch((e) => escapeHtml(t('chat.tg.error', { msg: e?.message || e })));
      await tx.send(target, out);
      return;
    }
    const extra = cmd ? hooks.commands?.[cmd[1].toLowerCase()] : undefined;
    if (extra) {
      record(fileRefs(msg));
      const out = await extra(target, cmd![2].trim(), msg.from.id, commandMeta(msg, raw)).catch((e) => escapeHtml(t('chat.tg.error', { msg: e?.message || e })));
      if (out) await tx.send(target, out); // '' = the command already posted what it had to say
      return;
    }
    if (cmd) {
      record(fileRefs(msg));
      try {
        const out = await manager.command(target, cmd[1].toLowerCase(), cmd[2].trim(), { id: msg.from.id, name: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') || msg.from.username });
        if (out) await tx.send(target, out); // '' = the manager already replied
        if (out !== undefined || ['stop'].includes(cmd[1].toLowerCase())) return;
      } catch (e: any) {
        await tx.send(target, escapeHtml(e instanceof UserError ? e.message : t('chat.tg.error', { msg: e?.message || e })));
        return;
      }
      // Unknown command: pass through to Claude as-is (e.g. its own slash commands in tmux mode).
      // The whole name (`/add-dir`, `/plugin:cmd`), which the command pattern above cuts at the first "-" or ":".
      const refused = ch?.passthrough(target, (text.match(/^\/([\w:-]+)/)?.[1] ?? cmd[1]).toLowerCase(), verdict);
      if (refused) {
        await tx.send(target, refused);
        return;
      }
    }

    // ---- chatcore: the prompt keeps hidden URLs, mentions and code (entities), forward origins and
    // what file-less messages (location, contact, poll …) stand for; an album / burst is one prompt.
    if (!cmd) text = batchMarkdown(items).replace(mentionRe, '').trim();
    mentionRe.lastIndex = 0;
    let attachments: string[] = [];
    const failed: { name: string; reason: string }[] = [];
    for (const it of items) {
      const r = await downloadAttachments(bot, token, it, agent);
      attachments.push(...r.files);
      failed.push(...r.failed);
    }
    // data: files of the quoted message come along ("what is in this picture?" as a reply).
    if (fetchQuoted) {
      const r = await fetchQuoted().catch((e: any): string[] => (failed.push({ name: t('turn.inbound.quotedFiles'), reason: e?.message || String(e) }), []));
      attachments.push(...r);
    }
    if (failed.length) {
      // A failed download never drops the text: the agent is told which file is missing.
      await tx.send(target, escapeHtml(t('chat.tg.attachFailed', { msg: failed.map((f) => `${f.name} (${f.reason})`).join('; ') })), { replyTo: msg.message_id }).catch(() => {});
      if (!text && !attachments.length) {
        record(fileRefs(msg));
        return;
      }
      text = [text, ...failed.map((f) => t('turn.inbound.attachFailed', { name: f.name, reason: f.reason }))].filter(Boolean).join('\n');
    }
    if (!cmd && !text && !attachments.length && items.some((m) => m.story || 'paid_media' in m || 'checklist' in m)) {
      // Content the agent cannot read (a story, paid media …): say so instead of dropping it silently.
      record(fileRefs(msg));
      await tx.react(target, msg.message_id, '🤷').catch(() => {});
      await tx.send(target, escapeHtml(t('turn.inbound.unsupported')), { replyTo: msg.message_id }).catch(() => {});
      return;
    }
    // ---- integrations: voice / audio → text (src/voice/asr.ts); the file path stays attached
    if (hooks.transcribe && !cmd && (msg.voice || msg.audio) && attachments.length) {
      const r = await hooks.transcribe({ target, files: attachments, kind: msg.voice ? 'voice' : 'audio', messageId: msg.message_id }).catch((e): { text?: string; error?: string } => ({ error: t('chat.tg.voiceFailed', { msg: e?.message || e }) }));
      if (r.error !== undefined) {
        record(attachments);
        await tx.send(target, escapeHtml(r.error)).catch(() => {});
        return;
      }
      if (r.text) text = `${t('chat.tg.voiceText', { text: r.text })}${text ? `\n${text}` : ''}`;
    }
    // /g: private reply modes, auto-titles, rename notices (src/group/).
    if (!cmd && hooks.route) {
      const serviceTitle = msg.forum_topic_edited?.name ?? msg.new_chat_title;
      // /g request_chat backend: the group the user picked / created in Telegram's chat picker.
      const cs = (msg as { chat_shared?: { request_id: number; chat_id: number; title?: string; username?: string } }).chat_shared;
      const chatShared = cs ? { requestId: cs.request_id, chatId: cs.chat_id, ...(cs.title ? { title: cs.title } : {}), ...(cs.username ? { username: cs.username } : {}) } : undefined;
      const consumed = hooks.route({ target, text, rawText: raw, messageId: msg.message_id, fromId: msg.from.id, chatType: msg.chat.type, attachments, hasMedia: fileRefs(msg).length > 0, ...(serviceTitle !== undefined ? { serviceTitle } : {}), ...(chatShared ? { chatShared } : {}) });
      if (consumed) {
        if (serviceTitle === undefined) record(attachments.length ? attachments : undefined);
        return;
      }
    }
    // Do not block the update loop (the stop button must stay responsive while Claude starts).
    const prompt = replyTo && !cmd ? `${quotePrefix(replyTo, msg.reply_to_message?.from?.id === me.id)}\n${text}` : text;
    // sendmode: sender / chat for the <sender> and <chat> envelope
    const from = { id: msg.from.id, name: [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' '), username: msg.from.username, isBot: msg.from.is_bot };
    const chat = { type: msg.chat.type, title: 'title' in msg.chat ? msg.chat.title : undefined, topicId: target.threadId };
    for (const it of items) triggered.add(`${it.chat.id}:${it.message_id}`);
    const deliver = () => void manager.onMessage({ target, text: prompt, messageId: msg.message_id, attachments, fromId: msg.from!.id, from, chat, direct }).catch((e) => warn('onMessage', e?.message || e));
    if (ch) {
      if (!verdict.operator) ch.consume(target, msg.from.id, verdict);
      // Serial groups: wait for the running turn instead of joining it.
      if (ch.queue(target, deliver)) {
        await tx.react(target, msg.message_id, '👌').catch(() => {});
        record(attachments.length ? attachments : undefined);
        return;
      }
    }
    deliver();
    // After onMessage's synchronous part, so a session created for this message is already active.
    if (!cmd) record(attachments.length ? attachments : undefined);
  }

  // ---- data: edits replace the recorded text (Telegram sends no update when a message is deleted).
  bot.on('edited_message', async (ctx) => {
    const msg = ctx.editedMessage;
    // ---- chatcore (botmux im.message.updated_v1): an edit that now addresses the bot (adds @bot) is the
    // delayed first trigger of a message that never triggered; a message that did is not re-run.
    if (msg.from && !triggered.has(`${msg.chat.id}:${msg.message_id}`) && msg.chat.type !== 'private' && Date.now() / 1000 - msg.date < 8 * 3600) {
      const raw = msg.text ?? msg.caption ?? '';
      const tgt = targetOf(msg as TgMessage, hooks.bot?.name);
      if (tgt && new RegExp(`@${me.username}\\b`, 'i').test(raw)) {
        await onIncoming(msg as TgMessage);
        return;
      }
    }
    if (!msg.from || !hooks.onInbound) return;
    if (msg.from.is_bot && (hooks.bot?.ownIds?.().has(msg.from.id) || !allowedBots.has(msg.from.id))) return;
    if (msg.chat.type === 'private' && !allowed.has(msg.from.id)) return;
    const target: Target = { chatId: msg.chat.id, threadId: msg.is_topic_message ? msg.message_thread_id : undefined, ...(hooks.bot?.name ? { bot: hooks.bot.name } : {}) };
    try {
      hooks.onInbound({ target, messageId: msg.message_id, from: msg.from, text: msg.text ?? msg.caption ?? '', attachments: fileRefs(msg as any), ts: msg.date * 1000, replyTo: quotedRef(msg as any), editedAt: (msg.edit_date ?? msg.date) * 1000 });
    } catch (e: any) {
      warn('record edit', e?.message);
    }
  });

  // ---- events (src/events.ts): chat.bot_added (my_chat_member); a denying sync hook makes the bot leave
  // chat features (one handler: grammY runs only the first matching one): welcome DM, auto-start, assistant owner, defaultOncall.
  bot.on('my_chat_member', async (ctx) => {
    const u = ctx.myChatMember;
    await onMyChatMember(u, bot.api, hooks.bot?.name, me.id);
    if (!hooks.chat || !u || (u.new_chat_member.user && u.new_chat_member.user.id !== me.id)) return;
    await hooks.chat
      .memberUpdate({
        chatId: u.chat.id,
        chatType: u.chat.type,
        title: 'title' in u.chat ? u.chat.title : undefined,
        fromId: u.from.id,
        fromName: [u.from.first_name, u.from.last_name].filter(Boolean).join(' '),
        status: u.new_chat_member.status,
        oldStatus: u.old_chat_member.status,
        operator: allowed.has(u.from.id),
      })
      .catch((e) => warn('my_chat_member', e?.message));
  });
  // Bot API 10.3: the user tapped the native stop button of a streamed draft (can_stop) = ⏹.
  bot.on('stopped_message_generation', async (ctx) => {
    const u = ctx.update.stopped_message_generation;
    if (!u?.chat || !u.draft_id) return;
    // Drafts exist only in private chats: the chat id is the user's id.
    if (!allowed.has(u.chat.id)) return;
    const target: Target = { chatId: u.chat.id, ...(u.message_thread_id ? { threadId: u.message_thread_id } : {}), ...(hooks.bot?.name ? { bot: hooks.bot.name } : {}) };
    await manager.onDraftStopped(target, u.draft_id).catch((e) => warn('draft stop', e?.message || e));
  });

  bot.catch((err) => warn('telegram handler error', err.error instanceof Error ? err.error.message : err.error));

  // Command menus per role (BotCommandScope): everyone gets the default list; admins of
  // this bot also see /admin in their private chat with it. Refreshed when admins change.
  const baseCommands = (): MenuCommand[] => [
    { command: 'new', description: t('chat.tg.menu.new') },
    { command: 'stop', description: t('chat.tg.menu.stop') },
    { command: 'status', description: t('chat.tg.menu.status') },
    { command: 'cd', description: t('chat.tg.menu.cd') },
    { command: 'agent', description: t('chat.tg.menu.agent') },
    { command: 'attach', description: t('chat.tg.menu.attach') },
    { command: 'term', description: t('chat.tg.menu.term') },
    { command: 'close', description: t('chat.tg.menu.close') },
    { command: 'sessions', description: t('chat.tg.menu.sessions') },
    { command: 'resume', description: t('chat.tg.menu.resume') },
    { command: 'retry', description: t('chat.tg.menu.retry') },
    { command: 'rename', description: t('chat.tg.menu.rename') },
    { command: 'restart', description: t('chat.tg.menu.restart') },
    { command: 'fork', description: t('chat.tg.menu.fork') },
    { command: 'forklist', description: t('chat.tg.menu.forklist') },
    { command: 'usage', description: t('chat.tg.menu.usage') },
    { command: 'screenshot', description: t('chat.tg.menu.screenshot') },
    { command: 'display', description: t('chat.tg.menu.display') },
    ...(hooks.commands?.schedule ? [{ command: 'schedule', description: t('chat.tg.menu.schedule') }] : []),
    ...(hooks.commands?.bots ? [{ command: 'bots', description: t('chat.tg.menu.bots') }] : []),
    ...(hooks.commands?.peers ? [{ command: 'peers', description: t('chat.tg.menu.peers') }] : []),
    ...(hooks.commands?.introduce ? [{ command: 'introduce', description: t('chat.tg.menu.introduce') }] : []),
    ...(hooks.commands?.workflow ? [{ command: 'workflow', description: t('chat.tg.menu.workflow') }] : []),
    ...(hooks.commands?.['context_sharing'] ? [{ command: 'context_sharing', description: t('chat.tg.menu.contextSharing') }] : []),
    ...(hooks.commands?.budget ? [{ command: 'budget', description: t('chat.tg.menu.budget') }] : []),
    // ---- integrations (src/api/commands.ts)
    ...(hooks.commands?.adopt ? [{ command: 'adopt', description: t('chat.tg.menu.adopt') }, { command: 'detach', description: t('chat.tg.menu.detach') }] : []),
    ...(hooks.commands?.tts ? [{ command: 'tts', description: t('chat.tg.menu.tts') }] : []),
    ...(hooks.commands?.skills ? [{ command: 'skills', description: t('chat.tg.menu.skills') }] : []),
    ...(hooks.commands?.g
      ? [
          { command: 'g', description: t('chat.tg.menu.g') },
          { command: 't', description: t('chat.tg.menu.t') },
          { command: 'tw', description: t('chat.tg.menu.tw') },
          { command: 'topics', description: t('chat.tg.menu.topics') },
          { command: 'reply_mode', description: t('chat.tg.menu.replyMode') },
        ]
      : []),
    ...(hooks.commands?.dash ? [{ command: 'dash', description: t('chat.tg.menu.dash') }] : []),
    ...(hooks.chat?.menu() ?? []),
    ...(hooks.menuExtra?.() ?? []).slice(0, 30), // ---- extensions: plugin commands
    { command: 'lang', description: t('i18n.menu.lang') },
    { command: 'help', description: t('chat.tg.menu.help') },
  ];
  // i18n: one menu per locale (setMyCommands language_code scopes); admins get theirs in their chat's locale.
  const menuFor = (loc: Locale) => withLocale(loc, baseCommands);
  const botName = hooks.bot?.name;
  const menus = new CommandMenus(bot, menuFor, () => adminsFor(cfg, botName), () => [...users()], (uid) => (typeof manager.localeFor === 'function' ? manager.localeFor({ chatId: uid, ...(botName ? { bot: botName } : {}) }) : getDefaultLocale()));
  await menus.init();
  const offMenu = hooks.watchMenu?.(() => void menus.setBase(menuFor)); // ---- extensions
  const onAdmins = () => void menus.refresh();
  accessEvents.on('admins', onAdmins);

  if (hooks.lifecycle !== false) await manager.restore();
  // Long polling: no public endpoint or webhook needed.
  // A polling failure (409 another poller) is retried; it never crashes the daemon (and every other bot with it).
  const polling = keepPolling({
    start: () => bot.start({ allowed_updates: ['message', 'edited_message', 'callback_query', 'stopped_message_generation', 'my_chat_member'], onStart: () => log('telegram: polling') }),
    warn,
    onConflict: hooks.onPollConflict,
    label: hooks.bot?.name ? ` (${hooks.bot.name})` : '',
  });

  return async () => {
    polling.stop();
    boundTelegramCalls();
    accessEvents.off('admins', onAdmins);
    offMenu?.();
    await bot.stop();
    if (hooks.lifecycle !== false) await manager.shutdown();
  };
}

type MenuCommand = { command: string; description: string };

/**
 * Per-role command menus (setMyCommands with BotCommandScope): the default scope for
 * everyone, plus a private-chat scope per admin with the /admin entry. `refresh()` adds
 * and removes admin scopes after promote / demote / revoke.
 */
export class CommandMenus {
  private shown = new Set<number>();
  /** Admins whose private chat with this bot did not exist yet when their menu was set. */
  private pending = new Set<number>();

  constructor(
    private bot: Pick<Bot, 'api'>,
    /** The default list, or one per locale (i18n: also sent with language_code "en" / "zh"). */
    private base: MenuCommand[] | ((loc: Locale) => MenuCommand[]),
    private admins: () => number[],
    /** Users who may hold a stale admin menu from an earlier run (cleared quietly at start). */
    private others: () => number[] = () => [],
    /** i18n: the locale of a user's private chat (their admin menu). Default: the process default. */
    private localeOf: (uid: number) => Locale = () => getDefaultLocale(),
  ) {}

  private list(loc: Locale): MenuCommand[] {
    const base = this.base;
    return typeof base === 'function' ? withLocale(loc, () => base(loc)) : base;
  }

  private fingerprint(base: MenuCommand[] | ((loc: Locale) => MenuCommand[])): string {
    return JSON.stringify(typeof base === 'function' ? SUPPORTED_LOCALES.map((l) => withLocale(l, () => base(l))) : base);
  }

  /** extensions: a new default list (plugin commands changed); re-sends the default and admin menus. */
  async setBase(base: MenuCommand[] | ((loc: Locale) => MenuCommand[])): Promise<void> {
    // Compare with what was last sent: a live builder function returns the new list already.
    const before = this.sent ?? this.fingerprint(this.base);
    this.base = base;
    if (this.fingerprint(base) === before) return;
    this.shown.clear();
    await this.init();
  }

  adminCommands(loc: Locale = getDefaultLocale()): MenuCommand[] {
    const base = this.list(loc);
    const i = base.findIndex((c) => c.command === 'help');
    // `/cot` is admin-only (as botmux), so only admins see it in the menu.
    const extra = [
      { command: 'cot', description: t('chat.tg.menu.cot', undefined, loc) },
      { command: 'admin', description: t('chat.tg.menu.admin', undefined, loc) },
    ];
    return i < 0 ? [...base, ...extra] : [...base.slice(0, i), ...extra, ...base.slice(i)];
  }

  /** Fingerprint of the lists last sent (setBase). */
  private sent?: string;

  async init(): Promise<void> {
    this.sent = this.fingerprint(this.base);
    await this.bot.api.setMyCommands(this.list(getDefaultLocale())).catch((e) => warn('setMyCommands', e.message));
    if (typeof this.base === 'function') {
      // Users whose Telegram app is in one of our languages see that list (Telegram matches ISO 639-1 codes).
      for (const loc of SUPPORTED_LOCALES) {
        // Telegram has one "zh": it gets the Chinese this installation uses.
        const code = loc === 'zh-CN' || loc === 'zh-TW' ? (loc === (getDefaultLocale() === 'zh-CN' ? 'zh-CN' : 'zh-TW') ? 'zh' : undefined) : localeInfo(loc).menuCode;
        if (!code) continue;
        await this.bot.api.setMyCommands(this.list(loc), { language_code: code as 'en' }).catch((e) => warn(`setMyCommands (${loc})`, e.message));
      }
    }
    // Demoted while the daemon was down: their private menu still lists /admin. Telegram keeps
    // menus across restarts, so drop non-admin scopes once (best effort, small lists only).
    const admins = new Set(this.admins());
    const stale = this.others().filter((u) => !admins.has(u));
    if (stale.length <= 50) for (const uid of stale) await this.bot.api.deleteMyCommands({ scope: { type: 'chat', chat_id: uid } }).catch(() => {});
    await this.refresh();
  }

  /** A user wrote to this bot in private: an admin menu that could not be set before is set now. */
  async seen(uid: number): Promise<void> {
    if (!this.pending.delete(uid)) return;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    const want = new Set(this.admins());
    for (const uid of [...this.pending]) if (!want.has(uid)) this.pending.delete(uid);
    for (const uid of want) {
      if (this.shown.has(uid) || this.pending.has(uid)) continue;
      try {
        await this.bot.api.setMyCommands(this.adminCommands(this.localeOf(uid)), { scope: { type: 'chat', chat_id: uid } });
        this.shown.add(uid);
      } catch (e: any) {
        // The admin never opened a private chat with this bot yet ("chat not found"): normal with
        // several bots in one daemon. Retried when they first message this bot (seen()), no warning.
        if (/chat not found|bot can't initiate|bot was blocked|user not found/i.test(String(e?.description ?? e?.message ?? ''))) {
          this.pending.add(uid);
          log(`command menu for admin ${uid} waits until they message this bot`);
        } else warn(`setMyCommands (admin ${uid})`, e?.message);
      }
    }
    for (const uid of [...this.shown]) {
      if (want.has(uid)) continue;
      this.shown.delete(uid);
      await this.bot.api.deleteMyCommands({ scope: { type: 'chat', chat_id: uid } }).catch((e) => warn(`deleteMyCommands (${uid})`, e?.message));
    }
  }
}

/** /term: the writable link is a credential, so it only ever goes to the requester's private chat. */
async function sendTermLink(bot: Bot, tx: Transport, manager: Manager, target: Target, userId: number): Promise<void> {
  let link: { url: string; minutes: number };
  try {
    link = await manager.termLink(target, userId);
  } catch (e: any) {
    await tx.send(target, escapeHtml(e instanceof UserError ? e.message : t('chat.tg.error', { msg: e?.message || e })));
    return;
  }
  const html = t('chat.tg.term.html', { minutes: link.minutes, url: escapeHtml(link.url) }) + loopbackHint(link.url);
  // The session may have moved to a group since the button was sent: only the chat with this person counts.
  if (target.chatId === userId) {
    await tx.send(target, html);
    return;
  }
  try {
    await bot.api.sendMessage(userId, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    await tx.send(target, t('chat.tg.term.sentDm'));
  } catch {
    await tx.send(target, t('chat.tg.term.cannotDm'));
  }
}

/** ---- chatcore: downloads every file of a message; one that fails is reported, not fatal. */
async function downloadAttachments(bot: Bot, token: string, msg: NonNullable<Context['message']>, agent?: HttpsProxyAgent<string>): Promise<{ files: string[]; failed: { name: string; reason: string }[] }> {
  const files: { id: string; name: string; size?: number }[] = [];
  if (msg.photo?.length) {
    const p = msg.photo[msg.photo.length - 1];
    files.push({ id: p.file_id, name: `photo-${msg.message_id}.jpg`, size: p.file_size });
  }
  if (msg.document) files.push({ id: msg.document.file_id, name: msg.document.file_name || `file-${msg.message_id}`, size: msg.document.file_size });
  if (msg.video) files.push({ id: msg.video.file_id, name: msg.video.file_name || `video-${msg.message_id}.mp4`, size: msg.video.file_size });
  if (msg.audio) files.push({ id: msg.audio.file_id, name: msg.audio.file_name || `audio-${msg.message_id}.mp3`, size: msg.audio.file_size });
  if (msg.voice) files.push({ id: msg.voice.file_id, name: `voice-${msg.message_id}.ogg`, size: msg.voice.file_size });
  // ---- chatcore: round videos and static stickers are files too (a GIF also carries `document`)
  if (msg.video_note) files.push({ id: msg.video_note.file_id, name: `video-note-${msg.message_id}.mp4`, size: msg.video_note.file_size });
  if (msg.animation && !msg.document) files.push({ id: msg.animation.file_id, name: msg.animation.file_name || `animation-${msg.message_id}.mp4`, size: msg.animation.file_size });
  if (msg.sticker && !msg.sticker.is_animated && !msg.sticker.is_video) files.push({ id: msg.sticker.file_id, name: `sticker-${msg.message_id}.webp`, size: msg.sticker.file_size });
  const out: string[] = [];
  const failed: { name: string; reason: string }[] = [];
  for (const f of files) {
    try {
      if (f.size && f.size > MAX_DOWNLOAD) throw new Error(t('chat.tg.fileTooBig', { name: f.name }));
      const info = await bot.api.getFile(f.id);
      if (!info.file_path) throw new Error(`no file_path for ${f.name}`);
      const dir = path.join(paths.attachments, String(msg.chat.id));
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const dest = path.join(dir, `${Date.now()}-${path.basename(f.name).replace(/[^\w.\-一-鿿]/g, '_')}`);
      // ---- integrations: honour TGMUX_TELEGRAM_API for file downloads too (local Bot API server, tests)
      const root = process.env.TGMUX_TELEGRAM_API?.replace(/\/+$/, '') || 'https://api.telegram.org';
      await download(`${root}/file/bot${token}/${info.file_path}`, dest, root.startsWith('https:') ? agent : undefined);
      out.push(dest);
    } catch (e: any) {
      failed.push({ name: f.name, reason: e?.description || e?.message || String(e) });
    }
  }
  return { files: out, failed };
}

/** ---- chatcore: message ids seen as triggers (bounded, 8 h; botmux triggered-message-store). */
class BoundedIds {
  private m = new Map<string, number>();
  add(k: string): void {
    this.m.set(k, Date.now() + 8 * 3600_000);
    if (this.m.size > 5000) this.m.delete(this.m.keys().next().value!);
  }
  has(k: string): boolean {
    const exp = this.m.get(k);
    if (exp === undefined) return false;
    if (exp < Date.now()) {
      this.m.delete(k);
      return false;
    }
    return true;
  }
}

function download(url: string, dest: string, agent?: HttpsProxyAgent<string>): Promise<void> {
  return new Promise((resolve, reject) => {
    (url.startsWith('http:') ? http : https)
      .get(url, { agent }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          // Do not include the URL: it contains the bot token.
          return reject(new Error(`download failed: HTTP ${res.statusCode}`));
        }
        const ws = fs.createWriteStream(dest, { mode: 0o600 });
        res.pipe(ws);
        ws.on('finish', () => resolve());
        ws.on('error', reject);
      })
      .on('error', (e) => reject(new Error(`download failed: ${e.message}`)));
  });
}
