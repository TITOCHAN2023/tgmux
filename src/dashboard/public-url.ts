/**
 * Where the web pages are reached. Two modes and one optional address:
 *
 *   local    listen on 127.0.0.1:<port>; whoever wants it outside brings a tunnel or proxy
 *   public   listen on 0.0.0.0:<port>; links use the public IP when it reaches us, else the LAN IP
 *   url      `dashboard.publicUrl`: what links are built from in either mode (a domain or ip:port)
 *
 * Set from the chat (`/dash local|public|url …`) or the host (`tgmux dashboard …`). The running daemon
 * applies it at once, then fetches its own ping page through the address to check it.
 */
import net from 'node:net';
import crypto from 'node:crypto';
import type { Config } from '../config.js';
import { applyConfigPatch, type PatchOp } from '../config-writer.js';
import { audit } from '../audit.js';
import { t } from '../i18n/index.js';
import { updateConfigFile } from '../pairing.js';
import { baseUrl, dashboardSettings, interfaceIp, isLoopbackHost, setPublicIp } from './settings.js';

/** Tells this daemon's dashboard from any other server; not a secret. */
export const INSTANCE = crypto.randomBytes(8).toString('hex');
export const PING_PATH = '/api/ping';

/**
 * `dash.example.com` → https; an IP or a bare machine name → http, with the dashboard's port when
 * none is given. Only an origin: the pages use absolute paths, so a sub-path cannot work.
 */
export function parsePublicUrl(input: string, port: number): string | undefined {
  const s = input.trim();
  let u: URL;
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) u = new URL(s);
    else {
      u = new URL(`http://${net.isIPv6(s) ? `[${s}]` : s}`);
      const bare = !!net.isIP(u.hostname.replace(/^\[|\]$/g, '')) || !u.hostname.includes('.');
      if (!bare) u = new URL(`https://${s}`);
      else if (!u.port && !/:80$/.test(s)) u.port = String(port);
    }
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(u.protocol) || !u.hostname || u.username || u.password || u.pathname !== '/' || u.search || u.hash) return undefined;
  return u.origin;
}

/** ok; login = a login page in front (Cloudflare Access …); other = something else answers; down = no answer. */
export type UrlCheck = 'ok' | 'login' | 'other' | 'down';

export async function checkPublicUrl(url: string, instance = INSTANCE, timeoutMs = 8000): Promise<UrlCheck> {
  const get = () => fetch(`${url}${PING_PATH}`, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
  try {
    // Once more after a dropped connection: fetch may reuse one the listener closed when it moved.
    const r = await get().catch((e) => (e?.name === 'TimeoutError' ? Promise.reject(e) : get()));
    if (r.ok) return ((await r.json().catch(() => undefined)) as any)?.tgmux === instance ? 'ok' : 'other';
    await r.body?.cancel();
    const to = r.headers.get('location');
    if (r.status >= 300 && r.status < 400 && to && new URL(to, url).origin !== url) return 'login';
    if (r.status === 401 || r.status === 403) return 'login';
    return r.status >= 502 && r.status <= 530 ? 'down' : 'other';
  } catch {
    return 'down';
  }
}

export interface WebDeps {
  check: (url: string) => Promise<UrlCheck>;
  /** This machine's address as the internet sees it. */
  publicIp: () => Promise<string | undefined>;
}

const isPrivateIp = (ip: string) => /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip);

/** The interface's own address when it is public; behind NAT (most cloud hosts) ask Cloudflare. */
async function lookupPublicIp(): Promise<string | undefined> {
  const own = interfaceIp();
  if (own && !isPrivateIp(own)) return own;
  try {
    const text = await (await fetch('https://1.1.1.1/cdn-cgi/trace', { signal: AbortSignal.timeout(5000) })).text();
    const ip = /^ip=(.+)$/m.exec(text)?.[1];
    return ip && net.isIPv4(ip) ? ip : undefined;
  } catch {
    return undefined;
  }
}

const realDeps: WebDeps = { check: checkPublicUrl, publicIp: lookupPublicIp };

/** Public mode without a custom address: use the public IP in links, but only if it leads back here. */
export async function detectPublicIp(cfg: Config, d: WebDeps = realDeps): Promise<void> {
  const s = dashboardSettings(cfg);
  setPublicIp(undefined);
  if (s.publicUrl || !s.enabled || (s.host !== '0.0.0.0' && s.host !== '::')) return;
  const ip = await d.publicIp();
  if (ip && (await d.check(`http://${ip}:${s.port}`)) === 'ok') setPublicIp(ip);
}

type Rebind = (host: string, port: number) => Promise<void>;
let rebind: Rebind | undefined;
/** The running dashboard registers how to move its listener. */
export function setRebind(fn: Rebind | undefined): void {
  rebind = fn;
}

const OFF = new Set(['off', 'none', 'reset', '-']);

/**
 * `local [port]` | `public [port]` | `url [<address>|off]` | `` (show). Undefined: not one of these.
 * Returns plain text.
 */
export async function webCommand(cfg: Config, args: string, by: string, d: WebDeps = realDeps): Promise<string | undefined> {
  const [sub = '', value = '', extra] = args.trim().split(/\s+/);
  const cmd = sub.toLowerCase();
  if (extra !== undefined || !['local', 'public', 'url'].includes(cmd)) return undefined;
  const save = (ops: PatchOp[]) => applyConfigPatch({ ops }, { live: cfg as any, by });
  if (cmd !== 'url') {
    const before = dashboardSettings(cfg);
    const port = value ? Number(value) : before.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return t('dashboard.url.badPort');
    if (process.env.TGMUX_DASHBOARD_PORT && port !== before.port) return t('dashboard.url.envPort', { port: before.port });
    // A deliberate bind address (one LAN interface) stays when the mode does not change.
    const same = isLoopbackHost(before.host) === (cmd === 'local');
    const host = same ? before.host : cmd === 'local' ? '127.0.0.1' : '0.0.0.0';
    try {
      await rebind?.(host, port);
    } catch (e: any) {
      return t('dashboard.url.rebindFailed', { host, port, error: e?.message || e });
    }
    updateConfigFile((raw) => {
      raw.dashboard = { ...raw.dashboard, host, port };
    });
    cfg.dashboard = { ...cfg.dashboard, host, port };
    audit('dashboard.listen', { host, port, by });
  } else if (OFF.has(value.toLowerCase())) save([{ path: 'dashboard.publicUrl', unset: true }]);
  else if (value) {
    const url = parsePublicUrl(value, dashboardSettings(cfg).port);
    if (!url) return t('dashboard.url.bad');
    save([{ path: 'dashboard.publicUrl', value: url }]);
  }
  await detectPublicIp(cfg, d);
  return describe(cfg, d);
}

async function describe(cfg: Config, d: WebDeps): Promise<string> {
  const s = dashboardSettings(cfg);
  const local = isLoopbackHost(s.host);
  const url = baseUrl(s);
  const lines = [t(local ? 'dashboard.url.modeLocal' : 'dashboard.url.modePublic', { host: s.host, port: s.port }), t(s.publicUrl ? 'dashboard.url.custom' : 'dashboard.url.auto', { url })];
  const host = new URL(url).hostname;
  // Disabled, failed to start, or no daemon: nothing listens, so there is nothing to test.
  if (!rebind) return [...lines, t('dashboard.url.savedOnly')].join('\n');
  if (local && !s.publicUrl) return [...lines, t('dashboard.url.localOnly')].join('\n');
  const state = await d.check(url);
  lines.push(t(`dashboard.url.check.${state}` as any, { local: `127.0.0.1:${s.port}` }));
  // An IP address means "straight to this machine", which local mode does not accept.
  if (local && state !== 'ok' && net.isIP(host.replace(/^\[|\]$/g, ''))) lines.push(t('dashboard.url.needPublic'));
  if (url.startsWith('http:') && !isLoopbackHost(host)) lines.push(t('dashboard.url.plain'));
  return lines.join('\n');
}

/** Hint under a link nobody but the host itself can open. */
export function loopbackHint(url: string): string {
  try {
    return isLoopbackHost(new URL(url).hostname) ? `\n${t('dashboard.url.loopbackHint')}` : '';
  } catch {
    return '';
  }
}
