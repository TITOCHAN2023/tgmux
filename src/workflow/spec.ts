import fs from 'node:fs';
import path from 'node:path';
import { parseDuration } from '../schedule/spec.js';

/**
 * Workflow definitions: one JSON file per workflow in $TGMUX_HOME/workflows/<name>.json.
 *
 * Scope (honest): a workflow is a fixed, sequential list of steps written by the host user.
 * Each step either sends a prompt to an agent session (this bot or another bot of this
 * daemon, in the chat/topic where the run started) and waits for the turn to end, or posts
 * a plain message. A step's final reply text is available to later steps as
 * `{{steps.<id>.output}}`. Steps can be skipped (`when`), and a run can stop early
 * (`abortIf`) or on errors (`onError`). There is no planner, no DAG/parallel nodes, no
 * loops, no approval cards and no editing of a running workflow (botmux has those).
 *
 * {
 *   "description": "審查並整理",
 *   "params": { "repo": { "default": "." }, "focus": { "required": true } },
 *   "topic": "here" | "new",
 *   "stepTimeout": "30m",
 *   "steps": [
 *     { "id": "review", "prompt": "審查 {{params.repo}}，重點：{{params.focus}}。{{input}}" },
 *     { "id": "gate", "abortIf": { "step": "review", "contains": "沒有問題" }, "abortMessage": "沒有要修的" , "send": "開始修正" },
 *     { "id": "fix", "bot": "coder", "prompt": "依照這份審查修正：\n{{steps.review.output}}", "onError": "continue" },
 *     { "id": "report", "when": { "step": "fix", "status": "ok" }, "prompt": "總結修改" }
 *   ]
 * }
 */

export interface Condition {
  /** Step whose result is tested (default: the previous step). */
  step?: string;
  /** Or a run parameter. */
  param?: string;
  /** Case-insensitive substring. */
  contains?: string;
  /** JavaScript regular expression (case-insensitive). */
  matches?: string;
  /** Exact value after trimming. */
  equals?: string;
  /** Step status. */
  status?: 'ok' | 'error' | 'skipped';
  /** Negate the whole condition. */
  not?: boolean;
}

export interface StepDef {
  id: string;
  /** Prompt for the agent (templates allowed). */
  prompt?: string;
  /** Or: a plain message posted to the chat (templates allowed); its text is the step output. */
  send?: string;
  /** Another bot of this daemon handles the step, in the same chat/topic. */
  bot?: string;
  /** Agent / model / reasoning effort, only when this step creates the session. */
  agent?: string;
  model?: string;
  effort?: string;
  /** Turn timeout for this step (e.g. "20m"); default the workflow's stepTimeout. */
  timeout?: string;
  /** Run the step only when this holds (otherwise it is skipped). */
  when?: Condition;
  /** After the step: stop the run when this holds. */
  abortIf?: Condition;
  abortMessage?: string;
  /** What a failed step does: stop the run (default) or carry on. */
  onError?: 'abort' | 'continue';
}

export interface WorkflowDef {
  name: string;
  description?: string;
  params?: Record<string, { default?: string; required?: boolean; description?: string }>;
  /** "here" (default): the chat/topic where it was started; "new": open a forum topic for the run. */
  topic?: 'here' | 'new';
  stepTimeout?: string;
  steps: StepDef[];
}

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const STEP_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
export const MAX_STEPS = 30;
const MAX_FILE = 256 * 1024;
export const DEFAULT_STEP_TIMEOUT_MS = 30 * 60_000;
const MAX_STEP_TIMEOUT_MS = 6 * 3600_000;
/** How much of a step's output is substituted into later templates. */
export const MAX_TEMPLATE_OUTPUT = 8000;

export class WorkflowError extends Error {}

const TEMPLATE_RE = /\{\{\s*([\w.-]+)\s*\}\}/g;

function checkCondition(c: unknown, where: string, earlier: Set<string>, params: Set<string>): void {
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new WorkflowError(`${where} 要是物件`);
  const k = c as Condition;
  if (k.step !== undefined && !earlier.has(k.step)) throw new WorkflowError(`${where}.step 「${k.step}」不是前面的步驟`);
  if (k.param !== undefined && !params.has(k.param)) throw new WorkflowError(`${where}.param 「${k.param}」沒有在 params 宣告`);
  if (k.step !== undefined && k.param !== undefined) throw new WorkflowError(`${where} 的 step 和 param 只能選一個`);
  const tests = ['contains', 'matches', 'equals', 'status'].filter((t) => (k as any)[t] !== undefined);
  if (tests.length !== 1) throw new WorkflowError(`${where} 要剛好有一個 contains / matches / equals / status`);
  if (k.matches !== undefined) {
    if (typeof k.matches !== 'string' || k.matches.length > 300) throw new WorkflowError(`${where}.matches 要是 300 字以內的正規表示式`);
    try {
      new RegExp(k.matches, 'i');
    } catch (e: any) {
      throw new WorkflowError(`${where}.matches 不合法：${e?.message || e}`);
    }
  }
  if (k.status !== undefined && !['ok', 'error', 'skipped'].includes(k.status)) throw new WorkflowError(`${where}.status 要是 ok / error / skipped`);
  if (k.param !== undefined && k.status !== undefined) throw new WorkflowError(`${where}：param 不能用 status`);
}

function checkTemplate(t: string, where: string, earlier: Set<string>, params: Set<string>): void {
  for (const m of t.matchAll(TEMPLATE_RE)) {
    const ref = m[1];
    if (ref === 'input' || ref === 'run.id' || ref === 'prev.output' || ref === 'prev.status') continue;
    const p = ref.match(/^params\.([\w-]+)$/);
    if (p) {
      if (!params.has(p[1])) throw new WorkflowError(`${where}：{{${ref}}} 沒有在 params 宣告`);
      continue;
    }
    const s = ref.match(/^steps\.([\w-]+)\.(output|status)$/);
    if (s) {
      if (!earlier.has(s[1])) throw new WorkflowError(`${where}：{{${ref}}} 不是前面的步驟`);
      continue;
    }
    throw new WorkflowError(`${where}：看不懂的 {{${ref}}}（可用 input、params.X、steps.ID.output、steps.ID.status、prev.output、run.id）`);
  }
}

/** Validate a parsed definition; throws WorkflowError (zh-TW) on the first problem. */
export function validateWorkflow(raw: unknown, name: string): WorkflowDef {
  if (!NAME_RE.test(name)) throw new WorkflowError(`workflow 名稱只能用小寫英數、- 和 _：${name}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkflowError('定義要是 JSON 物件');
  const d = raw as any;
  const allowed = new Set(['name', 'description', 'params', 'topic', 'stepTimeout', 'steps', '$schema', 'comment']);
  for (const k of Object.keys(d)) if (!allowed.has(k)) throw new WorkflowError(`未知欄位：${k}`);
  if (d.name !== undefined && d.name !== name) throw new WorkflowError(`name「${d.name}」要和檔名「${name}」一樣（或省略）`);
  if (d.description !== undefined && (typeof d.description !== 'string' || d.description.length > 500)) throw new WorkflowError('description 要是 500 字以內的文字');
  const params = new Set<string>();
  if (d.params !== undefined) {
    if (!d.params || typeof d.params !== 'object' || Array.isArray(d.params)) throw new WorkflowError('params 要是物件');
    for (const [k, v] of Object.entries(d.params as Record<string, any>)) {
      if (!/^[\w-]{1,32}$/.test(k)) throw new WorkflowError(`參數名稱不合法：${k}`);
      if (!v || typeof v !== 'object') throw new WorkflowError(`params.${k} 要是物件（可以是 {}）`);
      if (v.default !== undefined && typeof v.default !== 'string') throw new WorkflowError(`params.${k}.default 要是文字`);
      params.add(k);
    }
  }
  if (d.topic !== undefined && d.topic !== 'here' && d.topic !== 'new') throw new WorkflowError('topic 要是 "here" 或 "new"');
  const dur = (v: unknown, where: string) => {
    if (v === undefined) return;
    const ms = typeof v === 'string' ? parseDuration(v) : undefined;
    if (!ms || ms < 10_000 || ms > MAX_STEP_TIMEOUT_MS) throw new WorkflowError(`${where} 要是 10s 到 6h 之間的時間（例如 "20m"）`);
  };
  dur(d.stepTimeout, 'stepTimeout');
  if (!Array.isArray(d.steps) || !d.steps.length) throw new WorkflowError('steps 要是非空陣列');
  if (d.steps.length > MAX_STEPS) throw new WorkflowError(`最多 ${MAX_STEPS} 個步驟`);
  const earlier = new Set<string>();
  const stepKeys = new Set(['id', 'prompt', 'send', 'bot', 'agent', 'model', 'effort', 'timeout', 'when', 'abortIf', 'abortMessage', 'onError', 'comment']);
  d.steps.forEach((st: any, i: number) => {
    const where = `steps[${i}]`;
    if (!st || typeof st !== 'object') throw new WorkflowError(`${where} 要是物件`);
    for (const k of Object.keys(st)) if (!stepKeys.has(k)) throw new WorkflowError(`${where} 未知欄位：${k}`);
    if (typeof st.id !== 'string' || !STEP_RE.test(st.id)) throw new WorkflowError(`${where}.id 要是英數、- 或 _（最多 32 字）`);
    if (earlier.has(st.id)) throw new WorkflowError(`步驟 id 重複：${st.id}`);
    const kinds = [st.prompt !== undefined, st.send !== undefined].filter(Boolean).length;
    if (kinds !== 1) throw new WorkflowError(`${where}（${st.id}）要剛好有 prompt 或 send 其中一個`);
    for (const f of ['prompt', 'send'] as const) {
      if (st[f] === undefined) continue;
      if (typeof st[f] !== 'string' || !st[f].trim() || st[f].length > 8000) throw new WorkflowError(`${where}.${f} 要是 1 到 8000 字的文字`);
      checkTemplate(st[f], `${where}.${f}`, earlier, params);
    }
    if (st.send !== undefined && (st.bot || st.agent || st.model || st.effort || st.timeout)) throw new WorkflowError(`${where}：send 步驟不能設 bot / agent / model / effort / timeout`);
    for (const f of ['bot', 'agent', 'model', 'effort'] as const) {
      if (st[f] !== undefined && (typeof st[f] !== 'string' || !/^[\w.:/@+-]{1,100}$/.test(st[f]))) throw new WorkflowError(`${where}.${f} 不合法`);
    }
    dur(st.timeout, `${where}.timeout`);
    if (st.when !== undefined) checkCondition(st.when, `${where}.when`, earlier, params);
    if (st.onError !== undefined && st.onError !== 'abort' && st.onError !== 'continue') throw new WorkflowError(`${where}.onError 要是 "abort" 或 "continue"`);
    if (st.abortMessage !== undefined && (typeof st.abortMessage !== 'string' || st.abortMessage.length > 500)) throw new WorkflowError(`${where}.abortMessage 要是 500 字以內的文字`);
    earlier.add(st.id);
    if (st.abortIf !== undefined) checkCondition(st.abortIf, `${where}.abortIf`, earlier, params);
  });
  return { ...d, name } as WorkflowDef;
}

export function parseWorkflowText(text: string, name: string): WorkflowDef {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e: any) {
    throw new WorkflowError(`JSON 格式錯誤：${e?.message || e}`);
  }
  return validateWorkflow(raw, name);
}

/** Read and validate `<dir>/<name>.json` (no symlinks, size-bounded). */
export function loadWorkflow(dir: string, name: string): WorkflowDef {
  if (!NAME_RE.test(name)) throw new WorkflowError(`workflow 名稱只能用小寫英數、- 和 _：${name}`);
  const file = path.join(dir, `${name}.json`);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new WorkflowError(`找不到 workflow：${name}（${file}）`);
  }
  if (!st.isFile()) throw new WorkflowError(`${file} 不是一般檔案（不接受 symlink）`);
  if (st.size > MAX_FILE) throw new WorkflowError(`${file} 太大（上限 256KB）`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    return parseWorkflowText(fs.readFileSync(fd, 'utf8'), name);
  } finally {
    fs.closeSync(fd);
  }
}

export interface WorkflowListing {
  name: string;
  description?: string;
  steps?: number;
  params?: string[];
  error?: string;
}

export function listWorkflows(dir: string): WorkflowListing[] {
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  return files
    .map((f) => f.slice(0, -5))
    .filter((n) => NAME_RE.test(n))
    .sort()
    .map((name) => {
      try {
        const d = loadWorkflow(dir, name);
        return { name, description: d.description, steps: d.steps.length, params: Object.keys(d.params ?? {}) };
      } catch (e: any) {
        return { name, error: e?.message || String(e) };
      }
    });
}

export function stepTimeoutMs(def: WorkflowDef, step: StepDef): number {
  return parseDuration(step.timeout ?? def.stepTimeout ?? '') ?? DEFAULT_STEP_TIMEOUT_MS;
}

/** Fill `{{...}}` from the run context; outputs are truncated. */
export function renderTemplate(t: string, ctx: { input: string; params: Record<string, string>; steps: Record<string, { output?: string; status: string }>; prev?: { output?: string; status: string }; runId: string }): string {
  const cut = (s: string | undefined) => {
    const v = s ?? '';
    return v.length > MAX_TEMPLATE_OUTPUT ? v.slice(0, MAX_TEMPLATE_OUTPUT) + '\n…（已截斷）' : v;
  };
  return t.replace(TEMPLATE_RE, (_, ref: string) => {
    if (ref === 'input') return ctx.input;
    if (ref === 'run.id') return ctx.runId;
    if (ref === 'prev.output') return cut(ctx.prev?.output);
    if (ref === 'prev.status') return ctx.prev?.status ?? '';
    const p = ref.match(/^params\.([\w-]+)$/);
    if (p) return ctx.params[p[1]] ?? '';
    const s = ref.match(/^steps\.([\w-]+)\.(output|status)$/);
    if (s) return s[2] === 'output' ? cut(ctx.steps[s[1]]?.output) : (ctx.steps[s[1]]?.status ?? '');
    return '';
  });
}

/** Evaluate a condition. `prevStep` is the id of the step before the one being considered. */
export function evalCondition(c: Condition, ctx: { params: Record<string, string>; steps: Record<string, { output?: string; status: string }> }, prevStep: string | undefined): boolean {
  let subject: { output?: string; status: string } | undefined;
  let text: string;
  if (c.param !== undefined) text = ctx.params[c.param] ?? '';
  else {
    subject = ctx.steps[c.step ?? prevStep ?? ''];
    text = subject?.output ?? '';
  }
  let r: boolean;
  if (c.status !== undefined) r = subject?.status === c.status;
  else if (c.contains !== undefined) r = text.toLowerCase().includes(String(c.contains).toLowerCase());
  else if (c.matches !== undefined) r = new RegExp(c.matches, 'i').test(text.slice(0, 100_000));
  else r = text.trim() === String(c.equals ?? '').trim();
  return c.not ? !r : r;
}

/** `key=value` words (quotes allowed) → params; the rest is free input. */
export function resolveParams(def: WorkflowDef, given: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of Object.keys(given)) if (!def.params?.[k]) throw new WorkflowError(`workflow「${def.name}」沒有參數 ${k}（有：${Object.keys(def.params ?? {}).join(', ') || '無'}）`);
  for (const [k, p] of Object.entries(def.params ?? {})) {
    const v = given[k] ?? p.default;
    if (v === undefined && p.required) throw new WorkflowError(`缺少參數 ${k}${p.description ? `（${p.description}）` : ''}：用 ${k}=值`);
    if (v !== undefined) {
      if (v.length > 2000) throw new WorkflowError(`參數 ${k} 太長（上限 2000 字）`);
      out[k] = v;
    }
  }
  return out;
}
