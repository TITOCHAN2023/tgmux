#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { ensureHome, loadConfig, loadToken, paths, secrets, writeDefaultConfig } from './config.js';
import { ConsoleTransport, readConsoleLines } from './console.js';
import { startDashboard } from './dashboard/server.js';
import { dashboardCommand } from './dashboard/cli.js';
import { callIpc, serveIpc } from './ipc.js';
import { log, warn } from './log.js';
import { Manager, UserError } from './manager.js';
import { createHistory } from './history/index.js';
import { inboundEvent, RecordingTransport } from './history/recorder.js';
import { handleHistoryIpc } from './history/cli.js';
import { historyCmd, hubCmd, secretCmd } from './security-cli.js';
import { keyOf, Store } from './store.js';
import { runTelegram } from './tg.js';
import { runDoctor } from './doctor.js';
import { formatCode, mintPairingCode } from './pairing.js';
import { printDaemonStatus, restartDaemon, serviceInstall, serviceUninstall, showLogs, startDaemon, stopDaemon, stopMarker } from './service.js';
import { runSetup } from './setup.js';
import { runAskHook } from './ask-hook.js';
import { agyHookInstalled, agyHooksPath, installAgyHook, uninstallAgyHook } from './runners/agy-hooks.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_DIR = path.join(ROOT, 'bin');

const USAGE = `tgmux — Telegram ↔ Claude Code bridge

  tgmux setup                interactive setup: bot token, default agent, workdir, pairing (--help for flags)
  tgmux pair [--ttl MIN]     mint a one-time pairing code; DM the bot "/pair <code>" to get allowed
  tgmux doctor [--offline]   check node, tmux, agent CLIs, token, Telegram reachability, permissions
  tgmux init                 create ~/.tgmux/config.json
  tgmux start                run the daemon (foreground)
  tgmux start -d             run the daemon in the background (logs: $TGMUX_HOME/logs/tgmux.log)
  tgmux stop | restart       stop / restart the background daemon
  tgmux status               daemon status, keep-alive and active sessions
  tgmux logs [-f] [-n N]     show (and follow) the daemon log
  tgmux service install [--systemd|--cron] [--dry-run]   keep the daemon alive (systemd --user, else cron)
  tgmux service uninstall
  tgmux start --console      run against this terminal instead of Telegram (for testing)
  tgmux list                 list active sessions
  tgmux attach <id-prefix>   attach to a tmux-mode session
  tgmux send [--file F]... [text]   (inside a session) push a message/file to the chat; text may come from stdin
  tgmux history [--scope session|topic|chat] [--limit N] [--since T] [--until T] [--query Q] [--json]
                             (inside a session) read earlier messages of this chat/topic
  tgmux hub serve|token ...  central history hub for several daemons (tgmux hub --help)
  tgmux secret list|set|rm   encrypted secret store (bot-token, hub-token)
  tgmux dashboard [current|rotate]  print the management web login URL / rotate its token
  tgmux agy-hook install|uninstall|status   forward Antigravity ask_question to Telegram
                             (adds/removes a "tgmux" entry in ~/.gemini/config/hooks.json)
`;

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case 'init':
      return init();
    case 'start':
      if (rest.includes('-d') || rest.includes('--daemon')) return startDaemon();
      return start(rest.includes('--console'));
    case 'stop':
      return stopDaemon();
    case 'restart':
      return restartDaemon();
    case 'logs':
      return logsCmd(rest);
    case 'setup':
      return runSetup(rest);
    case 'pair':
      return pairCmd(rest);
    case 'doctor':
      return runDoctor({ offline: rest.includes('--offline') });
    case 'service':
      return serviceCmd(rest);
    case 'send':
      return send(rest);
    case 'hook':
      return hook(rest[0]);
    case 'history':
      return historyCmd(rest);
    case 'hub':
      return hubCmd(rest);
    case 'secret':
    case 'secrets':
      return secretCmd(rest);
    case 'list':
      return list();
    case 'status':
      if (!printDaemonStatus()) return 0;
      return list().catch((e) => {
        console.error(`會話：${e?.message || e}`);
        return 1;
      });
    case 'attach':
      return attach(rest[0]);
    case 'dashboard':
      return dashboardCommand(rest);
    case 'agy-hook':
      return agyHookCmd(rest[0]);
    default:
      process.stdout.write(USAGE);
      return cmd ? 1 : 0;
  }
}

function pairCmd(args: string[]): number {
  const i = args.indexOf('--ttl');
  const minutes = i >= 0 ? Number(args[i + 1]) : 10;
  if (!(minutes > 0 && minutes <= 24 * 60)) {
    console.error('--ttl 要是 1 到 1440 之間的分鐘數');
    return 1;
  }
  const { code, expiresAt } = mintPairingCode(Date.now(), minutes * 60_000);
  console.log(`配對碼：${formatCode(code)}（${minutes} 分鐘內有效，到 ${new Date(expiresAt).toLocaleTimeString()}；只能用一次，舊的配對碼已失效）`);
  console.log(`用要加入的 Telegram 帳號私訊 bot：/pair ${formatCode(code)}`);
  console.log('第一位配對的人會成為管理者。daemon 要在執行中才收得到。');
  return 0;
}

function logsCmd(args: string[]): Promise<number> {
  let n = 50;
  const i = args.indexOf('-n');
  if (i >= 0) n = Number(args[i + 1]);
  if (!Number.isInteger(n) || n < 0) {
    console.error('usage: tgmux logs [-f] [-n N]');
    return Promise.resolve(1);
  }
  return showLogs(n, args.includes('-f') || args.includes('--follow'));
}

function serviceCmd(args: string[]): number {
  const [sub, ...flags] = args;
  const dryRun = flags.includes('--dry-run');
  if (sub === 'install') {
    const mode = flags.includes('--systemd') ? 'systemd' : flags.includes('--cron') ? 'cron' : 'auto';
    return serviceInstall({ mode, dryRun });
  }
  if (sub === 'uninstall') return serviceUninstall({ dryRun });
  console.error('usage: tgmux service install [--systemd|--cron] [--dry-run] | tgmux service uninstall [--dry-run]');
  return 1;
}

function init(): number {
  ensureHome();
  const created = writeDefaultConfig();
  console.log(created ? `created ${paths.config}` : `${paths.config} already exists`);
  console.log(`Tip: \`tgmux setup\` walks through all of this interactively.
Next:
  1. Create a bot with @BotFather, then run: tgmux setup   (or: tgmux secret set bot-token < file)
  2. Put your Telegram user id into "allowedUsers" in ${paths.config}
     (unknown: start the daemon and DM the bot; it replies with your id)
  3. tgmux start`);
  return 0;
}

async function start(consoleMode: boolean): Promise<number> {
  ensureHome();
  const cfg = loadConfig();
  const store = new Store();

  if (fs.existsSync(paths.pid)) {
    const pid = Number(fs.readFileSync(paths.pid, 'utf8'));
    if (pid && pid !== process.pid && isAlive(pid)) {
      console.error(`tgmux is already running (pid ${pid})`);
      return 1;
    }
  }
  fs.writeFileSync(paths.pid, String(process.pid), { mode: 0o600 });
  fs.rmSync(stopMarker(), { force: true });

  let manager!: Manager;
  let stop: () => Promise<void>;

  // Message history: local JSONL, optionally pushed to a central hub.
  const token = consoleMode ? undefined : loadToken();
  const bot = token ? token.split(':')[0] : 'console';
  const history = createHistory({ home: paths.home, cfg: cfg.history, hub: cfg.hub, getSecret: (n) => secrets().get(n) });
  const sessionFor = (t: { chatId: number; threadId?: number }) => store.activeFor(keyOf(t))?.id;
  let recorder: RecordingTransport | undefined;
  const wrap = (tx: import('./transport.js').Transport) =>
    history ? (recorder = new RecordingTransport(tx, { bot, sessionFor, record: (e) => history.record(e), unstableIds: consoleMode, host: cfg.history?.recordHost ? os.hostname() : undefined })) : tx;
  const recordInbound = (m: Omit<Parameters<typeof inboundEvent>[0], 'bot'>) => history?.record(inboundEvent({ ...m, bot, sessionId: sessionFor(m.target), unstableIds: consoleMode, host: cfg.history?.recordHost ? os.hostname() : undefined }));

  if (consoleMode) {
    const tx = wrap(new ConsoleTransport());
    manager = new Manager(cfg, store, tx, BIN_DIR);
    const target = { chatId: 0 };
    readConsoleLines(async (line) => {
      if (!line.startsWith('/btn')) queueMicrotask(() => recordInbound({ target, text: line, from: { first_name: 'console' } }));
      const m = line.match(/^\/([a-z_]+)\s*(.*)$/i);
      try {
        if (m && m[1] === 'btn') {
          console.log('toast:', await manager.onButton(m[2].trim()));
          return;
        }
        if (m) {
          const out = await manager.command(target, m[1].toLowerCase(), m[2]);
          if (out !== undefined) await tx.send(target, out);
          if (out !== undefined || m[1] === 'stop') return;
        }
        void manager.onMessage({ target, text: line });
      } catch (e: any) {
        console.error(e instanceof UserError ? e.message : e);
      }
    });
    await manager.restore();
    stop = () => manager.shutdown();
    log('console mode: type a message and press Enter');
  } else {
    stop = await runTelegram(cfg, token!, (tx) => (manager = new Manager(cfg, store, tx, BIN_DIR)), {
      wrapTransport: wrap,
      onInbound: recordInbound,
    });
  }

  const ipc = serveIpc(paths.sock, (req) =>
    req.op === 'history' ? handleHistoryIpc(req, { getSession: (id) => store.get(id), history, bot }) : manager.onIpc(req),
  );
  log(`ipc listening on ${paths.sock}`);

  const dashboard = await startDashboard(cfg, manager);
  if (dashboard) manager.setTermLinker((id) => dashboard.termLink(id, 'write'));

  let exiting = false;
  const shutdown = async (sig: string) => {
    if (exiting) return;
    exiting = true;
    log(`${sig}: shutting down`);
    ipc.close();
    await dashboard?.close().catch(() => {});
    await stop().catch((e) => warn('shutdown', e?.message));
    recorder?.flush();
    await history?.close().catch((e) => warn('history close', e?.message));
    try {
      if (Number(fs.readFileSync(paths.pid, 'utf8')) === process.pid) fs.unlinkSync(paths.pid);
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  return new Promise<number>(() => {}); // run forever
}

async function send(args: string[]): Promise<number> {
  const session = process.env.TGMUX_SESSION;
  const secret = process.env.TGMUX_SECRET;
  if (!session || !secret) {
    console.error('tgmux send only works inside a tgmux session (TGMUX_SESSION is not set)');
    return 1;
  }
  const files: string[] = [];
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--file' || args[i] === '-f') files.push(path.resolve(args[++i] ?? ''));
    else words.push(args[i]);
  }
  let text = words.join(' ');
  if (!text && !process.stdin.isTTY) text = fs.readFileSync(0, 'utf8');
  if (!text.trim() && !files.length) {
    console.error('nothing to send');
    return 1;
  }
  for (const f of files) if (!fs.existsSync(f)) {
    console.error(`no such file: ${f}`);
    return 1;
  }
  await callIpc(paths.sock, { op: 'send', session, secret, text, files }, 120_000);
  console.log('sent');
  return 0;
}

/** Called by Claude Code hooks in tmux mode. Never fails loudly: a broken hook must not break Claude. */
async function hook(event: string | undefined): Promise<number> {
  if (event === 'ask-claude' || event === 'ask-agy') return runAskHook(event === 'ask-claude' ? 'claude' : 'agy');
  try {
    const session = process.env.TGMUX_SESSION;
    const secret = process.env.TGMUX_SECRET;
    if (!session || !secret || !event) return 0;
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    } catch {}
    const slim = {
      session_id: payload.session_id,
      transcript_path: payload.transcript_path,
      message: payload.message,
      notification_type: payload.notification_type,
    };
    await callIpc(paths.sock, { op: 'hook', session, secret, event, payload: slim }, 5000);
  } catch {}
  return 0;
}

function agyHookCmd(sub: string | undefined): number {
  const file = agyHooksPath();
  if (sub === 'install') {
    const changed = installAgyHook(process.execPath, path.join(ROOT, 'dist', 'cli.js'));
    console.log(changed ? `已寫入 ${file} 的 "tgmux" 項目（原檔備份在 ${file}.tgmux-backup）。` : `${file} 已是最新。`);
    console.log('移除：tgmux agy-hook uninstall（只刪 "tgmux" 這一項）');
    return 0;
  }
  if (sub === 'uninstall') {
    console.log(uninstallAgyHook() ? `已從 ${file} 移除 "tgmux" 項目。` : `${file} 裡沒有 "tgmux" 項目。`);
    return 0;
  }
  if (sub === 'status' || !sub) {
    console.log(agyHookInstalled() ? `已安裝（${file}）` : `未安裝。執行 tgmux agy-hook install，Antigravity 的 ask_question 才會轉到 Telegram。`);
    return 0;
  }
  console.error('用法：tgmux agy-hook install|uninstall|status');
  return 1;
}

async function list(): Promise<number> {
  const rows: any[] = await callIpc(paths.sock, { op: 'status' });
  if (!rows.length) console.log('no active sessions');
  for (const r of rows) {
    const where = `${r.target.chatId}${r.target.threadId ? '/' + r.target.threadId : ''}`;
    console.log(`${r.id.slice(0, 8)}  ${String(r.agent).padEnd(14)}  ${r.busy ? 'busy' : r.running ? 'idle' : 'stopped'}  ${where}  ${r.cwd}${r.attach ? '  → ' + r.attach : ''}`);
  }
  return 0;
}

function attach(prefix: string | undefined): number {
  if (!prefix) {
    console.error('usage: tgmux attach <session-id-prefix>');
    return 1;
  }
  const rec = new Store().find(prefix);
  if (!rec) {
    console.error('no session with that id');
    return 1;
  }
  if (spawnSync('tmux', ['-L', 'tgmux', 'has-session', '-t', `=tgmux-${rec.id.slice(0, 8)}`]).status !== 0) {
    console.error('that session has no live tmux (headless agent, or not started yet)');
    return 1;
  }
  return spawnSync('tmux', ['-L', 'tgmux', 'attach', '-t', `tgmux-${rec.id.slice(0, 8)}`], { stdio: 'inherit' }).status ?? 1;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code !== undefined) process.exitCode = code;
  },
  (e) => {
    console.error(e?.message || e);
    process.exit(1);
  },
);
