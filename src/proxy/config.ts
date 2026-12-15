/**
 * Model proxy settings (config.json `modelProxy`) and the per-agent opt-in
 * (`agents.<id>.options.modelProxy`). See docs/plugins-api.md.
 *
 *   "modelProxy": {
 *     "enabled": true,
 *     "port": 0,                         // 0 = pick one (kept across restarts in run/model-proxy.port)
 *     "upstreams": {
 *       "anthropic": { "protocol": "anthropic", "baseUrl": "https://api.anthropic.com", "keySecret": "proxy-anthropic" },
 *       "openai":    { "protocol": "openai",    "baseUrl": "https://api.openai.com",    "keySecret": "proxy-openai" }
 *     },
 *     "routes": [ { "match": "claude-*", "upstream": "anthropic", "fallback": ["backup"] } ],
 *     "accounting": "auto",              // auto = only where the CLI's own usage is not read (send mode)
 *     "enforceBudget": true
 *   }
 *   "agents": { "claude": { ..., "options": { "modelProxy": true } } }
 */
import { driverKind } from '../config.js';
export type ProxyProtocol = 'anthropic' | 'openai';

export interface ProxyUpstream {
  protocol: ProxyProtocol;
  /** Without the /v1 suffix: the client's path (/v1/...) is appended. */
  baseUrl: string;
  /** Secret-store name of the API key; without one the client's own credentials pass through. */
  keySecret?: string;
  /** Extra headers sent upstream (no secrets here: use keySecret). */
  headers?: Record<string, string>;
  /** Response-header timeout in ms (default 120000). */
  timeoutMs?: number;
}

export interface ProxyRoute {
  /** Model glob(s), `*` = any run of characters. */
  match: string | string[];
  upstream: string;
  /** Tried in order when the upstream fails (network error, 429, 5xx) before any byte reached the client. */
  fallback?: string[];
  /** Rewrite the request's model for this route. */
  model?: string;
}

export interface ModelProxyConfig {
  enabled?: boolean;
  port?: number;
  upstreams?: Record<string, ProxyUpstream>;
  routes?: ProxyRoute[];
  accounting?: 'auto' | 'always' | 'off';
  enforceBudget?: boolean;
  /** Largest request body accepted (default 32 MiB). */
  maxBodyBytes?: number;
}

/** Agent option: true, or which protocols to point at the proxy (default by driver). */
export type AgentProxyOption = boolean | { protocols?: ProxyProtocol[]; clientToken?: boolean };

declare module '../config.js' {
  interface Config {
    // ---- model proxy (src/proxy/)
    modelProxy?: ModelProxyConfig;
  }
}

export const DEFAULT_UPSTREAMS: Record<string, ProxyUpstream> = {
  anthropic: { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', keySecret: 'proxy-anthropic' },
  openai: { protocol: 'openai', baseUrl: 'https://api.openai.com', keySecret: 'proxy-openai' },
};

export function upstreamsOf(c: ModelProxyConfig | undefined): Record<string, ProxyUpstream> {
  const u = c?.upstreams && Object.keys(c.upstreams).length ? c.upstreams : DEFAULT_UPSTREAMS;
  const out: Record<string, ProxyUpstream> = {};
  for (const [name, v] of Object.entries(u)) {
    if (!v || (v.protocol !== 'anthropic' && v.protocol !== 'openai') || typeof v.baseUrl !== 'string' || !/^https?:\/\//.test(v.baseUrl)) continue;
    out[name] = { ...v, baseUrl: v.baseUrl.replace(/\/+$/, '') };
  }
  return out;
}

export function globMatch(glob: string, s: string): boolean {
  const re = new RegExp(`^${glob.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  return re.test(s);
}

/** Upstreams to try for a request, in order, and the model to send. */
export function routeFor(c: ModelProxyConfig | undefined, protocol: ProxyProtocol, model: string | undefined): { chain: string[]; model?: string } {
  const ups = upstreamsOf(c);
  const ofProto = (n: string) => ups[n]?.protocol === protocol;
  for (const r of c?.routes ?? []) {
    const globs = Array.isArray(r.match) ? r.match : [r.match];
    if (!globs.some((g) => typeof g === 'string' && globMatch(g, model ?? ''))) continue;
    const chain = [r.upstream, ...(r.fallback ?? [])].filter(ofProto);
    if (chain.length) return { chain: [...new Set(chain)], ...(r.model ? { model: r.model } : {}) };
  }
  const first = Object.keys(ups).find(ofProto);
  return { chain: first ? [first] : [] };
}

/** Which protocols an agent's CLI is pointed at the proxy for (undefined = not opted in). */
export function agentProtocols(opt: unknown, driver: string | undefined, profile?: string): ProxyProtocol[] | undefined {
  if (!opt) return undefined;
  if (typeof opt === 'object' && Array.isArray((opt as any).protocols)) return (opt as any).protocols.filter((p: string) => p === 'anthropic' || p === 'openai');
  if (driver?.startsWith('claude')) return ['anthropic'];
  if (driver?.startsWith('codex')) return ['openai'];
  if (profile === 'opencode') return ['anthropic', 'openai'];
  return ['anthropic', 'openai'];
}

/** The model proxy is on and this agent is pointed at it. */
export function agentProxied(cfg: { modelProxy?: ModelProxyConfig; agents: Record<string, { driver?: string; options?: Record<string, unknown> }> }, agent: string): boolean {
  const spec = cfg.agents[agent];
  if (!spec || !cfg.modelProxy || cfg.modelProxy.enabled === false || cfg.modelProxy.accounting === 'off') return false;
  return !!agentProtocols(spec.options?.modelProxy, driverKind(spec), spec.options?.profile as string | undefined)?.length;
}

/**
 * Agents with no usage source: in replyMode "send" the generic tmux TUIs read nothing of the CLI's
 * own files, so usage comes only from the model proxy. Claude tmux, agy and OpenCode report it
 * through the read-only CoT side channel (src/sendmode/cot.ts) unless that is off (`cotEnabled:
 * false`); Codex tmux (app-server protocol) and the headless drivers report it themselves.
 */
export function agentsWithoutUsage(cfg: { replyMode?: string; cotEnabled?: boolean; modelProxy?: ModelProxyConfig; agents: Record<string, { driver?: string; options?: Record<string, unknown> }> }): string[] {
  if (cfg.replyMode === 'observe') return [];
  const sideChannel = (s: { driver?: string; options?: Record<string, unknown> }) =>
    cfg.cotEnabled !== false && (driverKind(s) === 'claude-tmux' || (driverKind(s) === 'tui' && ['agy', 'opencode'].includes(String(s.options?.profile ?? ''))));
  return Object.entries(cfg.agents)
    .filter(([name, s]) => (driverKind(s) === 'claude-tmux' || driverKind(s) === 'tui') && !sideChannel(s) && !agentProxied(cfg, name))
    .map(([name]) => name);
}
