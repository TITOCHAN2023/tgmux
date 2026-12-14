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
import { OverloadWatcher, type MonitorConfig } from '../monitor.js';
import { checkBotToken, looksLikeToken } from '../probe.js';
import { escapeHtml } from '../render.js';
import { saveExtraBot } from '../setup.js';
import { configEvents, type ConfigChangeEvent } from '../config-writer.js';
import { expandHome } from '../config.js';
import { botOf, keyOf, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import { adminsFor, allowedFor, accessEvents } from '../admin.js';
import { chatSettings as registeredChatSettings, registerChatSetting, type BotApi, type BotInfo, type ChatRef, type CoreBackend } from './core-api.js';
import { HostTerminals } from './host-terminal.js';
import { InsightsLedger, type ToolEvent } from './insights.js';
import { SessionMeta } from './session-meta.js';
import { miniAppSettings, dashboardSettings } from './settings.js';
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
  const insights = new InsightsLedger(path.join(paths.home, 'insights'));
  const primary = d.specs[0].name;
  const sessionById = (id: string) => d.manager.listSessions().find((s) => s.id === id);

  // ---- built-in per-chat settings (群組 page); package B registers more.
  if (!registeredChatSettings().some((p) => p.key === 'agent')) {
    registerChatSetting({
      key: 'agent',
      label: '新會話預設 Agent',
      type: 'enum',
      values: Object.keys(d.cfg.agents),
      help: '同 /agent；只影響之後新開的會話。',
      get: (bot, chatId) => d.store.prefs(keyOf({ chatId, bot })).agent,
      set: (bot, chatId, v) => {
        if (v !== undefined && !d.cfg.agents[String(v)]) throw new Error(`沒有這個 agent：${v}`);
        d.store.setPrefs(keyOf({ chatId, bot }), { agent: v as string | undefined });
      },
    });
    registerChatSetting({
      key: 'cwd',
      label: '新會話工作目錄',
      type: 'string',
      help: '同 /cd；絕對路徑。',
      get: (bot, chatId) => d.store.prefs(keyOf({ chatId, bot })).cwd,
      set: (bot, chatId, v) => {
        if (v !== undefined && !path.isAbsolute(String(v))) throw new Error('要是絕對路徑');
        if (v !== undefined && !fs.existsSync(String(v))) throw new Error('目錄不存在');
        d.store.setPrefs(keyOf({ chatId, bot }), { cwd: v as string | undefined });
      },
    });
    registerChatSetting({
      key: 'cot',
      label: '回覆顯示工具呼叫',
      type: 'bool',
      help: '同 /cot。',
      get: (bot, chatId) => d.store.chatSettings(chatId, bot).cot ?? true,
      set: (bot, chatId, v) => d.store.setChatSettings(chatId, { cot: v as boolean | undefined }, bot),
    });
    registerChatSetting({
      key: 'contextSharing',
      label: '群組近況共享',
      type: 'bool',
      chats: 'group',
      help: '同 /context_sharing；整個群組共用（存在主 bot 下）。',
      get: (_bot, chatId) => d.store.chatSettings(chatId, primary).contextSharing ?? d.cfg.groupContext?.enabled !== false,
      set: (_bot, chatId, v) => d.store.setChatSettings(chatId, { contextSharing: v as boolean | undefined }, primary),
    });
    if (d.groupCommands?.reply_mode) {
      const cmd = d.groupCommands.reply_mode;
      registerChatSetting({
        key: 'replyMode',
        label: '私聊回覆模式',
        type: 'enum',
        values: ['chat', 'topic', 'group'],
        chats: 'private',
        help: '同 /reply-mode。',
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
    }));

  /** Chats this daemon has seen: sessions, schedules and the local history directory. */
  const chats = (): ChatRef[] => {
    const out = new Map<string, ChatRef>();
    const add = (bot: string, chatId: number, at?: number, thread?: number) => {
      if (!Number.isSafeInteger(chatId) || chatId === 0) return;
      const k = `${bot}/${chatId}`;
      const r = out.get(k) ?? { bot, chatId, threads: [] };
      if (at && (!r.lastAt || at > r.lastAt)) r.lastAt = at;
      if (thread && !r.threads!.includes(thread)) r.threads!.push(thread);
      out.set(k, r);
    };
    for (const s of d.manager.listSessions()) add(botOf(s.target), s.target.chatId, s.updatedAt, s.target.threadId);
    for (const s of d.manager.listClosed()) add(botOf(s.target), s.target.chatId, s.closedAt, s.target.threadId);
    for (const t of d.scheduleTargets?.() ?? []) add(botOf(t), t.chatId, undefined, t.threadId);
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

  const backend: DashboardWiring['backend'] = {
    botTokens: () => [...d.tokens].map(([name, token]) => ({ name, token })),
    restartById: async (id) => {
      const s = sessionById(id);
      if (!s) throw new Error('找不到這個會話');
      return (await d.manager.command(s.target, 'restart', '')) ?? '已重新啟動';
    },
    sendToSession: async (id, text, by) => {
      const s = sessionById(id);
      if (!s) throw new Error('找不到這個會話');
      // Same path as a Telegram message; the chat sees who sent it from the dashboard.
      const r = await d.manager.onMessage({ target: s.target, text, auto: { notice: `<i>🖥 管理後台（${escapeHtml(by)}）傳送：</i>\n${escapeHtml(text.length > 600 ? text.slice(0, 600) + '…' : text)}` } });
      return { sessionId: r?.sessionId ?? id };
    },
    // attentionOf comes from the Manager itself (the backend object is merged into it).
    sessionMeta: meta,
    bots,
    botApi: (name) => apis.get(name),
    addBot: async (name, token, agent) => {
      if (!looksLikeToken(token)) throw new Error('token 格式不對（應該像 123456789:AAH...）');
      if ([...d.tokens.values()].includes(token)) throw new Error('這個 token 已經被這個 daemon 的 bot 使用');
      const r = await checkBotToken(token, 15);
      if (!r.ok) throw new Error(`Telegram 驗證失敗：${(r as any).error ?? (r as any).message ?? 'token 無效'}`);
      const { secret } = saveExtraBot(d.cfg, name, token, agent);
      return { name, username: r.username, secret };
    },
    chats,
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
    insights,
  };

  const watcher = new OverloadWatcher({
    cfg: () => (d.cfg as any).monitor as MonitorConfig | undefined,
    counts: () => {
      const list = d.manager.listSessions();
      return {
        active: list.length,
        busy: list.filter((s) => s.status === 'busy').length,
        idle: list.filter((s) => s.status === 'idle').length,
        stopped: list.filter((s) => s.status === 'stopped').length,
        needsYou: list.filter((s) => d.manager.attentionOf(s.id)).length,
      };
    },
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
      await api.setChatMenuButton({ chat_id: uid, menu_button: { type: 'web_app', text: '管理後台', web_app: { url } } }).catch((e: any) => warn(`setChatMenuButton ${name}/${uid}`, e?.message));
    }
  };
  /** Bot specs are copies of config.bots: keep the live-editable fields in step after a dashboard edit. */
  const onConfig = (e: ConfigChangeEvent) => {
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
    for (const name of apis.keys()) void setMenu(name);
  };

  const dash = async (target: Target, _arg: string, userId: number): Promise<string> => {
    const bot = botOf(target);
    const admin = adminsFor(d.cfg, bot).includes(userId) || d.cfg.admins.includes(userId);
    const viewer = miniAppSettings(d.cfg).viewers && (allowedFor(d.cfg, bot).includes(userId) || d.cfg.allowedUsers.includes(userId));
    if (!admin && !viewer) return '只有管理者可以開啟管理後台。';
    const url = miniAppUrl(d.cfg);
    if (!url) {
      return admin
        ? '管理後台目前只能在主機上用 <code>tgmux dashboard</code> 印出的連結登入。\n要在 Telegram 裡直接開（Mini App），請把 <code>dashboard.publicUrl</code> 設成 https 的對外網址（反向代理），再傳 /dash。'
        : '管理後台還沒有設定 https 對外網址，無法在 Telegram 裡開啟。';
    }
    if (target.chatId < 0) return 'Telegram 只允許在私聊裡開 Mini App：請私訊我 /dash。';
    const api = apis.get(bot);
    if (!api) return `管理後台：${escapeHtml(url)}（console 模式沒有 Mini App 按鈕）`;
    await api.sendMessage(target.chatId, `${admin ? '管理後台' : '管理後台（唯讀）'}：用 Telegram 身分直接登入，不需要 token。`, {
      ...(target.threadId ? { message_thread_id: target.threadId } : {}),
      reply_markup: { inline_keyboard: [[{ text: '開啟管理後台', web_app: { url } }]] },
    });
    return '';
  };

  return {
    backend,
    commands: { dash },
    onBotReady(name, info) {
      ids.set(name, { id: info.id, username: info.username });
      if (info.api) apis.set(name, info.api as BotApi);
      void setMenu(name);
    },
    attach(dashboard) {
      if (!dashboard) return;
      watcher.start();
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
      watcher.stop();
      accessEvents.off('admins', onAdmins);
      configEvents.off('change', onConfig);
    },
  };
}
