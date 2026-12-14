/**
 * Status panel of a streaming reply (botmux-style status card, as Telegram HTML):
 * a header line (state, agent, elapsed, current tool), a compact tool timeline,
 * and a thinking snippet. Pure functions; ReplyStream owns the state.
 */
import { escapeHtml } from './render.js';

export type Phase = 'thinking' | 'tool' | 'writing' | 'waiting' | 'done' | 'error' | 'interrupted';

/**
 * Header colors follow botmux's stream-status palette (card-builder / stream-status-palette):
 * working blue, needs-you yellow, idle/done green, stalled/failed red, interrupted orange.
 * Telegram has no colored headers, so the color is the leading circle.
 */
export const PHASE_LABEL: Record<Phase, string> = {
  thinking: '🔵 思考中',
  tool: '🔵 執行工具',
  writing: '🔵 回覆中',
  waiting: '🟡 等待你的回應',
  done: '🟢 完成',
  error: '🔴 出錯',
  interrupted: '🟠 已中斷',
};

/** botmux "stalled": shown instead of the phase when nothing happened for a while. */
export const STALLED_LABEL = '⚠️ 長時間無進展';

/** No output / tool event for this long while busy = stalled (botmux shows 「长时间无进展」). */
export const STALL_MS = 120_000;

/** Tool calls that run a sub-agent: Claude Task / Agent, Codex collab agents. */
export function isSubtask(summary: string): boolean {
  return /^(?:🔧\s*)?(?:Task|Agent|spawn_?agent|collab(?:[_ ]?agent)?|subagent)\b/i.test(summary);
}

export interface ToolEntry {
  /** One-line summary, e.g. "Bash: npm test" (a leading "🔧 " is stripped). */
  s: string;
  id?: string;
  /** undefined = result not known (yet). */
  ok?: boolean;
}

export interface StatusModel {
  phase: Phase;
  agent?: string;
  elapsedMs: number;
  tools: ToolEntry[];
  /** Show the tool timeline, current tool and thinking (/cot). */
  showTools: boolean;
  /** Latest thinking text (tail is shown). */
  thinking?: string;
  /** Short note for the header (error message, "累計 $0.12"). */
  note?: string;
  /** Time since the last output / tool event, when it is past STALL_MS (running only). */
  stalledMs?: number;
  /** Hint line under a stalled header (which buttons to try). */
  stallHint?: string;
}

/** Sub-agent tool calls still in flight. */
export function runningSubtasks(m: Pick<StatusModel, 'tools'>): number {
  return m.tools.filter((t) => t.ok === undefined && isSubtask(t.s)).length;
}

export function isStalled(m: StatusModel): boolean {
  return isRunning(m.phase) && m.phase !== 'waiting' && (m.stalledMs ?? 0) >= STALL_MS;
}

export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

function clip(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? one.slice(0, n - 1) + '…' : one;
}

export function toolText(s: string): string {
  return s.replace(/^🔧\s*/, '');
}

export function isRunning(p: Phase): boolean {
  return p !== 'done' && p !== 'error' && p !== 'interrupted';
}

/** "<b>🔧 執行工具</b> · claude · 1m05s · <code>Bash: npm test</code>" */
export function statusHeader(m: StatusModel, argMax = 60): string {
  const stalled = isStalled(m);
  const parts = [`<b>${stalled ? STALLED_LABEL : PHASE_LABEL[m.phase]}</b>`];
  if (stalled) parts.push(`最後動作 ${Math.floor(m.stalledMs! / 60_000)}m 前`);
  if (m.agent) parts.push(escapeHtml(m.agent));
  parts.push(fmtElapsed(m.elapsedMs));
  const subs = isRunning(m.phase) ? runningSubtasks(m) : 0;
  if (subs) parts.push(`🧩 子任務 ${subs} 個執行中`);
  const cur = m.tools[m.tools.length - 1];
  if (m.phase === 'tool' && cur && m.showTools && argMax > 0) parts.push(`<code>${escapeHtml(clip(toolText(cur.s), argMax))}</code>`);
  if (!isRunning(m.phase) && m.tools.length) parts.push(`${m.tools.length} 個工具`);
  if (m.note) parts.push(escapeHtml(clip(m.note, 200)));
  return parts.join(' · ');
}

/** Last `maxShown` tool calls with ✓/✗, older ones collapsed into one line. Empty string when none. */
export function toolTimeline(m: StatusModel, maxShown = 6, lineMax = 80): string {
  if (!m.showTools || !m.tools.length || maxShown <= 0) return '';
  const shown = m.tools.slice(-maxShown);
  const hidden = m.tools.length - shown.length;
  const running = isRunning(m.phase);
  const lines = shown.map((t, i) => {
    const last = i === shown.length - 1;
    const mark = t.ok === true ? '✓' : t.ok === false ? '✗' : running && last && m.phase === 'tool' ? '▸' : '•';
    return `${mark} ${escapeHtml(clip(toolText(t.s), lineMax))}`;
  });
  if (hidden > 0) {
    const failed = m.tools.slice(0, hidden).filter((t) => t.ok === false).length;
    lines.unshift(`<i>…另外 ${hidden} 個工具${failed ? `（${failed} 個失敗）` : ''}</i>`);
  }
  return `<blockquote expandable>${lines.join('\n')}</blockquote>`;
}

/** Italic blockquote with the tail of the thinking text. Empty string when none. */
export function thinkingBlock(text: string | undefined, max = 400): string {
  const t = (text ?? '').replace(/\n{3,}/g, '\n\n').trim();
  if (!t) return '';
  const tail = t.length > max ? '…' + t.slice(-(max - 1)).replace(/^\S*\s/, '') : t;
  return `<blockquote expandable><i>💭 ${escapeHtml(tail)}</i></blockquote>`;
}

/**
 * Header + timeline + thinking, within `budget` characters (HTML). Degrades step by
 * step: fewer tools, shorter thinking, no thinking, no timeline, shorter header.
 */
export function statusPanel(m: StatusModel, budget: number): string {
  const tries: [number, number, number][] = [
    [6, 400, 60],
    [4, 200, 60],
    [3, 0, 60],
    [1, 0, 40],
    [0, 0, 30],
    [0, 0, 0],
  ];
  for (const [tools, think, arg] of tries) {
    const parts = [statusHeader(m, arg)];
    if (isStalled(m) && m.stallHint && arg > 0) parts.push(`<i>${escapeHtml(m.stallHint)}</i>`);
    const tl = toolTimeline(m, tools);
    if (tl) parts.push(tl);
    // While the reply text streams, it speaks for itself.
    if (think && m.showTools && isRunning(m.phase) && m.phase !== 'writing') {
      const th = thinkingBlock(m.thinking, think);
      if (th) parts.push(th);
    }
    const s = parts.join('\n');
    if (s.length <= budget) return s;
  }
  return `<b>${isStalled(m) ? STALLED_LABEL : PHASE_LABEL[m.phase]}</b>`;
}
