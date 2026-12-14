import type { GroupConfig } from './types.js';
import { MtprotoError, type UserClient } from './mtproto.js';

/** The Bot API calls /g uses (grammY's `bot.api` satisfies it). */
export interface GroupBotApi {
  createForumTopic(chatId: number, name: string, other?: { icon_color?: any }): Promise<{ message_thread_id: number; name?: string }>;
  editForumTopic(chatId: number, threadId: number, other?: { name?: string }): Promise<unknown>;
  setChatTitle(chatId: number, title: string): Promise<unknown>;
  getChat(chatId: number): Promise<{ id: number; type: string; is_forum?: boolean; title?: string; username?: string }>;
  getChatMember(chatId: number, userId: number): Promise<{ status: string; can_manage_topics?: boolean; [k: string]: unknown }>;
  forwardMessage(chatId: number, fromChatId: number, messageId: number, other?: { message_thread_id?: number }): Promise<{ message_id: number }>;
}

/** A running bot as /g sees it. */
export interface GroupBotRuntime {
  name: string;
  id?: number;
  username?: string;
  api?: GroupBotApi;
}

/** Actionable error shown when /g has nowhere to create a topic. */
export const NO_WORKSPACE_HELP = `這裡不能開話題，也還沒設定 /g 工作區。Telegram bot 不能自己建群，tgmux 預設用「Forum 超級群組裡的話題」當作一個需求的專屬空間：

1. 在 Telegram 建一個群組 → 群組設定 → 開啟「話題（Topics）」
2. 把 bot 加進去並設為管理員，至少勾選「管理話題」
3. 在那個群組裡傳 /workspace（只有 tgmux 管理者能用），或在主機設定 config.json 的 "group": { "workspaceChatId": -100… } 後重啟

之後在任何地方傳 /g 都會在那個群組開新話題。也可以直接在 Forum 群組裡傳 /g。
想要真正獨立的群組：在主機執行 tgmux group login（用你自己的 Telegram 帳號建群，見 README）。`;

/** https://t.me link to a topic: public username, private supergroup (/c/), or a private chat with the bot. */
export function topicLink(chatId: number, threadId: number | undefined, opts: { chatUsername?: string; botUsername?: string } = {}): string | undefined {
  const id = String(chatId);
  if (chatId > 0) return threadId && opts.botUsername ? `https://t.me/${opts.botUsername}/${threadId}` : undefined;
  if (opts.chatUsername) return threadId ? `https://t.me/${opts.chatUsername}/${threadId}` : `https://t.me/${opts.chatUsername}`;
  if (!id.startsWith('-100')) return undefined;
  return threadId ? `https://t.me/c/${id.slice(4)}/${threadId}` : undefined;
}

export interface TopicPlace {
  chatId: number;
  /** Where it came from: the current chat (forum or private chat with topics) or the configured workspace. */
  where: 'here' | 'workspace' | 'private';
  chatUsername?: string;
}

/**
 * Where a /g topic goes: the current chat if it is a forum, else the workspace, else (private chats)
 * a private-chat topic. Throws NO_WORKSPACE_HELP when none applies.
 */
export async function pickTopicPlace(api: GroupBotApi, origin: { chatId: number; chatType: string; isForum?: boolean }, cfg: GroupConfig | undefined): Promise<TopicPlace> {
  if (origin.chatType === 'supergroup' && origin.isForum) return { chatId: origin.chatId, where: 'here' };
  const ws = Number(cfg?.workspaceChatId);
  if (ws && Number.isSafeInteger(ws)) {
    const chat = await api.getChat(ws).catch(() => undefined);
    if (!chat) throw new GroupUserError(`找不到 /g 工作區 ${ws}：bot 不在那個群組裡，或 workspaceChatId 填錯了。\n\n${NO_WORKSPACE_HELP}`);
    if (!chat.is_forum) throw new GroupUserError(`/g 工作區「${chat.title ?? ws}」沒有開啟話題（Topics）：到群組設定開啟後再試。`);
    return { chatId: ws, where: 'workspace', chatUsername: chat.username };
  }
  if (origin.chatType === 'private') return { chatId: origin.chatId, where: 'private' };
  throw new GroupUserError(NO_WORKSPACE_HELP);
}

/** Errors shown to the user as-is. */
export class GroupUserError extends Error {}

/** Map a createForumTopic failure to an actionable message. */
export function topicCreateError(e: any, place: TopicPlace): GroupUserError {
  const d = String(e?.description ?? e?.message ?? e);
  if (place.where === 'private') {
    return new GroupUserError(`無法在私聊開話題（${d}）。到 @BotFather → /mybots → Bot Settings 開啟 Threaded Mode（私聊話題），或設定 /g 工作區：\n\n${NO_WORKSPACE_HELP}`);
  }
  if (/not enough rights|CHAT_ADMIN_REQUIRED|rights/i.test(d)) return new GroupUserError(`bot 在這個群組沒有「管理話題」權限：把 bot 設為管理員並勾選「管理話題」後再試。（${d}）`);
  if (/not a forum|TOPICS_DISABLED|forum/i.test(d)) return new GroupUserError(`這個群組沒有開啟話題（Topics）。（${d}）`);
  return new GroupUserError(`建立話題失敗：${d}`);
}

/** Wrap the user client so its failures become user errors. */
export async function createRealGroup(client: UserClient, title: string, about: string, bots: string[]) {
  try {
    return await client.createGroup(title, about, bots);
  } catch (e: any) {
    throw new GroupUserError(`用你的 Telegram 帳號建群失敗：${e instanceof MtprotoError ? e.message : e?.message || e}`);
  }
}
