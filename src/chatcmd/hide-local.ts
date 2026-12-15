/**
 * hideLocalAddresses: local URLs and host paths in what the bot posts become placeholders
 * (botmux hides them from cards and replies). A Proxy keeps every optional Transport method.
 */
import os from 'node:os';
import { t as tr } from '../i18n/index.js';
import type { Target } from '../store.js';
import type { Transport } from '../transport.js';

const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|[\w-]+\.local)(?::\d+)?(?:[^\s<>"']*[^\s<>"',.;:!?)\]])?/gi;

export function hideLocal(text: string, home = os.homedir()): string {
  let out = text.replace(LOCAL_URL, tr('chat.hideLocal.url'));
  if (home && home.length > 1) {
    const esc = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`${esc}(?=[/\\s<"'\`)]|$)`, 'g'), '~');
  }
  return out;
}

export function hideLocalTransport(tx: Transport, enabled: (t: Target) => boolean): Transport {
  return new Proxy(tx, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv);
      if (typeof v !== 'function') return v;
      if (prop === 'send')
        return (t: Target, html: string, o?: any) => target.send(t, enabled(t) ? hideLocal(html) : html, o && enabled(t) && o.plain ? { ...o, plain: hideLocal(o.plain) } : o);
      if (prop === 'edit')
        return (t: Target, id: number, html: string, o?: any) => target.edit(t, id, enabled(t) ? hideLocal(html) : html, o && enabled(t) && o.plain ? { ...o, plain: hideLocal(o.plain) } : o);
      if (prop === 'draft' || prop === 'richDraft') return (t: Target, id: number, text: string, o?: any) => (v as Function).call(target, t, id, enabled(t) ? hideLocal(text) : text, o);
      // Captions: a file's (plain) and a photo's (HTML) are posted text too.
      if (prop === 'sendFile') return (t: Target, file: string, caption?: string, o?: any) => target.sendFile(t, file, caption && enabled(t) ? hideLocal(caption) : caption, o);
      if (prop === 'sendMediaGroup') return (t: Target, files: string[], o?: any) => (v as Function).call(target, t, files, o?.caption && enabled(t) ? { ...o, caption: hideLocal(o.caption) } : o);
      if (prop === 'sendPhoto') return (t: Target, png: Buffer, o?: any) => (v as Function).call(target, t, png, o?.caption && enabled(t) ? { ...o, caption: hideLocal(o.caption) } : o);
      if (prop === 'editPhoto') return (t: Target, id: number, png: Buffer, o?: any) => (v as Function).call(target, t, id, png, o?.caption && enabled(t) ? { ...o, caption: hideLocal(o.caption) } : o);
      return v.bind(target);
    },
  });
}
