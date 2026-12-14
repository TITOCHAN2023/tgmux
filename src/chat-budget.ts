/**
 * Per-chat outgoing budget for groups. Telegram allows a bot about 20 messages per minute
 * in one group; status edits (elapsed-time ticks) and live screenshots share it. Optional
 * traffic (ticks, screenshot frames) asks `allow()` first and leaves a reserve for real
 * output (reply text, tool steps, final messages), which only `note()`s what it sent.
 */
const WINDOW_MS = 60_000;
export const GROUP_PER_MIN = 20;

export class ChatBudget {
  private hits = new Map<number, number[]>();

  constructor(
    private perMin = GROUP_PER_MIN,
    private now: () => number = Date.now,
  ) {}

  private recent(chatId: number): number[] {
    const cut = this.now() - WINDOW_MS;
    const h = (this.hits.get(chatId) ?? []).filter((t) => t > cut);
    this.hits.set(chatId, h);
    return h;
  }

  /** Something was sent / edited in this chat. Private chats are not limited. */
  note(chatId: number): void {
    if (chatId >= 0) return;
    this.recent(chatId).push(this.now());
  }

  /** May optional traffic go out now, keeping `reserve` slots of the minute for real output? */
  allow(chatId: number, reserve = 6): boolean {
    if (chatId >= 0) return true;
    return this.recent(chatId).length < this.perMin - reserve;
  }

  /** Optional traffic: allowed and noted in one step. */
  take(chatId: number, reserve = 6): boolean {
    if (!this.allow(chatId, reserve)) return false;
    this.note(chatId);
    return true;
  }
}

/** Process-wide budget shared by replies and screenshots. */
export const chatBudget = new ChatBudget();
