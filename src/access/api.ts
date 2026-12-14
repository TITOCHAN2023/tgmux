/** Dashboard API for guest grants and blocks (docs/dashboard-api.md "Grants"): /api/grants. */
import { adminsFor, allowedFor } from '../admin.js';
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import { ApiError, registerRoutes, type RouteContext } from '../dashboard/routes.js';
import type { GrantStore } from './grants.js';
import { t } from '../i18n/index.js';

const byOf = (c: RouteContext) => (c.who.userId ? `tg:${c.who.userId}` : 'dashboard');

export function registerGrantRoutes(cfg: Config, grants: GrantStore, bots: () => string[]): void {
  const bot = (v: unknown): string => {
    if (typeof v !== 'string' || !bots().includes(v)) throw new ApiError(400, t('chat.accessApi.noBot'), { field: 'bot' });
    return v;
  };
  const chat = (v: unknown, optional = false): number | undefined => {
    if (optional && (v === undefined || v === null)) return undefined;
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n === 0) throw new ApiError(400, t('chat.accessApi.chatId'), { field: 'chatId' });
    return n;
  };
  const uid = (v: unknown): number => {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) throw new ApiError(400, t('chat.accessApi.userId'), { field: 'userId' });
    return n;
  };
  registerRoutes('/api/grants', [
    {
      method: 'GET',
      path: '',
      handler: (c) => {
        const b = c.url.searchParams.get('bot') || undefined;
        const cq = c.url.searchParams.get('chatId');
        const chatId = cq ? Number(cq) : undefined;
        const list = grants.list(b, chatId).map((g) => ({
          bot: g.bot,
          chatId: g.chatId,
          userId: g.userId,
          ...(g.grant.name ? { name: g.grant.name } : {}),
          ...(g.grant.quota !== undefined ? { quota: { messages: g.grant.quota, used: g.grant.used } } : {}),
          ...(g.grant.expiresAt ? { expiresAt: g.grant.expiresAt } : {}),
          ...(g.grant.grantedBy ? { grantedBy: g.grant.grantedBy } : {}),
          at: g.grant.at,
        }));
        const all = grants.chatAllList(b).filter((x) => chatId === undefined || x.chatId === chatId);
        return {
          grants: list,
          chatAll: all,
          blocked: grants.blockedList(b).filter((x) => chatId === undefined || x.chatId === undefined || x.chatId === chatId),
        };
      },
    },
    {
      method: 'POST',
      path: '',
      body: true,
      handler: (c) => {
        const b = bot(c.body?.bot);
        const chatId = chat(c.body?.chatId)!;
        const quota = c.body?.quota?.messages;
        if (quota !== undefined && (!Number.isInteger(quota) || quota < 1 || quota > 1000)) throw new ApiError(400, t('chat.accessApi.quota'), { field: 'quota' });
        const expiresAt = c.body?.expiresAt;
        if (expiresAt !== undefined && (typeof expiresAt !== 'number' || expiresAt <= Date.now())) throw new ApiError(400, t('chat.accessApi.expiresAt'), { field: 'expiresAt' });
        const minutes = expiresAt ? Math.max(1, Math.round((expiresAt - Date.now()) / 60_000)) : undefined;
        if (c.body?.all === true) {
          grants.setChatAll(b, chatId, true);
          audit('grant.chat_all', { bot: b, chatId, by: byOf(c) });
          return { results: [{ userId: 'all', ok: true }] };
        }
        const ids = Array.isArray(c.body?.userIds) ? c.body.userIds : [];
        if (!ids.length || ids.length > 50) throw new ApiError(400, t('chat.accessApi.batch'), { field: 'userIds' });
        return {
          results: ids.map((raw: unknown) => {
            try {
              const u = uid(raw);
              grants.grant(b, chatId, u, { minutes, quota, ...(c.who.userId ? { by: c.who.userId } : {}) });
              audit('grant.add', { bot: b, chatId, userId: u, by: byOf(c), quota, expiresAt });
              return { userId: u, ok: true };
            } catch (e: any) {
              return { userId: raw, ok: false, error: e?.message || String(e) };
            }
          }),
        };
      },
    },
    {
      method: 'POST',
      path: '/revoke',
      body: true,
      handler: (c) => {
        const b = bot(c.body?.bot);
        const chatId = chat(c.body?.chatId)!;
        if (c.body?.userId === 'all' || c.body?.all === true) {
          grants.setChatAll(b, chatId, false);
          audit('grant.chat_all_off', { bot: b, chatId, by: byOf(c) });
          return { ok: true };
        }
        const u = uid(c.body?.userId);
        grants.revoke(b, chatId, u);
        audit('grant.revoke', { bot: b, chatId, userId: u, by: byOf(c) });
        return { ok: true };
      },
    },
    {
      method: 'POST',
      path: '/block',
      body: true,
      handler: (c) => {
        const b = bot(c.body?.bot);
        const chatId = chat(c.body?.chatId, true);
        const u = uid(c.body?.userId);
        const on = c.body?.blocked !== false;
        if (on && (allowedFor(cfg, b).includes(u) || adminsFor(cfg, b).includes(u))) throw new ApiError(400, t('chat.accessApi.cannotBlock'), { field: 'userId' });
        grants.setBlocked(b, chatId, u, on, byOf(c));
        audit(on ? 'grant.block' : 'grant.unblock', { bot: b, chatId: chatId ?? 'all', userId: u, by: byOf(c) });
        return { ok: true };
      },
    },
  ]);
}
