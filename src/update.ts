/**
 * `tgmux update` (alias `upgrade`): bring the installed copy up to date and restart the daemon.
 *
 * A git checkout (install.sh puts one in ~/.tgmux/app) is pulled, reinstalled with `npm ci` and
 * rebuilt (optional packages are pruned again unless they were installed). A global npm install from GitHub is reinstalled with `npm install -g github:…`.
 * Running turns are waited for (like `tgmux restart`) before anything changes on disk.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { daemonPid, restartDaemon, waitIdle } from './service.js';
import { t } from './i18n/index.js';

export const REPO_SLUG = 'TITOCHAN2023/tgmux';

/** Commands that update the copy at `root`. Keeps optional packages (canvas, MTProto) when they are installed. */
export function updatePlan(root: string, exists: (p: string) => boolean = fs.existsSync): string[][] {
  if (!exists(path.join(root, '.git'))) return [['npm', 'install', '-g', `github:${REPO_SLUG}`]];
  const optional = ['@napi-rs/canvas', 'telegram', 'teleproto'].some((p) => exists(path.join(root, 'node_modules', p)));
  // The TypeScript 7 compiler is an optional (native) package: build with everything, then prune.
  return [
    ['git', '-C', root, 'pull', '--ff-only'],
    ['npm', '--prefix', root, 'ci', '--ignore-scripts', '--no-audit', '--no-fund'],
    ['npm', '--prefix', root, 'run', 'build'],
    ...(optional ? [] : [['npm', '--prefix', root, 'prune', '--omit=optional', '--no-audit', '--no-fund']]),
  ];
}

export async function updateCmd(args: string[], root: string): Promise<number> {
  const has = (f: string) => args.includes(f);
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
  const plan = updatePlan(root);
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
