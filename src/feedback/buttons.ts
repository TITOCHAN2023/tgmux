/** `fb:<session8>:<key>` presses: record and rewrite the message's keyboard in place. */
import { DEFAULT_REASONS, FEEDBACK_BUTTONS, reasonRow, type FeedbackStore } from './store.js';

type Row = { text: string; callback_data?: string; [k: string]: unknown }[];

export interface FeedbackPress {
  toast: string;
  /** New inline keyboard for the pressed message (undefined = leave it). */
  keyboard?: Row[];
}

export function feedbackPress(
  store: FeedbackStore,
  o: { data: string; userId: number; bot: string; chatId: number; messageId?: number; keyboard?: Row[]; sessionOf(prefix: string): string | undefined; reasons?: string[] },
): FeedbackPress {
  const [, sid8, key = ''] = o.data.split(':');
  const sessionId = o.sessionOf(sid8) ?? sid8;
  const reasons = o.reasons?.length ? o.reasons : DEFAULT_REASONS;
  const others = (o.keyboard ?? []).filter((r) => !r.every((b) => typeof b.callback_data === 'string' && b.callback_data.startsWith('fb:')));
  const doneRow = (label: string): Row => [{ text: `✓ 已回饋：${label}`, callback_data: `fb:${sid8}:done` }];
  if (key === 'done') return { toast: '已經回饋過了，謝謝' };
  const btn = FEEDBACK_BUTTONS.find((b) => b.key === key);
  if (btn) {
    store.add({ t: 'rate', at: Date.now(), bot: o.bot, chatId: o.chatId, sessionId, messageId: o.messageId, semantic: btn.semantic, by: o.userId });
    if (btn.semantic === 'negative') {
      const rows = reasonRow(sessionId, reasons).map((r) => r.map((b) => ({ text: b.text, callback_data: b.data })));
      return { toast: '謝謝！可以再選一個原因', keyboard: [...others, ...rows] };
    }
    return { toast: '謝謝回饋', keyboard: [...others, doneRow(btn.label)] };
  }
  const m = /^r(\d)$/.exec(key);
  if (m && reasons[Number(m[1])]) {
    store.add({ t: 'rate', at: Date.now(), bot: o.bot, chatId: o.chatId, sessionId, messageId: o.messageId, semantic: 'negative', by: o.userId, reason: reasons[Number(m[1])] });
    return { toast: '謝謝回饋', keyboard: [...others, doneRow(`👎 ${reasons[Number(m[1])]}`)] };
  }
  return { toast: '' };
}
