/**
 * Daemon side of plugins: session extension, slash commands, host services, IPC and dashboard API.
 *
 * Slash commands (botmux "飞书斜杠指令"): `/name args` from a user who may talk to the bot goes
 * to the plugin's host service as `POST http://127.0.0.1:<port><endpoint>` with
 * `Authorization: Bearer <TGMUX_PLUGIN_TOKEN>`; no session, no CLI turn. Body:
 *   { schemaVersion: 1, command, args, bot, chat: { chatId, threadId?, type }, sender: { userId },
 *     privileges: { canOperate, canTalk }, messageId? }
 * Reply: { schemaVersion: 1, reply?: { text } } (plain text, ≤ 4000 chars). 10 s timeout, no retry.
 */
import { audit } from '../audit.js';
import { ApiError, registerRoutes } from '../dashboard/routes.js';
import { readHostToken } from '../api/tokens.js';
import { timingSafeEqualStr } from '../secure-fs.js';
import { escapeHtml } from '../render.js';
import { warn } from '../log.js';
import type { Target } from '../store.js';
import { capabilities, type PluginManifest } from './manifest.js';
import { PluginError, PluginRegistry } from './registry.js';
import { pluginSkillText, sessionExtension } from './session.js';
import type { SessionExtension } from '../extension.js';
import { ServiceSupervisor } from './supervisor.js';
import { t as tr } from '../i18n/index.js';

type CommandFn = (target: Target, arg: string, userId: number, meta?: unknown) => Promise<string>;

export interface PluginWiringDeps {
  home: string;
  runDir: string;
  bots: string[];
  /** bin/tgmux, passed to services as TGMUX_BIN. */
  tgmuxBin?: string;
  isAdmin: (bot: string, userId: number) => boolean;
  canTalk: (bot: string, userId: number) => boolean;
}

export interface PluginIpcReq {
  op: 'plugin';
  action: 'reload' | 'status' | 'start' | 'stop' | 'restart' | 'logs' | 'skill';
  id?: string;
  ref?: string;
  host?: string;
  session?: string;
}

/** POST a slash command to the plugin's service; returns the reply text ('' = no reply). */
export async function callPluginCommand(m: PluginManifest, token: string, body: Record<string, unknown>, timeoutMs = 10_000): Promise<string> {
  const port = m.service?.port;
  if (!port || !m.commands) throw new Error('plugin has no command endpoint');
  const res = await fetch(`http://127.0.0.1:${port}${m.commands.endpoint}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ schemaVersion: 1, ...body }),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j: any = await res.json();
  const text = j?.reply?.text;
  if (text === undefined || text === null) return '';
  if (typeof text !== 'string') throw new Error('bad reply');
  return text.slice(0, 4000);
}

export function makePluginWiring(d: PluginWiringDeps) {
  const registry = new PluginRegistry(d.home);
  const supervisor = new ServiceSupervisor({ homeDir: (id) => registry.homeDir(id), hostEnv: d.tgmuxBin ? { TGMUX_BIN: d.tgmuxBin } : {} });
  const menuWatchers = new Set<() => void>();
  let commandsRef: Record<string, CommandFn> | undefined;
  const owned = new Set<string>();

  /** Command name → plugins enabled anywhere that declare it. */
  function commandOwners(): Map<string, PluginManifest[]> {
    const map = new Map<string, PluginManifest[]>();
    for (const m of registry.enabledAnywhere()) for (const c of m.commands?.commands ?? []) map.set(c.name.slice(1), [...(map.get(c.name.slice(1)) ?? []), m]);
    return map;
  }

  function handler(name: string): CommandFn {
    return async (target, arg, userId, meta) => {
      const bot = target.bot ?? d.bots[0];
      const owners = registry.effective(bot).filter((m) => m.commands?.commands.some((c) => c.name === `/${name}`));
      if (!owners.length) return tr('integrations.plugin.cmdNotEnabled');
      if (owners.length > 1) return tr('integrations.plugin.cmdConflict', { name: escapeHtml(name), owners: owners.map((m) => escapeHtml(m.id)).join(tr('integrations.plugin.listSep')) });
      const m = owners[0];
      if (!supervisor.running(m.id)) return tr('integrations.plugin.cmdServiceDown', { id: escapeHtml(m.id) });
      try {
        const text = await callPluginCommand(m, supervisor.token(m.id), {
          command: `/${name}`,
          args: arg,
          bot,
          chat: { chatId: target.chatId, ...(target.threadId ? { threadId: target.threadId } : {}), type: target.chatId > 0 ? 'private' : 'group' },
          sender: { userId },
          privileges: { canOperate: d.isAdmin(bot, userId), canTalk: d.canTalk(bot, userId) },
          ...((meta as any)?.messageId ? { messageId: (meta as any).messageId } : {}),
        });
        audit('plugin.command', { id: m.id, command: name, userId, chatId: target.chatId });
        return text ? escapeHtml(text) : '';
      } catch (e: any) {
        warn(`plugin ${m.id}: /${name}`, e?.message);
        return tr('integrations.plugin.cmdFailed');
      }
    };
  }

  /** Keep the daemon's command table in step with the enabled plugins (never touches names others own). */
  function syncCommands(): void {
    if (!commandsRef) return;
    const want = commandOwners();
    for (const name of [...owned]) {
      if (!want.has(name)) {
        delete commandsRef[name];
        owned.delete(name);
      }
    }
    for (const name of want.keys()) {
      if (owned.has(name)) continue;
      if (commandsRef[name]) {
        warn(`plugin command /${name} clashes with a built-in command; ignored`);
        continue;
      }
      commandsRef[name] = handler(name);
      owned.add(name);
    }
  }

  async function reload(): Promise<void> {
    syncCommands();
    for (const w of menuWatchers) {
      try {
        w();
      } catch {}
    }
    await supervisor.reconcile(registry.enabledAnywhere());
  }

  function manifestOrThrow(id: string): PluginManifest {
    const m = registry.manifest(id);
    if (!m) throw new PluginError(tr('integrations.plugin.notInstalledOrCorrupt', { id }));
    return m;
  }

  async function serviceAction(action: 'start' | 'stop' | 'restart', id: string) {
    const m = manifestOrThrow(id);
    if (!m.service) throw new PluginError(tr('integrations.plugin.noService', { id }));
    if (action === 'stop') return supervisor.stop(id);
    const r = registry.get(id);
    if (!r?.enabled && !r?.bots.length) throw new PluginError(tr('integrations.plugin.notEnabled', { id }));
    audit('plugin.service', { id, action });
    return action === 'start' ? supervisor.start(m) : supervisor.restart(m);
  }

  function view(id: string) {
    const r = registry.get(id)!;
    const m = registry.manifest(id);
    return {
      ...r,
      displayName: m?.displayName,
      description: m?.description,
      broken: !m,
      capabilities: m ? capabilities(m) : [],
      skills: m?.skills.map((s) => ({ name: s.name, description: s.description })) ?? [],
      mcp: m?.mcp ? { transport: m.mcp.transport } : undefined,
      commands: m?.commands?.commands ?? [],
      dependencies: m?.dependencies ?? [],
      service: m?.service ? { ...supervisor.statusOf(id), mode: m.service.mode, port: m.service.port } : undefined,
    };
  }

  return {
    registry,
    supervisor,

    /** Manager.addSessionExtender. */
    extendSession(ctx: { sessionId: string; bot: string; claude: boolean }): SessionExtension | undefined {
      try {
        return sessionExtension(registry, { runDir: d.runDir, sessionId: ctx.sessionId, bot: ctx.bot, claude: ctx.claude });
      } catch (e: any) {
        warn('plugins: session extension', e?.message);
        return undefined;
      }
    },

    /** Register plugin commands into the daemon's command table (and keep it in step on reload). */
    attachCommands(commands: Record<string, CommandFn>): void {
      commandsRef = commands;
      syncCommands();
    },

    /** Menu entries for a bot (Telegram setMyCommands). */
    menu(bot: string): { command: string; description: string }[] {
      const seen = new Set<string>();
      const out: { command: string; description: string }[] = [];
      for (const m of registry.effective(bot)) {
        for (const c of m.commands?.commands ?? []) {
          const name = c.name.slice(1);
          if (seen.has(name) || !owned.has(name)) continue;
          seen.add(name);
          out.push({ command: name, description: `🧩 ${(c.description || m.displayName || m.id).slice(0, 200)}` });
        }
      }
      return out;
    },

    watchMenu(cb: () => void): () => void {
      menuWatchers.add(cb);
      return () => menuWatchers.delete(cb);
    },

    start: () => reload(),
    reload,
    stop: () => supervisor.stopAll(),

    /** IPC `op: plugin`. `sessionBot` authenticates the session (level read) and names its bot. Service control needs the host credential (run/api-host.token): not from a session. */
    async ipc(req: PluginIpcReq, sessionBot?: (sessionId: string) => string | undefined): Promise<unknown> {
      if (req.action === 'skill') {
        // The caller's session decides which plugins it can read: those enabled for its bot.
        const bot = req.session ? sessionBot?.(req.session) : undefined;
        if (!bot) throw new Error('tgmux plugin skill: needs the credential of a tgmux session');
        const text = pluginSkillText(registry, String(req.ref ?? ''), bot);
        if (!text) throw new Error(tr('integrations.plugin.skillNotFound', { ref: req.ref }));
        return { text };
      }
      // Everything below (reload included: it re-reads plugin code and restarts services) is a host op.
      const want = readHostToken(d.runDir);
      if (!want || typeof req.host !== 'string' || !timingSafeEqualStr(want, req.host)) throw new Error('tgmux plugin: bad host credential (run it as the daemon user, outside sessions)');
      if (req.action === 'reload') {
        await reload();
        return { ok: true };
      }
      if (req.action === 'status') return { services: registry.list().filter((r) => registry.manifest(r.id)?.service).map((r) => supervisor.statusOf(r.id)) };
      const id = String(req.id ?? '');
      if (req.action === 'logs') return supervisor.tail(id, 200);
      return serviceAction(req.action, id);
    },

    registerApi(): void {
      registerRoutes('/api/plugins', [
        { method: 'GET', path: '', handler: () => ({ plugins: registry.list().map((r) => view(r.id)), bots: d.bots }) },
        {
          method: 'POST',
          path: '/install',
          role: 'owner',
          body: true,
          handler: async (c) => {
            const source = String(c.body?.source ?? '').trim();
            if (!source) throw new ApiError(400, tr('integrations.plugin.sourceRequired'), { field: 'source' });
            try {
              const r = registry.install(source, { link: !!c.body?.link, running: (id) => supervisor.running(id) });
              await reload();
              return view(r.id);
            } catch (e: any) {
              throw new ApiError(400, e?.message || String(e));
            }
          },
        },
        {
          method: 'POST',
          path: '/:id/enable',
          role: 'owner',
          body: true,
          handler: async (c) => {
            try {
              registry.setEnabled(c.params.id, c.body?.enabled !== false, c.body?.bot || undefined, d.bots);
            } catch (e: any) {
              throw new ApiError(400, e?.message || String(e));
            }
            await reload();
            return view(c.params.id);
          },
        },
        {
          method: 'POST',
          path: '/:id/service',
          role: 'owner',
          body: true,
          handler: async (c) => {
            const action = c.body?.action;
            if (!['start', 'stop', 'restart'].includes(action)) throw new ApiError(400, tr('integrations.plugin.badAction'));
            try {
              return await serviceAction(action, c.params.id);
            } catch (e: any) {
              throw new ApiError(400, e?.message || String(e));
            }
          },
        },
        {
          method: 'GET',
          path: '/:id/logs',
          handler: (c) => {
            if (!registry.get(c.params.id)) throw new ApiError(404, tr('integrations.plugin.noSuchPlugin'));
            return supervisor.tail(c.params.id, 200);
          },
        },
        {
          method: 'POST',
          path: '/:id/remove',
          role: 'owner',
          handler: async (c) => {
            try {
              registry.remove(c.params.id, { running: (id) => supervisor.running(id) });
            } catch (e: any) {
              throw new ApiError(400, e?.message || String(e));
            }
            await reload();
            return { ok: true };
          },
        },
      ]);
    },
  };
}

export type PluginWiring = ReturnType<typeof makePluginWiring>;
