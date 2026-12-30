/**
 * Built-in dashboard feature APIs (package A), registered on the Dashboard's own route
 * registry. Every daemon capability arrives through optional `CoreBackend` members; a missing
 * member makes the route answer 404 and the UI hides the feature.
 *
 * Shapes are documented in docs/dashboard-api.md.
 */
import type http from 'node:http';
import net from 'node:net';
import { driverKind } from '../config.js';
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import { applyConfigPatch, configSchema, configValues, ConfigValidationError, ownerPaths, readRawConfig } from '../config-writer.js';
import { log } from '../log.js';
import { t, tDyn, type Locale } from '../i18n/index.js';
import type { SessionView } from '../manager.js';
import { snapshot, type MonitorConfig, type MonitorHistory, type SessionCounts } from '../monitor.js';
import type { GrantLogin, TermScope } from './auth.js';
import type { HostTerminals } from './host-terminal.js';
import { ShellLockedError, type ShellGate } from './shell-gate.js';
import { summarizeInsights, type InsightsLedger } from './insights.js';
import { redactArgs } from './redact.js';
import { ApiError, sees, seesAll, type RouteContext, type RouteDef, type RouteRegistry } from './routes.js';
import { sessionFor } from './scope.js';
import { cleanupIdle, kanbanColumn, parseIdleHours } from './session-cleanup.js';
import type { SessionMeta } from './session-meta.js';
import type { DashboardSettings } from './settings.js';
import type { DashboardBackend, TerminalIo } from './server.js';
import { usageOf } from './usage.js';

/** Minimal Bot API surface (grammY `Api`), so tests can fake it. */
export type BotApi = Record<string, (...args: any[]) => Promise<any>>;

export interface BotInfo {
  name: string;
  username?: string;
  id?: number;
  primary: boolean;
  /** Logged in to Telegram (console mode: true). */
  online: boolean;
  defaultAgent?: string;
  description?: string;
  capabilities?: string[];
}

export interface ChatRef {
  bot: string;
  chatId: number;
  /** Last activity seen (ms). */
  lastAt?: number;
  /** Forum topics seen in this chat. */
  threads?: number[];
  /** Only a schedule names this chat; the bot has seen nothing from it. */
  scheduleOnly?: true;
}

/**
 * One per-chat × bot setting shown on the 群組 page. Package B registers more
 * (mention mode, oncall dir, default model, idle close, ...) with `registerChatSetting()`.
 */
export interface ChatSettingProvider {
  key: string;
  label: string;
  type: 'bool' | 'enum' | 'string' | 'int';
  values?: string[];
  help?: string;
  /** 'group' = groups only, 'private' = private chats only, 'any' (default). */
  chats?: 'group' | 'private' | 'any';
  /** Counts for every bot in the chat: only the owner and global admins change it. */
  global?: boolean;
  get(bot: string, chatId: number): unknown;
  /** undefined value = back to the default. Throw an Error with a zh-TW message to refuse. */
  set(bot: string, chatId: number, value: unknown, by: string): void | Promise<void>;
}

const chatSettingProviders: ChatSettingProvider[] = [];

export function registerChatSetting(p: ChatSettingProvider): void {
  if (chatSettingProviders.some((x) => x.key === p.key)) throw new Error(`chat setting ${p.key} already registered`);
  chatSettingProviders.push(p);
}

export function chatSettings(): ChatSettingProvider[] {
  return [...chatSettingProviders];
}

/** Daemon capabilities beyond the legacy DashboardBackend. All optional. */
export interface CoreBackend {
  restartById?(id: string): Promise<string>;
  /** Workbench: send text to the session's chat as if typed there; `by` is shown in the chat. */
  sendToSession?(id: string, text: string, by: string, userId?: number): Promise<{ sessionId: string }>;
  /** Set the session's name, as /rename in its chat. */
  renameById?(id: string, title: string): Promise<string>;
  /** First message of a new session in a chat that has none open. */
  startSession?(target: { bot: string; chatId: number; threadId?: number }, text: string, by: string, userId?: number): Promise<{ sessionId?: string }>;
  /** Why the session waits for the user (open question / permission), else undefined. */
  attentionOf?(id: string): string | undefined;
  sessionMeta?: SessionMeta;
  bots?(): BotInfo[];
  botApi?(name: string): BotApi | undefined;
  /** Owner only: register another bot (token → secret store, config bots[]). */
  addBot?(name: string, token: string, agent?: string): Promise<{ name: string; username?: string; secret: string }>;
  chats?(): Promise<ChatRef[]> | ChatRef[];
  /** Outbound messages of a bot in a chat (for recall), newest first. */
  botMessages?(bot: string, chatId: number, limit: number): Promise<{ messageId: number; threadId?: number; text: string; ts: number }[]>;
  /** Bot name → its id in the usage ledger; without it usage is not split by bot. */
  usageBot?(name: string): string;
  hostTerminals?: HostTerminals;
  /** Lock in front of the host terminals; without it they are unavailable. */
  shellGate?: ShellGate;
  /** Private message to every global admin (HTML), each in their language. */
  notifyAdmins?(text: (loc: Locale) => string): Promise<void>;
  insights?: InsightsLedger;
  /** Minute samples of the last day (監控 charts). */
  monitorHistory?: MonitorHistory;
}

export interface CoreDeps {
  cfg: Config;
  backend: DashboardBackend & CoreBackend;
  settings: DashboardSettings;
  termLink(id: string, scope: TermScope, by?: number, login?: GrantLogin): { url: string; exp: number };
  hostLink(name: string): string;
  extRoutes(): string[];
  io: TerminalIo;
}

const SID = /^[0-9a-f-]{36}$/;
const BOT = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** `feature`: a `dashboard.feature.*` key suffix naming what is missing. */
function need<T>(v: T | undefined | null, feature = 'generic'): T {
  if (v === undefined || v === null) throw new ApiError(404, t('dashboard.api.unavailable', { what: tDyn(`dashboard.feature.${feature}`) }));
  return v;
}

function sid(id: string): string {
  if (!SID.test(id)) throw new ApiError(400, 'bad session id');
  return id;
}

function chatIdOf(s: string): number {
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n === 0) throw new ApiError(400, 'bad chat id');
  return n;
}

function botOf(s: string): string {
  if (!BOT.test(s)) throw new ApiError(400, 'bad bot');
  return s;
}

/** https://t.me/c/<internal id>/<thread> for supergroups; the bot's chat for private chats. */
export function telegramLink(chatId: number, threadId?: number, botUsername?: string): string | undefined {
  const s = String(chatId);
  if (s.startsWith('-100')) return `https://t.me/c/${s.slice(4)}${threadId ? `/${threadId}` : ''}`;
  if (chatId > 0 && botUsername) return `https://t.me/${botUsername}`;
  return undefined;
}

function shq(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A command that reproduces the session's CLI launch on the host (secret-looking flags masked). */
export function reproCommand(cfg: Config, s: SessionView): string {
  const spec = cfg.agents[s.agent];
  if (!spec) return t('dashboard.repro.agentGone', { agent: s.agent });
  const argv = [...spec.command];
  if (driverKind(spec) === 'claude-tmux' || spec.driver === 'claude-stream') argv.push('--permission-mode', cfg.permissionMode, ...cfg.extraArgs);
  const lines = [`cd ${shq(s.cwd)} && ${redactArgs(argv).map(shq).join(' ')}`];
  if (s.attach) lines.push(t('dashboard.repro.attach', { attach: s.attach }));
  return lines.join('\n');
}

function counts(sessions: SessionView[], attention: (id: string) => string | undefined): SessionCounts {
  const c: SessionCounts = { active: sessions.length, busy: 0, idle: 0, stopped: 0, needsYou: 0 };
  for (const s of sessions) {
    c[s.status]++;
    if (attention(s.id)) c.needsYou++;
  }
  return c;
}

function sinceParam(url: URL, def = '7d'): number {
  const v = url.searchParams.get('since') || def;
  const m = /^(\d{1,3})([hd])$/.exec(v);
  if (!m) throw new ApiError(400, 'bad since');
  return Date.now() - Number(m[1]) * (m[2] === 'h' ? 3600_000 : 86400_000);
}

export function registerCoreRoutes(reg: RouteRegistry, d: CoreDeps): void {
  const b = d.backend;
  const attention = (id: string) => b.attentionOf?.(id);
  const usernameOf = (bot?: string) => b.bots?.().find((x) => x.name === (bot ?? x.name) && (bot ? true : x.primary))?.username;
  const by = (c: { who: { role: string; userId?: number }; remote: string }) => (c.who.userId ? `tg:${c.who.userId}` : `owner@${c.remote}`);
  const active = (id: string) => {
    if (!b.isActiveSession(sid(id))) throw new ApiError(404, t('dashboard.api.noSession'));
    return b.listSessions().find((s) => s.id === id);
  };

  /** Sessions, closed or open, of bots the caller sees. */
  const mine = <T extends { target: { bot?: string } }>(c: RouteContext, list: T[]): T[] => list.filter((s) => sees(c, s.target.bot));
  const botsFor = (c: RouteContext) => (b.bots?.() ?? []).filter((x) => sees(c, x.name));
  /** Chats of bots the caller sees; one that only a schedule names is for global admins. */
  const chatsFor = async (c: RouteContext) => (await need(b.chats, 'chats')()).filter((r) => sees(c, r.bot) && (!r.scheduleOnly || seesAll(c)));

  // ---------------------------------------------------------------- sessions v2
  const sessionRoutes: RouteDef[] = [
    {
      method: 'GET',
      path: '/board',
      role: 'viewer',
      handler: (c) => {
        const list = mine(c, b.listSessions()).map((s) => {
          const att = attention(s.id);
          return {
            ...sessionFor(s, c.who.role),
            locked: b.sessionMeta?.isLocked(s.id) ?? false,
            attention: att,
            column: kanbanColumn({ status: s.status, attention: att }),
            link: telegramLink(s.target.chatId, s.target.threadId, usernameOf(s.target.bot)),
          };
        });
        const closed = mine(c, b.listClosed?.() ?? []).slice(0, 30).map((s) => ({
          ...sessionFor(s, c.who.role),
          column: 'closed',
          link: telegramLink(s.target.chatId, s.target.threadId, usernameOf(s.target.bot)),
        }));
        return { sessions: list, closed, bots: botsFor(c).map((x) => x.name), agents: Object.keys(d.cfg.agents) };
      },
    },
    {
      method: 'POST',
      path: '/batch-close',
      body: true,
      handler: async (c) => {
        const ids: unknown = c.body.ids;
        if (!Array.isArray(ids) || !ids.length || ids.length > 100) throw new ApiError(400, t('dashboard.api.cleanupIds'));
        const results: { id: string; ok: boolean }[] = [];
        for (const raw of ids) {
          const id = sid(String(raw));
          results.push({ id, ok: b.isActiveSession(id) ? await b.closeById(id) : false });
        }
        log(`dashboard: batch close ${results.filter((r) => r.ok).length}/${results.length} from ${c.remote}`);
        audit('dashboard.batch_close', { count: results.length, by: by(c) });
        return { results };
      },
    },
    {
      method: 'POST',
      path: '/cleanup',
      body: true,
      handler: async (c) => {
        const hours = parseIdleHours(c.body.hours);
        if (hours === null) throw new ApiError(400, t('dashboard.api.cleanupHours'));
        const rows = b.listSessions().map((s) => ({ id: s.id, status: s.status, updatedAt: s.updatedAt, locked: b.sessionMeta?.isLocked(s.id), attention: attention(s.id) }));
        const r = await cleanupIdle(rows, hours, (id) => b.closeById(id), { dryRun: c.body.dryRun === true });
        if (c.body.dryRun !== true) {
          log(`dashboard: clean idle >${hours}h closed ${r.closed}/${r.matched} from ${c.remote}`);
          audit('dashboard.cleanup', { hours, matched: r.matched, closed: r.closed, by: by(c) });
        }
        return r;
      },
    },
    {
      method: 'POST',
      path: '/:id/lock',
      body: true,
      handler: (c) => {
        const meta = need(b.sessionMeta, 'lock');
        active(c.params.id);
        meta.setLocked(c.params.id, c.body.locked !== false, by(c));
        audit('dashboard.lock', { session: c.params.id, locked: c.body.locked !== false, by: by(c) });
        return { locked: meta.isLocked(c.params.id) };
      },
    },
    {
      method: 'POST',
      path: '/:id/restart',
      handler: async (c) => {
        const fn = need(b.restartById, 'restart');
        active(c.params.id);
        const msg = await fn(c.params.id);
        audit('dashboard.restart', { session: c.params.id, by: by(c) });
        return { message: msg.replace(/<[^>]+>/g, '') };
      },
    },
    {
      method: 'POST',
      path: '/:id/rename',
      body: true,
      handler: async (c) => {
        const fn = need(b.renameById, 'rename');
        active(c.params.id);
        const title = typeof c.body.title === 'string' ? c.body.title.replace(/\s+/g, ' ').trim() : '';
        if (!title || title.length > 64) throw new ApiError(400, t('dashboard.api.titleLength'));
        await fn(c.params.id, title);
        audit('dashboard.rename', { session: c.params.id, by: by(c) });
        return { title };
      },
    },
    {
      method: 'POST',
      path: '/start',
      body: true,
      maxBody: 16 * 1024,
      handler: async (c) => {
        const fn = need(b.startSession, 'send');
        const bot = botOf(String(c.body.bot ?? ''));
        const chatId = chatIdOf(String(c.body.chatId ?? ''));
        const threadId = c.body.threadId ? chatIdOf(String(c.body.threadId)) : undefined;
        const text = typeof c.body.text === 'string' ? c.body.text.trim() : '';
        if (!text || text.length > 8000) throw new ApiError(400, t('dashboard.api.sendLength'));
        // Only chats tgmux already knows: the page offers no others.
        if (!(await chatsFor(c)).some((x) => x.bot === bot && x.chatId === chatId)) throw new ApiError(404, t('dashboard.api.noChat'));
        const open = b.listSessions().find((s) => (s.target.bot ?? '') === bot && s.target.chatId === chatId && s.target.threadId === threadId);
        if (open) throw new ApiError(409, t('dashboard.api.chatHasSession', { id: open.title || open.id.slice(0, 8) }), { sessionId: open.id });
        const r = await fn({ bot, chatId, threadId }, text, by(c), c.who.userId);
        audit('dashboard.start_session', { session: r.sessionId, bot, chatId, by: by(c) });
        return r;
      },
    },
    {
      method: 'GET',
      path: '/:id/repro',
      handler: (c) => {
        const s = need(active(c.params.id), 'session');
        return { command: reproCommand(d.cfg, s) };
      },
    },
    {
      method: 'POST',
      path: '/:id/send',
      body: true,
      maxBody: 16 * 1024,
      handler: async (c) => {
        const fn = need(b.sendToSession, 'send');
        active(c.params.id);
        const text = typeof c.body.text === 'string' ? c.body.text.trim() : '';
        if (!text || text.length > 8000) throw new ApiError(400, t('dashboard.api.sendLength'));
        const r = await fn(c.params.id, text, by(c), c.who.userId);
        log(`dashboard: message to ${c.params.id.slice(0, 8)} from ${c.remote}`);
        audit('dashboard.send', { session: c.params.id, by: by(c), chars: text.length });
        return r;
      },
    },
    {
      method: 'POST',
      path: '/:id/term-grant',
      body: true,
      handler: (c) => {
        active(c.params.id);
        if (!b.terminalOf(c.params.id)) throw new ApiError(409, t('dashboard.api.noTerminal'));
        const scope: TermScope = c.body.scope === 'write' ? 'write' : 'read';
        const link = d.termLink(c.params.id, scope, c.who.userId, c.login);
        if (scope === 'write') audit('dashboard.term_link', { session: c.params.id, remote: c.remote, by: by(c) });
        const u = new URL(link.url);
        return { path: u.pathname + u.hash, exp: link.exp, scope };
      },
    },
    {
      method: 'GET',
      path: '/:id/messages',
      handler: async (c) => {
        const s = need(b.listSessions().find((x) => x.id === sid(c.params.id)) ?? b.listClosed?.().find((x) => x.id === c.params.id) as SessionView | undefined, 'session');
        const search = need(b.historySearch, 'history');
        const limit = Math.min(100, Math.max(1, Number(c.url.searchParams.get('limit')) || 30));
        const events = await search({ chatId: s.target.chatId, bot: s.target.bot, limit: limit * 3 });
        const mine = events.filter((e) => (s.target.threadId ? (e.threadId ?? 0) === s.target.threadId : true)).slice(-limit);
        return { messages: mine.map((e) => ({ ts: e.ts, direction: e.direction, from: e.sender?.name ?? e.sender?.username, text: e.text.slice(0, 4000), messageId: e.messageId })) };
      },
    },
  ];
  reg.register('/api/sessions', sessionRoutes);

  // ---------------------------------------------------------------- settings (config writer)
  reg.register('/api/settings', [
    {
      method: 'GET',
      path: '',
      handler: (c) => {
        const { raw, rev } = readRawConfig();
        const { fields } = configSchema(raw);
        const values = configValues(raw);
        const agents = Object.keys(d.cfg.agents);
        if (seesAll(c)) return { rev, fields, values, agents };
        const bots = Object.fromEntries(Object.entries(values.bots).filter(([name]) => sees(c, name)));
        return { rev, fields: fields.filter((f) => f.path.startsWith('bots.*.')), values: { global: {}, bots }, agents };
      },
    },
    {
      method: 'POST',
      path: '/patch',
      body: true,
      handler: (c) => {
        const refused = c.who.role === 'owner' ? [] : ownerPaths(c.body.ops);
        if (refused.length) throw new ApiError(403, t('dashboard.api.ownerSetting', { path: refused[0] }), { field: refused[0] });
        try {
          const r = applyConfigPatch({ ops: c.body.ops, rev: typeof c.body.rev === 'string' ? c.body.rev : undefined }, { live: d.cfg as any, by: by(c) });
          log(`dashboard: config patch ${r.changed.join(', ') || '(no change)'} from ${c.remote}`);
          return r;
        } catch (e) {
          if (e instanceof ConfigValidationError) throw new ApiError(e.status, e.message, e.field ? { field: e.field } : undefined);
          throw e;
        }
      },
    },
  ]);

  // ---------------------------------------------------------------- bots
  const api = (name: string): BotApi => {
    const a = b.botApi?.(botOf(name));
    if (!a) throw new ApiError(409, t('dashboard.api.botOffline', { name }));
    return a;
  };
  reg.register('/api/bots', [
    {
      method: 'GET',
      path: '',
      role: 'viewer',
      handler: (c) => ({ bots: botsFor(c).map((x) => (c.who.role === 'viewer' ? { name: x.name, username: x.username, online: x.online, primary: x.primary } : x)), canAdd: !!b.addBot && c.who.role === 'owner' }),
    },
    {
      method: 'POST',
      path: '',
      role: 'owner',
      body: true,
      handler: async (c) => {
        const fn = need(b.addBot, 'addBot');
        const name = String(c.body.name ?? '').trim().toLowerCase();
        const token = String(c.body.token ?? '').trim();
        const agent = c.body.agent ? String(c.body.agent) : undefined;
        if (!BOT.test(name)) throw new ApiError(400, t('dashboard.api.botNameRule'));
        if (agent && !d.cfg.agents[agent]) throw new ApiError(400, t('dashboard.api.noAgent', { agent }));
        try {
          const r = await fn(name, token, agent);
          log(`dashboard: added bot ${r.name} from ${c.remote}`);
          return { ...r, restartRequired: true };
        } catch (e: any) {
          throw new ApiError(400, String(e?.message || e));
        }
      },
    },
    {
      method: 'GET',
      path: '/:name/profile',
      handler: async (c) => {
        const a = api(c.params.name);
        const [n, desc, short] = await Promise.all([a.getMyName(), a.getMyDescription(), a.getMyShortDescription()]);
        return { name: n?.name ?? '', description: desc?.description ?? '', shortDescription: short?.short_description ?? '' };
      },
    },
    {
      method: 'POST',
      path: '/:name/profile',
      body: true,
      handler: async (c) => {
        const a = api(c.params.name);
        const done: string[] = [];
        const str = (k: string, max: number) => {
          const v = c.body[k];
          if (v === undefined) return undefined;
          if (typeof v !== 'string' || v.length > max) throw new ApiError(400, t('dashboard.api.maxChars', { key: k, n: max }));
          return v;
        };
        const name = str('name', 64);
        const description = str('description', 512);
        const shortDescription = str('shortDescription', 120);
        if (name !== undefined) await a.setMyName({ name }).then(() => done.push('name'));
        if (description !== undefined) await a.setMyDescription({ description }).then(() => done.push('description'));
        if (shortDescription !== undefined) await a.setMyShortDescription({ short_description: shortDescription }).then(() => done.push('shortDescription'));
        audit('dashboard.bot_profile', { bot: c.params.name, fields: done.join(','), by: by(c) });
        return { updated: done };
      },
    },
    {
      method: 'POST',
      path: '/:name/photo',
      body: true,
      maxBody: 3 * 1024 * 1024,
      handler: async (c) => {
        const a = api(c.params.name);
        if (!a.setMyProfilePhoto) throw new ApiError(501, t('dashboard.api.noProfilePhoto'));
        const b64 = String(c.body.jpegBase64 ?? '');
        const buf = Buffer.from(b64, 'base64');
        if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8) throw new ApiError(400, t('dashboard.api.photoJpeg'));
        const { InputFile } = await import('grammy');
        await a.setMyProfilePhoto({ type: 'static', photo: new InputFile(buf, 'avatar.jpg') });
        audit('dashboard.bot_photo', { bot: c.params.name, by: by(c) });
        return { ok: true };
      },
    },
  ]);

  // ---------------------------------------------------------------- chats (群組)
  const chatInfoCache = new Map<string, { at: number; v: any }>();
  const chatInfo = async (bot: string, chatId: number): Promise<any> => {
    const k = `${bot}/${chatId}`;
    const hit = chatInfoCache.get(k);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
    const a = b.botApi?.(bot);
    let v: any = { reachable: undefined };
    if (a) {
      try {
        const chat = await a.getChat(chatId);
        v = { reachable: true, title: chat.title ?? [chat.first_name, chat.last_name].filter(Boolean).join(' '), type: chat.type, isForum: !!chat.is_forum, username: chat.username };
      } catch (e: any) {
        v = { reachable: false, error: String(e?.description || e?.message || e).slice(0, 200) };
      }
    }
    chatInfoCache.set(k, { at: Date.now(), v });
    return v;
  };
  reg.register('/api/chats', [
    {
      method: 'GET',
      path: '',
      handler: async (c) => {
        const refs = await chatsFor(c);
        const sessions = b.listSessions();
        const rows = await Promise.all(
          refs.slice(0, 300).map(async (r) => ({
            ...r,
            ...(await chatInfo(r.bot, r.chatId)),
            activeSessions: sessions.filter((s) => s.target.chatId === r.chatId && (s.target.bot ?? '') === (r.bot ?? '')).length,
            link: telegramLink(r.chatId, undefined, usernameOf(r.bot)),
          })),
        );
        return { chats: rows, settings: chatSettingProviders.map(({ get: _g, set: _s, ...p }) => p) };
      },
    },
    {
      method: 'GET',
      path: '/:bot/:chatId',
      handler: async (c) => {
        const bot = botOf(c.params.bot);
        const chatId = chatIdOf(c.params.chatId);
        const info = await chatInfo(bot, chatId);
        const a = b.botApi?.(bot);
        let admins: { id: number; name: string; status: string; isBot: boolean }[] | undefined;
        let botStatus: string | undefined;
        if (a && chatId < 0 && info.reachable) {
          try {
            const list = await a.getChatAdministrators(chatId);
            admins = list.map((m: any) => ({ id: m.user.id, name: [m.user.first_name, m.user.last_name].filter(Boolean).join(' ') || m.user.username, status: m.status, isBot: !!m.user.is_bot }));
            const me = b.bots?.().find((x) => x.name === bot)?.id;
            botStatus = admins!.find((x) => x.id === me)?.status ?? 'member';
          } catch {
            admins = undefined;
          }
        }
        const kind = chatId > 0 ? 'private' : 'group';
        const settings = chatSettingProviders
          .filter((p) => !p.chats || p.chats === 'any' || p.chats === kind)
          .map(({ get, set: _s, ...p }) => ({ ...p, value: get(bot, chatId) }));
        return { bot, chatId, ...info, admins, botStatus, settings, link: telegramLink(chatId, undefined, usernameOf(bot)) };
      },
    },
    {
      method: 'POST',
      path: '/:bot/:chatId/settings',
      body: true,
      handler: async (c) => {
        const bot = botOf(c.params.bot);
        const chatId = chatIdOf(c.params.chatId);
        const changed: string[] = [];
        const shared = Object.keys(c.body).find((k) => chatSettingProviders.some((x) => x.key === k && x.global));
        if (shared && !seesAll(c)) throw new ApiError(403, t('dashboard.api.sharedSetting'), { field: shared });
        for (const [k, v] of Object.entries(c.body)) {
          const p = chatSettingProviders.find((x) => x.key === k);
          if (!p) throw new ApiError(400, t('dashboard.api.unknownSetting', { key: k }), { field: k });
          if (v !== null && v !== undefined) {
            const ok = p.type === 'bool' ? typeof v === 'boolean' : p.type === 'enum' ? typeof v === 'string' && !!p.values?.includes(v) : p.type === 'int' ? Number.isInteger(v) : typeof v === 'string' && v.length <= 1024;
            if (!ok) throw new ApiError(400, t('dashboard.config.err.field', { label: p.label, msg: t('dashboard.api.badValue') }), { field: k });
          }
          try {
            await p.set(bot, chatId, v === null ? undefined : v, by(c));
          } catch (e: any) {
            throw new ApiError(400, t('dashboard.config.err.field', { label: p.label, msg: e?.message || e }), { field: k });
          }
          changed.push(k);
        }
        audit('dashboard.chat_settings', { bot, chatId, keys: changed.join(','), by: by(c) });
        return { changed };
      },
    },
    {
      method: 'GET',
      path: '/:bot/:chatId/messages',
      handler: async (c) => {
        const fn = need(b.botMessages, 'history');
        const list = await fn(botOf(c.params.bot), chatIdOf(c.params.chatId), 200);
        const cutoff = Date.now() - 48 * 3600_000;
        return { messages: list.map((m) => ({ ...m, text: m.text.slice(0, 300), recallable: m.ts > cutoff })) };
      },
    },
    {
      method: 'POST',
      path: '/:bot/:chatId/recall',
      body: true,
      handler: async (c) => {
        const bot = botOf(c.params.bot);
        const chatId = chatIdOf(c.params.chatId);
        const ids: unknown = c.body.messageIds;
        if (!Array.isArray(ids) || !ids.length || ids.length > 50) throw new ApiError(400, t('dashboard.api.deleteCount'));
        // Only the bot's own messages from its history are offered; re-check here.
        const own = new Set((await need(b.botMessages, 'history')(bot, chatId, 500)).map((m) => m.messageId));
        const a = api(bot);
        const results: { messageId: number; ok: boolean; error?: string }[] = [];
        for (const raw of ids) {
          const id = Number(raw);
          if (!Number.isSafeInteger(id) || !own.has(id)) {
            results.push({ messageId: id, ok: false, error: t('dashboard.api.notOwnMessage') });
            continue;
          }
          try {
            await a.deleteMessage(chatId, id);
            results.push({ messageId: id, ok: true });
          } catch (e: any) {
            results.push({ messageId: id, ok: false, error: String(e?.description || e?.message || e).slice(0, 200) });
          }
        }
        audit('dashboard.recall', { bot, chatId, ok: results.filter((r) => r.ok).length, total: results.length, by: by(c) });
        return { results };
      },
    },
    {
      method: 'POST',
      path: '/:bot/:chatId/leave',
      handler: async (c) => {
        const bot = botOf(c.params.bot);
        const chatId = chatIdOf(c.params.chatId);
        if (chatId > 0) throw new ApiError(400, t('dashboard.api.cantLeavePrivate'));
        await api(bot).leaveChat(chatId);
        chatInfoCache.delete(`${bot}/${chatId}`);
        log(`dashboard: bot ${bot} left chat ${chatId} (by ${by(c)})`);
        audit('dashboard.leave_chat', { bot, chatId, by: by(c) });
        return { ok: true };
      },
    },
  ]);

  // ---------------------------------------------------------------- monitor / overview / insights
  reg.register('/api/monitor', [
    {
      method: 'GET',
      path: '',
      role: 'viewer',
      handler: async () => snapshot(counts(b.listSessions(), attention), (d.cfg as any).monitor as MonitorConfig | undefined),
    },
    { method: 'GET', path: '/history', role: 'viewer', handler: (c) => ({ points: b.monitorHistory?.list(sinceParam(c.url, '1d')) ?? [] }) },
  ]);

  reg.register('/api/overview', [
    {
      method: 'GET',
      path: '',
      role: 'viewer',
      handler: (c) => {
        const sessions = mine(c, b.listSessions());
        const admin = c.who.role !== 'viewer';
        const view = (s: SessionView) => ({ id: s.id, title: s.title, agent: s.agent, target: s.target, status: s.status, updatedAt: s.updatedAt, attention: attention(s.id), link: telegramLink(s.target.chatId, s.target.threadId, usernameOf(s.target.bot)) });
        const dayStart = new Date();
        dayStart.setHours(0, 0, 0, 0);
        let usage: unknown;
        try {
          usage = usageOf(b, { since: dayStart.getTime(), by: 'agent' }, seesAll(c) ? undefined : botsFor(c).map((x) => x.name))?.total;
        } catch {
          usage = undefined;
        }
        const sched = mine(c, (b.schedules?.list() ?? []) as any[]);
        const next = sched.filter((x: any) => x.enabled && x.state === 'active' && x.nextRun).sort((x: any, y: any) => x.nextRun - y.nextRun)[0] as any;
        return {
          bots: botsFor(c).map((x) => ({ name: x.name, username: x.username, online: x.online })),
          counts: counts(sessions, attention),
          needsYou: sessions.filter((s) => attention(s.id)).map(view),
          running: sessions.filter((s) => s.status === 'busy').map(view),
          usageToday: usage,
          budgets: seesAll(c) ? (d.cfg as any).budgets : undefined,
          schedules: { enabled: sched.filter((x: any) => x.enabled && x.state === 'active').length, nextRun: next?.nextRun, nextName: admin ? next?.name ?? next?.id : undefined },
        };
      },
    },
  ]);

  reg.register('/api/insights', [
    {
      method: 'GET',
      path: '',
      handler: (c) => {
        const ledger = need(b.insights, 'insights');
        const events = ledger.read(sinceParam(c.url, '7d')).filter((e) => sees(c, e.bot));
        const agent = c.url.searchParams.get('agent');
        return { ...summarizeInsights(agent ? events.filter((e) => e.agent === agent) : events), since: sinceParam(c.url, '7d') };
      },
    },
  ]);

  // ---------------------------------------------------------------- host terminal (owner only, locked: shell-gate.ts)
  const gate = () => {
    const g = need(b.shellGate, 'hostTerminals');
    if (!g.enabled()) throw new ApiError(403, t('dashboard.shell.off'));
    return g;
  };
  const opened = (c: RouteContext) => {
    if (!gate().open(c.sessionKey)) throw new ApiError(423, t('dashboard.shell.locked'));
    return need(b.hostTerminals, 'hostTerminals');
  };
  reg.register('/api/host-terminals', [
    {
      method: 'GET',
      path: '',
      role: 'owner',
      // The shells are listed only when unlocked.
      handler: async (c) => {
        const g = need(b.shellGate, 'hostTerminals');
        if (!g.enabled()) return { state: 'off', terminals: [] };
        const st = g.status(c.sessionKey);
        const list = st.state === 'open' ? await need(b.hostTerminals, 'hostTerminals').list() : [];
        return { ...st, terminals: list.map((x) => ({ ...x, path: d.hostLink(x.name) })) };
      },
    },
    {
      method: 'POST',
      path: '/unlock',
      role: 'owner',
      handler: async (c) => {
        const g = gate();
        try {
          return await g.request(c.sessionKey, { remote: clientAddress(c.req, c.remote), agent: String(c.req.headers['user-agent'] ?? '').slice(0, 120) });
        } catch (e: any) {
          throw new ApiError(e instanceof ShellLockedError ? e.status : 502, String(e?.message || e));
        }
      },
    },
    { method: 'POST', path: '/lock', role: 'owner', handler: (c) => ({ locked: need(b.shellGate, 'hostTerminals').lock(c.sessionKey) }) },
    {
      method: 'POST',
      path: '',
      role: 'owner',
      body: true,
      handler: async (c) => {
        const terms = opened(c);
        try {
          const x = await terms.create(typeof c.body.cols === 'number' ? Math.floor(c.body.cols) : undefined);
          log(`dashboard: host terminal ${x.name} opened from ${c.remote}`);
          audit('dashboard.host_terminal', { name: x.name, action: 'create', remote: clientAddress(c.req, c.remote) });
          return { ...x, path: d.hostLink(x.name) };
        } catch (e: any) {
          throw new ApiError(409, String(e?.message || e));
        }
      },
    },
    {
      method: 'POST',
      path: '/:name/kill',
      role: 'owner',
      handler: async (c) => {
        const ok = await opened(c).kill(c.params.name);
        if (!ok) throw new ApiError(404, t('dashboard.api.noHostTerminal'));
        audit('dashboard.host_terminal', { name: c.params.name, action: 'kill', remote: clientAddress(c.req, c.remote) });
        return { ok };
      },
    },
  ]);
}

/** Address to show on the card: behind a local proxy or tunnel, the one it added (the last; the client can send its own). */
export function clientAddress(req: http.IncomingMessage, remote: string): string {
  if (!/^(127\.|::1$|::ffff:127\.)/.test(remote)) return remote;
  const ip = String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim();
  return net.isIP(ip) ? ip : remote;
}
