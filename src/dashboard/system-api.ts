/** /api/system: version, quiet update and restart from the dashboard (the 系統 page). */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { audit } from '../audit.js';
import { t } from '../i18n/index.js';
import { log } from '../log.js';
import { ROOT } from '../service.js';
import { autoEnabled, cancelQuiet, quietView, runDetached, setAuto } from '../update-quiet.js';
import { ApiError, registerRoutes } from './routes.js';

export interface SystemDeps {
  root?: string;
  /** Sessions mid-turn: a restart waits for them (up to a minute). */
  busy(): number;
  /** Run a tgmux command outside the daemon's own process group. */
  run?(args: string[]): void;
}

const execP = promisify(execFile);

/** Titles of the versions between HEAD and upstream; a merged pull request shows its title. */
export function parseCommits(out: string): string[] {
  return out
    .split('\x1e')
    .map((c) => c.trim().split('\x1f'))
    .filter(([s]) => s)
    .map(([subject, body = '']) => (/^Merge pull request/.test(subject) && body.trim() ? body.trim().split('\n')[0] : subject));
}

export function registerSystemRoutes(d: SystemDeps): void {
  const root = d.root ?? ROOT;
  const run = d.run ?? runDetached;
  const git = async (...a: string[]) => (await execP('git', ['-C', root, ...a], { timeout: 60_000, maxBuffer: 1 << 20 })).stdout.trim();
  const isGit = () => fs.existsSync(path.join(root, '.git'));
  const by = (c: { who: { userId?: number }; remote: string }) => (c.who.userId ? `tg:${c.who.userId}` : `owner@${c.remote}`);
  const pkg = () => {
    try {
      return String(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version ?? '');
    } catch {
      return '';
    }
  };
  registerRoutes('/api/system', [
    {
      method: 'GET',
      path: '',
      handler: async () => {
        const [commit, at] = isGit() ? (await git('log', '-1', '--format=%h %ct').catch(() => '')).split(' ') : [];
        return { version: pkg(), commit, commitAt: at ? Number(at) * 1000 : undefined, git: isGit(), auto: autoEnabled(), update: quietView(), busy: d.busy(), pid: process.pid, uptimeS: Math.round(process.uptime()) };
      },
    },
    {
      method: 'POST',
      path: '/check',
      handler: async () => {
        if (!isGit()) throw new ApiError(409, t('cli.update.checkNoGit'));
        try {
          await git('fetch', '--quiet');
          return { commits: parseCommits(await git('log', '--first-parent', '-30', '--format=%s%x1f%b%x1e', 'HEAD..@{u}')) };
        } catch (e: any) {
          throw new ApiError(502, t('cli.update.checkFailed', { error: String(e?.stderr || e?.message || e).trim().slice(0, 300) }));
        }
      },
    },
    {
      method: 'POST',
      path: '/update',
      handler: (c) => {
        if (!isGit()) throw new ApiError(409, t('cli.update.quietNoGit'));
        log(`dashboard: update requested from ${c.remote}`);
        audit('dashboard.update', { by: by(c) });
        run(['update', '--when-idle', '--idle', '1m']);
        return { ok: true };
      },
    },
    { method: 'POST', path: '/cancel', handler: () => ({ cancelled: cancelQuiet() }) },
    {
      method: 'POST',
      path: '/auto',
      body: true,
      handler: (c) => {
        setAuto(c.body.on === true);
        audit('dashboard.auto_update', { on: c.body.on === true, by: by(c) });
        return { auto: autoEnabled() };
      },
    },
    {
      method: 'POST',
      path: '/restart',
      handler: (c) => {
        log(`dashboard: restart requested from ${c.remote}`);
        audit('dashboard.daemon_restart', { by: by(c) });
        run(['restart']);
        return { ok: true, busy: d.busy() };
      },
    },
  ]);
}
