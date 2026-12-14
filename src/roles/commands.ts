/**
 * `/role` (botmux docs/zh/roles.md):
 *   /role                         effective role and where it comes from
 *   /role raw                     this chat's own role text
 *   /role set <md>                this chat's role (keeps the mode)
 *   /role set-mode append|replace [md]
 *   /role inject every|first|inherit
 *   /role delete                  back to the default role
 *   /role team | team set <md> | team delete     the bot's default role
 *   /role cap | cap set <text> | cap clear       capability tag (tgmux bots / roster)
 *   /role profile list | show <n> [--all] | set <n> <md> | save <n> | delete <n> | apply <n> [--preview] [--force] [--quiet]
 */
import { audit } from '../audit.js';
import { escapeHtml } from '../render.js';
import type { Target } from '../store.js';
import { CAP_MAX, type RoleStore } from './store.js';

const show = (t: string, max = 3500) => `<pre>${escapeHtml(t.length > max ? t.slice(0, max) + '\n…' : t)}</pre>`;

export function roleCommand(roles: RoleStore, t: Target & { bot: string }, rawArg: string, by: number): string {
  const bot = t.bot;
  const chatId = t.chatId;
  const m = rawArg.match(/^\s*(\S*)\s*([\s\S]*)$/)!;
  const sub = m[1].toLowerCase();
  const rest = m[2];
  const who = String(by);
  const after = (inject: string) => (inject === 'first' ? '\n<i>注入方式是「僅首輪」：新會話或 /restart 後生效。</i>' : '\n<i>從下一則訊息開始生效。</i>');
  switch (sub) {
    case '': {
      const e = roles.effective(bot, chatId);
      if (e.source === 'none') return '目前沒有角色設定。\n用法：/role set &lt;Markdown&gt;（本群）、/role team set &lt;Markdown&gt;（bot 預設）';
      const src = e.source === 'chat' ? '本群角色（覆蓋預設）' : e.source === 'append' ? '預設角色 + 本群角色（追加）' : 'bot 預設角色';
      return `<b>目前生效的角色</b>：${src}，注入方式：${e.inject === 'every' ? '每輪' : '僅首輪'}${e.truncated ? '（超過 32 KiB，已截斷）' : ''}\n${show(e.text)}`;
    }
    case 'raw': {
      const own = roles.text(bot, chatId);
      const mode = roles.meta(bot, chatId).mode ?? 'replace';
      return own ? `<b>本群角色原文</b>（模式：${mode}）\n${show(own)}` : `本群沒有自己的角色（模式：${mode}），沿用 bot 預設角色。`;
    }
    case 'set': {
      if (!rest.trim()) return '用法：/role set &lt;Markdown&gt;（可多行）';
      roles.set(bot, chatId, rest, { by: who });
      audit('role.set', { bot, chatId, by });
      const e = roles.effective(bot, chatId);
      return `✅ 已更新本群角色（模式：${roles.meta(bot, chatId).mode ?? 'replace'}）${e.truncated ? '\n⚠️ 生效內容超過 32 KiB，已截斷。' : ''}${after(e.inject)}`;
    }
    case 'set-mode':
    case 'set_mode': {
      const mm = rest.match(/^\s*(append|replace)\b\s*([\s\S]*)$/i);
      if (!mm) return '用法：/role set-mode append|replace [Markdown]';
      const mode = mm[1].toLowerCase() as 'append' | 'replace';
      if (mm[2].trim()) roles.set(bot, chatId, mm[2], { mode, by: who });
      else roles.setMeta(bot, chatId, { mode });
      audit('role.mode', { bot, chatId, mode, by });
      return `✅ 本群角色模式：${mode === 'append' ? '追加在預設角色後面' : '覆蓋預設角色'}${after(roles.effective(bot, chatId).inject)}`;
    }
    case 'inject': {
      const a = rest.trim().toLowerCase();
      if (!['every', 'first', 'inherit'].includes(a)) return '用法：/role inject every | first | inherit\nevery：每則訊息都帶角色（預設）；first：只在會話開始時注入一次，省 token。';
      roles.setMeta(bot, chatId, { inject: a === 'inherit' ? null : (a as 'every' | 'first') });
      audit('role.inject', { bot, chatId, inject: a, by });
      return `✅ 本群角色注入方式：${a === 'inherit' ? '跟隨 bot 預設' : a === 'every' ? '每輪' : '僅首輪（新會話或 /restart 後生效）'}`;
    }
    case 'delete': {
      const ok = roles.delete(bot, chatId, who);
      audit('role.delete', { bot, chatId, by });
      return ok ? '已刪除本群角色，回到 bot 預設角色。' : '本群沒有自己的角色。';
    }
    case 'team': {
      const tm = rest.match(/^\s*(\S*)\s*([\s\S]*)$/)!;
      const s2 = tm[1].toLowerCase();
      if (!s2) {
        const d = roles.text(bot);
        return d ? `<b>bot 預設角色</b>\n${show(d)}` : 'bot 沒有預設角色。用法：/role team set &lt;Markdown&gt;';
      }
      if (s2 === 'set') {
        if (!tm[2].trim()) return '用法：/role team set &lt;Markdown&gt;';
        roles.set(bot, undefined, tm[2], { by: who });
        audit('role.team_set', { bot, by });
        return '✅ 已更新 bot 預設角色（所有沒有自己角色的聊天都會用它）。';
      }
      if (s2 === 'delete') {
        audit('role.team_delete', { bot, by });
        return roles.delete(bot, undefined, who) ? '已刪除 bot 預設角色。' : 'bot 沒有預設角色。';
      }
      return '用法：/role team | /role team set &lt;Markdown&gt; | /role team delete';
    }
    case 'cap': {
      const cm = rest.match(/^\s*(\S*)\s*([\s\S]*)$/)!;
      const s2 = cm[1].toLowerCase();
      if (!s2) {
        const c = roles.cap(bot);
        return c ? `能力標籤：${escapeHtml(c)}` : `沒有能力標籤。用法：/role cap set &lt;一句話，最多 ${CAP_MAX} 字&gt;`;
      }
      if (s2 === 'set') {
        if (!cm[2].trim()) return '用法：/role cap set &lt;一句話&gt;';
        try {
          roles.setCap(bot, cm[2]);
        } catch (e: any) {
          return escapeHtml(e.message);
        }
        audit('role.cap', { bot, by });
        return `✅ 能力標籤：${escapeHtml(roles.cap(bot) ?? '')}（tgmux bots 會顯示）`;
      }
      if (s2 === 'clear') {
        roles.setCap(bot, undefined);
        return '已清除能力標籤。';
      }
      return '用法：/role cap | /role cap set &lt;一句話&gt; | /role cap clear';
    }
    case 'profile':
      return profileCommand(roles, t, rest, by);
    default:
      return ROLE_HELP;
  }
}

export const ROLE_HELP = `<b>/role</b> 角色（人設）
/role 查看目前生效的角色
/role raw 本群角色原文
/role set &lt;Markdown&gt; 設定本群角色
/role set-mode append|replace [Markdown] 追加或覆蓋預設角色
/role inject every|first|inherit 每輪注入或僅首輪
/role delete 刪除本群角色
/role team [set &lt;Markdown&gt;|delete] bot 預設角色
/role cap [set &lt;一句話&gt;|clear] 能力標籤
/role profile list|show|set|save|delete|apply 角色配置集`;

function profileCommand(roles: RoleStore, t: Target & { bot: string }, arg: string, by: number): string {
  const bot = t.bot;
  const m = arg.match(/^\s*(\S*)\s*(\S*)\s*([\s\S]*)$/)!;
  const sub = m[1].toLowerCase();
  const name = m[2];
  const rest = m[3];
  try {
    switch (sub) {
      case 'list': {
        const all = roles.profiles();
        if (!all.length) return '沒有角色配置集。用法：/role profile set &lt;名稱&gt; &lt;Markdown&gt; 或 /role profile save &lt;名稱&gt;';
        return `<b>角色配置集</b>\n${all.map((n) => `• <code>${escapeHtml(n)}</code>${roles.profile(n)?.[bot] ? '' : '（沒有本 bot 的條目）'}`).join('\n')}`;
      }
      case 'show': {
        if (!name) return '用法：/role profile show &lt;名稱&gt; [--all]';
        const p = roles.profile(name);
        if (!p) return `沒有配置集 ${escapeHtml(name)}。`;
        if (/--all/.test(rest)) return Object.entries(p).map(([b, x]) => `<b>${escapeHtml(b)}</b>\n${show(x, 1500)}`).join('\n') || '（空）';
        return p[bot] ? `<b>${escapeHtml(name)}</b> · ${escapeHtml(bot)}\n${show(p[bot])}` : `配置集 ${escapeHtml(name)} 沒有本 bot 的條目。`;
      }
      case 'set': {
        if (!name || !rest.trim()) return '用法：/role profile set &lt;名稱&gt; &lt;Markdown&gt;';
        roles.setProfileEntry(name, bot, rest);
        audit('role.profile_set', { bot, profile: name, by });
        return `✅ 已寫入配置集 <code>${escapeHtml(name)}</code> 的本 bot 條目。`;
      }
      case 'save': {
        if (!name) return '用法：/role profile save &lt;名稱&gt;';
        const e = roles.effective(bot, t.chatId);
        if (!e.text) return '目前沒有生效的角色可以存。';
        roles.setProfileEntry(name, bot, e.text);
        audit('role.profile_save', { bot, profile: name, by });
        return `✅ 已把目前生效的角色存進配置集 <code>${escapeHtml(name)}</code>。`;
      }
      case 'delete': {
        if (!name) return '用法：/role profile delete &lt;名稱&gt;';
        if (!roles.profile(name)?.[bot]) return `配置集 ${escapeHtml(name)} 沒有本 bot 的條目。`;
        roles.setProfileEntry(name, bot, undefined);
        audit('role.profile_delete', { bot, profile: name, by });
        return `已刪除配置集 <code>${escapeHtml(name)}</code> 的本 bot 條目。`;
      }
      case 'apply': {
        if (!name) return '用法：/role profile apply &lt;名稱&gt; [--preview] [--force] [--quiet]';
        const p = roles.profile(name);
        if (!p) return `沒有配置集 ${escapeHtml(name)}。`;
        const text = p[bot];
        if (!text) return /--quiet/.test(rest) ? '' : `配置集 ${escapeHtml(name)} 沒有本 bot 的條目，繼續用預設角色。`;
        const existing = roles.text(bot, t.chatId);
        if (/--preview/.test(rest)) return `${existing ? '⚠️ 本群已有角色，套用需要 --force。\n' : ''}<b>將套用</b>\n${show(text)}`;
        if (existing && !/--force/.test(rest)) return '本群已經有自己的角色；要覆蓋請加 --force。';
        roles.set(bot, t.chatId, text, { mode: 'replace', by: String(by) });
        audit('role.profile_apply', { bot, chatId: t.chatId, profile: name, by });
        return /--quiet/.test(rest) ? '' : `✅ 已把配置集 <code>${escapeHtml(name)}</code> 套用為本群角色（覆蓋模式）。`;
      }
      default:
        return '用法：/role profile list | show &lt;名稱&gt; [--all] | set &lt;名稱&gt; &lt;Markdown&gt; | save &lt;名稱&gt; | delete &lt;名稱&gt; | apply &lt;名稱&gt; [--preview] [--force] [--quiet]';
    }
  } catch (e: any) {
    return escapeHtml(e?.message || String(e));
  }
}
