import crypto from 'node:crypto';
import type { Target } from '../store.js';
import type { DraftOpts, FileOpts, PhotoOpts, SendOpts, Transport } from '../transport.js';
import type { HistoryEvent, ReplyRef } from './types.js';

export interface RecorderOpts {
  bot: string;
  /** Session id active for a chat/topic (looked up at record time). */
  sessionFor: (t: Target) => string | undefined;
  record: (e: HistoryEvent) => void;
  /** Message ids are not unique across runs (console mode): add a per-run nonce to keys. */
  unstableIds?: boolean;
  /** Streaming replies are edited many times; only record the text once it settles. */
  editDebounceMs?: number;
  host?: string;
  /** Name shown for this bot when several bots' records are read together. */
  name?: string;
}

/** HTML (Telegram subset) → plain text for storage. */
export function htmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Transport decorator that records every outbound bot message into history, so the
 * manager and reply code do not need to know about history at all.
 */
export class RecordingTransport implements Transport {
  private run = crypto.randomBytes(3).toString('hex');
  private pendingEdits = new Map<string, { timer: NodeJS.Timeout; ev: HistoryEvent }>();
  private sentAt = new Map<string, number>();

  constructor(
    private inner: Transport,
    private o: RecorderOpts,
  ) {}

  keyFor(t: Target, messageId: number): string {
    return `${this.o.bot}:${t.chatId}:${this.o.unstableIds ? this.run + '-' : ''}${messageId}`;
  }

  private event(t: Target, key: string, text: string, messageId?: number, attachments?: string[], replyTo?: number): HistoryEvent {
    const now = Date.now();
    const rt = replyTo ?? this.replyOf.get(key);
    return {
      key,
      rev: now,
      bot: this.o.bot,
      chatId: t.chatId,
      ...(t.threadId ? { threadId: t.threadId } : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      direction: 'out',
      sender: { isBot: true, ...(this.o.name ? { name: this.o.name } : {}) },
      text,
      ...(attachments ? { attachments } : {}),
      ts: this.sentAt.get(key) ?? now,
      sessionId: this.o.sessionFor(t),
      ...(this.o.host ? { host: this.o.host } : {}),
      ...(rt ? { replyTo: { messageId: rt } } : {}),
    };
  }

  /** key -> message the bot replied to (kept for later edits of the same message). */
  private replyOf = new Map<string, number>();

  async send(t: Target, html: string, opts?: SendOpts): Promise<number> {
    const id = await this.inner.send(t, html, opts);
    const key = this.keyFor(t, id);
    this.sentAt.set(key, Date.now());
    if (this.sentAt.size > 5000) this.sentAt.delete(this.sentAt.keys().next().value!);
    if (opts?.replyTo) {
      this.replyOf.set(key, opts.replyTo);
      if (this.replyOf.size > 5000) this.replyOf.delete(this.replyOf.keys().next().value!);
    }
    this.o.record(this.event(t, key, opts?.plain ?? htmlToText(html), id, undefined, opts?.replyTo));
    return id;
  }

  async edit(t: Target, messageId: number, html: string, opts?: SendOpts): Promise<void> {
    await this.inner.edit(t, messageId, html, opts);
    const key = this.keyFor(t, messageId);
    const ev = this.event(t, key, opts?.plain ?? htmlToText(html), messageId);
    const prev = this.pendingEdits.get(key);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this.pendingEdits.delete(key);
      this.o.record(ev);
    }, this.o.editDebounceMs ?? 3000);
    timer.unref?.();
    this.pendingEdits.set(key, { timer, ev });
  }

  async sendFile(t: Target, file: string, caption?: string, opts?: FileOpts): Promise<void> {
    await this.inner.sendFile(t, file, caption, opts);
    this.o.record(this.event(t, `${this.o.bot}:${t.chatId}:f-${crypto.randomUUID()}`, caption ? (opts?.html ? htmlToText(caption) : caption) : '', undefined, [file]));
  }

  async sendMediaGroup(t: Target, files: string[], opts?: FileOpts & { caption?: string }): Promise<void> {
    if (!this.inner.sendMediaGroup) throw new Error('albums are not supported here');
    await this.inner.sendMediaGroup(t, files, opts);
    this.o.record(this.event(t, `${this.o.bot}:${t.chatId}:f-${crypto.randomUUID()}`, opts?.caption ? htmlToText(opts.caption) : '', undefined, files));
  }

  typing(t: Target): Promise<void> {
    return this.inner.typing(t);
  }

  react(t: Target, messageId: number, emoji: string): Promise<void> {
    return this.inner.react(t, messageId, emoji);
  }

  // ---- display (src/display.ts): terminal screenshots and drafts are not conversation, so not recorded.
  sendPhoto(t: Target, png: Buffer, opts?: PhotoOpts): Promise<number> {
    return this.inner.sendPhoto ? this.inner.sendPhoto(t, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }

  editPhoto(t: Target, messageId: number, png: Buffer, opts?: PhotoOpts): Promise<void> {
    return this.inner.editPhoto ? this.inner.editPhoto(t, messageId, png, opts) : Promise.reject(new Error('photos are not supported here'));
  }

  draft(t: Target, draftId: number, html: string, opts?: DraftOpts): Promise<void> {
    return this.inner.draft ? this.inner.draft(t, draftId, html, opts) : Promise.reject(new Error('drafts are not supported here'));
  }

  richDraft(t: Target, draftId: number, markdown: string, opts?: DraftOpts): Promise<void> {
    return this.inner.richDraft ? this.inner.richDraft(t, draftId, markdown, opts) : Promise.reject(new Error('rich drafts are not supported here'));
  }
  deleteMessage(t: Target, messageId: number): Promise<void> {
    return this.inner.deleteMessage ? this.inner.deleteMessage(t, messageId) : Promise.reject(new Error('deleting messages is not supported here'));
  }


  /** Pass-through: forum topics for /fork and scheduled --new-topic runs. */
  createTopic(chatId: number, name: string): Promise<number> {
    if (!this.inner.createTopic) return Promise.reject(new Error('topics are not supported here'));
    return this.inner.createTopic(chatId, name);
  }

  /** Record edits still waiting for their debounce (call on shutdown). */
  flush(): void {
    for (const [key, p] of this.pendingEdits) {
      clearTimeout(p.timer);
      this.o.record(p.ev);
      this.pendingEdits.delete(key);
    }
  }
}

/** Inbound user message → event. */
export function inboundEvent(a: {
  bot: string;
  target: Target;
  messageId?: number;
  from?: { id?: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean };
  text: string;
  attachments?: string[];
  ts?: number;
  sessionId?: string;
  unstableIds?: boolean;
  host?: string;
  /** Quoted message (Telegram reply_to_message). */
  replyTo?: ReplyRef;
  /** Edits: Telegram's edit_date (whole seconds). */
  editedAt?: number;
  rev?: number;
}): HistoryEvent {
  const ts = a.ts ?? Date.now();
  const name = [a.from?.first_name, a.from?.last_name].filter(Boolean).join(' ') || undefined;
  return {
    key: a.messageId !== undefined && !a.unstableIds ? `${a.bot}:${a.target.chatId}:${a.messageId}` : `${a.bot}:${a.target.chatId}:in-${crypto.randomUUID()}`,
    // edit_date counts whole seconds, so two quick edits would tie and the second be dropped: use the clock as well.
    rev: a.rev ?? (a.editedAt !== undefined ? Math.max(a.editedAt + 1, Date.now()) : ts),
    bot: a.bot,
    chatId: a.target.chatId,
    ...(a.target.threadId ? { threadId: a.target.threadId } : {}),
    ...(a.messageId !== undefined ? { messageId: a.messageId } : {}),
    direction: 'in',
    sender: { id: a.from?.id, name, username: a.from?.username, isBot: a.from?.is_bot || undefined },
    text: a.text,
    ...(a.attachments?.length ? { attachments: a.attachments } : {}),
    ts,
    sessionId: a.sessionId,
    ...(a.host ? { host: a.host } : {}),
    ...(a.replyTo ? { replyTo: a.replyTo } : {}),
  };
}
