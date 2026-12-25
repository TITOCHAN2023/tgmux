import { t } from '../i18n/index.js';
import type { GroupConfig } from './types.js';
import { MtprotoError, type UserClient } from './mtproto.js';

/** The Bot API calls /g uses (grammY's `bot.api` satisfies it). */
export interface GroupBotApi {
  createForumTopic(chatId: number, name: string, other?: { icon_color?: any; icon_custom_emoji_id?: string }): Promise<{ message_thread_id: number; name?: string }>;
  editForumTopic(chatId: number, threadId: number, other?: { name?: string; icon_custom_emoji_id?: string }): Promise<unknown>;
  setChatTitle(chatId: number, title: string): Promise<unknown>;
  getChat(chatId: number): Promise<{ id: number; type: string; is_forum?: boolean; title?: string; username?: string }>;
  getChatMember(chatId: number, userId: number): Promise<{ status: string; can_manage_topics?: boolean; [k: string]: unknown }>;
  forwardMessage(chatId: number, fromChatId: number, messageId: number, other?: { message_thread_id?: number }): Promise<{ message_id: number }>;
  // ---- round 2: request_chat backend, --avatar, /dismiss, /invite all (optional: older fakes lack them)
  sendMessage?(chatId: number, text: string, other?: Record<string, unknown>): Promise<{ message_id: number }>;
  createChatInviteLink?(chatId: number, other?: { name?: string; expire_date?: number; member_limit?: number }): Promise<{ invite_link: string }>;
  exportChatInviteLink?(chatId: number): Promise<string>;
  setChatPhoto?(chatId: number, photo: unknown): Promise<unknown>;
  getForumTopicIconStickers?(): Promise<{ emoji?: string; custom_emoji_id?: string }[]>;
  closeForumTopic?(chatId: number, threadId: number): Promise<unknown>;
  leaveChat?(chatId: number): Promise<unknown>;
  getChatMemberCount?(chatId: number): Promise<number>;
  /** has_topics_enabled: private chats with this bot can have topics (Threaded Mode). */
  getMe?(): Promise<{ has_topics_enabled?: boolean }>;
}

/** A running bot as /g sees it. */
export interface GroupBotRuntime {
  name: string;
  id?: number;
  username?: string;
  api?: GroupBotApi;
}

/** Actionable error shown when /g has nowhere to create a topic. */
export function noWorkspaceHelp(): string {
  return t('automation.group.noWorkspaceHelp');
}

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
 * a private-chat topic. Throws noWorkspaceHelp() when none applies.
 */
export async function pickTopicPlace(api: GroupBotApi, origin: { chatId: number; chatType: string; isForum?: boolean }, cfg: GroupConfig | undefined): Promise<TopicPlace> {
  if (origin.chatType === 'supergroup' && origin.isForum) return { chatId: origin.chatId, where: 'here' };
  const ws = Number(cfg?.workspaceChatId);
  if (ws && Number.isSafeInteger(ws)) {
    const chat = await api.getChat(ws).catch(() => undefined);
    if (!chat) throw new GroupUserError(t('automation.group.ws.notFound', { ws, help: noWorkspaceHelp() }));
    if (!chat.is_forum) throw new GroupUserError(t('automation.group.ws.notForum', { title: chat.title ?? ws }));
    return { chatId: ws, where: 'workspace', chatUsername: chat.username };
  }
  if (origin.chatType === 'private') return { chatId: origin.chatId, where: 'private' };
  throw new GroupUserError(noWorkspaceHelp());
}

/** Errors shown to the user as-is. */
export class GroupUserError extends Error {}

/** Map a createForumTopic failure to an actionable message. */
export function topicCreateError(e: any, place: TopicPlace): GroupUserError {
  const d = String(e?.description ?? e?.message ?? e);
  if (place.where === 'private') {
    return new GroupUserError(t('automation.group.topic.privateFailed', { error: d, help: noWorkspaceHelp() }));
  }
  if (/not enough rights|CHAT_ADMIN_REQUIRED|rights/i.test(d)) return new GroupUserError(t('automation.group.topic.noRights', { error: d }));
  if (/not a forum|TOPICS_DISABLED|forum/i.test(d)) return new GroupUserError(t('automation.group.topic.notForum', { error: d }));
  return new GroupUserError(t('automation.group.topic.failed', { error: d }));
}

/** An invite link for a chat the bot administers (named link first, then the primary link). */
export async function inviteLinkFor(api: GroupBotApi, chatId: number, username?: string): Promise<string | undefined> {
  if (username) return `https://t.me/${username}`;
  if (api.createChatInviteLink) {
    try {
      return (await api.createChatInviteLink(chatId, { name: 'tgmux /g' })).invite_link;
    } catch {
      // fall through to the primary link
    }
  }
  return api.exportChatInviteLink ? await api.exportChatInviteLink(chatId) : undefined;
}

/** Wrap the user client so its failures become user errors. */
export async function createRealGroup(client: UserClient, title: string, about: string, bots: string[]) {
  try {
    return await client.createGroup(title, about, bots);
  } catch (e: any) {
    throw new GroupUserError(t('automation.group.real.failed', { error: e instanceof MtprotoError ? e.message : e?.message || e }));
  }
}
