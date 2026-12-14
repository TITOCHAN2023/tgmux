import fs from 'node:fs';
import path from 'node:path';
import { escapeHtml } from '../render.js';
import type { SessionRec, Target } from '../store.js';
import { describeDef, fmtDur, NODE_LABEL, RUN_LABEL } from './board.js';
import type { DraftService } from './draft.js';
import type { WorkflowEngine, WorkflowRun } from './engine.js';
import { defToJson, deleteWorkflow, listWorkflows, loadWorkflow, loadWorkflowRaw, NAME_RE, parseWorkflowText, saveWorkflow, WorkflowError, type WorkflowListing } from './spec.js';

export const WORKFLOW_USAGE = `tgmux workflow list                                 流程庫（$TGMUX_HOME/workflows/*.json）
tgmux workflow show <name>                          顯示定義與流程圖摘要
tgmux workflow validate <file.json>                 檢查定義檔（不需要 daemon）
tgmux workflow run <name> [--param k=v]... [--input "文字"]
                   [--chat ID [--thread ID] [--bot NAME]]   (會話外使用時必填 --chat)
tgmux workflow new "<目標>" [--chat ID ...]          即興流程：agent 釐清需求、編排草稿，使用者按鈕確認後執行
tgmux workflow draft [<draftId>] --file spec.json   (agent 用) 送出草稿定義；也可用 --stdin
tgmux workflow status [<runId>] [--json]           執行狀態（預設最近一次）
tgmux workflow runs [--limit N] [--json]           執行紀錄
tgmux workflow cancel <runId>
tgmux workflow approve|reject <runId> <node> [--option N]   人工關卡
tgmux workflow edit <runId> <node> "<修改內容>"      關卡核准前修改
tgmux workflow retry <runId> [--node ID]            重試受阻／失敗的節點（失敗的 run 會重新開始）
tgmux workflow skip <runId> <node>                  略過受阻的節點
tgmux workflow grant <runId> [--node ID]            迴圈追加 1 輪／准許回溯 +1
tgmux workflow save <runId|last|draftId> <name> [--overwrite]   把流程存到流程庫
tgmux workflow clone <name> <newName>
tgmux workflow delete <name>
Telegram：/workflow list、/workflow run <name> [k=v ...] [輸入]、/workflow new <目標>、/workflow status [runId]、/workflow runs、/workflow cancel <runId>、/workflow save <runId|last> <名稱>`;

export type WorkflowAction =
  | 'list'
  | 'show'
  | 'run'
  | 'status'
  | 'runs'
  | 'cancel'
  | 'new'
  | 'draft'
  | 'drafts'
  | 'approve'
  | 'reject'
  | 'edit'
  | 'retry'
  | 'skip'
  | 'grant'
  | 'accept'
  | 'save'
  | 'clone'
  | 'delete';

/** IPC payload of `tgmux workflow ...`. */
export interface WorkflowIpcReq {
  op: 'workflow';
  session?: string;
  secret?: string;
  action: WorkflowAction;
  name?: string;
  id?: string;
  node?: string;
  option?: number;
  text?: string;
  /** draft: the spec JSON text. */
  spec?: string;
  to?: string;
  overwrite?: boolean;
  params?: Record<string, string>;
  input?: string;
  limit?: number;
  /** Host mode only. */
  chatId?: number;
  threadId?: number;
  bot?: string;
}

export const READ_ONLY_ACTIONS = new Set<WorkflowAction>(['list', 'show', 'status', 'runs', 'drafts']);

export interface WorkflowCaller {
  rec?: SessionRec;
  userId?: number;
}

function sameChat(t: Target, rec: SessionRec): boolean {
  return t.chatId === rec.target.chatId && (t.bot ?? '') === (rec.target.bot ?? '');
}

/** Parse CLI argv after `workflow`. */
export function parseWorkflowArgv(argv: string[]): Omit<WorkflowIpcReq, 'op' | 'session' | 'secret'> & { json?: boolean; file?: string; stdin?: boolean } {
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
    else if (a === '--stdin') r.stdin = true;
    else if (a === '--overwrite') r.overwrite = true;
    else if (a === '--param' || a === '-p') {
      const kv = val();
      const m = kv.match(/^([\w-]+)=([\s\S]*)$/);
      if (!m) throw new WorkflowError(`--param 要寫成 key=value：${kv}`);
      params[m[1]] = m[2];
    } else if (a === '--input') r.input = val();
    else if (a === '--file') r.file = val();
    else if (a === '--node') r.node = val();
    else if (a === '--chat' || a === '--thread' || a === '--limit' || a === '--option') {
      const n = Number(val());
      if (!Number.isSafeInteger(n)) throw new WorkflowError(`${a} 要是整數`);
      r[a === '--chat' ? 'chatId' : a === '--thread' ? 'threadId' : a === '--limit' ? 'limit' : 'option'] = n;
    } else if (a === '--bot') r.bot = val();
    else if (a.startsWith('--')) throw new WorkflowError(`未知選項 ${a}\n\n${WORKFLOW_USAGE}`);
    else pos.push(a);
  }
  if (Object.keys(params).length) r.params = params;
  const need = (n: number, usage: string) => {
    if (pos.length < n) throw new WorkflowError(`用法：tgmux workflow ${usage}`);
  };
  switch (action) {
    case 'list':
    case 'runs':
    case 'drafts':
      break;
    case 'show':
    case 'run':
    case 'delete':
      need(1, `${action} <name>`);
      r.name = pos[0];
      if (action === 'run' && pos.length > 1 && r.input === undefined) r.input = pos.slice(1).join(' ');
      break;
    case 'status':
      if (pos[0]) r.id = pos[0];
      break;
    case 'cancel':
      need(1, 'cancel <runId>');
      r.id = pos[0];
      break;
    case 'validate':
      need(1, 'validate <file.json>');
      r.file = pos[0];
      break;
    case 'new':
      need(1, 'new "<目標>"');
      r.text = pos.join(' ');
      break;
    case 'draft':
      if (pos[0]) r.id = pos[0];
      if (!r.file && !r.stdin) throw new WorkflowError('用法：tgmux workflow draft [<draftId>] --file spec.json（或 --stdin）');
      break;
    case 'approve':
    case 'reject':
    case 'skip':
    case 'accept':
      need(2, `${action} <runId> <node>`);
      r.id = pos[0];
      r.node = pos[1];
      break;
    case 'edit':
      need(3, 'edit <runId> <node> "<修改內容>"');
      r.id = pos[0];
      r.node = pos[1];
      r.text = pos.slice(2).join(' ');
      break;
    case 'retry':
    case 'grant':
      need(1, `${action} <runId> [--node ID]`);
      r.id = pos[0];
      if (pos[1] && !r.node) r.node = pos[1];
      break;
    case 'save':
      need(2, 'save <runId|last|draftId> <name>');
      r.id = pos[0];
      r.name = pos[1];
      break;
    case 'clone':
      need(2, 'clone <name> <newName>');
      r.name = pos[0];
      r.to = pos[1];
      break;
    default:
      throw new WorkflowError(WORKFLOW_USAGE);
  }
  return r;
}

export interface WorkflowCtx {
  engine: WorkflowEngine;
  drafts: DraftService;
  dir: string;
  /** Who may change the library from Telegram (save / clone / delete). Default: everyone allowed here. */
  canWriteLibrary?: (userId: number, bot?: string) => boolean;
}

const LIBRARY_WRITES = new Set(['save', 'clone', 'delete']);

/** Save the definition a run used (or a draft's) into the library. */
export async function saveFrom(c: WorkflowCtx, ref: string, name: string, o: { overwrite?: boolean; visible?: (r: WorkflowRun) => boolean } = {}): Promise<string> {
  if (!NAME_RE.test(name)) throw new WorkflowError(`名稱只能用小寫英數、- 和 _：${name}`);
  let run: WorkflowRun | undefined;
  if (ref === 'last') run = c.engine.list(o.visible, 1)[0];
  else {
    try {
      run = c.engine.get(ref);
    } catch {
      run = undefined;
    }
  }
  if (run && o.visible && !o.visible(run)) run = undefined;
  if (!run) {
    try {
      return await c.drafts.saveDraft(ref, name, o);
    } catch (e) {
      if (ref === 'last') throw new WorkflowError('還沒有 workflow 執行紀錄');
      throw e;
    }
  }
  if (run.status === 'running') throw new WorkflowError(`run ${run.id} 還在執行；結束後再存`);
  saveWorkflow(c.dir, name, defToJson(run.def), o);
  return `已把 run ${run.id} 的流程存成「${name}」：/workflow run ${name}`;
}

/**
 * Daemon side of `tgmux workflow`. A session sees and starts runs only in its own chat
 * (the run goes into its chat/topic); the host user (no session) sees everything.
 */
export async function handleWorkflowIpc(req: WorkflowIpcReq, c: WorkflowCtx, caller: WorkflowCaller, primaryBot: string): Promise<unknown> {
  const { engine: eng, dir } = c;
  const rec = caller.rec;
  const visible = (r: WorkflowRun) => !rec || sameChat(r.target, rec);
  const by = rec ? `會話 ${rec.id.slice(0, 8)}` : '主機';
  const userId = caller.userId;
  const where = (): Target => {
    if (rec) {
      if (req.chatId !== undefined || req.bot !== undefined) throw new WorkflowError('--chat / --bot 只能在主機上（會話外）使用');
      return { ...rec.target };
    }
    if (!Number.isSafeInteger(req.chatId)) throw new WorkflowError('在會話外使用時要用 --chat <聊天 ID> 指定位置');
    return { chatId: req.chatId!, ...(req.threadId ? { threadId: req.threadId } : {}), bot: req.bot || primaryBot };
  };
  const runOf = (id: unknown) => {
    const run = eng.get(String(id ?? ''));
    if (!visible(run)) throw new WorkflowError(`找不到 run：${id}`);
    return run;
  };
  const startedBy = rec ? { via: 'session' as const, sessionId: rec.id, ...(userId ? { userId } : {}) } : { via: 'host' as const };
  // The library is the host's: a session submits drafts, it does not write definitions.
  if (rec && LIBRARY_WRITES.has(req.action)) throw new WorkflowError('流程庫只能在主機、Telegram 或管理後台修改（會話請用 tgmux workflow draft 送草稿）');
  switch (req.action) {
    case 'list':
      return { workflows: listWorkflows(dir) };
    case 'show': {
      const name = String(req.name ?? '');
      return { workflow: loadWorkflowRaw(dir, name), summary: describeDef(loadWorkflow(dir, name)) };
    }
    case 'run': {
      const run = await eng.start({ name: String(req.name ?? ''), target: where(), params: sanitizeParams(req.params), input: typeof req.input === 'string' ? req.input : undefined, startedBy });
      return { run };
    }
    case 'new': {
      const draft = await c.drafts.create({ goal: String(req.text ?? ''), target: where(), createdBy: startedBy });
      return { draft };
    }
    case 'draft': {
      const dr = req.id ? c.drafts.get(req.id) : rec ? c.drafts.latestFor(rec.target) : undefined;
      if (!dr) throw new WorkflowError('找不到進行中的草稿；指定草稿 ID：tgmux workflow draft <id> --file …');
      if (rec && !sameChat(dr.target, rec)) throw new WorkflowError(`找不到草稿：${req.id}`);
      const r = await c.drafts.submit(dr.id, String(req.spec ?? ''));
      return { draft: r.draft, summary: r.summary };
    }
    case 'drafts':
      return { drafts: c.drafts.list((d) => !rec || sameChat(d.target, rec)).slice(0, 20) };
    case 'status': {
      const run = req.id ? runOf(req.id) : eng.list(visible, 1)[0];
      if (!run) throw new WorkflowError('還沒有 workflow 執行紀錄');
      return { run };
    }
    case 'runs':
      return { runs: eng.list(visible, Math.min(Math.max(req.limit ?? 20, 1), 100)) };
    case 'cancel':
      return { run: await eng.cancel(runOf(req.id).id, by) };
    case 'approve':
      return { message: await eng.approve(runOf(req.id).id, String(req.node ?? ''), { userId, by, option: req.option }) };
    case 'reject':
      return { message: await eng.reject(runOf(req.id).id, String(req.node ?? ''), { userId, by }) };
    case 'edit':
      return { message: await eng.editGate(runOf(req.id).id, String(req.node ?? ''), String(req.text ?? ''), { userId, by }) };
    case 'retry':
      return { message: await eng.retry(runOf(req.id).id, req.node, { userId, by }) };
    case 'skip':
      return { message: await eng.skip(runOf(req.id).id, String(req.node ?? ''), { userId, by }) };
    case 'accept':
      return { message: await eng.accept(runOf(req.id).id, String(req.node ?? ''), { userId, by }) };
    case 'grant':
      return { message: await eng.grant(runOf(req.id).id, req.node, { userId, by }) };
    case 'save':
      return { message: await saveFrom(c, String(req.id ?? ''), String(req.name ?? ''), { overwrite: !!req.overwrite, visible }) };
    case 'clone': {
      const to = String(req.to ?? '');
      saveWorkflow(dir, to, loadWorkflowRaw(dir, String(req.name ?? '')));
      return { message: `已複製成「${to}」` };
    }
    case 'delete':
      deleteWorkflow(dir, String(req.name ?? ''));
      return { message: `已刪除「${req.name}」` };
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
  if (!ws.length) return `流程庫是空的。把定義檔放在 ${dir}/<名稱>.json（格式見 README「Workflow」），或用 /workflow new <目標> 讓 agent 起草。`;
  return ws
    .map((w) =>
      w.error
        ? `${w.name}  ⚠️ ${w.error}`
        : `${w.name}  ${w.nodes} 個節點${w.version === 1 ? '（v1）' : ''}${w.gates ? ` · ${w.gates} 個關卡` : ''}${w.loops ? ` · ${w.loops} 個迴圈` : ''}${w.params?.length ? `  參數：${w.params.join(', ')}` : ''}${w.description ? `\n   ${w.description}` : ''}`,
    )
    .join('\n');
}

export function formatRun(r: WorkflowRun, detail = true): string {
  const head = `${r.id}  ${r.workflow}  ${RUN_LABEL[r.status]}  ${new Date(r.startedAt).toISOString().slice(0, 16).replace('T', ' ')}${r.finishedAt ? `  ${fmtDur(r.finishedAt - r.startedAt)}` : ''}  ${r.target.chatId}${r.target.threadId ? '/' + r.target.threadId : ''}`;
  if (!detail) return head + (r.reason ? `\n   ${r.reason}` : '');
  const nodes = r.nodes.map((s) => {
    const d = s.startedAt && s.finishedAt ? `  ${fmtDur(s.finishedAt - s.startedAt)}` : '';
    const it = s.maxIterations ? `  第 ${s.iteration}/${s.maxIterations} 輪` : '';
    const why = s.status === 'blocked' ? s.block?.reason : s.error;
    const out = s.output ? `\n${s.loop ? '    ' : ''}            → ${s.output.replace(/\s+/g, ' ').slice(0, 200)}` : '';
    return `${s.loop ? '    ' : ''}  ${NODE_LABEL[s.status].padEnd(4, '　')} ${s.id}${s.bot ? ` (${s.bot})` : ''}${s.choice ? ` → ${s.choice}` : ''}${it}${d}${why ? `  ${why}` : ''}${out}`;
  });
  return [head, ...(Object.keys(r.params).length ? [`  參數：${Object.entries(r.params).map(([k, v]) => `${k}=${v}`).join(' ')}`] : []), ...nodes, r.reason ? `  ${r.reason}` : ''].filter(Boolean).join('\n');
}

export function formatWorkflowResult(action: string, res: any, dir: string): string {
  if (action === 'list') return formatListing(res.workflows, dir);
  if (action === 'show') return `${res.summary}\n\n${JSON.stringify(res.workflow, null, 2)}`;
  if (action === 'run') return `已開始 workflow ${res.run.workflow}（run ${res.run.id}）。狀態：tgmux workflow status ${res.run.id}`;
  if (action === 'new') return `已建立草稿 ${res.draft.id}；agent 會在聊天室裡釐清需求並編排流程。`;
  if (action === 'draft') return res.summary;
  if (action === 'drafts') return res.drafts.length ? res.drafts.map((d: any) => `${d.id}  ${d.status}  ${d.name ?? ''}  ${d.goal.replace(/\s+/g, ' ').slice(0, 60)}`).join('\n') : '沒有草稿。';
  if (action === 'status') return formatRun(res.run);
  if (action === 'runs') return res.runs.length ? res.runs.map((r: WorkflowRun) => formatRun(r, false)).join('\n') : '還沒有 workflow 執行紀錄。';
  if (action === 'cancel') return `已取消 run ${res.run.id}`;
  return res.message ?? 'ok';
}

/** Client side of `tgmux workflow` (validate runs locally; the rest goes to the daemon). */
export async function workflowClient(
  args: string[],
  io: { call: (req: Record<string, unknown>) => Promise<any>; sessionAuth: () => Record<string, unknown>; dir: () => string; readStdin: () => Promise<string> },
): Promise<number> {
  if (!args.length || args.includes('--help') || args.includes('-h')) {
    console.log(WORKFLOW_USAGE);
    return args.length ? 0 : 1;
  }
  let req: ReturnType<typeof parseWorkflowArgv>;
  try {
    req = parseWorkflowArgv(args);
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
  const { json, file, stdin, ...rest } = req;
  if ((rest.action as string) === 'validate') {
    const f = path.resolve(file!);
    const name = path.basename(f).replace(/\.json$/, '').toLowerCase();
    try {
      const def = parseWorkflowText(fs.readFileSync(f, 'utf8'), NAME_RE.test(name) ? name : 'workflow');
      console.log(`OK：${def.name}（v${def.version}）\n${describeDef(def)}`);
      return 0;
    } catch (e: any) {
      console.error(`${f}：${e?.message || e}`);
      return 1;
    }
  }
  if (rest.action === 'draft') {
    try {
      (rest as any).spec = stdin ? await io.readStdin() : fs.readFileSync(path.resolve(file!), 'utf8');
    } catch (e: any) {
      console.error(`讀不到定義：${e?.message || e}`);
      return 1;
    }
  }
  try {
    const res = await io.call({ op: 'workflow', ...io.sessionAuth(), ...rest });
    console.log(json ? JSON.stringify(res, null, 2) : formatWorkflowResult(rest.action, res, io.dir()));
    return 0;
  } catch (e: any) {
    console.error(e?.message || e);
    return 1;
  }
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

const SUBS = new Set(['list', 'ls', '列表', 'show', 'run', '執行', '执行', 'new', '新增', 'status', '狀態', 'runs', '紀錄', 'cancel', '取消', 'approve', 'reject', 'edit', 'retry', 'skip', 'grant', 'accept', 'save', 'clone', 'delete', 'drafts', 'help']);

/** `/workflow ...` in Telegram (the caller already checked the user is allowed). */
export async function telegramWorkflow(target: Target, arg: string, c: WorkflowCtx, userId: number): Promise<string> {
  const { engine: eng, dir } = c;
  const text = arg.trim();
  const words = argWords(text);
  let sub = (words[0]?.word ?? 'list').toLowerCase();
  // `/workflow <目標>` = `/workflow new <目標>` (botmux); a goal starting with a sub-command word needs `new`.
  if (words.length && !SUBS.has(sub)) sub = 'new:implicit';
  const inChat = (r: WorkflowRun) => r.target.chatId === target.chatId && (r.target.bot ?? '') === (target.bot ?? '');
  const w = (i: number) => words[i]?.word;
  const restFrom = (i: number) => (i < words.length ? text.slice(i ? words[i - 1].end : 0).trim() : '');
  const runOf = (id?: string) => {
    if (!id) throw new WorkflowError('要指定 runId');
    const run = eng.get(id);
    if (!inChat(run)) throw new WorkflowError(`找不到 run：${id}`);
    return run;
  };
  const o = { userId };
  try {
    if (LIBRARY_WRITES.has(sub) && c.canWriteLibrary && !c.canWriteLibrary(userId, target.bot)) return '只有管理者能修改流程庫';
    switch (sub) {
      case 'list':
      case 'ls':
      case '列表':
        return `<b>Workflow 流程庫</b>\n<pre>${escapeHtml(formatListing(listWorkflows(dir), dir))}</pre>\n執行：/workflow run &lt;名稱&gt; [參數=值 ...] [輸入文字]\n即興：/workflow new &lt;目標&gt;`;
      case 'help':
        return escapeHtml(WORKFLOW_USAGE);
      case 'show': {
        if (!w(1)) return '用法：/workflow show &lt;名稱&gt;';
        const def = loadWorkflow(dir, w(1)!);
        return `<b>${escapeHtml(def.name)}</b>\n<pre>${escapeHtml(describeDef(def).slice(0, 3500))}</pre>`;
      }
      case 'run':
      case '執行':
      case '执行': {
        if (!w(1)) return '用法：/workflow run &lt;名稱&gt; [參數=值 ...] [輸入文字]';
        const params: Record<string, string> = {};
        let i = 2;
        for (; i < words.length; i++) {
          const m = words[i].word.match(/^([\w-]+)=([\s\S]*)$/);
          if (!m) break;
          params[m[1]] = m[2];
        }
        const input = restFrom(i);
        const run = await eng.start({ name: w(1)!, target, params, input, startedBy: { via: 'telegram', userId } });
        return run.target.threadId !== target.threadId ? `已在新話題開始 workflow ${escapeHtml(run.workflow)}（run <code>${run.id}</code>）` : '';
      }
      case 'new':
      case '新增':
      case 'new:implicit': {
        const goal = sub === 'new:implicit' ? text : restFrom(1);
        if (!goal) return '用法：/workflow new &lt;目標&gt;（例如：/workflow new 調研三家競品的定價，整理成對比表）';
        await c.drafts.create({ goal, target, createdBy: { via: 'telegram', userId } });
        return '';
      }
      case 'drafts': {
        const ds = c.drafts.list((d) => d.target.chatId === target.chatId).slice(0, 10);
        return ds.length ? `<pre>${escapeHtml(ds.map((d) => `${d.id}  ${d.status}  ${d.name ?? ''}  ${d.goal.replace(/\s+/g, ' ').slice(0, 50)}`).join('\n'))}</pre>` : '這個聊天室沒有草稿。';
      }
      case 'status':
      case '狀態': {
        const run = w(1) ? runOf(w(1)) : eng.list(inChat, 1)[0];
        if (!run) return '這個聊天室還沒有 workflow 執行紀錄。';
        return `<pre>${escapeHtml(formatRun(run).slice(0, 3800))}</pre>`;
      }
      case 'runs':
      case '紀錄': {
        const runs = eng.list(inChat, 10);
        return runs.length ? `<pre>${escapeHtml(runs.map((r) => formatRun(r, false)).join('\n'))}</pre>` : '這個聊天室還沒有 workflow 執行紀錄。';
      }
      case 'cancel':
      case '取消': {
        if (!w(1)) return '用法：/workflow cancel &lt;runId&gt;';
        const run = runOf(w(1));
        await eng.cancel(run.id, `使用者 ${userId}`);
        return `已取消 run <code>${run.id}</code>`;
      }
      case 'approve':
        return escapeHtml(await eng.approve(runOf(w(1)).id, w(2) ?? '', { ...o, option: Number(w(3)) || 0 }));
      case 'reject':
        return escapeHtml(await eng.reject(runOf(w(1)).id, w(2) ?? '', o));
      case 'edit':
        return escapeHtml(await eng.editGate(runOf(w(1)).id, w(2) ?? '', restFrom(3), o));
      case 'retry':
        return escapeHtml(await eng.retry(runOf(w(1)).id, w(2), o));
      case 'skip':
        return escapeHtml(await eng.skip(runOf(w(1)).id, w(2) ?? '', o));
      case 'accept':
        return escapeHtml(await eng.accept(runOf(w(1)).id, w(2) ?? '', o));
      case 'grant':
        return escapeHtml(await eng.grant(runOf(w(1)).id, w(2), o));
      case 'save': {
        if (!w(1) || !w(2)) return '用法：/workflow save &lt;runId|last|草稿ID&gt; &lt;名稱&gt; [--overwrite]';
        return escapeHtml(await saveFrom(c, w(1)!, w(2)!, { overwrite: w(3) === '--overwrite', visible: inChat }));
      }
      case 'clone': {
        if (!w(1) || !w(2)) return '用法：/workflow clone &lt;名稱&gt; &lt;新名稱&gt;';
        saveWorkflow(dir, w(2)!, loadWorkflowRaw(dir, w(1)!));
        return `已複製成「${escapeHtml(w(2)!)}」`;
      }
      case 'delete': {
        if (!w(1)) return '用法：/workflow delete &lt;名稱&gt;';
        deleteWorkflow(dir, w(1)!);
        return `已刪除「${escapeHtml(w(1)!)}」`;
      }
    }
    return escapeHtml(`看不懂：${sub}\n\n${WORKFLOW_USAGE}`);
  } catch (e: any) {
    return escapeHtml(e?.message || String(e));
  }
}
