/** Usage of some bots only: the ledger sums one bot at a time, and a session belongs to one bot. */
import { tokensOf, type UsageGroupBy, type UsageRow, type UsageSummary } from '../usage/ledger.js';

export interface UsageSource {
  usageSummary?(q: { since?: number; until?: number; by: UsageGroupBy; bot?: string }): UsageSummary;
  /** Bot name → its id in the usage ledger. */
  usageBot?(name: string): string;
}

type Query = { since?: number; until?: number; by: UsageGroupBy };

function add(a: UsageRow, b: UsageRow): void {
  for (const k of ['turns', 'sessions', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) a[k] += b[k];
  for (const k of ['costUsd', 'estCostUsd'] as const) if (b[k] !== undefined) a[k] = Math.round(((a[k] ?? 0) + b[k]) * 1e6) / 1e6;
}

/** `bots`: undefined = all of them. undefined result: no ledger, or it cannot tell the bots apart. */
export function usageOf(b: UsageSource, q: Query, bots?: string[]): UsageSummary | undefined {
  if (!b.usageSummary || !bots) return b.usageSummary?.(q);
  if (!b.usageBot) return undefined;
  const total: UsageRow = { key: 'total', turns: 0, sessions: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const rows = new Map<string, UsageRow>();
  for (const bot of bots) {
    const s = b.usageSummary({ ...q, bot: b.usageBot(bot) });
    add(total, s.total);
    for (const r of s.rows) {
      const have = rows.get(r.key);
      if (have) add(have, r);
      else rows.set(r.key, { ...r });
    }
  }
  const sorted = [...rows.values()].sort((x, y) => (q.by === 'day' ? x.key.localeCompare(y.key) : tokensOf(y) - tokensOf(x)));
  return { by: q.by, since: q.since, until: q.until, rows: sorted, total, invalid: 0 };
}
