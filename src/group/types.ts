/**
 * `/g` (alias `/group`): one requirement = one dedicated conversation.
 *
 * Telegram bots cannot create groups (Bot API 10.5 has no such method), so there are three backends
 * behind one UX:
 *  - topic (opt-in: `--topic`): a forum topic, in a "workspace" forum supergroup or the current
 *    forum / private chat with topics. Bot API only.
 *  - request_chat (default): a real group the user creates (or picks) in Telegram's own chat picker, opened by
 *    a KeyboardButtonRequestChat reply button; the bot joins it as an admin. Bot API only, no login.
 *  - mtproto (opt-in): a real megagroup created by the user's own Telegram account (gramjs /
 *    teleproto), with this daemon's bots added as admins.
 */

export type GroupBackendKind = 'topic' | 'request_chat' | 'mtproto';

/** Per-bot defaults for /g (config `bots[].groupCreation`). Command options win. */
export interface GroupCreationDefaults {
  /** Other bots of this daemon to bring along (name, @username or id). */
  agents?: string[];
  /** true: `/g <text>` treats the text as the task and starts at once (`--no-start` turns it off once). */
  autoStart?: boolean;
  /** Default working directory bound to new groups. */
  dir?: string;
  /** Backend for this bot's /g; default: config `group.backend`. */
  backend?: GroupBackendKind | 'auto';
  /** Private chats with this bot: chat (default) | topic | group. `/reply-mode` overrides per chat. */
  privateReplyMode?: PrivateReplyMode;
  /** Default `--tag` (topic color / icon, or a title prefix). */
  tag?: string;
  /** Default `--avatar` (name | off | an image path | an emoji for topics). */
  avatar?: string;
  /** Default `--card`: pin a project card in every new space. */
  card?: boolean;
  /** Default `--role-profile`. */
  roleProfile?: string;
}

export type PrivateReplyMode = 'chat' | 'topic' | 'group';

/** Global /g settings (config `group`). */
export interface GroupConfig {
  /** request_chat (default) | topic | mtproto | auto (mtproto when `tgmux group login` was done, else request_chat). */
  backend?: GroupBackendKind | 'auto';
  /** Forum supergroup where /g creates topics when it is not used inside a forum. The bot must be an admin with "manage topics". */
  workspaceChatId?: number;
  /** Topic icon color: one of Telegram's six RGB values, a name (blue, yellow, purple, green, pink, red) or "auto" (default, rotates). */
  iconColor?: number | string;
  /** Auto-title via a one-shot cheap CLI call. */
  autoTitle?: {
    /** Default true. Always off for sandboxed agents. */
    enabled?: boolean;
    /** Override the one-shot command (the prompt is appended as the last argument). */
    command?: string[];
    timeoutMs?: number;
    /** Max title length in characters (default 20). */
    maxLen?: number;
  };
  /** Where `--branch` worktrees go. Default: `<repo>-worktrees/<branch>` next to the repo. */
  worktreeDir?: string;
  /** Real-group backend (MTProto) options. */
  mtproto?: {
    /** SOCKS4/5 or MTProxy passed to gramjs (HTTP proxies are not supported by gramjs). */
    proxy?: { ip: string; port: number; socksType?: 4 | 5; username?: string; password?: string; secret?: string; MTProxy?: boolean };
    /** Connect over WebSocket (port 443); helps behind firewalls that block MTProto ports. */
    useWSS?: boolean;
    /** Description of created groups. */
    about?: string;
  };
}

/** A conversation created by /g, /t, /tw or a private-chat reply mode. */
export interface GroupRec {
  /** Conversation key of the creator bot (`<bot>/<chat>:<thread>`). */
  key: string;
  bot: string;
  chatId: number;
  threadId?: number;
  /** topic = forum topic; chat = a real group (request_chat or MTProto backend; the whole chat is one session). */
  kind: 'topic' | 'chat';
  /** Backend that made it (records from before request_chat have none: topic or mtproto by kind). */
  backend?: GroupBackendKind;
  /** `--tag` title prefix, kept when the AI title renames the space. */
  prefix?: string;
  /** MTProto backend: the channel (for `/dismiss delete`). The access hash is not a secret on its own. */
  channel?: { id: string; accessHash: string };
  /** manual: a topic someone created by hand in Telegram, adopted by the bot. */
  via: 'g' | 't' | 'tw' | 'dm-topic' | 'dm-group' | 'manual';
  /** manual: other people write here too, so messages are no longer all for the bot. */
  shared?: boolean;
  /** Text the AI title is generated from (first 500 chars). */
  titleSource?: string;
  title: string;
  /** placeholder: waiting for the first message; auto: provisional (first 20 chars), AI title pending; done / fixed: never renamed again. */
  titleState: 'placeholder' | 'auto' | 'done' | 'fixed';
  titleTries: number;
  titleNextAt?: number;
  createdBy: number;
  createdAt: number;
  cwd?: string;
  worktree?: { path: string; branch: string; repo: string };
  agents: string[];
  origin: { chatId: number; threadId?: number; messageId?: number };
  link?: string;
}

/** What tg.ts tells command hooks about the message (optional: console mode has none). */
export interface CommandMeta {
  messageId: number;
  chatType: string;
  isForum?: boolean;
  chatTitle?: string;
  /** Full text including @mentions and the `/cmd@bot` suffix (bot election, `--agents` by mention). */
  rawText: string;
  fromName?: string;
  hasMedia?: boolean;
  /** The message this command replies to (quoted message). */
  replyTo?: { messageId: number; text?: string; hasMedia?: boolean; fromBot?: boolean };
}

/** A non-command message about to go to the session (tg.ts `route` hook). */
export interface RouteMessage {
  target: import('../store.js').Target;
  text: string;
  rawText: string;
  messageId: number;
  fromId: number;
  chatType: string;
  attachments?: string[];
  hasMedia?: boolean;
  /** forum_topic_edited / new_chat_title service message: someone renamed the topic / chat. */
  serviceTitle?: string;
  /** chat_shared service message: the user picked / created a chat with a request_chat button. */
  chatShared?: { requestId: number; chatId: number; title?: string; username?: string };
}

/** A /g waiting for the user to pick a group in the request_chat keyboard (`groups.json` → pending). */
export interface PendingShare {
  requestId: number;
  bot: string;
  userId: number;
  /** Private chat that shows the keyboard. */
  dmChatId: number;
  createdAt: number;
  /** /topics: the picked forum group becomes the workspace; `resume`: then run `req` (a /g --topic that had nowhere to go). */
  forum?: { name?: string; resume?: boolean };
  /** The /g request, replayed when the chat arrives (JSON-safe). */
  req: {
    origin: import('../store.js').Target;
    meta?: CommandMeta;
    args: import('./args.js').GroupArgs;
    via: GroupRec['via'];
    attachments?: string[];
  };
}
