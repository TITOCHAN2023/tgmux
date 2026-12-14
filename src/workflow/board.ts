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

export const NODE_LABEL: Record<NodeStatus, string> = {
  pending: '等待中',
  gate: '等待核准',
  queued: '排隊中',
  running: '執行中',
  ok: '完成',
  error: '失敗',
  blocked: '受阻',
  skipped: '略過',
  rejected: '已拒絕',
  cancelled: '已取消',
};

export const RUN_LABEL: Record<RunStatus, string> = { running: '執行中', ok: '完成', failed: '失敗', aborted: '已中止', cancelled: '已取消', interrupted: 'daemon 重啟而中斷' };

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
  const t = triggerOf(n);
  if (t === 'all' || edgesOf(n).length < 2) return '';
  if (t === 'any') return '（任一完成）';
  if (t === 'done') return '（全部結束）';
  return `（至少 ${t.quorum} 個）`;
}

function condText(c: any): string {
  const node = c.node ?? c.step;
  const subj = c.param ? `參數 ${c.param}` : node ? `${node}${c.field ? `.${c.field}` : ''}` : (c.field ?? '');
  const op = ['contains', 'matches', 'equals', 'notEquals', 'gt', 'gte', 'lt', 'lte', 'status'].find((k) => c[k] !== undefined)!;
  const sym: Record<string, string> = { contains: '包含', matches: '符合', equals: '=', notEquals: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤', status: '狀態 =' };
  return `${c.not ? '非 ' : ''}${subj.trim() ? subj + ' ' : ''}${sym[op]} ${JSON.stringify(c[op])}`;
}

function nodeLine(n: NodeDef, def: WorkflowDef): string {
  const kind = nodeKind(n);
  const deps = edgesOf(n).map((e) => (e.when ? `${e.from}[${condText(e.when)}]` : e.from));
  const where = (n.target ?? def.nodeTarget ?? 'here') === 'topic' ? '新話題' : '這裡';
  const who = kind === 'agent' ? [n.bot, n.agent, n.model, n.effort].filter(Boolean).join('/') : '';
  const bits = [
    kind === 'send' ? '發訊息' : kind === 'gate' ? '人工決定' : kind === 'loop' ? `迴圈 ≤${n.maxIterations} 輪，直到 ${condText(n.until)}` : `agent${who ? `（${who}）` : ''} · ${where}`,
    gateOf(n) && kind !== 'gate' ? '需核准' : '',
    n.result ? `結果欄位 ${Object.keys(n.result).join(',')}` : '',
    n.revisitTo?.length ? `可退回 ${n.revisitTo.join(',')}` : '',
    n.when ? `條件 ${condText(n.when)}` : '',
  ].filter(Boolean);
  return `${n.id}${n.title ? `「${n.title}」` : ''}${deps.length ? ` ← ${deps.join(', ')}${triggerText(n)}` : ''} — ${bits.join(' · ')}`;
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
  const head = [def.description, def.params && Object.keys(def.params).length ? `參數：${Object.entries(def.params).map(([k, p]) => `${k}${p.default !== undefined ? `=${p.default}` : p.required ? '（必填）' : ''}`).join(' ')}` : ''].filter(Boolean);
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
      n.bot && n.bot !== '' ? `（${escapeHtml(n.bot)}）` : '',
      n.iteration && n.maxIterations && !n.loop ? ` ↻ 第 ${n.iteration}/${n.maxIterations} 輪` : '',
      n.attempt > 1 && !n.maxIterations ? ` · 第 ${n.attempt} 次` : '',
      dur(n.startedAt, TERMINAL.has(n.status) ? n.finishedAt : undefined),
      n.status === 'running' || n.status === 'queued' || n.status === 'gate' || n.status === 'blocked' ? `（${NODE_LABEL[n.status]}）` : '',
      n.choice ? ` → ${escapeHtml(n.choice)}` : '',
      link ? ` <a href="${link}">話題</a>` : '',
      n.block?.reason && n.status === 'blocked' ? `：${escapeHtml(n.block.reason.slice(0, 120))}` : n.error && n.status === 'error' ? `：${escapeHtml(n.error.slice(0, 120))}` : '',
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
        if (b) lines.push(line(b, '　　'));
      }
    }
  }
  const head = `🧩 Workflow <b>${escapeHtml(run.workflow)}</b>（run <code>${run.id}</code>）${run.status === 'running' ? ` — ${done}/${top.length}` : ` — ${RUN_LABEL[run.status]}${dur(run.startedAt, run.finishedAt)}`}`;
  return [head, ...lines, run.reason && run.status !== 'running' ? `\n${escapeHtml(run.reason)}` : ''].filter(Boolean).join('\n');
}
