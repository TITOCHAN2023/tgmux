import crypto from 'node:crypto';
import { events } from '../events.js';
import type { Target } from '../store.js';
import type { Transport } from '../transport.js';

/**
 * Virtual (no-chat) sessions for the trigger API, headless sessions and core-only mode: a normal
 * session whose target is a chat that cannot exist on Telegram (chat id -1, one thread id per
 * session). Nothing addressed to it leaves the process.
 */
export const VIRTUAL_CHAT = -1;

export function isVirtual(t: Pick<Target, 'chatId'> | undefined): boolean {
  return !!t && t.chatId === VIRTUAL_CHAT;
}

/** A fresh virtual target (thread ids are random 48-bit, so they never collide across restarts). */
export function virtualTarget(bot?: string): Target {
  const threadId = crypto.randomBytes(6).readUIntBE(0, 6) || 1;
  return { chatId: VIRTUAL_CHAT, threadId, ...(bot ? { bot } : {}) };
}

const SEND_METHODS = new Set(['send', 'sendFile', 'sendPhoto', 'sendMediaGroup']);

function plain(html: string): string {
  return html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

/**
 * Wrap the daemon's transport: calls for virtual targets are swallowed (fake message ids), and
 * every new message posted to a real chat emits `outbound.send` (src/events.ts). Optional
 * transport methods stay optional (a Proxy forwards whatever the inner transport has).
 */
export function virtualSink<T extends Transport>(inner: T, sessionFor: (t: Target) => string | undefined = () => undefined): T {
  let fakeId = 0;
  return new Proxy(inner, {
    get(obj, prop, recv) {
      const v = Reflect.get(obj, prop, recv);
      if (typeof v !== 'function') return v;
      const name = String(prop);
      return (...args: unknown[]) => {
        const t = args[0] as Target | undefined;
        if (t && typeof t === 'object' && isVirtual(t)) {
          return Promise.resolve(name === 'send' || name === 'sendPhoto' ? ++fakeId : undefined);
        }
        const r = v.apply(obj, args);
        if (!SEND_METHODS.has(name) || !t || typeof t !== 'object') return r;
        return Promise.resolve(r).then((id) => {
          try {
            const content = name === 'send' ? plain(String(args[1] ?? '')) : name === 'sendFile' ? String(args[1] ?? '') : name === 'sendMediaGroup' ? (args[1] as string[]).join('\n') : String((args[2] as { caption?: string } | undefined)?.caption ?? '');
            events.emit('outbound.send', {
              bot: t.bot,
              chatId: t.chatId,
              threadId: t.threadId,
              sessionId: sessionFor(t),
              messageId: typeof id === 'number' ? id : undefined,
              content,
              kind: name === 'send' ? 'text' : name === 'sendFile' ? 'file' : 'photo',
              replyTo: name === 'send' ? (args[2] as { replyTo?: number } | undefined)?.replyTo : undefined,
            });
          } catch {}
          return id;
        });
      };
    },
  });
}

/** Transport of `tgmux serve --api-only`: there are no chats; anything addressed to one fails. */
export class NullTransport implements Transport {
  private fail(): never {
    throw new Error('API-only mode (tgmux serve --api-only) has no chats');
  }
  async send(): Promise<number> {
    this.fail();
  }
  async edit(): Promise<void> {
    this.fail();
  }
  async sendFile(): Promise<void> {
    this.fail();
  }
  async typing(): Promise<void> {}
  async react(): Promise<void> {}
}
