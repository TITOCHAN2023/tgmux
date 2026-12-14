import { escapeHtml } from '../render.js';
import type { SessionRec, Target } from '../store.js';
import { fmtDur, RUN_STATUS_LABEL, type WorkflowEngine, type WorkflowRun } from './engine.js';
import { listWorkflows, loadWorkflow, WorkflowError, type WorkflowListing } from './spec.js';

export const WORKFLOW_USAGE = `tgmux workflow list                                 已定義的 workflow（$TGMUX_HOME/workflows/*.json）
tgmux workflow show <name>                          顯示定義
tgmux workflow validate <file.json>                 檢查定義檔（不需要 daemon）
tgmux workflow run <name> [--param k=v]... [--input "文字"]
                   [--chat ID [--thread ID] [--bot NAME]]   (會話外使用時必填 --chat)
tgmux workflow status [<runId>] [--json]           執行狀態（預設最近一次）
tgmux workflow runs [--limit N] [--json]           執行紀錄（最近 100 次）
tgmux workflow cancel <runId>
Telegram：/workflow list、/workflow run <name> [k=v ...] [輸入文字]、/workflow status [runId]、/workflow runs、/workflow cancel <runId>`;

/** IPC payload of `tgmux workflow ...`. */
export interface WorkflowIpcReq {
  op: 'workflow';
  session?: string;
  secret?: string;
  action: 'list' | 'show' | 'run' | 'status' | 'runs' | 'cancel';
  name?: string;
  id?: string;
  params?: Record<string, string>;
  input?: string;
  limit?: number;
  /** Host mode only. */
  chatId?: number;
  threadId?: number;
  bot?: string;
}

export interface WorkflowCaller {
  rec?: SessionRec;
  userId?: number;
}

function sameChat(t: Target, rec: SessionRec): boolean {
  return t.chatId === rec.target.chatId && (t.bot ?? '') === (rec.target.bot ?? '');
}

/** Parse CLI argv after `workflow`. */
export function parseWorkflowArgv(argv: string[]): Omit<WorkflowIpcReq, 'op' | 'session' | 'secret'> & { json?: boolean; file?: string } {
  const [action, ...rest] = argv;
  const r: any = { action };
  const pos: string[] = [];
  const params: Record<string, string> = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const val = () => {
      const v = rest[++i];
      if (v === undefined) throw new WorkflowError(`${a} 需要一個值`);
      return v;
    };
    if (a === '--json') r.json = true;
    else if (a === '--param' || a === '-p') {
      const kv = val();
      const m = kv.match(/^([\w-]+)=([\s\S]*)$/);
      if (!m) throw new WorkflowError(`--param 要寫成 key=value：${kv}`);
      params[m[1]] = m[2];
    } else if (a === '--input') r.input = val();
    else if (a === '--chat' || a === '--thread' || a === '--limit') {
      const n = Number(val());
      if (!Number.isSafeInteger(n)) throw new WorkflowError(`${a} 要是整數`);
      r[a === '--chat' ? 'chatId' : a === '--thread' ? 'threadId' : 'limit'] = n;
    } else if (a === '--bot') r.bot = val();
    else if (a.startsWith('--')) throw new WorkflowError(`未知選項 ${a}\n\n${WORKFLOW_USAGE}`);
    else pos.push(a);
  }
  if (Object.keys(params).length) r.params = params;
  switch (action) {
    case 'list':
    case 'runs':
      break;
    case 'show':
    case 'run':
      if (!pos[0]) throw new WorkflowError(`用法：tgmux workflow ${action} <name>`);
      r.name = pos[0];
      if (action === 'run' && pos.length > 1 && r.input === undefined) r.input = pos.slice(1).join(' ');
      break;
    case 'status':
      if (pos[0]) r.id = pos[0];
      break;
    case 'cancel':
      if (!pos[0]) throw new WorkflowError('用法：tgmux workflow cancel <runId>');
      r.id = pos[0];
      break;
    case 'validate':
      if (!pos[0]) throw new WorkflowError('用法：tgmux workflow validate <file.json>');
      r.file = pos[0];
      break;
    default:
      throw new WorkflowError(WORKFLOW_USAGE);
  }
  return r;
}

/**
 * Daemon side of `tgmux workflow`. A session sees and starts runs only in its own chat
 * (the run goes into its chat/topic); the host user (no session) sees everything.
 */
export async function handleWorkflowIpc(req: WorkflowIpcReq, eng: WorkflowEngine, dir: string, caller: WorkflowCaller, primaryBot: string): Promise<unknown> {
  const rec = caller.rec;
  const visible = (r: WorkflowRun) => !rec || sameChat(r.target, rec);
  switch (req.action) {
    case 'list':
      return { workflows: listWorkflows(dir) };
    case 'show':
      return { workflow: loadWorkflow(dir, String(req.name ?? '')) };
    case 'run': {
      let target: Target;
      if (rec) {
        if (req.chatId !== undefined || req.bot !== undefined) throw new WorkflowError('--chat / --bot 只能在主機上（會話外）使用');
        target = { ...rec.target };
      } else {
        if (!Number.isSafeInteger(req.chatId)) throw new WorkflowError('在會話外使用時要用 --chat <聊天 ID> 指定位置');
        target = { chatId: req.chatId!, ...(req.threadId ? { threadId: req.threadId } : {}), bot: req.bot || primaryBot };
      }
      const run = await eng.start({
        name: String(req.name ?? ''),
        target,
        params: sanitizeParams(req.params),
        input: typeof req.input === 'string' ? req.input : undefined,
        startedBy: rec ? { via: 'session', sessionId: rec.id, ...(caller.userId ? { userId: caller.userId } : {}) } : { via: 'host' },
      });
      return { run };
    }
    case 'status': {
      const run = req.id ? eng.get(req.id) : eng.list(visible, 1)[0];
      if (!run || !visible(run)) throw new WorkflowError(req.id ? `找不到 run：${req.id}` : '還沒有 workflow 執行紀錄');
      return { run };
    }
    case 'runs':
      return { runs: eng.list(visible, Math.min(Math.max(req.limit ?? 20, 1), 100)) };
    case 'cancel': {
      const run = eng.get(String(req.id ?? ''));
      if (!visible(run)) throw new WorkflowError(`找不到 run：${req.id}`);
      return { run: await eng.cancel(run.id, rec ? `會話 ${rec.id.slice(0, 8)}` : '主機') };
    }
    default:
      throw new WorkflowError('unknown workflow action');
  }
}

function sanitizeParams(p: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!p || typeof p !== 'object') return out;
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) if (typeof v === 'string') out[k] = v;
  return out;
}

export function formatListing(ws: WorkflowListing[], dir: string): string {
  if (!ws.length) return `還沒有 workflow。把定義檔放在 ${dir}/<名稱>.json（格式見 README「Workflow」）。`;
  return ws
    .map((w) => (w.error ? `${w.name}  ⚠️ ${w.error}` : `${w.name}  ${w.steps} 步${w.params?.length ? `  參數：${w.params.join(', ')}` : ''}${w.description ? `\n   ${w.description}` : ''}`))
    .join('\n');
}

export function formatRun(r: WorkflowRun, detail = true): string {
  const head = `${r.id}  ${r.workflow}  ${RUN_STATUS_LABEL[r.status]}  ${new Date(r.startedAt).toISOString().slice(0, 16).replace('T', ' ')}${r.finishedAt ? `  ${fmtDur(r.finishedAt - r.startedAt)}` : ''}  ${r.target.chatId}${r.target.threadId ? '/' + r.target.threadId : ''}`;
  if (!detail) return head + (r.reason ? `\n   ${r.reason}` : '');
  const steps = r.steps.map((s) => `  ${s.status.padEnd(9)} ${s.id}${s.bot ? ` (${s.bot})` : ''}${s.startedAt && s.finishedAt ? `  ${fmtDur(s.finishedAt - s.startedAt)}` : ''}${s.error ? `  ${s.error}` : ''}${s.output ? `\n            → ${s.output.replace(/\s+/g, ' ').slice(0, 200)}` : ''}`);
  return [head, ...(Object.keys(r.params).length ? [`  參數：${Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(' ')}`] : []), ...steps, r.reason ? `  ${r.reason}` : ''].filter(Boolean).join('\n');
}

export function formatWorkflowResult(action: string, res: any, dir: string): string {
  if (action === 'list') return formatListing(res.workflows, dir);
  if (action === 'show') return JSON.stringify(res.workflow, null, 2);
  if (action === 'run') return `已開始 workflow ${res.run.workflow}（run ${res.run.id}）。狀態：tgmux workflow status ${res.run.id}`;
  if (action === 'status') return formatRun(res.run);
  if (action === 'runs') return res.runs.length ? res.runs.map((r: WorkflowRun) => formatRun(r, false)).join('\n') : '還沒有 workflow 執行紀錄。';
  if (action === 'cancel') return `已要求取消 run ${res.run.id}`;
  return 'ok';
}

/** Shell-like words; `key="a b"` stays one word with the quotes removed from the value. */
export function argWords(s: string): { word: string; end: number }[] {
  const out: { word: string; end: number }[] = [];
  const re = /([\w-]+=)(?:"([^"]*)"|'([^']*)'|「([^」]*)」|(\S*))|"([^"]*)"|'([^']*)'|「([^」]*)」|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const word = m[1] !== undefined ? m[1] + (m[2] ?? m[3] ?? m[4] ?? m[5] ?? '') : (m[6] ?? m[7] ?? m[8] ?? m[9]);
    out.push({ word, end: re.lastIndex });
  }
  return out;
}

/** `/workflow ...` in Telegram (the caller already checked the user is allowed). */
export async function telegramWorkflow(target: Target, arg: string, eng: WorkflowEngine, dir: string, userId: number): Promise<string> {
  const words = argWords(arg.trim());
  const sub = (words[0]?.word ?? 'list').toLowerCase();
  const inChat = (r: WorkflowRun) => r.target.chatId === target.chatId && (r.target.bot ?? '') === (target.bot ?? '');
  try {
    if (sub === 'list' || sub === 'ls' || sub === '列表') {
      return `<b>Workflow</b>\n<pre>${escapeHtml(formatListing(listWorkflows(dir), dir))}</pre>\n執行：/workflow run &lt;名稱&gt; [參數=值 ...] [輸入文字]`;
    }
    if (sub === 'show') {
      if (!words[1]) return '用法：/workflow show &lt;名稱&gt;';
      return `<pre>${escapeHtml(JSON.stringify(loadWorkflow(dir, words[1].word), null, 2).slice(0, 3500))}</pre>`;
    }
    if (sub === 'run' || sub === '執行' || sub === '执行') {
      if (!words[1]) return '用法：/workflow run &lt;名稱&gt; [參數=值 ...] [輸入文字]';
      const params: Record<string, string> = {};
      let i = 2;
      for (; i < words.length; i++) {
        const m = words[i].word.match(/^([\w-]+)=([\s\S]*)$/);
        if (!m) break;
        params[m[1]] = m[2];
      }
      const input = i < words.length ? arg.trim().slice(words[i - 1].end).trim() : '';
      const run = await eng.start({ name: words[1].word, target, params, input, startedBy: { via: 'telegram', userId } });
      return run.target.threadId !== target.threadId ? `已在新話題開始 workflow ${escapeHtml(run.workflow)}（run <code>${run.id}</code>）` : '';
    }
    if (sub === 'status' || sub === '狀態') {
      const run = words[1] ? eng.get(words[1].word) : eng.list(inChat, 1)[0];
      if (!run || !inChat(run)) return words[1] ? `找不到 run：${escapeHtml(words[1].word)}` : '這個聊天室還沒有 workflow 執行紀錄。';
      return `<pre>${escapeHtml(formatRun(run))}</pre>`;
    }
    if (sub === 'runs' || sub === '紀錄') {
      const runs = eng.list(inChat, 10);
      return runs.length ? `<pre>${escapeHtml(runs.map((r) => formatRun(r, false)).join('\n'))}</pre>` : '這個聊天室還沒有 workflow 執行紀錄。';
    }
    if (sub === 'cancel' || sub === '取消') {
      if (!words[1]) return '用法：/workflow cancel &lt;runId&gt;';
      const run = eng.get(words[1].word);
      if (!inChat(run)) return `找不到 run：${escapeHtml(words[1].word)}`;
      await eng.cancel(run.id, `user ${userId}`);
      return `已要求取消 run <code>${run.id}</code>（會中斷目前的步驟）`;
    }
    return escapeHtml(`看不懂：${sub}\n\n${WORKFLOW_USAGE}`);
  } catch (e: any) {
    return escapeHtml(e?.message || String(e));
  }
}
