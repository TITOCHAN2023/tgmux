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
}

/** What the core needs from a chat platform. Telegram implements it; the console does for local testing. */
export interface Transport {
  send(t: Target, html: string, opts?: SendOpts): Promise<number>;
  edit(t: Target, messageId: number, html: string, opts?: SendOpts): Promise<void>;
  sendFile(t: Target, file: string, caption?: string): Promise<void>;
  typing(t: Target): Promise<void>;
  react(t: Target, messageId: number, emoji: string): Promise<void>;
  /** Create a forum topic (forum supergroup, or private chat with topics) and return its thread id. Throws where topics are unsupported. */
  createTopic?(chatId: number, name: string, /** Router: which bot creates it (multi-bot). */ bot?: string): Promise<number>;
  // ---- display (screenshots, native drafts; src/display.ts)
  /** Send an in-memory PNG as a photo; returns the message id. */
  sendPhoto?(t: Target, png: Buffer, opts?: PhotoOpts): Promise<number>;
  /** Replace the photo of a message sent with sendPhoto (editMessageMedia). */
  editPhoto?(t: Target, messageId: number, png: Buffer, opts?: PhotoOpts): Promise<void>;
  /** Bot API 9.3 sendMessageDraft: stream partial text (private chats). Throws where unsupported. */
  draft?(t: Target, draftId: number, html: string): Promise<void>;
}
