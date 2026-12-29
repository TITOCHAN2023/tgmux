/**
 * `tgmux update --when-idle`: a silent update.
 *
 *  1. stage  The new commit is checked out and built in $TGMUX_HOME/update/stage. A failed build
 *            changes nothing in the installed copy.
 *  2. wait   A detached worker (its own systemd unit, so the restart it does cannot kill it) polls the
 *            daemon until every session has been quiet for `--idle` (default 10 min): no turn, no
 *            background task, no recent activity.
 *  3. swap   Checkout, dist/ (and node_modules/ when the lockfile changed) are replaced, the daemon is
 *            restarted and has to answer again. If it does not, the old version is put back.
 *
 * Nothing is sent to any chat; `tgmux update --status` and logs/update.log tell what happened.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readHostToken } from './api/tokens.js';
import { paths } from './config.js';
import { callIpc } from './ipc.js';
import { warn } from './log.js';
import { updateConfigFile } from './pairing.js';
import { isAlive } from './probe.js';
import { daemonPid, managedBySystemd, stopMarker, unitName } from './service.js';
import { t } from './i18n/index.js';
import { updatePlan, type UpdateOpts } from './update.js';

export const DEFAULT_IDLE_MS = 10 * 60_000;
const POLL_MS = 15_000;
/** The worker gives up when the machine has not been quiet for this long. */
const GIVE_UP_MS = 7 * 24 * 3600_000;

/** How long the daemon has to be gone before "not running" is believed (a restart is not a stop). */
const ABSENT_MS = 2 * 60_000;

export type QuietState = 'building' | 'waiting' | 'applying' | 'done' | 'rolled-back' | 'failed' | 'cancelled';
export interface QuietStatus {
  state: QuietState;
  root: string;
  from: string;
  to: string;
  idleMs: number;
  at: number;
  pid?: number;
  /** package-lock.json changed: node_modules/ is replaced too. */
  deps?: boolean;
  error?: string;
}

export interface SessionRow {
  id: string;
  busy?: boolean;
  background?: number;
  lastActive?: number;
}

const dir = () => path.join(paths.home, 'update');
const stageDir = () => path.join(dir(), 'stage');
const statusFile = () => path.join(dir(), 'status.json');
const updateLog = () => path.join(paths.logs, 'update.log');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function readQuietStatus(): QuietStatus | undefined {
  try {
    return JSON.parse(fs.readFileSync(statusFile(), 'utf8'));
  } catch {
    return undefined;
  }
}

function writeStatus(s: QuietStatus): void {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const tmp = `${statusFile()}.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, statusFile());
}

/** Is `pid` one of our update processes? A saved pid may belong to something else after a reboot. */
export function isUpdater(pid: number | undefined): boolean {
  if (!pid || !isAlive(pid)) return false;
  if (pid === process.pid) return true;
  let cmd: string;
  try {
    cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
  } catch {
    cmd = spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout ?? '';
  }
  return /\bupdate\b.*--(?:when-idle|quiet-worker)\b/.test(cmd);
}

const workerAlive = (s: QuietStatus | undefined) => !!s && ['building', 'waiting', 'applying'].includes(s.state) && isUpdater(s.pid);

/** One process at a time builds in the stage directory or swaps it in. Undefined: somebody else does. */
export function lockUpdate(): (() => void) | undefined {
  const file = path.join(dir(), 'lock');
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 });
      return () => fs.rmSync(file, { force: true });
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      let pid = 0;
      try {
        pid = Number(fs.readFileSync(file, 'utf8'));
      } catch {}
      if (isUpdater(pid)) return undefined;
      fs.rmSync(file, { force: true }); // left by a killed process
    }
  }
  return undefined;
}

/** `10m`, `90s`, `1h`; a bare number is minutes. */
export function parseIdle(v: string | undefined): number | undefined {
  const m = /^(\d+)(s|m|h)?$/.exec(v ?? '');
  return m ? Number(m[1]) * { s: 1000, m: 60_000, h: 3600_000 }[(m[2] ?? 'm') as 's' | 'm' | 'h'] : undefined;
}

/**
 * Has everything been quiet for `idleMs`? `seenBusy` is when the worker itself last saw activity: a
 * daemon older than this feature does not report `lastActive`. No answer (undefined) is not quiet.
 */
export function isQuiet(rows: SessionRow[] | undefined, seenBusy: number, now: number, idleMs: number): boolean {
  if (!rows || rows.some(active)) return false;
  return now - Math.max(seenBusy, ...rows.map((r) => r.lastActive ?? 0)) >= idleMs;
}
const active = (r: SessionRow) => !!r.busy || (r.background ?? 0) > 0;

function sessionRows(): Promise<SessionRow[] | undefined> {
  return callIpc(paths.sock, { op: 'status', host: readHostToken(paths.run) }, 5000).then((r) => r as SessionRow[], () => undefined);
}

function run(cmd: string, args: string[], cwd?: string): string {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${(r.stderr || r.stdout || r.error?.message || '').trim().slice(-600)}`);
  return r.stdout.trim();
}

// ---------------------------------------------------------------- stage

export async function updateWhenIdle(root: string, o: UpdateOpts & { ref?: string; idleMs?: number; auto?: boolean }): Promise<number> {
  if (!fs.existsSync(path.join(root, '.git'))) {
    console.error(t('cli.update.quietNoGit'));
    return 1;
  }
  const unlock = lockUpdate();
  if (!unlock) {
    console.error(t('cli.update.quietApplying'));
    return 1;
  }
  try {
    return await stageAndWait(root, o);
  } finally {
    unlock();
  }
}

async function stageAndWait(root: string, o: UpdateOpts & { ref?: string; idleMs?: number; auto?: boolean }): Promise<number> {
  const old = readQuietStatus();
  let mine: QuietStatus | undefined;
  const git = (...a: string[]) => run('git', ['-C', root, ...a]);
  try {
    if (!o.ref) git('fetch', '--quiet');
    const from = git('rev-parse', 'HEAD');
    const to = git('rev-parse', '--verify', `${o.ref ?? '@{u}'}^{commit}`);
    // Local commits not pushed yet: the installed copy is ahead, nothing to fetch.
    const ancestor = (a: string, b: string) => spawnSync('git', ['-C', root, 'merge-base', '--is-ancestor', a, b]).status === 0;
    if (from === to || (!o.ref && ancestor(to, from))) {
      console.log(t('cli.update.upToDate'));
      return 0;
    }
    if (old?.to === to && workerAlive(old)) return printQuietStatus();
    if (o.auto && old?.to === to && old.state === 'rolled-back') {
      console.log(t('cli.update.autoSkipBad', { to: to.slice(0, 7) }));
      return 0;
    }
    if (git('status', '--porcelain', '--untracked-files=no')) throw new Error(t('cli.update.quietDirty', { root }));
    if (!ancestor(from, to)) throw new Error(t('cli.update.quietNotFf'));

    // Replaces a request still waiting: its worker sees that the status is no longer its own and exits.
    mine = { state: 'building', root, from, to, idleMs: o.idleMs ?? DEFAULT_IDLE_MS, at: Date.now(), pid: process.pid };
    writeStatus(mine);
    const stage = stageDir();
    dropStage(root);
    console.log(t('cli.update.quietBuilding', { to: to.slice(0, 7) }));
    git('worktree', 'add', '--detach', '--force', stage, to);
    const deps = !!git('diff', '--name-only', from, to, '--', 'package-lock.json');
    const plan = updatePlan(root, fs.existsSync, o).slice(1).map((c) => c.map((a) => (a === root ? stage : a)));
    if (deps) for (const c of plan) run(c[0], c.slice(1), stage);
    else {
      fs.symlinkSync(path.join(root, 'node_modules'), path.join(stage, 'node_modules'));
      run('npm', ['--prefix', stage, 'run', 'build'], stage);
    }
    if (readQuietStatus()?.state === 'cancelled') {
      console.log(t('cli.update.quietCancelled'));
      return 1;
    }
    writeStatus({ ...mine, state: 'waiting', at: Date.now(), pid: undefined, deps });
    runDetached(['update', '--quiet-worker'], [path.join(stage, 'dist', 'cli.js')]);
    for (let i = 0; readQuietStatus()?.state === 'waiting' && !readQuietStatus()!.pid; i++) {
      if (i === 100) throw new Error('the worker did not start');
      await sleep(100);
    }
  } catch (e: any) {
    if (mine) writeStatus({ ...mine, state: 'failed', at: Date.now(), pid: undefined, error: String(e?.message || e) });
    console.error(t('cli.update.quietFailed', { error: e?.message || e }));
    return 1;
  }
  console.log(t('cli.update.quietWaiting', { minutes: Math.round((o.idleMs ?? DEFAULT_IDLE_MS) / 60_000), log: updateLog() }));
  return 0;
}

/** Remove the stage worktree (its node_modules may be a link to the installed one: only the link goes). */
function dropStage(root: string): void {
  const stage = stageDir();
  try {
    if (fs.lstatSync(path.join(stage, 'node_modules')).isSymbolicLink()) fs.unlinkSync(path.join(stage, 'node_modules'));
  } catch {}
  fs.rmSync(stage, { recursive: true, force: true });
  spawnSync('git', ['-C', root, 'worktree', 'prune']);
}

/**
 * The worker runs the staged code, which the swap does not touch. When systemd runs the daemon it needs
 * a unit of its own: started from an agent's shell it would sit in tgmux.service's cgroup and die with
 * the restart. A daemon without a unit is the other way round: the restarted one is a child of the
 * worker, and would be killed with the worker's unit; there a plain detached process is right.
 */
export function runDetached(command: string[], cli = [...process.execArgv, process.argv[1]]): void {
  fs.mkdirSync(paths.logs, { recursive: true });
  const args = [...cli, ...command];
  if (managedBySystemd()) {
    const env = ['PATH', 'TGMUX_SOCK', 'TGMUX_NO_SYSTEMD', 'XDG_CONFIG_HOME', 'LANG'].filter((k) => process.env[k]).map((k) => `--setenv=${k}=${process.env[k]}`);
    const log = `append:${updateLog()}`;
    run('systemd-run', ['--user', '--quiet', '--collect', `--unit=${unitName().replace(/\.service$/, '')}-update-${Date.now()}`, `--property=StandardOutput=${log}`, `--property=StandardError=${log}`, `--setenv=TGMUX_HOME=${paths.home}`, ...env, process.execPath, ...args]);
    return;
  }
  const fd = fs.openSync(updateLog(), 'a', 0o600);
  spawn(process.execPath, args, { detached: true, stdio: ['ignore', fd, fd], env: process.env }).unref();
  fs.closeSync(fd);
}

/**
 * Call off an update that is being built or waits. Only the status changes: the build and the worker
 * read it before their next step and stop by themselves. False: there was none (or it is swapping).
 */
export function cancelQuiet(): boolean {
  const s = readQuietStatus();
  if (!s || (s.state !== 'waiting' && s.state !== 'building') || !workerAlive(s)) return false;
  writeStatus({ ...s, state: 'cancelled', at: Date.now(), pid: undefined });
  return true;
}

/** The last update for display; one whose process is gone counts as failed. */
export function quietView(): Pick<QuietStatus, 'state' | 'from' | 'to' | 'at' | 'error'> | undefined {
  const s = readQuietStatus();
  if (!s) return undefined;
  const lost = ['building', 'waiting', 'applying'].includes(s.state) && !workerAlive(s);
  return { state: lost ? 'failed' : s.state, from: s.from.slice(0, 7), to: s.to.slice(0, 7), at: s.at, ...(s.error ? { error: s.error } : {}) };
}

export function printQuietStatus(): number {
  const s = quietView();
  if (!s) console.log(t('cli.update.quietNone'));
  else {
    console.log(t(`cli.update.quietState.${s.state}` as any, { from: s.from, to: s.to, at: new Date(s.at).toLocaleString() }));
    if (s.error) console.log(s.error);
  }
  console.log(t(autoEnabled() ? 'cli.update.autoOn' : 'cli.update.autoOff'));
  return 0;
}

// ---------------------------------------------------------------- daily check

export const AUTO_EVERY_MS = 24 * 3600_000;
const autoFile = () => path.join(dir(), 'last-check');

/** `update.auto` in config.json, read each time: `tgmux update --auto on|off` needs no restart. */
export function autoEnabled(): boolean {
  try {
    return JSON.parse(fs.readFileSync(paths.config, 'utf8')).update?.auto === true;
  } catch {
    return false;
  }
}

export function setAuto(on: boolean): void {
  updateConfigFile((raw) => {
    raw.update = { ...raw.update, auto: on };
  });
}

/** Is a check due? The time is kept on disk, so restarts do not add checks. Marks it as done. */
export function autoDue(now = Date.now()): boolean {
  if (!autoEnabled()) return false;
  let last = 0;
  try {
    last = Number(fs.readFileSync(autoFile(), 'utf8')) || 0;
  } catch {}
  if (last <= now && now - last < AUTO_EVERY_MS) return false;
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(autoFile(), String(now), { mode: 0o600 });
  return true;
}

/** Daemon side: once a day, run `tgmux update --when-idle` in a child process. Returns the stop function. */
export function startAutoUpdate(root: string): () => void {
  const tick = () => {
    try {
      if (!autoDue()) return;
      fs.mkdirSync(paths.logs, { recursive: true });
      const fd = fs.openSync(updateLog(), 'a', 0o600);
      fs.writeSync(fd, `${new Date().toISOString()} daily check\n`);
      const child = spawn(process.execPath, [path.join(root, 'dist', 'cli.js'), 'update', '--when-idle', '--from-auto'], { stdio: ['ignore', fd, fd] });
      child.on('error', (e) => warn('daily update check:', e.message));
      child.unref();
      fs.closeSync(fd);
    } catch (e: any) {
      warn('daily update check:', e?.message || e);
    }
  };
  const first = setTimeout(tick, 60_000);
  const every = setInterval(tick, 3600_000);
  first.unref();
  every.unref();
  return () => (clearTimeout(first), clearInterval(every));
}

// ---------------------------------------------------------------- worker

export interface WorkerDeps {
  rows: () => Promise<SessionRow[] | undefined>;
  running: () => boolean;
  /** The user stopped the daemon on purpose (`tgmux stop`). */
  stopped: () => boolean;
  /** Restart the daemon from `root` and tell whether it answers again. */
  restart: (root: string) => Promise<boolean>;
  pollMs: number;
  absentMs: number;
  log: (s: string) => void;
}

const realDeps: WorkerDeps = {
  rows: sessionRows,
  running: () => !!daemonPid(),
  stopped: () => fs.existsSync(stopMarker()),
  restart: async (root) => {
    spawnSync(process.execPath, [path.join(root, 'dist', 'cli.js'), 'restart', '--force'], { stdio: 'inherit' });
    // "Up" = answers on its socket, three times in a row (not just before a crash loop).
    for (let i = 0, ok = 0; i < 30; i++) {
      await sleep(2000);
      ok = (await sessionRows()) ? ok + 1 : 0;
      if (ok === 3) return true;
    }
    return false;
  },
  pollMs: POLL_MS,
  absentMs: ABSENT_MS,
  log: (s) => console.log(`${new Date().toISOString()} ${s}`),
};

export async function quietWorker(d: WorkerDeps = realDeps): Promise<number> {
  const s = readQuietStatus();
  if (!s || s.state !== 'waiting') return 1;
  const save = (patch: Partial<QuietStatus>) => writeStatus({ ...Object.assign(s, patch), at: Date.now() });
  save({ pid: process.pid });
  d.log(`waiting for ${s.idleMs / 1000}s of quiet: ${s.from.slice(0, 7)} -> ${s.to.slice(0, 7)}`);
  const started = Date.now();
  // Unknown history: start counting now. Rows with `lastActive` can only make it later.
  let seenBusy = started;
  let seenUp = started;
  let unlock: (() => void) | undefined;
  for (;;) {
    const now = readQuietStatus();
    if (now?.state !== 'waiting' || now.pid !== process.pid) {
      d.log('cancelled or replaced');
      return 1;
    }
    let ready: boolean;
    if (d.running()) {
      seenUp = Date.now();
      const rows = await d.rows();
      if (!rows || rows.some(active)) seenBusy = Date.now();
      ready = isQuiet(rows, seenBusy, Date.now(), s.idleMs);
    } else {
      // Gone for a moment is a restart or a crash, and what it was doing is unknown.
      seenBusy = Date.now();
      ready = Date.now() - seenUp >= d.absentMs;
    }
    if (ready && (unlock = lockUpdate())) break;
    if (Date.now() - started > GIVE_UP_MS) {
      save({ state: 'failed', error: 'never quiet', pid: undefined });
      return 1;
    }
    await sleep(d.pollMs);
  }
  try {
    const now = readQuietStatus(); // the last answer above may be some seconds old
    if (now?.state !== 'waiting' || now.pid !== process.pid) return 1;
    return await apply(s, d, save);
  } finally {
    unlock();
  }
}

async function apply(s: QuietStatus, d: WorkerDeps, save: (patch: Partial<QuietStatus>) => void): Promise<number> {
  save({ state: 'applying' });
  let undo: (() => void) | undefined;
  const wasRunning = d.running();
  // Also when it came up during the swap: it may have loaded the old files. Not when the user stopped it.
  const needsRestart = () => d.running() || (wasRunning && !d.stopped());
  try {
    undo = swap(s);
    // A message may have come in during the copy: let that turn finish before the restart.
    while (d.running() && (await d.rows())?.some(active)) await sleep(d.pollMs);
    if (needsRestart() && !(await d.restart(s.root))) throw new Error('the daemon did not come back with the new version');
    save({ state: 'done', pid: undefined });
    d.log('done');
    return 0;
  } catch (e: any) {
    d.log(`failed: ${e?.message || e}`);
    if (!undo) {
      save({ state: 'failed', error: String(e?.message || e), pid: undefined });
      return 1;
    }
    undo();
    const back = !needsRestart() || (await d.restart(s.root));
    d.log(back ? 'old version is running again' : 'old version restored, but the daemon does not answer');
    save({ state: 'rolled-back', error: String(e?.message || e), pid: undefined });
    return 1;
  }
}

/** Put the staged version in place. Returns the undo; throws with the old version intact. */
export function swap(s: QuietStatus): () => void {
  const { root } = s;
  const git = (...a: string[]) => run('git', ['-C', root, ...a]);
  if (git('rev-parse', 'HEAD') !== s.from) throw new Error(t('cli.update.quietMoved'));
  if (git('status', '--porcelain', '--untracked-files=no')) throw new Error(t('cli.update.quietDirty', { root }));
  const names = ['dist', ...(s.deps ? ['node_modules'] : [])];
  const at = (n: string) => path.join(root, n);
  // Copies first (slow), renames last (instant): agents run `tgmux send` from dist/.
  for (const n of names) {
    fs.rmSync(at(`${n}.next`), { recursive: true, force: true });
    fs.cpSync(path.join(stageDir(), n), at(`${n}.next`), { recursive: true, verbatimSymlinks: true });
  }
  const moved: string[] = [];
  const undo = () => {
    for (const n of moved.splice(0)) {
      fs.rmSync(at(n), { recursive: true, force: true });
      fs.renameSync(at(`${n}.prev`), at(n));
    }
    git('reset', '--keep', s.from);
  };
  try {
    git('merge', '--ff-only', '--quiet', s.to);
    for (const n of names) {
      fs.rmSync(at(`${n}.prev`), { recursive: true, force: true });
      fs.renameSync(at(n), at(`${n}.prev`));
      moved.push(n);
      fs.renameSync(at(`${n}.next`), at(n));
    }
  } catch (e) {
    undo();
    throw e;
  }
  return undo;
}
