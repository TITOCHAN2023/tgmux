import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import { paths } from '../config.js';

export interface DashboardSettings {
  enabled: boolean;
  host: string;
  port: number;
  publicUrl?: string;
  termLinkMinutes: number;
  tokenFile: string;
  /** Telegram Mini App login (config dashboard.miniApp). */
  miniApp?: { enabled: boolean; viewers: boolean; maxAgeS: number };
}

/** Dashboard config keys added by the web management package (kept out of config.ts). */
export interface DashboardExtraConfig {
  miniApp?: { enabled?: boolean; viewers?: boolean; maxAgeSeconds?: number; menuButton?: boolean };
}

export const DEFAULT_PORT = 7895;

export function dashboardSettings(cfg: Pick<Config, 'dashboard'>): DashboardSettings {
  const d = cfg.dashboard ?? {};
  const port = Number(process.env.TGMUX_DASHBOARD_PORT || d.port || DEFAULT_PORT);
  return {
    enabled: d.enabled !== false,
    host: d.host || '127.0.0.1',
    port: Number.isInteger(port) && port >= 0 && port < 65536 ? port : DEFAULT_PORT,
    // Read live: `/dash url` changes it without a restart.
    get publicUrl() {
      return cfg.dashboard?.publicUrl?.replace(/\/+$/, '') || undefined;
    },
    termLinkMinutes: Math.max(1, Math.min(24 * 60, Number(d.termLinkMinutes) || 60)),
    tokenFile: path.join(paths.home, 'dashboard-token'),
    miniApp: miniAppSettings(cfg),
  };
}

/** Read live (the config writer changes these without a restart). */
export function miniAppSettings(cfg: Pick<Config, 'dashboard'>): NonNullable<DashboardSettings['miniApp']> {
  const m = ((cfg.dashboard ?? {}) as DashboardExtraConfig).miniApp ?? {};
  const age = Number(m.maxAgeSeconds);
  return {
    enabled: m.enabled !== false,
    viewers: m.viewers === true,
    maxAgeS: Number.isInteger(age) && age >= 60 && age <= 86400 ? age : 3600,
  };
}

export function isLoopbackHost(h: string): boolean {
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/** Public mode without an address of its own: the public IP, once it proved to reach us (public-url.ts). */
let publicIp: string | undefined;
export function setPublicIp(ip: string | undefined): void {
  publicIp = ip;
}

/** IPv4 of the first network interface. */
export function interfaceIp(): string | undefined {
  return Object.values(os.networkInterfaces())
    .flat()
    .find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
}

/** Base URL printed in links: publicUrl, else the bind address (all interfaces: the public IP if known, else a LAN IP). */
export function baseUrl(s: DashboardSettings, port = s.port): string {
  if (s.publicUrl) return s.publicUrl;
  let host = s.host;
  if (host === '0.0.0.0' || host === '::') {
    host = publicIp ?? interfaceIp() ?? '127.0.0.1';
  }
  if (host.includes(':') && !host.startsWith('[')) host = `[${host}]`;
  return `http://${host}:${port}`;
}
