/**
 * Tool-span ledger for the 數據洞察 page (botmux #/insights, reduced).
 *
 * Writers call `record(ToolEvent)` (the daemon wires it to the event bus `tool.finished`
 * once that exists; see docs/dashboard-api.md). Storage mirrors the usage ledger:
 *   <TGMUX_HOME>/insights/tools-YYYY-MM-DD.jsonl   (0600, one ToolEvent per line)
 */
import fs from 'node:fs';
import path from 'node:path';

export interface ToolEvent {
  /** End time (ms). */
  at: number;
  sessionId: string;
  bot?: string;
  chatId?: number;
  agent?: string;
  /** Working directory (project). */
  cwd?: string;
  /** Tool name as the CLI reports it (Read, Edit, Bash, ...). */
  tool: string;
  ok: boolean;
  durationMs?: number;
  /** Short target: file path, command head, URL (truncated, never full output). */
  target?: string;
  error?: string;
}

/** A span slower than this counts as "slow". */
export const SLOW_MS = 30_000;
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'read', 'grep', 'glob', 'list', 'view', 'search']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit', 'write', 'apply_patch', 'patch']);

function day(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export class InsightsLedger {
  constructor(readonly dir: string) {}

  record(e: ToolEvent): void {
    if (!e || typeof e.tool !== 'string' || typeof e.sessionId !== 'string') return;
    const clean: ToolEvent = {
      at: Number.isFinite(e.at) ? e.at : Date.now(),
      sessionId: e.sessionId.slice(0, 64),
      tool: e.tool.slice(0, 64),
      ok: !!e.ok,
      ...(e.bot ? { bot: String(e.bot).slice(0, 32) } : {}),
      ...(Number.isSafeInteger(e.chatId) ? { chatId: e.chatId } : {}),
      ...(e.agent ? { agent: String(e.agent).slice(0, 64) } : {}),
      ...(e.cwd ? { cwd: String(e.cwd).slice(0, 512) } : {}),
      ...(Number.isFinite(e.durationMs) ? { durationMs: Math.max(0, Math.round(e.durationMs!)) } : {}),
      ...(e.target ? { target: String(e.target).slice(0, 200) } : {}),
      ...(e.error ? { error: String(e.error).slice(0, 200) } : {}),
    };
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(path.join(this.dir, `tools-${day(clean.at)}.jsonl`), JSON.stringify(clean) + '\n', { mode: 0o600 });
  }

  read(since: number, until = Date.now()): ToolEvent[] {
    let files: string[] = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => /^tools-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
    } catch {
      return [];
    }
    const from = day(since);
    const to = day(until);
    const out: ToolEvent[] = [];
    for (const f of files.sort()) {
      const d = f.slice(6, 16);
      if (d < from || d > to) continue;
      for (const line of fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const e = JSON.parse(line) as ToolEvent;
          if (e.at >= since && e.at <= until) out.push(e);
        } catch {
          // torn line
        }
      }
    }
    return out;
  }
}

export interface InsightsSummary {
  overview: { sessions: number; spans: number; failed: number; slow: number; readEditRatio: number | null; totalMs: number };
  tools: { tool: string; count: number; failed: number; totalMs: number; maxMs: number }[];
  sessions: { sessionId: string; agent?: string; cwd?: string; spans: number; failed: number; slow: number; totalMs: number; lastAt: number }[];
  hotspots: {
    failingTargets: { target: string; tool: string; failures: number; sessions: number }[];
    projects: { cwd: string; spans: number; failed: number; totalMs: number }[];
  };
}

/** Pure aggregation (tests). */
export function summarizeInsights(events: ToolEvent[]): InsightsSummary {
  const tools = new Map<string, InsightsSummary['tools'][number]>();
  const sessions = new Map<string, InsightsSummary['sessions'][number]>();
  const targets = new Map<string, { target: string; tool: string; failures: number; sessions: Set<string> }>();
  const projects = new Map<string, InsightsSummary['hotspots']['projects'][number]>();
  let failed = 0;
  let slow = 0;
  let reads = 0;
  let edits = 0;
  let totalMs = 0;
  for (const e of events) {
    const ms = e.durationMs ?? 0;
    totalMs += ms;
    if (!e.ok) failed++;
    if (ms >= SLOW_MS) slow++;
    if (READ_TOOLS.has(e.tool)) reads++;
    if (EDIT_TOOLS.has(e.tool)) edits++;
    const t = tools.get(e.tool) ?? { tool: e.tool, count: 0, failed: 0, totalMs: 0, maxMs: 0 };
    t.count++;
    if (!e.ok) t.failed++;
    t.totalMs += ms;
    t.maxMs = Math.max(t.maxMs, ms);
    tools.set(e.tool, t);
    const s = sessions.get(e.sessionId) ?? { sessionId: e.sessionId, agent: e.agent, cwd: e.cwd, spans: 0, failed: 0, slow: 0, totalMs: 0, lastAt: 0 };
    s.spans++;
    if (!e.ok) s.failed++;
    if (ms >= SLOW_MS) s.slow++;
    s.totalMs += ms;
    s.lastAt = Math.max(s.lastAt, e.at);
    sessions.set(e.sessionId, s);
    if (!e.ok && e.target) {
      const k = `${e.tool}\u0000${e.target}`;
      const h = targets.get(k) ?? { target: e.target, tool: e.tool, failures: 0, sessions: new Set<string>() };
      h.failures++;
      h.sessions.add(e.sessionId);
      targets.set(k, h);
    }
    if (e.cwd) {
      const p = projects.get(e.cwd) ?? { cwd: e.cwd, spans: 0, failed: 0, totalMs: 0 };
      p.spans++;
      if (!e.ok) p.failed++;
      p.totalMs += ms;
      projects.set(e.cwd, p);
    }
  }
  return {
    overview: { sessions: sessions.size, spans: events.length, failed, slow, readEditRatio: edits ? Math.round((reads / edits) * 10) / 10 : null, totalMs },
    tools: [...tools.values()].sort((a, b) => b.count - a.count),
    sessions: [...sessions.values()].sort((a, b) => b.lastAt - a.lastAt),
    hotspots: {
      failingTargets: [...targets.values()]
        .filter((t) => t.failures > 1)
        .map((t) => ({ target: t.target, tool: t.tool, failures: t.failures, sessions: t.sessions.size }))
        .sort((a, b) => b.failures - a.failures)
        .slice(0, 30),
      projects: [...projects.values()].sort((a, b) => b.spans - a.spans).slice(0, 30),
    },
  };
}
