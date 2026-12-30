/**
 * Daemon wiring of the chat features (package B): one ChatFeatures for every bot, the Manager
 * hooks, per-bot Telegram hooks, IPC ops (project / dispatch / report / whiteboard), dashboard
 * routes / config fields / per-chat settings, and the capability tag (/role cap) in the roster.
 * cli.ts calls `makeChatWiring()` once.
 */
import path from 'node:path';
import { registerGrantRoutes } from '../access/api.js';
import { isHostCaller } from '../api/tokens.js';
import { MENTION_MODES } from '../access/gate.js';
import type { BotSpec } from '../bots.js';
import { paths, type Config } from '../config.js';
import { configGroupName, registerConfigFields, type ConfigField, type ConfigGroupId } from '../config-writer.js';
import { registerChatSetting, chatSettings as registeredChatSettings } from '../dashboard/core-api.js';
import { registerRoutes } from '../dashboard/routes.js';
import { registerFeedbackRoutes } from '../feedback/api.js';
import type { HistoryEvent, HistoryQuery } from '../history/types.js';
import { hasKey, t, tDyn } from '../i18n/index.js';
import { warn } from '../log.js';
import type { Manager } from '../manager.js';
import { registerRoleRoutes } from '../roles/api.js';
import { keyOf, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import { registerWhiteboardRoutes } from '../whiteboard/api.js';
import { runWhiteboard } from '../whiteboard/cli.js';
import { ChatFeatures, type ChatBotApi } from './features.js';
import { hideLocalTransport } from './hide-local.js';
import { opt } from '../access/opts.js';
import type { ChatTgHooks } from './types.js';

export interface ChatWiringDeps {
  cfg: Config;
  specs: BotSpec[];
  store: Store;
  manager: Manager;
  router: Transport;
  history?: { query(q: HistoryQuery): Promise<HistoryEvent[]> };
  historyBot(name?: string): string;
  groupCommands?: Record<string, (t: Target, arg: string, userId: number, meta?: any) => Promise<string>>;
  /** Register dashboard routes / fields / chat settings (false in tests that build several). */
  dashboard?: boolean;
}

export interface ChatWiring {
  features: ChatFeatures;
  tgHooks(bot: string): ChatTgHooks;
  mayTalk(bot: string, chatId: number, userId: number): boolean;
  buttonOwner(data: string): { bot: string; chatId: number } | undefined;
  onBotReady(name: string, info: { id: number; username: string; canReadAll?: boolean; api?: unknown }): void;
  /** Wrap a bot's raw transport (hideLocalAddresses). */
  wrap(bot: string, tx: Transport): Transport;
  /** IPC ops of this package; `undefined` = not ours. */
  ipc(req: any): Promise<unknown> | undefined;
  /** Commands for console mode (operator context). */
  consoleCommands(): Record<string, (t: Target, arg: string, userId: number) => Promise<string>>;
  stop(): void;
}

export const CHAT_IPC_OPS = new Set(['project', 'dispatch', 'report', 'whiteboard']);

export function makeChatWiring(d: ChatWiringDeps): ChatWiring {
  const f = new ChatFeatures({
    cfg: d.cfg,
    store: d.store,
    manager: d.manager,
    tx: d.router,
    home: paths.home,
    history: d.history,
    historyBot: d.historyBot,
    groupCommands: d.groupCommands,
    lockFile: path.join(paths.home, 'dashboard-state.json'),
  });
  d.manager.setChatHooks(f.managerHooks());
  f.start();

  // /role cap: the capability tag leads the bot's capabilities in tgmux bots / the hub roster.
  const baseCaps = new Map<string, string[]>();
  const applyCap = (bot: string) => {
    const sp = d.specs.find((x) => x.name === bot);
    if (!sp) return;
    const cap = f.roles.cap(bot);
    if (!baseCaps.has(bot)) baseCaps.set(bot, [...(sp.capabilities ?? [])]);
    const base = baseCaps.get(bot)!;
    sp.capabilities = cap ? [cap, ...base.filter((c) => c !== cap)] : base;
  };
  for (const sp of d.specs) applyCap(sp.name);
  f.roles.onCapChange(applyCap);

  if (d.dashboard !== false) registerDashboard(d, f);

  return {
    features: f,
    tgHooks: (bot) => f.tgHooks(bot),
    mayTalk: (bot, chatId, userId) => f.mayTalk(bot, chatId, userId),
    buttonOwner: (data) => f.buttonOwner(data),
    onBotReady: (name, info) => {
      if (!baseCaps.has(name)) applyCap(name); // added while running
      if (info.api) f.registerBot(name, info.api as ChatBotApi, { id: info.id, username: info.username, canReadAll: info.canReadAll });
    },
    wrap: (bot, tx) => hideLocalTransport(tx, () => !!opt(d.cfg, bot, 'hideLocalAddresses')),
    ipc: (req) => {
      if (!CHAT_IPC_OPS.has(req?.op)) return undefined;
      return (async () => {
        if (req.op === 'whiteboard') {
          // No session = every chat's boards: the host credential, never just the socket (`tgmux whiteboard` on the host opens the files itself).
          if (req.session === undefined && !isHostCaller(paths.run, req.host)) throw new Error('tgmux whiteboard: needs a tgmux session (TGMUX_SESSION) or the host credential');
          const rec = req.session !== undefined ? d.manager.authIpc(req, ['read', 'status', 'list', 'current', 'path'].includes(req.action) && !req.create ? 'read' : 'chat') : undefined;
          return runWhiteboard(f.whiteboards, req, rec);
        }
        const rec = d.manager.authIpc(req, req.op === 'project' && (req.action ?? 'status') === 'status' ? 'read' : 'chat');
        return f.projectIpc(rec, req);
      })();
    },
    consoleCommands: () => {
      const out: Record<string, (t: Target, arg: string, userId: number) => Promise<string>> = {};
      const hooks = (bot: string) => f.tgHooks(bot);
      for (const name of ['grant', 'revoke', 'mention_mode', 'oncall', 'role', 'model', 'effort', 'modelpin', 'models', 'repo', 'keys', 'card', 'relay', 'quote', 'rewind', 'idlecompact', 'btw', 'serial', 'autoclose', 'assistant', 'project', 'dismiss']) {
        out[name] = async (t, arg, userId) =>
          (await hooks(t.bot ?? d.specs[0].name).command(t, name, arg, { userId, operator: true, chatType: t.chatId > 0 ? 'private' : 'supergroup', messageId: 0, mentions: [] })) ?? '';
      }
      return out;
    },
    stop: () => f.stop(),
  };
}

/** A per-bot config field whose group, label and help follow the reader's locale (`chat.field.<name>.{label,help}`). */
type ChatFieldDef = Omit<ConfigField, 'group' | 'label'> & { group: ConfigGroupId };

function chatField(def: ChatFieldDef): ConfigField {
  const { group, ...rest } = def;
  const name = def.path.replace(/^bots\.\*\./, '');
  const helpKey = `chat.field.${name}.help`;
  return Object.defineProperties({ ...rest } as ConfigField, {
    group: { get: () => configGroupName(group), enumerable: true, configurable: true },
    label: { get: () => tDyn(`chat.field.${name}.label`, undefined, def.path), enumerable: true, configurable: true },
    ...(hasKey(helpKey) ? { help: { get: () => t(helpKey), enumerable: true, configurable: true } } : {}),
  });
}

function registerDashboard(d: ChatWiringDeps, f: ChatFeatures): void {
  const bots = () => d.specs.map((s) => s.name);
  try {
    registerGrantRoutes(d.cfg, f.grants, bots, (tok, act, by) => f.access.onRequestCard(tok, act, by));
    registerRoleRoutes(f.roles, bots);
    registerFeedbackRoutes(f.feedback);
    registerWhiteboardRoutes(f.whiteboards);
    registerRoutes('/api/projects', [{ method: 'GET', path: '', handler: () => ({ projects: f.projects.all() }) }]);
  } catch (e: any) {
    warn('chat dashboard routes', e?.message);
  }
  const fields: ConfigField[] = (
    [
    { path: 'bots.*.blockedUsers', type: 'ids', optional: true, group: 'security', apply: 'live', maxLen: 500 },
    { path: 'bots.*.p2pOpen', owner: true, type: 'bool', optional: true, group: 'security', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.restrictGrantCommands', owner: true, type: 'bool', optional: true, group: 'security', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.canTalkDaemonCommands', owner: true, type: 'strings', optional: true, group: 'security', apply: 'live', maxLen: 30 },
    { path: 'bots.*.grantDefaultMinutes', type: 'int', optional: true, min: 0, max: 10080, group: 'security', placeholder: '60', apply: 'live' },
    { path: 'bots.*.grantDefaultQuota', type: 'int', optional: true, min: 0, max: 1000, group: 'security', placeholder: '3', apply: 'live' },
    { path: 'bots.*.autoGrantRequestCards', type: 'bool', optional: true, group: 'security', placeholder: 'true', apply: 'live' },
    { path: 'bots.*.grantRequestToOwnerDm', type: 'bool', optional: true, group: 'security', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.regularGroupMentionMode', type: 'enum', values: MENTION_MODES, optional: true, group: 'groups', placeholder: 'always', apply: 'live' },
    { path: 'bots.*.soloGroupMentionBypass', type: 'bool', optional: true, group: 'groups', placeholder: 'true', apply: 'live' },
    { path: 'bots.*.defaultOncall', owner: true, type: 'json', optional: true, group: 'groups', help: '{"enabled":true,"workingDir":"~/oncall"}', apply: 'live' },
    { path: 'bots.*.defaultModel', type: 'string', optional: true, group: 'common', apply: 'new-sessions', maxLen: 80 },
    { path: 'bots.*.defaultEffort', type: 'string', optional: true, group: 'common', apply: 'new-sessions', maxLen: 20 },
    { path: 'bots.*.pinStreamingCard', type: 'bool', optional: true, group: 'messages', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.cotEnabled', type: 'bool', optional: true, group: 'messages', placeholder: 'true', apply: 'new-sessions' },
    { path: 'bots.*.turnReminder', type: 'bool', optional: true, group: 'messages', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.cardCommandButtons', type: 'json', optional: true, group: 'messages', apply: 'live' },
    { path: 'bots.*.longTaskReminderMinutes', type: 'int', optional: true, min: 0, max: 1440, group: 'messages', apply: 'live' },
    { path: 'bots.*.footerSignature', type: 'string', optional: true, group: 'messages', apply: 'live', maxLen: 80 },
    { path: 'bots.*.hideLocalAddresses', type: 'bool', optional: true, group: 'messages', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.feedback', type: 'json', optional: true, group: 'messages', apply: 'live' },
    { path: 'bots.*.disabledPassthroughCommands', type: 'strings', optional: true, group: 'sessions', apply: 'live', maxLen: 50 },
    { path: 'bots.*.customPassthroughCommands', owner: true, type: 'strings', optional: true, group: 'sessions', apply: 'live', maxLen: 50 },
    { path: 'bots.*.idleAutoCompact', type: 'json', optional: true, group: 'sessions', help: '{"enabled":true,"minutes":55}', apply: 'live' },
    { path: 'bots.*.assistantMode', owner: true, type: 'bool', optional: true, group: 'security', placeholder: 'false', apply: 'new-sessions' },
    { path: 'bots.*.assistantTemplateDir', owner: true, type: 'path', optional: true, group: 'security', apply: 'new-sessions', maxLen: 1024 },
    { path: 'bots.*.autoStartOnGroupJoin', type: 'bool', optional: true, group: 'groups', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.autoStartOnNewTopic', type: 'bool', optional: true, group: 'groups', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.welcomeDm', type: 'bool', optional: true, group: 'groups', placeholder: 'true', apply: 'live' },
    ] satisfies ChatFieldDef[]
  ).map(chatField);
  try {
    registerConfigFields(fields);
  } catch (e: any) {
    warn('chat config fields', e?.message);
  }
  if (registeredChatSettings().some((p) => p.key === 'mentionMode')) return;
  const s = d.store;
  const set = (bot: string, chatId: number, patch: Record<string, unknown>) => s.setChatSettings(chatId, patch as any, bot);
  registerChatSetting({
    key: 'mentionMode',
    get label() {
      return t('chat.setting.mentionMode.label');
    },
    type: 'enum',
    values: MENTION_MODES,
    chats: 'group',
    get help() {
      return t('chat.setting.mentionMode.help');
    },
    get: (bot, chatId) => s.chatSettings(chatId, bot).mentionMode,
    set: (bot, chatId, v) => {
      if (v !== undefined && !MENTION_MODES.includes(v as any)) throw new Error(t('chat.setting.mentionMode.err'));
      set(bot, chatId, { mentionMode: v });
    },
  });
  registerChatSetting({
    key: 'oncall',
    get label() {
      return t('chat.setting.oncall.label');
    },
    type: 'string',
    chats: 'group',
    get help() {
      return t('chat.setting.oncall.help');
    },
    get: (bot, chatId) => s.chatSettings(chatId, bot).oncall?.dir,
    set: (bot, chatId, v, by) => {
      if (v === undefined || v === '') return set(bot, chatId, { oncall: undefined, oncallReleased: true });
      const dir = String(v);
      if (!path.isAbsolute(dir)) throw new Error(t('chat.setting.oncall.err'));
      set(bot, chatId, { oncall: { dir, at: Date.now(), ...(Number(by.replace(/^tg:/, '')) ? { by: Number(by.replace(/^tg:/, '')) } : {}) }, oncallReleased: undefined });
      s.clearChatCwd(chatId, bot);
    },
  });
  registerChatSetting({
    key: 'model',
    get label() {
      return t('chat.setting.model.label');
    },
    type: 'string',
    get help() {
      return t('chat.setting.model.help');
    },
    get: (bot, chatId) => s.prefs(keyOf({ chatId, bot })).model,
    set: (bot, chatId, v) => {
      if (v !== undefined && !/^[\w.:\[\]/-]{1,80}$/.test(String(v))) throw new Error(t('chat.setting.model.err'));
      s.setPrefs(keyOf({ chatId, bot }), { model: v as string | undefined });
    },
  });
  registerChatSetting({
    key: 'serial',
    get label() {
      return t('chat.setting.serial.label');
    },
    type: 'bool',
    chats: 'group',
    get help() {
      return t('chat.setting.serial.help');
    },
    get: (bot, chatId) => !!s.chatSettings(chatId, bot).serial,
    set: (bot, chatId, v) => set(bot, chatId, { serial: v ? true : undefined }),
  });
  registerChatSetting({
    key: 'idleCloseMinutes',
    get label() {
      return t('chat.setting.idleClose.label');
    },
    type: 'int',
    get help() {
      return t('chat.setting.idleClose.help');
    },
    get: (bot, chatId) => s.chatSettings(chatId, bot).idleCloseMinutes,
    set: (bot, chatId, v) => {
      const n = v === undefined || v === null || v === '' ? undefined : Number(v);
      if (n !== undefined && (!Number.isInteger(n) || n < 10 || n > 43200)) throw new Error(t('chat.setting.idleClose.err'));
      set(bot, chatId, { idleCloseMinutes: n });
    },
  });
  registerChatSetting({
    key: 'cardPin',
    get label() {
      return t('chat.setting.cardPin.label');
    },
    type: 'bool',
    chats: 'group',
    get help() {
      return t('chat.setting.cardPin.help');
    },
    get: (bot, chatId) => s.chatSettings(chatId, bot).cardPin,
    set: (bot, chatId, v) => set(bot, chatId, { cardPin: v === undefined ? undefined : !!v }),
  });
  registerChatSetting({
    key: 'projectMode',
    get label() {
      return t('chat.setting.projectMode.label');
    },
    type: 'bool',
    chats: 'group',
    get help() {
      return t('chat.setting.projectMode.help');
    },
    get: (bot, chatId) => !!s.chatSettings(chatId, bot).projectMode,
    set: (bot, chatId, v) => set(bot, chatId, { projectMode: v ? true : undefined }),
  });
  registerChatSetting({
    key: 'whole_chat_grant',
    get label() {
      return t('chat.setting.wholeChat.label');
    },
    type: 'bool',
    chats: 'group',
    get help() {
      return t('chat.setting.wholeChat.help');
    },
    get: (bot, chatId) => f.grants.chatAll(bot, chatId),
    set: (bot, chatId, v) => f.grants.setChatAll(bot, chatId, !!v),
  });
}
