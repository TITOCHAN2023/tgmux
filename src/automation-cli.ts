import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';
import { formatBots, type BotRow } from './bots.js';
import { formatEvents, parseHistoryArgs } from './history/cli.js';
import { callIpc } from './ipc.js';
import type { PeerKind, PeerRow, PeerView } from './peers/service.js';
import { sessionAuthFromEnv } from './turn-cred.js';
import { readHostToken } from './api/tokens.js';
import { formatResult, parseScheduleArgv, scheduleUsage } from './schedule/commands.js';
import { t } from './i18n/index.js';
import { startedByBot } from './host-only.js';
import { workflowClient } from './workflow/commands.js';
import { loadConfig } from './config.js';
import { workflowsDir } from './data-wiring.js';

/** Client side of `tgmux schedule|bots|handoff`. Inside a session the call is authenticated with TGMUX_SESSION/TGMUX_SECRET. */

function sessionAuth(): { session: string; secret: string; turn?: string } | undefined {
  return sessionAuthFromEnv(paths.run);
}

/** Session credentials inside a session; on the host, the host credential (src/api/tokens.ts). */
function callerAuth(cmd: string): Record<string, string | undefined> {
  const auth = sessionAuth();
  // A session that dropped its own credential does not become the host.
  if (!auth && startedByBot()) throw new Error(t('cli.hostOnly.bot', { cmd }));
  return auth ?? { host: readHostToken(paths.run) };
}

export async function scheduleCmd(args: string[]): Promise<number> {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(scheduleUsage());
    return args.length ? 0 : 1;
  }
  let req: ReturnType<typeof parseScheduleArgv> & { json?: boolean };
  try {
    req = parseScheduleArgv(args, (f) => fs.readFileSync(path.resolve(f), 'utf8'));
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
  const { json, ...rest } = req;
  const res = await callIpc(paths.sock, { op: 'schedule', ...callerAuth('tgmux schedule'), ...rest }, 120_000);
  console.log(json ? JSON.stringify(res, null, 2) : formatResult(req.action, res));
  return 0;
}

export async function botsCmd(args: string[]): Promise<number> {
  const auth = sessionAuth();
  if (!auth) {
    console.error('tgmux bots only works inside a tgmux session (TGMUX_SESSION is not set)');
    return 1;
  }
  const rows: BotRow[] = await callIpc(paths.sock, { op: 'bots', ...auth, ...(args.includes('--local') ? { remote: false } : {}) });
  console.log(args.includes('--json') ? JSON.stringify(rows, null, 2) : formatBots(rows));
  return 0;
}

export async function handoffCmd(args: string[]): Promise<number> {
  const auth = sessionAuth();
  if (!auth) {
    console.error('tgmux handoff only works inside a tgmux session (TGMUX_SESSION is not set)');
    return 1;
  }
  const [bot, ...words] = args;
  if (!bot || bot.startsWith('-')) {
    console.error(t('automation.handoff.usage'));
    return 1;
  }
  let text = words.join(' ');
  if (!text && !process.stdin.isTTY) text = fs.readFileSync(0, 'utf8');
  if (!text.trim()) {
    console.error('nothing to hand off');
    return 1;
  }
  const r = await callIpc(paths.sock, { op: 'handoff', ...auth, bot, text }, 120_000);
  console.log(t('automation.handoff.done', { bot: r.username ? '@' + r.username : r.bot }));
  return 0;
}

/** `tgmux rename <name>`: the agent names its own session. */
export async function renameCmd(args: string[]): Promise<number> {
  const auth = sessionAuth();
  if (!auth) {
    console.error('tgmux rename only works inside a tgmux session (TGMUX_SESSION is not set)');
    return 1;
  }
  const name = args.join(' ').trim();
  if (!name || name.startsWith('-')) {
    console.error("usage: tgmux rename '<short name>'");
    return 1;
  }
  const r = await callIpc(paths.sock, { op: 'rename', ...auth, name }, 30_000);
  console.log(r.title);
  return 0;
}

/** `tgmux workflow ...`: inside a session (its own chat) or on the host (needs --chat for run). */
export async function workflowCmd(args: string[]): Promise<number> {
  return workflowClient(args, {
    call: (req) => callIpc(paths.sock, req as any, 120_000),
    sessionAuth: () => callerAuth('tgmux workflow') as Record<string, string>,
    dir: () => {
      try {
        return workflowsDir(loadConfig(), paths.home);
      } catch {
        return '$TGMUX_HOME/workflows';
      }
    },
    readStdin: async () => {
      let buf = '';
      for await (const c of process.stdin) buf += c;
      return buf;
    },
  });
}

// ---------------------------------------------------------------- other sessions (src/peers/)

/** `tgmux ask` waits this long (agents' shells give up after two minutes). */
const ASK_WAIT = 90_000;

function peerAuth(cmd: string): NonNullable<ReturnType<typeof sessionAuth>> | undefined {
  const auth = sessionAuth();
  if (!auth) console.error(`tgmux ${cmd} only works inside a tgmux session (TGMUX_SESSION is not set)`);
  return auth;
}

export function formatPeers(rows: PeerRow[], now = Date.now()): string {
  if (!rows.length) return t('automation.peers.none');
  const ago = (ts: number) => {
    const m = Math.max(0, Math.round((now - ts) / 60_000));
    return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
  };
  const lines = rows.map((r) => {
    const state = r.state === 'busy' ? t('automation.peers.busy') : r.state === 'idle' ? t('automation.peers.idle') : t('automation.peers.stopped');
    return `${r.name} [${r.id.slice(0, 8)}]  ${r.agent}  ${state}  ${r.cwd}  ${t('automation.peers.last', { time: ago(r.lastActive) })}${r.about ? `\n  ${t('automation.peers.about', { text: r.about })}` : ''}`;
  });
  return [...lines, '', t('automation.peers.hint')].join('\n');
}

/** `tgmux peers [read <name>]` */
export async function peersCmd(args: string[]): Promise<number> {
  const auth = peerAuth('peers');
  if (!auth) return 1;
  if (args[0] !== 'read') {
    if (args.some((a) => a !== '--json' && a !== 'list')) {
      console.error(t('automation.peers.usage'));
      return 1;
    }
    const rows: PeerRow[] = await callIpc(paths.sock, { op: 'peers', action: 'list', ...auth });
    console.log(args.includes('--json') ? JSON.stringify(rows, null, 2) : formatPeers(rows));
    return 0;
  }
  const to = args[1];
  if (!to || to.startsWith('-')) {
    console.error(t('automation.peers.usage'));
    return 1;
  }
  const { json, limit, since, query } = parseHistoryArgs(args.slice(2));
  const list = await callIpc(paths.sock, { op: 'peers', action: 'read', ...auth, to, limit: limit ?? 20, since, query });
  console.log(json ? JSON.stringify(list, null, 2) : formatEvents(list));
  return 0;
}

/** `tgmux ask <name> <question>` / `tgmux ask --wait <id>` / `tgmux assign <name> <task>` */
export async function peerRequestCmd(kind: PeerKind, args: string[]): Promise<number> {
  const auth = peerAuth(kind === 'ask' ? 'ask' : 'assign');
  if (!auth) return 1;
  const usage = () => (console.error(t(kind === 'ask' ? 'automation.peers.askUsage' : 'automation.peers.assignUsage')), 1);
  const resume = kind === 'ask' && args[0] === '--wait';
  const [to, ...words] = resume ? args.slice(1) : args;
  if (!to || to.startsWith('-')) return usage();
  let v: PeerView;
  if (resume) v = await callIpc(paths.sock, { op: 'peers', action: 'result', ...auth, id: to });
  else {
    let text = words.join(' ');
    if (!text && !process.stdin.isTTY) text = fs.readFileSync(0, 'utf8');
    if (!text.trim()) return usage();
    v = await callIpc(paths.sock, { op: 'peers', action: kind, ...auth, to, text }, 60_000);
  }
  if (kind === 'task') {
    console.log(t('automation.peers.assigned', { name: v.to, id: v.id }));
    return 0;
  }
  for (const end = Date.now() + ASK_WAIT; (v.state === 'queued' || v.state === 'running') && Date.now() < end; ) {
    await new Promise((r) => setTimeout(r, 1500));
    // The daemon may be restarting: the answer is not lost, it arrives as a message then.
    v = await callIpc(paths.sock, { op: 'peers', action: 'result', ...auth, id: v.id }).catch(() => v);
  }
  if (v.state === 'failed') {
    console.error(v.error);
    return 1;
  }
  if (v.state === 'done') console.log(`${t('automation.peers.answered', { name: v.to })}\n\n${v.answer}`);
  else console.log(v.nested ? t('automation.peers.pendingNested', { name: v.to, id: v.id }) : t('automation.peers.pending', { name: v.to, id: v.id }));
  return 0;
}
