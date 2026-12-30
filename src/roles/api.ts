/** Dashboard API for roles (docs/dashboard-api.md "Roles"): /api/roles. Role ids are `<bot>:<chatId|default>`. */
import { audit } from '../audit.js';
import { ApiError, registerRoutes, sees, type RouteContext } from '../dashboard/routes.js';
import { t } from '../i18n/index.js';
import type { RoleMode, RoleStore } from './store.js';

function parseId(id: string): { bot: string; chatId?: number } {
  const m = /^([a-z0-9][a-z0-9_-]{0,31}):(default|-?\d+)$/.exec(id);
  if (!m) throw new ApiError(404, t('chat.roles.api.notFound'));
  return { bot: m[1], ...(m[2] !== 'default' ? { chatId: Number(m[2]) } : {}) };
}

const idOf = (bot: string, chatId?: number) => `${bot}:${chatId === undefined ? 'default' : chatId}`;
const byOf = (c: RouteContext) => (c.who.userId ? `tg:${c.who.userId}` : 'dashboard');

export function roleView(roles: RoleStore, bot: string, chatId?: number) {
  const text = roles.text(bot, chatId) ?? '';
  const versions = roles.versions(bot, chatId);
  const last = versions[versions.length - 1];
  const meta = roles.meta(bot, chatId);
  return {
    id: idOf(bot, chatId),
    scope: { bot, ...(chatId !== undefined ? { chatId } : {}) },
    mode: (meta.mode ?? 'replace') as RoleMode,
    inject: meta.inject,
    text,
    version: last?.version ?? 0,
    updatedAt: last?.at ?? 0,
    ...(last?.by ? { updatedBy: last.by } : {}),
  };
}

function checkMode(v: unknown): RoleMode {
  if (v === undefined) return 'replace';
  if (v !== 'append' && v !== 'replace') throw new ApiError(400, t('chat.roles.api.mode'), { field: 'mode' });
  return v;
}

function checkText(v: unknown): string {
  if (typeof v !== 'string') throw new ApiError(400, t('chat.roles.api.text'), { field: 'text' });
  if (Buffer.byteLength(v) > 32 * 1024) throw new ApiError(400, t('chat.roles.api.tooLarge'), { field: 'text' });
  return v;
}

export function registerRoleRoutes(roles: RoleStore, bots: () => string[]): void {
  const knownBot = (b: unknown): string => {
    if (typeof b !== 'string' || !bots().includes(b)) throw new ApiError(400, t('chat.roles.api.noBot'), { field: 'bot' });
    return b;
  };
  registerRoutes('/api/roles', [
    {
      method: 'GET',
      path: '',
      handler: (c) => ({ roles: roles.scopes().filter((s) => sees(c, s.bot) && bots().includes(s.bot)).map((s) => roleView(roles, s.bot, s.chatId)).filter((r) => r.text || r.version) }),
    },
    {
      method: 'POST',
      path: '',
      body: true,
      handler: (c) => {
        const bot = knownBot(c.body?.bot);
        const chatId = c.body?.chatId === undefined || c.body?.chatId === null ? undefined : Number(c.body.chatId);
        if (chatId !== undefined && !Number.isSafeInteger(chatId)) throw new ApiError(400, t('chat.roles.api.chatId'), { field: 'chatId' });
        roles.set(bot, chatId, checkText(c.body?.text), { mode: checkMode(c.body?.mode), by: byOf(c) });
        audit('role.set', { bot, chatId: chatId ?? 'default', by: byOf(c) });
        return roleView(roles, bot, chatId);
      },
    },
    {
      method: 'GET',
      path: '/:id/versions',
      handler: (c) => {
        const s = parseId(c.params.id);
        return { versions: roles.versions(s.bot, s.chatId).reverse() };
      },
    },
    {
      method: 'POST',
      path: '/:id/rollback',
      body: true,
      handler: (c) => {
        const s = parseId(c.params.id);
        try {
          roles.rollback(s.bot, s.chatId, Number(c.body?.version), byOf(c));
        } catch (e: any) {
          throw new ApiError(400, e.message, { field: 'version' });
        }
        audit('role.rollback', { bot: s.bot, chatId: s.chatId ?? 'default', version: Number(c.body?.version) });
        return { ok: true };
      },
    },
    {
      method: 'POST',
      path: '/:id/delete',
      handler: (c) => {
        const s = parseId(c.params.id);
        roles.delete(s.bot, s.chatId, byOf(c));
        audit('role.delete', { bot: s.bot, chatId: s.chatId ?? 'default', by: byOf(c) });
        return { ok: true };
      },
    },
    {
      method: 'POST',
      path: '/:id',
      body: true,
      handler: (c) => {
        const s = parseId(c.params.id);
        knownBot(s.bot);
        roles.set(s.bot, s.chatId, checkText(c.body?.text), { mode: checkMode(c.body?.mode), by: byOf(c) });
        if (c.body?.inject === 'every' || c.body?.inject === 'first') roles.setMeta(s.bot, s.chatId, { inject: c.body.inject });
        audit('role.set', { bot: s.bot, chatId: s.chatId ?? 'default', by: byOf(c) });
        return roleView(roles, s.bot, s.chatId);
      },
    },
  ]);
}
