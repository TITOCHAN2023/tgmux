import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { UsageDelta } from '../runners/types.js';
import { appendPrivate, readNoFollow } from '../secure-fs.js';
import { t } from '../i18n/index.js';

/**
 * Usage ledger (aligned with botmux's): append-only daily JSONL files
 *   $TGMUX_HOME/usage/usage-YYYY-MM-DD.jsonl   (UTC date, 0600)
 * one self-describing line per turn with the token deltas reported by the CLI
 * plus the session's cumulative totals, and zero-delta `kind:"ownership"`
 * markers at spawn / when the CLI session id is first learned.
 *
 * Only numbers the CLI reported are recorded; nothing is estimated from text.
 * Consumers dedupe by (bot, recordId), skip ownership markers, and sum the delta
 * fields (never the total* fields).
 */

export interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Only present once the CLI reported a cost. */
  costUsd?: number;
}

/** Who/where a turn ran; copied into every record so one line stands alone. */
export interface UsageContext {
  /** Bot id (Telegram bot user id, or "console"). */
  bot: string;
  sessionId: string;
  /** Agent id (key of config.agents), botmux's cliId. */
  agent: string;
  cliSessionId?: string;
  chatId: number;
  threadId?: number;
  title?: string;
  cwd?: string;
  /** Telegram user id whose message triggered the turn (attribution only). */
  callerId?: number;
}

export interface UsageRecord extends UsageContext {
  v: 1;
  /** Zero-delta marker, not an accounting event. */
  kind?: 'ownership';
  recordId: string;
  /** ISO time. */
  ts: string;
  model?: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd?: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  totalCostUsd?: number;
  /** Estimated from the configured price table (src/usage/pricing.ts) when the CLI reported no cost. Not authoritative. */
  estCostUsd?: number;
  /** Which price-table entry produced estCostUsd, e.g. "model:claude-sonnet-*". */
  priceKey?: string;
  contextUsed?: number;
  contextWindow?: number;
}

export const ZERO_TOTALS: UsageTotals = Object.freeze({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }) as UsageTotals;

const nonNeg = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);
const int = (n: unknown): number => Math.round(nonNeg(n));

/** Sanitized token deltas of one usage event (negative / non-numeric values become 0). */
export function deltaOf(u: UsageDelta): UsageTotals {
  const d: UsageTotals = {
    inputTokens: int(u.inputTokens),
    outputTokens: int(u.outputTokens),
    cacheReadTokens: int(u.cacheReadTokens),
    cacheWriteTokens: int(u.cacheWriteTokens),
  };
  if (nonNeg(u.costUsd)) d.costUsd = nonNeg(u.costUsd);
  return d;
}

export function hasTokens(d: UsageTotals): boolean {
  return d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheWriteTokens > 0 || !!d.costUsd;
}

export function addTotals(a: UsageTotals | undefined, b: UsageTotals): UsageTotals {
  const base = a ?? ZERO_TOTALS;
  const out: UsageTotals = {
    inputTokens: base.inputTokens + b.inputTokens,
    outputTokens: base.outputTokens + b.outputTokens,
    cacheReadTokens: base.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: base.cacheWriteTokens + b.cacheWriteTokens,
  };
  if (base.costUsd !== undefined || b.costUsd !== undefined) out.costUsd = (base.costUsd ?? 0) + (b.costUsd ?? 0);
  return out;
}

/** UTC date of a timestamp, YYYY-MM-DD. */
export function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const FILE_RE = /^usage-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export class UsageLedger {
  constructor(readonly dir: string) {}

  fileFor(ms: number): string {
    return path.join(this.dir, `usage-${utcDay(ms)}.jsonl`);
  }

  private append(rec: UsageRecord, now: number): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    appendPrivate(this.fileFor(now), JSON.stringify(rec) + '\n');
  }

  private base(ctx: UsageContext, now: number, totals: UsageTotals): Omit<UsageRecord, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'> {
    const clean = Object.fromEntries(Object.entries(ctx).filter(([, v]) => v !== undefined && v !== '')) as unknown as UsageContext;
    return {
      v: 1,
      recordId: crypto.randomUUID(),
      ts: new Date(now).toISOString(),
      ...clean,
      totalInputTokens: totals.inputTokens,
      totalOutputTokens: totals.outputTokens,
      totalCacheReadTokens: totals.cacheReadTokens,
      totalCacheWriteTokens: totals.cacheWriteTokens,
      ...(totals.costUsd !== undefined ? { totalCostUsd: round6(totals.costUsd) } : {}),
    };
  }

  /** Zero-delta marker so external consumers can claim the session before its first turn lands. */
  ownership(ctx: UsageContext, totals: UsageTotals = ZERO_TOTALS, now = Date.now()): UsageRecord {
    const rec: UsageRecord = { ...this.base(ctx, now, totals), kind: 'ownership', inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    this.append(rec, now);
    return rec;
  }

  /**
   * Record one usage event. Returns the new cumulative totals, and the record
   * if it carried any token/cost delta (zero deltas are not written).
   */
  turn(
    ctx: UsageContext,
    prev: UsageTotals | undefined,
    u: UsageDelta,
    now = Date.now(),
    /** Cost estimate for a delta without a reported cost: (delta, model) -> { usd, key }. */
    estimate?: (d: UsageTotals, model?: string) => { usd: number; key: string } | undefined,
  ): { totals: UsageTotals; record?: UsageRecord } {
    const d = deltaOf(u);
    if (!hasTokens(d)) return { totals: prev ?? { ...ZERO_TOTALS } };
    const totals = addTotals(prev, d);
    const est = d.costUsd === undefined ? estimate?.(d, u.model ? String(u.model) : undefined) : undefined;
    const rec: UsageRecord = {
      ...this.base(ctx, now, totals),
      ...(u.model ? { model: String(u.model).slice(0, 100) } : {}),
      inputTokens: d.inputTokens,
      outputTokens: d.outputTokens,
      cacheReadTokens: d.cacheReadTokens,
      cacheWriteTokens: d.cacheWriteTokens,
      ...(d.costUsd !== undefined ? { costUsd: round6(d.costUsd) } : {}),
      ...(est && est.usd > 0 ? { estCostUsd: round6(est.usd), priceKey: est.key.slice(0, 100) } : {}),
      ...(nonNeg(u.contextUsed) ? { contextUsed: int(u.contextUsed) } : {}),
      ...(nonNeg(u.contextWindow) ? { contextWindow: int(u.contextWindow) } : {}),
    };
    this.append(rec, now);
    return { totals, record: rec };
  }

  /** Records with since <= ts < until (files outside the UTC day range are not opened). Invalid lines are counted, not thrown. */
  read(q: { since?: number; until?: number } = {}): { records: UsageRecord[]; invalid: number } {
    const records: UsageRecord[] = [];
    let invalid = 0;
    let names: string[];
    try {
      names = fs.readdirSync(this.dir);
    } catch (e: any) {
      if (e?.code === 'ENOENT') return { records, invalid };
      throw e;
    }
    const fromDay = q.since !== undefined ? utcDay(q.since) : undefined;
    const toDay = q.until !== undefined ? utcDay(q.until) : undefined;
    for (const name of names.sort()) {
      const m = FILE_RE.exec(name);
      if (!m) continue;
      if (fromDay && m[1] < fromDay) continue;
      if (toDay && m[1] > toDay) continue;
      for (const line of readNoFollow(path.join(this.dir, name)).split('\n')) {
        if (!line.trim()) continue;
        let r: any;
        try {
          r = JSON.parse(line);
        } catch {
          invalid++;
          continue;
        }
        if (!validRecord(r)) {
          invalid++;
          continue;
        }
        const ts = Date.parse(r.ts);
        if (q.since !== undefined && ts < q.since) continue;
        if (q.until !== undefined && ts >= q.until) continue;
        records.push(r);
      }
    }
    return { records, invalid };
  }
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

function validRecord(r: any): r is UsageRecord {
  return (
    !!r &&
    typeof r === 'object' &&
    typeof r.recordId === 'string' &&
    !!r.recordId &&
    typeof r.ts === 'string' &&
    Number.isFinite(Date.parse(r.ts)) &&
    typeof r.sessionId === 'string' &&
    ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].every((k) => typeof r[k] === 'number' && Number.isFinite(r[k]) && r[k] >= 0)
  );
}

// ---------------------------------------------------------------- summaries

export type UsageGroupBy = 'agent' | 'chat' | 'day' | 'session' | 'model';

export interface UsageRow {
  key: string;
  turns: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Sum over records that carried a cost; undefined when none did. */
  costUsd?: number;
  /** Sum of price-table estimates for records without a reported cost; undefined when none. */
  estCostUsd?: number;
}

export interface UsageSummary {
  by: UsageGroupBy;
  since?: number;
  until?: number;
  rows: UsageRow[];
  total: UsageRow;
  invalid: number;
}

/** Group key of a record. `day` uses the local date of the record. */
export function groupKey(r: UsageRecord, by: UsageGroupBy): string {
  switch (by) {
    case 'agent':
      return r.agent || '?';
    case 'chat':
      return `${r.chatId ?? '?'}${r.threadId ? '/' + r.threadId : ''}`;
    case 'day': {
      const d = new Date(Date.parse(r.ts));
      const p = (n: number) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    }
    case 'session':
      return r.sessionId.slice(0, 8) + (r.title ? ` ${r.title}` : '');
    case 'model':
      return r.model || '?';
  }
}

/** Dedupe by (bot, recordId), drop ownership markers, sum deltas per group. */
export function summarize(records: UsageRecord[], by: UsageGroupBy, extra: { since?: number; until?: number; invalid?: number } = {}): UsageSummary {
  const seen = new Set<string>();
  const groups = new Map<string, UsageRow & { _s: Set<string> }>();
  const total: UsageRow & { _s: Set<string> } = emptyRow('total');
  for (const r of records) {
    if (r.kind === 'ownership') continue;
    const id = `${r.bot ?? ''}\0${r.recordId}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const k = groupKey(r, by);
    let g = groups.get(k);
    if (!g) groups.set(k, (g = emptyRow(k)));
    for (const row of [g, total]) {
      row.turns++;
      row._s.add(r.sessionId);
      row.inputTokens += r.inputTokens;
      row.outputTokens += r.outputTokens;
      row.cacheReadTokens += r.cacheReadTokens;
      row.cacheWriteTokens += r.cacheWriteTokens;
      if (typeof r.costUsd === 'number') row.costUsd = round6((row.costUsd ?? 0) + r.costUsd);
      else if (typeof r.estCostUsd === 'number' && r.estCostUsd >= 0) row.estCostUsd = round6((row.estCostUsd ?? 0) + r.estCostUsd);
    }
  }
  const finish = ({ _s, ...row }: UsageRow & { _s: Set<string> }): UsageRow => ({ ...row, sessions: _s.size });
  const rows = [...groups.values()].map(finish);
  if (by === 'day') rows.sort((a, b) => a.key.localeCompare(b.key));
  else rows.sort((a, b) => tokensOf(b) - tokensOf(a));
  return { by, since: extra.since, until: extra.until, rows, total: finish(total), invalid: extra.invalid ?? 0 };
}

function emptyRow(key: string): UsageRow & { _s: Set<string> } {
  return { key, turns: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, _s: new Set() };
}

/** All four mutually exclusive buckets. */
export function tokensOf(r: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): number {
  return r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens;
}

/** 1234 -> "1.2k", 2_500_000 -> "2.5M". */
export function fmtTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1)}M`;
}

/** Plain-text table for `tgmux usage`. */
export function formatSummary(s: UsageSummary): string {
  const est = s.rows.some((r) => r.estCostUsd !== undefined);
  const head = [
    '',
    t('integrations.usage.col.turns'),
    t('integrations.usage.col.sessions'),
    t('integrations.usage.col.input'),
    t('integrations.usage.col.cacheRead'),
    t('integrations.usage.col.cacheWrite'),
    t('integrations.usage.col.output'),
    t('integrations.usage.col.cost'),
    ...(est ? [t('integrations.usage.col.estCost')] : []),
  ];
  const line = (r: UsageRow) => [
    r.key,
    String(r.turns),
    String(r.sessions),
    fmtTokens(r.inputTokens),
    fmtTokens(r.cacheReadTokens),
    fmtTokens(r.cacheWriteTokens),
    fmtTokens(r.outputTokens),
    r.costUsd !== undefined ? r.costUsd.toFixed(3) : '-',
    ...(est ? [r.estCostUsd !== undefined ? '≈' + r.estCostUsd.toFixed(3) : '-'] : []),
  ];
  const table = [head, ...s.rows.map(line), line({ ...s.total, key: t('integrations.usage.total') })];
  const width = head.map((_, i) => Math.max(...table.map((row) => displayWidth(row[i]))));
  const pad = (v: string, i: number) => (i === 0 ? v + ' '.repeat(width[i] - displayWidth(v)) : ' '.repeat(width[i] - displayWidth(v)) + v);
  const out = table.map((row) => row.map(pad).join('  ').trimEnd());
  if (!s.rows.length) out.splice(1, 0, t('integrations.usage.empty'));
  if (s.invalid) out.push(t('integrations.usage.invalid', { n: s.invalid }));
  out.push(t('integrations.usage.reportedOnly'));
  if (est) out.push(t('integrations.usage.estNote'));
  return out.join('\n');
}

function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
  return w;
}

/** Footer fragment for one turn, e.g. "輸入 12.3k · 輸出 845 · 上下文 45k/200k (23%)". Empty when nothing was reported. */
export function footerText(turn: UsageTotals | undefined, ctx?: { used?: number; window?: number }): string {
  const parts: string[] = [];
  if (turn && hasTokens(turn)) {
    const input = turn.inputTokens + turn.cacheReadTokens + turn.cacheWriteTokens;
    parts.push(t('integrations.usage.footer.input', { n: fmtTokens(input) }), t('integrations.usage.footer.output', { n: fmtTokens(turn.outputTokens) }));
  }
  if (ctx?.used) {
    parts.push(
      ctx.window
        ? t('integrations.usage.footer.context', { used: fmtTokens(ctx.used), window: fmtTokens(ctx.window), pct: Math.round((ctx.used / ctx.window) * 100) })
        : t('integrations.usage.footer.contextUsed', { used: fmtTokens(ctx.used) }),
    );
  }
  return parts.join(' · ');
}
