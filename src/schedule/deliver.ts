import type { AutoResult, InboundMessage } from '../manager.js';
import { botOf, type Target } from '../store.js';
import type { Deliver } from './scheduler.js';

/** What a scheduled delivery needs from the daemon (tests pass fakes). */
export interface DeliverDeps {
  hasBot: (bot: string) => boolean;
  createTopic: (chatId: number, name: string, bot: string) => Promise<number>;
  onMessage: (m: InboundMessage) => Promise<AutoResult | void>;
  noteDelivered: (sessionId: string, scheduleId: string) => void;
}

/**
 * Deliver a scheduled prompt: optionally into a new forum topic (falls back to the
 * task's own location when the chat has no topics or the bot may not create them),
 * with the task's agent/model for a newly created session.
 */
export function makeDeliver(d: DeliverDeps): Deliver {
  return async (s, o) => {
    const bot = botOf(s.target);
    if (!d.hasBot(bot)) throw new Error(`bot「${bot}」沒有在執行`);
    let target: Target = s.target;
    let note: string | undefined;
    if (o.newTopic) {
      try {
        const threadId = await d.createTopic(s.target.chatId, o.newTopic.name, bot);
        target = { chatId: s.target.chatId, threadId, bot };
      } catch (e: any) {
        note = `無法開新話題（${String(e?.message || e).slice(0, 120)}），改在原位置執行`;
      }
    }
    const r = await d.onMessage({ target, text: o.prompt, auto: { notice: o.notice, silent: o.silent, agent: o.agent, model: o.model } });
    if (r) d.noteDelivered(r.sessionId, s.id);
    const notes = [note, r?.note].filter(Boolean).join('；');
    return { target, sessionId: r?.sessionId, messageId: r?.noticeId, done: r?.done, ...(notes ? { note: notes } : {}) };
  };
}
