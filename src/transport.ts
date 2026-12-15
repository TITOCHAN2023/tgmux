import type { Target } from './store.js';

export interface Button {
  text: string;
  data: string;
}

export interface PhotoOpts {
  /** HTML caption (short). */
  caption?: string;
  buttons?: Button[][];
}

export interface SendOpts {
  buttons?: Button[][];
  replyTo?: number;
  /** Plain-text fallback if the HTML is rejected. */
  plain?: string;
  /**
   * The text is Bot API 10.1 Rich Markdown, sent with sendRichMessage / editMessageText
   * `rich_message` (streamMode "rich"; src/rich.ts). An option rather than a method so
   * transport decorators (history, triggers, routing) pass it through unchanged.
   */
  rich?: boolean;
}

/** ---- chatcore: where a file goes (reply link) and how its caption is parsed. */
export interface FileOpts {
  /** Reply to this message (the answer the file belongs to). */
  replyTo?: number;
  /** The caption is Telegram HTML (else plain text). */
  html?: boolean;
}

/** Bot API 10.3 draft options: a native stop button (Update stopped_message_generation). */
export interface DraftOpts {
  canStop?: boolean;
  /** Keep the partial draft visible for a moment after the user taps stop. */
  keepOnStop?: boolean;
}

/** What the core needs from a chat platform. Telegram implements it; the console does for local testing. */
export interface Transport {
  send(t: Target, html: string, opts?: SendOpts): Promise<number>;
  edit(t: Target, messageId: number, html: string, opts?: SendOpts): Promise<void>;
  sendFile(t: Target, file: string, caption?: string, opts?: FileOpts): Promise<void>;
  /** ---- chatcore: 2–10 images as one album (sendMediaGroup); the HTML caption goes on the first. Throws where unsupported. */
  sendMediaGroup?(t: Target, files: string[], opts?: FileOpts & { caption?: string }): Promise<void>;
  typing(t: Target): Promise<void>;
  react(t: Target, messageId: number, emoji: string): Promise<void>;
  /** Create a forum topic (forum supergroup, or private chat with topics) and return its thread id. Throws where topics are unsupported. */
  createTopic?(chatId: number, name: string, /** Router: which bot creates it (multi-bot). */ bot?: string): Promise<number>;
  // ---- display (screenshots, native drafts; src/display.ts)
  /** Send an in-memory PNG as a photo; returns the message id. */
  sendPhoto?(t: Target, png: Buffer, opts?: PhotoOpts): Promise<number>;
  /** Replace the photo of a message sent with sendPhoto (editMessageMedia). */
  editPhoto?(t: Target, messageId: number, png: Buffer, opts?: PhotoOpts): Promise<void>;
  /** Bot API 9.3 sendMessageDraft: stream partial text (private chats). Empty html = "Thinking…" placeholder. Throws where unsupported. */
  draft?(t: Target, draftId: number, html: string, opts?: DraftOpts): Promise<void>;
  /** Bot API 10.1 sendRichMessageDraft (private chats). Markdown may hold a <tg-thinking> block. Throws where unsupported. */
  richDraft?(t: Target, draftId: number, markdown: string, opts?: DraftOpts): Promise<void>;
  /** Delete a message (live screenshots are re-sent, the previous frame is deleted). Throws when not allowed. */
  deleteMessage?(t: Target, messageId: number): Promise<void>;
}
