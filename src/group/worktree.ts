import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config.js';
import { t } from '../i18n/index.js';

export class WorktreeError extends Error {}

function git(args: string[], cwd?: string): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  return { ok: r.status === 0 && !r.error, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() };
}

/** Resolve and check a directory argument (`--dir`). */
export function resolveDirArg(raw: string, base?: string): string {
  const dir = path.resolve(base ?? process.cwd(), expandHome(raw.trim()));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new WorktreeError(t('automation.group.wt.noDir', { dir }));
  return fs.realpathSync(dir);
}

/** Branch names we accept: git's own rules (check-ref-format --branch) plus a conservative charset. */
export function validBranchName(b: string): boolean {
  if (!b || b.length > 120 || b.startsWith('-') || !/^[A-Za-z0-9._/-]+$/.test(b)) return false;
  return git(['check-ref-format', '--branch', b]).ok;
}

/** `tgmux/<MMDD-HHmm>-<slug>` for /tw without --branch. */
export function autoBranchName(title: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `tgmux/${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${slug ? `-${slug}` : ''}`;
}

export interface Worktree {
  path: string;
  branch: string;
  repo: string;
  /** The branch did not exist and was created from HEAD. */
  newBranch: boolean;
}

/**
 * Create a git worktree for `branch` from the repository containing `dir`.
 * Safety: the repo must exist, the branch name must be valid, the branch must not be checked out
 * in another worktree, and the destination must not exist (nothing is ever overwritten).
 */
export function createWorktree(dir: string, branch: string, opts: { root?: string; sandboxed?: boolean } = {}): Worktree {
  // Hooks and filters of the repository run here, and the agent can write them.
  if (opts.sandboxed) throw new WorktreeError(t('automation.group.wt.sandboxed'));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new WorktreeError(t('automation.group.wt.noDir', { dir }));
  const top = git(['rev-parse', '--show-toplevel'], dir);
  if (!top.ok || !top.out) throw new WorktreeError(t('automation.group.wt.notRepo', { dir }));
  const repo = top.out;
  if (!validBranchName(branch)) throw new WorktreeError(t('automation.group.wt.badBranch', { branch }));
  const slug = branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'wt';
  const root = opts.root ? path.resolve(expandHome(opts.root)) : path.join(path.dirname(repo), `${path.basename(repo)}-worktrees`);
  const dest = path.join(root, opts.root ? `${path.basename(repo)}-${slug}` : slug);
  const list = git(['worktree', 'list', '--porcelain'], repo);
  if (list.ok) {
    let wtPath = '';
    for (const line of list.out.split('\n')) {
      if (line.startsWith('worktree ')) wtPath = line.slice(9);
      if (line === `branch refs/heads/${branch}`) throw new WorktreeError(t('automation.group.wt.inUse', { branch, path: wtPath }));
    }
  }
  if (fs.existsSync(dest)) throw new WorktreeError(t('automation.group.wt.exists', { dest }));
  const exists = git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], repo).ok;
  fs.mkdirSync(root, { recursive: true });
  const r = exists ? git(['worktree', 'add', '--', dest, branch], repo) : git(['worktree', 'add', '-b', branch, '--', dest, 'HEAD'], repo);
  if (!r.ok) throw new WorktreeError(t('automation.group.wt.failed', { error: r.err.split('\n').slice(-1)[0] || t('automation.group.wt.unknown') }));
  return { path: dest, branch, repo, newBranch: !exists };
}
