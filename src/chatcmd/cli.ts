/** `tgmux whiteboard | project | dispatch | report` (package B). Inside a session they go through the daemon's IPC. */
import fs from 'node:fs';
import path from 'node:path';
import { paths } from '../config.js';
import { t } from '../i18n/index.js';
import { callIpc } from '../ipc.js';
import { sessionAuthFromEnv } from '../turn-cred.js';
import { refuseBot } from '../host-only.js';
import { parseWhiteboardArgs, printWhiteboard, runWhiteboard, whiteboardUsage } from '../whiteboard/cli.js';
import { WhiteboardError, WhiteboardStore } from '../whiteboard/store.js';

const readStdin = () => (process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8'));

export async function whiteboardCmd(args: string[]): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(whiteboardUsage());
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
  if (!auth && refuseBot('tgmux whiteboard')) return 1;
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

function projectUsage(): string {
  return t('chat.cli.projectUsage');
}

function flags(args: string[], names: Record<string, string>, bools: string[] = []): { o: Record<string, any>; free: string[] } {
  const o: Record<string, any> = {};
  const free: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const k = a.startsWith('--') ? a.slice(2) : '';
    if (bools.includes(k)) o[names[k] ?? k] = true;
    else if (k && names[k] !== undefined) {
      const v = args[++i];
      if (v === undefined) throw new Error(t('chat.cli.needsValue', { flag: a }));
      o[names[k]] = v;
    } else free.push(a);
  }
  return { o, free };
}

const UPDATE_FLAGS = { title: 'title', goal: 'goal', phase: 'phase', focus: 'focus', progress: 'progress', remaining: 'remaining', blocker: 'blocker', milestone: 'milestone', 'next-milestone': 'nextMilestone', status: 'status' };

async function ipc(req: Record<string, unknown>): Promise<any> {
  const auth = sessionAuthFromEnv(paths.run);
  if (!auth) throw new Error(t('chat.cli.sessionOnly'));
  return callIpc(paths.sock, { ...req, ...auth } as any, 60_000);
}

export async function projectCmd(args: string[]): Promise<number> {
  const [action = 'status', ...rest] = args;
  if (action === '--help' || action === '-h' || action === 'help') {
    console.log(projectUsage());
    return 0;
  }
  try {
    const { o } = flags(rest, UPDATE_FLAGS, ['clear-blockers', 'json']);
    if (o['clear-blockers']) o.clearBlockers = true;
    const r = await ipc({ op: 'project', action, ...o });
    if (o.json || action !== 'status') console.log(JSON.stringify(o.json ? r : { ok: true, title: r.project?.title, status: r.project?.status }, null, o.json ? 1 : 0));
    else {
      const p = r.project;
      console.log(
        t('chat.cli.projectStatus', {
          title: p.title,
          state: p.status === 'closed' ? t('chat.cli.closed') : t('chat.cli.active'),
          goal: p.goal,
          phase: p.phase,
          progress: p.progress !== undefined ? ` ${p.progress}%` : '',
          focus: p.focus,
          blockers: p.blockers.join(t('chat.cli.sep')) || t('chat.cli.none'),
          tasks: p.tasks.map((x: any) => `  - [${x.status}] ${x.title} (${x.bot})${x.note ? t('chat.cli.taskNote', { note: x.note }) : ''}`).join('\n') || t('chat.cli.noTasks'),
        }),
      );
    }
    return 0;
  } catch (e: any) {
    console.error(e?.message || e);
    console.error(projectUsage());
    return 1;
  }
}

export async function dispatchCmd(args: string[]): Promise<number> {
  try {
    const { o, free } = flags(args, { title: 'title' });
    const [bot, ...words] = free;
    let task = words.join(' ');
    if (!task.trim()) task = readStdin();
    if (!bot || !o.title || !task.trim()) throw new Error(projectUsage());
    const r = await ipc({ op: 'dispatch', bot, title: o.title, task });
    console.log(t('chat.cli.dispatched', { bot: r.bot, topic: r.threadId ? t('chat.cli.topic', { id: r.threadId }) : '' }));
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
    console.log(r.delivered ? t('chat.cli.reported') : t('chat.cli.recorded'));
    return 0;
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
}
