/**
 * `tgmux send` argument parsing (botmux `botmux send` flags, Telegram subset).
 * Body precedence (botmux): --content-file > positional > stdin.
 */
import fs from 'node:fs';
import path from 'node:path';
import { t } from '../i18n/index.js';
import type { ResponseKind } from './prompts.js';

export interface SendArgs {
  help?: boolean;
  req: {
    text?: string;
    files?: string[];
    dm?: number | 'caller';
    kind?: ResponseKind;
    mention?: string[];
    mentionBack?: boolean;
    noMention?: boolean;
    buttons?: string[];
  };
}

/** `tgmux send --help` text in the current locale. */
export function sendUsage(): string {
  return t('prompts.sendmode.args.usage');
}

/** Usage text in the locale in effect at import (kept for older importers: prefer sendUsage()). */
export const SEND_USAGE = sendUsage();

const KINDS: ResponseKind[] = ['progress', 'final', 'auxiliary'];

/** Throws on bad usage. `stdin` is only read when no other body source is given. */
export function parseSendArgs(args: string[], stdin: () => string): SendArgs {
  const req: SendArgs['req'] = {};
  const files: string[] = [];
  const words: string[] = [];
  let contentFile: string | undefined;
  const value = (i: number, flag: string): string => {
    const v = args[i];
    if (v === undefined) throw new Error(t('prompts.sendmode.args.needsValue', { flag }));
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    let a = args[i];
    let inline: string | undefined;
    const eq = a.match(/^(--[a-z-]+)=([\s\S]*)$/);
    if (eq) {
      a = eq[1];
      inline = eq[2];
    }
    const take = (flag: string) => (inline !== undefined ? inline : value(++i, flag));
    switch (a) {
      case '-h':
      case '--help':
        return { help: true, req };
      case '--response-kind': {
        const k = take(a) as ResponseKind;
        if (!KINDS.includes(k)) throw new Error(t('prompts.sendmode.args.badKind'));
        req.kind = k;
        break;
      }
      case '--content-file':
        contentFile = take(a);
        break;
      case '--image':
      case '--images':
      case '--file':
      case '--files':
      case '-f':
      case '--video':
      case '--videos':
        for (const f of take(a).split(',').map((x) => x.trim()).filter(Boolean)) files.push(path.resolve(f));
        break;
      case '--mention':
        (req.mention ??= []).push(...take(a).split(',').map((x) => x.trim()).filter(Boolean));
        break;
      case '--mention-back':
        req.mentionBack = true;
        break;
      case '--no-mention':
        req.noMention = true;
        break;
      case '--buttons':
      case '--button':
        (req.buttons ??= []).push(...take(a).split('|').map((x) => x.trim()).filter(Boolean));
        break;
      case '--dm': {
        const v = take(a);
        const dm = v === 'caller' || v === 'me' ? 'caller' : Number(v);
        if (dm !== 'caller' && !(Number.isSafeInteger(dm) && dm > 0)) throw new Error(t('prompts.sendmode.args.badDm'));
        req.dm = dm;
        break;
      }
      default:
        if (/^--[a-z]/.test(a) && inline === undefined && !words.length) throw new Error(t('prompts.sendmode.args.unknownOption', { option: a }));
        words.push(args[i]);
    }
  }
  let text: string;
  if (contentFile !== undefined) text = fs.readFileSync(contentFile, 'utf8');
  else if (words.length) {
    text = words.join(' ');
    // A single positional line keeps literal "\n\n" as a paragraph break (botmux rule).
    if (!text.includes('\n')) text = text.replace(/\\n\\n/g, '\n\n');
  } else text = stdin();
  if (text.trim()) req.text = text;
  if (files.length) req.files = files;
  for (const f of files) if (!fs.existsSync(f)) throw new Error(t('prompts.sendmode.args.fileNotFound', { file: f }));
  if (!req.text && !files.length) throw new Error(t('prompts.sendmode.args.empty'));
  return { req };
}
