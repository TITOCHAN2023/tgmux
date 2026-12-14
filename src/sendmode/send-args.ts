/**
 * `tgmux send` argument parsing (botmux `botmux send` flags, Telegram subset).
 * Body precedence (botmux): --content-file > positional > stdin.
 */
import fs from 'node:fs';
import path from 'node:path';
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

export const SEND_USAGE = `用法：tgmux send [正文] [選項]          （正文也可以來自 stdin / heredoc）
  --response-kind progress|final|auxiliary   預設 progress；每輪最終答覆用 final，恰好一次
  --content-file F          從 UTF-8 檔案讀正文（優先於位置參數與 stdin）
  --images F / --files F / --videos F        附件（可重複，也可用逗號分隔）
  --mention <id|id:名字|@username>           @ 指定的人或 bot（可重複）
  --mention-back            @ 本輪發訊者
  --no-mention              不 @（群組裡三選一必填，私聊可省略）
  --buttons 'A|B|C'         可點選項，點擊後作為新訊息回到本會話（最多 8 個）
  --dm <userId|caller>      私訊本輪發訊者或管理者，不發到群組
成功：退出碼 0，stdout {"success":true,"messageId":…}；stderr 是下一步提示。`;

const KINDS: ResponseKind[] = ['progress', 'final', 'auxiliary'];

/** Throws on bad usage. `stdin` is only read when no other body source is given. */
export function parseSendArgs(args: string[], stdin: () => string): SendArgs {
  const req: SendArgs['req'] = {};
  const files: string[] = [];
  const words: string[] = [];
  let contentFile: string | undefined;
  const value = (i: number, flag: string): string => {
    const v = args[i];
    if (v === undefined) throw new Error(`${flag} 需要一個值`);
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
        if (!KINDS.includes(k)) throw new Error('--response-kind 只支援 progress|final|auxiliary');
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
        if (dm !== 'caller' && !(Number.isSafeInteger(dm) && dm > 0)) throw new Error('--dm 需要 user id 或 caller');
        req.dm = dm;
        break;
      }
      default:
        if (/^--[a-z]/.test(a) && inline === undefined && !words.length) throw new Error(`未知選項：${a}`);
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
  for (const f of files) if (!fs.existsSync(f)) throw new Error(`找不到檔案：${f}`);
  if (!req.text && !files.length) throw new Error('沒有內容可傳送');
  return { req };
}
