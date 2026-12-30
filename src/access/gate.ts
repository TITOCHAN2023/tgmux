/**
 * Who may talk to a bot and who may operate it (botmux canTalk / canOperate, docs/zh/permissions.md).
 *
 *   operate = allowedUsers (the bot's own list when set): every command and button
 *   talk    = operate, or: oncall group, whole-chat grant (bare /grant), a chat / global grant
 *             (quota + expiry), p2pOpen (private chats)
 *   blocked = config blockedUsers or a dashboard block; never applies to allowedUsers / admins
 *
 * Mention policy (docs/zh/mention-mode.md) lives here too: whether an unaddressed group message
 * is for this bot.
 */
import fs from 'node:fs';
import { adminsFor } from '../admin.js';
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import { expandHome } from '../config.js';
import type { Store } from '../store.js';
import type { GrantStore } from './grants.js';
import { idList, opt } from './opts.js';
import { t } from '../i18n/index.js';

export type Via = 'operator' | 'oncall' | 'chatAll' | 'grant' | 'global' | 'p2pOpen' | 'bot';

export interface TalkVerdict {
  ok: boolean;
  /** May operate (allowedUsers). */
  operator: boolean;
  via?: Via;
  blocked?: boolean;
}

export type MentionMode = 'always' | 'topic' | 'never' | 'ambient';
export const MENTION_MODES: MentionMode[] = ['always', 'topic', 'never', 'ambient'];

/** Commands everyone who may talk can use (the rest need operate unless canTalkDaemonCommands lists them). */
const TALK_COMMANDS = new Set(['help', 'start', 'dash', 'feedback']);

export class AccessGate {
  constructor(
    private d: {
      cfg: Config;
      store: Store;
      grants: GrantStore;
    },
  ) {}

  private get cfg() {
    return this.d.cfg;
  }

  /** Blocked here? Operators and admins are never blocked. */
  blocked(bot: string, chatId: number, userId: number, operator: boolean): boolean {
    if (operator || adminsFor(this.cfg, bot).includes(userId)) return false;
    if (idList(opt(this.cfg, bot, 'blockedUsers')).includes(userId)) return true;
    return this.d.grants.isBlocked(bot, chatId, userId);
  }

  /** Talk / operate verdict for a human (or allowed bot) message. `operator`: the user is in the bot's allow-list. */
  talk(bot: string, chatId: number, userId: number, operator: boolean): TalkVerdict {
    if (this.blocked(bot, chatId, userId, operator)) return { ok: false, operator: false, blocked: true };
    if (operator) return { ok: true, operator: true, via: 'operator' };
    const group = chatId < 0;
    if (group) {
      if (this.oncallDir(bot, chatId)) return { ok: true, operator: false, via: 'oncall' };
      if (this.d.grants.chatAll(bot, chatId)) return { ok: true, operator: false, via: 'chatAll' };
    }
    const g = this.d.grants.find(bot, chatId, userId);
    if (g) return { ok: true, operator: false, via: g.scope === 'chat' ? 'grant' : 'global' };
    if (!group && opt(this.cfg, bot, 'p2pOpen')) return { ok: true, operator: false, via: 'p2pOpen' };
    return { ok: false, operator: false };
  }

  /** One accepted message: counts against a quota grant. */
  consume(bot: string, chatId: number, userId: number, v: TalkVerdict): void {
    if (v.via === 'grant' || v.via === 'global') this.d.grants.consume(bot, chatId, userId, v.via === 'grant' ? 'chat' : 'global');
  }

  /**
   * May this command run? undefined = yes, else the refusal (zh-TW).
   * `known`: a tgmux command; unknown slash commands go to the CLI and only need talk access
   * (guests with restrictGrantCommands may not send any).
   */
  command(bot: string, cmd: string, arg: string, v: TalkVerdict, known: boolean, ownSession?: boolean): string | undefined {
    if (v.operator) return undefined;
    const guest = v.via === 'grant' || v.via === 'global';
    if (guest && opt(this.cfg, bot, 'restrictGrantCommands')) return t('chat.gate.noCommands');
    if (!known) return undefined;
    const c = cmd.toLowerCase();
    const a = arg.trim().toLowerCase();
    if (TALK_COMMANDS.has(c)) return undefined;
    const extra = (opt(this.cfg, bot, 'canTalkDaemonCommands') ?? []).map((x) => String(x).replace(/^\//, '').replace(/-/g, '_').toLowerCase());
    if (extra.includes(c)) return undefined;
    // Read-only forms.
    if (c === 'mention_mode' && (!a || a === 'status')) return undefined;
    if (c === 'role' && (!a || a === 'raw' || a === 'team' || a === 'cap' || /^profile\s+(list|show)\b/.test(a))) return undefined;
    if (c === 'assistant' && (!a || a === 'status' || (a === 'claim' && !guest))) return undefined; // a passing guest does not become the owner
    // botmux: the topic starter may close their own per-topic session.
    if (c === 'close' && ownSession) return undefined;
    return t('chat.gate.needOperator');
  }

  // ---------------------------------------------------------------- oncall

  oncallDir(bot: string, chatId: number): string | undefined {
    if (chatId > 0) return undefined;
    return this.d.store.chatSettings(chatId, bot).oncall?.dir;
  }

  /** defaultOncall: bind a group once a user of the bot added it there or speaks there (never after an unbind). */
  autoOncall(bot: string, chatId: number): boolean {
    if (chatId > 0) return false;
    const d = opt(this.cfg, bot, 'defaultOncall');
    if (!d?.enabled || !d.workingDir) return false;
    const s = this.d.store.chatSettings(chatId, bot);
    if (s.oncall || s.oncallReleased) return false;
    const dir = expandHome(d.workingDir);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
    this.d.store.setChatSettings(chatId, { oncall: { dir, at: Date.now(), auto: true } }, bot);
    audit('oncall.autobind', { bot, chatId });
    return true;
  }

  // ---------------------------------------------------------------- mention policy

  mentionMode(bot: string, chatId: number): { mode: MentionMode; source: 'chat' | 'bot' } {
    const own = this.d.store.chatSettings(chatId, bot).mentionMode;
    if (own && MENTION_MODES.includes(own)) return { mode: own, source: 'chat' };
    const def = opt(this.cfg, bot, 'regularGroupMentionMode');
    return { mode: def && MENTION_MODES.includes(def) ? def : 'always', source: 'bot' };
  }

  soloBypass(bot: string): boolean {
    return opt(this.cfg, bot, 'soloGroupMentionBypass') !== false;
  }
}

/**
 * Is an unaddressed group message for this bot? (Explicit @, replies to the bot and commands are
 * decided by the caller.) `continues`: a forum topic where this bot already has a session.
 * `mentionsOthers`: the message @-mentions someone else and not this bot (botmux "點名讓路").
 * `solo`: the group has one human and this bot.
 */
export function implicitlyAddressed(o: { mode: MentionMode; continues: boolean; mentionsOthers: boolean; solo?: boolean; soloBypass: boolean }): boolean {
  if (o.mode === 'never') return true;
  if (o.mentionsOthers) return false;
  if (o.mode === 'ambient') return true;
  // always / topic: a topic this bot already runs continues without @ (Telegram forum topics).
  if (o.continues) return true;
  return !!o.solo && o.soloBypass;
}
