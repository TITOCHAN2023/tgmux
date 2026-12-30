/** Dashboard API for feedback (docs/dashboard-api.md "Feedback"): GET /api/feedback?since=7d. */
import { registerRoutes, sees } from '../dashboard/routes.js';
import type { FeedbackStore } from './store.js';

export function parseSince(v: string | null, now = Date.now()): number {
  if (!v) return now - 7 * 86400_000;
  const m = /^(\d+)([hd])$/.exec(v);
  if (m) return now - Number(m[1]) * (m[2] === 'h' ? 3600_000 : 86400_000);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : now - 7 * 86400_000;
}

export function registerFeedbackRoutes(store: FeedbackStore): void {
  registerRoutes('/api/feedback', [{ method: 'GET', path: '', handler: (c) => store.summary(parseSince(c.url.searchParams.get('since')), (bot) => sees(c, bot)) }]);
}
