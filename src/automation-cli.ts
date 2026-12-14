import fs from 'node:fs';
import path from 'node:path';
import { paths } from './config.js';
import { formatBots, type BotRow } from './bots.js';
import { callIpc } from './ipc.js';
import { formatResult, parseScheduleArgv, SCHEDULE_USAGE } from './schedule/commands.js';

/** Client side of `tgmux schedule|bots|handoff`. Inside a session the call is authenticated with TGMUX_SESSION/TGMUX_SECRET. */

function sessionAuth(): { session: string; secret: string } | undefined {
  const session = process.env.TGMUX_SESSION;
  const secret = process.env.TGMUX_SECRET;
  return session && secret ? { session, secret } : undefined;
}

export async function scheduleCmd(args: string[]): Promise<number> {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(SCHEDULE_USAGE);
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
  const res = await callIpc(paths.sock, { op: 'schedule', ...sessionAuth(), ...rest }, 120_000);
  console.log(json ? JSON.stringify(res, null, 2) : formatResult(req.action, res));
  return 0;
}

export async function botsCmd(args: string[]): Promise<number> {
  const auth = sessionAuth();
  if (!auth) {
    console.error('tgmux bots only works inside a tgmux session (TGMUX_SESSION is not set)');
    return 1;
  }
  const rows: BotRow[] = await callIpc(paths.sock, { op: 'bots', ...auth });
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
    console.error('usage: tgmux handoff <bot> <message>   (message may come from stdin)\n交接內容建議包含：目前結論、相關上下文、期望下一步、完成標準。');
    return 1;
  }
  let text = words.join(' ');
  if (!text && !process.stdin.isTTY) text = fs.readFileSync(0, 'utf8');
  if (!text.trim()) {
    console.error('nothing to hand off');
    return 1;
  }
  const r = await callIpc(paths.sock, { op: 'handoff', ...auth, bot, text }, 120_000);
  console.log(`已交接給 ${r.username ? '@' + r.username : r.bot}`);
  return 0;
}
