import fs from 'node:fs';
import path from 'node:path';
import { parseDuration } from '../schedule/spec.js';

/**
 * Workflow definitions: one JSON file per workflow in $TGMUX_HOME/workflows/<name>.json
 * (the library), or an inline definition drafted by an agent (`/workflow new`).
 *
 * Two formats are accepted; both are normalized to the v2 node graph below:
 *
 *  - v1 (`steps: [...]`): a sequential list. Each step is upgraded to a node that depends on
 *    the step before it with trigger "done" (it runs whatever the previous step's outcome),
 *    `onError` "abort" → "fail". Templates and conditions keep their meaning.
 *  - v2 (`nodes: [...]`, botmux v3 model): a DAG. Nodes without a dependency path run in
 *    parallel; edges may carry a condition (branching); trigger rules decide joins
 *    (all / any / quorum / done); loop nodes repeat a sub-graph until a condition holds or
 *    the iteration limit is reached (then a human may grant more rounds); a human gate stops
 *    a node before it runs (approve / reject / edit, or custom options); a node may send its
 *    work back to an ancestor (revisit) within a budget.
 *
 * {
 *   "version": 2,
 *   "description": "審查後修正",
 *   "params": { "repo": { "default": "." } },
 *   "topic": "here" | "new",            // where the progress board lives
 *   "nodeTarget": "here" | "topic",     // default node target: this chat/topic or a new forum topic per node
 *   "concurrency": 3,
 *   "nodes": [
 *     { "id": "review", "prompt": "審查 {{params.repo}}", "result": { "verdict": { "enum": ["ok", "fix"] } } },
 *     { "id": "fix", "depends": [{ "from": "review", "when": { "field": "verdict", "equals": "fix" } }],
 *       "type": "loop", "maxIterations": 3, "until": { "node": "test", "field": "pass", "equals": true },
 *       "body": [ { "id": "code", "prompt": "修正：{{nodes.review.output}} {{loop.feedback}}" },
 *                 { "id": "test", "depends": ["code"], "prompt": "跑測試", "result": { "pass": { "type": "boolean" } } } ] },
 *     { "id": "announce", "depends": ["fix"], "send": "完成：{{nodes.fix.output}}", "gate": true }
 *   ]
 * }
 */

export type NodeKind = 'agent' | 'send' | 'gate' | 'loop';
export type Trigger = 'all' | 'any' | 'done' | { quorum: number };
export type OnError = 'block' | 'fail' | 'continue';
export type NodeTarget = 'here' | 'topic';

export interface Condition {
  /** Node whose outcome is tested (`step` is the v1 name). Default: the first dependency (edges: the edge source; abortIf: the node itself). */
  node?: string;
  step?: string;
  /** Or a run parameter. */
  param?: string;
  /** Test a field of the node's structured result (or `choice` of a gate) instead of its output text. */
  field?: string;
  contains?: string;
  matches?: string;
  equals?: string | number | boolean;
  notEquals?: string | number | boolean;
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  status?: 'ok' | 'error' | 'skipped' | 'rejected';
  not?: boolean;
}

export interface EdgeDef {
  from: string;
  when?: Condition;
}

export interface GateDef {
  /** Text on the approval card (templates allowed). */
  prompt?: string;
  /** Custom buttons; each one approves and is recorded as the node's `choice`. Default: 通過. */
  options?: string[];
  /** Telegram user ids allowed to decide (default: anyone allowed to use the bot here). */
  approvers?: number[];
  /** Offer ✏️ 修改 (default true; not for gate-only nodes). */
  edit?: boolean;
}

export interface ResultField {
  type?: 'string' | 'number' | 'boolean';
  enum?: string[];
  /** Default true. */
  required?: boolean;
  description?: string;
}

export interface NodeDef {
  id: string;
  type?: NodeKind;
  title?: string;
  /** agent: prompt for the agent session. */
  prompt?: string;
  /** send: a message posted to the chat; its text is the node output. */
  send?: string;
  bot?: string;
  agent?: string;
  model?: string;
  effort?: string;
  /** Working directory (new sessions only; topic nodes always get a new session). */
  cwd?: string;
  /** "here": the run's chat/topic; "topic": a new forum topic for this node (multi-topic). */
  target?: NodeTarget;
  depends?: (string | EdgeDef)[];
  trigger?: Trigger;
  /** Upstream outputs appended to the prompt: true = every dependency, a list = these. Default: dependencies when the prompt has no node templates. */
  inputs?: boolean | string[];
  when?: Condition;
  abortIf?: Condition;
  abortMessage?: string;
  /** v2 default "block" (wait for a human: retry / skip / cancel); v1 default "fail". `abort` = v1 name of "fail". */
  onError?: OnError | 'abort';
  /** Automatic retries before onError applies (0–3). */
  retries?: number;
  timeout?: string;
  gate?: boolean | GateDef;
  /** Structured result: the agent ends its reply with a ```json block holding these fields. */
  result?: Record<string, ResultField>;
  /** Ancestors this node may send back for rework (`"revisit": "<id>"` in its JSON result). */
  revisitTo?: string[];
  // loop
  body?: NodeDef[];
  maxIterations?: number;
  until?: Condition;
  /** Body node whose output is the loop's output (default: `until.node`). */
  output?: string;
  comment?: string;
}

export interface WorkflowDef {
  name: string;
  version: 1 | 2;
  description?: string;
  params?: Record<string, { default?: string; required?: boolean; description?: string }>;
  topic?: 'here' | 'new';
  nodeTarget?: NodeTarget;
  stepTimeout?: string;
  concurrency?: number;
  revisitBudget?: { perPair?: number; perRun?: number };
  nodes: NodeDef[];
}

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const NODE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
export const MAX_NODES = 50;
const MAX_FILE = 256 * 1024;
export const DEFAULT_STEP_TIMEOUT_MS = 30 * 60_000;
const MAX_STEP_TIMEOUT_MS = 6 * 3600_000;
export const MAX_LOOP_ITERATIONS = 20;
export const DEFAULT_CONCURRENCY = 3;
export const DEFAULT_REVISIT_PER_PAIR = 1;
export const DEFAULT_REVISIT_PER_RUN = 8;
/** How much of a node's output is substituted into later templates. */
export const MAX_TEMPLATE_OUTPUT = 8000;
/** Kept for compatibility (v1 name). */
export const MAX_STEPS = MAX_NODES;

export class WorkflowError extends Error {}

const TEMPLATE_RE = /\{\{\s*([\w.-]+)\s*\}\}/g;

// ---------------------------------------------------------------- graph helpers

export function nodeKind(n: NodeDef): NodeKind {
  if (n.type) return n.type;
  if (n.body) return 'loop';
  if (n.send !== undefined) return 'send';
  if (n.prompt !== undefined) return 'agent';
  return 'gate';
}

export function edgesOf(n: NodeDef): EdgeDef[] {
  return (n.depends ?? []).map((d) => (typeof d === 'string' ? { from: d } : d));
}

/** Every node, loop bodies included (body nodes follow their loop). */
export function allNodes(def: Pick<WorkflowDef, 'nodes'>): NodeDef[] {
  const out: NodeDef[] = [];
  for (const n of def.nodes) {
    out.push(n);
    if (n.body) out.push(...n.body);
  }
  return out;
}

/** Map body node id → loop id. */
export function loopOf(def: Pick<WorkflowDef, 'nodes'>): Map<string, string> {
  const m = new Map<string, string>();
  for (const n of def.nodes) for (const b of n.body ?? []) m.set(b.id, n.id);
  return m;
}

/** Transitive ancestors of a node within its scope (top level or one loop body), plus a body node's loop's ancestors. */
export function ancestorsOf(def: Pick<WorkflowDef, 'nodes'>, id: string): Set<string> {
  const loops = loopOf(def);
  const loopId = loops.get(id);
  const scope = loopId ? def.nodes.find((n) => n.id === loopId)!.body! : def.nodes;
  const byId = new Map(scope.map((n) => [n.id, n]));
  const out = new Set<string>();
  const walk = (x: string) => {
    for (const e of edgesOf(byId.get(x)!)) {
      if (out.has(e.from) || !byId.has(e.from)) continue;
      out.add(e.from);
      walk(e.from);
    }
  };
  if (byId.has(id)) walk(id);
  if (loopId) for (const a of [loopId, ...ancestorsOf(def, loopId)]) if (a !== loopId) out.add(a);
  return out;
}

/** Top-level descendants of a node (not the node itself). */
export function descendantsOf(def: Pick<WorkflowDef, 'nodes'>, id: string): Set<string> {
  const out = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const n of def.nodes) {
      if (out.has(n.id) || n.id === id) continue;
      if (edgesOf(n).some((e) => e.from === id || out.has(e.from))) {
        out.add(n.id);
        changed = true;
      }
    }
  }
  return out;
}

/** Topological order of one scope; throws on a cycle. */
export function topoOrder(scope: NodeDef[]): string[] {
  const ids = new Set(scope.map((n) => n.id));
  const indeg = new Map(scope.map((n) => [n.id, edgesOf(n).filter((e) => ids.has(e.from)).length]));
  const order: string[] = [];
  const queue = scope.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
  while (queue.length) {
    const id = queue.shift()!;
    order.push(id);
    for (const n of scope) {
      if (!edgesOf(n).some((e) => e.from === id)) continue;
      indeg.set(n.id, indeg.get(n.id)! - 1);
      if (indeg.get(n.id) === 0) queue.push(n.id);
    }
  }
  if (order.length !== scope.length) {
    const stuck = scope.filter((n) => !order.includes(n.id)).map((n) => n.id);
    throw new WorkflowError(`依賴有循環：${stuck.join(', ')}（要重複執行請用 loop 節點）`);
  }
  return order;
}

/** Depth (longest path from a root) of every node of a scope: the layout layer. */
export function layersOf(scope: NodeDef[]): Map<string, number> {
  const order = topoOrder(scope);
  const byId = new Map(scope.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  for (const id of order) depth.set(id, Math.max(0, ...edgesOf(byId.get(id)!).filter((e) => depth.has(e.from)).map((e) => depth.get(e.from)! + 1)));
  return depth;
}

// ---------------------------------------------------------------- v1 → v2

/** A v1 definition (`steps`) as a v2 node chain. */
export function upgradeV1(d: any): any {
  const { steps, ...rest } = d;
  return {
    ...rest,
    version: 1,
    nodes: (steps as any[]).map((s, i) => {
      const { onError, ...n } = s ?? {};
      return {
        ...n,
        ...(i > 0 ? { depends: [steps[i - 1]?.id], trigger: 'done' } : {}),
        onError: onError === 'continue' ? 'continue' : 'fail',
        ...(s?.prompt !== undefined ? { inputs: false } : {}),
      };
    }),
  };
}

// ---------------------------------------------------------------- validation

const TOP_KEYS = new Set(['name', 'version', 'description', 'params', 'topic', 'nodeTarget', 'stepTimeout', 'concurrency', 'revisitBudget', 'nodes', 'steps', '$schema', 'comment']);
const NODE_KEYS = new Set([
  'id', 'type', 'title', 'prompt', 'send', 'bot', 'agent', 'model', 'effort', 'cwd', 'target', 'depends', 'trigger', 'inputs', 'when', 'abortIf', 'abortMessage',
  'onError', 'retries', 'timeout', 'gate', 'result', 'revisitTo', 'body', 'maxIterations', 'until', 'output', 'comment',
]);
const COND_KEYS = new Set(['node', 'step', 'param', 'field', 'contains', 'matches', 'equals', 'notEquals', 'gt', 'gte', 'lt', 'lte', 'status', 'not']);
const TESTS = ['contains', 'matches', 'equals', 'notEquals', 'gt', 'gte', 'lt', 'lte', 'status'] as const;

interface Scope {
  def: { nodes: NodeDef[] };
  params: Set<string>;
  byId: Map<string, NodeDef>;
  loops: Map<string, string>;
}

function fieldsOf(s: Scope, id: string): Set<string> | undefined {
  const n = s.byId.get(id);
  if (!n) return undefined;
  const f = new Set(Object.keys(n.result ?? {}));
  if (n.gate) f.add('choice');
  if (n.body) {
    const out = n.output ?? n.until?.node ?? n.until?.step;
    for (const k of fieldsOf(s, out ?? '') ?? []) f.add(k);
  }
  return f;
}

function checkCondition(c: unknown, where: string, s: Scope, allowed: Set<string>, implicit: string | undefined): void {
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new WorkflowError(`${where} 要是物件`);
  const k = c as Condition;
  for (const key of Object.keys(k)) if (!COND_KEYS.has(key)) throw new WorkflowError(`${where} 未知欄位：${key}`);
  if (k.node !== undefined && k.step !== undefined) throw new WorkflowError(`${where} 的 node 和 step 只能選一個`);
  const ref = k.node ?? k.step;
  if (ref !== undefined && !allowed.has(ref)) throw new WorkflowError(`${where} 的節點「${ref}」不是上游（只能測試已經完成的節點）`);
  if (k.param !== undefined && !s.params.has(k.param)) throw new WorkflowError(`${where}.param 「${k.param}」沒有在 params 宣告`);
  if (ref !== undefined && k.param !== undefined) throw new WorkflowError(`${where} 的 node 和 param 只能選一個`);
  const tests = TESTS.filter((t) => (k as any)[t] !== undefined);
  if (tests.length !== 1) throw new WorkflowError(`${where} 要剛好有一個 ${TESTS.join(' / ')}`);
  if (ref === undefined && k.param === undefined && implicit === undefined) throw new WorkflowError(`${where} 要指定 node（沒有上游可以預設）`);
  if (k.matches !== undefined) {
    if (typeof k.matches !== 'string' || k.matches.length > 300) throw new WorkflowError(`${where}.matches 要是 300 字以內的正規表示式`);
    try {
      new RegExp(k.matches, 'i');
    } catch (e: any) {
      throw new WorkflowError(`${where}.matches 不合法：${e?.message || e}`);
    }
  }
  if (k.contains !== undefined && typeof k.contains !== 'string') throw new WorkflowError(`${where}.contains 要是文字`);
  for (const t of ['gt', 'gte', 'lt', 'lte'] as const) if (k[t] !== undefined && typeof k[t] !== 'number') throw new WorkflowError(`${where}.${t} 要是數字`);
  for (const t of ['equals', 'notEquals'] as const) if (k[t] !== undefined && !['string', 'number', 'boolean'].includes(typeof k[t])) throw new WorkflowError(`${where}.${t} 要是文字、數字或 true/false`);
  if (k.status !== undefined && !['ok', 'error', 'skipped', 'rejected'].includes(k.status)) throw new WorkflowError(`${where}.status 要是 ok / error / skipped / rejected`);
  if (k.param !== undefined && (k.status !== undefined || k.field !== undefined)) throw new WorkflowError(`${where}：param 不能用 status 或 field`);
  if (k.field !== undefined) {
    if (typeof k.field !== 'string' || !/^[\w-]{1,32}$/.test(k.field)) throw new WorkflowError(`${where}.field 不合法`);
    if (k.status !== undefined) throw new WorkflowError(`${where}：field 不能和 status 一起用`);
    const subject = ref ?? implicit!;
    const fields = fieldsOf(s, subject);
    if (fields && !fields.has(k.field)) throw new WorkflowError(`${where}.field「${k.field}」不在節點 ${subject} 的 result 欄位（有：${[...fields].join(', ') || '無'}）`);
  }
}

function checkTemplate(t: string, where: string, s: Scope, allowed: Set<string>, loopId: string | undefined): void {
  for (const m of t.matchAll(TEMPLATE_RE)) {
    const ref = m[1];
    if (['input', 'inputs', 'run.id', 'prev.output', 'prev.status'].includes(ref)) continue;
    const p = ref.match(/^params\.([\w-]+)$/);
    if (p) {
      if (!s.params.has(p[1])) throw new WorkflowError(`${where}：{{${ref}}} 沒有在 params 宣告`);
      continue;
    }
    const n = ref.match(/^(?:steps|nodes)\.([\w-]+)\.(output|status|choice|attempt|iteration|result\.[\w-]+)$/);
    if (n) {
      if (!allowed.has(n[1])) throw new WorkflowError(`${where}：{{${ref}}} 不是上游節點（只能引用依賴鏈上、前面的步驟）`);
      continue;
    }
    const l = ref.match(/^loop\.(iteration|max|feedback|prev\.([\w-]+)\.output)$/);
    if (l) {
      if (!loopId) throw new WorkflowError(`${where}：{{${ref}}} 只能用在 loop 的 body 裡`);
      if (l[2] && s.loops.get(l[2]) !== loopId) throw new WorkflowError(`${where}：{{${ref}}} 不是同一個 loop 的節點`);
      continue;
    }
    throw new WorkflowError(`${where}：看不懂的 {{${ref}}}（可用 input、inputs、params.X、nodes.ID.output|status|choice|result.F、prev.output、loop.iteration、loop.feedback、run.id）`);
  }
}

const dur = (v: unknown, where: string) => {
  if (v === undefined) return;
  const ms = typeof v === 'string' ? parseDuration(v) : undefined;
  if (!ms || ms < 10_000 || ms > MAX_STEP_TIMEOUT_MS) throw new WorkflowError(`${where} 要是 10s 到 6h 之間的時間（例如 "20m"）`);
};

function checkNodeShape(n: any, where: string, inBody: boolean, v1: boolean): void {
  if (!n || typeof n !== 'object' || Array.isArray(n)) throw new WorkflowError(`${where} 要是物件`);
  for (const k of Object.keys(n)) if (!NODE_KEYS.has(k)) throw new WorkflowError(`${where} 未知欄位：${k}`);
  if (typeof n.id !== 'string' || !NODE_RE.test(n.id)) throw new WorkflowError(`${where}.id 要是英數、- 或 _（最多 32 字）`);
  where = `${where}（${n.id}）`;
  if (n.type !== undefined && !['agent', 'send', 'gate', 'loop'].includes(n.type)) throw new WorkflowError(`${where}.type 要是 agent / send / gate / loop`);
  const kind = nodeKind(n);
  if (v1 && n.prompt === undefined && n.send === undefined) throw new WorkflowError(`${where} 要剛好有 prompt 或 send 其中一個`);
  if (n.prompt !== undefined && n.send !== undefined) throw new WorkflowError(`${where} 要剛好有 prompt 或 send 其中一個`);
  if (kind === 'agent' && n.prompt === undefined) throw new WorkflowError(`${where}：agent 節點要有 prompt`);
  if (kind === 'send' && n.send === undefined) throw new WorkflowError(`${where}：send 節點要有 send`);
  if (kind === 'gate' && (n.prompt !== undefined || n.send !== undefined || !n.gate)) throw new WorkflowError(`${where}：gate 節點只有 gate（人工決定），不能有 prompt / send`);
  if (kind === 'loop' && (n.prompt !== undefined || n.send !== undefined || !Array.isArray(n.body))) throw new WorkflowError(`${where}：loop 節點要有 body（節點陣列），不能有 prompt / send`);
  if (kind !== 'loop') for (const k of ['body', 'maxIterations', 'until', 'output']) if (n[k] !== undefined) throw new WorkflowError(`${where}：${k} 只用在 loop 節點`);
  for (const f of ['prompt', 'send'] as const) {
    if (n[f] === undefined) continue;
    if (typeof n[f] !== 'string' || !n[f].trim() || n[f].length > 8000) throw new WorkflowError(`${where}.${f} 要是 1 到 8000 字的文字`);
  }
  if (n.title !== undefined && (typeof n.title !== 'string' || n.title.length > 80)) throw new WorkflowError(`${where}.title 要是 80 字以內的文字`);
  if (kind !== 'agent') {
    for (const f of ['bot', 'agent', 'model', 'effort', 'cwd', 'timeout', 'result', 'retries', 'revisitTo', 'inputs'])
      if (n[f] !== undefined && !(kind === 'loop' && f === 'timeout')) throw new WorkflowError(`${where}：${kind} 節點不能設 ${f}`);
  }
  for (const f of ['bot', 'agent', 'model', 'effort'] as const) {
    if (n[f] !== undefined && (typeof n[f] !== 'string' || !/^[\w.:/@+-]{1,100}$/.test(n[f]))) throw new WorkflowError(`${where}.${f} 不合法`);
  }
  if (n.cwd !== undefined && (typeof n.cwd !== 'string' || !/^(~|\/)/.test(n.cwd) || n.cwd.length > 500 || n.cwd.includes('\0'))) throw new WorkflowError(`${where}.cwd 要是絕對路徑（或 ~ 開頭）`);
  if (n.target !== undefined && n.target !== 'here' && n.target !== 'topic') throw new WorkflowError(`${where}.target 要是 "here" 或 "topic"`);
  dur(n.timeout, `${where}.timeout`);
  if (n.onError !== undefined && !['block', 'fail', 'continue', 'abort'].includes(n.onError)) throw new WorkflowError(`${where}.onError 要是 "block"、"fail" 或 "continue"`);
  if (n.retries !== undefined && (!Number.isInteger(n.retries) || n.retries < 0 || n.retries > 3)) throw new WorkflowError(`${where}.retries 要是 0 到 3`);
  if (n.abortMessage !== undefined && (typeof n.abortMessage !== 'string' || n.abortMessage.length > 500)) throw new WorkflowError(`${where}.abortMessage 要是 500 字以內的文字`);
  if (n.trigger !== undefined) {
    const t = n.trigger;
    const ok = t === 'all' || t === 'any' || t === 'done' || (t && typeof t === 'object' && Number.isInteger(t.quorum) && t.quorum >= 1);
    if (!ok) throw new WorkflowError(`${where}.trigger 要是 "all"、"any"、"done" 或 {"quorum": N}`);
  }
  if (n.inputs !== undefined && typeof n.inputs !== 'boolean' && !(Array.isArray(n.inputs) && n.inputs.every((x: unknown) => typeof x === 'string'))) throw new WorkflowError(`${where}.inputs 要是 true / false 或節點 id 陣列`);
  if (n.gate !== undefined && n.gate !== false) {
    if (inBody) throw new WorkflowError(`${where}：loop body 裡不能有人工關卡（gate）`);
    if (n.gate !== true) {
      const g = n.gate;
      if (!g || typeof g !== 'object' || Array.isArray(g)) throw new WorkflowError(`${where}.gate 要是 true 或物件`);
      for (const k of Object.keys(g)) if (!['prompt', 'options', 'approvers', 'edit'].includes(k)) throw new WorkflowError(`${where}.gate 未知欄位：${k}`);
      if (g.prompt !== undefined && (typeof g.prompt !== 'string' || g.prompt.length > 2000)) throw new WorkflowError(`${where}.gate.prompt 要是 2000 字以內的文字`);
      if (g.options !== undefined) {
        if (!Array.isArray(g.options) || !g.options.length || g.options.length > 8) throw new WorkflowError(`${where}.gate.options 要是 1 到 8 個選項`);
        for (const o of g.options) if (typeof o !== 'string' || !o.trim() || o.length > 32) throw new WorkflowError(`${where}.gate.options 每個選項要是 1 到 32 字`);
        if (new Set(g.options).size !== g.options.length) throw new WorkflowError(`${where}.gate.options 有重複`);
      }
      if (g.approvers !== undefined && (!Array.isArray(g.approvers) || !g.approvers.every((x: unknown) => Number.isSafeInteger(x)))) throw new WorkflowError(`${where}.gate.approvers 要是 Telegram 使用者 ID 陣列`);
      if (g.edit !== undefined && typeof g.edit !== 'boolean') throw new WorkflowError(`${where}.gate.edit 要是 true / false`);
    }
  }
  if (n.result !== undefined) {
    if (!n.result || typeof n.result !== 'object' || Array.isArray(n.result)) throw new WorkflowError(`${where}.result 要是物件（欄位名 → 規格）`);
    const keys = Object.keys(n.result);
    if (!keys.length || keys.length > 16) throw new WorkflowError(`${where}.result 要有 1 到 16 個欄位`);
    for (const [k, f] of Object.entries(n.result as Record<string, any>)) {
      if (!/^[\w-]{1,32}$/.test(k) || k === 'revisit' || k === 'reason') throw new WorkflowError(`${where}.result 欄位名稱不合法：${k}`);
      if (!f || typeof f !== 'object') throw new WorkflowError(`${where}.result.${k} 要是物件（可以是 {}）`);
      if (f.type !== undefined && !['string', 'number', 'boolean'].includes(f.type)) throw new WorkflowError(`${where}.result.${k}.type 要是 string / number / boolean`);
      if (f.enum !== undefined && (!Array.isArray(f.enum) || !f.enum.length || f.enum.length > 16 || !f.enum.every((x: unknown) => typeof x === 'string' && x.length <= 64))) throw new WorkflowError(`${where}.result.${k}.enum 要是 1 到 16 個文字`);
      if (f.enum !== undefined && f.type !== undefined && f.type !== 'string') throw new WorkflowError(`${where}.result.${k}：enum 只能用在 string`);
    }
  }
  if (n.revisitTo !== undefined) {
    if (inBody) throw new WorkflowError(`${where}：loop body 裡不能用 revisitTo（用 loop 本身重做）`);
    if (!Array.isArray(n.revisitTo) || !n.revisitTo.length || !n.revisitTo.every((x: unknown) => typeof x === 'string')) throw new WorkflowError(`${where}.revisitTo 要是節點 id 陣列`);
  }
  if (n.depends !== undefined) {
    if (!Array.isArray(n.depends)) throw new WorkflowError(`${where}.depends 要是陣列`);
    for (const d of n.depends) {
      if (typeof d === 'string') continue;
      if (!d || typeof d !== 'object' || typeof d.from !== 'string') throw new WorkflowError(`${where}.depends 每一項要是節點 id 或 {"from": id, "when": 條件}`);
      for (const k of Object.keys(d)) if (k !== 'from' && k !== 'when') throw new WorkflowError(`${where}.depends 未知欄位：${k}`);
    }
  }
}

/** Validate a parsed definition; throws WorkflowError (zh-TW) on the first problem. */
export function validateWorkflow(raw: unknown, name: string): WorkflowDef {
  if (!NAME_RE.test(name)) throw new WorkflowError(`workflow 名稱只能用小寫英數、- 和 _：${name}`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkflowError('定義要是 JSON 物件');
  const r = raw as any;
  for (const k of Object.keys(r)) if (!TOP_KEYS.has(k)) throw new WorkflowError(`未知欄位：${k}`);
  if (r.name !== undefined && r.name !== name) throw new WorkflowError(`name「${r.name}」要和檔名「${name}」一樣（或省略）`);
  const v1 = r.steps !== undefined && r.nodes === undefined;
  if (r.steps !== undefined && r.nodes !== undefined) throw new WorkflowError('steps（v1）和 nodes（v2）只能選一個');
  if (v1) {
    if (!Array.isArray(r.steps) || !r.steps.length) throw new WorkflowError('steps 要是非空陣列');
    for (const k of ['nodeTarget', 'concurrency', 'revisitBudget']) if (r[k] !== undefined) throw new WorkflowError(`${k} 只用在 v2（nodes）`);
  } else if (!Array.isArray(r.nodes) || !r.nodes.length) throw new WorkflowError('nodes 要是非空陣列');
  if (r.version !== undefined && r.version !== 1 && r.version !== 2) throw new WorkflowError('version 要是 1 或 2');
  const d: any = v1 ? upgradeV1(r) : { ...r, version: r.version ?? 2 };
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
  if (d.nodeTarget !== undefined && d.nodeTarget !== 'here' && d.nodeTarget !== 'topic') throw new WorkflowError('nodeTarget 要是 "here" 或 "topic"');
  if (d.concurrency !== undefined && (!Number.isInteger(d.concurrency) || d.concurrency < 1 || d.concurrency > 8)) throw new WorkflowError('concurrency 要是 1 到 8');
  if (d.revisitBudget !== undefined) {
    const b = d.revisitBudget;
    if (!b || typeof b !== 'object' || Object.keys(b).some((k) => k !== 'perPair' && k !== 'perRun')) throw new WorkflowError('revisitBudget 要是 {"perPair": N, "perRun": N}');
    for (const k of ['perPair', 'perRun']) if (b[k] !== undefined && (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 20)) throw new WorkflowError(`revisitBudget.${k} 要是 0 到 20`);
  }
  dur(d.stepTimeout, 'stepTimeout');

  // Shapes, unique ids, size.
  const all: NodeDef[] = [];
  d.nodes.forEach((n: any, i: number) => {
    const where = v1 ? `steps[${i}]` : `nodes[${i}]`;
    checkNodeShape(n, where, false, v1);
    all.push(n);
    if (nodeKind(n) === 'loop') {
      if (!n.body.length) throw new WorkflowError(`${where}（${n.id}）.body 不能是空的`);
      n.body.forEach((b: any, j: number) => {
        checkNodeShape(b, `${where}.body[${j}]`, true, false);
        if (nodeKind(b) === 'loop') throw new WorkflowError(`${where}.body[${j}]：loop 不能巢狀`);
        if (nodeKind(b) === 'gate') throw new WorkflowError(`${where}.body[${j}]：loop body 裡不能有人工關卡`);
        all.push(b);
      });
    }
  });
  if (all.length > MAX_NODES) throw new WorkflowError(`最多 ${MAX_NODES} 個節點（含 loop body）`);
  const byId = new Map<string, NodeDef>();
  for (const n of all) {
    if (byId.has(n.id)) throw new WorkflowError(`${v1 ? '步驟' : '節點'} id 重複：${n.id}`);
    byId.set(n.id, n);
  }
  const s: Scope = { def: d, params, byId, loops: loopOf(d) };

  // Edges stay inside their scope; no cycles.
  const checkScope = (scope: NodeDef[], label: string) => {
    const ids = new Set(scope.map((n) => n.id));
    for (const n of scope) {
      const seen = new Set<string>();
      for (const e of edgesOf(n)) {
        if (!ids.has(e.from)) throw new WorkflowError(`${n.id}.depends：「${e.from}」不是${label}的節點`);
        if (e.from === n.id) throw new WorkflowError(`${n.id} 不能依賴自己`);
        if (seen.has(e.from)) throw new WorkflowError(`${n.id}.depends 重複：${e.from}`);
        seen.add(e.from);
      }
      if (typeof n.trigger === 'object' && n.trigger.quorum > edgesOf(n).length) throw new WorkflowError(`${n.id}.trigger.quorum 大於依賴數`);
    }
    topoOrder(scope);
  };
  checkScope(d.nodes, '同一層');
  for (const n of d.nodes) if (n.body) checkScope(n.body, ` loop ${n.id} body 裡`);

  // Conditions, templates, references.
  for (const n of all) {
    const loopId = s.loops.get(n.id);
    const anc = ancestorsOf(d, n.id);
    const deps = edgesOf(n);
    const first = deps[0]?.from;
    const where = v1 ? `步驟 ${n.id}` : `節點 ${n.id}`;
    for (const e of deps) if (e.when !== undefined) checkCondition(e.when, `${where}.depends(${e.from}).when`, s, new Set([e.from]), e.from);
    if (n.when !== undefined) checkCondition(n.when, `${where}.when`, s, anc, first);
    if (n.abortIf !== undefined) checkCondition(n.abortIf, `${where}.abortIf`, s, new Set([...anc, n.id]), n.id);
    for (const f of ['prompt', 'send'] as const) if (n[f] !== undefined) checkTemplate(n[f]!, `${where}.${f}`, s, anc, loopId);
    if (n.abortMessage) checkTemplate(n.abortMessage, `${where}.abortMessage`, s, new Set([...anc, n.id]), loopId);
    if (n.gate && typeof n.gate === 'object' && n.gate.prompt) checkTemplate(n.gate.prompt, `${where}.gate.prompt`, s, anc, loopId);
    if (Array.isArray(n.inputs)) for (const x of n.inputs) if (!anc.has(x)) throw new WorkflowError(`${where}.inputs：「${x}」不是上游節點`);
    for (const x of n.revisitTo ?? []) if (!anc.has(x) || s.loops.has(x)) throw new WorkflowError(`${where}.revisitTo：「${x}」要是上游（祖先）節點`);
    if (n.body) {
      const u = n.until;
      if (u === undefined) throw new WorkflowError(`${where}：loop 要有 until（結束條件）`);
      const bodyIds = new Set(n.body.map((b) => b.id));
      const un = u.node ?? u.step;
      if (!un || !bodyIds.has(un)) throw new WorkflowError(`${where}.until.node 要是 body 裡的節點`);
      checkCondition(u, `${where}.until`, s, bodyIds, un);
      if (n.output !== undefined && !bodyIds.has(n.output)) throw new WorkflowError(`${where}.output 要是 body 裡的節點`);
      if (n.maxIterations === undefined || !Number.isInteger(n.maxIterations) || n.maxIterations < 1 || n.maxIterations > MAX_LOOP_ITERATIONS)
        throw new WorkflowError(`${where}.maxIterations 要是 1 到 ${MAX_LOOP_ITERATIONS}`);
    }
  }
  const out = { ...d, name } as WorkflowDef;
  delete (out as any).steps;
  return out;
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

function readDefFile(dir: string, name: string): string {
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
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Read and validate `<dir>/<name>.json` (no symlinks, size-bounded); v1 files come back upgraded. */
export function loadWorkflow(dir: string, name: string): WorkflowDef {
  return parseWorkflowText(readDefFile(dir, name), name);
}

/** The file as written (for show / clone). */
export function loadWorkflowRaw(dir: string, name: string): unknown {
  const text = readDefFile(dir, name);
  try {
    return JSON.parse(text);
  } catch (e: any) {
    throw new WorkflowError(`JSON 格式錯誤：${e?.message || e}`);
  }
}

export interface WorkflowListing {
  name: string;
  description?: string;
  version?: 1 | 2;
  /** Node count (loop bodies included); `steps` is the v1 name. */
  nodes?: number;
  steps?: number;
  params?: string[];
  /** Parameter details (default / required / description) for run forms. */
  paramSpecs?: { name: string; default?: string; required?: boolean; description?: string }[];
  gates?: number;
  loops?: number;
  mtime?: number;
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
      let mtime: number | undefined;
      try {
        mtime = fs.lstatSync(path.join(dir, `${name}.json`)).mtimeMs;
      } catch {}
      try {
        const d = loadWorkflow(dir, name);
        const nodes = allNodes(d);
        return {
          name,
          description: d.description,
          version: d.version,
          nodes: nodes.length,
          steps: nodes.length,
          params: Object.keys(d.params ?? {}),
          paramSpecs: Object.entries(d.params ?? {}).map(([k, p]) => ({ name: k, ...p })),
          gates: nodes.filter((n) => n.gate).length,
          loops: nodes.filter((n) => n.body).length,
          mtime,
        };
      } catch (e: any) {
        return { name, error: e?.message || String(e), mtime };
      }
    });
}

/** Write a definition into the library (atomic, 0600). */
export function saveWorkflow(dir: string, name: string, def: unknown, o: { overwrite?: boolean } = {}): WorkflowDef {
  const v = validateWorkflow(stripName(def), name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${name}.json`);
  if (!o.overwrite && fs.existsSync(file)) throw new WorkflowError(`workflow「${name}」已經存在`);
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new WorkflowError(`${file} 是 symlink，不覆寫`);
  } catch (e) {
    if (e instanceof WorkflowError) throw e;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stripName(def), null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return v;
}

export function deleteWorkflow(dir: string, name: string): void {
  if (!NAME_RE.test(name)) throw new WorkflowError(`workflow 名稱不合法：${name}`);
  const file = path.join(dir, `${name}.json`);
  if (!fs.existsSync(file)) throw new WorkflowError(`找不到 workflow：${name}`);
  fs.unlinkSync(file);
}

function stripName(def: unknown): unknown {
  if (!def || typeof def !== 'object') return def;
  const { name: _n, ...rest } = def as any;
  return rest;
}

/** A normalized definition back to the authoring JSON (v2). */
export function defToJson(def: WorkflowDef): Record<string, unknown> {
  const { name: _n, ...rest } = def;
  return { ...rest, version: 2 };
}

// ---------------------------------------------------------------- runtime helpers

export function nodeTimeoutMs(def: WorkflowDef, n: NodeDef): number {
  return parseDuration(n.timeout ?? def.stepTimeout ?? '') ?? DEFAULT_STEP_TIMEOUT_MS;
}
/** v1 name. */
export const stepTimeoutMs = nodeTimeoutMs;

export function onErrorOf(def: WorkflowDef, n: NodeDef): OnError {
  const v = n.onError;
  if (v === 'abort') return 'fail';
  return v ?? (def.version === 1 ? 'fail' : 'block');
}

export function triggerOf(n: NodeDef): Trigger {
  return n.trigger ?? 'all';
}

export function gateOf(n: NodeDef): GateDef | undefined {
  if (!n.gate) return undefined;
  return n.gate === true ? {} : n.gate;
}

/** What a template sees of a node. */
export interface NodeView {
  output?: string;
  status: string;
  choice?: string;
  result?: Record<string, unknown>;
  attempt?: number;
  iteration?: number;
}

export interface TemplateCtx {
  input: string;
  params: Record<string, string>;
  nodes: Record<string, NodeView>;
  /** First dependency (v1: the previous step). */
  prev?: NodeView;
  /** Outputs of the direct dependencies, formatted. */
  inputs?: string;
  loop?: { iteration: number; max: number; feedback: string; prev: Record<string, string> };
  runId: string;
  /** v1 name of `nodes`. */
  steps?: Record<string, NodeView>;
}

export function cut(s: string | undefined, max = MAX_TEMPLATE_OUTPUT): string {
  const v = s ?? '';
  return v.length > max ? v.slice(0, max) + '\n…（已截斷）' : v;
}

/** Fill `{{...}}` from the run context; outputs are truncated. */
export function renderTemplate(t: string, ctx: TemplateCtx): string {
  const nodes = ctx.nodes ?? ctx.steps ?? {};
  return t.replace(TEMPLATE_RE, (_, ref: string) => {
    if (ref === 'input') return ctx.input;
    if (ref === 'inputs') return ctx.inputs ?? '';
    if (ref === 'run.id') return ctx.runId;
    if (ref === 'prev.output') return cut(ctx.prev?.output);
    if (ref === 'prev.status') return ctx.prev?.status ?? '';
    const p = ref.match(/^params\.([\w-]+)$/);
    if (p) return ctx.params[p[1]] ?? '';
    const n = ref.match(/^(?:steps|nodes)\.([\w-]+)\.(output|status|choice|attempt|iteration|result\.([\w-]+))$/);
    if (n) {
      const v = nodes[n[1]];
      if (n[2] === 'output') return cut(v?.output);
      if (n[3]) return fmtValue(v?.result?.[n[3]]);
      return String((v as any)?.[n[2]] ?? '');
    }
    const l = ref.match(/^loop\.(iteration|max|feedback|prev\.([\w-]+)\.output)$/);
    if (l && ctx.loop) {
      if (l[1] === 'iteration') return String(ctx.loop.iteration);
      if (l[1] === 'max') return String(ctx.loop.max);
      if (l[1] === 'feedback') return cut(ctx.loop.feedback);
      return cut(ctx.loop.prev[l[2]]);
    }
    return '';
  });
}

function fmtValue(v: unknown): string {
  if (v === undefined || v === null) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/** Evaluate a condition. `implicit` is the node tested when the condition names none. */
export function evalCondition(c: Condition, ctx: { params: Record<string, string>; nodes?: Record<string, NodeView>; steps?: Record<string, NodeView> }, implicit: string | undefined): boolean {
  const nodes = ctx.nodes ?? ctx.steps ?? {};
  let subject: NodeView | undefined;
  let value: unknown;
  if (c.param !== undefined) value = ctx.params[c.param] ?? '';
  else {
    subject = nodes[c.node ?? c.step ?? implicit ?? ''];
    if (c.field !== undefined) value = c.field === 'choice' && subject?.choice !== undefined ? subject.choice : subject?.result?.[c.field];
    else value = subject?.output ?? '';
  }
  const text = value === undefined || value === null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  const num = typeof value === 'number' ? value : Number(text.trim());
  const same = (x: string | number | boolean) => (typeof x === 'string' ? text.trim() === x.trim() : typeof x === 'number' ? num === x : value === x || text.trim().toLowerCase() === String(x));
  let r: boolean;
  if (c.status !== undefined) r = subject?.status === c.status;
  else if (c.contains !== undefined) r = text.toLowerCase().includes(String(c.contains).toLowerCase());
  else if (c.matches !== undefined) r = new RegExp(c.matches, 'i').test(text.slice(0, 100_000));
  else if (c.equals !== undefined) r = same(c.equals);
  else if (c.notEquals !== undefined) r = !same(c.notEquals);
  else if (c.gt !== undefined) r = text.trim() !== '' && num > c.gt;
  else if (c.gte !== undefined) r = text.trim() !== '' && num >= c.gte;
  else if (c.lt !== undefined) r = text.trim() !== '' && num < c.lt;
  else if (c.lte !== undefined) r = text.trim() !== '' && num <= c.lte;
  else r = false;
  return c.not ? !r : r;
}

/** `key=value` words (quotes allowed) → params; the rest is free input. */
export function resolveParams(def: Pick<WorkflowDef, 'name' | 'params'>, given: Record<string, string>): Record<string, string> {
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

// ---------------------------------------------------------------- structured results

/** The last ```json block (or a trailing {...}) of a reply, parsed. */
export function extractJson(text: string): Record<string, unknown> | undefined {
  const blocks = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1]);
  const tail = text.trim().match(/(\{[\s\S]*\})\s*$/);
  for (const cand of [...blocks.reverse(), ...(tail ? [tail[1]] : [])]) {
    try {
      const v = JSON.parse(cand.trim());
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch {}
  }
  return undefined;
}

/** Check a result against the declared fields; returns the problem (zh-TW) or undefined. */
export function checkResult(fields: Record<string, ResultField>, v: Record<string, unknown> | undefined): string | undefined {
  if (!v) return `回覆裡找不到 JSON 結果區塊（要有欄位：${Object.keys(fields).join(', ')}）`;
  for (const [k, f] of Object.entries(fields)) {
    const x = v[k];
    if (x === undefined || x === null) {
      if (f.required !== false) return `結果缺少欄位 ${k}`;
      continue;
    }
    const t = f.type ?? (f.enum ? 'string' : undefined);
    if (t && typeof x !== t) return `結果欄位 ${k} 要是 ${t}`;
    if (f.enum && !f.enum.includes(String(x))) return `結果欄位 ${k} 要是 ${f.enum.join(' / ')} 其中之一`;
  }
  return undefined;
}

/** The instruction appended to a prompt for a structured result / revisit. */
export function resultInstruction(n: NodeDef): string {
  const parts: string[] = [];
  if (n.result) {
    const fields = Object.entries(n.result).map(([k, f]) => {
      const t = f.enum ? f.enum.map((x) => JSON.stringify(x)).join(' | ') : (f.type ?? 'string');
      return `  "${k}": ${t}${f.required === false ? '（可省略）' : ''}${f.description ? ` // ${f.description}` : ''}`;
    });
    parts.push(`最終回覆的最後要附上一個 \`\`\`json 區塊，內容是：\n{\n${fields.join(',\n')}\n}`);
  }
  if (n.revisitTo?.length) {
    parts.push(
      `如果你發現上游節點（${n.revisitTo.join('、')}）的產出有問題，必須退回重做，就在最終回覆最後的 \`\`\`json 區塊放 {"revisit": "<節點 id>", "reason": "<哪裡錯、為什麼>"}${n.result ? '（其他欄位照填）' : ''}；不需要退回就不要放 revisit。`,
    );
  }
  return parts.join('\n');
}
