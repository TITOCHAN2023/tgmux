/**
 * Editing agents from the dashboard (Agents page): POST /api/agents[/:id…]. The list itself is
 * GET /api/agents (server.ts). An agent's command runs on this host, so all of it is owner-only.
 *
 * A built-in agent keeps only what was changed in config.json, so later defaults still reach it;
 * a new agent is a full copy of the one it was made from. Environment values never leave the host:
 * the page gets the names and can replace or remove them.
 */
import { audit } from '../audit.js';
import { BUILTIN_AGENTS, migrateAgents, type AgentSpec, type Config } from '../config.js';
import { updateRawConfig } from '../config-writer.js';
import { t } from '../i18n/index.js';
import { knownAgents } from '../known-agents.js';
import { ApiError, registerRoutes, type RouteContext } from './routes.js';

const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export interface AgentsApiDeps {
  cfg: Config;
  /** Agents of the sessions that are open (they cannot be deleted). */
  inUse(): string[];
  file?: string;
}

/** The shipped definition of an agent (built-in, or one of the known CLIs), if there is one. */
const shipped = (id: string): AgentSpec | undefined => (Object.hasOwn(BUILTIN_AGENTS, id) ? BUILTIN_AGENTS[id] : knownAgents(new Set([id]))[id]);

function strings(v: unknown, field: string, max = 50): string[] {
  if (!Array.isArray(v) || v.length > max || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 1000 || /[\u0000-\u001f\u007f]/.test(x))) {
    throw new ApiError(400, t('dashboard.agents.badList'), { field });
  }
  return v.map((x: string) => x.trim());
}

function text(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string' || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) throw new ApiError(400, t('dashboard.agents.badText', { n: max }), { field });
  return v.trim();
}

/** Merge the form into a spec; undefined / absent keys stay as they are, empty ones are removed. */
export function editSpec(base: Partial<AgentSpec>, options: Record<string, unknown>, b: Record<string, any>): Partial<AgentSpec> {
  const s: Partial<AgentSpec> = { ...base };
  const opts = { ...options };
  if (b.command !== undefined) {
    s.command = strings(b.command, 'command');
    if (!s.command.length) throw new ApiError(400, t('dashboard.agents.noCommand'), { field: 'command' });
  }
  if (b.description !== undefined) {
    const d = text(b.description, 'description', 200);
    if (d) s.description = d;
    else delete s.description;
  }
  for (const k of ['models', 'efforts'] as const) {
    if (b[k] === undefined) continue;
    const list = strings(b[k], k);
    if (list.length) s[k] = list;
    else delete s[k];
  }
  if (b.model !== undefined) {
    const m = text(b.model, 'model', 100);
    if (m) opts.model = m;
    else delete opts.model;
  }
  if (b.modelProxy !== undefined) {
    // A detailed setting ({ protocols, clientToken }) written by hand survives "on".
    if (!b.modelProxy) delete opts.modelProxy;
    else opts.modelProxy ||= true;
  }
  if (b.model !== undefined || b.modelProxy !== undefined) {
    if (Object.keys(opts).length) s.options = opts;
    else delete s.options;
  }
  if (b.sandbox !== undefined) {
    if (!b.sandbox) delete s.sandbox;
    else s.sandbox ||= true;
  }
  if (b.env !== undefined) {
    if (!b.env || typeof b.env !== 'object' || Array.isArray(b.env) || Object.keys(b.env).length > 50) throw new ApiError(400, t('dashboard.agents.badEnv'), { field: 'env' });
    const env = { ...s.env };
    for (const [k, v] of Object.entries(b.env)) {
      if (!ENV_NAME.test(k)) throw new ApiError(400, t('dashboard.agents.badEnv'), { field: 'env' });
      if (v === null) delete env[k];
      else env[k] = text(v, 'env', 4000);
    }
    if (Object.keys(env).length) s.env = env;
    else delete s.env;
  }
  return s;
}

export function registerAgentRoutes(d: AgentsApiDeps): void {
  const { cfg } = d;
  const by = (c: RouteContext) => (c.who.userId ? `tg:${c.who.userId}` : `owner@${c.remote}`);
  const known = (id: string): AgentSpec => {
    if (!Object.hasOwn(cfg.agents, id)) throw new ApiError(404, t('dashboard.api.noAgent', { agent: id }));
    return cfg.agents[id];
  };
  const rawEntry = (raw: Record<string, any>, id: string): Partial<AgentSpec> | undefined => (raw.agents && Object.hasOwn(raw.agents, id) ? raw.agents[id] : undefined);

  /** Write one entry (undefined = remove it) and put it into the running config. */
  const write = (id: string, c: RouteContext, make: (raw: Record<string, any>) => Partial<AgentSpec> | undefined): void => {
    let entry: Partial<AgentSpec> | undefined;
    updateRawConfig((raw) => {
      entry = make(raw);
      const agents = { ...(raw.agents ?? {}) };
      if (entry) agents[id] = entry;
      else delete agents[id];
      if (Object.keys(agents).length) raw.agents = agents;
      else delete raw.agents;
    }, d.file);
    const spec = entry ? migrateAgents({ [id]: entry })[id] : shipped(id);
    if (spec) cfg.agents[id] = spec;
    else delete cfg.agents[id];
    audit(entry ? 'agent.save' : 'agent.remove', { agent: id, by: by(c) });
  };

  registerRoutes('/api/agents', [
    {
      method: 'GET',
      path: '/:id',
      role: 'owner',
      handler: (c) => {
        const id = c.params.id;
        const s = known(id);
        let custom = false;
        updateRawConfig((raw) => void (custom = !!rawEntry(raw, id)), d.file, true);
        return {
          id,
          shipped: !!shipped(id),
          custom,
          driver: s.driver,
          command: s.command,
          description: s.description ?? '',
          model: typeof s.options?.model === 'string' ? s.options.model : '',
          models: s.models ?? [],
          efforts: s.efforts ?? [],
          envNames: Object.keys(s.env ?? {}),
          sandbox: !!s.sandbox,
          modelProxy: !!s.options?.modelProxy,
        };
      },
    },
    {
      // A new agent: a copy of `from` with the form's changes.
      method: 'POST',
      path: '',
      role: 'owner',
      body: true,
      handler: (c) => {
        const id = String(c.body?.id ?? '').trim().toLowerCase();
        if (!ID.test(id)) throw new ApiError(400, t('dashboard.agents.idRule'), { field: 'id' });
        if (Object.hasOwn(cfg.agents, id) || shipped(id)) throw new ApiError(409, t('dashboard.agents.exists', { id }), { field: 'id' });
        const from = known(String(c.body?.from ?? ''));
        const { description: _d, ...base } = from;
        write(id, c, () => editSpec(structuredClone({ ...base }), from.options ?? {}, c.body));
        return { id };
      },
    },
    {
      method: 'POST',
      path: '/:id',
      role: 'owner',
      body: true,
      handler: (c) => {
        const id = c.params.id;
        const s = known(id);
        const proxyWas = !!cfg.modelProxy && cfg.modelProxy.enabled !== false;
        let restart = false;
        write(id, c, (raw) => {
          const { description: _d, ...full } = s;
          // Built-in: only the changes. Another shipped CLI: a full entry, which config.ts needs.
          const base = rawEntry(raw, id) ?? (Object.hasOwn(BUILTIN_AGENTS, id) ? {} : structuredClone({ ...full }));
          if (c.body?.modelProxy === true && !proxyWas) {
            raw.modelProxy = { ...(raw.modelProxy ?? {}), enabled: true };
            restart = true;
          }
          return editSpec(base, s.options ?? {}, c.body ?? {});
        });
        // The proxy server itself starts with the daemon.
        return { id, restart };
      },
    },
    {
      // Back to the shipped definition, or gone when there is none.
      method: 'POST',
      path: '/:id/delete',
      role: 'owner',
      handler: (c) => {
        const id = c.params.id;
        known(id);
        if (!shipped(id)) {
          const bots = (cfg.bots ?? []).filter((b) => b.defaultAgent === id).map((b) => b.name);
          if (cfg.defaultAgent === id || bots.length) throw new ApiError(409, t('dashboard.agents.isDefault', { id }));
          if (d.inUse().includes(id)) throw new ApiError(409, t('dashboard.agents.inUse', { id }));
        }
        write(id, c, () => undefined);
        return { ok: true };
      },
    },
  ]);
}
