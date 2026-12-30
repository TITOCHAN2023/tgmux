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
import { adminsFor, isAdmin, mayAdminister } from '../admin.js';
import { audit } from '../audit.js';
import { events } from '../events.js';
import type { Config } from '../config.js';
import { t as tr } from '../i18n/index.js';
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
  /** The person no longer owns this chat's assistant. */
  dropOwner?(bot: string, chatId: number, userId: number): void;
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
  ...(global ? [{ text: tr('chat.access.btn.global'), data: `${prefix}:${tok}:g` }] : []),
  { text: prefix === 'gr' ? tr('chat.access.btn.deny') : tr('chat.access.btn.cancel'), data: `${prefix}:${tok}:no` },
];

function choiceRows(tok: string, prefix: string, minutes: number, quota: number): Button[][] {
  return [
    GRANT_MINUTES.map((m) => ({ text: `${m.minutes === minutes ? '✓ ' : ''}${m.label}`, data: `${prefix}:${tok}:m${m.minutes}` })),
    GRANT_QUOTAS.map((q) => ({ text: `${q === quota ? '✓ ' : ''}${q ? tr('chat.access.btn.quota', { n: q }) : tr('chat.access.btn.unlimited')}`, data: `${prefix}:${tok}:q${q}` })),
  ];
}

/** What the approver reads before the message goes to the agent: says so when there is more. */
function excerptOf(text: string): string {
  const s = text.replace(/\s+/g, ' ');
  return s.length > 1500 ? `${s.slice(0, 1500)}… (+${s.length - 1500})` : s;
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

  /** `/grant` (admins of the bot). */
  async grant(t: Target & { bot: string }, arg: string, by: number, mentions: UserRef[], replyUser?: UserRef): Promise<string> {
    if (!mayAdminister(this.d.cfg, by, t.bot)) return tr('chat.access.adminOnly', { cmd: 'grant' });
    const a = arg.trim();
    const group = t.chatId < 0;
    if (!a || a.toLowerCase() === 'all') {
      if (!group) return tr('chat.access.grant.privateNeedsUser');
      if (replyUser?.id) return this.grant(t, String(replyUser.id), by, mentions, replyUser);
      this.d.grants.setChatAll(t.bot, t.chatId, true, by);
      audit('grant.chat_all', { bot: t.bot, chatId: t.chatId, by });
      return tr('chat.access.grant.chatAll');
    }
    const { users, unknown, number } = this.parseUsers(a, mentions, replyUser);
    if (!users.length) {
      return tr('chat.access.grant.noUsers', { unknown: unknown.length ? tr('chat.access.grant.unknown', { names: escapeHtml(unknown.join(' ')) }) : '' });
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
    const lines = [
      tr('chat.access.card.title', { users: c.users.map(mentionHtml).join(tr('chat.access.list')) }),
      tr('chat.access.card.terms', { len: GRANT_MINUTES.find((m) => m.minutes === c.minutes)?.label, quota: c.quota ? tr('chat.access.card.perUser', { n: c.quota }) : tr('chat.access.btn.unlimited') }),
    ];
    if (unknown.length) lines.push(tr('chat.access.card.skipped', { names: escapeHtml(unknown.join(' ')) }));
    lines.push(tr('chat.access.card.note'));
    return lines.join('\n');
  }

  private grantCardButtons(tok: string, c: GrantCard): Button[][] {
    const global = isAdmin(this.d.cfg, c.by, c.bot);
    return [...choiceRows(tok, 'gc', c.minutes, c.quota), ACTIONS_ROW(tok, 'gc', global, c.chatId < 0 ? tr('chat.access.btn.grantChat') : tr('chat.access.btn.grant'))];
  }

  /** `/revoke`. */
  revoke(t: Target & { bot: string }, arg: string, by: number, mentions: UserRef[], replyUser?: UserRef): string {
    const a = arg.trim();
    if (!a && !replyUser?.id) {
      if (t.chatId > 0) return tr('chat.access.revoke.usage');
      const had = this.d.grants.chatAll(t.bot, t.chatId);
      this.d.grants.setChatAll(t.bot, t.chatId, false);
      audit('grant.chat_all_off', { bot: t.bot, chatId: t.chatId, by });
      return had ? tr('chat.access.revoke.chatAll') : tr('chat.access.revoke.noChatAll');
    }
    const { users, unknown } = this.parseUsers(a, mentions, replyUser);
    if (!users.length) return tr('chat.access.revoke.noUsers', { unknown: unknown.length ? tr('chat.access.revoke.unknown', { names: escapeHtml(unknown.join(' ')) }) : '' });
    const lines: string[] = [];
    for (const u of users) {
      const scopes = this.d.grants.revoke(t.bot, t.chatId, u.id!);
      this.d.dropOwner?.(t.bot, t.chatId, u.id!);
      audit('grant.revoke', { bot: t.bot, chatId: t.chatId, userId: u.id, by, scopes: scopes.join(',') });
      const allowed = (this.d.cfg.allowedUsers ?? []).includes(u.id!);
      lines.push(
        tr('chat.access.revoke.line', {
          user: mentionHtml(u),
          what: scopes.length ? tr('chat.access.revoke.revoked', { scopes: scopes.map((s) => (s === 'chat' ? tr('chat.access.revoke.scopeChat') : tr('chat.access.revoke.scopeGlobal'))).join(tr('chat.access.list')) }) : tr('chat.access.revoke.none'),
          allowed: allowed ? tr('chat.access.revoke.allowed') : '',
        }),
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
      if (prev.state === 'denied') return tr('chat.access.req.denied');
      return toDm ? tr('chat.access.req.waiting') : '';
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
    events.emit('session.requires_attention', { bot, chatId: m.target.chatId, ...(m.target.threadId ? { threadId: m.target.threadId } : {}), reason: 'grant_request', kind: 'access', message: tr('chat.access.req.event', { who: m.name || m.username || m.userId, text: m.text.replace(/\s+/g, ' ').slice(0, 200) }) });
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
      if (!card.length) return tr('chat.access.req.noAdmins');
      return tr('chat.access.req.forwarded');
    }
    const id = await this.d.tx.send(m.target, html, { buttons, ...(m.messageId ? { replyTo: m.messageId } : {}) });
    g.updateRequest(req, { card: [{ chatId: m.target.chatId, messageId: id }] });
    return '';
  }

  private requestText(r: AccessRequest): string {
    const u = { id: r.userId, name: r.name };
    const where = r.chatId < 0 ? tr('chat.access.req.whereGroup', { id: r.chatId }) : tr('chat.access.req.wherePrivate');
    const excerpt = r.text ? tr('chat.access.req.excerpt', { text: escapeHtml(excerptOf(r.text)) }) : '';
    return tr('chat.access.req.text', {
      user: mentionHtml(u),
      id: r.userId,
      where,
      excerpt,
      len: GRANT_MINUTES.find((m) => m.minutes === r.minutes)?.label,
      quota: r.quota ? tr('chat.access.btn.quota', { n: r.quota }) : tr('chat.access.btn.unlimited'),
    });
  }

  private requestButtons(r: AccessRequest): Button[][] {
    return [...choiceRows(r.tok, 'gr', r.minutes, r.quota), ACTIONS_ROW(r.tok, 'gr', false, r.chatId < 0 ? tr('chat.access.btn.grantChat') : tr('chat.access.btn.grantTalk'))];
  }

  // ---------------------------------------------------------------- buttons

  /** The bot a `gc:` / `gr:` card belongs to. */
  buttonBot(data: string): { bot: string; chatId: number } | undefined {
    const [kind, tok] = data.split(':');
    const c = kind === 'gc' ? this.cards.get(tok) : kind === 'gr' ? this.d.grants.request(tok) : undefined;
    return c && { bot: c.bot, chatId: c.chatId };
  }

  /** `gc:` (grant card) and `gr:` (request card) presses: admins of the card's bot. */
  async onButton(data: string, userId: number): Promise<string> {
    const [kind, tok, act = ''] = data.split(':');
    const bot = this.buttonBot(data)?.bot;
    if (bot && !mayAdminister(this.d.cfg, userId, bot)) return tr('chat.access.btn.onlyAdmins');
    if (kind === 'gc') return this.onGrantCard(tok, act, userId);
    if (kind === 'gr') return this.onRequestCard(tok, act, userId);
    return '';
  }

  private async onGrantCard(tok: string, act: string, userId: number): Promise<string> {
    const c = this.cards.get(tok);
    if (!c) return tr('chat.access.card.expired');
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
      if (c.messageId) await this.d.tx.edit(t, c.messageId, `${this.grantCardText(c)}\n${tr('chat.access.card.cancelledLine')}`).catch(() => {});
      return tr('chat.access.cancelled');
    }
    const global = act === 'g';
    if (global && !isAdmin(this.d.cfg, userId, c.bot)) {
      this.cards.set(tok, c);
      return tr('chat.access.globalAdminOnly');
    }
    const scope = global || c.chatId > 0 ? 'global' : c.chatId;
    for (const u of c.users) {
      const g = this.d.grants.grant(c.bot, scope, u.id!, { minutes: c.minutes, quota: c.quota || undefined, by: userId, name: u.name || u.username });
      audit('grant.add', { bot: c.bot, chatId: scope, userId: u.id, by: userId, minutes: c.minutes, quota: c.quota, expiresAt: g.expiresAt });
    }
    const g0 = { used: 0, at: this.now(), ...(c.quota ? { quota: c.quota } : {}), ...(c.minutes ? { expiresAt: this.now() + c.minutes * 60_000 } : {}) };
    const html = tr(scope === 'global' ? 'chat.access.granted.global' : 'chat.access.granted.chat', { users: c.users.map(mentionHtml).join(tr('chat.access.list')), terms: escapeHtml(fmtGrant(g0, this.now())) });
    if (c.messageId) await this.d.tx.edit(t, c.messageId, html).catch(() => {});
    return tr('chat.access.granted');
  }

  /** Answer a request (its card, or the 授權人員 page). act: ok | no | m<minutes> | q<messages>. */
  async onRequestCard(tok: string, act: string, userId: number): Promise<string> {
    const g = this.d.grants;
    const r = g.request(tok);
    if (!r) return tr('chat.access.req.expired');
    if (r.state !== 'pending') return r.state === 'approved' ? tr('chat.access.req.alreadyApproved') : tr('chat.access.req.alreadyDenied');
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
      for (const c of r.card ?? []) await this.d.tx.edit({ chatId: c.chatId, bot: r.bot }, c.messageId, `${this.requestText(r)}\n${tr('chat.access.req.deniedLine')}`).catch(() => {});
      if (r.card?.some((c) => c.chatId !== r.chatId)) await this.d.tx.send(target, tr('chat.access.req.deniedNotice', { user: mentionHtml({ id: r.userId, name: r.name }) })).catch(() => {});
      return tr('chat.access.denied');
    }
    if (act !== 'ok') return '';
    const scope = r.chatId > 0 ? 'global' : r.chatId;
    const grant = g.grant(r.bot, scope, r.userId, { minutes: r.minutes, quota: r.quota || undefined, by: userId, name: r.name });
    g.updateRequest(r, { state: 'approved', decidedAt: this.now(), decidedBy: userId });
    audit('grant.approve', { bot: r.bot, chatId: r.chatId, userId: r.userId, by: userId });
    const done = tr('chat.access.req.approved', { user: mentionHtml({ id: r.userId, name: r.name }), terms: escapeHtml(fmtGrant(grant, this.now())) });
    for (const c of r.card ?? []) await this.d.tx.edit({ chatId: c.chatId, bot: r.bot }, c.messageId, done).catch(() => {});
    if (r.card?.some((c) => c.chatId !== r.chatId)) await this.d.tx.send(target, done).catch(() => {});
    // The message that asked goes to the session now (it counts against the quota).
    if (r.text?.trim()) {
      g.consume(r.bot, r.chatId, r.userId, scope === 'global' ? 'global' : 'chat');
      void this.d.deliver({ target, text: r.text, messageId: r.messageId, fromId: r.userId, from: { id: r.userId, name: r.name } }).catch(() => {});
    }
    return tr('chat.access.granted');
  }
}
