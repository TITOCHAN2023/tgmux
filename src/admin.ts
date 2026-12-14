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
import { escapeHtml } from './render.js';
import type { Target } from './store.js';

/**
 * `revoke` (uid): drop the user from every bot's allow-list now. `allow`: a user was added.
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

export const ADMIN_HELP = `<b>/admin</b>（僅限管理者）
/admin users 列出允許的使用者
/admin pair 產生配對碼（私訊給你）
/admin revoke &lt;userId&gt; 移除使用者
/admin promote &lt;userId&gt; 設為管理者
/admin demote &lt;userId&gt; 取消管理者
/admin sessions 所有聊天的進行中會話
/admin kill &lt;會話 id&gt; 關閉任一會話`;

type AccessCfg = Pick<Config, 'admins' | 'allowedUsers'> & { bots?: Config['bots'] };

function botEntry(cfg: { bots?: Config['bots'] }, bot?: string) {
  if (!bot) return undefined;
  return cfg.bots?.find((b) => String(b.name).toLowerCase() === bot.toLowerCase());
}

/** The bot has its own admin list (`bots[].admins`); otherwise the global `admins` apply. */
export function hasOwnAdmins(cfg: { bots?: Config['bots'] }, bot?: string): boolean {
  return Array.isArray(botEntry(cfg, bot)?.admins);
}

/** Live admin list of a bot: `bots[].admins` when set, else the global `admins`. */
export function adminsFor(cfg: Pick<Config, 'admins'> & { bots?: Config['bots'] }, bot?: string): number[] {
  const own = botEntry(cfg, bot)?.admins;
  return Array.isArray(own) ? own : cfg.admins;
}

/** Live allow-list of a bot: `bots[].allowedUsers` when set, else the global list. */
export function allowedFor(cfg: AccessCfg, bot?: string): number[] {
  return botEntry(cfg, bot)?.allowedUsers ?? cfg.allowedUsers;
}

export function isAdmin(cfg: Pick<Config, 'admins'> & { bots?: Config['bots'] }, userId: number, bot?: string): boolean {
  return adminsFor(cfg, bot).includes(userId);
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
    return hasOwnAdmins(deps.cfg, bot) ? `只有這個 bot 的管理者（config.json 的 bots[].admins）可以使用 /admin。` : '只有管理者（config.json 的 admins）可以使用 /admin。';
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
      const lines = [`<b>允許的使用者</b>（${allowed.length}）${scoped || botEntry(cfg, bot)?.allowedUsers ? ` · bot <code>${escapeHtml(bot!)}</code>` : ''}`];
      for (const u of allowed) lines.push(`${admins.includes(u) ? '★' : '•'} <code>${u}</code>${admins.includes(u) ? ' 管理者' : ''}${u === who.userId ? '（你）' : ''}`);
      const strays = admins.filter((a) => !allowed.includes(a));
      if (strays.length) lines.push(`<i>在 admins 但不在允許名單：${strays.join(', ')}</i>`);
      if (scoped) lines.push('<i>這個 bot 有自己的管理者名單（bots[].admins）。</i>');
      for (const b of cfg.bots ?? []) {
        if (b.allowedUsers && String(b.name).toLowerCase() !== (bot ?? '').toLowerCase()) lines.push(`bot <code>${escapeHtml(b.name)}</code> 自己的名單：${b.allowedUsers.join(', ') || '（空）'}`);
        if (Array.isArray(b.admins) && String(b.name).toLowerCase() !== (bot ?? '').toLowerCase()) lines.push(`bot <code>${escapeHtml(b.name)}</code> 自己的管理者：${b.admins.join(', ') || '（空）'}`);
      }
      return lines.join('\n');
    }
    case 'pair': {
      const { code, expiresAt } = mintPairingCode(deps.now?.() ?? Date.now(), PAIR_TTL_MS);
      audit('admin.pair', { userId: who.userId, expiresAt });
      const html = `🔑 配對碼：<code>${formatCode(code)}</code>\n${Math.round(PAIR_TTL_MS / 60_000)} 分鐘內有效、只能用一次（舊的配對碼已失效）。\n請要加入的人私訊 bot：<code>/pair ${formatCode(code)}</code>`;
      if (who.isPrivate) return html;
      try {
        await deps.dm(who.userId, html);
        return '已私訊你配對碼（不會發在群組裡）。';
      } catch {
        return '無法私訊你：請先私訊我一次（傳 /start），再回來用 /admin pair。配對碼不會發在群組裡。';
      }
    }
    case 'revoke':
    case 'promote':
    case 'demote': {
      const uid = parseUserId(rest[0]);
      if (!uid) return `用法：/admin ${cmd} &lt;userId&gt;`;
      return changeAccess(deps, who, cmd, uid);
    }
    case 'sessions': {
      audit('admin.sessions', { userId: who.userId });
      const all = mySessions();
      if (!all.length) return '目前沒有進行中的會話。';
      const lines = [`<b>所有進行中的會話</b>（${all.length}）`];
      for (const s of all.slice(0, 40)) {
        const where = `${s.target.bot ? `${escapeHtml(s.target.bot)} · ` : ''}聊天 <code>${s.target.chatId}</code>${s.target.threadId ? ` 話題 ${s.target.threadId}` : ''}`;
        const st = s.status === 'busy' ? '執行中' : s.status === 'idle' ? '閒置' : '未啟動';
        lines.push(`• <code>${s.id.slice(0, 8)}</code> ${escapeHtml(s.title || '（未命名）')}\n   ${escapeHtml(s.agent)} · ${where} · ${st}`);
      }
      if (all.length > 40) lines.push(`<i>只列前 40 個；完整清單看管理後台或主機上的 tgmux list。</i>`);
      lines.push('<i>/admin kill &lt;id&gt; 關閉其中一個。</i>');
      return lines.join('\n');
    }
    case 'kill': {
      const want = (rest[0] ?? '').toLowerCase();
      if (!/^[0-9a-f-]{4,36}$/.test(want)) return '用法：/admin kill &lt;會話 id 前綴&gt;';
      const hits = mySessions().filter((s) => s.id.startsWith(want));
      if (!hits.length) return `沒有進行中的會話符合 <code>${escapeHtml(want)}</code>。`;
      if (hits.length > 1) return `有 ${hits.length} 個會話符合 <code>${escapeHtml(want)}</code>，請多打幾個字。`;
      const ok = await deps.closeById(hits[0].id);
      audit('admin.kill', { userId: who.userId, session: hits[0].id, ok });
      return ok ? `已關閉會話 <code>${hits[0].id.slice(0, 8)}</code>（聊天 ${hits[0].target.chatId}）。` : '關閉失敗（會話可能已經結束）。';
    }
    default:
      return ADMIN_HELP;
  }
}

function changeAccess(deps: AdminDeps, who: AdminCaller, cmd: 'revoke' | 'promote' | 'demote', uid: number): string {
  const cfg = deps.cfg;
  const bot = who.bot;
  // Promote / demote change the list that applies to this bot: its own, or the global one.
  const own = hasOwnAdmins(cfg, bot);
  const admins = adminsFor(cfg, bot);
  const allowed = allowedFor(cfg, bot);
  if (cmd === 'revoke' && uid === who.userId) return '不能移除自己。要退出請由另一位管理者操作。';
  if ((cmd === 'revoke' || cmd === 'demote') && admins.includes(uid) && admins.length <= 1) return '這是最後一位管理者，不能移除或取消。請先 /admin promote 另一位。';
  if (cmd === 'promote' && !allowed.includes(uid)) return `<code>${uid}</code> 不在允許名單。請先讓對方配對（/admin pair），再設為管理者。`;
  if (cmd === 'promote' && admins.includes(uid)) return `<code>${uid}</code> 已經是管理者。`;
  if (cmd === 'demote' && !admins.includes(uid)) return `<code>${uid}</code> 不是管理者。`;
  if (cmd === 'revoke' && !cfg.allowedUsers.includes(uid) && !cfg.admins.includes(uid) && !(cfg.bots ?? []).some((b) => b.allowedUsers?.includes(uid) || b.admins?.includes(uid))) return `<code>${uid}</code> 本來就不在允許名單。`;

  const sameBot = (b: any) => !!bot && b && String(b.name ?? '').toLowerCase() === bot.toLowerCase();
  // Persist first (atomic); only then change the live config.
  updateConfigFile((raw) => {
    if (cmd !== 'revoke' && own) {
      const entry = (Array.isArray(raw.bots) ? raw.bots : []).find(sameBot);
      if (!entry) throw new Error(`config.json 找不到 bot「${bot}」`);
      const a = nums(entry.admins);
      entry.admins = cmd === 'promote' ? (a.includes(uid) ? a : [...a, uid]) : a.filter((x) => x !== uid);
      return;
    }
    const a = nums(raw.admins);
    if (cmd === 'promote') {
      raw.admins = a.includes(uid) ? a : [...a, uid];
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
  else {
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
  const where = own && cmd !== 'revoke' ? `（bot <code>${escapeHtml(bot!)}</code>）` : '';
  return cmd === 'revoke'
    ? `已移除 <code>${uid}</code>：立即生效，對方的訊息會被拒絕（既有會話保留，可用 /admin kill 關閉）。`
    : cmd === 'promote'
      ? `已將 <code>${uid}</code> 設為管理者${where}。`
      : `已取消 <code>${uid}</code> 的管理者身分${where}。`;
}
