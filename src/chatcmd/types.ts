/** Hooks between the Manager / Telegram loop and the chat features (package B). All optional. */
import type { ReplyStream } from '../reply.js';
import type { Button } from '../transport.js';
import type { SessionRec, Target } from '../store.js';

export interface ChatManagerHooks {
  /** Working directory for new sessions here when the conversation has none of its own (oncall). */
  cwd?(target: Target): string | undefined;
  /** Model / effort for a new session (chat /model, bot defaultModel). */
  sessionDefaults?(target: Target): { model?: string; effort?: string } | undefined;
  /** Hidden blocks for this message's envelope (role every-turn, whiteboard hint, project protocol). */
  turnContext?(rec: SessionRec): string | undefined;
  /** Appended to the system prompt at launch (role first-turn). */
  systemExtra?(rec: SessionRec): string | undefined;
  /** Dashboard session lock: idle reaping keeps the process. */
  locked?(sessionId: string): boolean;
  /** A turn's card is up (pin it, long-task reminder). */
  onTurnStart?(rec: SessionRec, card: ReplyStream | undefined): void;
  onTurnEnd?(rec: SessionRec, state: 'done' | 'error' | 'interrupted', note?: string): void;
  /** Rows (feedback, command buttons) and a footer signature under a final answer (send mode). */
  finalExtras?(rec: SessionRec): { rows: Button[][]; footer?: string } | undefined;
  /** A final answer was posted. */
  onFinal?(rec: SessionRec, messageId: number): void;
  /** Force the file sandbox for this session (assistant mode). */
  sandbox?(rec: SessionRec): boolean;
}

/** A user named in a command (reply target, text mention, @username). */
export interface UserRef {
  id?: number;
  username?: string;
  name?: string;
}

export interface Verdict {
  ok: boolean;
  operator: boolean;
  via?: string;
  blocked?: boolean;
}

/** What tg.ts tells the chat features about a command message. */
export interface ChatCmdCtx {
  userId: number;
  operator: boolean;
  verdict?: Verdict;
  chatType: string;
  isForum?: boolean;
  messageId: number;
  fromName?: string;
  username?: string;
  /** Users mentioned with entities (text_mention ids, @usernames). */
  mentions: UserRef[];
  /** Sender of the message this one replies to (not the bot). */
  replyUser?: UserRef;
}

export interface CallbackCtx {
  bot: string;
  userId: number;
  operator: boolean;
  chatId?: number;
  threadId?: number;
  messageId?: number;
  /** The pressed message's inline keyboard (Bot API shape). */
  keyboard?: { text: string; callback_data?: string }[][];
}

/** Telegram-loop hooks (src/tg.ts); absent = the old allowedUsers-only behaviour. */
export interface ChatTgHooks {
  /** Remember who is who (@username → id for /grant). */
  observe(u: { id: number; username?: string; first_name?: string; last_name?: string; is_bot?: boolean }): void;
  blocked(target: Target, userId: number, operator: boolean): boolean;
  /** Is an unaddressed group message for this bot (mention mode)? */
  implicit(target: Target, o: { continues: boolean; mentionsOthers: boolean; chatType: string }): Promise<boolean>;
  talk(target: Target, userId: number, operator: boolean): Verdict;
  consume(target: Target, userId: number, v: Verdict): void;
  /** An unauthorised user addressed the bot: text for them ('' = nothing). */
  request(m: { target: Target; userId: number; name?: string; username?: string; messageId?: number; text: string; chatType: string }): Promise<string>;
  /** Refusal for a command a non-operator may not run (undefined = allowed). */
  guard(target: Target, cmd: string, arg: string, v: Verdict, known: boolean, userId: number): string | undefined;
  /** Chat-feature commands; undefined = not one of them. */
  command(target: Target, name: string, arg: string, c: ChatCmdCtx): Promise<string | undefined>;
  has(name: string): boolean;
  /** Refusal for a slash command passed through to the CLI (disabledPassthroughCommands). */
  passthrough(target: Target, name: string, v: Verdict): string | undefined;
  /** Serial processing: true = queued (delivered when the running turn ends). */
  queue(target: Target, deliver: () => void): boolean;
  /** Wait until the conversation's turn ended (multi-line command cascade). */
  waitIdle(target: Target, maxMs?: number): Promise<void>;
  callback(data: string, c: CallbackCtx): Promise<{ toast: string; keyboard?: { text: string; callback_data?: string }[][] } | undefined>;
  /** Callback prefixes people who may only talk can press. */
  guestCallback(prefix: string): boolean;
  /** The bot was added to / removed from a chat (my_chat_member). */
  memberUpdate(u: { chatId: number; chatType: string; title?: string; fromId: number; fromName?: string; status: string; oldStatus: string; operator: boolean }): Promise<void>;
  /** A forum topic was created (forum_topic_created service message). */
  topicCreated(target: Target, name: string, fromId: number, operator: boolean): Promise<void>;
  /** Extra entries for the bot's command menu. */
  menu(): { command: string; description: string }[];
}
