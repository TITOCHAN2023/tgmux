import path from 'node:path';
import type { Config } from '../config.js';
import type { RouteRegistry } from '../dashboard/routes.js';
import { t } from '../i18n/index.js';
import { botOf, keyOf, NEW_TOPIC, type SessionRec, type Target } from '../store.js';
import type { Button } from '../transport.js';
import { registerWorkflowRoutes } from './api.js';
import { handleWorkflowIpc, READ_ONLY_ACTIONS, telegramWorkflow, type WorkflowCtx, type WorkflowIpcReq } from './commands.js';
import { DraftService } from './draft.js';
import { allowedFor, mayAdminister } from '../admin.js';
import { WorkflowEngine, type TurnResult } from './engine.js';

/**
 * Daemon glue for workflows, so cli.ts only gets a few marked lines:
 * engine + drafts, the /workflow command, `wf:` buttons, the text-edit route, IPC, dashboard routes.
 */

export interface WorkflowWiringDeps {
  cfg: Config;
  home: string;
  dir: string;
  bots: { name: string; agent?: string; description?: string }[];
  manager: {
    onMessage(m: { target: Target; text: string; fromId?: number; auto?: { notice?: string; agent?: string; model?: string; effort?: string; cwd?: string } }): Promise<TurnResult | void>;
    listSessions(): { status: string; target: Target }[];
    escapes(from: Target, to: Target, agent?: string): boolean;
    command(t: Target, name: string, arg: string): Promise<unknown>;
  };
  router: {
    send(t: Target, html: string, opts?: { buttons?: Button[][] }): Promise<number>;
    edit(t: Target, id: number, html: string, opts?: { buttons?: Button[][] }): Promise<void>;
    createTopic(chatId: number, name: string, bot?: string): Promise<number>;
  };
}

export function makeWorkflowWiring(o: WorkflowWiringDeps) {
  const { cfg, manager, router } = o;
  const wcfg = (cfg.workflows ?? {}) as NonNullable<Config['workflows']> & { boardMs?: number; pollMs?: number };
  const enabled = wcfg.enabled !== false;
  const deliver = async (target: Target, text: string, x: { notice?: string; agent?: string; model?: string; effort?: string; cwd?: string; fromId?: number }) =>
    (await manager.onMessage({ target, text, ...(x.fromId ? { fromId: x.fromId } : {}), auto: { notice: x.notice, agent: x.agent, model: x.model, effort: x.effort, cwd: x.cwd } })) || undefined;
  const send = (t: Target, html: string, buttons?: Button[][]) => router.send(t, html, buttons ? { buttons } : undefined);
  const edit = (t: Target, id: number, html: string, buttons?: Button[][]) => router.edit(t, id, html, buttons ? { buttons } : undefined);
  const engine = new WorkflowEngine({
    dir: o.dir,
    runsDir: path.join(o.home, 'workflow-runs'),
    legacyRunsFile: path.join(o.home, 'workflow-runs.json'),
    deliver,
    send,
    edit,
    createTopic: (chatId, name, bot) => router.createTopic(chatId, name, bot),
    busy: (t) => manager.listSessions().some((v) => v.status === 'busy' && keyOf(v.target) === keyOf(t)),
    stop: async (t) => void (await manager.command(t, 'stop', '')),
    hasBot: (b) => o.bots.some((x) => x.name === b),
    mayUse: (uid, b) => allowedFor(cfg, b).includes(uid),
    escapes: (by, from, n) => {
      const bot = n.bot ?? from.bot;
      // A node may run in a topic of its own, with the default agent of the bot.
      if (![{ ...from, bot }, { chatId: from.chatId, threadId: NEW_TOPIC, bot }].some((x) => manager.escapes(from, x, n.agent))) return false;
      return by.via === 'session' || (by.via !== 'host' && by.userId !== undefined && !mayAdminister(cfg, by.userId, botOf(from)));
    },
    checkAgent: (a) => (cfg.agents[a] ? undefined : t('workflow.wiring.noAgent', { name: a })),
    maxConcurrent: wcfg.maxConcurrent,
    ...(wcfg.pollMs ? { pollMs: wcfg.pollMs } : {}),
    ...(wcfg.boardMs !== undefined ? { boardMs: wcfg.boardMs } : {}),
  });
  // Library writes from Telegram: every bot runs these definitions, so global admins only (everyone allowed, when none is configured).
  const canWriteLibrary = (userId: number) => !cfg.admins.length || cfg.admins.includes(userId);
  const drafts = new DraftService({
    canWriteLibrary,
    file: path.join(o.home, 'workflow-drafts.json'),
    engine,
    libraryDir: o.dir,
    deliver,
    send,
    edit,
    bots: () => o.bots,
    agents: () => Object.keys(cfg.agents),
  });
  const ctx: WorkflowCtx = { engine, drafts, dir: o.dir, canWriteLibrary };
  const primaryBot = o.bots[0]?.name ?? 'main';
  return {
    enabled,
    engine,
    drafts,
    ctx,
    /** `/workflow` (Telegram and console). */
    commands: (enabled ? { workflow: (target: Target, arg: string, userId: number) => telegramWorkflow(target, arg, ctx, userId) } : {}) as Record<string, (target: Target, arg: string, userId: number) => Promise<string>>,
    /** Inline buttons `wf:...` (gates, blocked nodes, drafts, the board). */
    callback: (data: string, userId: number): Promise<string> => {
      const op = data.split(':')[1] ?? '';
      if (op.startsWith('d')) return drafts.onCallback(op, data.split(':')[2] ?? '', userId);
      return engine.onCallback(data, userId);
    },
    /** Bot and chat a `wf:` button belongs to. */
    buttonOwner: (data: string): { bot: string; chatId: number } | undefined => {
      const [kind, op = '', id = ''] = data.split(':');
      if (kind !== 'wf') return undefined;
      try {
        const tgt = (op.startsWith('d') ? drafts.get(id) : engine.get(id)).target;
        return { bot: botOf(tgt), chatId: tgt.chatId };
      } catch {
        return undefined; // gone: the handler says so
      }
    },
    /** tg.ts route hook: a pending ✏️ edit takes the next text of that person in that chat. */
    route: (m: { target: Target; text: string; fromId: number }) => enabled && engine.route(m),
    /** IPC `op: workflow`; `auth(level)` returns the calling session (undefined on the host). */
    ipc: (req: WorkflowIpcReq, auth: (level: 'read' | 'chat') => SessionRec | undefined, callerOf: (id: string) => number | undefined) => {
      if (!enabled) throw new Error('workflows are disabled in config (workflows.enabled = false)');
      const rec = auth(READ_ONLY_ACTIONS.has(req.action) ? 'read' : 'chat');
      return handleWorkflowIpc(req, ctx, { rec, userId: rec ? callerOf(rec.id) : undefined }, primaryBot);
    },
    registerRoutes: (reg: RouteRegistry) => {
      if (enabled && !reg.has('/api/workflows')) registerWorkflowRoutes(reg, { ...ctx, primaryBot, bots: () => o.bots.map((b) => b.name) });
    },
    resume: () => (enabled ? engine.resume() : 0),
    /** Daemon shutdown suspends runs (resumed on restart); `{ mode: 'cancel' }` cancels them. */
    stop: (o?: { mode?: 'suspend' | 'cancel'; reason?: string }) => engine.stop(o),
  };
}
