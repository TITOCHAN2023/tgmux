/**
 * Daemon wiring of the chat features (package B): one ChatFeatures for every bot, the Manager
 * hooks, per-bot Telegram hooks, IPC ops (project / dispatch / report / whiteboard), dashboard
 * routes / config fields / per-chat settings, and the capability tag (/role cap) in the roster.
 * cli.ts calls `makeChatWiring()` once.
 */
import path from 'node:path';
import { registerGrantRoutes } from '../access/api.js';
import { MENTION_MODES } from '../access/gate.js';
import type { BotSpec } from '../bots.js';
import { paths, type Config } from '../config.js';
import { registerConfigFields, type ConfigField } from '../config-writer.js';
import { registerChatSetting, chatSettings as registeredChatSettings } from '../dashboard/core-api.js';
import { registerRoutes } from '../dashboard/routes.js';
import { registerFeedbackRoutes } from '../feedback/api.js';
import type { HistoryEvent, HistoryQuery } from '../history/types.js';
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
  const baseCaps = new Map(d.specs.map((sp) => [sp.name, [...(sp.capabilities ?? [])]]));
  const applyCap = (bot: string) => {
    const sp = d.specs.find((x) => x.name === bot);
    if (!sp) return;
    const cap = f.roles.cap(bot);
    const base = baseCaps.get(bot) ?? [];
    sp.capabilities = cap ? [cap, ...base.filter((c) => c !== cap)] : base;
  };
  for (const sp of d.specs) applyCap(sp.name);
  f.roles.onCapChange(applyCap);

  if (d.dashboard !== false) registerDashboard(d, f);

  return {
    features: f,
    tgHooks: (bot) => f.tgHooks(bot),
    onBotReady: (name, info) => {
      if (info.api) f.registerBot(name, info.api as ChatBotApi, { id: info.id, username: info.username, canReadAll: info.canReadAll });
    },
    wrap: (bot, tx) => hideLocalTransport(tx, () => !!opt(d.cfg, bot, 'hideLocalAddresses')),
    ipc: (req) => {
      if (!CHAT_IPC_OPS.has(req?.op)) return undefined;
      return (async () => {
        if (req.op === 'whiteboard') {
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

function registerDashboard(d: ChatWiringDeps, f: ChatFeatures): void {
  const bots = () => d.specs.map((s) => s.name);
  try {
    registerGrantRoutes(d.cfg, f.grants, bots);
    registerRoleRoutes(f.roles, bots);
    registerFeedbackRoutes(f.feedback);
    registerWhiteboardRoutes(f.whiteboards);
    registerRoutes('/api/projects', [{ method: 'GET', path: '', handler: () => ({ projects: f.projects.all() }) }]);
  } catch (e: any) {
    warn('chat dashboard routes', e?.message);
  }
  const fields: ConfigField[] = [
    { path: 'bots.*.blockedUsers', type: 'ids', optional: true, group: '權限與安全', label: '封鎖的使用者', help: '訊息一律忽略（管理者與 allowedUsers 不受影響）。', apply: 'live', maxLen: 500 },
    { path: 'bots.*.p2pOpen', type: 'bool', optional: true, group: '權限與安全', label: '私聊開放對話', help: '任何人都能私訊對話（不能操作）。', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.restrictGrantCommands', type: 'bool', optional: true, group: '權限與安全', label: '被授權者不能用任何斜線指令', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.canTalkDaemonCommands', type: 'strings', optional: true, group: '權限與安全', label: '對話權也能用的指令', help: '例如 status、usage。', apply: 'live', maxLen: 30 },
    { path: 'bots.*.grantDefaultMinutes', type: 'int', optional: true, min: 0, max: 10080, group: '權限與安全', label: '授權預設時長（分鐘，0 = 永久）', placeholder: '60', apply: 'live' },
    { path: 'bots.*.grantDefaultQuota', type: 'int', optional: true, min: 0, max: 1000, group: '權限與安全', label: '授權預設則數（0 = 不限）', placeholder: '3', apply: 'live' },
    { path: 'bots.*.autoGrantRequestCards', type: 'bool', optional: true, group: '權限與安全', label: '未授權者 @ 時發申請卡', placeholder: 'true', apply: 'live' },
    { path: 'bots.*.grantRequestToOwnerDm', type: 'bool', optional: true, group: '權限與安全', label: '申請卡改私訊管理者', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.regularGroupMentionMode', type: 'enum', values: MENTION_MODES, optional: true, group: '群組', label: '群組 @ 策略預設', placeholder: 'always', apply: 'live' },
    { path: 'bots.*.soloGroupMentionBypass', type: 'bool', optional: true, group: '群組', label: '一人一 bot 的群組免 @', placeholder: 'true', apply: 'live' },
    { path: 'bots.*.defaultOncall', type: 'json', optional: true, group: '群組', label: '新群組自動綁 oncall', help: '{"enabled":true,"workingDir":"~/oncall"}', apply: 'live' },
    { path: 'bots.*.defaultModel', type: 'string', optional: true, group: '常用', label: '預設模型', apply: 'new-sessions', maxLen: 80 },
    { path: 'bots.*.defaultEffort', type: 'string', optional: true, group: '常用', label: '預設思考強度', apply: 'new-sessions', maxLen: 20 },
    { path: 'bots.*.pinStreamingCard', type: 'bool', optional: true, group: '訊息', label: '群組置頂狀態卡', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.cardCommandButtons', type: 'json', optional: true, group: '訊息', label: '最終回覆的指令按鈕', help: '最多 4 個：[{"label":"狀態","command":"/status"}]', apply: 'live' },
    { path: 'bots.*.longTaskReminderMinutes', type: 'int', optional: true, min: 0, max: 1440, group: '訊息', label: '長任務提醒（分鐘，0 = 關）', apply: 'live' },
    { path: 'bots.*.footerSignature', type: 'string', optional: true, group: '訊息', label: '回覆頁尾簽名', apply: 'live', maxLen: 80 },
    { path: 'bots.*.hideLocalAddresses', type: 'bool', optional: true, group: '訊息', label: '隱藏本機網址與家目錄路徑', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.feedback', type: 'json', optional: true, group: '訊息', label: '最終回覆反饋按鈕', help: '{"enabled":true,"reasons":["結論錯誤","沒理解需求"]}', apply: 'live' },
    { path: 'bots.*.disabledPassthroughCommands', type: 'strings', optional: true, group: '會話', label: '停用的 CLI 斜線指令', apply: 'live', maxLen: 50 },
    { path: 'bots.*.customPassthroughCommands', type: 'strings', optional: true, group: '會話', label: '被授權者也能轉給 CLI 的指令', apply: 'live', maxLen: 50 },
    { path: 'bots.*.idleAutoCompact', type: 'json', optional: true, group: '會話', label: '閒置自動壓縮（Claude）', help: '{"enabled":true,"minutes":55}', apply: 'live' },
    { path: 'bots.*.assistantMode', type: 'bool', optional: true, group: '權限與安全', label: '助理模式（每位主人獨立目錄＋沙箱）', placeholder: 'false', apply: 'new-sessions' },
    { path: 'bots.*.assistantTemplateDir', type: 'path', optional: true, group: '權限與安全', label: '助理模式範本目錄', apply: 'new-sessions', maxLen: 1024 },
    { path: 'bots.*.autoStartOnGroupJoin', type: 'bool', optional: true, group: '群組', label: '加入群組時自動開會話', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.autoStartOnNewTopic', type: 'bool', optional: true, group: '群組', label: '新話題自動開會話', placeholder: 'false', apply: 'live' },
    { path: 'bots.*.welcomeDm', type: 'bool', optional: true, group: '群組', label: '加入群組後私訊邀請人使用說明', placeholder: 'true', apply: 'live' },
  ];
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
    label: '@ 策略',
    type: 'enum',
    values: MENTION_MODES,
    chats: 'group',
    help: '同 /mention_mode；留空 = 跟隨 bot 預設。',
    get: (bot, chatId) => s.chatSettings(chatId, bot).mentionMode,
    set: (bot, chatId, v) => {
      if (v !== undefined && !MENTION_MODES.includes(v as any)) throw new Error('只能是 always / topic / never / ambient');
      set(bot, chatId, { mentionMode: v });
    },
  });
  registerChatSetting({
    key: 'oncall',
    label: 'Oncall 目錄',
    type: 'string',
    chats: 'group',
    help: '同 /oncall bind；群裡每個人都能對話，新會話從這個目錄開始。留空 = 解綁。',
    get: (bot, chatId) => s.chatSettings(chatId, bot).oncall?.dir,
    set: (bot, chatId, v, by) => {
      if (v === undefined || v === '') return set(bot, chatId, { oncall: undefined, oncallReleased: true });
      const dir = String(v);
      if (!path.isAbsolute(dir)) throw new Error('要是絕對路徑');
      set(bot, chatId, { oncall: { dir, at: Date.now(), ...(Number(by.replace(/^tg:/, '')) ? { by: Number(by.replace(/^tg:/, '')) } : {}) }, oncallReleased: undefined });
      s.clearChatCwd(chatId, bot);
    },
  });
  registerChatSetting({
    key: 'model',
    label: '模型（新會話）',
    type: 'string',
    help: '同 /modelpin；留空 = 跟隨 bot 預設。',
    get: (bot, chatId) => s.prefs(keyOf({ chatId, bot })).model,
    set: (bot, chatId, v) => {
      if (v !== undefined && !/^[\w.:\[\]/-]{1,80}$/.test(String(v))) throw new Error('模型名稱格式不對');
      s.setPrefs(keyOf({ chatId, bot }), { model: v as string | undefined });
    },
  });
  registerChatSetting({ key: 'serial', label: '序列處理', type: 'bool', chats: 'group', help: '同 /serial：執行中的新訊息排隊。', get: (bot, chatId) => !!s.chatSettings(chatId, bot).serial, set: (bot, chatId, v) => set(bot, chatId, { serial: v ? true : undefined }) });
  registerChatSetting({
    key: 'idleCloseMinutes',
    label: '閒置自動關閉（分鐘）',
    type: 'int',
    help: '同 /autoclose；鎖定的會話不會被關。留空 = 不自動關。',
    get: (bot, chatId) => s.chatSettings(chatId, bot).idleCloseMinutes,
    set: (bot, chatId, v) => {
      const n = v === undefined || v === null || v === '' ? undefined : Number(v);
      if (n !== undefined && (!Number.isInteger(n) || n < 10 || n > 43200)) throw new Error('10 到 43200 分鐘');
      set(bot, chatId, { idleCloseMinutes: n });
    },
  });
  registerChatSetting({ key: 'cardPin', label: '置頂狀態卡', type: 'bool', chats: 'group', help: '同 /card pin；留空 = 跟隨 bot 預設。', get: (bot, chatId) => s.chatSettings(chatId, bot).cardPin, set: (bot, chatId, v) => set(bot, chatId, { cardPin: v === undefined ? undefined : !!v }) });
  registerChatSetting({ key: 'projectMode', label: '專案模式（主控）', type: 'bool', chats: 'group', help: '同 /project enable。', get: (bot, chatId) => !!s.chatSettings(chatId, bot).projectMode, set: (bot, chatId, v) => set(bot, chatId, { projectMode: v ? true : undefined }) });
  registerChatSetting({
    key: 'whole_chat_grant',
    label: '整群可對話（/grant）',
    type: 'bool',
    chats: 'group',
    help: '同 /grant 與 /revoke（不帶對象）。',
    get: (bot, chatId) => f.grants.chatAll(bot, chatId),
    set: (bot, chatId, v) => f.grants.setChatAll(bot, chatId, !!v),
  });
}
