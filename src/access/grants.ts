/**
 * Guest access (botmux chatGrants / globalGrants / allowedChatGroups / requests), kept out of
 * config.json in $TGMUX_HOME/grants.json (0600, atomic writes).
 *
 *   chat[<bot>/<chatId>][<uid>]  talk in one chat, optional message quota and expiry
 *   global[<bot>][<uid>]         talk in any chat of this bot
 *   chatAll[<bot>/<chatId>]      everyone in the chat may talk (bare /grant)
 *   blocked[<bot>][<scope>]      dashboard blocks: "<uid>" bot-wide or "<chatId>:<uid>"
 *   requests[<tok>]              request cards (survive restarts)
 *
 * Grants only ever give talk access; operating stays with allowedUsers.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { t } from '../i18n/index.js';

export interface Grant {
  /** Messages allowed in total (undefined = unlimited). */
  quota?: number;
  used: number;
  expiresAt?: number;
  grantedBy?: number;
  name?: string;
  at: number;
}

export interface AccessRequest {
  tok: string;
  bot: string;
  chatId: number;
  threadId?: number;
  userId: number;
  name?: string;
  /** The message that triggered the request (re-delivered on approval). */
  messageId?: number;
  text?: string;
  at: number;
  state: 'pending' | 'approved' | 'denied';
  decidedAt?: number;
  decidedBy?: number;
  /** Card choices (minutes 0 = forever, quota 0 = unlimited). */
  minutes: number;
  quota: number;
  /** Where the card is (group or an admin's DM). */
  card?: { chatId: number; messageId: number }[];
  /** The requester was told "still waiting" once. */
  nagged?: boolean;
}

interface State {
  v: 1;
  chat: Record<string, Record<string, Grant>>;
  global: Record<string, Record<string, Grant>>;
  chatAll: Record<string, { by?: number; at: number }>;
  blocked: Record<string, Record<string, { at: number; by?: string }>>;
  requests: Record<string, AccessRequest>;
}

const ck = (bot: string, chatId: number) => `${bot}/${chatId}`;

export class GrantStore {
  private s: State = { v: 1, chat: {}, global: {}, chatAll: {}, blocked: {}, requests: {} };

  constructor(
    readonly file: string,
    private now: () => number = Date.now,
  ) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') this.s = { ...this.s, ...raw };
    } catch {
      // absent or unreadable: start empty
    }
  }

  private live(g: Grant | undefined): Grant | undefined {
    if (!g) return undefined;
    if (g.expiresAt && g.expiresAt <= this.now()) return undefined;
    if (g.quota !== undefined && g.used >= g.quota) return undefined;
    return g;
  }

  /** Valid grant for this user here: chat grant first, then global. */
  find(bot: string, chatId: number, userId: number): { scope: 'chat' | 'global'; grant: Grant } | undefined {
    const c = this.live(this.s.chat[ck(bot, chatId)]?.[userId]);
    if (c) return { scope: 'chat', grant: c };
    // Global grants cover every chat of the bot, private chats included.
    const g = this.live(this.s.global[bot]?.[userId]);
    return g ? { scope: 'global', grant: g } : undefined;
  }

  chatAll(bot: string, chatId: number): boolean {
    return !!this.s.chatAll[ck(bot, chatId)];
  }

  setChatAll(bot: string, chatId: number, on: boolean, by?: number): void {
    if (on) this.s.chatAll[ck(bot, chatId)] = { at: this.now(), ...(by ? { by } : {}) };
    else delete this.s.chatAll[ck(bot, chatId)];
    this.save();
  }

  /** Count one message against a grant; drops it when the quota is used up. */
  consume(bot: string, chatId: number, userId: number, scope: 'chat' | 'global'): void {
    const map = scope === 'chat' ? this.s.chat[ck(bot, chatId)] : this.s.global[bot];
    const g = map?.[userId];
    if (!g || g.quota === undefined) return;
    g.used++;
    this.save();
  }

  grant(bot: string, chatId: number | 'global', userId: number, o: { minutes?: number; quota?: number; by?: number; name?: string }): Grant {
    const g: Grant = {
      used: 0,
      at: this.now(),
      ...(o.quota ? { quota: o.quota } : {}),
      ...(o.minutes ? { expiresAt: this.now() + o.minutes * 60_000 } : {}),
      ...(o.by ? { grantedBy: o.by } : {}),
      ...(o.name ? { name: o.name } : {}),
    };
    if (chatId === 'global') (this.s.global[bot] ??= {})[userId] = g;
    else (this.s.chat[ck(bot, chatId)] ??= {})[userId] = g;
    this.save();
    return g;
  }

  /** Remove the user's chat grant here and global grant; returns the scopes removed. */
  revoke(bot: string, chatId: number, userId: number): string[] {
    const out: string[] = [];
    const c = this.s.chat[ck(bot, chatId)];
    if (c?.[userId]) {
      delete c[userId];
      out.push('chat');
    }
    const g = this.s.global[bot];
    if (g?.[userId]) {
      delete g[userId];
      out.push('global');
    }
    if (out.length) this.save();
    return out;
  }

  /** Every grant of the user, in all chats of `bot` (of all bots without one). */
  revokeUser(userId: number, bot?: string): void {
    const b = bot?.toLowerCase();
    let hit = false;
    for (const map of [this.s.chat, this.s.global]) {
      for (const [k, users] of Object.entries(map)) {
        if (b && k.split('/')[0].toLowerCase() !== b) continue;
        if (users[userId]) hit = delete users[userId];
      }
    }
    if (hit) this.save();
  }

  list(bot?: string, chatId?: number): { bot: string; chatId: number | 'global'; userId: number; grant: Grant }[] {
    this.prune();
    const out: { bot: string; chatId: number | 'global'; userId: number; grant: Grant }[] = [];
    for (const [k, users] of Object.entries(this.s.chat)) {
      const b = k.slice(0, k.indexOf('/'));
      const c = Number(k.slice(k.indexOf('/') + 1));
      if ((bot && b !== bot) || (chatId !== undefined && c !== chatId)) continue;
      for (const [u, g] of Object.entries(users)) out.push({ bot: b, chatId: c, userId: Number(u), grant: g });
    }
    if (chatId === undefined) {
      for (const [b, users] of Object.entries(this.s.global)) {
        if (bot && b !== bot) continue;
        for (const [u, g] of Object.entries(users)) out.push({ bot: b, chatId: 'global', userId: Number(u), grant: g });
      }
    }
    return out;
  }

  chatAllList(bot?: string): { bot: string; chatId: number; at: number; by?: number }[] {
    return Object.entries(this.s.chatAll)
      .map(([k, v]) => ({ bot: k.slice(0, k.indexOf('/')), chatId: Number(k.slice(k.indexOf('/') + 1)), ...v }))
      .filter((x) => !bot || x.bot === bot);
  }

  // ---- dashboard blocks

  isBlocked(bot: string, chatId: number, userId: number): boolean {
    const b = this.s.blocked[bot];
    return !!b && (!!b[String(userId)] || !!b[`${chatId}:${userId}`]);
  }

  setBlocked(bot: string, chatId: number | undefined, userId: number, on: boolean, by?: string): void {
    const k = chatId === undefined ? String(userId) : `${chatId}:${userId}`;
    const b = (this.s.blocked[bot] ??= {});
    if (on) b[k] = { at: this.now(), ...(by ? { by } : {}) };
    else delete b[k];
    this.save();
  }

  blockedList(bot?: string): { bot: string; chatId?: number; userId: number; at: number }[] {
    const out: { bot: string; chatId?: number; userId: number; at: number }[] = [];
    for (const [b, m] of Object.entries(this.s.blocked)) {
      if (bot && b !== bot) continue;
      for (const [k, v] of Object.entries(m)) {
        const [a, u] = k.includes(':') ? k.split(':') : [undefined, k];
        out.push({ bot: b, ...(a !== undefined ? { chatId: Number(a) } : {}), userId: Number(u), at: v.at });
      }
    }
    return out;
  }

  // ---- request cards

  openRequest(r: Omit<AccessRequest, 'tok' | 'at' | 'state'>): AccessRequest {
    const req: AccessRequest = { ...r, tok: crypto.randomBytes(5).toString('hex'), at: this.now(), state: 'pending' };
    this.s.requests[req.tok] = req;
    this.save();
    return req;
  }

  request(tok: string): AccessRequest | undefined {
    return this.s.requests[tok];
  }

  /** Requests nobody answered yet, oldest first. */
  pendingRequests(): AccessRequest[] {
    this.prune();
    return Object.values(this.s.requests).filter((r) => r.state === 'pending').sort((a, b) => a.at - b.at);
  }

  /** The newest request of this user in this chat (pending, or denied within 10 minutes). */
  recentRequest(bot: string, chatId: number, userId: number): AccessRequest | undefined {
    let best: AccessRequest | undefined;
    for (const r of Object.values(this.s.requests)) {
      if (r.bot !== bot || r.chatId !== chatId || r.userId !== userId) continue;
      if (r.state === 'approved') continue;
      if (r.state === 'denied' && this.now() - (r.decidedAt ?? r.at) > 10 * 60_000) continue;
      if (!best || r.at > best.at) best = r;
    }
    return best;
  }

  updateRequest(r: AccessRequest, patch: Partial<AccessRequest>): void {
    Object.assign(r, patch);
    this.s.requests[r.tok] = r;
    this.save();
  }

  /** Drop expired grants and old requests (hourly and before listing). */
  prune(): void {
    let dirty = false;
    const now = this.now();
    for (const map of [...Object.values(this.s.chat), ...Object.values(this.s.global)]) {
      for (const [u, g] of Object.entries(map)) {
        if ((g.expiresAt && g.expiresAt <= now) || (g.quota !== undefined && g.used >= g.quota)) {
          delete map[u];
          dirty = true;
        }
      }
    }
    for (const [t, r] of Object.entries(this.s.requests)) {
      if (now - r.at > 7 * 86400_000) {
        delete this.s.requests[t];
        dirty = true;
      }
    }
    if (dirty) this.save();
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.s, null, 1) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/** Card choices for the grant length. */
export const GRANT_MINUTES: { minutes: number; label: string }[] = [
  { minutes: 60, get label() { return t('chat.grants.len.1h'); } },
  { minutes: 480, get label() { return t('chat.grants.len.8h'); } },
  { minutes: 1440, get label() { return t('chat.grants.len.1d'); } },
  { minutes: 10080, get label() { return t('chat.grants.len.7d'); } },
  { minutes: 0, get label() { return t('chat.grants.len.forever'); } },
];

export const GRANT_QUOTAS = [3, 10, 50, 0];

export function fmtGrant(g: Grant, now = Date.now()): string {
  const parts: string[] = [];
  parts.push(g.quota !== undefined ? t('chat.grants.left', { left: Math.max(0, g.quota - g.used), quota: g.quota }) : t('chat.grants.unlimited'));
  if (g.expiresAt) {
    const m = Math.max(0, Math.round((g.expiresAt - now) / 60_000));
    parts.push(m >= 1440 ? t('chat.grants.expDays', { n: Math.round(m / 1440) }) : m >= 60 ? t('chat.grants.expHours', { n: Math.round(m / 60) }) : t('chat.grants.expMinutes', { n: m }));
  } else parts.push(t('chat.grants.noExpiry'));
  return parts.join(t('chat.grants.join'));
}
