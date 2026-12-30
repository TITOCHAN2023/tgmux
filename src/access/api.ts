/** Dashboard API for guest grants and blocks (docs/dashboard-api.md "Grants"): /api/grants. */
import { adminsFor, allowedFor } from '../admin.js';
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import { ApiError, registerRoutes, sees, type RouteContext } from '../dashboard/routes.js';
import type { GrantStore } from './grants.js';
import { t } from '../i18n/index.js';

const byOf = (c: RouteContext) => (c.who.userId ? `tg:${c.who.userId}` : 'dashboard');

let store: GrantStore | undefined;
/** Bot of a pending access request, by the token of its card. */
export const requestBot = (tok: string): string | undefined => store?.request(tok)?.bot;

export function registerGrantRoutes(cfg: Config, grants: GrantStore, bots: () => string[], decide?: (tok: string, act: string, by: number) => Promise<string>): void {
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
  store = grants;
  registerRoutes('/api/grants', [
    {
      method: 'GET',
      path: '',
      handler: (c) => {
        const b = c.url.searchParams.get('bot') || undefined;
        const cq = c.url.searchParams.get('chatId');
        const chatId = cq ? Number(cq) : undefined;
        const list = grants.list(b, chatId).filter((g) => sees(c, g.bot)).map((g) => ({
          bot: g.bot,
          chatId: g.chatId,
          userId: g.userId,
          ...(g.grant.name ? { name: g.grant.name } : {}),
          ...(g.grant.quota !== undefined ? { quota: { messages: g.grant.quota, used: g.grant.used } } : {}),
          ...(g.grant.expiresAt ? { expiresAt: g.grant.expiresAt } : {}),
          ...(g.grant.grantedBy ? { grantedBy: g.grant.grantedBy } : {}),
          at: g.grant.at,
        }));
        const all = grants.chatAllList(b).filter((x) => sees(c, x.bot) && (chatId === undefined || x.chatId === chatId));
        return {
          grants: list,
          chatAll: all,
          requests: grants.pendingRequests().filter((r) => sees(c, r.bot) && (!b || r.bot === b) && (chatId === undefined || r.chatId === chatId)).map((r) => ({ tok: r.tok, bot: r.bot, chatId: r.chatId, userId: r.userId, name: r.name, text: r.text?.slice(0, 300), at: r.at, minutes: r.minutes, quota: r.quota })),
          blocked: grants.blockedList(b).filter((x) => sees(c, x.bot) && (chatId === undefined || x.chatId === undefined || x.chatId === chatId)),
        };
      },
    },
    {
      method: 'POST',
      path: '',
      body: true,
      handler: (c) => {
        const b = bot(c.body?.bot);
        // 'global' = every chat of this bot, private chats included.
        const everywhere = c.body?.chatId === 'global';
        const chatId = everywhere ? 0 : chat(c.body?.chatId)!;
        const quota = c.body?.quota?.messages;
        if (quota !== undefined && (!Number.isInteger(quota) || quota < 1 || quota > 1000)) throw new ApiError(400, t('chat.accessApi.quota'), { field: 'quota' });
        const expiresAt = c.body?.expiresAt;
        if (expiresAt !== undefined && (typeof expiresAt !== 'number' || expiresAt <= Date.now())) throw new ApiError(400, t('chat.accessApi.expiresAt'), { field: 'expiresAt' });
        const minutes = expiresAt ? Math.max(1, Math.round((expiresAt - Date.now()) / 60_000)) : undefined;
        if (c.body?.all === true && !everywhere) {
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
              grants.grant(b, everywhere ? 'global' : chatId, u, { minutes, quota, ...(c.who.userId ? { by: c.who.userId } : {}) });
              audit('grant.add', { bot: b, chatId: everywhere ? 'global' : chatId, userId: u, by: byOf(c), quota, expiresAt });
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
        const chatId = c.body?.chatId === 'global' ? 0 : chat(c.body?.chatId)!;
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
      // Answer a request card from the dashboard: same effect as its buttons in Telegram.
      method: 'POST',
      path: '/requests/:tok',
      body: true,
      handler: async (c) => {
        const r = grants.request(c.params.tok);
        if (!decide || !r || r.state !== 'pending') throw new ApiError(404, t('chat.access.req.expired'));
        if (typeof c.body?.approve !== 'boolean') throw new ApiError(400, 'approve');
        return { message: await decide(r.tok, c.body.approve ? 'ok' : 'no', c.who.userId ?? 0) };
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
