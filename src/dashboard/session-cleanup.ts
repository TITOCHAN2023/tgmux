/**
 * "Clean idle sessions" (botmux src/dashboard/session-cleanup.ts): pure selection logic.
 *
 * A session is a candidate when it is not running a turn, is not waiting for the user,
 * is not locked, and has been quiet for longer than the chosen threshold (0 = any age).
 */

/** Thresholds offered in the UI, in hours (0 = every eligible session). Same set as botmux. */
import { t } from '../i18n/index.js';

export const IDLE_CLEANUP_HOURS = [1, 24, 72, 168, 336, 720, 0] as const;
export type IdleCleanupHours = (typeof IDLE_CLEANUP_HOURS)[number];

export interface CleanupRow {
  id: string;
  /** busy = running a turn; idle = CLI alive; stopped = no CLI process (dormant). */
  status: 'busy' | 'idle' | 'stopped';
  /** Last activity (ms). */
  updatedAt: number;
  locked?: boolean;
  /** Waiting for the user (open question / permission prompt). */
  attention?: string;
}

export function parseIdleHours(v: unknown): IdleCleanupHours | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim().toLowerCase() : '';
  const map: Record<string, number> = { all: 0, '7d': 168, '14d': 336, '30d': 720, '24h': 24, '72h': 72, '1h': 1 };
  const n = s in map ? map[s] : /^\d+$/.test(s) ? Number(s) : NaN;
  return (IDLE_CLEANUP_HOURS as readonly number[]).includes(n) ? (n as IdleCleanupHours) : null;
}

export function isCleanupCandidate(r: CleanupRow, hours: IdleCleanupHours, now = Date.now()): boolean {
  if (!r.id || r.status === 'busy') return false;
  if (r.locked || r.attention) return false;
  if (hours === 0) return true;
  return Number.isFinite(r.updatedAt) && r.updatedAt > 0 && r.updatedAt < now - hours * 3600_000;
}

export function selectCleanup<T extends CleanupRow>(rows: T[], hours: IdleCleanupHours, now = Date.now()): T[] {
  return rows.filter((r) => isCleanupCandidate(r, hours, now));
}

export interface CleanupResult {
  hours: IdleCleanupHours;
  matched: number;
  closed: number;
  failed: number;
  results: { id: string; ok: boolean; error?: string }[];
}

/** Close candidates one by one; a failure does not stop the sweep. `dryRun` only lists them. */
export async function cleanupIdle<T extends CleanupRow>(rows: T[], hours: IdleCleanupHours, close: (id: string) => Promise<boolean>, opts: { now?: number; dryRun?: boolean } = {}): Promise<CleanupResult> {
  const picked = selectCleanup(rows, hours, opts.now);
  const results: CleanupResult['results'] = [];
  for (const r of picked) {
    if (opts.dryRun) {
      results.push({ id: r.id, ok: true });
      continue;
    }
    try {
      const ok = await close(r.id);
      results.push(ok ? { id: r.id, ok } : { id: r.id, ok, error: t('dashboard.cleanup.notActive') });
    } catch (e: any) {
      results.push({ id: r.id, ok: false, error: String(e?.message || e) });
    }
  }
  const closed = opts.dryRun ? 0 : results.filter((r) => r.ok).length;
  return { hours, matched: picked.length, closed, failed: opts.dryRun ? 0 : results.length - closed, results };
}

/** Kanban column of a session (botmux kanban-model.ts, reduced to what tgmux knows). */
export type KanbanColumn = 'needs_you' | 'running' | 'idle' | 'closed';

export function kanbanColumn(r: { status: string; attention?: string; closed?: boolean }): KanbanColumn {
  if (r.closed) return 'closed';
  if (r.attention) return 'needs_you';
  if (r.status === 'busy') return 'running';
  return 'idle';
}
