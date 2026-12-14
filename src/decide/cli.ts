/** `tgmux decide …`: ask (inside a session), list, cancel; answer (host only, owner tools). */
import fs from 'node:fs';
import { paths } from '../config.js';
import { callIpc } from '../ipc.js';
import { readHostToken } from '../api/tokens.js';
import { sessionAuthFromEnv } from '../turn-cred.js';

export const DECIDE_USAGE = `用法：
  （在 tgmux 會話裡）
  tgmux decide ask "<問題>" --option "A=做法 → 後果" --option "B=…" [--recommend A] [--reason "…"]
                   [--context "…" | --context-file F] [--key 去重鍵]
                   請負責人拍板：送出決策卡，答案之後會以新訊息回到這個會話（不會卡住）
  tgmux decide list [--all] [--state pending|answered|cancelled|all] [--json]
  tgmux decide cancel <id>
  （主機上，代替負責人回覆）
  tgmux decide answer <id> [<選項>] [--text "說明"]`;

function parse(args: string[]): { free: string[]; o: Record<string, string | boolean>; options: string[] } {
  const free: string[] = [];
  const o: Record<string, string | boolean> = {};
  const options: string[] = [];
  const valued = new Set(['--option', '-o', '--recommend', '--reason', '--context', '--context-file', '--key', '--state', '--text']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valued.has(a)) {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} 需要一個值`);
      if (a === '--option' || a === '-o') options.push(v);
      else o[a.slice(2)] = v;
    } else if (a === '--all' || a === '--json') o[a.slice(2)] = true;
    else if (a.startsWith('--')) throw new Error(`不認識的參數 ${a}\n${DECIDE_USAGE}`);
    else free.push(a);
  }
  return { free, o, options };
}

export async function decideCmd(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(DECIDE_USAGE);
    return sub ? 0 : 2;
  }
  try {
    const { free, o, options } = parse(rest);
    if (sub === 'answer') {
      const [id, choice] = free;
      if (!id) throw new Error(DECIDE_USAGE);
      if (process.env.TGMUX_SESSION) throw new Error('決策只能由負責人回覆，不能在會話裡代為拍板');
      const r = await callIpc(paths.sock, { op: 'decide', action: 'answer', host: readHostToken(paths.run), id, choice, text: o.text } as any);
      console.log(`已回覆 #${r.id}：${r.answer?.choice ?? ''}${r.delivery?.ok ? '（已交回會話）' : r.delivery ? `（交回失敗：${r.delivery.error}）` : ''}`);
      return 0;
    }
    const auth = sessionAuthFromEnv(paths.run);
    if (!auth) throw new Error('tgmux decide ask / list / cancel 只能在 tgmux 會話裡使用');
    if (sub === 'ask') {
      const question = free.join(' ').trim();
      if (!question) throw new Error(DECIDE_USAGE);
      const context = typeof o['context-file'] === 'string' ? fs.readFileSync(o['context-file'], 'utf8') : (o.context as string | undefined);
      const r = await callIpc(paths.sock, { op: 'decide', action: 'ask', ...auth, question, options, recommend: o.recommend, reason: o.reason, context, key: o.key } as any);
      console.log(JSON.stringify({ success: true, id: r.id, updated: r.updated }));
      console.error(`決策 #${r.id} 已送給負責人。答案會以新訊息「[tgmux 決策回覆 #${r.id}]」回到這個會話；現在可以結束這一輪。`);
      return 0;
    }
    if (sub === 'list' || sub === 'ls') {
      const list = await callIpc(paths.sock, { op: 'decide', action: 'list', ...auth, all: !!o.all, state: o.state } as any);
      if (o.json) console.log(JSON.stringify(list, null, 2));
      else if (!list.length) console.log('沒有決策。');
      else for (const x of list) console.log(`#${x.id} [${x.state}] ${x.question}${x.answer?.choice ? ` → ${x.answer.choice}` : ''}${x.answer?.text ? `（${x.answer.text}）` : ''}`);
      return 0;
    }
    if (sub === 'cancel') {
      if (!free[0]) throw new Error(DECIDE_USAGE);
      await callIpc(paths.sock, { op: 'decide', action: 'cancel', ...auth, id: free[0] } as any);
      console.log(`已取消 #${free[0]}`);
      return 0;
    }
    console.error(DECIDE_USAGE);
    return 2;
  } catch (e: any) {
    console.error(e?.message || String(e));
    return 1;
  }
}
