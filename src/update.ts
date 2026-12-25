/**
 * `tgmux update` (alias `upgrade`): bring the installed copy up to date and restart the daemon.
 *
 * A git checkout (install.sh puts one in ~/.tgmux/app) is pulled, reinstalled with `npm ci` and
 * rebuilt (PNG screenshots stay; the MTProto package only when installed or asked for). A global npm install from GitHub is reinstalled with `npm install -g github:…`.
 * Running turns are waited for (like `tgmux restart`) before anything changes on disk.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { daemonPid, restartDaemon, waitIdle } from './service.js';
import { t } from './i18n/index.js';
import { cancelQuiet, parseIdle, printQuietStatus, quietWorker, setAuto, updateWhenIdle } from './update-quiet.js';

export const REPO_SLUG = 'TITOCHAN2023/tgmux';

export interface UpdateOpts {
  /** --with-mtproto / --with-optional: keep the MTProto package (`telegram`) even if it was not installed. */
  mtproto?: boolean;
  /** --no-screenshots: drop @napi-rs/canvas (screenshots as text). */
  noScreenshots?: boolean;
}

/**
 * Commands that update the copy at `root`. PNG screenshots (@napi-rs/canvas) stay by default; the
 * MTProto package stays when it is installed or asked for, else it is removed after the build.
 */
export function updatePlan(root: string, exists: (p: string) => boolean = fs.existsSync, o: UpdateOpts = {}): string[][] {
  if (!exists(path.join(root, '.git'))) return [['npm', 'install', '-g', `github:${REPO_SLUG}`]];
  const mtproto = o.mtproto || ['telegram', 'teleproto'].some((p) => exists(path.join(root, 'node_modules', p)));
  const drop = [...(mtproto ? [] : ['telegram']), ...(o.noScreenshots ? ['@napi-rs/canvas'] : [])];
  // The TypeScript 7 compiler is an optional (native) package: build with everything, then drop what is not wanted.
  return [
    ['git', '-C', root, 'pull', '--ff-only'],
    ['npm', '--prefix', root, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    ['npm', '--prefix', root, 'run', 'build'],
    ...(drop.length ? [['npm', '--prefix', root, 'uninstall', '--no-save', '--no-audit', '--no-fund', ...drop]] : []),
  ];
}

export async function updateCmd(args: string[], installed: string): Promise<number> {
  const has = (f: string) => args.includes(f);
  const value = (f: string) => (has(f) ? args[args.indexOf(f) + 1] : undefined);
  // --root: update another checkout than the one this command runs from.
  const root = path.resolve(value('--root') ?? installed);
  if (has('--quiet-worker')) return quietWorker();
  if (has('--status')) return printQuietStatus();
  if (has('--cancel')) {
    console.log(t(cancelQuiet() ? 'cli.update.quietCancelled' : 'cli.update.quietNone'));
    return 0;
  }
  if (has('--auto')) {
    const v = value('--auto');
    if (v !== 'on' && v !== 'off') {
      console.error('tgmux update --auto on|off');
      return 1;
    }
    setAuto(v === 'on');
    console.log(t(v === 'on' ? 'cli.update.autoOn' : 'cli.update.autoOff'));
    return 0;
  }
  if (has('--when-idle')) {
    const idleMs = parseIdle(value('--idle'));
    if (has('--idle') && idleMs === undefined) {
      console.error(t('cli.update.quietBadIdle'));
      return 1;
    }
    return updateWhenIdle(root, { ref: value('--ref'), idleMs, auto: has('--from-auto'), mtproto: has('--with-mtproto') || has('--with-optional'), noScreenshots: has('--no-screenshots') });
  }
  const force = has('--force');
  const git = fs.existsSync(path.join(root, '.git'));
  if (has('--check')) {
    if (!git) {
      console.log(t('cli.update.checkNoGit'));
      return 0;
    }
    try {
      execFileSync('git', ['-C', root, 'fetch', '--quiet'], { stdio: 'ignore', timeout: 60_000 });
      const behind = Number(execFileSync('git', ['-C', root, 'rev-list', '--count', 'HEAD..@{u}'], { encoding: 'utf8' }).trim());
      console.log(behind ? t('cli.update.behind', { n: behind }) : t('cli.update.upToDate'));
      return 0;
    } catch (e: any) {
      console.error(t('cli.update.checkFailed', { error: e?.message || e }));
      return 1;
    }
  }
  const plan = updatePlan(root, fs.existsSync, { mtproto: has('--with-mtproto') || has('--with-optional'), noScreenshots: has('--no-screenshots') });
  const running = !!daemonPid();
  if (has('--dry-run')) {
    for (const c of plan) console.log(c.join(' '));
    if (running) console.log('tgmux restart');
    return 0;
  }
  // Wait before touching dist/: agents call `tgmux send` from it during a turn.
  if (running) await waitIdle({ force });
  for (const c of plan) {
    console.log(`$ ${c.join(' ')}`);
    const r = spawnSync(c[0], c.slice(1), { stdio: 'inherit' });
    if (r.status !== 0) {
      console.error(t('cli.update.stepFailed', { cmd: c.join(' ') }));
      return 1;
    }
  }
  if (!running) {
    console.log(t('cli.update.doneNotRunning'));
    return 0;
  }
  console.log(t('cli.update.restarting'));
  // Turns that started during the build are waited for again (up to 60 s) unless --force.
  return restartDaemon({ force });
}
