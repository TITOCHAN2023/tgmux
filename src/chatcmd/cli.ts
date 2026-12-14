/** `tgmux whiteboard | project | dispatch | report` (package B). Inside a session they go through the daemon's IPC. */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { callIpc } from '../ipc.js';
import { sessionAuthFromEnv } from '../turn-cred.js';
import { parseWhiteboardArgs, printWhiteboard, runWhiteboard, WHITEBOARD_USAGE } from '../whiteboard/cli.js';
import { WhiteboardError, WhiteboardStore } from '../whiteboard/store.js';

const readStdin = () => (process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8'));

export async function whiteboardCmd(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(WHITEBOARD_USAGE);
    return 0;
  }
  let req;
  try {
    req = parseWhiteboardArgs(args, readStdin);
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
  const auth = sessionAuthFromEnv(paths.run);
  try {
    // A session (even in a sandbox) asks the daemon, which knows its chat; the host uses the files.
    const out = auth ? await callIpc(paths.sock, { op: 'whiteboard', ...auth, ...req } as any) : runWhiteboard(new WhiteboardStore(path.join(paths.home, 'whiteboards')), req);
    console.log(printWhiteboard(req, out));
    return 0;
  } catch (e: any) {
    console.error(e?.message || e);
    return e instanceof WhiteboardError ? (e.code === 'cas_mismatch' ? 2 : 1) : /cas_mismatch/.test(String(e?.message)) ? 2 : 1;
  }
}

const PROJECT_USAGE = `用法（在 tgmux 會話裡）：
  tgmux project init --title <名稱> --goal <目標> [--phase <階段>] [--focus <當前推進>]
  tgmux project update [--phase ..] [--focus ..] [--progress 0-100] [--remaining 'a；b'] [--blocker ..] [--clear-blockers] [--milestone ..] [--next-milestone ..]
  tgmux project status [--json]
  tgmux project close [--milestone <成果>]
  tgmux project resume [--phase ..] [--focus ..]
  tgmux dispatch <bot> --title <標題> <任務說明>     派子任務給另一個 bot（開新話題、登記到進度卡）
  tgmux report <結果摘要> [--status completed|blocked|failed|in_progress]   子任務回報`;

function flags(args: string[], names: Record<string, string>, bools: string[] = []): { o: Record<string, any>; free: string[] } {
  const o: Record<string, any> = {};
  const free: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const k = a.startsWith('--') ? a.slice(2) : '';
    if (bools.includes(k)) o[names[k] ?? k] = true;
    else if (k && names[k] !== undefined) {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} 需要一個值`);
      o[names[k]] = v;
    } else free.push(a);
  }
  return { o, free };
}

const UPDATE_FLAGS = { title: 'title', goal: 'goal', phase: 'phase', focus: 'focus', progress: 'progress', remaining: 'remaining', blocker: 'blocker', milestone: 'milestone', 'next-milestone': 'nextMilestone', status: 'status' };

async function ipc(req: Record<string, unknown>): Promise<any> {
  const auth = sessionAuthFromEnv(paths.run);
  if (!auth) throw new Error('這個指令只能在 tgmux 會話裡使用（TGMUX_SESSION 沒有設定）');
  return callIpc(paths.sock, { ...req, ...auth } as any, 60_000);
}

export async function projectCmd(args: string[]): Promise<number> {
  const [action = 'status', ...rest] = args;
  if (action === '--help' || action === '-h' || action === 'help') {
    console.log(PROJECT_USAGE);
    return 0;
  }
  try {
    const { o } = flags(rest, UPDATE_FLAGS, ['clear-blockers', 'json']);
    if (o['clear-blockers']) o.clearBlockers = true;
    const r = await ipc({ op: 'project', action, ...o });
    if (o.json || action !== 'status') console.log(JSON.stringify(o.json ? r : { ok: true, title: r.project?.title, status: r.project?.status }, null, o.json ? 1 : 0));
    else {
      const p = r.project;
      console.log(`${p.title}（${p.status === 'closed' ? '已完成' : '進行中'}）\n目標：${p.goal}\n階段：${p.phase}${p.progress !== undefined ? ` ${p.progress}%` : ''}\n當前：${p.focus}\n阻塞：${p.blockers.join('；') || '無'}\n子任務：\n${p.tasks.map((t: any) => `  - [${t.status}] ${t.title} (${t.bot})${t.note ? `：${t.note}` : ''}`).join('\n') || '  （無）'}`);
    }
    return 0;
  } catch (e: any) {
    console.error(e?.message || e);
    console.error(PROJECT_USAGE);
    return 1;
  }
}

export async function dispatchCmd(args: string[]): Promise<number> {
  try {
    const { o, free } = flags(args, { title: 'title' });
    const [bot, ...words] = free;
    let task = words.join(' ');
    if (!task.trim()) task = readStdin();
    if (!bot || !o.title || !task.trim()) throw new Error(PROJECT_USAGE);
    const r = await ipc({ op: 'dispatch', bot, title: o.title, task });
    console.log(`已派給 ${r.bot}${r.threadId ? `（話題 ${r.threadId}）` : ''}`);
    return 0;
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}

export async function reportCmd(args: string[]): Promise<number> {
  try {
    const { o, free } = flags(args, { status: 'status' });
    let text = free.join(' ');
    if (!text.trim()) text = readStdin();
    const r = await ipc({ op: 'report', text, ...(o.status ? { status: o.status } : {}) });
    console.log(r.delivered ? '已回報（進度卡已更新，並交回派工方）' : '已記錄');
    return 0;
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}
