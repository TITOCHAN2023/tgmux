/**
 * Daemon lifecycle (`tgmux start -d | stop | restart | status | logs`) and
 * keep-alive installation (`tgmux service install|uninstall`): a systemd --user
 * unit when available, otherwise a crontab line that calls scripts/run.sh.
 */
import { readHostToken } from './api/tokens.js';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureHome, paths } from './config.js';
import { isAlive } from './probe.js';
import { callIpc } from './ipc.js';
import { t } from './i18n/index.js';

const DIST = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(DIST, '..');
const CLI_JS = path.join(DIST, 'cli.js');
const RUN_SH = path.join(ROOT, 'scripts', 'run.sh');
const MAX_LOG_BYTES = 10 * 1024 * 1024;

export const logFile = () => path.join(paths.logs, 'tgmux.log');
/** Present after `tgmux stop`: scripts/run.sh (cron) will not bring the daemon back. */
export const stopMarker = () => path.join(paths.run, 'stopped');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- pid

/** Pid of the running daemon, if any (stale pid files are ignored). */
export function daemonPid(): number | undefined {
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(paths.pid, 'utf8').trim());
  } catch {
    return undefined;
  }
  if (!pid || !isAlive(pid)) return undefined;
  // Guard against pid reuse after a crash (Linux only, best effort).
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (!/cli\.js|tgmux/.test(cmd)) return undefined;
  } catch {}
  return pid;
}

// ---------------------------------------------------------------- systemd

const DEFAULT_HOME = path.join(os.homedir(), '.tgmux');

/** `tgmux.service` for the default home, else a per-home name so several instances can coexist. */
export function unitName(home = paths.home): string {
  if (path.resolve(home) === DEFAULT_HOME) return 'tgmux.service';
  return `tgmux-${crypto.createHash('sha1').update(path.resolve(home)).digest('hex').slice(0, 8)}.service`;
}

export function unitPath(): string {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'systemd', 'user', unitName());
}

export function systemdUserAvailable(): boolean {
  if (process.env.TGMUX_NO_SYSTEMD) return false;
  return spawnSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore', timeout: 5000 }).status === 0;
}

function systemctl(...args: string[]) {
  return spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout: 30_000 });
}

/** Installed unit that systemd can actually drive. */
export function managedBySystemd(): boolean {
  return fs.existsSync(unitPath()) && systemdUserAvailable();
}

/** Does stopping the unit also kill the sessions (units written before KillMode=process)? */
export function unitKillsSessions(killMode = (systemctl('show', unitName(), '-p', 'KillMode', '--value').stdout || '').trim()): boolean {
  return killMode === 'control-group' || killMode === 'mixed';
}

function systemdState(): string {
  const r = systemctl('is-active', unitName());
  return (r.stdout || '').trim() || 'unknown';
}

export interface UnitOpts {
  node: string;
  cli: string;
  home: string;
  sock?: string;
  pathEnv: string;
  log: string;
}

const sdQuote = (s: string) => (/[\s"\\]/.test(s) ? `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : s);

export function renderUnit(o: UnitOpts): string {
  const env = [`TGMUX_HOME=${o.home}`, `PATH=${o.pathEnv}`, ...(o.sock ? [`TGMUX_SOCK=${o.sock}`] : [])];
  return `[Unit]
Description=tgmux (Telegram <-> AI coding CLI bridge)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${env.map((e) => `Environment=${sdQuote(e)}`).join('\n')}
# KEY=VALUE lines (HTTPS_PROXY, PATH, ...). Same file scripts/run.sh reads.
EnvironmentFile=-${o.home}/env
ExecStart=${sdQuote(o.node)} ${sdQuote(o.cli)} start
Restart=on-failure
RestartSec=10
# Stop only the daemon: the sessions' tmux server lives in this cgroup too and has to survive a restart.
KillMode=process
StandardOutput=append:${o.log}
StandardError=append:${o.log}

[Install]
WantedBy=default.target
`;
}

// ---------------------------------------------------------------- cron

const shQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export function cronMarker(home = paths.home): string {
  return `# tgmux:${path.resolve(home)}`;
}

export function cronLine(o: { home: string; node: string; runSh: string; sock?: string }): string {
  const env = [`TGMUX_HOME=${shQuote(o.home)}`, `TGMUX_NODE=${shQuote(o.node)}`, ...(o.sock ? [`TGMUX_SOCK=${shQuote(o.sock)}`] : [])];
  return `*/5 * * * * ${env.join(' ')} ${shQuote(o.runSh)} >/dev/null 2>&1 ${cronMarker(o.home)}`;
}

/** Crontab text without our entry (other lines untouched). */
export function cronWithout(existing: string, marker: string): string {
  const lines = existing.split('\n').filter((l) => !l.trimEnd().endsWith(marker));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.length ? lines.join('\n') + '\n' : '';
}

export function cronWith(existing: string, line: string, marker: string): string {
  return cronWithout(existing, marker) + line + '\n';
}

function readCrontab(): string | undefined {
  const r = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  if (r.error) return undefined; // no crontab binary
  return r.status === 0 ? r.stdout : ''; // "no crontab for user" -> empty
}

function writeCrontab(text: string): boolean {
  return spawnSync('crontab', ['-'], { input: text, encoding: 'utf8' }).status === 0;
}

export function cronInstalled(): boolean {
  const t = readCrontab();
  return !!t && t.split('\n').some((l) => l.trimEnd().endsWith(cronMarker()));
}

// ---------------------------------------------------------------- start / stop

function rotateLog(): void {
  try {
    if (fs.statSync(logFile()).size > MAX_LOG_BYTES) fs.renameSync(logFile(), logFile() + '.1');
  } catch {}
}

function logSize(): number {
  try {
    return fs.statSync(logFile()).size;
  } catch {
    return 0;
  }
}

function readFrom(offset: number): string {
  try {
    const fd = fs.openSync(logFile(), 'r');
    try {
      const len = Math.max(0, fs.fstatSync(fd).size - offset);
      const buf = Buffer.alloc(Math.min(len, 256 * 1024));
      fs.readSync(fd, buf, 0, buf.length, offset);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** Wait until the new daemon logs that it is up, dies, or we give up. */
async function waitReady(offset: number, childPid: number | undefined, timeoutMs = 20_000): Promise<'ready' | 'died' | 'slow'> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    await sleep(300);
    const out = readFrom(offset);
    if (/telegram: polling|telegram: standby|console mode/.test(out)) return 'ready';
    if (childPid !== undefined && !isAlive(childPid)) return 'died';
    if (childPid === undefined && !daemonPid() && (systemdState() === 'failed' || /Error|error:|no bot token/.test(out))) return 'died';
  }
  return 'slow';
}

function tailText(text: string, n: number): string {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-n).join('\n');
}

export async function startDaemon(): Promise<number> {
  ensureHome();
  try {
    fs.unlinkSync(stopMarker());
  } catch {}
  const running = daemonPid();
  if (running) {
    console.log(t('cli.service.alreadyRunning', { pid: running }));
    return 0;
  }
  rotateLog();
  const offset = logSize();
  let childPid: number | undefined;
  if (managedBySystemd()) {
    const r = systemctl('start', unitName());
    if (r.status !== 0) {
      console.error(t('cli.service.systemctlFailed', { cmd: `start ${unitName()}`, error: (r.stderr || '').trim() }));
      return 1;
    }
    console.log(t('cli.service.startedSystemd', { unit: unitName() }));
  } else {
    const fd = fs.openSync(logFile(), 'a', 0o600);
    const child = spawn(process.execPath, [CLI_JS, 'start'], { detached: true, stdio: ['ignore', fd, fd], cwd: ROOT, env: process.env });
    fs.closeSync(fd);
    childPid = child.pid;
    child.unref();
    console.log(t('cli.service.startedBackground', { pid: childPid, log: logFile() }));
  }
  const res = await waitReady(offset, childPid);
  if (res === 'ready') {
    console.log(t('cli.service.connected'));
    return 0;
  }
  if (res === 'died') {
    console.error(t('cli.service.startFailed'));
    console.error(tailText(readFrom(offset), 20));
    console.error(t('cli.service.runDoctor'));
    return 1;
  }
  console.log(t('cli.service.stillStarting'));
  return 0;
}

/** Sessions with a turn running, per the daemon (undefined = daemon not reachable). */
export async function busySessions(timeoutMs = 3000): Promise<{ id: string; agent: string; busySince?: number }[] | undefined> {
  try {
    const rows: any[] = await callIpc(paths.sock, { op: 'status', host: readHostToken(paths.run) }, timeoutMs);
    return rows.filter((r) => r.busy).map((r) => ({ id: r.id, agent: r.agent, ...(r.busySince ? { busySince: r.busySince } : {}) }));
  } catch {
    return undefined;
  }
}

/**
 * Before stopping: if sessions are mid-turn, warn and wait for them (up to `waitMs`).
 * Turns of tmux sessions survive a restart anyway; this avoids cutting replies mid-stream.
 */
export async function waitIdle(o: { force?: boolean; waitMs?: number; pollMs?: number; busy?: () => Promise<{ id: string; agent: string }[] | undefined>; out?: (s: string) => void } = {}): Promise<boolean> {
  if (o.force) return true;
  const busy = o.busy ?? (() => busySessions());
  const out = o.out ?? ((s: string) => console.error(s));
  const waitMs = o.waitMs ?? 60_000;
  let rows = await busy();
  if (!rows?.length) return true;
  out(t('cli.service.waitBusy', { n: rows.length, list: rows.map((r) => `${r.id.slice(0, 8)} ${r.agent}`).join(t('cli.doctor.listSep')), seconds: Math.round(waitMs / 1000) }));
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await sleep(o.pollMs ?? 2000);
    rows = await busy();
    if (!rows?.length) return true;
  }
  out(t('cli.service.busyContinue', { n: rows.length }));
  return false;
}

export async function stopDaemon(opts: { keepMarker?: boolean; force?: boolean } = {}): Promise<number> {
  ensureHome();
  if (daemonPid() || (fs.existsSync(unitPath()) && systemdUserAvailable() && systemdState() === 'active')) await waitIdle({ force: opts.force });
  if (!opts.keepMarker) fs.writeFileSync(stopMarker(), new Date().toISOString() + '\n', { mode: 0o600 });
  const was = daemonPid();
  if (fs.existsSync(unitPath()) && systemdUserAvailable() && systemdState() === 'active') {
    const r = systemctl('stop', unitName());
    if (r.status !== 0) console.error(t('cli.service.systemctlFailed', { cmd: 'stop', error: (r.stderr || '').trim() }));
  }
  const pid = daemonPid();
  if (!pid) {
    try {
      fs.unlinkSync(paths.pid);
    } catch {}
    console.log(was ? t('cli.service.stopped', { pid: was }) : t('cli.service.notRunning')); // systemd stopped it above
    return 0;
  }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && isAlive(pid); i++) await sleep(300);
  if (isAlive(pid)) {
    console.error(t('cli.service.sigkill', { pid }));
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  try {
    if (Number(fs.readFileSync(paths.pid, 'utf8')) === pid) fs.unlinkSync(paths.pid);
  } catch {}
  console.log(t('cli.service.stopped', { pid }));
  return 0;
}

export async function restartDaemon(opts: { force?: boolean } = {}): Promise<number> {
  await stopDaemon({ keepMarker: true, force: opts.force });
  return startDaemon();
}

/** Prints daemon status. Returns true if the daemon is running. */
export function printDaemonStatus(): boolean {
  const pid = daemonPid();
  if (pid) {
    let since: string | undefined;
    try {
      since = fs.statSync(paths.pid).mtime.toLocaleString();
    } catch {}
    console.log(since ? t('cli.service.statusRunningSince', { pid, since }) : t('cli.service.statusRunning', { pid }));
  } else {
    console.log(fs.existsSync(stopMarker()) ? t('cli.service.statusStoppedByUser') : t('cli.service.statusStopped'));
  }
  console.log(t('cli.service.statusKeepAlive', { desc: keepAliveDescription() }));
  console.log(t('cli.service.statusLog', { log: logFile() }));
  return !!pid;
}

/** A systemd unit or crontab entry exists for this TGMUX_HOME. */
export function serviceInstalled(): boolean {
  return fs.existsSync(unitPath()) || cronInstalled();
}

export function keepAliveDescription(): string {
  if (fs.existsSync(unitPath())) {
    const sd = systemdUserAvailable();
    if (!sd) return t('cli.service.kaSystemdUnreachable', { unit: unitPath() });
    const enabled = (systemctl('is-enabled', unitName()).stdout || '').trim();
    return t('cli.service.kaSystemd', { unit: unitName(), enabled: enabled || 'unknown', state: systemdState() });
  }
  if (cronInstalled()) return t('cli.doctor.keepAliveCron');
  return t('cli.service.kaNone');
}

// ---------------------------------------------------------------- logs

export async function showLogs(n = 50, follow = false): Promise<number> {
  const file = logFile();
  if (!fs.existsSync(file)) {
    console.error(t('cli.service.noLog', { file }));
    if (!follow) return 1;
  }
  const size = logSize();
  // Read only the tail of large logs.
  const start = Math.max(0, size - Math.max(64 * 1024, n * 400));
  let text = readFrom(start);
  if (start > 0) text = text.slice(text.indexOf('\n') + 1);
  if (n > 0 && text) process.stdout.write(tailText(text, n) + '\n');
  if (!follow) return 0;
  let pos = size;
  for (;;) {
    await sleep(500);
    const now = logSize();
    if (now < pos) pos = 0; // rotated or truncated
    if (now > pos) {
      process.stdout.write(readFrom(pos));
      pos = now;
    }
  }
}

// ---------------------------------------------------------------- install

export interface InstallOpts {
  mode?: 'auto' | 'systemd' | 'cron';
  dryRun?: boolean;
  now?: boolean;
}

/** Drop PATH entries that do not exist (e.g. per-shell temp dirs) before baking PATH into a unit. */
export function existingPathDirs(p: string): string {
  return [...new Set(p.split(path.delimiter).filter((d) => d && fs.existsSync(d)))].join(path.delimiter) || '/usr/bin:/bin';
}

/** Variables copied into $TGMUX_HOME/env so the service sees what this shell sees. */
export const ENV_FILE_KEYS = ['PATH', 'TGMUX_PROXY', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'NO_PROXY', 'no_proxy'];

/** `KEY=value` for both systemd's EnvironmentFile and `sh` (run.sh sources it); undefined if it cannot be quoted safely. */
export function envLine(key: string, value: string): string | undefined {
  if (/[\n\r]/.test(value)) return undefined;
  if (/^[A-Za-z0-9_\/:.,@%+=~-]*$/.test(value)) return `${key}=${value}`;
  return value.includes("'") ? undefined : `${key}='${value}'`;
}

/**
 * Write $TGMUX_HOME/env (0600) with the current PATH (so the service finds node, claude, …) and
 * proxy variables. Only keys that are missing are added; existing lines are never changed.
 * Returns the keys that were added.
 */
export function ensureEnvFile(env: NodeJS.ProcessEnv = process.env, file = path.join(paths.home, 'env')): string[] {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {}
  const have = new Set(text.split('\n').map((l) => /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=/.exec(l)?.[1]).filter(Boolean));
  const add: string[] = [];
  const keys: string[] = [];
  for (const k of ENV_FILE_KEYS) {
    const v = env[k];
    if (have.has(k) || !v) continue;
    const line = envLine(k, k === 'PATH' ? existingPathDirs(v) : v);
    if (!line) continue;
    add.push(line);
    keys.push(k);
  }
  if (!add.length) {
    if (text) fs.chmodSync(file, 0o600);
    return [];
  }
  const head = text ? (text.endsWith('\n') ? text : text + '\n') : '# tgmux service environment (KEY=VALUE per line), read by systemd and scripts/run.sh\n';
  fs.writeFileSync(file, head + add.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return keys;
}

export function serviceInstall(o: InstallOpts = {}): number {
  ensureHome();
  if (!o.dryRun) {
    const added = ensureEnvFile();
    if (added.length) console.log(t('cli.service.envWritten', { file: path.join(paths.home, 'env'), keys: added.join(', ') }));
  }
  const mode = o.mode && o.mode !== 'auto' ? o.mode : systemdUserAvailable() ? 'systemd' : 'cron';
  const sock = process.env.TGMUX_SOCK;
  if (mode === 'systemd') {
    const unit = renderUnit({ node: process.execPath, cli: CLI_JS, home: paths.home, sock, pathEnv: existingPathDirs(process.env.PATH || '/usr/bin:/bin'), log: logFile() });
    if (o.dryRun) {
      console.log(`# ${unitPath()}\n${unit}`);
      return 0;
    }
    fs.mkdirSync(path.dirname(unitPath()), { recursive: true });
    fs.writeFileSync(unitPath(), unit, { mode: 0o644 });
    console.log(t('cli.service.wrote', { file: unitPath() }));
    for (const args of [['daemon-reload'], ['enable', unitName()]]) {
      const r = systemctl(...args);
      if (r.status !== 0) {
        console.error(t('cli.service.systemctlFailed', { cmd: args.join(' '), error: (r.stderr || '').trim() }));
        return 1;
      }
    }
    console.log(t('cli.service.enabled', { unit: unitName() }));
    console.log(t('cli.service.lingerTip'));
    console.log(daemonPid() ? t('cli.service.handOverToSystemd') : t('cli.service.runStart'));
    return 0;
  }
  const line = cronLine({ home: paths.home, node: process.execPath, runSh: RUN_SH, sock });
  if (o.dryRun) {
    console.log(line);
    return 0;
  }
  const existing = readCrontab();
  if (existing === undefined) {
    console.error(t('cli.service.noCron'));
    return 1;
  }
  if (!writeCrontab(cronWith(existing, line, cronMarker()))) {
    console.error(t('cli.service.crontabWriteFailed'));
    return 1;
  }
  console.log(t('cli.service.cronAdded'));
  console.log(t('cli.service.cronEnv', { file: path.join(paths.home, 'env') }));
  return 0;
}

export function serviceUninstall(o: { dryRun?: boolean } = {}): number {
  let did = false;
  if (fs.existsSync(unitPath())) {
    did = true;
    if (o.dryRun) console.log(t('cli.service.wouldRemove', { file: unitPath() }));
    else {
      if (systemdUserAvailable()) systemctl('disable', '--now', unitName());
      fs.unlinkSync(unitPath());
      if (systemdUserAvailable()) systemctl('daemon-reload');
      console.log(t('cli.service.removedUnit', { file: unitPath() }));
    }
  }
  const existing = readCrontab();
  if (existing && existing.split('\n').some((l) => l.trimEnd().endsWith(cronMarker()))) {
    did = true;
    if (o.dryRun) console.log(t('cli.service.wouldRemoveCron'));
    else if (writeCrontab(cronWithout(existing, cronMarker()))) console.log(t('cli.service.removedCron'));
    else {
      console.error(t('cli.service.crontabWriteFailed'));
      return 1;
    }
  }
  if (!did) console.log(t('cli.service.nothingInstalled'));
  return 0;
}
