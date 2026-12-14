import { escapeHtml } from '../render.js';
import type { SessionRec, Target } from '../store.js';
import { CALENDAR_EXAMPLE } from './calendar.js';
import type { RunRecord } from './runs.js';
import { fmtTime, formatList, ScheduleError, type ExtraInput, type Scheduler, type ScheduleView } from './scheduler.js';
import { SPEC_EXAMPLES, splitSpecPrompt } from './spec.js';

export const SCHEDULE_USAGE = `tgmux schedule add "<時間>" "<prompt>" [--name N] [--silent] [--top-level]
                   [--until-done [--deadline T] [--retry-every 6h]]
                   [--workdays | --calendar NAME]        只在工作日執行（日曆檔見 tgmux schedule calendars）
                   [--if '<bash 指令>' [--if-timeout 30s]]  前置條件：exit 0 才執行
                   [--new-topic]                         每次開新話題（Forum 群組；不支援時退回原位置）
                   [--agent ID] [--model M]              這個任務新開會話時用的 agent / 模型
                   [--notify-failures N]                 連續失敗 N 次通知建立者（預設 3，0 = 不通知）
                   [--chat ID [--thread ID] [--bot NAME] [--creator USER_ID]]   (會話外使用時必填 --chat)
tgmux schedule add --on-message '<正規表示式>' "<prompt>" [--from-bot NAME] [--max-per-hour 6] [--debounce 30s]
                   訊息觸發：聊天室／話題裡符合的訊息觸發任務（也可以和時間一起用）
tgmux schedule list [--all] [--json]
tgmux schedule update <id> [--schedule "<時間>"] [--prompt "…" | --prompt-file F] [--name N] [--silent|--no-silent]
                   [--deadline T|--no-deadline] [--workdays|--calendar NAME|--no-workdays] [--if '…'|--no-if] [--if-timeout T]
                   [--new-topic|--no-new-topic] [--agent ID|--no-agent] [--model M|--no-model] [--notify-failures N]
                   [--on-message RE [--from-bot NAME] [--max-per-hour N] [--debounce T] | --no-on-message]
tgmux schedule pause|resume|remove|run <id>
tgmux schedule runs <id> [--limit N] [--json]           最近的執行紀錄（每個任務保留 50 筆）
tgmux schedule preview "<時間>" [--workdays|--calendar NAME]   預覽接下來 5 次執行時間
tgmux schedule calendars                                工作日曆檔的位置、格式和目前的日曆
tgmux schedule done <id|self> [--note "結果說明"]      (--until-done 任務做完時標記)

${SPEC_EXAMPLES}`;

/** IPC payload of `tgmux schedule ...`. */
export interface ScheduleIpcReq {
  op: 'schedule';
  session?: string;
  secret?: string;
  action: 'add' | 'list' | 'update' | 'remove' | 'pause' | 'resume' | 'run' | 'done' | 'runs' | 'preview' | 'calendars';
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
  limit?: number;
  /** Host mode only (no session): where to deliver. */
  chatId?: number;
  threadId?: number;
  bot?: string;
  // ---- extras
  workdays?: boolean | string | null;
  precondition?: string | null;
  ifTimeout?: string;
  newTopic?: boolean;
  agent?: string | null;
  model?: string | null;
  notifyAfter?: number;
  onMessage?: string | null;
  fromBot?: string;
  maxPerHour?: number;
  debounce?: string;
  /** Host mode only: Telegram user id recorded as the creator. */
  creatorId?: number;
}

type Req = Partial<Omit<ScheduleIpcReq, 'op' | 'session' | 'secret'>> & { json?: boolean };

/**
 * Options shared by the CLI and `/schedule` in Telegram. `v` = takes a value; `set` = the
 * value stored when the flag has none.
 */
const FLAGS: Record<string, { key: keyof Req; v?: 'str' | 'int'; set?: unknown }> = {
  '--name': { key: 'name', v: 'str' },
  '--silent': { key: 'silent', set: true },
  '--no-silent': { key: 'silent', set: false },
  '--top-level': { key: 'topLevel', set: true },
  '--until-done': { key: 'untilDone', set: true },
  '--deadline': { key: 'deadline', v: 'str' },
  '--no-deadline': { key: 'deadline', set: null },
  '--retry-every': { key: 'retryEvery', v: 'str' },
  '--note': { key: 'note', v: 'str' },
  '--schedule': { key: 'spec', v: 'str' },
  '--prompt': { key: 'prompt', v: 'str' },
  '--all': { key: 'all', set: true },
  '--json': { key: 'json', set: true },
  '--limit': { key: 'limit', v: 'int' },
  '--chat': { key: 'chatId', v: 'int' },
  '--chat-id': { key: 'chatId', v: 'int' },
  '--thread': { key: 'threadId', v: 'int' },
  '--topic-id': { key: 'threadId', v: 'int' },
  '--bot': { key: 'bot', v: 'str' },
  '--workdays': { key: 'workdays', set: true },
  '--calendar': { key: 'workdays', v: 'str' },
  '--no-workdays': { key: 'workdays', set: null },
  '--if': { key: 'precondition', v: 'str' },
  '--no-if': { key: 'precondition', set: null },
  '--if-timeout': { key: 'ifTimeout', v: 'str' },
  '--new-topic': { key: 'newTopic', set: true },
  '--no-new-topic': { key: 'newTopic', set: false },
  '--agent': { key: 'agent', v: 'str' },
  '--no-agent': { key: 'agent', set: null },
  '--model': { key: 'model', v: 'str' },
  '--no-model': { key: 'model', set: null },
  '--notify-failures': { key: 'notifyAfter', v: 'int' },
  '--on-message': { key: 'onMessage', v: 'str' },
  '--no-on-message': { key: 'onMessage', set: null },
  '--from-bot': { key: 'fromBot', v: 'str' },
  '--max-per-hour': { key: 'maxPerHour', v: 'int' },
  '--debounce': { key: 'debounce', v: 'str' },
  '--creator': { key: 'creatorId', v: 'int' },
};

function setFlag(r: any, flag: string, next: () => string | undefined): void {
  const f = FLAGS[flag];
  if (!f) throw new ScheduleError(`未知選項 ${flag}\n\n${SCHEDULE_USAGE}`);
  if (!f.v) {
    r[f.key] = f.set;
    return;
  }
  const v = next();
  if (v === undefined) throw new ScheduleError(`${flag} 需要一個值`);
  if (f.v === 'int') {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new ScheduleError(`${flag} 要是整數`);
    r[f.key] = n;
  } else r[f.key] = v;
}

const ACTIONS = ['add', 'list', 'ls', 'update', 'remove', 'rm', 'delete', 'pause', 'resume', 'run', 'done', 'runs', 'log', 'logs', 'preview', 'calendars'];

/** Parse CLI argv (after `schedule`) into an IPC request. */
export function parseScheduleArgv(argv: string[], readFile: (f: string) => string): Req & Pick<ScheduleIpcReq, 'action'> {
  const [action, ...rest] = argv;
  if (!action || !ACTIONS.includes(action)) throw new ScheduleError(SCHEDULE_USAGE);
  const alias: Record<string, ScheduleIpcReq['action']> = { ls: 'list', rm: 'remove', delete: 'remove', log: 'runs', logs: 'runs' };
  const r: any = { action: alias[action] ?? action };
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--prompt-file') {
      const f = rest[++i];
      if (f === undefined) throw new ScheduleError(`${a} 需要一個值`);
      r.prompt = readFile(f);
    } else if (a.startsWith('--')) setFlag(r, a, () => rest[++i]);
    else pos.push(a);
  }
  if (r.action === 'add') {
    // With --on-message the time is optional: `add --on-message RE "<prompt>"`.
    if (r.onMessage && (pos.length === 1 || (pos.length === 0 && r.prompt !== undefined))) {
      r.spec = r.spec ?? '';
      r.prompt ??= pos[0];
    } else {
      if (pos.length < 2 && r.prompt === undefined) throw new ScheduleError(`用法：tgmux schedule add "<時間>" "<prompt>"\n\n${SPEC_EXAMPLES}`);
      r.spec = pos[0];
      r.prompt ??= pos.slice(1).join(' ');
    }
  } else if (r.action === 'preview') {
    r.spec = r.spec ?? pos.join(' ');
  } else if (r.action !== 'list' && r.action !== 'calendars') {
    if (!pos[0]) throw new ScheduleError(`用法：tgmux schedule ${r.action} <id>`);
    r.id = pos[0];
    if (r.action === 'done' && r.note === undefined && pos.length > 1) r.note = pos.slice(1).join(' ');
  }
  return r;
}

export interface ScheduleCaller {
  /** Authenticated session (inside an agent), or undefined for the host user over the 0600 socket. */
  rec?: SessionRec;
  /** Telegram user who started the session's current turn (recorded as the creator). */
  userId?: number;
  /** The caller's agent runs in a sandbox: it may not add host-side preconditions. */
  sandboxed?: boolean;
}

function sameChat(t: Target, rec: SessionRec): boolean {
  return t.chatId === rec.target.chatId && (t.bot ?? '') === (rec.target.bot ?? '');
}

/** Extra options of a request, for Scheduler.add/update. `existing` fills a partial --on-message update. */
function extrasOf(req: Partial<ScheduleIpcReq>, existing?: ScheduleView): ExtraInput {
  const x: ExtraInput = {};
  if (req.workdays !== undefined) x.workdays = req.workdays;
  if (req.precondition !== undefined) x.precondition = req.precondition;
  if (req.ifTimeout !== undefined) x.ifTimeout = req.ifTimeout;
  if (req.newTopic !== undefined) x.newTopic = req.newTopic;
  if (req.agent !== undefined) x.agent = req.agent;
  if (req.model !== undefined) x.model = req.model;
  if (req.notifyAfter !== undefined) x.notifyAfter = req.notifyAfter;
  if (req.creatorId !== undefined) x.creatorId = req.creatorId;
  const tuning = req.fromBot !== undefined || req.maxPerHour !== undefined || req.debounce !== undefined;
  if (req.onMessage === null) x.onMessage = null;
  else if (req.onMessage !== undefined || tuning) {
    const prev = existing?.onMessage;
    const pattern = req.onMessage ?? prev?.pattern;
    if (!pattern) throw new ScheduleError('--from-bot / --max-per-hour / --debounce 要和 --on-message 一起用');
    x.onMessage = {
      pattern,
      fromBot: req.fromBot ?? (req.onMessage === undefined ? prev?.fromBot : undefined),
      maxPerHour: req.maxPerHour ?? (req.onMessage === undefined ? prev?.maxPerHour : undefined),
      debounce: req.debounce ?? (req.onMessage === undefined && prev?.debounceMs !== undefined ? `${Math.round(prev.debounceMs / 1000)}s` : undefined),
    };
    if (x.onMessage.debounce === '0s') x.onMessage.debounce = '0';
  }
  return x;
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
  if (rec) {
    if (req.creatorId !== undefined) throw new ScheduleError('--creator 只能在主機上（會話外）使用；在會話裡建立時，建立者就是發訊息的人');
    if (caller.sandboxed && typeof req.precondition === 'string') throw new ScheduleError('這個會話的 agent 跑在沙箱裡，不能設定在主機上執行的 --if 前置條件');
  }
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
        createdBy: rec ? { via: 'session', sessionId: rec.id, ...(caller.userId ? { userId: caller.userId } : {}) } : { via: 'host' },
        ...extrasOf(req),
      });
      return { schedule: view(s), tz: sch.tz };
    }
    case 'update': {
      const id = own(req.id!);
      const s = sch.update(id, { spec: req.spec, prompt: req.prompt, name: req.name, silent: req.silent, deadline: req.deadline, ...extrasOf(req, view(sch.get(id)!)) });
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
    case 'runs': {
      const id = own(req.id!);
      return { schedule: view(sch.get(id)!), runs: sch.runs.list(id, Math.min(Math.max(req.limit ?? 20, 1), 50)), tz: sch.tz };
    }
    case 'preview':
      return { ...sch.preview(String(req.spec ?? ''), { workdays: req.workdays }), tz: sch.tz };
    case 'calendars':
      return { ...sch.calendars.list(), example: CALENDAR_EXAMPLE };
    default:
      throw new ScheduleError('unknown schedule action');
  }
}

const RUN_STATUS: Record<RunRecord['status'], string> = { running: '執行中', ok: '完成', error: '失敗', skipped: '跳過', interrupted: '中斷' };
const RUN_TRIGGER: Record<RunRecord['trigger'], string> = { schedule: '排程', catchup: '補跑', manual: '手動', message: '訊息觸發' };

export function formatRuns(runs: RunRecord[], tz: string): string {
  if (!runs.length) return '還沒有執行紀錄。';
  return runs
    .map((r) => {
      const dur = r.durationMs !== undefined ? `${r.durationMs < 60e3 ? `${Math.round(r.durationMs / 1000)}s` : `${Math.round(r.durationMs / 60e3)}m`}` : '';
      const where = `${r.chatId ?? ''}${r.threadId ? '/' + r.threadId : ''}`;
      return [
        `${fmtTime(r.at, tz)}  ${RUN_STATUS[r.status]}  ${RUN_TRIGGER[r.trigger]}${dur ? `  ${dur}` : ''}${where ? `  ${where}` : ''}`,
        r.reason ? `   ${r.reason}` : '',
        r.link ? `   ${r.link}` : '',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');
}

/** Human output of the CLI for one IPC result. */
export function formatResult(action: string, res: any): string {
  if (action === 'list') return formatList(res.schedules, res.tz);
  if (action === 'runs') return `${res.schedule.id}${res.schedule.name ? `「${res.schedule.name}」` : ''} 的執行紀錄（新→舊，時區 ${res.tz}）\n${formatRuns(res.runs, res.tz)}`;
  if (action === 'preview') {
    const lines = res.times.map((t: number) => `  ${fmtTime(t, res.tz)}`);
    return `${res.rule}（${res.tz}）\n${lines.length ? lines.join('\n') : '  （沒有接下來的執行時間）'}${res.skipped ? `\n  已略過 ${res.skipped} 個非工作日` : ''}${res.note ? `\n  ${res.note}` : ''}`;
  }
  if (action === 'calendars') {
    return [
      `日曆檔：${res.file}${res.exists ? '' : '（不存在；--workdays 會只按週一到週五判斷）'}`,
      res.names.length ? `日曆：${res.names.join(', ')}` : '',
      ...res.errors.map((e: string) => `問題：${e}`),
      '',
      '格式（tgmux 不內建任何國家的假日資料，請自行維護）：',
      res.example,
    ]
      .filter((l, i) => l || i > 0)
      .join('\n');
  }
  const v: ScheduleView = res.schedule;
  const next = v.nextRun ? fmtTime(v.nextRun, res.tz) : '—';
  switch (action) {
    case 'add':
      return `已建立定時任務 ${v.id}（${v.rule}）\n下次執行：${next}（${res.tz}）${v.onMessage ? `\n訊息觸發：/${v.onMessage.pattern}/i${v.onMessage.fromBot ? `，只看 ${v.onMessage.fromBot}` : ''}` : ''}`;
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
  update: 'update', edit: 'update', 修改: 'update', 編輯: 'update',
  runs: 'runs', log: 'runs', 紀錄: 'runs', 記錄: 'runs', 日誌: 'runs',
  calendars: 'calendars', 日曆: 'calendars',
};

/** Shell-like words: quotes ("…", '…', 「…」) group, backslash-free. */
export function shellWords(s: string): { word: string; end: number }[] {
  const out: { word: string; end: number }[] = [];
  const re = /"([^"]*)"|'([^']*)'|「([^」]*)」|“([^”]*)”|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push({ word: m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5], end: re.lastIndex });
  return out;
}

/** Leading `--flag [value]` words of `text`; returns the request fields and the rest of the text. */
export function takeFlags(text: string): { req: Req; rest: string } {
  const req: any = {};
  const words = shellWords(text);
  let i = 0;
  let end = 0;
  while (i < words.length && /^--[a-z]/.test(words[i].word)) {
    const flag = words[i].word;
    setFlag(req, flag, () => {
      i++;
      return words[i]?.word;
    });
    end = words[i]?.end ?? text.length;
    i++;
  }
  return { req, rest: text.slice(end).trim() };
}

export interface TelegramScheduleEnv {
  /** The agent of this chat runs sandboxed: refuse host-side preconditions. */
  sandboxed?: (t: Target) => boolean;
}

/**
 * `/schedule` in Telegram (the caller already checked the user is allowed).
 * `/schedule` or `/schedule list`, `/schedule remove|pause|resume|run|done|runs <id>`,
 * `/schedule update <id> --flags…`, otherwise `/schedule <時間> [靜默] [新話題] [--flags…] <prompt>`
 * or `/schedule --on-message '<re>' <prompt>`.
 */
export async function telegramSchedule(target: Target, arg: string, sch: Scheduler, userId?: number, env: TelegramScheduleEnv = {}): Promise<string> {
  const text = arg.trim();
  const [first, second, ...more] = text.split(/\s+/);
  const inChat = () => sch.all().filter((s) => s.target.chatId === target.chatId && (s.target.bot ?? '') === (target.bot ?? ''));
  const action = text ? TG_ALIASES[first.toLowerCase()] : 'list';
  const guard = (r: Req) => {
    if (r.creatorId !== undefined || r.chatId !== undefined || r.threadId !== undefined || r.bot !== undefined) throw new ScheduleError('--creator / --chat / --thread / --bot 只能在主機上用');
    if (typeof r.precondition === 'string' && env.sandboxed?.(target)) throw new ScheduleError('這個聊天的 agent 跑在沙箱裡，不能設定在主機上執行的 --if 前置條件');
  };
  try {
    if (action === 'list') {
      const views = inChat().filter((s) => s.state === 'active').map((s) => sch.view(s));
      const body = formatList(views, sch.tz);
      return `<b>定時任務</b>（時區 ${escapeHtml(sch.tz)}）\n<pre>${escapeHtml(body)}</pre>\n新增：/schedule &lt;時間&gt; &lt;內容&gt;，例如 <code>/schedule 每天9:00 整理昨天的 issue</code>\n選項：--workdays、--if '指令'、--new-topic、--agent、--model、--on-message '規則'（/help schedule 見 tgmux schedule --help）`;
    }
    if (action === 'calendars') return `<pre>${escapeHtml(formatResult('calendars', { ...sch.calendars.list(), example: CALENDAR_EXAMPLE }))}</pre>`;
    if (action) {
      if (!second) return `用法：/schedule ${escapeHtml(first)} &lt;任務 ID&gt;`;
      const s = sch.resolve(second);
      if (!inChat().includes(s)) return `找不到任務：${escapeHtml(second)}`;
      const res: any = { tz: sch.tz, schedule: sch.view(s) };
      if (action === 'runs') return `<pre>${escapeHtml(formatResult('runs', { ...res, runs: sch.runs.list(s.id, 15) }))}</pre>`;
      if (action === 'update') {
        const restText = text.slice(text.indexOf(second) + second.length);
        const { req, rest } = takeFlags(restText);
        if (rest) return escapeHtml(`看不懂：${rest}\n用法：/schedule update ${s.id} --schedule "每天9:00" --prompt "…" --workdays --if '…' --new-topic …`);
        guard(req);
        sch.update(s.id, { spec: req.spec, prompt: req.prompt, name: req.name, silent: req.silent, deadline: req.deadline, ...extrasOf(req, sch.view(s)) });
        res.schedule = sch.view(s);
        return escapeHtml(formatResult('update', res));
      }
      if (action === 'remove') sch.remove(s.id);
      else if (action === 'pause') sch.pause(s.id);
      else if (action === 'resume') sch.resume(s.id);
      else if (action === 'run') await sch.runNow(s.id);
      else if (action === 'done') sch.done(s.id, more.join(' '));
      res.schedule = sch.view(s);
      return escapeHtml(formatResult(action, res));
    }
    let spec = '';
    let prompt: string;
    if (text.startsWith('--')) prompt = text; // `/schedule --on-message '…' <prompt>`: no time
    else ({ spec, prompt } = splitSpecPrompt(text, Date.now(), sch.tz));
    let silent = false;
    let newTopic = false;
    let opts: Req = {};
    for (let changed = true; changed; ) {
      changed = false;
      const kw = prompt.match(/^(靜默|静默|silent|新話題|新话题)\s+/i);
      if (kw) {
        if (/新/.test(kw[1])) newTopic = true;
        else silent = true;
        prompt = prompt.slice(kw[0].length);
        changed = true;
      }
      if (prompt.startsWith('--')) {
        const t = takeFlags(prompt);
        opts = { ...opts, ...t.req };
        changed = t.rest !== prompt;
        prompt = t.rest;
      }
    }
    if (!spec && !opts.onMessage) return escapeHtml(`缺少時間。例如 /schedule 每天9:00 整理 issue，或 /schedule --on-message '部署失敗' 查原因\n\n${SPEC_EXAMPLES}`);
    if (!prompt.trim()) return `缺少要執行的內容。例如 <code>/schedule ${escapeHtml(spec || '每天9:00')} 檢查服務狀態</code>`;
    guard(opts);
    const s = sch.add({
      target: opts.topLevel ? { chatId: target.chatId, bot: target.bot } : target,
      spec,
      prompt,
      name: opts.name,
      silent: silent || opts.silent,
      untilDone: opts.untilDone,
      deadline: opts.deadline ?? undefined,
      retryEvery: opts.retryEvery,
      createdBy: { via: 'telegram', userId },
      ...extrasOf({ ...opts, ...(newTopic ? { newTopic: true } : {}) }),
    });
    return escapeHtml(formatResult('add', { schedule: sch.view(s), tz: sch.tz })) + `\n管理：/schedule list、/schedule runs ${s.id}、/schedule remove ${s.id}`;
  } catch (e: any) {
    return escapeHtml(e?.message || String(e));
  }
}
