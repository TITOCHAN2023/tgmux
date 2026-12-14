import { t, tDyn, type Locale } from '../i18n/index.js';
import { escapeHtml } from '../render.js';
import { edgesOf, gateOf, nodeKind, topoOrder, triggerOf, type NodeDef, type WorkflowDef } from './spec.js';

/**
 * Text renderings of a workflow: the progress board (edited in place), node cards, and the
 * plain DAG summary shown on draft confirmation cards and in `tgmux workflow show`.
 */

export type NodeStatus = 'pending' | 'gate' | 'queued' | 'running' | 'ok' | 'error' | 'blocked' | 'skipped' | 'rejected' | 'cancelled';
export type RunStatus = 'running' | 'ok' | 'failed' | 'aborted' | 'cancelled' | 'interrupted';

export const NODE_ICON: Record<NodeStatus, string> = {
  pending: '⬜',
  gate: '🛂',
  queued: '⏳',
  running: '🔄',
  ok: '✅',
  error: '❌',
  blocked: '⚠️',
  skipped: '⏭',
  rejected: '🚫',
  cancelled: '⏹',
};

const NODE_STATUSES: NodeStatus[] = ['pending', 'gate', 'queued', 'running', 'ok', 'error', 'blocked', 'skipped', 'rejected', 'cancelled'];
const RUN_STATUSES: RunStatus[] = ['running', 'ok', 'failed', 'aborted', 'cancelled', 'interrupted'];

export function nodeLabel(s: NodeStatus, loc?: Locale): string {
  return tDyn(`workflow.status.node.${s}`, undefined, s, loc);
}

export function runLabel(s: RunStatus, loc?: Locale): string {
  return tDyn(`workflow.status.run.${s}`, undefined, s, loc);
}

/** Label maps in the current locale (getters, evaluated on access). */
function labelMap<K extends string>(keys: K[], fn: (k: K) => string): Record<K, string> {
  return Object.defineProperties({} as Record<K, string>, Object.fromEntries(keys.map((k) => [k, { get: () => fn(k), enumerable: true }])));
}

export const NODE_LABEL: Record<NodeStatus, string> = labelMap(NODE_STATUSES, (s) => nodeLabel(s));

export const RUN_LABEL: Record<RunStatus, string> = labelMap(RUN_STATUSES, (s) => runLabel(s));

export const TERMINAL = new Set<NodeStatus>(['ok', 'error', 'skipped', 'rejected', 'cancelled']);

export function fmtDur(ms: number): string {
  if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
  if (ms < 3600_000) return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
  return `${Math.floor(ms / 3600_000)}h${Math.round((ms % 3600_000) / 60_000)}m`;
}

/** https://t.me/c/<internal id>/<thread> for supergroup topics. */
export function topicLink(chatId: number, threadId: number | undefined): string | undefined {
  const s = String(chatId);
  return s.startsWith('-100') && threadId ? `https://t.me/c/${s.slice(4)}/${threadId}` : undefined;
}

function triggerText(n: NodeDef): string {
  const trig = triggerOf(n);
  if (trig === 'all' || edgesOf(n).length < 2) return '';
  if (trig === 'any') return t('workflow.board.trigger.any');
  if (trig === 'done') return t('workflow.board.trigger.done');
  return t('workflow.board.trigger.quorum', { n: trig.quorum });
}

function condText(c: any): string {
  const node = c.node ?? c.step;
  const subj = c.param ? t('workflow.board.cond.param', { name: c.param }) : node ? `${node}${c.field ? `.${c.field}` : ''}` : (c.field ?? '');
  const op = ['contains', 'matches', 'equals', 'notEquals', 'gt', 'gte', 'lt', 'lte', 'status'].find((k) => c[k] !== undefined)!;
  const sym: Record<string, string> = { contains: t('workflow.board.cond.contains'), matches: t('workflow.board.cond.matches'), equals: '=', notEquals: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', status: t('workflow.board.cond.status') };
  return `${c.not ? t('workflow.board.cond.not') : ''}${subj.trim() ? subj + ' ' : ''}${sym[op]} ${JSON.stringify(c[op])}`;
}

function nodeLine(n: NodeDef, def: WorkflowDef): string {
  const kind = nodeKind(n);
  const deps = edgesOf(n).map((e) => (e.when ? `${e.from}[${condText(e.when)}]` : e.from));
  const where = (n.target ?? def.nodeTarget ?? 'here') === 'topic' ? t('workflow.board.where.topic') : t('workflow.board.where.here');
  const who = kind === 'agent' ? [n.bot, n.agent, n.model, n.effort].filter(Boolean).join('/') : '';
  const bits = [
    kind === 'send'
      ? t('workflow.board.kind.send')
      : kind === 'gate'
        ? t('workflow.board.kind.gate')
        : kind === 'loop'
          ? t('workflow.board.kind.loop', { n: n.maxIterations, cond: condText(n.until) })
          : `agent${who ? t('workflow.paren', { text: who }) : ''} · ${where}`,
    gateOf(n) && kind !== 'gate' ? t('workflow.board.needsApproval') : '',
    n.result ? t('workflow.board.resultFields', { fields: Object.keys(n.result).join(',') }) : '',
    n.revisitTo?.length ? t('workflow.board.revisitTo', { ids: n.revisitTo.join(',') }) : '',
    n.when ? t('workflow.board.when', { cond: condText(n.when) }) : '',
  ].filter(Boolean);
  return `${n.id}${n.title ? t('workflow.quote', { text: n.title }) : ''}${deps.length ? ` ← ${deps.join(', ')}${triggerText(n)}` : ''} — ${bits.join(' · ')}`;
}

/** Plain-text DAG summary (one line per node, loop bodies indented). */
export function describeDef(def: WorkflowDef): string {
  const lines: string[] = [];
  const byId = new Map(def.nodes.map((n) => [n.id, n]));
  for (const id of topoOrder(def.nodes)) {
    const n = byId.get(id)!;
    lines.push(`• ${nodeLine(n, def)}`);
    if (n.body) {
      const b = new Map(n.body.map((x) => [x.id, x]));
      for (const bid of topoOrder(n.body)) lines.push(`    ◦ ${nodeLine(b.get(bid)!, def)}`);
    }
  }
  const head = [def.description, def.params && Object.keys(def.params).length ? t('workflow.board.params', { list: Object.entries(def.params).map(([k, p]) => `${k}${p.default !== undefined ? `=${p.default}` : p.required ? t('workflow.board.required') : ''}`).join(' ') }) : ''].filter(Boolean);
  return [...head, ...lines].join('\n');
}

export interface BoardNode {
  id: string;
  status: NodeStatus;
  loop?: string;
  iteration?: number;
  maxIterations?: number;
  attempt: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  bot?: string;
  threadId?: number;
  choice?: string;
  block?: { reason: string };
}

export interface BoardRun {
  id: string;
  workflow: string;
  status: RunStatus;
  startedAt: number;
  finishedAt?: number;
  reason?: string;
  target: { chatId: number; threadId?: number };
  def?: WorkflowDef;
  nodes: BoardNode[];
}

/** The progress board (HTML). */
export function boardHtml(run: BoardRun): string {
  const dur = (a?: number, b?: number) => (a && b ? ` · ${fmtDur(b - a)}` : '');
  const byId = new Map(run.nodes.map((n) => [n.id, n]));
  const top = run.nodes.filter((n) => !n.loop);
  const done = top.filter((n) => TERMINAL.has(n.status)).length;
  const order = (() => {
    try {
      return run.def ? topoOrder(run.def.nodes) : top.map((n) => n.id);
    } catch {
      return top.map((n) => n.id);
    }
  })();
  const defs = new Map(run.def ? run.def.nodes.flatMap((n) => [n, ...(n.body ?? [])]).map((n) => [n.id, n] as const) : []);
  const line = (n: BoardNode, indent: string) => {
    const d = defs.get(n.id);
    const link = n.threadId ? topicLink(run.target.chatId, n.threadId) : undefined;
    const name = `<code>${escapeHtml(n.id)}</code>${d?.title ? ` ${escapeHtml(d.title)}` : ''}`;
    const extra = [
      n.bot && n.bot !== '' ? t('workflow.paren', { text: escapeHtml(n.bot) }) : '',
      n.iteration && n.maxIterations && !n.loop ? t('workflow.board.round', { i: n.iteration, max: n.maxIterations }) : '',
      n.attempt > 1 && !n.maxIterations ? t('workflow.board.attempt', { n: n.attempt }) : '',
      dur(n.startedAt, TERMINAL.has(n.status) ? n.finishedAt : undefined),
      n.status === 'running' || n.status === 'queued' || n.status === 'gate' || n.status === 'blocked' ? t('workflow.paren', { text: nodeLabel(n.status) }) : '',
      n.choice ? ` → ${escapeHtml(n.choice)}` : '',
      link ? ` <a href="${link}">${t('workflow.board.topicLink')}</a>` : '',
      n.block?.reason && n.status === 'blocked'
        ? t('workflow.colon', { text: escapeHtml(n.block.reason.slice(0, 120)) })
        : n.error && n.status === 'error'
          ? t('workflow.colon', { text: escapeHtml(n.error.slice(0, 120)) })
          : '',
    ].join('');
    return `${indent}${NODE_ICON[n.status]} ${name}${extra}`;
  };
  const lines: string[] = [];
  for (const id of order) {
    const n = byId.get(id);
    if (!n) continue;
    lines.push(line(n, ''));
    const body = run.nodes.filter((x) => x.loop === id);
    if (body.length && (n.status === 'running' || n.status === 'blocked' || TERMINAL.has(n.status))) {
      const bdef = defs.get(id)?.body;
      const border = bdef ? topoOrder(bdef) : body.map((x) => x.id);
      for (const bid of border) {
        const b = byId.get(bid);
        if (b) lines.push(line(b, t('workflow.board.indent')));
      }
    }
  }
  const head = t('workflow.board.head', { name: escapeHtml(run.workflow), id: run.id, tail: run.status === 'running' ? ` — ${done}/${top.length}` : ` — ${runLabel(run.status)}${dur(run.startedAt, run.finishedAt)}` });
  return [head, ...lines, run.reason && run.status !== 'running' ? `\n${escapeHtml(run.reason)}` : ''].filter(Boolean).join('\n');
}
