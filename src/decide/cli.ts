/** `tgmux decide …`: ask (inside a session), list, cancel; answer (host only, owner tools). */
import fs from 'node:fs';
import { paths } from '../config.js';
import { t } from '../i18n/index.js';
import { callIpc } from '../ipc.js';
import { readHostToken } from '../api/tokens.js';
import { sessionAuthFromEnv } from '../turn-cred.js';

export function decideUsage(): string {
  return t('chat.decide.usage');
}

function parse(args: string[]): { free: string[]; o: Record<string, string | boolean>; options: string[] } {
  const free: string[] = [];
  const o: Record<string, string | boolean> = {};
  const options: string[] = [];
  const valued = new Set(['--option', '-o', '--recommend', '--reason', '--context', '--context-file', '--key', '--state', '--text']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valued.has(a)) {
      const v = args[++i];
      if (v === undefined) throw new Error(t('chat.decide.needsValue', { flag: a }));
      if (a === '--option' || a === '-o') options.push(v);
      else o[a.slice(2)] = v;
    } else if (a === '--all' || a === '--json') o[a.slice(2)] = true;
    else if (a.startsWith('--')) throw new Error(t('chat.decide.unknownFlag', { flag: a, usage: decideUsage() }));
    else free.push(a);
  }
  return { free, o, options };
}

export async function decideCmd(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(decideUsage());
    return sub ? 0 : 2;
  }
  try {
    const { free, o, options } = parse(rest);
    if (sub === 'answer') {
      const [id, choice] = free;
      if (!id) throw new Error(decideUsage());
      if (process.env.TGMUX_SESSION) throw new Error(t('chat.decide.ownerOnly'));
      const r = await callIpc(paths.sock, { op: 'decide', action: 'answer', host: readHostToken(paths.run), id, choice, text: o.text } as any);
      console.log(t('chat.decide.answered', { id: r.id, choice: r.answer?.choice ?? '', delivery: r.delivery?.ok ? t('chat.decide.delivered') : r.delivery ? t('chat.decide.deliveryFailed', { error: r.delivery.error }) : '' }));
      return 0;
    }
    const auth = sessionAuthFromEnv(paths.run);
    if (!auth) throw new Error(t('chat.decide.sessionOnly'));
    if (sub === 'ask') {
      const question = free.join(' ').trim();
      if (!question) throw new Error(decideUsage());
      const context = typeof o['context-file'] === 'string' ? fs.readFileSync(o['context-file'], 'utf8') : (o.context as string | undefined);
      const r = await callIpc(paths.sock, { op: 'decide', action: 'ask', ...auth, question, options, recommend: o.recommend, reason: o.reason, context, key: o.key } as any);
      console.log(JSON.stringify({ success: true, id: r.id, updated: r.updated }));
      console.error(t('chat.decide.sent', { id: r.id }));
      return 0;
    }
    if (sub === 'list' || sub === 'ls') {
      const list = await callIpc(paths.sock, { op: 'decide', action: 'list', ...auth, all: !!o.all, state: o.state } as any);
      if (o.json) console.log(JSON.stringify(list, null, 2));
      else if (!list.length) console.log(t('chat.decide.none'));
      else for (const x of list) console.log(`#${x.id} [${x.state}] ${x.question}${x.answer?.choice ? ` → ${x.answer.choice}` : ''}${x.answer?.text ? t('chat.decide.listNote', { text: x.answer.text }) : ''}`);
      return 0;
    }
    if (sub === 'cancel') {
      if (!free[0]) throw new Error(decideUsage());
      await callIpc(paths.sock, { op: 'decide', action: 'cancel', ...auth, id: free[0] } as any);
      console.log(t('chat.decide.cancelled', { id: free[0] }));
      return 0;
    }
    console.error(decideUsage());
    return 2;
  } catch (e: any) {
    console.error(e?.message || String(e));
    return 1;
  }
}
