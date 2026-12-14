import crypto from 'node:crypto';
import path from 'node:path';
import { warn } from '../log.js';
import { t } from '../i18n/index.js';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';

/**
 * Run history of scheduled tasks: the last MAX_RUNS runs per task, in
 * $TGMUX_HOME/schedule-runs.json (0600, atomic writes). Kept apart from schedules.json
 * so the task definitions stay small and readable.
 */

export const MAX_RUNS = 50;

export type RunTrigger = 'schedule' | 'catchup' | 'manual' | 'message';
/**
 * - running: delivered, the CLI turn has not ended yet
 * - ok: the turn ended normally (or, for agents that never report an end, was delivered)
 * - error: delivery failed, the turn ended with an error, the precondition crashed/timed out, or the calendar is broken
 * - skipped: not a working day, or the precondition exited non-zero (not a failure)
 * - interrupted: the turn was stopped, or the daemon restarted while it ran
 */
export type RunStatus = 'running' | 'ok' | 'error' | 'skipped' | 'interrupted';

export interface RunRecord {
  id: string;
  /** When the run started (ms). */
  at: number;
  /** Scheduled slot it belongs to (recurring / one-shot fires). */
  slot?: number;
  trigger: RunTrigger;
  status: RunStatus;
  finishedAt?: number;
  durationMs?: number;
  /** Why it was skipped / what failed / notes such as "new topic fell back to the chat". */
  reason?: string;
  /** Where it ran: chat, topic, bot, session. */
  chatId?: number;
  threadId?: number;
  bot?: string;
  sessionId?: string;
  /** Notice message (non-silent runs) and a t.me link to it when the chat has one. */
  messageId?: number;
  link?: string;
  /** Precondition result (exit code, first output). */
  precondition?: { code: number | null; timedOut?: boolean; output?: string; /** Characters written to FD 3 (appended to the prompt). */ fd3?: number };
}

export class RunLog {
  private runs: Record<string, RunRecord[]> = {};
  private timer?: NodeJS.Timeout;

  constructor(private file: string) {
    try {
      const raw = readNoFollow(file);
      if (raw.trim()) {
        const data = JSON.parse(raw);
        if (data && typeof data.runs === 'object') this.runs = data.runs;
      }
    } catch (e: any) {
      warn('schedule runs: cannot read', e?.message || e);
    }
    // Runs still marked running belong to a daemon that stopped.
    let dirty = false;
    for (const list of Object.values(this.runs)) {
      for (const r of list) {
        if (r.status === 'running') {
          r.status = 'interrupted';
          r.reason = r.reason ?? t('automation.schedule.runs.interruptedByRestart');
          dirty = true;
        }
      }
    }
    if (dirty) this.flush();
  }

  start(scheduleId: string, r: Omit<RunRecord, 'id'>): RunRecord {
    const rec: RunRecord = { id: crypto.randomBytes(4).toString('hex'), ...r };
    const list = (this.runs[scheduleId] ??= []);
    list.push(rec);
    if (list.length > MAX_RUNS) list.splice(0, list.length - MAX_RUNS);
    this.save();
    return rec;
  }

  /** Close a run; `at` gives the duration. */
  finish(rec: RunRecord, status: Exclude<RunStatus, 'running'>, patch: Partial<RunRecord> = {}, now = Date.now()): void {
    Object.assign(rec, patch, { status, finishedAt: now, durationMs: Math.max(0, now - rec.at) });
    this.save();
  }

  update(rec: RunRecord, patch: Partial<RunRecord>): void {
    Object.assign(rec, patch);
    this.save();
  }

  /** Newest first. */
  list(scheduleId: string, limit = MAX_RUNS): RunRecord[] {
    return [...(this.runs[scheduleId] ?? [])].reverse().slice(0, limit);
  }

  drop(scheduleId: string): void {
    if (!this.runs[scheduleId]) return;
    delete this.runs[scheduleId];
    this.save();
  }

  private save(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 200);
    this.timer.unref?.();
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    try {
      writePrivateFileAtomic(this.file, JSON.stringify({ version: 1, runs: this.runs }));
    } catch (e: any) {
      warn('schedule runs: cannot write', e?.message || e);
    }
  }
}

export function runsFile(home: string): string {
  return path.join(home, 'schedule-runs.json');
}

/** t.me link to a message: supergroups/channels only (chat ids -100…); private chats and basic groups have none. */
export function messageLink(chatId: number, messageId: number | undefined, threadId?: number): string | undefined {
  if (!messageId) return undefined;
  const s = String(chatId);
  if (!s.startsWith('-100')) return undefined;
  const internal = s.slice(4);
  return threadId ? `https://t.me/c/${internal}/${threadId}/${messageId}` : `https://t.me/c/${internal}/${messageId}`;
}
