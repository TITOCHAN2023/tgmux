import { escapeHtml } from '../render.js';
import type { SessionRec, Target } from '../store.js';
import { fmtTime, formatList, ScheduleError, type Scheduler, type ScheduleView } from './scheduler.js';
import { SPEC_EXAMPLES, splitSpecPrompt } from './spec.js';

export const SCHEDULE_USAGE = `tgmux schedule add "<時間>" "<prompt>" [--name N] [--silent] [--top-level]
                   [--until-done [--deadline T] [--retry-every 6h]]
                   [--chat ID [--thread ID] [--bot NAME]]   (會話外使用時必填 --chat)
tgmux schedule list [--all] [--json]
tgmux schedule update <id> [--schedule "<時間>"] [--prompt "…" | --prompt-file F] [--name N] [--silent|--no-silent] [--deadline T|--no-deadline]
tgmux schedule pause|resume|remove|run <id>
tgmux schedule done <id|self> [--note "結果說明"]      (--until-done 任務做完時標記)

${SPEC_EXAMPLES}`;

/** IPC payload of `tgmux schedule ...`. */
export interface ScheduleIpcReq {
  op: 'schedule';
  session?: string;
  secret?: string;
  action: 'add' | 'list' | 'update' | 'remove' | 'pause' | 'resume' | 'run' | 'done';
  id?: string;
  spec?: string;
  prompt?: string;
  name?: string;
  silent?: boolean;
  topLevel?: boolean;
  untilDone?: boolean;
  deadline?: string | null;
  retryEvery?: string;
  note?: string;
  all?: boolean;
  /** Host mode only (no session): where to deliver. */
  chatId?: number;
  threadId?: number;
  bot?: string;
}

/** Parse CLI argv (after `schedule`) into an IPC request. */
export function parseScheduleArgv(argv: string[], readFile: (f: string) => string): Omit<ScheduleIpcReq, 'op' | 'session' | 'secret'> {
  const [action, ...rest] = argv;
  const acts = ['add', 'list', 'ls', 'update', 'remove', 'rm', 'delete', 'pause', 'resume', 'run', 'done'];
  if (!action || !acts.includes(action)) throw new ScheduleError(SCHEDULE_USAGE);
  const r: any = { action: action === 'ls' ? 'list' : action === 'rm' || action === 'delete' ? 'remove' : action };
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const val = () => {
      const v = rest[++i];
      if (v === undefined) throw new ScheduleError(`${a} 需要一個值`);
      return v;
    };
    const int = () => {
      const n = Number(val());
      if (!Number.isSafeInteger(n)) throw new ScheduleError(`${a} 要是整數`);
      return n;
    };
    switch (a) {
      case '--name': r.name = val(); break;
      case '--silent': r.silent = true; break;
      case '--no-silent': r.silent = false; break;
      case '--top-level': r.topLevel = true; break;
      case '--until-done': r.untilDone = true; break;
      case '--deadline': r.deadline = val(); break;
      case '--no-deadline': r.deadline = null; break;
      case '--retry-every': r.retryEvery = val(); break;
      case '--note': r.note = val(); break;
      case '--schedule': r.spec = val(); break;
      case '--prompt': r.prompt = val(); break;
      case '--prompt-file': r.prompt = readFile(val()); break;
      case '--all': r.all = true; break;
      case '--json': r.json = true; break;
      case '--chat': case '--chat-id': r.chatId = int(); break;
      case '--thread': case '--topic-id': r.threadId = int(); break;
      case '--bot': r.bot = val(); break;
      default:
        if (a.startsWith('--')) throw new ScheduleError(`未知選項 ${a}\n\n${SCHEDULE_USAGE}`);
        pos.push(a);
    }
  }
  if (r.action === 'add') {
    if (pos.length < 2 && r.prompt === undefined) throw new ScheduleError(`用法：tgmux schedule add "<時間>" "<prompt>"\n\n${SPEC_EXAMPLES}`);
    r.spec = pos[0];
    r.prompt ??= pos.slice(1).join(' ');
  } else if (r.action !== 'list') {
    if (!pos[0]) throw new ScheduleError(`用法：tgmux schedule ${r.action} <id>`);
    r.id = pos[0];
    if (r.action === 'done' && r.note === undefined && pos.length > 1) r.note = pos.slice(1).join(' ');
  }
  return r;
}

export interface ScheduleCaller {
  /** Authenticated session (inside an agent), or undefined for the host user over the 0600 socket. */
  rec?: SessionRec;
}

function sameChat(t: Target, rec: SessionRec): boolean {
  return t.chatId === rec.target.chatId && (t.bot ?? '') === (rec.target.bot ?? '');
}

/**
 * Daemon side of `tgmux schedule`. A session may only see and change schedules of its
 * own bot + chat; new schedules go to its own chat/topic (or the chat's main thread
 * with --top-level). The host user (no session) sees everything.
 */
export async function handleScheduleIpc(req: ScheduleIpcReq, sch: Scheduler, caller: ScheduleCaller, primaryBot: string): Promise<unknown> {
  const rec = caller.rec;
  const own = (ref: string) => {
    const s = sch.resolve(ref, rec?.id);
    if (rec && !sameChat(s.target, rec)) throw new ScheduleError(`找不到任務：${ref}`);
    return s.id;
  };
  const view = (s: Parameters<Scheduler['view']>[0]) => sch.view(s);
  switch (req.action) {
    case 'list': {
      const all = sch.all().filter((s) => (rec ? sameChat(s.target, rec) : true));
      const shown = req.all ? all : all.filter((s) => s.state === 'active');
      return { schedules: shown.map(view), tz: sch.tz };
    }
    case 'add': {
      let target: Target;
      if (rec) target = req.topLevel ? { chatId: rec.target.chatId, bot: rec.target.bot } : { ...rec.target };
      else {
        if (!Number.isSafeInteger(req.chatId)) throw new ScheduleError('在會話外使用時要用 --chat <聊天 ID> 指定位置');
        target = { chatId: req.chatId!, ...(req.threadId ? { threadId: req.threadId } : {}), bot: req.bot || primaryBot };
      }
      const s = sch.add({
        target,
        spec: String(req.spec ?? ''),
        prompt: String(req.prompt ?? ''),
        name: req.name,
        silent: req.silent,
        untilDone: req.untilDone,
        deadline: req.deadline ?? undefined,
        retryEvery: req.retryEvery,
        createdBy: rec ? { via: 'session', sessionId: rec.id } : { via: 'host' },
      });
      return { schedule: view(s), tz: sch.tz };
    }
    case 'update': {
      const s = sch.update(own(req.id!), { spec: req.spec, prompt: req.prompt, name: req.name, silent: req.silent, deadline: req.deadline });
      return { schedule: view(s), tz: sch.tz };
    }
    case 'remove':
      return { schedule: view(sch.remove(own(req.id!))), tz: sch.tz };
    case 'pause':
      return { schedule: view(sch.pause(own(req.id!))), tz: sch.tz };
    case 'resume':
      return { schedule: view(sch.resume(own(req.id!))), tz: sch.tz };
    case 'run':
      return { schedule: view(await sch.runNow(own(req.id!))), tz: sch.tz };
    case 'done':
      return { schedule: view(sch.done(own(req.id!), req.note)), tz: sch.tz };
    default:
      throw new ScheduleError('unknown schedule action');
  }
}

/** Human output of the CLI for one IPC result. */
export function formatResult(action: string, res: any): string {
  if (action === 'list') return formatList(res.schedules, res.tz);
  const v: ScheduleView = res.schedule;
  const next = v.nextRun ? fmtTime(v.nextRun, res.tz) : '—';
  switch (action) {
    case 'add':
      return `已建立定時任務 ${v.id}（${v.rule}）\n下次執行：${next}（${res.tz}）`;
    case 'update':
      return `已更新 ${v.id}（${v.rule}），下次執行：${next}`;
    case 'remove':
      return `已刪除 ${v.id}`;
    case 'pause':
      return `已暫停 ${v.id}`;
    case 'resume':
      return `已恢復 ${v.id}，下次執行：${next}`;
    case 'run':
      return `已觸發 ${v.id}${v.lastResult === 'error' ? `，但送出失敗：${v.lastError}` : ''}`;
    case 'done':
      return `已標記完成 ${v.id}`;
  }
  return 'ok';
}

const TG_ALIASES: Record<string, ScheduleIpcReq['action']> = {
  list: 'list', ls: 'list', 列表: 'list', 清單: 'list',
  remove: 'remove', rm: 'remove', delete: 'remove', 刪除: 'remove', 删除: 'remove',
  pause: 'pause', disable: 'pause', 暫停: 'pause', 暂停: 'pause', 停用: 'pause', 禁用: 'pause',
  resume: 'resume', enable: 'resume', 恢復: 'resume', 恢复: 'resume', 啟用: 'resume', 启用: 'resume',
  run: 'run', 執行: 'run', 执行: 'run',
  done: 'done', 完成: 'done',
};

/**
 * `/schedule` in Telegram (the caller already checked the user is allowed).
 * `/schedule` or `/schedule list`, `/schedule remove|pause|resume|run|done <id>`,
 * otherwise `/schedule <時間> [靜默] <prompt>`.
 */
export async function telegramSchedule(target: Target, arg: string, sch: Scheduler, userId?: number): Promise<string> {
  const text = arg.trim();
  const [first, second, ...more] = text.split(/\s+/);
  const inChat = () => sch.all().filter((s) => s.target.chatId === target.chatId && (s.target.bot ?? '') === (target.bot ?? ''));
  const action = text ? TG_ALIASES[first.toLowerCase()] : 'list';
  try {
    if (action === 'list') {
      const views = inChat().filter((s) => s.state === 'active').map((s) => sch.view(s));
      const body = formatList(views, sch.tz);
      return `<b>定時任務</b>（時區 ${escapeHtml(sch.tz)}）\n<pre>${escapeHtml(body)}</pre>\n新增：/schedule &lt;時間&gt; &lt;內容&gt;，例如 <code>/schedule 每天9:00 整理昨天的 issue</code>`;
    }
    if (action) {
      if (!second) return `用法：/schedule ${escapeHtml(first)} &lt;任務 ID&gt;`;
      const s = sch.resolve(second);
      if (!inChat().includes(s)) return `找不到任務：${escapeHtml(second)}`;
      const res = { tz: sch.tz, schedule: sch.view(s) };
      if (action === 'remove') sch.remove(s.id);
      else if (action === 'pause') sch.pause(s.id);
      else if (action === 'resume') sch.resume(s.id);
      else if (action === 'run') await sch.runNow(s.id);
      else if (action === 'done') sch.done(s.id, more.join(' '));
      res.schedule = sch.view(s);
      return escapeHtml(formatResult(action, res));
    }
    let { spec, prompt } = splitSpecPrompt(text, Date.now(), sch.tz);
    let silent = false;
    const kw = prompt.match(/^(靜默|静默|silent)\s+/i);
    if (kw) {
      silent = true;
      prompt = prompt.slice(kw[0].length);
    }
    if (!prompt.trim()) return `缺少要執行的內容。例如 <code>/schedule ${escapeHtml(spec)} 檢查服務狀態</code>`;
    const s = sch.add({ target, spec, prompt, silent, createdBy: { via: 'telegram', userId } });
    return escapeHtml(formatResult('add', { schedule: sch.view(s), tz: sch.tz })) + `\n管理：/schedule list、/schedule remove ${s.id}`;
  } catch (e: any) {
    return escapeHtml(e?.message || String(e));
  }
}
