import type { AutoResult, InboundMessage } from '../manager.js';
import { botOf, type Target } from '../store.js';
import { t } from '../i18n/index.js';
import type { Deliver } from './scheduler.js';

/** What a scheduled delivery needs from the daemon (tests pass fakes). */
export interface DeliverDeps {
  hasBot: (bot: string) => boolean;
  createTopic: (chatId: number, name: string, bot: string) => Promise<number>;
  onMessage: (m: InboundMessage) => Promise<AutoResult | void>;
  noteDelivered: (sessionId: string, scheduleId: string) => void;
  /** Probe a topic before reusing it (sendChatAction); rejects when it was deleted or closed. */
  probe?: (t: Target) => Promise<void>;
}

/** Telegram errors that mean "this topic is gone / closed": the fixed task topic is recreated. */
const TOPIC_GONE = /thread not found|TOPIC_DELETED|TOPIC_CLOSED|TOPIC_ID_INVALID|message thread/i;

/**
 * Deliver a scheduled prompt: optionally into a new forum topic or the task's fixed topic
 * (both fall back to the task's own location when the chat has no topics or the bot may
 * not create them), with the task's agent/model/effort for a newly created session and
 * the run identity as the turn's caller.
 */
export function makeDeliver(d: DeliverDeps): Deliver {
  return async (s, o) => {
    const base: Target = o.target ?? s.target;
    const bot = botOf(s.target);
    if (!d.hasBot(bot)) throw new Error(t('automation.schedule.deliver.botNotRunning', { bot }));
    let target: Target = { ...base, bot };
    let note: string | undefined;
    const create = async (name: string): Promise<number | undefined> => {
      try {
        return await d.createTopic(base.chatId, name, bot);
      } catch (e: any) {
        note = t('automation.schedule.deliver.topicFailed', { error: String(e?.message || e).slice(0, 120) });
        return undefined;
      }
    };
    if (o.newTopic) {
      const threadId = await create(o.newTopic.name);
      if (threadId) target = { chatId: base.chatId, threadId, bot };
    } else if (o.taskTopic) {
      let threadId = o.taskTopic.threadId;
      if (threadId && d.probe) {
        try {
          await d.probe({ chatId: base.chatId, threadId, bot });
        } catch (e: any) {
          if (TOPIC_GONE.test(String(e?.description ?? e?.message ?? e))) {
            threadId = undefined;
            note = t('automation.schedule.deliver.topicRecreated');
          }
        }
      }
      if (!threadId) {
        threadId = await create(o.taskTopic.name);
        o.taskTopic.remember(threadId);
      }
      if (threadId) target = { chatId: base.chatId, threadId, bot };
    }
    const r = await d.onMessage({
      target,
      text: o.prompt,
      ...(o.runAs ? { fromId: o.runAs } : {}),
      auto: { notice: o.notice, silent: o.silent, agent: o.agent, model: o.model, ...(o.effort ? { effort: o.effort } : {}) },
    });
    if (r) d.noteDelivered(r.sessionId, s.id);
    const notes = [note, r?.note].filter(Boolean).join(t('automation.schedule.sep'));
    return { target, sessionId: r?.sessionId, messageId: r?.noticeId, done: r?.done, ...(notes ? { note: notes } : {}) };
  };
}
