/**
 * /mention-mode and /oncall (botmux docs/zh/mention-mode.md, oncall.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { expandHome } from '../config.js';
import { t as tr } from '../i18n/index.js';
import { escapeHtml } from '../render.js';
import type { Store, Target } from '../store.js';
import { MENTION_MODES, type AccessGate, type MentionMode } from './gate.js';

const MODE_TEXT = (m: MentionMode): string => tr(`chat.modes.${m}`);

export interface ModeDeps {
  store: Store;
  gate: AccessGate;
  /** Privacy mode check: can this bot see unaddressed group messages here? */
  canReadAll?(bot: string, chatId: number): Promise<boolean | undefined>;
}

export async function mentionModeCommand(d: ModeDeps, t: Target & { bot: string }, arg: string, by: number, chatType?: string): Promise<string> {
  if (t.chatId > 0 || chatType === 'private') return tr('chat.modes.private');
  const a = arg.trim().toLowerCase();
  const cur = d.gate.mentionMode(t.bot, t.chatId);
  if (!a || a === 'status') {
    return tr('chat.modes.status', { mode: cur.mode, source: cur.source === 'chat' ? tr('chat.modes.sourceChat') : tr('chat.modes.sourceBot'), text: MODE_TEXT(cur.mode) });
  }
  if (['inherit', 'default', 'reset', 'clear'].includes(a)) {
    d.store.setChatSettings(t.chatId, { mentionMode: undefined }, t.bot);
    audit('mention_mode.set', { bot: t.bot, chatId: t.chatId, mode: 'inherit', by });
    return tr('chat.modes.inherited', { mode: d.gate.mentionMode(t.bot, t.chatId).mode });
  }
  if (!MENTION_MODES.includes(a as MentionMode)) return tr('chat.modes.usage');
  d.store.setChatSettings(t.chatId, { mentionMode: a as MentionMode }, t.bot);
  audit('mention_mode.set', { bot: t.bot, chatId: t.chatId, mode: a, by });
  let warn = '';
  if ((a === 'never' || a === 'ambient' || a === 'topic') && d.canReadAll && (await d.canReadAll(t.bot, t.chatId)) === false) {
    warn = tr('chat.modes.privacyWarn');
  }
  return tr('chat.modes.set', { mode: a, text: MODE_TEXT(a as MentionMode), warn });
}

const SUB: Record<string, 'bind' | 'unbind' | 'status'> = { bind: 'bind', 綁定: 'bind', unbind: 'unbind', 解綁: 'unbind', 解绑: 'unbind', status: 'status', 狀態: 'status', 状态: 'status', 绑定: 'bind' };

export function oncallCommand(d: ModeDeps, t: Target & { bot: string }, arg: string, by: number, admin = true): string {
  if (t.chatId > 0) return tr('chat.oncall.groupOnly');
  const [first = '', ...rest] = arg.trim().split(/\s+/);
  const sub = SUB[first.toLowerCase()] ?? (first ? undefined : 'status');
  const s = d.store.chatSettings(t.chatId, t.bot);
  if (sub === 'status' || !sub) {
    if (!sub) return tr('chat.oncall.usageAll');
    return s.oncall
      ? tr('chat.oncall.bound', { dir: escapeHtml(s.oncall.dir), auto: s.oncall.auto ? tr('chat.oncall.auto') : '' })
      : tr('chat.oncall.noneUsage');
  }
  if (!admin) return tr('chat.access.adminOnly', { cmd: 'oncall' });
  if (sub === 'unbind') {
    if (!s.oncall) return tr('chat.oncall.none');
    d.store.setChatSettings(t.chatId, { oncall: undefined, oncallReleased: true }, t.bot);
    audit('oncall.unbind', { bot: t.bot, chatId: t.chatId, by });
    return tr('chat.oncall.unbound');
  }
  const raw = rest.join(' ').trim();
  if (!raw) return tr('chat.oncall.usageBind');
  const dir = path.resolve(expandHome(raw));
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e: any) {
    return escapeHtml(tr('chat.oncall.mkdirFailed', { dir, msg: e?.message || e }));
  }
  if (!fs.statSync(dir).isDirectory()) return escapeHtml(tr('chat.oncall.notDir', { dir }));
  d.store.setChatSettings(t.chatId, { oncall: { dir, by, at: Date.now() }, oncallReleased: undefined }, t.bot);
  d.store.clearChatCwd(t.chatId, t.bot);
  audit('oncall.bind', { bot: t.bot, chatId: t.chatId, by });
  return tr('chat.oncall.done', { dir: escapeHtml(dir) });
}
