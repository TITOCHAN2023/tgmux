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
import { t as tr } from '../i18n/index.js';
import { escapeHtml } from '../render.js';
import type { Target } from '../store.js';
import { CAP_MAX, type RoleStore } from './store.js';

const show = (t: string, max = 3500) => `<pre>${escapeHtml(t.length > max ? t.slice(0, max) + '\n…' : t)}</pre>`;

export function roleCommand(roles: RoleStore, t: Target & { bot: string }, rawArg: string, by: number, admin = true): string {
  const bot = t.bot;
  const chatId = t.chatId;
  const m = rawArg.match(/^\s*(\S*)\s*([\s\S]*)$/)!;
  const sub = m[1].toLowerCase();
  const rest = m[2];
  const who = String(by);
  const after = (inject: string) => (inject === 'first' ? tr('chat.role.afterFirst') : tr('chat.role.afterNext'));
  switch (sub) {
    case '': {
      const e = roles.effective(bot, chatId);
      if (e.source === 'none') return tr('chat.role.none');
      const src = e.source === 'chat' ? tr('chat.role.src.chat') : e.source === 'append' ? tr('chat.role.src.append') : tr('chat.role.src.bot');
      return tr('chat.role.effective', { src, inject: e.inject === 'every' ? tr('chat.role.every') : tr('chat.role.first'), truncated: e.truncated ? tr('chat.role.truncated') : '', text: show(e.text) });
    }
    case 'raw': {
      const own = roles.text(bot, chatId);
      const mode = roles.meta(bot, chatId).mode ?? 'replace';
      return own ? tr('chat.role.raw', { mode, text: show(own) }) : tr('chat.role.rawNone', { mode });
    }
    case 'set': {
      if (!rest.trim()) return tr('chat.role.setUsage');
      roles.set(bot, chatId, rest, { by: who });
      audit('role.set', { bot, chatId, by });
      const e = roles.effective(bot, chatId);
      return tr('chat.role.setDone', { mode: roles.meta(bot, chatId).mode ?? 'replace', warn: e.truncated ? tr('chat.role.setTruncated') : '', after: after(e.inject) });
    }
    case 'set-mode':
    case 'set_mode': {
      const mm = rest.match(/^\s*(append|replace)\b\s*([\s\S]*)$/i);
      if (!mm) return tr('chat.role.modeUsage');
      const mode = mm[1].toLowerCase() as 'append' | 'replace';
      if (mm[2].trim()) roles.set(bot, chatId, mm[2], { mode, by: who });
      else roles.setMeta(bot, chatId, { mode });
      audit('role.mode', { bot, chatId, mode, by });
      return tr('chat.role.modeDone', { mode: mode === 'append' ? tr('chat.role.modeAppend') : tr('chat.role.modeReplace'), after: after(roles.effective(bot, chatId).inject) });
    }
    case 'inject': {
      const a = rest.trim().toLowerCase();
      if (!['every', 'first', 'inherit'].includes(a)) return tr('chat.role.injectUsage');
      roles.setMeta(bot, chatId, { inject: a === 'inherit' ? null : (a as 'every' | 'first') });
      audit('role.inject', { bot, chatId, inject: a, by });
      return tr('chat.role.injectDone', { v: a === 'inherit' ? tr('chat.role.injectInherit') : a === 'every' ? tr('chat.role.every') : tr('chat.role.injectFirst') });
    }
    case 'delete': {
      const ok = roles.delete(bot, chatId, who);
      audit('role.delete', { bot, chatId, by });
      return ok ? tr('chat.role.deleted') : tr('chat.role.noOwn');
    }
    case 'team': {
      const tm = rest.match(/^\s*(\S*)\s*([\s\S]*)$/)!;
      const s2 = tm[1].toLowerCase();
      if (!s2) {
        const d = roles.text(bot);
        return d ? tr('chat.role.team', { text: show(d) }) : tr('chat.role.teamNone');
      }
      if (!admin && ['set', 'delete'].includes(s2)) return tr('chat.gate.needAdmin');
      if (s2 === 'set') {
        if (!tm[2].trim()) return tr('chat.role.teamSetUsage');
        roles.set(bot, undefined, tm[2], { by: who });
        audit('role.team_set', { bot, by });
        return tr('chat.role.teamSet');
      }
      if (s2 === 'delete') {
        audit('role.team_delete', { bot, by });
        return roles.delete(bot, undefined, who) ? tr('chat.role.teamDeleted') : tr('chat.role.teamNoneShort');
      }
      return tr('chat.role.teamUsage');
    }
    case 'cap': {
      const cm = rest.match(/^\s*(\S*)\s*([\s\S]*)$/)!;
      const s2 = cm[1].toLowerCase();
      if (!s2) {
        const c = roles.cap(bot);
        return c ? tr('chat.role.cap', { cap: escapeHtml(c) }) : tr('chat.role.capNone', { n: CAP_MAX });
      }
      if (!admin && ['set', 'clear'].includes(s2)) return tr('chat.gate.needAdmin');
      if (s2 === 'set') {
        if (!cm[2].trim()) return tr('chat.role.capSetUsage');
        try {
          roles.setCap(bot, cm[2]);
        } catch (e: any) {
          return escapeHtml(e.message);
        }
        audit('role.cap', { bot, by });
        return tr('chat.role.capSet', { cap: escapeHtml(roles.cap(bot) ?? '') });
      }
      if (s2 === 'clear') {
        roles.setCap(bot, undefined);
        return tr('chat.role.capCleared');
      }
      return tr('chat.role.capUsage');
    }
    case 'profile':
      return profileCommand(roles, t, rest, by, admin);
    default:
      return roleHelp();
  }
}

export function roleHelp(): string {
  return tr('chat.role.help');
}

function profileCommand(roles: RoleStore, t: Target & { bot: string }, arg: string, by: number, admin: boolean): string {
  const bot = t.bot;
  const m = arg.match(/^\s*(\S*)\s*(\S*)\s*([\s\S]*)$/)!;
  const sub = m[1].toLowerCase();
  const name = m[2];
  const rest = m[3];
  if (!admin && ['set', 'save', 'delete'].includes(sub)) return tr('chat.gate.needAdmin');
  try {
    switch (sub) {
      case 'list': {
        const all = roles.profiles();
        if (!all.length) return tr('chat.role.p.listNone');
        return tr('chat.role.p.list', { items: all.map((n) => `• <code>${escapeHtml(n)}</code>${roles.profile(n)?.[bot] ? '' : tr('chat.role.p.noEntryShort')}`).join('\n') });
      }
      case 'show': {
        if (!name) return tr('chat.role.p.showUsage');
        const p = roles.profile(name);
        if (!p) return tr('chat.role.p.notFound', { name: escapeHtml(name) });
        if (/--all/.test(rest)) return Object.entries(p).map(([b, x]) => `<b>${escapeHtml(b)}</b>\n${show(x, 1500)}`).join('\n') || tr('chat.role.p.empty');
        return p[bot] ? `<b>${escapeHtml(name)}</b> · ${escapeHtml(bot)}\n${show(p[bot])}` : tr('chat.role.p.noEntry', { name: escapeHtml(name) });
      }
      case 'set': {
        if (!name || !rest.trim()) return tr('chat.role.p.setUsage');
        roles.setProfileEntry(name, bot, rest);
        audit('role.profile_set', { bot, profile: name, by });
        return tr('chat.role.p.set', { name: escapeHtml(name) });
      }
      case 'save': {
        if (!name) return tr('chat.role.p.saveUsage');
        const e = roles.effective(bot, t.chatId);
        if (!e.text) return tr('chat.role.p.nothingToSave');
        roles.setProfileEntry(name, bot, e.text);
        audit('role.profile_save', { bot, profile: name, by });
        return tr('chat.role.p.saved', { name: escapeHtml(name) });
      }
      case 'delete': {
        if (!name) return tr('chat.role.p.deleteUsage');
        if (!roles.profile(name)?.[bot]) return tr('chat.role.p.noEntry', { name: escapeHtml(name) });
        roles.setProfileEntry(name, bot, undefined);
        audit('role.profile_delete', { bot, profile: name, by });
        return tr('chat.role.p.deleted', { name: escapeHtml(name) });
      }
      case 'apply': {
        if (!name) return tr('chat.role.p.applyUsage');
        const p = roles.profile(name);
        if (!p) return tr('chat.role.p.notFound', { name: escapeHtml(name) });
        const text = p[bot];
        if (!text) return /--quiet/.test(rest) ? '' : tr('chat.role.p.noEntryDefault', { name: escapeHtml(name) });
        const existing = roles.text(bot, t.chatId);
        if (/--preview/.test(rest)) return tr('chat.role.p.preview', { warn: existing ? tr('chat.role.p.previewWarn') : '', text: show(text) });
        if (existing && !/--force/.test(rest)) return tr('chat.role.p.needForce');
        roles.set(bot, t.chatId, text, { mode: 'replace', by: String(by) });
        audit('role.profile_apply', { bot, chatId: t.chatId, profile: name, by });
        return /--quiet/.test(rest) ? '' : tr('chat.role.p.applied', { name: escapeHtml(name) });
      }
      default:
        return tr('chat.role.p.usage');
    }
  } catch (e: any) {
    return escapeHtml(e?.message || String(e));
  }
}
