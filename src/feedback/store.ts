/**
 * Final-answer feedback (botmux `feedback`, docs/zh/bots-json.md §最終答復反饋), as JSONL under
 * $TGMUX_HOME/feedback/feedback.jsonl:
 *   { t: 'shown', at, bot, chatId, sessionId, messageId }             buttons offered on a final
 *   { t: 'rate', at, bot, chatId, sessionId, messageId, semantic, by, reason? }
 *   { t: 'failure', at, bot, chatId, sessionId, error }               turn ended in an error
 * Buttons: 👍 結論可用 (positive), 👌 有效推進 (progress), 👎 結論有誤 (negative → reason buttons).
 */
import fs from 'node:fs';
import path from 'node:path';
import { t } from '../i18n/index.js';
import type { Button } from '../transport.js';

export type Semantic = 'positive' | 'progress' | 'negative';

export const FEEDBACK_BUTTONS: { key: string; label: string; semantic: Semantic }[] = [
  {
    key: 'p',
    get label() {
      return t('chat.feedback.positive');
    },
    semantic: 'positive',
  },
  {
    key: 'g',
    get label() {
      return t('chat.feedback.progress');
    },
    semantic: 'progress',
  },
  {
    key: 'n',
    get label() {
      return t('chat.feedback.negative');
    },
    semantic: 'negative',
  },
];

/** Default reasons for 👎 (in the caller's locale). */
export function defaultReasons(): string[] {
  return [t('chat.feedback.reason.wrong'), t('chat.feedback.reason.misunderstood'), t('chat.feedback.reason.incomplete'), t('chat.feedback.reason.slow')];
}

export interface FeedbackRecord {
  t: 'shown' | 'rate' | 'failure';
  at: number;
  bot: string;
  chatId: number;
  sessionId: string;
  messageId?: number;
  semantic?: Semantic;
  by?: number;
  reason?: string;
  error?: string;
}

export class FeedbackStore {
  constructor(readonly dir: string) {}

  private get file(): string {
    return path.join(this.dir, 'feedback.jsonl');
  }

  add(r: FeedbackRecord): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.appendFileSync(this.file, JSON.stringify(r) + '\n', { mode: 0o600 });
  }

  read(since = 0): FeedbackRecord[] {
    let raw = '';
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const out: FeedbackRecord[] = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.at >= since) out.push(r);
      } catch {}
    }
    return out;
  }

  /** Dashboard summary: coverage and recent ratings (latest rating per message wins), of the bots `sees` lets through. */
  summary(since = 0, sees: (bot: string) => boolean = () => true) {
    const all = this.read(since).filter((r) => sees(r.bot));
    const shown = new Set<string>();
    const rated = new Map<string, FeedbackRecord>();
    const failures: { at: number; sessionId: string; error: string }[] = [];
    for (const r of all) {
      const k = `${r.chatId}:${r.messageId ?? r.sessionId}`;
      if (r.t === 'shown') shown.add(k);
      else if (r.t === 'rate') rated.set(k, r);
      else if (r.t === 'failure') failures.push({ at: r.at, sessionId: r.sessionId, error: r.error ?? '' });
    }
    const ratings = [...rated.values()];
    return {
      coverage: {
        turns: Math.max(shown.size, ratings.length),
        rated: ratings.length,
        up: ratings.filter((r) => r.semantic !== 'negative').length,
        down: ratings.filter((r) => r.semantic === 'negative').length,
        positive: ratings.filter((r) => r.semantic === 'positive').length,
        progress: ratings.filter((r) => r.semantic === 'progress').length,
      },
      recent: ratings
        .sort((a, b) => b.at - a.at)
        .slice(0, 100)
        .map((r) => ({ at: r.at, bot: r.bot, chatId: r.chatId, sessionId: r.sessionId, rating: r.semantic === 'negative' ? 'down' : 'up', semantic: r.semantic, ...(r.reason ? { comment: r.reason } : {}), ...(r.by ? { by: r.by } : {}) })),
      failures: failures.sort((a, b) => b.at - a.at).slice(0, 50),
    };
  }
}

/** The feedback row under a final answer. */
export function feedbackRow(sessionId: string): Button[] {
  return FEEDBACK_BUTTONS.map((b) => ({ text: b.label, data: `fb:${sessionId.slice(0, 8)}:${b.key}` }));
}

export function reasonRow(sessionId: string, reasons: string[]): Button[][] {
  const btns = reasons.slice(0, 6).map((r, i) => ({ text: r.slice(0, 30), data: `fb:${sessionId.slice(0, 8)}:r${i}` }));
  const rows: Button[][] = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  return rows;
}
