/**
 * /mention-mode and /oncall (botmux docs/zh/mention-mode.md, oncall.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { expandHome } from '../config.js';
import { escapeHtml } from '../render.js';
import type { Store, Target } from '../store.js';
import { MENTION_MODES, type AccessGate, type MentionMode } from './gate.js';

const MODE_TEXT: Record<MentionMode, string> = {
  always: '必須 @：每次都要 @ 我或回覆我的訊息（預設；我已接手的 Forum 話題裡可以免 @ 接著聊）',
  topic: '話題內免 @：我已接手的 Forum 話題裡免 @；只 @ 了別人時我讓路',
  never: '全群免 @：群裡有對話權的人說什麼我都回',
  ambient: '免 @、讓路：和 never 一樣免 @，但訊息 @ 了別人（人或 bot）而沒 @ 我時保持安靜',
};

export interface ModeDeps {
  store: Store;
  gate: AccessGate;
  /** Privacy mode check: can this bot see unaddressed group messages here? */
  canReadAll?(bot: string, chatId: number): Promise<boolean | undefined>;
}

export async function mentionModeCommand(d: ModeDeps, t: Target & { bot: string }, arg: string, by: number, chatType?: string): Promise<string> {
  if (t.chatId > 0 || chatType === 'private') return '私聊天然不需要 @，不用設定。';
  const a = arg.trim().toLowerCase();
  const cur = d.gate.mentionMode(t.bot, t.chatId);
  if (!a || a === 'status') {
    return `本群 @ 策略：<b>${cur.mode}</b>（${cur.source === 'chat' ? '本群設定' : '跟隨 bot 預設'}）\n${MODE_TEXT[cur.mode]}\n用法：/mention_mode always | topic | never | ambient | inherit`;
  }
  if (['inherit', 'default', 'reset', 'clear'].includes(a)) {
    d.store.setChatSettings(t.chatId, { mentionMode: undefined }, t.bot);
    audit('mention_mode.set', { bot: t.bot, chatId: t.chatId, mode: 'inherit', by });
    return `已恢復跟隨 bot 預設：<b>${d.gate.mentionMode(t.bot, t.chatId).mode}</b>。`;
  }
  if (!MENTION_MODES.includes(a as MentionMode)) return '用法：/mention_mode always | topic | never | ambient | status | inherit';
  d.store.setChatSettings(t.chatId, { mentionMode: a as MentionMode }, t.bot);
  audit('mention_mode.set', { bot: t.bot, chatId: t.chatId, mode: a, by });
  let warn = '';
  if ((a === 'never' || a === 'ambient' || a === 'topic') && d.canReadAll && (await d.canReadAll(t.bot, t.chatId)) === false) {
    warn = '\n⚠️ 這個 bot 開著 Telegram 隱私模式（privacy mode），在群組裡只看得到指令、@ 和回覆它的訊息，免 @ 不會生效。請在 @BotFather 用 /setprivacy 關閉，或把 bot 設成群組管理員，再把 bot 移出後重新加入。';
  }
  return `已把本群 @ 策略設為 <b>${a}</b>：${MODE_TEXT[a as MentionMode]}\n<i>免 @ 不等於免授權：沒有對話權的人照樣會被擋。</i>${warn}`;
}

const SUB: Record<string, 'bind' | 'unbind' | 'status'> = { bind: 'bind', 綁定: 'bind', unbind: 'unbind', 解綁: 'unbind', 解绑: 'unbind', status: 'status', 狀態: 'status', 状态: 'status', 绑定: 'bind' };

export function oncallCommand(d: ModeDeps, t: Target & { bot: string }, arg: string, by: number): string {
  if (t.chatId > 0) return 'Oncall 只能在群組裡用。';
  const [first = '', ...rest] = arg.trim().split(/\s+/);
  const sub = SUB[first.toLowerCase()] ?? (first ? undefined : 'status');
  const s = d.store.chatSettings(t.chatId, t.bot);
  if (sub === 'status' || !sub) {
    if (!sub) return '用法：/oncall bind &lt;目錄&gt; | unbind | status';
    return s.oncall
      ? `本群已綁定 oncall：<code>${escapeHtml(s.oncall.dir)}</code>${s.oncall.auto ? '（bot 預設自動綁定）' : ''}\n群裡每個人都能直接找我（不限則數）；新會話從這個目錄開始。`
      : '本群沒有綁定 oncall。用法：/oncall bind &lt;目錄&gt;';
  }
  if (sub === 'unbind') {
    if (!s.oncall) return '本群沒有綁定 oncall。';
    d.store.setChatSettings(t.chatId, { oncall: undefined, oncallReleased: true }, t.bot);
    audit('oncall.unbind', { bot: t.bot, chatId: t.chatId, by });
    return '已解除 oncall：之後只有 allowedUsers 和被授權的人能和我對話，新會話回到預設目錄。（bot 預設的自動綁定不會再綁回這個群。）';
  }
  const raw = rest.join(' ').trim();
  if (!raw) return '用法：/oncall bind &lt;目錄&gt;';
  const dir = path.resolve(expandHome(raw));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e: any) {
    return escapeHtml(`無法建立目錄 ${dir}：${e?.message || e}`);
  }
  if (!fs.statSync(dir).isDirectory()) return escapeHtml(`不是目錄：${dir}`);
  d.store.setChatSettings(t.chatId, { oncall: { dir, by, at: Date.now() }, oncallReleased: undefined }, t.bot);
  d.store.clearChatCwd(t.chatId, t.bot);
  audit('oncall.bind', { bot: t.bot, chatId: t.chatId, by });
  return `✅ 已綁定 oncall：<code>${escapeHtml(dir)}</code>\n群裡每個人都能直接 @ 我提問（不限則數）；新會話從這個目錄開始。/cd、/restart、按鈕等操作仍只限 allowedUsers。`;
}
