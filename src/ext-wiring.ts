/**
 * Daemon wiring of the extension packages: plugins (src/plugins/), model proxy (src/proxy/),
 * decision board + steward (src/decide/). cli.ts calls this once and plugs the result into the
 * command table, the Telegram hooks, the IPC switch and shutdown.
 */
import { adminsFor, allowedFor } from './admin.js';
import { readHostToken } from './api/tokens.js';
import type { BotSpec } from './bots.js';
import type { Config } from './config.js';
import { DecisionService } from './decide/service.js';
import { warn } from './log.js';
import type { Manager } from './manager.js';
import { makePluginWiring } from './plugins/wiring.js';
import { makeProxyWiring } from './proxy/wiring.js';
import { timingSafeEqualStr } from './secure-fs.js';
import { botOf, type Target } from './store.js';
import type { Transport } from './transport.js';
import { t as tr } from './i18n/index.js';

type CommandFn = (target: Target, arg: string, userId: number, meta?: any) => Promise<string>;

export function makeExtensionsWiring(d: {
  cfg: Config;
  specs: BotSpec[];
  manager: Manager;
  tx: Transport;
  home: string;
  runDir: string;
  tgmuxBin: string;
  secrets: { get(name: string): string | undefined; set(name: string, v: string): void };
  boardUrl?: () => string | undefined;
}) {
  const primary = d.specs[0].name;
  const hostOk = (req: any) => {
    const want = readHostToken(d.runDir);
    return !!want && typeof req.host === 'string' && timingSafeEqualStr(want, req.host);
  };

  // ---- plugins
  const plugins = makePluginWiring({
    home: d.home,
    runDir: d.runDir,
    get bots() { return d.specs.map((sp) => sp.name); }, // a bot may be added while running
    tgmuxBin: d.tgmuxBin,
    isAdmin: (bot, uid) => adminsFor(d.cfg, bot).includes(uid),
    canTalk: (bot, uid) => allowedFor(d.cfg as any, bot).includes(uid) || adminsFor(d.cfg, bot).includes(uid),
  });
  d.manager.addSessionExtender(({ rec, bot, claude }) => plugins.extendSession({ sessionId: rec.id, bot, claude }));
  plugins.registerApi();

  // ---- model proxy (opt-in: config modelProxy + agents.<id>.options.modelProxy)
  const proxy = makeProxyWiring({
    cfg: d.cfg,
    runDir: d.runDir,
    secrets: d.secrets,
    isActive: (id) => d.manager.isActiveSession(id),
    recordUsage: (id, u) => d.manager.recordExternalUsage(id, u),
    budgetBlock: (id) => d.manager.budgetBlockFor(id),
    replyMode: () => d.manager.replyMode,
  });
  if (proxy) {
    d.manager.addSessionExtender(proxy.extender);
    proxy.registerApi();
  }

  // ---- decision board + steward (config steward)
  const decide = new DecisionService({
    cfg: d.cfg,
    home: d.home,
    primaryBot: primary,
    tx: d.tx,
    deliver: async (target, text, fromId) => void (await d.manager.onMessage({ target, text, ...(fromId ? { fromId } : {}) })),
    sessionActive: (id) => d.manager.isActiveSession(id),
    adminsOf: (bot) => adminsFor(d.cfg, bot),
    allowedOf: (bot) => allowedFor(d.cfg as any, bot),
    boardUrl: d.boardUrl,
  });
  d.manager.addSessionExtender(decide.extender());
  decide.registerApi();

  return {
    plugins,
    proxy,
    decide,

    /** Plugin slash commands (kept in step on reload) and /decisions. */
    attachCommands(commands: Record<string, CommandFn>): void {
      // Looked up per call: the steward can be switched on from the dashboard.
      commands.decisions = async (t, arg, uid) => (decide.steward ? decide.command(t, arg, uid) : tr('integrations.ext.stewardDisabled'));
      plugins.attachCommands(commands);
    },

    callbacks: { dc: (data: string, userId: number) => decide.callback(data, userId) },

    /** Telegram hooks for one bot. */
    tgHooks(bot: string) {
      return {
        menuExtra: () => [...(decide.steward && bot === decide.stewardBot ? [{ command: 'decisions', description: tr('integrations.ext.decisionsMenu') }] : []), ...plugins.menu(bot)],
        watchMenu: (cb: () => void) => plugins.watchMenu(cb),
      };
    },

    /** IPC ops of the extensions; undefined = not ours. */
    ipc(req: any): Promise<unknown> | undefined {
      if (req?.op === 'plugin') return plugins.ipc(req, (sid) => {
        const rec = d.manager.authIpc(req, 'read');
        return rec.id === sid ? botOf(rec.target) : undefined;
      });
      if (req?.op === 'model-proxy') {
        if (!hostOk(req)) return Promise.reject(new Error('tgmux model-proxy: bad host credential'));
        if (!proxy) return Promise.reject(new Error(tr('integrations.ext.proxyDisabled')));
        return Promise.resolve(proxy.proxy.status());
      }
      if (req?.op === 'decide') {
        if (req.action === 'answer') {
          if (!hostOk(req)) return Promise.reject(new Error('tgmux decide answer: bad host credential (run it on the host, outside sessions)'));
          return decide.answer(String(req.id ?? ''), { choice: req.choice || undefined, text: req.text || undefined, byName: tr('integrations.ext.localHost'), via: 'cli' });
        }
        if (!decide.steward) return Promise.reject(new Error(tr('integrations.ext.stewardDisabled')));
        const rec = d.manager.authIpc(req, req.action === 'list' ? 'read' : 'chat');
        return decide.ipc(req, rec, botOf(rec.target));
      }
      return undefined;
    },

    async start(): Promise<void> {
      if (proxy) await proxy.start().catch((e) => warn('model proxy start', e?.message));
      await plugins.start().catch((e) => warn('plugins start', e?.message));
    },

    async stop(): Promise<void> {
      await plugins.stop().catch(() => {});
      await proxy?.stop().catch(() => {});
    },
  };
}
