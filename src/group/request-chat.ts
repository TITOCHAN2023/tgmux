/**
 * request_chat backend (Bot API KeyboardButtonRequestChat): the bot cannot create a group, but it
 * can show a reply-keyboard button that opens Telegram's own chat picker. The user picks one of
 * their groups or creates a new one there; Telegram adds the bot with the requested admin rights and
 * sends a `chat_shared` service message back to the private chat. GroupService then binds a new
 * whole-group session to that chat, as the MTProto backend does. No account login.
 *
 * Bot API 10.5 fields used (https://core.telegram.org/bots/api#keyboardbuttonrequestchat):
 * request_id, chat_is_channel, chat_is_created, user_administrator_rights, bot_administrator_rights,
 * request_title, request_username; ChatShared { request_id, chat_id, title?, username? }.
 * The button works in private chats only.
 */
import crypto from 'node:crypto';
import { SUPPORTED_LOCALES, t } from '../i18n/index.js';
import type { GroupBotApi } from './backends.js';

/** ChatAdministratorRights asked for the bot (and, as a superset requirement, the user). */
export function botAdminRights(): Record<string, boolean> {
  return {
    is_anonymous: false,
    can_manage_chat: true,
    can_delete_messages: true,
    can_manage_video_chats: false,
    can_restrict_members: false,
    can_promote_members: false,
    can_change_info: true,
    can_invite_users: true,
    can_post_stories: false,
    can_edit_stories: false,
    can_delete_stories: false,
    can_send_welcome_messages: false,
    can_pin_messages: true,
    can_manage_topics: true,
  };
}

/** Signed 32-bit, non-zero request id. */
export function newRequestId(): number {
  return (crypto.randomBytes(4).readUInt32BE(0) % 0x7ffffffe) + 1;
}

/** The reply keyboard: one picker button, one cancel button. `forum`: Telegram offers / creates a group with Topics on. */
export function requestChatKeyboard(requestId: number, o: { forum?: boolean } = {}): Record<string, unknown> {
  return {
    keyboard: [
      [
        {
          text: o.forum ? t('automation.group.topics.button') : t('automation.group.rc.button'),
          request_chat: {
            request_id: requestId,
            chat_is_channel: false,
            ...(o.forum ? { chat_is_forum: true } : {}),
            // Only groups the user owns: a group they just created in the picker always qualifies.
            chat_is_created: true,
            user_administrator_rights: botAdminRights(),
            bot_administrator_rights: botAdminRights(),
            request_title: true,
            request_username: true,
          },
        },
      ],
      [{ text: t('automation.group.rc.cancel') }],
    ],
    resize_keyboard: true,
    one_time_keyboard: true,
    input_field_placeholder: t('automation.group.rc.placeholder'),
  };
}

/** Is this text the cancel button (in any locale: the keyboard may predate a /lang switch)? */
export function isCancelLabel(text: string): boolean {
  const s = text.trim();
  return !!s && SUPPORTED_LOCALES.some((l) => t('automation.group.rc.cancel', undefined, l) === s);
}

export const REMOVE_KEYBOARD = { remove_keyboard: true };

/** `t.me/<bot>?startgroup&admin=…`: one tap adds another bot to the group with admin rights. */
export function addBotLink(username: string): string {
  return `https://t.me/${username}?startgroup=tgmux&admin=change_info+delete_messages+invite_users+pin_messages+manage_topics`;
}

/**
 * The shared chat as the bot sees it: follows a basic group's migration to a supergroup
 * (`migrate_to_chat_id`), and checks the bot is there as an admin. Throws a message for the user.
 */
export async function resolveSharedChat(api: GroupBotApi, chatId: number, botId: number | undefined): Promise<{ chatId: number; title?: string; username?: string; type: string; isForum?: boolean }> {
  let id = chatId;
  let chat;
  try {
    chat = await api.getChat(id);
  } catch (e: any) {
    const to = Number(e?.parameters?.migrate_to_chat_id);
    if (!to) throw new Error(t('automation.group.rc.noAccess', { error: e?.description || e?.message || e }));
    id = to;
    chat = await api.getChat(id);
  }
  if (chat.type === 'channel' || chat.type === 'private') throw new Error(t('automation.group.rc.notGroup'));
  if (botId !== undefined) {
    const me = await api.getChatMember(id, botId).catch(() => undefined);
    if (!me || !['administrator', 'creator'].includes(me.status)) throw new Error(t('automation.group.rc.notAdmin'));
  }
  return { chatId: id, title: chat.title, username: chat.username, type: chat.type, isForum: chat.is_forum };
}
