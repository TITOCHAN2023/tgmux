import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import { secrets } from '../config.js';
import { scrubEnv } from '../env.js';
import { events, type EventBus } from '../events.js';
import { execOneShot, oneShotCommand } from '../group/title.js';
import { HookEngine } from '../hooks/index.js';
import { Recovery, type RecoveryConfig } from '../hooks/recovery.js';
import { warn } from '../log.js';
import type { InboundMessage, Manager } from '../manager.js';
import { escapeHtml, mdToHtml } from '../render.js';
import { SkillManager } from '../skills/index.js';
import { botOf, keyOf, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import { VoiceService, type VoiceConfig } from '../voice/index.js';
import { IntegrationCommands } from './commands.js';
import type { ApiCtx, ApiHandler } from './http.js';
import { bearerHandler, hostIpc, type HostIpcReq } from './routes.js';
import { registerIntegrationRoutes } from './dashboard.js';
import { routes as dashboardRoutes, type RouteRegistry } from '../dashboard/routes.js';
import type { ToolEvent } from '../dashboard/insights.js';
import { routingBlock } from '../sendmode/prompts.js';
import { replyModeOf } from '../sendmode/controller.js';
import { AdoptRegistry, RunnerWrap, type ResourceLimits } from './runner-wrap.js';
import { ApiTokenStore, mintHostToken } from './tokens.js';
import { TriggerService } from './trigger.js';
import { TurnLedger } from './turns.js';
import { isVirtual } from './virtual.js';
import { ConnectorStore, WebhookService } from './webhook.js';
import { runsSandboxed } from '../access/opts.js';
import { t as tr } from '../i18n/index.js';
import { localeForTarget } from '../i18n/resolve.js';

export { virtualSink } from './virtual.js';

/**
 * Daemon wiring of package C (events consumers, hooks, trigger API, webhooks, turn results,
 * headless sessions, voice, adopt, skills, recovery, runner wrap). cli.ts calls
 * `createIntegrations()` once and mounts what it returns; nothing here edits the core.
 */

/** Config keys this package reads (all optional). */
export interface IntegrationConfig {
  hooks?: unknown;
  voice?: VoiceConfig;
  recovery?: RecoveryConfig;
  resources?: ResourceLimits;
  turnResults?: { enabled?: boolean };
  api?: { enabled?: boolean };
  webhooks?: { enabled?: boolean };
}

export interface IntegrationDeps {
  cfg: Config;
  store: Store;
  manager: Manager;
  /** The transport the Manager uses (already wrapped by virtualSink). */
  tx: Transport;
  home: string;
  runDir: string;
  bots: string[];
  primaryBot: string;
  botDefaults: (bot: string) => { defaultAgent?: string; defaultCwd?: string };
  canPost?: (bot: string, chatId: number) => Promise<boolean | undefined>;
  baseUrl?: () => string;
  apiOnly?: boolean;
  bus?: EventBus;
  /** Dashboard route registry (default: the process-wide one). */
  routes?: RouteRegistry;
  /** Dashboard insights ledger (dash2.recordToolEvent), fed from `tool.finished`. */
  onToolEvent?: (e: ToolEvent) => void;
}

type BotApi = { sendVoice(chatId: number, voice: unknown, other?: Record<string, unknown>): Promise<unknown> };

export interface Integrations {
  /** Mounted before the dashboard's login / cookie handling (webhooks, bearer API). */
  preHandler: ApiHandler;
  commands: Record<string, (target: Target, arg: string, userId: number) => Promise<string>>;
  callbacks: Record<string, (data: string, userId: number) => Promise<string>>;
  /** Bot and chat an `adp:` menu belongs to. */
  buttonOwner(data: string): { bot: string; chatId: number } | undefined;
  transcribe: VoiceService['transcribeHook'];
  registerBot(name: string, info: { api?: unknown }): void;
  ipc(req: HostIpcReq): Promise<unknown>;
  triggers: TriggerService;
  ledger: TurnLedger;
  hooks: HookEngine;
  stop(): void;
}

export function createIntegrations(d: IntegrationDeps): Integrations {
  const bus = d.bus ?? events;
  const icfg = d.cfg as Config & IntegrationConfig;
  const unsubs: (() => void)[] = [];
  const store = d.store;
  const m = d.manager;
  const busy = (id: string) => m.listSessions().some((v) => v.id === id && v.status === 'busy');

  // Hooks (config file is hot-reloaded on each event).
  const hooks = new HookEngine({ file: path.join(d.home, 'hooks.json'), inline: icfg.hooks });
  unsubs.push(hooks.attach(bus));

  const ledger = new TurnLedger();
  unsubs.push(ledger.attach(bus));

  // Runner factory wrapper: per-agent env / wrapper, trigger env, prompt override, guards, adopt.
  const adopted = new AdoptRegistry(d.home);
  const wrap = new RunnerWrap({ home: d.home, resources: icfg.resources, adoptedPane: (sid) => adopted.get(sid) });
  m.runnerFactory = wrap.wrap(m.runnerFactory);

  const defaults = (bot: string) => {
    const b = d.botDefaults(bot);
    const agent = b.defaultAgent && d.cfg.agents[b.defaultAgent] ? b.defaultAgent : d.cfg.defaultAgent;
    return { agent, cwd: b.defaultCwd ?? d.cfg.defaultCwd };
  };
  const triggers = new TriggerService({
    home: d.home,
    store,
    agents: d.cfg.agents,
    get bots() { return d.bots; }, // a bot may be added while running
    primaryBot: d.primaryBot,
    onMessage: (msg: InboundMessage) => m.onMessage(msg),
    busy,
    interrupt: (id) => m.interruptById(id),
    close: (id) => m.closeById(id, 'API'),
    defaults,
    sandboxed: (agent, bot) => runsSandboxed(d.cfg, agent, bot),
    createTopic: d.tx.createTopic ? (chatId, name, bot) => d.tx.createTopic!(chatId, name, bot) : undefined,
    send: (t, html) => d.tx.send(t, html),
    canPost: d.canPost,
    ledger,
    setSessionEnv: (sid, env) => wrap.setSessionEnv(sid, env),
    apiOnly: d.apiOnly,
    sendMode: () => replyModeOf(d.cfg) === 'send',
  });
  const tokens = new ApiTokenStore(path.join(d.home, 'api'));
  const routeDeps = { triggers, tokens, ledger, turnResultsEnabled: () => icfg.turnResults?.enabled === true };

  const connectorStore = new ConnectorStore(path.join(d.home, 'api'));
  const webhooks = new WebhookService({
    store: connectorStore,
    triggers,
    getSecret: (n) => {
      try {
        return secrets().get(n);
      } catch {
        return undefined;
      }
    },
    setSecret: (n, v) => secrets().set(n, v),
    logDir: path.join(d.home, 'api', 'webhook-logs'),
    primaryBot: d.primaryBot,
    baseUrl: d.baseUrl,
  });

  const apiOn = icfg.api?.enabled !== false;
  const hooksOn = icfg.webhooks?.enabled !== false;
  const bearer = bearerHandler(routeDeps);
  const preHandler: ApiHandler = async (req, res, url, ctx) => {
    if (hooksOn && url.pathname.startsWith('/webhook/')) return webhooks.handler(req, res, url);
    return apiOn ? bearer(req, res, url, ctx) : false;
  };


  // Voice.
  const botApis = new Map<string, BotApi>();
  const voice = new VoiceService({
    cfg: () => icfg.voice,
    tx: d.tx,
    secret: (n) => {
      try {
        return secrets().get(n);
      } catch {
        return undefined;
      }
    },
    session: (t) => {
      const r = store.activeFor(keyOf(t));
      return r ? { id: r.id, busy: busy(r.id) } : undefined;
    },
    sendVoice: async (t, file, caption) => {
      const api = botApis.get(botOf(t));
      if (!api) return d.tx.sendFile(t, file, caption);
      const { InputFile } = await import('grammy');
      await api.sendVoice(t.chatId, new InputFile(file), { ...(t.threadId ? { message_thread_id: t.threadId } : {}), ...(caption ? { caption } : {}) });
    },
    summarize: async (sid, prompt) => {
      const rec = store.get(sid);
      const spec = rec ? d.cfg.agents[rec.agent] : undefined;
      if (!spec || spec.sandbox) return null;
      const argv = oneShotCommand(spec);
      if (!argv) return null;
      return (await execOneShot([...argv, prompt], { timeoutMs: 60_000, env: scrubEnv(process.env), cwd: os.tmpdir() })).trim() || null;
    },
  });
  unsubs.push(voice.attach(bus));

  // Recovery (quota fallback / transient auto-continue).
  const recovery = new Recovery({
    cfg: () => icfg.recovery,
    send: (t, html, buttons) => d.tx.send(t, html, buttons ? { buttons } : undefined),
    deliver: async (t, text, notice, fromId) => void (await m.onMessage({ target: t, text, ...(fromId ? { fromId } : {}), auto: { notice } })),
    switchAgent: async (t, agent) => void (await m.command(t, 'agent', agent)),
    agentOf: (t) => m.agentFor(t),
    lastPrompt: (sid) => store.get(sid)?.lastPrompt,
    hasAgent: (a) => !!d.cfg.agents[a],
  });
  unsubs.push(recovery.attach(bus));

  // Chat commands.
  const skills = new SkillManager(d.home);
  const cmds = new IntegrationCommands({
    sandboxed: (t, agent) => runsSandboxed(d.cfg, agent, botOf(t)),
    store,
    tx: d.tx,
    agents: d.cfg.agents,
    agentFor: (t) => m.agentFor(t),
    closeById: (id, by) => m.closeById(id, by),
    adopted,
    skills,
  });
  // Dashboard pages (docs/dashboard-api.md): hooks, connectors, skills, customization, trigger UI.
  registerIntegrationRoutes(d.routes ?? dashboardRoutes, {
    hooks,
    connectors: connectorStore,
    tokens,
    setSecret: (n, v) => secrets().set(n, v),
    logDir: path.join(d.home, 'api', 'webhook-logs'),
    skills,
    home: d.home,
    systemPrompt: () => routingBlock(),
    triggers,
    ledger,
    turnResultsEnabled: routeDeps.turnResultsEnabled,
    primaryBot: d.primaryBot,
  });
  // Tool spans for the dashboard's insights page.
  if (d.onToolEvent) {
    const rec = d.onToolEvent;
    unsubs.push(bus.subscribe('tool.finished', (p) => rec({ at: Date.parse(p.emittedAt) || Date.now(), sessionId: p.sessionId ?? '', bot: p.bot, chatId: p.chatId, agent: p.agent, cwd: p.cwd, tool: p.tool, ok: p.ok, durationMs: p.durationMs, ...(p.target ? { target: p.target } : {}) })));
  }
  // A detached / closed adopted session must not re-attach: drop it from the registry on close.
  unsubs.push(bus.subscribe('session.exit', (p) => void (p.reason === 'closed' && p.sessionId && adopted.delete(p.sessionId))));

  // Headless: bind / publish a (virtual) session into a real chat.
  const bind = async (sid: string, b: NonNullable<HostIpcReq['bind']>): Promise<Record<string, unknown>> => {
    const rec = store.get(sid) ?? store.find(sid);
    if (!rec || rec.status !== 'active') return { ok: false, errorCode: 'session_not_found', error: 'no such active session' };
    if (busy(rec.id)) return { ok: false, errorCode: 'session_busy', error: 'the session is running a turn; try again when it is idle' };
    if (d.apiOnly) return { ok: false, errorCode: 'bad_request', error: 'API-only mode has no chats' };
    const bot = botOf(rec.target);
    if ((await d.canPost?.(bot, b.chatId)) === false) return { ok: false, errorCode: 'bot_not_in_chat', error: `bot "${bot}" cannot post in that chat` };
    let threadId = b.threadId;
    if (!threadId && b.topic) {
      if (!d.tx.createTopic) return { ok: false, errorCode: 'bad_request', error: 'topics are not available' };
      threadId = await d.tx.createTopic(b.chatId, (b.title ?? rec.title ?? 'headless').slice(0, 128), bot);
    }
    const target: Target = { chatId: b.chatId, threadId, bot };
    const last = triggers.find(rec.id);
    store.rebind(rec, target);
    if (b.title) store.update(rec, { title: b.title.slice(0, 50) });
    if (b.summary !== undefined) {
      await m.onMessage({ target, text: b.summary, auto: { notice: tr('integrations.api.publish.notice', { title: escapeHtml(rec.title ?? tr('integrations.api.publish.untitled', undefined, localeForTarget(target))) }, localeForTarget(target)) } });
    } else if (b.replay !== 'none' && last?.state === 'completed' && last.output) {
      await d.tx.send(target, mdToHtml(last.output), { plain: last.output }).catch((e) => warn('bind replay', e?.message));
    }
    return { ok: true, sessionId: rec.id, chatId: b.chatId, threadId };
  };

  const hostToken = mintHostToken(d.runDir);
  const ipc = hostIpc({ ...routeDeps, hostToken: () => hostToken, bind });

  return {
    preHandler,
    commands: {
      adopt: (t, arg, uid) => cmds.adopt(t, arg, uid),
      detach: async (t) => cmds.detach(t),
      disconnect: async (t) => cmds.detach(t),
      tts: async (t) => voice.ttsCommand(t),
      skills: async () => cmds.skills(),
    },
    callbacks: { adp: (data, uid) => cmds.onButton(data, uid) },
    buttonOwner: (data) => cmds.buttonOwner(data),
    transcribe: voice.transcribeHook,
    registerBot: (name, info) => {
      const api = info.api as BotApi | undefined;
      if (api && typeof api.sendVoice === 'function') botApis.set(name, api);
    },
    ipc: (req) => ipc(req),
    triggers,
    ledger,
    hooks,
    stop: () => unsubs.splice(0).forEach((u) => u()),
  };
}

/** For `tgmux status`-like checks: is a session virtual (no chat)? */
export { isVirtual };
