import fs from 'node:fs';
import path from 'node:path';
import { t } from '../i18n/index.js';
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

export class WorkflowError extends Error {
  /** `not_found`: the run / draft / workflow does not exist (dashboard: 404). */
  constructor(
    message: string,
    readonly code?: 'not_found',
  ) {
    super(message);
  }
}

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
    throw new WorkflowError(t('workflow.spec.cycle', { ids: stuck.join(', ') }));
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
  if (!c || typeof c !== 'object' || Array.isArray(c)) throw new WorkflowError(t('workflow.spec.mustBeObject', { where }));
  const k = c as Condition;
  for (const key of Object.keys(k)) if (!COND_KEYS.has(key)) throw new WorkflowError(t('workflow.spec.unknownFieldAt', { where, key }));
  if (k.node !== undefined && k.step !== undefined) throw new WorkflowError(t('workflow.spec.cond.nodeOrStep', { where }));
  const ref = k.node ?? k.step;
  if (ref !== undefined && !allowed.has(ref)) throw new WorkflowError(t('workflow.spec.cond.notUpstream', { where, ref }));
  if (k.param !== undefined && !s.params.has(k.param)) throw new WorkflowError(t('workflow.spec.cond.paramUndeclared', { where, param: k.param }));
  if (ref !== undefined && k.param !== undefined) throw new WorkflowError(t('workflow.spec.cond.nodeOrParam', { where }));
  const tests = TESTS.filter((x) => (k as any)[x] !== undefined);
  if (tests.length !== 1) throw new WorkflowError(t('workflow.spec.cond.oneTest', { where, tests: TESTS.join(' / ') }));
  if (ref === undefined && k.param === undefined && implicit === undefined) throw new WorkflowError(t('workflow.spec.cond.needNode', { where }));
  if (k.matches !== undefined) {
    if (typeof k.matches !== 'string' || k.matches.length > 300) throw new WorkflowError(t('workflow.spec.cond.matchesRegex', { where }));
    try {
      new RegExp(k.matches, 'i');
    } catch (e: any) {
      throw new WorkflowError(t('workflow.spec.cond.matchesInvalid', { where, error: e?.message || String(e) }));
    }
  }
  if (k.contains !== undefined && typeof k.contains !== 'string') throw new WorkflowError(t('workflow.spec.cond.containsText', { where }));
  for (const op of ['gt', 'gte', 'lt', 'lte'] as const) if (k[op] !== undefined && typeof k[op] !== 'number') throw new WorkflowError(t('workflow.spec.cond.number', { where, op }));
  for (const op of ['equals', 'notEquals'] as const) if (k[op] !== undefined && !['string', 'number', 'boolean'].includes(typeof k[op])) throw new WorkflowError(t('workflow.spec.cond.equalsType', { where, op }));
  if (k.status !== undefined && !['ok', 'error', 'skipped', 'rejected'].includes(k.status)) throw new WorkflowError(t('workflow.spec.cond.status', { where }));
  if (k.param !== undefined && (k.status !== undefined || k.field !== undefined)) throw new WorkflowError(t('workflow.spec.cond.paramNoStatus', { where }));
  if (k.field !== undefined) {
    if (typeof k.field !== 'string' || !/^[\w-]{1,32}$/.test(k.field)) throw new WorkflowError(t('workflow.spec.invalid', { where: `${where}.field` }));
    if (k.status !== undefined) throw new WorkflowError(t('workflow.spec.cond.fieldWithStatus', { where }));
    const subject = ref ?? implicit!;
    const fields = fieldsOf(s, subject);
    if (fields && !fields.has(k.field)) throw new WorkflowError(t('workflow.spec.cond.fieldUnknown', { where, field: k.field, node: subject, fields: [...fields].join(', ') || t('workflow.none') }));
  }
}

function checkTemplate(tpl: string, where: string, s: Scope, allowed: Set<string>, loopId: string | undefined): void {
  for (const m of tpl.matchAll(TEMPLATE_RE)) {
    const ref = m[1];
    if (['input', 'inputs', 'run.id', 'prev.output', 'prev.status'].includes(ref)) continue;
    const p = ref.match(/^params\.([\w-]+)$/);
    if (p) {
      if (!s.params.has(p[1])) throw new WorkflowError(t('workflow.spec.tpl.paramUndeclared', { where, tpl: `{{${ref}}}` }));
      continue;
    }
    const n = ref.match(/^(?:steps|nodes)\.([\w-]+)\.(output|status|choice|attempt|iteration|result\.[\w-]+)$/);
    if (n) {
      if (!allowed.has(n[1])) throw new WorkflowError(t('workflow.spec.tpl.notUpstream', { where, tpl: `{{${ref}}}` }));
      continue;
    }
    const l = ref.match(/^loop\.(iteration|max|feedback|prev\.([\w-]+)\.output)$/);
    if (l) {
      if (!loopId) throw new WorkflowError(t('workflow.spec.tpl.loopOnly', { where, tpl: `{{${ref}}}` }));
      if (l[2] && s.loops.get(l[2]) !== loopId) throw new WorkflowError(t('workflow.spec.tpl.otherLoop', { where, tpl: `{{${ref}}}` }));
      continue;
    }
    throw new WorkflowError(t('workflow.spec.tpl.unknown', { where, tpl: `{{${ref}}}` }));
  }
}

const dur = (v: unknown, where: string) => {
  if (v === undefined) return;
  const ms = typeof v === 'string' ? parseDuration(v) : undefined;
  if (!ms || ms < 10_000 || ms > MAX_STEP_TIMEOUT_MS) throw new WorkflowError(t('workflow.spec.duration', { where }));
};

function checkNodeShape(n: any, where: string, inBody: boolean, v1: boolean): void {
  if (!n || typeof n !== 'object' || Array.isArray(n)) throw new WorkflowError(t('workflow.spec.mustBeObject', { where }));
  for (const k of Object.keys(n)) if (!NODE_KEYS.has(k)) throw new WorkflowError(t('workflow.spec.unknownFieldAt', { where, key: k }));
  if (typeof n.id !== 'string' || !NODE_RE.test(n.id)) throw new WorkflowError(t('workflow.spec.node.id', { where }));
  where = t('workflow.spec.whereId', { where, id: n.id });
  if (n.type !== undefined && !['agent', 'send', 'gate', 'loop'].includes(n.type)) throw new WorkflowError(t('workflow.spec.node.type', { where }));
  const kind = nodeKind(n);
  if (v1 && n.prompt === undefined && n.send === undefined) throw new WorkflowError(t('workflow.spec.node.promptOrSend', { where }));
  if (n.prompt !== undefined && n.send !== undefined) throw new WorkflowError(t('workflow.spec.node.promptOrSend', { where }));
  if (kind === 'agent' && n.prompt === undefined) throw new WorkflowError(t('workflow.spec.node.agentPrompt', { where }));
  if (kind === 'send' && n.send === undefined) throw new WorkflowError(t('workflow.spec.node.sendSend', { where }));
  if (kind === 'gate' && (n.prompt !== undefined || n.send !== undefined || !n.gate)) throw new WorkflowError(t('workflow.spec.node.gateOnly', { where }));
  if (kind === 'loop' && (n.prompt !== undefined || n.send !== undefined || !Array.isArray(n.body))) throw new WorkflowError(t('workflow.spec.node.loopBody', { where }));
  if (kind !== 'loop') for (const k of ['body', 'maxIterations', 'until', 'output']) if (n[k] !== undefined) throw new WorkflowError(t('workflow.spec.node.loopOnlyField', { where, field: k }));
  for (const f of ['prompt', 'send'] as const) {
    if (n[f] === undefined) continue;
    if (typeof n[f] !== 'string' || !n[f].trim() || n[f].length > 8000) throw new WorkflowError(t('workflow.spec.node.textLen', { where, field: f }));
  }
  if (n.title !== undefined && (typeof n.title !== 'string' || n.title.length > 80)) throw new WorkflowError(t('workflow.spec.node.title', { where }));
  if (kind !== 'agent') {
    for (const f of ['bot', 'agent', 'model', 'effort', 'cwd', 'timeout', 'result', 'retries', 'revisitTo', 'inputs'])
      if (n[f] !== undefined && !(kind === 'loop' && f === 'timeout')) throw new WorkflowError(t('workflow.spec.node.kindField', { where, kind, field: f }));
  }
  for (const f of ['bot', 'agent', 'model', 'effort'] as const) {
    if (n[f] !== undefined && (typeof n[f] !== 'string' || !/^[\w.:/@+-]{1,100}$/.test(n[f]))) throw new WorkflowError(t('workflow.spec.invalid', { where: `${where}.${f}` }));
  }
  if (n.cwd !== undefined && (typeof n.cwd !== 'string' || !/^(~|\/)/.test(n.cwd) || n.cwd.length > 500 || n.cwd.includes('\0'))) throw new WorkflowError(t('workflow.spec.node.cwd', { where }));
  if (n.target !== undefined && n.target !== 'here' && n.target !== 'topic') throw new WorkflowError(t('workflow.spec.node.target', { where }));
  dur(n.timeout, `${where}.timeout`);
  if (n.onError !== undefined && !['block', 'fail', 'continue', 'abort'].includes(n.onError)) throw new WorkflowError(t('workflow.spec.node.onError', { where }));
  if (n.retries !== undefined && (!Number.isInteger(n.retries) || n.retries < 0 || n.retries > 3)) throw new WorkflowError(t('workflow.spec.node.retries', { where }));
  if (n.abortMessage !== undefined && (typeof n.abortMessage !== 'string' || n.abortMessage.length > 500)) throw new WorkflowError(t('workflow.spec.node.abortMessage', { where }));
  if (n.trigger !== undefined) {
    const tr = n.trigger;
    const ok = tr === 'all' || tr === 'any' || tr === 'done' || (tr && typeof tr === 'object' && Number.isInteger(tr.quorum) && tr.quorum >= 1);
    if (!ok) throw new WorkflowError(t('workflow.spec.node.trigger', { where }));
  }
  if (n.inputs !== undefined && typeof n.inputs !== 'boolean' && !(Array.isArray(n.inputs) && n.inputs.every((x: unknown) => typeof x === 'string'))) throw new WorkflowError(t('workflow.spec.node.inputs', { where }));
  if (n.gate !== undefined && n.gate !== false) {
    if (inBody) throw new WorkflowError(t('workflow.spec.node.gateInBody', { where }));
    if (n.gate !== true) {
      const g = n.gate;
      if (!g || typeof g !== 'object' || Array.isArray(g)) throw new WorkflowError(t('workflow.spec.node.gateType', { where }));
      for (const k of Object.keys(g)) if (!['prompt', 'options', 'approvers', 'edit'].includes(k)) throw new WorkflowError(t('workflow.spec.unknownFieldAt', { where: `${where}.gate`, key: k }));
      if (g.prompt !== undefined && (typeof g.prompt !== 'string' || g.prompt.length > 2000)) throw new WorkflowError(t('workflow.spec.gate.prompt', { where }));
      if (g.options !== undefined) {
        if (!Array.isArray(g.options) || !g.options.length || g.options.length > 8) throw new WorkflowError(t('workflow.spec.gate.options', { where }));
        for (const o of g.options) if (typeof o !== 'string' || !o.trim() || o.length > 32) throw new WorkflowError(t('workflow.spec.gate.optionLen', { where }));
        if (new Set(g.options).size !== g.options.length) throw new WorkflowError(t('workflow.spec.gate.optionDup', { where }));
      }
      if (g.approvers !== undefined && (!Array.isArray(g.approvers) || !g.approvers.every((x: unknown) => Number.isSafeInteger(x)))) throw new WorkflowError(t('workflow.spec.gate.approvers', { where }));
      if (g.edit !== undefined && typeof g.edit !== 'boolean') throw new WorkflowError(t('workflow.spec.gate.edit', { where }));
    }
  }
  if (n.result !== undefined) {
    if (!n.result || typeof n.result !== 'object' || Array.isArray(n.result)) throw new WorkflowError(t('workflow.spec.result.object', { where }));
    const keys = Object.keys(n.result);
    if (!keys.length || keys.length > 16) throw new WorkflowError(t('workflow.spec.result.count', { where }));
    for (const [k, f] of Object.entries(n.result as Record<string, any>)) {
      if (!/^[\w-]{1,32}$/.test(k) || k === 'revisit' || k === 'reason') throw new WorkflowError(t('workflow.spec.result.name', { where, key: k }));
      if (!f || typeof f !== 'object') throw new WorkflowError(t('workflow.spec.result.fieldObject', { where, key: k }));
      if (f.type !== undefined && !['string', 'number', 'boolean'].includes(f.type)) throw new WorkflowError(t('workflow.spec.result.type', { where, key: k }));
      if (f.enum !== undefined && (!Array.isArray(f.enum) || !f.enum.length || f.enum.length > 16 || !f.enum.every((x: unknown) => typeof x === 'string' && x.length <= 64))) throw new WorkflowError(t('workflow.spec.result.enum', { where, key: k }));
      if (f.enum !== undefined && f.type !== undefined && f.type !== 'string') throw new WorkflowError(t('workflow.spec.result.enumString', { where, key: k }));
    }
  }
  if (n.revisitTo !== undefined) {
    if (inBody) throw new WorkflowError(t('workflow.spec.revisit.inBody', { where }));
    if (!Array.isArray(n.revisitTo) || !n.revisitTo.length || !n.revisitTo.every((x: unknown) => typeof x === 'string')) throw new WorkflowError(t('workflow.spec.revisit.ids', { where }));
  }
  if (n.depends !== undefined) {
    if (!Array.isArray(n.depends)) throw new WorkflowError(t('workflow.spec.depends.array', { where }));
    for (const d of n.depends) {
      if (typeof d === 'string') continue;
      if (!d || typeof d !== 'object' || typeof d.from !== 'string') throw new WorkflowError(t('workflow.spec.depends.item', { where }));
      for (const k of Object.keys(d)) if (k !== 'from' && k !== 'when') throw new WorkflowError(t('workflow.spec.unknownFieldAt', { where: `${where}.depends`, key: k }));
    }
  }
}

/** Validate a parsed definition; throws WorkflowError (zh-TW) on the first problem. */
export function validateWorkflow(raw: unknown, name: string): WorkflowDef {
  if (!NAME_RE.test(name)) throw new WorkflowError(t('workflow.spec.name', { name }));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkflowError(t('workflow.err.defObject'));
  const r = raw as any;
  for (const k of Object.keys(r)) if (!TOP_KEYS.has(k)) throw new WorkflowError(t('workflow.spec.unknownField', { key: k }));
  if (r.name !== undefined && r.name !== name) throw new WorkflowError(t('workflow.spec.nameMismatch', { name: r.name, file: name }));
  const v1 = r.steps !== undefined && r.nodes === undefined;
  if (r.steps !== undefined && r.nodes !== undefined) throw new WorkflowError(t('workflow.spec.stepsOrNodes'));
  if (v1) {
    if (!Array.isArray(r.steps) || !r.steps.length) throw new WorkflowError(t('workflow.spec.stepsEmpty'));
    for (const k of ['nodeTarget', 'concurrency', 'revisitBudget']) if (r[k] !== undefined) throw new WorkflowError(t('workflow.spec.v2Only', { key: k }));
  } else if (!Array.isArray(r.nodes) || !r.nodes.length) throw new WorkflowError(t('workflow.spec.nodesEmpty'));
  if (r.version !== undefined && r.version !== 1 && r.version !== 2) throw new WorkflowError(t('workflow.spec.version'));
  const d: any = v1 ? upgradeV1(r) : { ...r, version: r.version ?? 2 };
  if (d.description !== undefined && (typeof d.description !== 'string' || d.description.length > 500)) throw new WorkflowError(t('workflow.spec.description'));
  const params = new Set<string>();
  if (d.params !== undefined) {
    if (!d.params || typeof d.params !== 'object' || Array.isArray(d.params)) throw new WorkflowError(t('workflow.spec.paramsObject'));
    for (const [k, v] of Object.entries(d.params as Record<string, any>)) {
      if (!/^[\w-]{1,32}$/.test(k)) throw new WorkflowError(t('workflow.spec.paramName', { key: k }));
      if (!v || typeof v !== 'object') throw new WorkflowError(t('workflow.spec.paramObject', { key: k }));
      if (v.default !== undefined && typeof v.default !== 'string') throw new WorkflowError(t('workflow.spec.paramDefault', { key: k }));
      params.add(k);
    }
  }
  if (d.topic !== undefined && d.topic !== 'here' && d.topic !== 'new') throw new WorkflowError(t('workflow.spec.topic'));
  if (d.nodeTarget !== undefined && d.nodeTarget !== 'here' && d.nodeTarget !== 'topic') throw new WorkflowError(t('workflow.spec.nodeTarget'));
  if (d.concurrency !== undefined && (!Number.isInteger(d.concurrency) || d.concurrency < 1 || d.concurrency > 8)) throw new WorkflowError(t('workflow.spec.concurrency'));
  if (d.revisitBudget !== undefined) {
    const b = d.revisitBudget;
    if (!b || typeof b !== 'object' || Object.keys(b).some((k) => k !== 'perPair' && k !== 'perRun')) throw new WorkflowError(t('workflow.spec.revisitBudget'));
    for (const k of ['perPair', 'perRun']) if (b[k] !== undefined && (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 20)) throw new WorkflowError(t('workflow.spec.revisitBudgetRange', { key: k }));
  }
  dur(d.stepTimeout, 'stepTimeout');

  // Shapes, unique ids, size.
  const all: NodeDef[] = [];
  d.nodes.forEach((n: any, i: number) => {
    const where = v1 ? `steps[${i}]` : `nodes[${i}]`;
    checkNodeShape(n, where, false, v1);
    all.push(n);
    if (nodeKind(n) === 'loop') {
      if (!n.body.length) throw new WorkflowError(t('workflow.spec.bodyEmpty', { where: t('workflow.spec.whereId', { where, id: n.id }) }));
      n.body.forEach((b: any, j: number) => {
        checkNodeShape(b, `${where}.body[${j}]`, true, false);
        if (nodeKind(b) === 'loop') throw new WorkflowError(t('workflow.spec.loopNested', { where: `${where}.body[${j}]` }));
        if (nodeKind(b) === 'gate') throw new WorkflowError(t('workflow.spec.bodyGate', { where: `${where}.body[${j}]` }));
        all.push(b);
      });
    }
  });
  if (all.length > MAX_NODES) throw new WorkflowError(t('workflow.spec.maxNodes', { max: MAX_NODES }));
  const byId = new Map<string, NodeDef>();
  for (const n of all) {
    if (byId.has(n.id)) throw new WorkflowError(t(v1 ? 'workflow.spec.dupStepId' : 'workflow.spec.dupNodeId', { id: n.id }));
    byId.set(n.id, n);
  }
  const s: Scope = { def: d, params, byId, loops: loopOf(d) };

  // Edges stay inside their scope; no cycles.
  const checkScope = (scope: NodeDef[], label: string) => {
    const ids = new Set(scope.map((n) => n.id));
    for (const n of scope) {
      const seen = new Set<string>();
      for (const e of edgesOf(n)) {
        if (!ids.has(e.from)) throw new WorkflowError(t('workflow.spec.depNotInScope', { id: n.id, from: e.from, scope: label }));
        if (e.from === n.id) throw new WorkflowError(t('workflow.spec.selfDep', { id: n.id }));
        if (seen.has(e.from)) throw new WorkflowError(t('workflow.spec.depDup', { id: n.id, from: e.from }));
        seen.add(e.from);
      }
      if (typeof n.trigger === 'object' && n.trigger.quorum > edgesOf(n).length) throw new WorkflowError(t('workflow.spec.quorum', { id: n.id }));
    }
    topoOrder(scope);
  };
  checkScope(d.nodes, t('workflow.spec.scopeTop'));
  for (const n of d.nodes) if (n.body) checkScope(n.body, t('workflow.spec.scopeLoop', { id: n.id }));

  // Conditions, templates, references.
  for (const n of all) {
    const loopId = s.loops.get(n.id);
    const anc = ancestorsOf(d, n.id);
    const deps = edgesOf(n);
    const first = deps[0]?.from;
    const where = t(v1 ? 'workflow.spec.whereStep' : 'workflow.spec.whereNode', { id: n.id });
    for (const e of deps) if (e.when !== undefined) checkCondition(e.when, `${where}.depends(${e.from}).when`, s, new Set([e.from]), e.from);
    if (n.when !== undefined) checkCondition(n.when, `${where}.when`, s, anc, first);
    if (n.abortIf !== undefined) checkCondition(n.abortIf, `${where}.abortIf`, s, new Set([...anc, n.id]), n.id);
    for (const f of ['prompt', 'send'] as const) if (n[f] !== undefined) checkTemplate(n[f]!, `${where}.${f}`, s, anc, loopId);
    if (n.abortMessage) checkTemplate(n.abortMessage, `${where}.abortMessage`, s, new Set([...anc, n.id]), loopId);
    if (n.gate && typeof n.gate === 'object' && n.gate.prompt) checkTemplate(n.gate.prompt, `${where}.gate.prompt`, s, anc, loopId);
    if (Array.isArray(n.inputs)) for (const x of n.inputs) if (!anc.has(x)) throw new WorkflowError(t('workflow.spec.inputsNotUpstream', { where, x }));
    for (const x of n.revisitTo ?? []) if (!anc.has(x) || s.loops.has(x)) throw new WorkflowError(t('workflow.spec.revisitNotAncestor', { where, x }));
    if (n.body) {
      const u = n.until;
      if (u === undefined) throw new WorkflowError(t('workflow.spec.loopUntil', { where }));
      const bodyIds = new Set(n.body.map((b) => b.id));
      const un = u.node ?? u.step;
      if (!un || !bodyIds.has(un)) throw new WorkflowError(t('workflow.spec.untilNode', { where }));
      checkCondition(u, `${where}.until`, s, bodyIds, un);
      if (n.output !== undefined && !bodyIds.has(n.output)) throw new WorkflowError(t('workflow.spec.outputNode', { where }));
      if (n.maxIterations === undefined || !Number.isInteger(n.maxIterations) || n.maxIterations < 1 || n.maxIterations > MAX_LOOP_ITERATIONS)
        throw new WorkflowError(t('workflow.spec.maxIterations', { where, max: MAX_LOOP_ITERATIONS }));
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
    throw new WorkflowError(t('workflow.err.json', { error: e?.message || String(e) }));
  }
  return validateWorkflow(raw, name);
}

function readDefFile(dir: string, name: string): string {
  if (!NAME_RE.test(name)) throw new WorkflowError(t('workflow.spec.name', { name }));
  const file = path.join(dir, `${name}.json`);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(file);
  } catch {
    throw new WorkflowError(t('workflow.spec.notFoundFile', { name, file }), 'not_found');
  }
  if (!st.isFile()) throw new WorkflowError(t('workflow.spec.notRegular', { file }));
  if (st.size > MAX_FILE) throw new WorkflowError(t('workflow.spec.tooBig', { file }));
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
    throw new WorkflowError(t('workflow.err.json', { error: e?.message || String(e) }));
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
  if (!o.overwrite && fs.existsSync(file)) throw new WorkflowError(t('workflow.spec.exists', { name }));
  try {
    if (fs.lstatSync(file).isSymbolicLink()) throw new WorkflowError(t('workflow.spec.symlink', { file }));
  } catch (e) {
    if (e instanceof WorkflowError) throw e;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(stripName(def), null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
  return v;
}

export function deleteWorkflow(dir: string, name: string): void {
  if (!NAME_RE.test(name)) throw new WorkflowError(t('workflow.spec.nameBad', { name }));
  const file = path.join(dir, `${name}.json`);
  if (!fs.existsSync(file)) throw new WorkflowError(t('workflow.spec.notFound', { name }), 'not_found');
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
  return v.length > max ? v.slice(0, max) + '\n' + t('workflow.spec.truncated') : v;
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
  for (const k of Object.keys(given)) if (!def.params?.[k]) throw new WorkflowError(t('workflow.spec.unknownParam', { name: def.name, key: k, list: Object.keys(def.params ?? {}).join(', ') || t('workflow.none') }));
  for (const [k, p] of Object.entries(def.params ?? {})) {
    const v = given[k] ?? p.default;
    if (v === undefined && p.required) throw new WorkflowError(t('workflow.spec.missingParam', { key: k, desc: p.description ? t('workflow.paren', { text: p.description }) : '' }));
    if (v !== undefined) {
      if (v.length > 2000) throw new WorkflowError(t('workflow.spec.paramTooLong', { key: k }));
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
  if (!v) return t('workflow.spec.result.noJson', { fields: Object.keys(fields).join(', ') });
  for (const [k, f] of Object.entries(fields)) {
    const x = v[k];
    if (x === undefined || x === null) {
      if (f.required !== false) return t('workflow.spec.result.missing', { key: k });
      continue;
    }
    const type = f.type ?? (f.enum ? 'string' : undefined);
    if (type && typeof x !== type) return t('workflow.spec.result.typeWrong', { key: k, type });
    if (f.enum && !f.enum.includes(String(x))) return t('workflow.spec.result.enumWrong', { key: k, values: f.enum.join(' / ') });
  }
  return undefined;
}

/** The instruction appended to a prompt for a structured result / revisit. */
export function resultInstruction(n: NodeDef): string {
  const parts: string[] = [];
  if (n.result) {
    const fields = Object.entries(n.result).map(([k, f]) => {
      const type = f.enum ? f.enum.map((x) => JSON.stringify(x)).join(' | ') : (f.type ?? 'string');
      return `  "${k}": ${type}${f.required === false ? t('workflow.spec.instr.optional') : ''}${f.description ? ` // ${f.description}` : ''}`;
    });
    parts.push(t('workflow.spec.instr.json', { fields: fields.join(',\n') }));
  }
  if (n.revisitTo?.length) {
    parts.push(t('workflow.spec.instr.revisit', { ids: n.revisitTo.join(t('workflow.listSep')), other: n.result ? t('workflow.spec.instr.otherFields') : '' }));
  }
  return parts.join('\n');
}
