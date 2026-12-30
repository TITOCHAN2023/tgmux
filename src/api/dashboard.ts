import path from 'node:path';
import { audit } from '../audit.js';
import { t } from '../i18n/index.js';
import { ApiError, type RouteContext, type RouteDef, type RouteRegistry } from '../dashboard/routes.js';
import type { HookEngine, HookSpec } from '../hooks/index.js';
import { SKILLS } from '../sendmode/skills.js';
import { SkillManager } from '../skills/index.js';
import { allOverrides, exportBundle, importBundle, listSnapshots, resetAll, rollback, setOverride, validKey } from '../skills/prompts.js';
import { HttpError } from './http.js';
import type { ApiTokenStore } from './tokens.js';
import type { Actor, TriggerService } from './trigger.js';
import type { TurnLedger } from './turns.js';
import { readCallLogs, type Connector, type ConnectorStore } from './webhook.js';

/**
 * Dashboard routes of the integrations package (docs/dashboard-api.md "APIs other features
 * provide"): /api/hooks, /api/connectors, /api/skills, /api/customization, plus the trigger /
 * results API for the logged-in UI (/api/trigger, /api/turns, /api/headless). Cookie / Mini App
 * auth, roles and CSRF are the dashboard's; the bearer-token and webhook endpoints stay outside
 * (src/api/routes.ts, src/api/webhook.ts) with their own auth.
 */

export interface DashboardRouteDeps {
  hooks: HookEngine;
  connectors: ConnectorStore;
  tokens: ApiTokenStore;
  setSecret: (name: string, v: string) => void;
  logDir: string;
  skills: SkillManager;
  home: string;
  /** Built-in system prompt (the default shown for the `system` item). */
  systemPrompt: () => string;
  triggers: TriggerService;
  ledger?: TurnLedger;
  turnResultsEnabled: () => boolean;
  primaryBot: string;
}

const who = (c: RouteContext) => (c.who.userId ? `tg:${c.who.userId}` : c.who.role);

/** Errors of the integration modules → ApiError with a zh-TW message. */
async function wrap<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    if (e instanceof ApiError) throw e;
    if (e instanceof HttpError) throw new ApiError(e.status, e.message, { errorCode: e.code });
    throw new ApiError(400, String(e?.message || e).slice(0, 300));
  }
}

// ---------------------------------------------------------------- hooks

function hookRoutes(d: DashboardRouteDeps): RouteDef[] {
  const specOf = (b: any): HookSpec => {
    const kind = b?.kind === 'http' ? 'http' : 'command';
    const target = String(b?.target ?? '').trim();
    if (!target) throw new ApiError(400, t('dashboard.ext.noTarget'), { field: 'target' });
    if (kind === 'http' && !/^https?:\/\/\S+$/.test(target)) throw new ApiError(400, t('dashboard.ext.badUrl'), { field: 'target' });
    return { event: b?.event, ...(kind === 'http' ? { url: target } : { command: target }), ...(b?.enabled === false ? { enabled: false } : {}), ...(b?.mode === 'sync' ? { mode: 'sync' } : {}), ...(typeof b?.timeoutMs === 'number' ? { timeoutMs: b.timeoutMs } : {}) };
  };
  const checkEvent = (ev: unknown) => {
    if (!d.hooks.view().events.includes(String(ev))) throw new ApiError(400, t('dashboard.ext.noEvent'), { field: 'event' });
  };
  // A hook runs a command on the host: adding or changing one needs the token login.
  return [
    { method: 'GET', path: '', handler: () => d.hooks.view() },
    {
      method: 'POST',
      path: '',
      role: 'owner',
      body: true,
      handler: (c) =>
        wrap(() => {
          checkEvent(c.body?.event);
          const spec = specOf(c.body);
          const id = `h${Date.now().toString(36)}`;
          d.hooks.edit((l) => [...l, { ...spec, id }]);
          audit('hooks.add', { id, event: spec.event, by: who(c) });
          return d.hooks.view().hooks.find((h) => h.id === id);
        }),
    },
    {
      method: 'POST',
      path: '/:id/update',
      role: 'owner',
      body: true,
      handler: (c) =>
        wrap(() => {
          if (c.body?.event !== undefined) checkEvent(c.body.event);
          let found = false;
          d.hooks.edit((l) =>
            l.map((h) => {
              if (h.id !== c.params.id) return h;
              found = true;
              const n: HookSpec = { ...h };
              if (c.body?.event !== undefined) n.event = c.body.event;
              if (c.body?.enabled !== undefined) n.enabled = !!c.body.enabled;
              if (c.body?.target !== undefined) {
                const kind = h.url ? 'http' : 'command';
                const s = specOf({ kind, target: c.body.target, event: n.event });
                delete n.url;
                delete n.command;
                Object.assign(n, kind === 'http' ? { url: s.url } : { command: s.command });
              }
              return n;
            }),
          );
          if (!found) throw new ApiError(404, t('dashboard.ext.noHook'));
          audit('hooks.update', { id: c.params.id, by: who(c) });
          return { ok: true };
        }),
    },
    {
      method: 'POST',
      path: '/:id/delete',
      role: 'owner',
      handler: (c) =>
        wrap(() => {
          let found = false;
          d.hooks.edit((l) => l.filter((h) => (h.id === c.params.id ? ((found = true), false) : true)));
          if (!found) throw new ApiError(404, t('dashboard.ext.noHook'));
          audit('hooks.remove', { id: c.params.id, by: who(c) });
          return { ok: true };
        }),
    },
    { method: 'POST', path: '/:id/test', role: 'owner', handler: (c) => wrap(() => d.hooks.test(c.params.id)) },
  ];
}

// ---------------------------------------------------------------- connectors (webhooks + trigger tokens)

function connectorView(c: Connector) {
  return {
    id: c.id,
    name: c.name,
    kind: 'webhook' as const,
    path: `/webhook/${c.id}${c.verify.mode === 'token' ? '/<token>' : ''}`,
    target: { bot: c.bot, ...(c.delivery.chatId !== undefined ? { chatId: c.delivery.chatId } : {}), ...(c.delivery.threadId !== undefined ? { threadId: c.delivery.threadId } : {}) },
    enabled: c.enabled,
    createdAt: Date.parse(c.createdAt),
    secretHint: c.secretHint ?? '',
    verify: c.verify.mode,
    delivery: c.delivery.mode,
    ...(c.instruction ? { prompt: c.instruction } : {}),
    ...(c.trustPayload ? { trustPayload: true } : {}),
  };
}

function connectorRoutes(d: DashboardRouteDeps): RouteDef[] {
  const isTok = (id: string) => id.startsWith('tok_');
  const tokId = (id: string) => id.slice(4);
  return [
    {
      method: 'GET',
      path: '',
      handler: () => ({
        connectors: [
          ...d.connectors.list().map(connectorView),
          ...d.tokens
            .list()
            .filter((t) => !t.revokedAt)
            .map((t) => ({
              id: `tok_${t.id}`,
              name: t.name,
              kind: 'trigger' as const,
              path: '/api/trigger',
              target: { bot: t.scope.bots.join(','), ...(t.scope.chats.length === 1 && t.scope.chats[0] !== '*' ? { chatId: t.scope.chats[0] } : {}) },
              enabled: !t.disabled,
              createdAt: Date.parse(t.createdAt),
              secretHint: t.hint ?? '',
              scope: t.scope,
            })),
        ],
      }),
    },
    {
      method: 'GET',
      path: '/:id/logs',
      handler: (c) => {
        if (isTok(c.params.id)) return { logs: [] };
        const r = readCallLogs(d.logDir, { id: c.params.id, limit: Number(c.url.searchParams.get('limit')) || 200 });
        return {
          logs: r.logs.map((l) => ({ at: Date.parse(l.at), status: l.status, ms: l.ms, ...(l.remote ? { remote: l.remote } : {}), summary: l.errorCode ?? (l.triggerId ? `trigger ${l.triggerId.slice(4, 12)}` : 'ok'), ...(l.idempotency ? { idempotency: l.idempotency } : {}) })),
          stats: r.stats,
        };
      },
    },
    {
      method: 'POST',
      // A token or webhook keeps working after its maker is gone, and rotating shows the secret.
      path: '',
      role: 'owner',
      body: true,
      handler: (c) =>
        wrap(() => {
          const b = c.body ?? {};
          const name = String(b.name ?? '').trim().slice(0, 80);
          if (!name) throw new ApiError(400, t('dashboard.ext.noName'), { field: 'name' });
          const tg = b.target ?? {};
          const chatId = tg.chatId === undefined || tg.chatId === '' || tg.chatId === null ? undefined : Number(tg.chatId);
          if (chatId !== undefined && !Number.isSafeInteger(chatId)) throw new ApiError(400, t('dashboard.ext.badChatId'), { field: 'target.chatId' });
          const threadId = tg.threadId ? Number(tg.threadId) : undefined;
          const bot = tg.bot ? String(tg.bot) : undefined;
          if (b.kind === 'trigger') {
            const { token, rec } = d.tokens.create(name, { bots: [bot ?? '*'], chats: [chatId ?? '*'], trigger: true });
            audit('api.token_create', { id: rec.id, by: who(c) });
            return { connector: { id: `tok_${rec.id}`, name, kind: 'trigger', path: '/api/trigger', target: { bot, chatId }, enabled: true, createdAt: Date.parse(rec.createdAt), secretHint: rec.hint }, secret: token };
          }
          const { connector, secret } = d.connectors.create(
            {
              name,
              ...(bot ? { bot } : {}),
              verify: { mode: b.verify === 'hmac' ? 'hmac' : 'token' },
              delivery: chatId !== undefined ? { mode: b.delivery === 'new_topic' ? 'new_topic' : 'fixed', chatId, ...(threadId ? { threadId } : {}) } : { mode: 'request' },
              ...(b.prompt ? { instruction: String(b.prompt).slice(0, 8000) } : {}),
            },
            d.setSecret,
          );
          audit('webhook.create', { id: connector.id, by: who(c) });
          return { connector: connectorView(connector), secret };
        }),
    },
    {
      method: 'POST',
      path: '/:id/rotate',
      role: 'owner',
      handler: (c) =>
        wrap(() => {
          const id = c.params.id;
          const secret = isTok(id) ? d.tokens.rotate(tokId(id)) : d.connectors.update(id, { rotateSecret: true }, d.setSecret).secret;
          audit('webhook.rotate', { id, by: who(c) });
          return { secret };
        }),
    },
    {
      method: 'POST',
      path: '/:id/toggle',
      role: 'owner',
      body: true,
      handler: (c) =>
        wrap(() => {
          const id = c.params.id;
          const enabled = !!c.body?.enabled;
          if (isTok(id)) {
            if (!d.tokens.setEnabled(tokId(id), enabled)) throw new ApiError(404, t('dashboard.ext.noConnector'));
          } else d.connectors.update(id, { enabled }, d.setSecret);
          audit('webhook.toggle', { id, enabled, by: who(c) });
          return { ok: true };
        }),
    },
    {
      method: 'POST',
      path: '/:id/delete',
      handler: (c) =>
        wrap(() => {
          const id = c.params.id;
          const ok = isTok(id) ? d.tokens.revoke(tokId(id)) : d.connectors.remove(id);
          if (!ok) throw new ApiError(404, t('dashboard.ext.noConnector'));
          audit('webhook.remove', { id, by: who(c) });
          return { ok: true };
        }),
    },
  ];
}

// ---------------------------------------------------------------- skills

function skillRoutes(d: DashboardRouteDeps): RouteDef[] {
  const view = () => ({
    skills: d.skills.list().map((s) => {
      const git = /^(https?:\/\/|git@|ssh:\/\/)/.test(s.source) || s.source.endsWith('.git');
      const [url, ref] = s.source.split('#');
      return {
        name: s.name,
        ...(s.description ? { description: s.description } : {}),
        source: git ? { kind: 'git' as const, url, ...(ref ? { ref } : {}) } : { kind: 'dir' as const, path: s.source },
        installedAt: Date.parse(s.installedAt),
        enabled: s.enabled !== false,
        agents: s.enabled === false ? [] : s.targets,
      };
    }),
  });
  return [
    { method: 'GET', path: '', handler: view },
    {
      method: 'POST',
      path: '/install',
      role: 'owner',
      body: true,
      handler: (c) =>
        wrap(() => {
          const src = c.body?.source;
          const source = typeof src === 'string' ? src : src?.url ? `${src.url}${src.ref ? `#${src.ref}` : ''}` : src?.path;
          if (!source || typeof source !== 'string') throw new ApiError(400, t('dashboard.ext.noSource'), { field: 'source' });
          const agents = Array.isArray(c.body?.agents) && c.body.agents.length ? c.body.agents : ['claude'];
          const rec = d.skills.add(source.trim(), { targets: agents, force: c.body?.force === true });
          audit('skills.add', { name: rec.name, by: who(c) });
          return view().skills.find((s) => s.name === rec.name);
        }),
    },
    { method: 'POST', path: '/:name/toggle', body: true, handler: (c) => wrap(() => (d.skills.toggle(c.params.name, !!c.body?.enabled), audit('skills.toggle', { name: c.params.name, by: who(c) }), { ok: true })) },
    { method: 'POST', path: '/:name/update', role: 'owner', handler: (c) => wrap(() => (d.skills.update(c.params.name), audit('skills.update', { name: c.params.name, by: who(c) }), { ok: true })) },
    {
      method: 'POST',
      path: '/:name/remove',
      handler: (c) =>
        wrap(() => {
          if (!d.skills.remove(c.params.name)) throw new ApiError(404, t('dashboard.ext.noSkill'));
          audit('skills.remove', { name: c.params.name, by: who(c) });
          return { ok: true };
        }),
    },
  ];
}

// ---------------------------------------------------------------- customization

function customizationRoutes(d: DashboardRouteDeps): RouteDef[] {
  const items = () => {
    const ov = allOverrides(d.home);
    const base = [
      { key: 'system', label: t('dashboard.ext.systemReplace'), kind: 'prompt' as const, default: d.systemPrompt() },
      { key: 'system.append', label: t('dashboard.ext.systemAppend'), kind: 'prompt' as const, default: '' },
      ...SKILLS.map((s) => ({ key: `skill.${s.name}`, label: t('dashboard.ext.builtinSkill', { name: s.name }), kind: 'skill' as const, default: s.body })),
    ];
    return base.map((b) => ({ ...b, ...(ov[b.key] !== undefined ? { value: ov[b.key] } : {}), overridden: ov[b.key] !== undefined }));
  };
  return [
    { method: 'GET', path: '', handler: () => ({ items: items(), snapshots: listSnapshots(d.home) }) },
    { method: 'GET', path: '/export', handler: () => exportBundle(d.home) },
    { method: 'POST', path: '/import', body: true, maxBody: 512 * 1024, handler: (c) => wrap(() => (importBundle(d.home, c.body?.bundle ?? c.body, who(c)), audit('customization.import', { by: who(c) }), { ok: true })) },
    { method: 'POST', path: '/reset-all', handler: (c) => wrap(() => (resetAll(d.home, who(c)), audit('customization.reset_all', { by: who(c) }), { ok: true })) },
    { method: 'POST', path: '/rollback', body: true, handler: (c) => wrap(() => (rollback(d.home, String(c.body?.snapshot ?? ''), who(c)), audit('customization.rollback', { snapshot: c.body?.snapshot, by: who(c) }), { ok: true })) },
    {
      method: 'POST',
      path: '/:key',
      body: true,
      maxBody: 128 * 1024,
      handler: (c) =>
        wrap(() => {
          const key = c.params.key;
          if (!validKey(key) || !items().some((i) => i.key === key)) throw new ApiError(404, t('dashboard.ext.noItem'));
          const v = c.body?.value;
          if (v !== null && typeof v !== 'string') throw new ApiError(400, t('dashboard.ext.badValue'), { field: 'value' });
          setOverride(d.home, key, v, who(c));
          audit('customization.set', { key, reset: v === null, by: who(c) });
          return { ok: true };
        }),
    },
  ];
}

// ---------------------------------------------------------------- trigger / results for the UI

function triggerRoutes(d: DashboardRouteDeps): Record<string, RouteDef[]> {
  const actor: Actor = { kind: 'cookie' };
  const call = async (fn: () => Promise<{ status: number; body: Record<string, unknown> }> | { status: number; body: Record<string, unknown> }) => {
    const out = await wrap(fn);
    if (out.status >= 400) throw new ApiError(out.status, String(out.body.error ?? 'error'), out.body);
    return out.body;
  };
  return {
    '/api/trigger': [
      {
        method: 'POST',
        path: '',
        body: true,
        maxBody: 512 * 1024,
        handler: (c) => {
          const o = c.body?.options;
          if (c.who.role !== 'owner' && (o?.env !== undefined || o?.workingDir !== undefined)) throw new ApiError(403, t('dashboard.api.needOwner'));
          return call(() => d.triggers.trigger(c.body, actor));
        },
      },
      {
        method: 'GET',
        path: '/:id',
        handler: (c) => {
          const r = d.triggers.findById(c.params.id);
          return r ? call(() => d.triggers.result(r.sessionId, r.triggerId, actor)) : { ok: true, state: 'not_found' };
        },
      },
    ],
    '/api/headless': [{ method: 'GET', path: '/sessions', handler: (c) => ({ ok: true, sessions: d.triggers.listVirtual(actor, c.url.searchParams.get('bot') ?? undefined) }) }],
    '/api/turns': [
      {
        method: 'GET',
        path: '/:id',
        handler: (c) => {
          if (!d.turnResultsEnabled() || !d.ledger) return { status: 'unavailable', reason: 'disabled' };
          return d.ledger.get(c.params.id);
        },
      },
      {
        method: 'GET',
        path: '/session/:sid',
        handler: (c) => (!d.turnResultsEnabled() || !d.ledger ? { status: 'unavailable', reason: 'disabled' } : { ok: true, turns: d.ledger.list(c.params.sid) }),
      },
    ],
  };
}

/** Register every integrations route on the dashboard registry. */
export function registerIntegrationRoutes(reg: RouteRegistry, d: DashboardRouteDeps): void {
  reg.register('/api/hooks', hookRoutes(d));
  reg.register('/api/connectors', connectorRoutes(d));
  reg.register('/api/skills', skillRoutes(d));
  reg.register('/api/customization', customizationRoutes(d));
  for (const [prefix, defs] of Object.entries(triggerRoutes(d))) reg.register(prefix, defs);
}

export const webhookLogDir = (home: string) => path.join(home, 'api', 'webhook-logs');
