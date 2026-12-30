/**
 * Daemon-side wiring of the dashboard features (package A): turns the running daemon's
 * objects into `CoreBackend` capabilities, the `/dash` command and the Mini App menu button.
 * cli.ts calls `makeDashboardWiring()` once and passes the pieces through.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BotSpec } from '../bots.js';
import { paths, type Config } from '../config.js';
import type { HistoryService } from '../history/index.js';
import { log, warn } from '../log.js';
import type { Manager } from '../manager.js';
import { MonitorHistory, OverloadWatcher, type MonitorConfig } from '../monitor.js';
import { checkBotToken, looksLikeToken } from '../probe.js';
import { escapeHtml } from '../render.js';
import { t } from '../i18n/index.js';
import { localeForTarget } from '../i18n/resolve.js';
import { saveExtraBot } from '../setup.js';
import { updateConfigFile } from '../pairing.js';
import { configEvents, type ConfigChangeEvent } from '../config-writer.js';
import { expandHome } from '../config.js';
import { botOf, keyOf, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import { adminsFor, allowedFor, accessEvents } from '../admin.js';
import { chatSettings as registeredChatSettings, registerChatSetting, type BotApi, type BotInfo, type ChatRef, type CoreBackend } from './core-api.js';
import { registerAgentRoutes } from './agents-api.js';
import { registerDispatchRoutes } from './dispatch-api.js';
import { HostTerminals } from './host-terminal.js';
import { SHELL_CB, ShellGate, type CardState, type ShellRequest } from './shell-gate.js';
import { shellCommand } from './shell-command.js';
import { InsightsLedger, type ToolEvent } from './insights.js';
import { SessionMeta } from './session-meta.js';
import { miniAppSettings, dashboardSettings } from './settings.js';
import { detectPublicIp, setRebind, webCommand } from './public-url.js';
import type { Dashboard } from './server.js';

export interface DashboardWiringDeps {
  cfg: Config;
  specs: BotSpec[];
  /** Bot name → token (loaded at startup; never sent anywhere). */
  tokens: Map<string, string>;
  manager: Manager;
  store: Store;
  router: Transport;
  history?: HistoryService;
  /** Bot name → history bot id. */
  historyBot(name?: string): string;
  /** /reply-mode etc. handlers of the group service (private chat reply mode). */
  groupCommands?: Record<string, (t: Target, arg: string, userId: number) => Promise<string>>;
  /** Scheduled task targets (chat discovery). */
  scheduleTargets?(): Target[];
  consoleMode?: boolean;
}

export interface DashboardWiring {
  backend: CoreBackend & { botTokens(): { name: string; token: string }[] };
  /** Extra slash commands: /dash. */
  commands: Record<string, (target: Target, arg: string, userId: number) => Promise<string>>;
  /** `tgmux dashboard shell …` from the host. */
  hostShell(arg: string): Promise<string>;
  /** Buttons handled outside the Manager: hsh (host terminal cards). */
  callbacks: Record<string, (data: string, userId: number) => Promise<string>>;
  /** Call from each bot's onReady with its raw Bot API. */
  onBotReady(name: string, info: { id: number; username: string; api?: unknown }): void;
  /** After the dashboard started (or failed to). */
  attach(dashboard: Dashboard | undefined): void;
  /** Tool spans for 數據洞察; wire to the event bus `tool.finished`. */
  recordToolEvent(e: ToolEvent): void;
  stop(): void;
}

function miniAppUrl(cfg: Config): string | undefined {
  const s = dashboardSettings(cfg);
  return s.publicUrl?.startsWith('https://') && miniAppSettings(cfg).enabled ? `${s.publicUrl}/app` : undefined;
}

export function makeDashboardWiring(d: DashboardWiringDeps): DashboardWiring {
  const apis = new Map<string, BotApi>();
  const ids = new Map<string, { id: number; username: string }>();
  const meta = new SessionMeta(path.join(paths.home, 'dashboard-state.json'));
  const hostTerminals = new HostTerminals();
  const shellUsers = () => (d.cfg.dashboard?.hostTerminal?.users ?? []).map(Number).filter((u) => d.cfg.admins.includes(u));

  /** Private message from the first bot that listens to this person and reaches them. */
  const reach = async (uid: number, draw: (bot: string) => readonly [string, object?]) => {
    for (const bot of [primary, ...[...apis.keys()].filter((n) => n !== primary)]) {
      const api = apis.get(bot);
      if (!api || !allowedFor(d.cfg, bot).includes(uid)) continue;
      const m = await api.sendMessage(uid, ...draw(bot)).catch((e: any) => warn(`admin message ${bot}/${uid}`, e?.message));
      if (m) return { api, bot, uid, id: m.message_id as number };
    }
    return undefined;
  };

  /** One card per person; the returned function redraws all of them, in the order of the calls. */
  const notifyShell = async (to: number[], r: ShellRequest) => {
    const draw = (uid: number, bot: string, state: CardState, by?: number | 'cli') => {
      const loc = localeForTarget({ chatId: uid, bot });
      const text = [
        t('dashboard.shell.card', undefined, loc),
        t('dashboard.shell.card.from', { remote: escapeHtml(r.remote), agent: escapeHtml(r.agent || '?') }, loc),
        t(`dashboard.shell.card.${state}`, { by: by ?? '' }, loc),
      ].join('\n\n');
      const btn = (label: string, what: string) => ({ text: label, callback_data: `${SHELL_CB}:${r.id}:${what}` });
      const rows =
        state === 'pending' ? [r.choices.map((c) => btn(c, c)), [btn(t('dashboard.shell.btn.deny', undefined, loc), 'no')]]
        : state === 'open' ? [[btn(t('dashboard.shell.btn.lock', undefined, loc), 'lock')]]
        : [];
      return [text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } }] as const;
    };
    const cards = (await Promise.all(to.map((uid) => reach(uid, (bot) => draw(uid, bot, 'pending'))))).filter((c) => !!c);
    if (!cards.length) throw new Error(t('dashboard.shell.noCard'));
    let last: Promise<unknown> = Promise.resolve();
    return (state: CardState, by?: number | 'cli') => {
      last = last.then(() => Promise.all(cards.map((c) => c.api.editMessageText(c.uid, c.id, ...draw(c.uid, c.bot, state, by)).catch((e: any) => warn('host terminal card', e?.message)))));
    };
  };
  const shellGate = new ShellGate({ users: shellUsers, notify: notifyShell });
  const shell = (arg: string, by: 'cli' | number) =>
    shellCommand(arg, {
      cfg: d.cfg, gate: shellGate, terminals: hostTerminals, by,
      tell: async (uids, text) => {
        for (const uid of uids) await reach(uid, (bot) => [text(localeForTarget({ chatId: uid, bot })), { parse_mode: 'HTML' }]);
      },
    });
  const insights = new InsightsLedger(path.join(paths.home, 'insights'));
  const primary = d.specs[0].name;
  const sessionById = (id: string) => d.manager.listSessions().find((s) => s.id === id);

  registerAgentRoutes({ cfg: d.cfg, inUse: () => d.manager.listSessions().map((s) => s.agent) });
  registerDispatchRoutes({
    file: path.join(paths.home, 'dispatch.json'),
    bots: () => bots(),
    chats: () => chats(),
    sessions: () => d.manager.listSessions(),
    deliver: async (target, text, by, uid) => ({ sessionId: (await sendAs(target, text, by, uid))?.sessionId }),
  });

  // ---- built-in per-chat settings (群組 page); package B registers more.
  if (!registeredChatSettings().some((p) => p.key === 'agent')) {
    registerChatSetting({
      key: 'agent',
      get label() {
        return t('dashboard.chatSetting.agent.label');
      },
      type: 'enum',
      get values() {
        return Object.keys(d.cfg.agents);
      },
      get help() {
        return t('dashboard.chatSetting.agent.help');
      },
      get: (bot, chatId) => d.store.prefs(keyOf({ chatId, bot })).agent,
      set: (bot, chatId, v) => {
        if (v !== undefined && !d.cfg.agents[String(v)]) throw new Error(t('dashboard.api.noAgent', { agent: String(v) }));
        d.store.setPrefs(keyOf({ chatId, bot }), { agent: v as string | undefined });
      },
    });
    registerChatSetting({
      key: 'cwd',
      get label() {
        return t('dashboard.chatSetting.cwd.label');
      },
      type: 'string',
      get help() {
        return t('dashboard.chatSetting.cwd.help');
      },
      get: (bot, chatId) => d.store.prefs(keyOf({ chatId, bot })).cwd,
      set: (bot, chatId, v) => {
        if (v !== undefined && !path.isAbsolute(String(v))) throw new Error(t('dashboard.config.err.path'));
        if (v !== undefined && !fs.existsSync(String(v))) throw new Error(t('dashboard.chatSetting.dirMissing'));
        d.store.setPrefs(keyOf({ chatId, bot }), { cwd: v as string | undefined });
      },
    });
    registerChatSetting({
      key: 'cot',
      get label() {
        return t('dashboard.chatSetting.cot.label');
      },
      type: 'bool',
      get help() {
        return t('dashboard.chatSetting.cot.help');
      },
      get: (bot, chatId) => d.store.chatSettings(chatId, bot).cot ?? true,
      set: (bot, chatId, v) => d.store.setChatSettings(chatId, { cot: v as boolean | undefined }, bot),
    });
    registerChatSetting({
      key: 'contextSharing',
      get label() {
        return t('dashboard.chatSetting.contextSharing.label');
      },
      type: 'bool',
      chats: 'group',
      global: true,
      get help() {
        return t('dashboard.chatSetting.contextSharing.help');
      },
      get: (_bot, chatId) => d.store.chatSettings(chatId, primary).contextSharing ?? d.cfg.groupContext?.enabled !== false,
      set: (_bot, chatId, v) => d.store.setChatSettings(chatId, { contextSharing: v as boolean | undefined }, primary),
    });
    if (d.groupCommands?.reply_mode) {
      const cmd = d.groupCommands.reply_mode;
      registerChatSetting({
        key: 'replyMode',
        get label() {
        return t('dashboard.chatSetting.replyMode.label');
      },
        type: 'enum',
        values: ['chat', 'topic', 'group'],
        chats: 'private',
        get help() {
        return t('dashboard.chatSetting.replyMode.help');
      },
        get: () => undefined,
        set: async (bot, chatId, v) => void (await cmd({ chatId, bot }, v === undefined ? 'inherit' : String(v), 0)),
      });
    }
  }

  const bots = (): BotInfo[] =>
    d.specs.map((sp) => ({
      name: sp.name,
      username: ids.get(sp.name)?.username,
      id: ids.get(sp.name)?.id,
      primary: !!sp.primary,
      online: d.consoleMode ? true : apis.has(sp.name),
      defaultAgent: sp.defaultAgent,
      description: sp.description,
      capabilities: sp.capabilities,
    }));

  /** Chats this daemon has seen: sessions, schedules and the local history directory. */
  const chats = (): ChatRef[] => {
    const out = new Map<string, ChatRef>();
    const add = (bot: string, chatId: number, at?: number, thread?: number, scheduled = false) => {
      if (!Number.isSafeInteger(chatId) || chatId === 0) return;
      const k = `${bot}/${chatId}`;
      const r: ChatRef = out.get(k) ?? { bot, chatId, threads: [], ...(scheduled ? { scheduleOnly: true } : {}) };
      if (!scheduled) delete r.scheduleOnly;
      if (at && (!r.lastAt || at > r.lastAt)) r.lastAt = at;
      if (thread && !r.threads!.includes(thread)) r.threads!.push(thread);
      out.set(k, r);
    };
    for (const s of d.manager.listSessions()) add(botOf(s.target), s.target.chatId, s.updatedAt, s.target.threadId);
    for (const s of d.manager.listClosed()) add(botOf(s.target), s.target.chatId, s.closedAt, s.target.threadId);
    for (const t of d.scheduleTargets?.() ?? []) add(botOf(t), t.chatId, undefined, t.threadId, true);
    if (d.history) {
      for (const sp of d.specs) {
        const dir = path.join(d.history.local.dir, d.historyBot(sp.name));
        let files: string[] = [];
        try {
          files = fs.readdirSync(dir);
        } catch {
          continue;
        }
        for (const f of files) {
          const m = /^(-?\d+)\.jsonl$/.exec(f);
          if (!m) continue;
          let at: number | undefined;
          try {
            at = fs.statSync(path.join(dir, f)).mtimeMs;
          } catch {}
          add(sp.name, Number(m[1]), at);
        }
      }
    }
    return [...out.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  };

  /** Same path as a Telegram message; the chat sees who sent it from the dashboard. */
  const sendAs = (target: Target, text: string, by: string, userId?: number) =>
    d.manager.onMessage({ target, text, ...(userId ? { fromId: userId } : {}), auto: { notice: t('dashboard.wiring.sentNotice', { by: escapeHtml(by), text: escapeHtml(text.length > 600 ? text.slice(0, 600) + '…' : text) }, localeForTarget(target)) } });

  const counts = () => {
    const list = d.manager.listSessions();
    return {
      active: list.length,
      busy: list.filter((s) => s.status === 'busy').length,
      idle: list.filter((s) => s.status === 'idle').length,
      stopped: list.filter((s) => s.status === 'stopped').length,
      needsYou: list.filter((s) => d.manager.attentionOf(s.id)).length,
    };
  };
  const trend = new MonitorHistory({ file: path.join(paths.home, 'monitor-history.json'), counts });

  const backend: DashboardWiring['backend'] = {
    botTokens: () => [...d.tokens].map(([name, token]) => ({ name, token })),
    restartById: async (id) => {
      const s = sessionById(id);
      if (!s) throw new Error(t('dashboard.wiring.noSession'));
      return (await d.manager.command(s.target, 'restart', '')) ?? t('dashboard.wiring.restarted');
    },
    sendToSession: async (id, text, by, uid) => {
      const s = sessionById(id);
      if (!s) throw new Error(t('dashboard.wiring.noSession'));
      const r = await sendAs(s.target, text, by, uid);
      return { sessionId: r?.sessionId ?? id };
    },
    renameById: async (id, title) => {
      const s = sessionById(id);
      if (!s) throw new Error(t('dashboard.wiring.noSession'));
      return (await d.manager.command(s.target, 'rename', title)) ?? '';
    },
    startSession: async (target, text, by, uid) => ({ sessionId: (await sendAs(target, text, by, uid))?.sessionId }),
    // attentionOf comes from the Manager itself (the backend object is merged into it).
    sessionMeta: meta,
    bots,
    botApi: (name) => apis.get(name),
    addBot: async (name, token, agent) => {
      if (!looksLikeToken(token)) throw new Error(t('cli.setup.badTokenFormat'));
      if ([...d.tokens.values()].includes(token)) throw new Error(t('dashboard.wiring.tokenInUse'));
      const r = await checkBotToken(token, 15);
      if (!r.ok) throw new Error(t('dashboard.wiring.verifyFailed', { error: (r as any).error ?? (r as any).message ?? t('dashboard.wiring.tokenInvalid') }));
      const { secret } = saveExtraBot(d.cfg, name, token, agent);
      return { name, username: r.username, secret };
    },
    chats,
    usageBot: d.historyBot,
    botMessages: async (bot, chatId, limit) => {
      if (!d.history) return [];
      const events = await d.history.local.query({ chatId, bot: d.historyBot(bot), limit: Math.min(limit * 3, 1000) });
      return events
        .filter((e) => e.direction === 'out' && typeof e.messageId === 'number')
        .map((e) => ({ messageId: e.messageId!, threadId: e.threadId, text: e.text, ts: e.ts }))
        .reverse()
        .slice(0, limit);
    },
    hostTerminals,
    shellGate,
    notifyAdmins: async (text) => {
      for (const uid of d.cfg.admins.map(Number)) await reach(uid, (bot) => [text(localeForTarget({ chatId: uid, bot })), { parse_mode: 'HTML' }]);
    },
    insights,
    monitorHistory: trend,
  };

  const watcher = new OverloadWatcher({
    cfg: () => (d.cfg as any).monitor as MonitorConfig | undefined,
    counts,
    notify: async (text) => {
      for (const uid of adminsFor(d.cfg, primary)) await d.router.send({ chatId: uid, bot: primary }, escapeHtml(text)).catch(() => {});
    },
  });

  /** Mini App menu button for each admin's private chat with this bot (not a global default). */
  const setMenu = async (name: string) => {
    const api = apis.get(name);
    const url = miniAppUrl(d.cfg);
    const want = ((d.cfg.dashboard ?? {}) as any).miniApp?.menuButton !== false;
    if (!api || !url || !want) return;
    for (const uid of adminsFor(d.cfg, name)) {
      await api.setChatMenuButton({ chat_id: uid, menu_button: { type: 'web_app', text: t('dashboard.wiring.menuButton', undefined, localeForTarget({ chatId: uid, bot: name })), web_app: { url } } }).catch((e: any) => warn(`setChatMenuButton ${name}/${uid}`, e?.message));
    }
  };
  /** Bot specs are copies of config.bots: keep the live-editable fields in step after a dashboard edit. */
  const onConfig = (e: ConfigChangeEvent) => {
    if (e.paths.includes('dashboard.publicUrl')) for (const name of apis.keys()) void setMenu(name);
    for (const name of e.bots) {
      const sp = d.specs.find((x) => x.name === name);
      const raw = d.cfg.bots?.find((b) => String(b.name).toLowerCase() === name);
      if (!sp || !raw) continue;
      sp.defaultAgent = raw.defaultAgent;
      sp.defaultCwd = raw.defaultCwd ? expandHome(raw.defaultCwd) : undefined;
      sp.description = raw.description;
      sp.capabilities = raw.capabilities;
      sp.groupCreation = raw.groupCreation;
      if (Array.isArray(raw.admins)) sp.admins = raw.admins.map(Number);
      else delete sp.admins;
    }
  };
  const onAdmins = () => {
    // Whoever stops being an admin has to be registered on the host again.
    const users = d.cfg.dashboard?.hostTerminal?.users;
    if (users?.some((u) => !d.cfg.admins.includes(Number(u)))) {
      const keep = shellUsers();
      d.cfg.dashboard!.hostTerminal!.users = keep;
      try {
        updateConfigFile((raw) => {
          if (raw.dashboard?.hostTerminal) raw.dashboard.hostTerminal.users = keep;
        });
      } catch (e: any) {
        warn('host terminal registrations', e?.message);
      }
    }
    for (const name of apis.keys()) void setMenu(name);
  };

  const dash = async (target: Target, arg: string, userId: number): Promise<string> => {
    const bot = botOf(target);
    const admin = adminsFor(d.cfg, bot).includes(userId) || d.cfg.admins.includes(userId);
    const viewer = miniAppSettings(d.cfg).viewers && (allowedFor(d.cfg, bot).includes(userId) || d.cfg.allowedUsers.includes(userId));
    if (!admin && !viewer) return t('dashboard.dash.adminsOnly');
    if (/^shell\b/i.test(arg.trim())) {
      return shell(arg.trim().slice(5), userId);
    }
    // How the host is reached from outside: not for the admins of a single bot.
    if (arg.trim()) return d.cfg.admins.includes(userId) ? escapeHtml((await webCommand(d.cfg, arg, `tg:${userId}`)) ?? t('dashboard.url.usage')) : t('dashboard.dash.adminsOnly');
    const url = miniAppUrl(d.cfg);
    if (!url) {
      return admin
        ? t('dashboard.dash.noPublicUrlAdmin')
        : t('dashboard.dash.noPublicUrl');
    }
    if (target.chatId < 0) return t('dashboard.dash.privateOnly');
    const api = apis.get(bot);
    if (!api) return t('dashboard.dash.consoleUrl', { url: escapeHtml(url) });
    await api.sendMessage(target.chatId, admin ? t('dashboard.dash.openAdmin') : t('dashboard.dash.openViewer'), {
      ...(target.threadId ? { message_thread_id: target.threadId } : {}),
      reply_markup: { inline_keyboard: [[{ text: t('dashboard.dash.openButton'), web_app: { url } }]] },
    });
    return '';
  };

  return {
    backend,
    commands: { dash },
    hostShell: (arg) => shell(arg, 'cli'),
    callbacks: { [SHELL_CB]: async (data, userId) => shellGate.callback(data, userId) },
    onBotReady(name, info) {
      ids.set(name, { id: info.id, username: info.username });
      if (info.api) apis.set(name, info.api as BotApi);
      void setMenu(name);
    },
    attach(dashboard) {
      if (!dashboard) return;
      setRebind((host, port) => dashboard.rebind(host, port));
      void detectPublicIp(d.cfg).catch((e) => warn('dashboard public IP', e?.message));
      watcher.start();
      trend.start();
      accessEvents.on('admins', onAdmins);
      configEvents.on('change', onConfig);
      // Locks of sessions that are gone.
      const keep = new Set([...d.manager.listSessions(), ...d.manager.listClosed()].map((s) => s.id));
      meta.prune(keep);
      log(`dashboard: ${miniAppUrl(d.cfg) ? `Telegram Mini App at ${miniAppUrl(d.cfg)}` : 'Mini App off (needs an https dashboard.publicUrl)'}`);
    },
    recordToolEvent: (e) => {
      try {
        insights.record(e);
      } catch (err: any) {
        warn('insights', err?.message);
      }
    },
    stop() {
      setRebind(undefined);
      shellGate.lock();
      watcher.stop();
      trend.stop();
      accessEvents.off('admins', onAdmins);
      configEvents.off('change', onConfig);
    },
  };
}
