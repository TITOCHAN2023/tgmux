/** Daemon wiring for /g (src/cli.ts calls makeGroupService). */
import path from 'node:path';
import type { BotSpec } from '../bots.js';
import { paths, secrets, type Config } from '../config.js';
import type { Manager } from '../manager.js';
import { RoleStore } from '../roles/store.js';
import { updateConfigFile } from '../pairing.js';
import { audit } from '../audit.js';
import type { ChatFeatures } from '../chatcmd/features.js';
import type { HistoryEvent, HistoryQuery } from '../history/types.js';
import { botOf, type Store } from '../store.js';
import type { Transport } from '../transport.js';
import type { GroupBotApi, GroupBotRuntime } from './backends.js';
import { GramUserClient, loadUserSession, type UserClient } from './mtproto.js';
import { registerGroupRoutes } from './dashboard.js';
import { GroupService, type GroupExtras } from './service.js';
import { GroupStore } from './state.js';

export { groupCmd } from './cli.js';

export interface GroupWiring {
  cfg: Config;
  specs: BotSpec[];
  store: Store;
  manager: Pick<Manager, 'onMessage' | 'cwdFor' | 'agentFor'>;
  router: Transport;
  canPost: (bot: string, chatId: number) => Promise<boolean | undefined>;
  tz?: string;
  /** false: no dashboard routes (tests, console tools). */
  dashboard?: boolean;
}

export function makeGroupService(w: GroupWiring): GroupService & { registerBot(name: string, info: { id?: number; username?: string; api?: unknown }): void } {
  const bots = new Map<string, GroupBotRuntime>();
  let cached: { savedAt: string; client: UserClient } | undefined;
  const svc = new GroupService({
    cfg: w.cfg,
    specs: w.specs,
    store: w.store,
    groups: GroupStore.at(paths.home),
    tx: w.router,
    onMessage: (m) => w.manager.onMessage(m),
    cwdFor: (t) => w.manager.cwdFor(t),
    agentFor: (t) => w.manager.agentFor(t),
    bot: (name) => bots.get(name) ?? (w.specs.some((s) => s.name === name) ? { name } : undefined),
    canPost: w.canPost,
    userClient: () => {
      // Read the encrypted session on demand: `tgmux group login` works without a daemon restart.
      let s;
      try {
        s = loadUserSession(secrets());
      } catch {
        return undefined;
      }
      if (!s) return (cached = undefined);
      if (cached?.savedAt !== s.savedAt) cached = { savedAt: s.savedAt, client: new GramUserClient(s, w.cfg.group?.mtproto) };
      return cached.client;
    },
    saveWorkspace: (chatId) =>
      updateConfigFile((raw) => {
        raw.group = { ...(raw.group ?? {}) };
        if (chatId) raw.group.workspaceChatId = chatId;
        else delete raw.group.workspaceChatId;
      }),
    tz: w.tz,
  });
  // Dashboard "create group" page. Profiles are read from the same directory the chat features use.
  if (w.dashboard !== false) registerGroupRoutes(svc, w.cfg, () => new RoleStore(path.join(paths.home, 'roles')).profiles());
  return Object.assign(svc, {
    registerBot(name: string, info: { id?: number; username?: string; api?: unknown }) {
      bots.set(name, { name, id: info.id, username: info.username, api: info.api as GroupBotApi | undefined });
    },
  });
}

/** The pieces of other features GroupExtras needs (chat features, sessions, history). */
export interface GroupExtrasDeps {
  chat: Pick<ChatFeatures, 'roles' | 'projects' | 'renderCard'>;
  store: Pick<Store, 'listForChat' | 'setChatSettings'>;
  manager: Pick<Manager, 'closeById' | 'resumeById'>;
  history?: (q: HistoryQuery) => Promise<HistoryEvent[]>;
}

/** GroupExtras backed by the daemon's roles, project cards, sessions and history. */
export function groupExtras(d: GroupExtrasDeps): GroupExtras {
  return {
    roleProfileExists: (name) => !!d.chat.roles.profile(name),
    applyRoleProfile: (bot, chatId, name, by) => {
      const text = d.chat.roles.profile(name)?.[bot];
      if (!text) return 'none';
      d.chat.roles.set(bot, chatId, text, { mode: 'replace', by: String(by) });
      audit('role.profile_apply', { bot, chatId, profile: name, by, via: 'g' });
      return 'applied';
    },
    projectCard: async (dest, o) => {
      const p = d.chat.projects.init(dest.chatId, { title: o.title, goal: o.goal, controller: { bot: botOf(dest), ...(dest.threadId ? { threadId: dest.threadId } : {}) } });
      d.store.setChatSettings(dest.chatId, { projectMode: true }, botOf(dest));
      await d.chat.renderCard(p);
    },
    participants: async (chatId, threadId) => {
      if (!d.history) return [];
      const evs = await d.history({ chatId, ...(threadId ? { threadId } : {}), limit: 1000 });
      const out: number[] = [];
      for (const e of [...evs].sort((a, b) => b.ts - a.ts)) {
        const id = e.sender.id;
        if (e.direction === 'in' && id && !e.sender.isBot && !out.includes(id)) out.push(id);
      }
      return out;
    },
    resumeLast: async (target, by) => {
      const mine = d.store.listForChat(target.chatId, botOf(target)).filter((r) => (r.target.threadId ?? 0) === (target.threadId ?? 0));
      if (!mine.length || mine.some((r) => r.status === 'active')) return false;
      return (await d.manager.resumeById(mine[0].id, by)).ok;
    },
    closeSessions: async (chatId, threadId, bots, reason) => {
      let n = 0;
      for (const bot of new Set(bots)) {
        for (const r of d.store.listForChat(chatId, bot)) {
          if (r.status !== 'active' || (threadId !== undefined && r.target.threadId !== threadId)) continue;
          if (await d.manager.closeById(r.id, reason).catch(() => false)) n++;
        }
      }
      return n;
    },
  };
}
