import { events } from '../events.js';
import { log, warn } from '../log.js';

/** The parts of a Telegram `ChatMemberUpdated` update this module reads. */
export interface MyChatMemberUpdate {
  chat: { id: number; type: string; title?: string; is_forum?: boolean };
  from: { id: number; first_name?: string; last_name?: string; username?: string; is_bot?: boolean };
  old_chat_member: { status: string };
  new_chat_member: { status: string; user?: { id: number } };
}

const IN = new Set(['member', 'administrator', 'creator', 'restricted']);

/**
 * `my_chat_member`: the bot itself joined (or was promoted into) a group. Emits `chat.bot_added`;
 * when a sync hook denies it, the bot leaves the chat (Telegram's analogue of botmux's
 * "do not auto-start in this group"; bots cannot refuse an invitation otherwise).
 */
export async function onMyChatMember(u: MyChatMemberUpdate, api: { leaveChat(chatId: number): Promise<unknown> }, bot: string | undefined, selfId: number): Promise<void> {
  if (u.chat.type === 'private' || u.chat.type === 'channel') return;
  if (u.new_chat_member.user && u.new_chat_member.user.id !== selfId) return;
  const joined = IN.has(u.new_chat_member.status) && !IN.has(u.old_chat_member.status);
  if (!joined) return;
  const f = u.from;
  const payload = {
    bot,
    chatId: u.chat.id,
    operator: { id: f.id, name: [f.first_name, f.last_name].filter(Boolean).join(' ') || undefined, username: f.username, isBot: f.is_bot },
    chatTitle: u.chat.title,
    chatType: u.chat.type,
    isForum: u.chat.is_forum,
  };
  events.emit('chat.bot_added', payload);
  if (!events.hasGate('chat.bot_added')) return;
  const d = await events.gate('chat.bot_added', payload);
  if (d.allow) return;
  log(`chat.bot_added gate denied chat ${u.chat.id}${d.reason ? `: ${d.reason}` : ''}; leaving`);
  await api.leaveChat(u.chat.id).catch((e: any) => warn('leaveChat', e?.message || e));
}
