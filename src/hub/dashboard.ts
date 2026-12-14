import fs from 'node:fs';
import { registerRoutes } from '../dashboard/routes.js';
import type { HubClient, HubTlsFiles } from '../history/hub-client.js';
import { certInfo } from './pki.js';

/**
 * Dashboard "Hub" page: GET /api/hub (admin). The daemon asks its hub for /v1/status
 * (an admin hub token sees every node; others see only this daemon's node) and adds what it
 * knows locally: the hub URL, the pending spool, the primary/standby role and the expiry of
 * its own client certificate. Cached for 10 s so the page polling does not eat the hub budget.
 */
export interface HubDashboardOpts {
  hub: HubClient;
  url: string;
  tls?: HubTlsFiles;
  primary?: () => { enabled: boolean; role: 'primary' | 'standby' | 'off'; holder?: string };
  now?: () => number;
}

const CACHE_MS = 10_000;

export function localCert(file: string | undefined): { cn: string; serial: string; notAfter: number } | null {
  if (!file) return null;
  try {
    const c = certInfo(fs.readFileSync(file));
    return { cn: c.cn, serial: c.serial, notAfter: c.notAfter };
  } catch {
    return null;
  }
}

export function hubDashboardSnapshot(o: HubDashboardOpts): () => Promise<unknown> {
  const now = o.now ?? Date.now;
  let cache: { at: number; data: unknown } | undefined;
  return async () => {
    if (cache && now() - cache.at < CACHE_MS) return cache.data;
    let remote: any = null;
    let error: string | undefined;
    try {
      remote = await o.hub.status();
    } catch (e: any) {
      error = String(e?.message || e).slice(0, 300);
    }
    let pending = 0;
    try {
      pending = o.hub.pending();
    } catch {}
    const data = {
      url: o.url.replace(/\/\/[^@/]*@/, '//'),
      reachable: !error,
      ...(error ? { error } : {}),
      pending,
      primary: o.primary?.() ?? { enabled: false, role: 'off' },
      local: { clientCert: localCert(o.tls?.cert), ca: localCert(o.tls?.ca) },
      remote,
      at: now(),
    };
    cache = { at: now(), data };
    return data;
  };
}

export function registerHubApi(o: HubDashboardOpts): void {
  const snap = hubDashboardSnapshot(o);
  registerRoutes('/api/hub', [{ method: 'GET', path: '', handler: () => snap() }]);
}
