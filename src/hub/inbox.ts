import crypto from 'node:crypto';
import type { HubState } from './state.js';

/**
 * Hand-offs between bots on different machines. Telegram does not deliver one bot's messages to another,
 * so `tgmux handoff` leaves the text here and the daemon that runs the other bot picks it up (long poll,
 * POST /v1/inbox). An item is handed out again until it is acknowledged, and dropped after an hour.
 */
export interface InboxItem {
  id: string;
  /** Bot ids as used in history records. */
  from: string;
  to: string;
  fromLabel: string;
  chatId: number;
  threadId?: number;
  text: string;
  at: number;
}

interface InboxDoc {
  items: (InboxItem & { leasedUntil?: number })[];
}

const KEEP_MS = 3600_000;
const RETRY_MS = 60_000;
const MAX_ITEMS = 500;
const MAX_PER_BOT = 50;

export class Inbox {
  constructor(
    private state: HubState,
    private now: () => number = Date.now,
  ) {}

  private init = (): InboxDoc => ({ items: [] });

  /** false = the bot's inbox is full. */
  put(i: Omit<InboxItem, 'id' | 'at'>): boolean {
    const now = this.now();
    return this.state.update(
      'inbox',
      this.init,
      (d) => {
        d.items = d.items.filter((x) => now - x.at < KEEP_MS);
        if (d.items.length >= MAX_ITEMS || d.items.filter((x) => x.to === i.to).length >= MAX_PER_BOT) return false;
        d.items.push({ ...i, id: crypto.randomUUID(), at: now });
        return true;
      },
      { durable: true },
    );
  }

  /** Drop acknowledged items and lease what waits for `bots`. */
  take(bots: string[], ack: string[], allowed: (i: InboxItem) => boolean): InboxItem[] {
    const now = this.now();
    const mine = (x: InboxItem) => bots.includes(x.to) && allowed(x);
    const waiting = this.state.read('inbox', this.init).items.some((x) => mine(x) && (ack.includes(x.id) || !(x.leasedUntil && x.leasedUntil > now)));
    if (!waiting) return [];
    return this.state.update(
      'inbox',
      this.init,
      (d) => {
        d.items = d.items.filter((x) => now - x.at < KEEP_MS && !(mine(x) && ack.includes(x.id)));
        const out: InboxItem[] = [];
        for (const x of d.items) {
          if (!mine(x) || (x.leasedUntil && x.leasedUntil > now)) continue;
          x.leasedUntil = now + RETRY_MS;
          const { leasedUntil: _l, ...item } = x;
          out.push(item);
        }
        return out;
      },
      { durable: true },
    );
  }
}
