/** `tgmux model-proxy status | key set <upstream> | key rm <upstream>`. */
import fs from 'node:fs';
import { audit } from '../audit.js';
import { loadConfig, paths, secrets } from '../config.js';
import { callIpc } from '../ipc.js';
import { readHostToken } from '../api/tokens.js';
import { upstreamsOf } from './config.js';

export const PROXY_USAGE = `用法：
  tgmux model-proxy status            代理埠、上游、最近的呼叫（需要 daemon 在執行）
  tgmux model-proxy key set <上游>    把上游的 API key 存進加密的 secret store（從 stdin 讀）
  tgmux model-proxy key rm <上游>

設定在 config.json 的 modelProxy；要讓某個 agent 走代理，在 agents.<id>.options 加 "modelProxy": true。
見 docs/plugins-api.md。`;

export async function modelProxyCmd(args: string[]): Promise<number> {
  const [sub, a1, a2] = args;
  try {
    if (!sub || sub === 'status') {
      const r = await callIpc(paths.sock, { op: 'model-proxy', action: 'status', host: readHostToken(paths.run) } as any);
      console.log(`model proxy：127.0.0.1:${r.port}（請求 ${r.requests}，錯誤 ${r.errors}，改用備援 ${r.fallbacks}）`);
      for (const u of r.upstreams) console.log(`  上游 ${u.name.padEnd(14)} ${u.protocol.padEnd(9)} ${u.baseUrl}  ${u.key ? 'API key ✓' : '沿用 CLI 自己的登入'}`);
      for (const c of r.recent.slice(0, 10)) console.log(`  ${new Date(c.at).toISOString().slice(11, 19)} ${c.session} ${c.protocol} ${c.model ?? '-'} → ${c.upstream ?? '-'} ${c.status} ${c.ms}ms${c.tokens ? ` ${c.tokens} tok` : ''}${c.error ? ` ${c.error}` : ''}`);
      return 0;
    }
    if (sub === 'key' && (a1 === 'set' || a1 === 'rm') && a2) {
      const ups = upstreamsOf(loadConfig().modelProxy);
      const up = ups[a2];
      if (!up) throw new Error(`沒有這個上游：${a2}（可用：${Object.keys(ups).join(', ')}）`);
      const name = up.keySecret;
      if (!name) throw new Error(`上游 ${a2} 沒有設定 keySecret`);
      if (a1 === 'rm') {
        console.log(secrets().delete(name) ? `已刪除 ${name}` : `${name} 本來就不存在`);
        audit('secret.delete', { name });
        return 0;
      }
      if (process.stdin.isTTY) process.stderr.write(`貼上 ${a2} 的 API key，然後按 Ctrl-D：\n`);
      const v = fs.readFileSync(0, 'utf8').trim();
      if (!v) throw new Error('沒有讀到 key');
      secrets().set(name, v);
      audit('secret.write', { name });
      console.log(`已加密存入 ${name}（daemon 30 秒內生效）`);
      return 0;
    }
    console.log(PROXY_USAGE);
    return sub === '--help' || sub === '-h' || sub === 'help' ? 0 : 2;
  } catch (e: any) {
    console.error(e?.message || String(e));
    return 1;
  }
}
