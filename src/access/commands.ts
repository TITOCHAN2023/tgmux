/**
 * /grant, /revoke, the access request card and their buttons (botmux docs/zh/permissions.md).
 *
 *   /grant | /grant all          everyone in this group may talk (no quota, no expiry)
 *   /grant <users> [N]           card: length 1h/8h/1d/7d/∞, quota 3/10/50/∞ (default N or 3),
 *                                「授權本群對話」 / 「全局授權對話」(admins) / 取消
 *   /revoke                      undo a bare /grant
 *   /revoke <users>              drop their chat and global grants
 *
 * Users are named by replying to their message, a text mention (users without a @username) or
 * @username of someone the bot has seen, or a numeric id.
 *
 * An unauthorised user who addresses the bot in a group gets a request card (to the group, or the
 * admins' private chats with grantRequestToOwnerDm). Approving it re-delivers their message.
 */
import crypto from 'node:crypto';
import { adminsFor, isAdmin } from '../admin.js';
import { audit } from '../audit.js';
import { events } from '../events.js';
import type { Config } from '../config.js';
import { escapeHtml } from '../render.js';
import type { Target } from '../store.js';
import type { Button, Transport } from '../transport.js';
import { fmtGrant, GRANT_MINUTES, GRANT_QUOTAS, type AccessRequest, type GrantStore } from './grants.js';
import { opt } from './opts.js';

/** What tg.ts knows about a command message beyond CommandMeta. */
export interface UserRef {
  id?: number;
  username?: string;
  name?: string;
}

export interface AccessCommandDeps {
  cfg: Config;
  grants: GrantStore;
  tx: Transport;
  /** Re-deliver a message after approval (manager.onMessage). */
  deliver(m: { target: Target; text: string; messageId?: number; fromId: number; from?: { id: number; name?: string; username?: string } }): Promise<unknown>;
  /** Users seen by the bot (username → id), for /grant @username. */
  resolveUsername(username: string): UserRef | undefined;
  now?: () => number;
}

interface GrantCard {
  bot: string;
  chatId: number;
  threadId?: number;
  users: UserRef[];
  minutes: number;
  quota: number;
  by: number;
  messageId?: number;
}

const ACTIONS_ROW = (tok: string, prefix: string, global: boolean, chatLabel: string): Button[] => [
  { text: `✅ ${chatLabel}`, data: `${prefix}:${tok}:ok` },
  ...(global ? [{ text: '🌐 全局授權對話', data: `${prefix}:${tok}:g` }] : []),
  { text: prefix === 'gr' ? '❌ 拒絕' : '取消', data: `${prefix}:${tok}:no` },
];

function choiceRows(tok: string, prefix: string, minutes: number, quota: number): Button[][] {
  return [
    GRANT_MINUTES.map((m) => ({ text: `${m.minutes === minutes ? '✓ ' : ''}${m.label}`, data: `${prefix}:${tok}:m${m.minutes}` })),
    GRANT_QUOTAS.map((q) => ({ text: `${q === quota ? '✓ ' : ''}${q ? `${q} 則` : '不限'}`, data: `${prefix}:${tok}:q${q}` })),
  ];
}

function who(u: UserRef): string {
  return u.name || (u.username ? `@${u.username}` : String(u.id ?? '?'));
}

function mentionHtml(u: UserRef): string {
  return u.id ? `<a href="tg://user?id=${u.id}">${escapeHtml(who(u))}</a>` : escapeHtml(who(u));
}

export class AccessCommands {
  private cards = new Map<string, GrantCard>();

  constructor(private d: AccessCommandDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private defaults(bot: string): { minutes: number; quota: number } {
    const m = Number(opt(this.d.cfg, bot, 'grantDefaultMinutes'));
    const q = Number(opt(this.d.cfg, bot, 'grantDefaultQuota'));
    return {
      minutes: GRANT_MINUTES.some((x) => x.minutes === m) ? m : 60,
      quota: Number.isInteger(q) && q >= 0 && q <= 1000 ? q : 3,
    };
  }

  /** Users named in a /grant or /revoke: reply target, text mentions, @usernames, numeric ids. Unknown @names come back as `unknown`. */
  parseUsers(arg: string, mentions: UserRef[], replyUser?: UserRef): { users: UserRef[]; unknown: string[]; number?: number } {
    const users: UserRef[] = [];
    const unknown: string[] = [];
    let number: number | undefined;
    const add = (u: UserRef) => {
      if (u.id && !users.some((x) => x.id === u.id)) users.push(u);
    };
    if (replyUser?.id) add(replyUser);
    for (const m of mentions) if (m.id) add(m);
    for (const tok of arg.split(/\s+/).filter(Boolean)) {
      if (/^@\w{3,}$/.test(tok)) {
        const u = mentions.find((m) => m.username?.toLowerCase() === tok.slice(1).toLowerCase() && m.id) ?? this.d.resolveUsername(tok.slice(1));
        if (u?.id) add(u);
        else unknown.push(tok);
      } else if (/^\d{5,15}$/.test(tok)) add({ id: Number(tok) });
      else if (/^\d{1,4}$/.test(tok)) number = Number(tok);
    }
    return { users, unknown, number };
  }

  /** `/grant` (operators only; checked by the gate). */
  async grant(t: Target & { bot: string }, arg: string, by: number, mentions: UserRef[], replyUser?: UserRef): Promise<string> {
    const a = arg.trim();
    const group = t.chatId < 0;
    if (!a || a.toLowerCase() === 'all') {
      if (!group) return '私聊裡請指定對象：/grant &lt;user id&gt;（會變成全局授權）。';
      if (replyUser?.id) return this.grant(t, String(replyUser.id), by, mentions, replyUser);
      this.d.grants.setChatAll(t.bot, t.chatId, true, by);
      audit('grant.chat_all', { bot: t.bot, chatId: t.chatId, by });
      return '✅ 已放開整個群組：群裡每個人都能直接和我對話（不限則數、不過期）。收回請傳 /revoke。\n<i>只給對話權；/cd、/restart 等指令仍只限 allowedUsers。</i>';
    }
    const { users, unknown, number } = this.parseUsers(a, mentions, replyUser);
    if (!users.length) {
      return `找不到要授權的人${unknown.length ? `（不認得 ${escapeHtml(unknown.join(' '))}：Telegram 不提供用 @username 查 id，請回覆對方的訊息再傳 /grant，或用數字 user id）` : ''}。\n用法：/grant（整群）、回覆某人的訊息傳 /grant [則數]、/grant &lt;user id&gt; [則數]`;
    }
    const def = this.defaults(t.bot);
    const quota = number !== undefined && number >= 1 && number <= 1000 ? number : def.quota;
    const tok = crypto.randomBytes(5).toString('hex');
    const card: GrantCard = { bot: t.bot, chatId: t.chatId, threadId: t.threadId, users, minutes: def.minutes, quota, by };
    this.cards.set(tok, card);
    card.messageId = await this.d.tx.send(t, this.grantCardText(card, unknown), { buttons: this.grantCardButtons(tok, card) });
    return '';
  }

  private grantCardText(c: GrantCard, unknown: string[] = []): string {
    const lines = [`🔑 <b>授權對話</b>：${c.users.map(mentionHtml).join('、')}`, `有效期：${GRANT_MINUTES.find((m) => m.minutes === c.minutes)?.label}　額度：${c.quota ? `每人 ${c.quota} 則` : '不限'}`];
    if (unknown.length) lines.push(`<i>不認得 ${escapeHtml(unknown.join(' '))}，已略過。</i>`);
    lines.push('<i>只給對話權；哪個先到就先收回。</i>');
    return lines.join('\n');
  }

  private grantCardButtons(tok: string, c: GrantCard): Button[][] {
    const global = isAdmin(this.d.cfg, c.by, c.bot);
    return [...choiceRows(tok, 'gc', c.minutes, c.quota), ACTIONS_ROW(tok, 'gc', global, c.chatId < 0 ? '授權本群對話' : '授權')];
  }

  /** `/revoke`. */
  revoke(t: Target & { bot: string }, arg: string, by: number, mentions: UserRef[], replyUser?: UserRef): string {
    const a = arg.trim();
    if (!a && !replyUser?.id) {
      if (t.chatId > 0) return '用法：/revoke &lt;user id&gt;';
      const had = this.d.grants.chatAll(t.bot, t.chatId);
      this.d.grants.setChatAll(t.bot, t.chatId, false);
      audit('grant.chat_all_off', { bot: t.bot, chatId: t.chatId, by });
      return had ? '已收回整群授權：之後只有 allowedUsers 和個別被授權的人能和我對話。' : '這個群組沒有整群授權。要收回個人授權：/revoke &lt;user id&gt; 或回覆對方訊息傳 /revoke。';
    }
    const { users, unknown } = this.parseUsers(a, mentions, replyUser);
    if (!users.length) return `找不到要收回的人${unknown.length ? `（不認得 ${escapeHtml(unknown.join(' '))}）` : ''}。`;
    const lines: string[] = [];
    for (const u of users) {
      const scopes = this.d.grants.revoke(t.bot, t.chatId, u.id!);
      audit('grant.revoke', { bot: t.bot, chatId: t.chatId, userId: u.id, by, scopes: scopes.join(',') });
      const allowed = (this.d.cfg.allowedUsers ?? []).includes(u.id!);
      lines.push(
        `• ${mentionHtml(u)}：${scopes.length ? `已收回${scopes.map((s) => (s === 'chat' ? '本群授權' : '全局授權')).join('、')}` : '沒有訪客授權'}${allowed ? '（對方在 allowedUsers，要移除請用 /admin revoke）' : ''}`,
      );
    }
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- request cards

  /**
   * An unauthorised user addressed the bot. Returns text to reply to them (or '' for silence).
   * Never called for blocked users.
   */
  async request(m: { target: Target & { bot: string }; userId: number; name?: string; username?: string; messageId?: number; text: string }): Promise<string> {
    const bot = m.target.bot;
    if (opt(this.d.cfg, bot, 'autoGrantRequestCards') === false) return '';
    const g = this.d.grants;
    const prev = g.recentRequest(bot, m.target.chatId, m.userId);
    const toDm = !!opt(this.d.cfg, bot, 'grantRequestToOwnerDm') || m.target.chatId > 0;
    if (prev) {
      if (prev.nagged) return '';
      g.updateRequest(prev, { nagged: true });
      if (prev.state === 'denied') return '你的對話申請沒有通過（10 分鐘後可以再申請）。';
      return toDm ? '還在等管理員確認，請稍候；通過後我會通知你。' : '';
    }
    if (m.target.chatId > 0 && !opt(this.d.cfg, bot, 'grantRequestToOwnerDm')) return ''; // private: the caller shows the pairing text
    const def = this.defaults(bot);
    const req = g.openRequest({
      bot,
      chatId: m.target.chatId,
      ...(m.target.threadId ? { threadId: m.target.threadId } : {}),
      userId: m.userId,
      name: m.name || (m.username ? `@${m.username}` : undefined),
      ...(m.messageId ? { messageId: m.messageId } : {}),
      text: m.text.slice(0, 4000),
      minutes: def.minutes,
      quota: def.quota,
    });
    audit('grant.request', { bot, chatId: m.target.chatId, userId: m.userId });
    // ---- events: someone is waiting for an admin's decision
    events.emit('session.requires_attention', { bot, chatId: m.target.chatId, ...(m.target.threadId ? { threadId: m.target.threadId } : {}), reason: 'grant_request', kind: 'access', message: `${m.name || m.username || m.userId} 申請對話：${m.text.replace(/\s+/g, ' ').slice(0, 200)}` });
    const html = this.requestText(req);
    const buttons = this.requestButtons(req);
    const card: { chatId: number; messageId: number }[] = [];
    if (toDm) {
      // Admins' private chats; the requester only sees a neutral receipt.
      for (const uid of adminsFor(this.d.cfg, bot).slice(0, 5)) {
        try {
          card.push({ chatId: uid, messageId: await this.d.tx.send({ chatId: uid, bot }, html, { buttons }) });
        } catch {
          // admin never opened a private chat with this bot
        }
      }
      g.updateRequest(req, { card });
      if (!card.length) return '目前沒有管理員能收到申請（管理員要先私訊我一次）。';
      return '已把你的對話申請轉給管理員，通過後我會通知你。';
    }
    const id = await this.d.tx.send(m.target, html, { buttons, ...(m.messageId ? { replyTo: m.messageId } : {}) });
    g.updateRequest(req, { card: [{ chatId: m.target.chatId, messageId: id }] });
    return '';
  }

  private requestText(r: AccessRequest): string {
    const u = { id: r.userId, name: r.name };
    const where = r.chatId < 0 ? `群組 <code>${r.chatId}</code>` : '私聊';
    const excerpt = r.text ? `\n「${escapeHtml(r.text.replace(/\s+/g, ' ').slice(0, 200))}」` : '';
    return `🔐 <b>對話申請</b>：${mentionHtml(u)}（<code>${r.userId}</code>）想在${where}和我對話。${excerpt}\n有效期：${GRANT_MINUTES.find((m) => m.minutes === r.minutes)?.label}　額度：${r.quota ? `${r.quota} 則` : '不限'}\n<i>只有 allowedUsers 能處理；通過後會自動重送這則訊息。</i>`;
  }

  private requestButtons(r: AccessRequest): Button[][] {
    return [...choiceRows(r.tok, 'gr', r.minutes, r.quota), ACTIONS_ROW(r.tok, 'gr', false, r.chatId < 0 ? '授權本群對話' : '授權對話')];
  }

  // ---------------------------------------------------------------- buttons

  /** `gc:` (grant card) and `gr:` (request card) presses. `operator`: the presser is in allowedUsers. */
  async onButton(data: string, userId: number, operator: boolean): Promise<string> {
    const [kind, tok, act = ''] = data.split(':');
    if (!operator) return '只有 allowedUsers 能處理授權';
    if (kind === 'gc') return this.onGrantCard(tok, act, userId);
    if (kind === 'gr') return this.onRequestCard(tok, act, userId);
    return '';
  }

  private async onGrantCard(tok: string, act: string, userId: number): Promise<string> {
    const c = this.cards.get(tok);
    if (!c) return '這張授權卡已失效（daemon 重啟過），請重新 /grant';
    const t: Target = { chatId: c.chatId, threadId: c.threadId, bot: c.bot };
    if (act.startsWith('m') || act.startsWith('q')) {
      const n = Number(act.slice(1));
      if (act[0] === 'm' && GRANT_MINUTES.some((x) => x.minutes === n)) c.minutes = n;
      if (act[0] === 'q' && GRANT_QUOTAS.includes(n)) c.quota = n;
      if (c.messageId) await this.d.tx.edit(t, c.messageId, this.grantCardText(c), { buttons: this.grantCardButtons(tok, c) }).catch(() => {});
      return '';
    }
    this.cards.delete(tok);
    if (act === 'no') {
      if (c.messageId) await this.d.tx.edit(t, c.messageId, `${this.grantCardText(c)}\n<i>已取消。</i>`).catch(() => {});
      return '已取消';
    }
    const global = act === 'g';
    if (global && !isAdmin(this.d.cfg, userId, c.bot)) {
      this.cards.set(tok, c);
      return '全局授權只限管理者';
    }
    const scope = global || c.chatId > 0 ? 'global' : c.chatId;
    for (const u of c.users) {
      const g = this.d.grants.grant(c.bot, scope, u.id!, { minutes: c.minutes, quota: c.quota || undefined, by: userId, name: u.name || u.username });
      audit('grant.add', { bot: c.bot, chatId: scope, userId: u.id, by: userId, minutes: c.minutes, quota: c.quota, expiresAt: g.expiresAt });
    }
    const g0 = { used: 0, at: this.now(), ...(c.quota ? { quota: c.quota } : {}), ...(c.minutes ? { expiresAt: this.now() + c.minutes * 60_000 } : {}) };
    const html = `✅ 已${scope === 'global' ? '全局' : '在本群'}授權 ${c.users.map(mentionHtml).join('、')} 對話（${escapeHtml(fmtGrant(g0, this.now()))}）。`;
    if (c.messageId) await this.d.tx.edit(t, c.messageId, html).catch(() => {});
    return '已授權';
  }

  private async onRequestCard(tok: string, act: string, userId: number): Promise<string> {
    const g = this.d.grants;
    const r = g.request(tok);
    if (!r) return '這個申請已失效';
    if (r.state !== 'pending') return r.state === 'approved' ? '已經授權過了' : '已經拒絕了';
    if (act.startsWith('m') || act.startsWith('q')) {
      const n = Number(act.slice(1));
      if (act[0] === 'm' && GRANT_MINUTES.some((x) => x.minutes === n)) g.updateRequest(r, { minutes: n });
      if (act[0] === 'q' && GRANT_QUOTAS.includes(n)) g.updateRequest(r, { quota: n });
      for (const c of r.card ?? []) await this.d.tx.edit({ chatId: c.chatId, bot: r.bot }, c.messageId, this.requestText(r), { buttons: this.requestButtons(r) }).catch(() => {});
      return '';
    }
    const target: Target = { chatId: r.chatId, ...(r.threadId ? { threadId: r.threadId } : {}), bot: r.bot };
    if (act === 'no') {
      g.updateRequest(r, { state: 'denied', decidedAt: this.now(), decidedBy: userId, nagged: false });
      audit('grant.deny', { bot: r.bot, chatId: r.chatId, userId: r.userId, by: userId });
      for (const c of r.card ?? []) await this.d.tx.edit({ chatId: c.chatId, bot: r.bot }, c.messageId, `${this.requestText(r)}\n<i>❌ 已拒絕</i>`).catch(() => {});
      if (r.card?.some((c) => c.chatId !== r.chatId)) await this.d.tx.send(target, `${mentionHtml({ id: r.userId, name: r.name })} 你的對話申請沒有通過。`).catch(() => {});
      return '已拒絕';
    }
    if (act !== 'ok') return '';
    const scope = r.chatId > 0 ? 'global' : r.chatId;
    const grant = g.grant(r.bot, scope, r.userId, { minutes: r.minutes, quota: r.quota || undefined, by: userId, name: r.name });
    g.updateRequest(r, { state: 'approved', decidedAt: this.now(), decidedBy: userId });
    audit('grant.approve', { bot: r.bot, chatId: r.chatId, userId: r.userId, by: userId });
    const done = `✅ 已授權 ${mentionHtml({ id: r.userId, name: r.name })} 對話（${escapeHtml(fmtGrant(grant, this.now()))}）。`;
    for (const c of r.card ?? []) await this.d.tx.edit({ chatId: c.chatId, bot: r.bot }, c.messageId, done).catch(() => {});
    if (r.card?.some((c) => c.chatId !== r.chatId)) await this.d.tx.send(target, done).catch(() => {});
    // The message that asked goes to the session now (it counts against the quota).
    if (r.text?.trim()) {
      g.consume(r.bot, r.chatId, r.userId, scope === 'global' ? 'global' : 'chat');
      void this.d.deliver({ target, text: r.text, messageId: r.messageId, fromId: r.userId, from: { id: r.userId, name: r.name } }).catch(() => {});
    }
    return '已授權';
  }
}
