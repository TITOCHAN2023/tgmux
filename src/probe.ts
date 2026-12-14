/** Small environment probes shared by `tgmux setup`, `tgmux doctor` and service management. */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Bot, GrammyError } from 'grammy';
import { proxyAgent } from './tg.js';
import { t } from './i18n/index.js';

/** Absolute path of `cmd` on PATH (or `cmd` itself if it is a path and executable). */
export function findExecutable(cmd: string, envPath = process.env.PATH || ''): string | undefined {
  const isExec = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (cmd.includes('/')) return isExec(cmd) ? path.resolve(cmd) : undefined;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    if (isExec(p)) return p;
  }
  return undefined;
}

/** First line of `<cmd> --version`, or undefined if it fails / times out. */
export function versionOf(cmd: string, args = ['--version'], timeoutMs = 8000): string | undefined {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) return undefined;
  const line = `${r.stdout || ''}\n${r.stderr || ''}`.split('\n').map((l) => l.trim()).find(Boolean);
  return line?.slice(0, 120);
}

export function isAlive(pid: number): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Telegram bot tokens look like `123456789:AA...` (35 chars after the colon in practice). */
export function looksLikeToken(t: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(t.trim());
}

export type TokenCheck =
  | { ok: true; id: number; username: string; /** getMe can_read_all_group_messages (false = privacy mode on). */ canReadAll?: boolean }
  | { ok: false; kind: 'unauthorized' | 'network' | 'other'; error: string };

/** getMe through the same proxy logic as the daemon. Never echoes the token. */
export async function checkBotToken(token: string, timeoutSeconds = 15): Promise<TokenCheck> {
  const agent = proxyAgent();
  const apiRoot = process.env.TGMUX_TELEGRAM_API?.replace(/\/+$/, '') || undefined;
  const bot = new Bot(token, {
    client: { apiRoot, timeoutSeconds, baseFetchConfig: agent ? { agent, compress: true } : { compress: true } },
  });
  const scrub = (s: string) => s.split(token).join('<token>');
  try {
    const me = await bot.api.getMe();
    return { ok: true, id: me.id, username: me.username ?? '', canReadAll: me.can_read_all_group_messages };
  } catch (e: any) {
    if (e instanceof GrammyError) {
      const kind = e.error_code === 401 || e.error_code === 404 ? 'unauthorized' : 'other';
      return { ok: false, kind, error: scrub(`${e.error_code} ${e.description}`) };
    }
    const cause = e?.error?.message || e?.cause?.message || '';
    return { ok: false, kind: 'network', error: scrub(`${e?.message || e}${cause ? ` (${cause})` : ''}`) };
  }
}

export function proxyDescription(): string {
  const p = process.env.TGMUX_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY;
  if (!p) return t('core.probe.noProxy');
  // Hide credentials in proxy URLs.
  return `proxy ${p.replace(/\/\/[^@/]*@/, '//***@')}`;
}
