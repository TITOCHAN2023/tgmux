/**
 * `/admin ...` in Telegram, for users in `admins`:
 *   users | pair | revoke <id> | promote <id> | demote <id> | sessions | kill <id>
 * Changes go to config.json through the same atomic writer pairing uses (updateConfigFile),
 * are applied to the live config at once (tg.ts listens on `accessEvents`), and are audited.
 */
import { EventEmitter } from 'node:events';
import { audit } from './audit.js';
import type { Config } from './config.js';
import type { SessionView } from './manager.js';
import { formatCode, mintPairingCode, PAIR_TTL_MS, updateConfigFile } from './pairing.js';
import { ownList } from './access/opts.js';

export { ownList };
import { escapeHtml } from './render.js';
import { t } from './i18n/index.js';
import type { Target } from './store.js';

/**
 * `revoke` (uid, bot?): drop the user from every bot's allow-list now, or from that bot's only. `allow`: a user was added.
 * `admins` (): an admin list changed (promote / demote / revoke / first pairing): bots refresh
 * their per-role command menus (tg.ts).
 */
export const accessEvents = new EventEmitter();
accessEvents.setMaxListeners(50);

export interface AdminDeps {
  /** Live config (mutated in place so every reader sees the change). */
  cfg: Pick<Config, 'allowedUsers' | 'admins' | 'bots'>;
  sessions(): SessionView[];
  closeById(id: string): Promise<boolean>;
  /** Private message to a user; rejects when Telegram refuses (user never /start-ed the bot). */
  dm(userId: number, html: string): Promise<void>;
  now?: () => number;
}

export interface AdminCaller {
  userId: number;
  target: Target;
  isPrivate: boolean;
  /** Bot the command was sent to (multi-bot): its own `admins` list applies when it has one. */
  bot?: string;
}

/** /admin usage (in the caller's locale). */
export function adminHelp(): string {
  return t('chat.admin.help');
}

type AccessCfg = Pick<Config, 'admins' | 'allowedUsers'> & { bots?: Config['bots'] };

function botEntry(cfg: { bots?: Config['bots'] }, bot?: string) {
  if (!bot) return undefined;
  return cfg.bots?.find((b) => String(b.name).toLowerCase() === bot.toLowerCase());
}

/** The bot has its own admin list (non-empty `bots[].admins`); otherwise the global `admins` apply. */
export function hasOwnAdmins(cfg: { bots?: Config['bots'] }, bot?: string): boolean {
  return ownList(botEntry(cfg, bot)?.admins);
}

/** The bot has its own allow-list (non-empty `bots[].allowedUsers`); otherwise the global list applies. */
export function hasOwnUsers(cfg: { bots?: Config['bots'] }, bot?: string): boolean {
  return ownList(botEntry(cfg, bot)?.allowedUsers);
}

/** Live admin list of a bot: its own non-empty `bots[].admins`, else the global `admins`. */
export function adminsFor(cfg: Pick<Config, 'admins'> & { bots?: Config['bots'] }, bot?: string): number[] {
  const own = botEntry(cfg, bot)?.admins;
  return ownList(own) ? own : cfg.admins;
}

/** Live allow-list of a bot: its own non-empty `bots[].allowedUsers`, else the global list. */
export function allowedFor(cfg: AccessCfg, bot?: string): number[] {
  const own = botEntry(cfg, bot)?.allowedUsers;
  return ownList(own) ? own : cfg.allowedUsers;
}

export function isAdmin(cfg: Pick<Config, 'admins'> & { bots?: Config['bots'] }, userId: number, bot?: string): boolean {
  return adminsFor(cfg, bot).includes(userId);
}

/** Admins of the bot; where no admin is configured at all, every user of the bot is one. */
export function mayAdminister(cfg: AccessCfg & Pick<Config, 'admins'>, userId: number, bot?: string): boolean {
  const list = adminsFor(cfg, bot);
  return (list.length ? list : allowedFor(cfg, bot)).includes(userId);
}

/** Bots whose own allow-list holds nobody but `uid`: without them the list is empty, which means the global one. */
function onlyUserOf(cfg: { bots?: Config['bots'] }, uid: number, bot?: string): string[] {
  return (cfg.bots ?? [])
    .filter((b) => (!bot || String(b.name).toLowerCase() === bot.toLowerCase()) && ownList(b.allowedUsers) && b.allowedUsers.every((x) => x === uid))
    .map((b) => String(b.name));
}

function nums(v: unknown): number[] {
  return (Array.isArray(v) ? v : []).map(Number).filter(Number.isFinite);
}

function removeIn(arr: number[] | undefined, id: number): void {
  if (!arr) return;
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i] === id) arr.splice(i, 1);
}

function parseUserId(s: string | undefined): number | undefined {
  const n = Number((s ?? '').trim());
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

export async function adminCommand(deps: AdminDeps, who: AdminCaller, arg: string): Promise<string> {
  const [sub = '', ...rest] = arg.trim().split(/\s+/).filter(Boolean);
  const cmd = sub.toLowerCase();
  const bot = who.bot;
  if (!isAdmin(deps.cfg, who.userId, bot)) {
    audit('admin.denied', { userId: who.userId, cmd, chatId: who.target.chatId, ...(bot ? { bot } : {}) });
    return hasOwnAdmins(deps.cfg, bot) ? t('chat.admin.deniedBot') : t('chat.admin.denied');
  }
  const cfg = deps.cfg;
  // A bot with its own admin list only manages its own sessions.
  const scoped = hasOwnAdmins(cfg, bot);
  const mySessions = () => deps.sessions().filter((s) => !scoped || (s.target.bot ?? '').toLowerCase() === bot!.toLowerCase());
  switch (cmd) {
    case 'users': {
      audit('admin.users', { userId: who.userId });
      const allowed = allowedFor(cfg, bot);
      const admins = adminsFor(cfg, bot);
      const lines = [t('chat.admin.users.title', { n: allowed.length, bot: scoped || hasOwnUsers(cfg, bot) ? ` · bot <code>${escapeHtml(bot!)}</code>` : '' })];
      for (const u of allowed) lines.push(`${admins.includes(u) ? '★' : '•'} <code>${u}</code>${admins.includes(u) ? t('chat.admin.users.admin') : ''}${u === who.userId ? t('chat.admin.users.you') : ''}`);
      const strays = admins.filter((a) => !allowed.includes(a));
      if (strays.length) lines.push(t('chat.admin.users.strays', { ids: strays.join(', ') }));
      if (scoped) lines.push(t('chat.admin.users.scoped'));
      for (const b of cfg.admins.includes(who.userId) ? (cfg.bots ?? []) : []) {
        if (b.allowedUsers && String(b.name).toLowerCase() !== (bot ?? '').toLowerCase()) lines.push(t('chat.admin.users.botList', { bot: escapeHtml(b.name), ids: b.allowedUsers.join(', ') || t('chat.admin.users.empty') }));
        if (Array.isArray(b.admins) && String(b.name).toLowerCase() !== (bot ?? '').toLowerCase()) lines.push(t('chat.admin.users.botAdmins', { bot: escapeHtml(b.name), ids: b.admins.join(', ') || t('chat.admin.users.empty') }));
      }
      return lines.join('\n');
    }
    case 'pair': {
      // The code adds people to the global list, whichever bot they send it to.
      if (!cfg.admins.includes(who.userId)) return t('chat.admin.globalOnly', { cmd });
      const { code, expiresAt } = mintPairingCode(deps.now?.() ?? Date.now(), PAIR_TTL_MS);
      audit('admin.pair', { userId: who.userId, expiresAt });
      const html = t('chat.admin.pair.html', { code: formatCode(code), min: Math.round(PAIR_TTL_MS / 60_000) });
      if (who.isPrivate) return html;
      try {
        await deps.dm(who.userId, html);
        return t('chat.admin.pair.sentDm');
      } catch {
        return t('chat.admin.pair.cannotDm');
      }
    }
    case 'revoke':
    case 'promote':
    case 'demote': {
      const uid = parseUserId(rest[0]);
      if (!uid) return t('chat.admin.usageUid', { cmd });
      return changeAccess(deps, who, cmd, uid);
    }
    case 'sessions': {
      audit('admin.sessions', { userId: who.userId });
      const all = mySessions();
      if (!all.length) return t('chat.admin.sessions.none');
      const lines = [t('chat.admin.sessions.title', { n: all.length })];
      for (const s of all.slice(0, 40)) {
        const where = `${s.target.bot ? `${escapeHtml(s.target.bot)} · ` : ''}${t('chat.admin.sessions.where', { chat: s.target.chatId, topic: s.target.threadId ? t('chat.admin.sessions.topic', { id: s.target.threadId }) : '' })}`;
        const st = s.status === 'busy' ? t('chat.admin.sessions.busy') : s.status === 'idle' ? t('chat.admin.sessions.idle') : t('chat.admin.sessions.notStarted');
        lines.push(`• <code>${s.id.slice(0, 8)}</code> ${escapeHtml(s.title || t('chat.admin.sessions.untitled'))}\n   ${escapeHtml(s.agent)} · ${where} · ${st}`);
      }
      if (all.length > 40) lines.push(t('chat.admin.sessions.more'));
      lines.push(t('chat.admin.sessions.killHint'));
      return lines.join('\n');
    }
    case 'kill': {
      const want = (rest[0] ?? '').toLowerCase();
      if (!/^[0-9a-f-]{4,36}$/.test(want)) return t('chat.admin.kill.usage');
      const hits = mySessions().filter((s) => s.id.startsWith(want));
      if (!hits.length) return t('chat.admin.kill.noMatch', { id: escapeHtml(want) });
      if (hits.length > 1) return t('chat.admin.kill.ambiguous', { n: hits.length, id: escapeHtml(want) });
      const ok = await deps.closeById(hits[0].id);
      audit('admin.kill', { userId: who.userId, session: hits[0].id, ok });
      return ok ? t('chat.admin.kill.ok', { id: hits[0].id.slice(0, 8), chat: hits[0].target.chatId }) : t('chat.admin.kill.failed');
    }
    default:
      return adminHelp();
  }
}

function changeAccess(deps: AdminDeps, who: AdminCaller, cmd: 'revoke' | 'promote' | 'demote', uid: number): string {
  const cfg = deps.cfg;
  const bot = who.bot;
  // Promote / demote change the list that applies to this bot: its own, or the global one.
  const own = hasOwnAdmins(cfg, bot);
  const admins = adminsFor(cfg, bot);
  const allowed = allowedFor(cfg, bot);
  if (cmd === 'revoke' && uid === who.userId) return t('chat.admin.access.self');
  if ((cmd === 'revoke' || cmd === 'demote') && admins.includes(uid) && admins.length <= 1) return t('chat.admin.access.lastAdmin');
  if (cmd === 'promote' && !allowed.includes(uid)) return t('chat.admin.access.notAllowed', { uid });
  if (cmd === 'promote' && admins.includes(uid)) return t('chat.admin.access.alreadyAdmin', { uid });
  if (cmd === 'demote' && !admins.includes(uid)) return t('chat.admin.access.notAdmin', { uid });
  if (cmd === 'revoke' && !cfg.allowedUsers.includes(uid) && !cfg.admins.includes(uid) && !(cfg.bots ?? []).some((b) => b.allowedUsers?.includes(uid) || b.admins?.includes(uid))) return t('chat.admin.access.notListed', { uid });

  const sameBot = (b: any) => !!bot && b && String(b.name ?? '').toLowerCase() === bot.toLowerCase();
  const global = cfg.admins.includes(who.userId);
  // A bot that listens to the global list has nobody of its own to remove.
  if (cmd === 'revoke' && !global && !admins.includes(uid)) {
    if (!hasOwnUsers(cfg, bot)) return t('chat.admin.globalOnly', { cmd });
    if (!allowed.includes(uid)) return t('chat.admin.access.notListed', { uid });
  }
  if (cmd === 'revoke') {
    const left = onlyUserOf(cfg, uid, global ? undefined : bot);
    if (left.length) return t('chat.admin.access.lastUser', { bots: escapeHtml(left.join(', ')) });
  }
  // Persist first (atomic); only then change the live config.
  updateConfigFile((raw) => {
    if (cmd !== 'revoke' && own) {
      const entry = (Array.isArray(raw.bots) ? raw.bots : []).find(sameBot);
      if (!entry) throw new Error(t('chat.admin.access.noBot', { bot }));
      const a = nums(entry.admins);
      entry.admins = cmd === 'promote' ? (a.includes(uid) ? a : [...a, uid]) : a.filter((x) => x !== uid);
      return;
    }
    const a = nums(raw.admins);
    if (cmd === 'promote') {
      raw.admins = a.includes(uid) ? a : [...a, uid];
      return;
    }
    if (cmd === 'revoke' && !global) {
      // An admin of this bot only: nobody else's lists.
      const entry = (Array.isArray(raw.bots) ? raw.bots : []).find(sameBot);
      if (!entry) throw new Error(t('chat.admin.access.noBot', { bot }));
      entry.admins = nums(entry.admins).filter((x) => x !== uid);
      if (Array.isArray(entry.allowedUsers)) entry.allowedUsers = nums(entry.allowedUsers).filter((x) => x !== uid);
      return;
    }
    raw.admins = a.filter((x) => x !== uid);
    if (cmd === 'revoke') {
      raw.allowedUsers = nums(raw.allowedUsers).filter((x) => x !== uid);
      if (Array.isArray(raw.bots)) {
        for (const b of raw.bots) {
          if (b && Array.isArray(b.allowedUsers)) b.allowedUsers = nums(b.allowedUsers).filter((x) => x !== uid);
          if (b && Array.isArray(b.admins)) b.admins = nums(b.admins).filter((x) => x !== uid);
        }
      }
    }
  });
  if (cmd === 'promote') admins.push(uid);
  else if (cmd === 'demote') removeIn(admins, uid);
  else if (!global) {
    removeIn(admins, uid);
    if (hasOwnUsers(cfg, bot)) {
      removeIn(allowed, uid);
      accessEvents.emit('revoke', uid, bot);
    }
  } else {
    removeIn(cfg.admins, uid);
    removeIn(cfg.allowedUsers, uid);
    for (const b of cfg.bots ?? []) {
      removeIn(b.allowedUsers, uid);
      removeIn(b.admins, uid);
    }
    accessEvents.emit('revoke', uid);
  }
  accessEvents.emit('admins');
  audit(`admin.${cmd}`, { userId: who.userId, target: uid, ...(own && cmd !== 'revoke' ? { bot } : {}) });
  // Still let in by the global list: only the admin rights are gone.
  const stays = cmd === 'revoke' && allowedFor(cfg, bot).includes(uid);
  const where = own && (cmd !== 'revoke' || stays) ? t('chat.admin.access.where', { bot: escapeHtml(bot!) }) : '';
  return cmd === 'revoke' && !stays
    ? t('chat.admin.access.revoked', { uid })
    : cmd === 'promote'
      ? t('chat.admin.access.promoted', { uid, where })
      : t('chat.admin.access.demoted', { uid, where });
}
