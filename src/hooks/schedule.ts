import { events } from '../events.js';
import type { PreconditionResult } from '../schedule/precondition.js';
import type { Deliver, Schedule } from '../schedule/scheduler.js';
import { botOf } from '../store.js';

/**
 * `schedule.fired` without touching the scheduler: wrap its deliver and precondition callbacks.
 * status: ok (handed to the CLI; not "finished"), error (precondition / delivery failed),
 * skipped (the --if precondition said no).
 */

function emit(s: Schedule, status: 'ok' | 'error' | 'skipped', error?: string, sessionId?: string): void {
  events.emit('schedule.fired', {
    bot: botOf(s.target),
    chatId: s.target.chatId,
    threadId: s.target.threadId,
    sessionId,
    id: s.id,
    name: s.name,
    schedule: s.spec,
    status,
    ...(error ? { error } : {}),
    runAt: new Date().toISOString(),
  });
}

export function withScheduleEvents(deliver: Deliver): Deliver {
  return async (s, o) => {
    try {
      const r = await deliver(s, o);
      emit(s, 'ok', undefined, (r as { sessionId?: string } | void)?.sessionId);
      return r;
    } catch (e: any) {
      emit(s, 'error', String(e?.message || e).slice(0, 500));
      throw e;
    }
  };
}

export function withPreconditionEvents(fn: (s: Schedule) => Promise<PreconditionResult>): (s: Schedule) => Promise<PreconditionResult> {
  return async (s) => {
    const r = await fn(s);
    if (r.error) emit(s, 'error', r.error);
    else if (!r.pass) emit(s, 'skipped');
    return r;
  };
}
