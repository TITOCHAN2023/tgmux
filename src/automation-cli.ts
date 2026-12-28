import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';
import { formatBots, type BotRow } from './bots.js';
import { callIpc } from './ipc.js';
import { sessionAuthFromEnv } from './turn-cred.js';
import { readHostToken } from './api/tokens.js';
import { formatResult, parseScheduleArgv, scheduleUsage } from './schedule/commands.js';
import { t } from './i18n/index.js';
import { workflowClient } from './workflow/commands.js';
import { loadConfig } from './config.js';
import { workflowsDir } from './data-wiring.js';

/** Client side of `tgmux schedule|bots|handoff`. Inside a session the call is authenticated with TGMUX_SESSION/TGMUX_SECRET. */

function sessionAuth(): { session: string; secret: string; turn?: string } | undefined {
  return sessionAuthFromEnv(paths.run);
}

/** Session credentials inside a session; on the host, the host credential (src/api/tokens.ts). */
function callerAuth(): Record<string, string | undefined> {
  return sessionAuth() ?? { host: readHostToken(paths.run) };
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
  const res = await callIpc(paths.sock, { op: 'schedule', ...callerAuth(), ...rest }, 120_000);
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
    sessionAuth: () => callerAuth() as Record<string, string>,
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
