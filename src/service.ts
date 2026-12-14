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
function managedBySystemd(): boolean {
  return fs.existsSync(unitPath()) && systemdUserAvailable();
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
    if (/telegram: polling|console mode/.test(out)) return 'ready';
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
    console.log(`tgmux 已在執行（pid ${running}）`);
    return 0;
  }
  rotateLog();
  const offset = logSize();
  let childPid: number | undefined;
  if (managedBySystemd()) {
    const r = systemctl('start', unitName());
    if (r.status !== 0) {
      console.error(`systemctl --user start ${unitName()} 失敗：${(r.stderr || '').trim()}`);
      return 1;
    }
    console.log(`已透過 systemd 啟動（${unitName()}）`);
  } else {
    const fd = fs.openSync(logFile(), 'a', 0o600);
    const child = spawn(process.execPath, [CLI_JS, 'start'], { detached: true, stdio: ['ignore', fd, fd], cwd: ROOT, env: process.env });
    fs.closeSync(fd);
    childPid = child.pid;
    child.unref();
    console.log(`已在背景啟動（pid ${childPid}），日誌：${logFile()}`);
  }
  const res = await waitReady(offset, childPid);
  if (res === 'ready') {
    console.log('✓ 已連上 Telegram');
    return 0;
  }
  if (res === 'died') {
    console.error('✗ daemon 啟動失敗，最後的日誌：');
    console.error(tailText(readFrom(offset), 20));
    console.error('可以執行 tgmux doctor 檢查設定。');
    return 1;
  }
  console.log('仍在啟動中，請用 tgmux logs -f 查看進度。');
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
  out(`有 ${rows.length} 個會話正在執行回合（${rows.map((r) => `${r.id.slice(0, 8)} ${r.agent}`).join('、')}），最多等 ${Math.round(waitMs / 1000)} 秒讓它們結束（--force 不等）…`);
  const until = Date.now() + waitMs;
  while (Date.now() < until) {
    await sleep(o.pollMs ?? 2000);
    rows = await busy();
    if (!rows?.length) return true;
  }
  out(`仍有 ${rows.length} 個會話在執行，照樣繼續（tmux 會話的回合會在重啟後接續）。`);
  return false;
}

export async function stopDaemon(opts: { keepMarker?: boolean; force?: boolean } = {}): Promise<number> {
  ensureHome();
  if (daemonPid() || (fs.existsSync(unitPath()) && systemdUserAvailable() && systemdState() === 'active')) await waitIdle({ force: opts.force });
  if (!opts.keepMarker) fs.writeFileSync(stopMarker(), new Date().toISOString() + '\n', { mode: 0o600 });
  if (fs.existsSync(unitPath()) && systemdUserAvailable() && systemdState() === 'active') {
    const r = systemctl('stop', unitName());
    if (r.status !== 0) console.error(`systemctl --user stop 失敗：${(r.stderr || '').trim()}`);
  }
  const pid = daemonPid();
  if (!pid) {
    try {
      fs.unlinkSync(paths.pid);
    } catch {}
    console.log('tgmux 沒有在執行');
    return 0;
  }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && isAlive(pid); i++) await sleep(300);
  if (isAlive(pid)) {
    console.error(`pid ${pid} 15 秒內沒有結束，改送 SIGKILL`);
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  try {
    if (Number(fs.readFileSync(paths.pid, 'utf8')) === pid) fs.unlinkSync(paths.pid);
  } catch {}
  console.log(`已停止（pid ${pid}）`);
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
    let since = '';
    try {
      since = `，啟動於 ${fs.statSync(paths.pid).mtime.toLocaleString()}`;
    } catch {}
    console.log(`daemon：執行中（pid ${pid}${since}）`);
  } else {
    console.log(`daemon：未執行${fs.existsSync(stopMarker()) ? '（已用 tgmux stop 停止，cron 不會自動拉起）' : ''}`);
  }
  console.log(`保活：${keepAliveDescription()}`);
  console.log(`日誌：${logFile()}`);
  return !!pid;
}

export function keepAliveDescription(): string {
  if (fs.existsSync(unitPath())) {
    const sd = systemdUserAvailable();
    if (!sd) return `systemd unit ${unitPath()}（但目前無法連到 systemd --user）`;
    const enabled = (systemctl('is-enabled', unitName()).stdout || '').trim();
    return `systemd --user ${unitName()}（${enabled || 'unknown'}，${systemdState()}）`;
  }
  if (cronInstalled()) return 'crontab 每 5 分鐘執行 scripts/run.sh';
  return '未安裝（tgmux service install）';
}

// ---------------------------------------------------------------- logs

export async function showLogs(n = 50, follow = false): Promise<number> {
  const file = logFile();
  if (!fs.existsSync(file)) {
    console.error(`還沒有日誌：${file}`);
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
function existingPathDirs(p: string): string {
  return [...new Set(p.split(path.delimiter).filter((d) => d && fs.existsSync(d)))].join(path.delimiter) || '/usr/bin:/bin';
}

export function serviceInstall(o: InstallOpts = {}): number {
  ensureHome();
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
    console.log(`已寫入 ${unitPath()}`);
    for (const args of [['daemon-reload'], ['enable', unitName()]]) {
      const r = systemctl(...args);
      if (r.status !== 0) {
        console.error(`systemctl --user ${args.join(' ')} 失敗：${(r.stderr || '').trim()}`);
        return 1;
      }
    }
    console.log(`✓ 已啟用 ${unitName()}（登入後自動啟動，當掉會自動重啟）`);
    console.log('提示：伺服器登出後也要繼續跑的話，執行一次 sudo loginctl enable-linger $USER');
    console.log(daemonPid() ? '目前的 daemon 不是由 systemd 啟動，執行 tgmux restart 交給 systemd 管理。' : '執行 tgmux start 啟動。');
    return 0;
  }
  const line = cronLine({ home: paths.home, node: process.execPath, runSh: RUN_SH, sock });
  if (o.dryRun) {
    console.log(line);
    return 0;
  }
  const existing = readCrontab();
  if (existing === undefined) {
    console.error('找不到 crontab 指令，也沒有 systemd --user，無法安裝保活。可以自行用 scripts/run.sh 搭配其他排程工具。');
    return 1;
  }
  if (!writeCrontab(cronWith(existing, line, cronMarker()))) {
    console.error('寫入 crontab 失敗');
    return 1;
  }
  console.log('✓ 已加入 crontab：每 5 分鐘檢查一次，沒在跑就用 scripts/run.sh 拉起');
  console.log(`cron 的環境很精簡：PATH（node、claude 等）和 HTTPS_PROXY 請寫在 ${path.join(paths.home, 'env')}（KEY=VALUE，每行一個）`);
  return 0;
}

export function serviceUninstall(o: { dryRun?: boolean } = {}): number {
  let did = false;
  if (fs.existsSync(unitPath())) {
    did = true;
    if (o.dryRun) console.log(`會移除 ${unitPath()}`);
    else {
      if (systemdUserAvailable()) systemctl('disable', '--now', unitName());
      fs.unlinkSync(unitPath());
      if (systemdUserAvailable()) systemctl('daemon-reload');
      console.log(`已移除 ${unitPath()}（daemon 也一併停止）`);
    }
  }
  const existing = readCrontab();
  if (existing && existing.split('\n').some((l) => l.trimEnd().endsWith(cronMarker()))) {
    did = true;
    if (o.dryRun) console.log('會從 crontab 移除 tgmux 那一行');
    else if (writeCrontab(cronWithout(existing, cronMarker()))) console.log('已從 crontab 移除');
    else {
      console.error('寫入 crontab 失敗');
      return 1;
    }
  }
  if (!did) console.log('沒有安裝保活服務');
  return 0;
}
