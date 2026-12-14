/** Daemon wiring for /g (src/cli.ts calls makeGroupService). */
import type { BotSpec } from '../bots.js';
import { paths, secrets, type Config } from '../config.js';
import type { Manager } from '../manager.js';
import { updateConfigFile } from '../pairing.js';
import type { Store } from '../store.js';
import type { Transport } from '../transport.js';
import type { GroupBotApi, GroupBotRuntime } from './backends.js';
import { GramUserClient, loadUserSession, type UserClient } from './mtproto.js';
import { GroupService } from './service.js';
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
  return Object.assign(svc, {
    registerBot(name: string, info: { id?: number; username?: string; api?: unknown }) {
      bots.set(name, { name, id: info.id, username: info.username, api: info.api as GroupBotApi | undefined });
    },
  });
}
