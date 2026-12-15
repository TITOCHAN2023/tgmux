/** Daemon side of the model proxy: start it, point opted-in sessions at it, dashboard status. */
import { driverKind } from '../config.js';
import crypto from 'node:crypto';
import path from 'node:path';
import type { Config } from '../config.js';
import { registerRoutes } from '../dashboard/routes.js';
import type { SessionExtension, SessionExtender } from '../extension.js';
import { warn } from '../log.js';
import type { UsageDelta } from '../runners/types.js';
import { agentProtocols } from './config.js';
import { ModelProxy } from './server.js';

export interface ProxyWiringDeps {
  cfg: Config;
  runDir: string;
  secrets: { get(name: string): string | undefined; set(name: string, v: string): void };
  isActive: (sessionId: string) => boolean;
  recordUsage: (sessionId: string, u: UsageDelta) => boolean;
  budgetBlock: (sessionId: string) => string | undefined;
  /** 'send' = runners' own usage readers are off, so the proxy accounts in `auto` mode. */
  replyMode: () => string;
}

const KEY_SECRET = 'model-proxy-key';

/** HMAC key of the session tokens: kept in the secret store so tokens survive restarts. */
function proxyKey(s: ProxyWiringDeps['secrets']): Buffer {
  try {
    const have = s.get(KEY_SECRET);
    if (have) return Buffer.from(have, 'base64url');
    const k = crypto.randomBytes(32);
    s.set(KEY_SECRET, k.toString('base64url'));
    return k;
  } catch (e: any) {
    warn('model proxy: secret store unavailable, session tokens last until restart', e?.message);
    return crypto.randomBytes(32);
  }
}

export function makeProxyWiring(d: ProxyWiringDeps) {
  const on = !!d.cfg.modelProxy && d.cfg.modelProxy.enabled !== false;
  if (!on) return undefined;
  // Secrets are decrypted per lookup; keep them a short while.
  const cache = new Map<string, { v?: string; at: number }>();
  const getSecret = (name: string) => {
    const hit = cache.get(name);
    if (hit && Date.now() - hit.at < 30_000) return hit.v;
    let v: string | undefined;
    try {
      v = d.secrets.get(name);
    } catch (e: any) {
      warn('model proxy: secret', e?.message);
    }
    cache.set(name, { v, at: Date.now() });
    return v;
  };
  const proxy = new ModelProxy(() => d.cfg.modelProxy, proxyKey(d.secrets), {
    sessionOk: d.isActive,
    usage: (sid, u) => void d.recordUsage(sid, u),
    account: () => {
      const a = d.cfg.modelProxy?.accounting ?? 'auto';
      return a === 'always' || (a === 'auto' && d.replyMode() === 'send');
    },
    budgetBlock: d.budgetBlock,
    getSecret,
  }, { portFile: path.join(d.runDir, 'model-proxy.port') });

  const extender: SessionExtender = ({ rec, spec }) => {
    if (!proxy.listening) return undefined;
    const protocols = agentProtocols(spec?.options?.modelProxy, driverKind(spec), (spec?.options as any)?.profile);
    if (!protocols?.length) return undefined;
    const env: Record<string, string> = {};
    const clientToken = typeof spec?.options?.modelProxy === 'object' && (spec.options.modelProxy as any).clientToken === true;
    if (protocols.includes('anthropic')) {
      env.ANTHROPIC_BASE_URL = proxy.baseUrl(rec.id, 'anthropic');
      if (clientToken) env.ANTHROPIC_AUTH_TOKEN = proxy.token(rec.id);
    }
    if (protocols.includes('openai')) {
      env.OPENAI_BASE_URL = proxy.baseUrl(rec.id, 'openai');
      if (clientToken) env.OPENAI_API_KEY = proxy.token(rec.id);
    }
    return { env } satisfies SessionExtension;
  };

  return {
    proxy,
    extender,
    start: () => proxy.start(),
    stop: () => proxy.close(),
    registerApi(): void {
      registerRoutes('/api/model-proxy', [{ method: 'GET', path: '', handler: () => proxy.status() }]);
    },
  };
}
