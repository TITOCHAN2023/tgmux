/** `tgmux model-proxy status | key set <upstream> | key rm <upstream>`. */
import fs from 'node:fs';
import { audit } from '../audit.js';
import { loadConfig, paths, secrets } from '../config.js';
import { callIpc } from '../ipc.js';
import { readHostToken } from '../api/tokens.js';
import { upstreamsOf } from './config.js';
import { t } from '../i18n/index.js';

/** Usage text in the current locale. */
export function proxyUsage(): string {
  return t('integrations.proxy.usage');
}

export async function modelProxyCmd(args: string[]): Promise<number> {
  const [sub, a1, a2] = args;
  try {
    if (!sub || sub === 'status') {
      const r = await callIpc(paths.sock, { op: 'model-proxy', action: 'status', host: readHostToken(paths.run) } as any);
      console.log(t('integrations.proxy.status', { port: r.port, requests: r.requests, errors: r.errors, fallbacks: r.fallbacks }));
      for (const u of r.upstreams) console.log(t('integrations.proxy.upstream', { name: u.name.padEnd(14), protocol: u.protocol.padEnd(9), url: u.baseUrl, key: u.key ? 'API key ✓' : t('integrations.proxy.cliLogin') }));
      for (const c of r.recent.slice(0, 10)) console.log(`  ${new Date(c.at).toISOString().slice(11, 19)} ${c.session} ${c.protocol} ${c.model ?? '-'} → ${c.upstream ?? '-'} ${c.status} ${c.ms}ms${c.tokens ? ` ${c.tokens} tok` : ''}${c.error ? ` ${c.error}` : ''}`);
      return 0;
    }
    if (sub === 'key' && (a1 === 'set' || a1 === 'rm') && a2) {
      const ups = upstreamsOf(loadConfig().modelProxy);
      const up = ups[a2];
      if (!up) throw new Error(t('integrations.proxy.noUpstream', { name: a2, list: Object.keys(ups).join(', ') }));
      const name = up.keySecret;
      if (!name) throw new Error(t('integrations.proxy.noKeySecret', { name: a2 }));
      if (a1 === 'rm') {
        console.log(secrets().delete(name) ? t('integrations.proxy.deleted', { name }) : t('integrations.proxy.notExist', { name }));
        audit('secret.delete', { name });
        return 0;
      }
      if (process.stdin.isTTY) process.stderr.write(t('integrations.proxy.paste', { name: a2 }));
      const v = fs.readFileSync(0, 'utf8').trim();
      if (!v) throw new Error(t('integrations.proxy.noKey'));
      secrets().set(name, v);
      audit('secret.write', { name });
      console.log(t('integrations.proxy.stored', { name }));
      return 0;
    }
    console.log(proxyUsage());
    return sub === '--help' || sub === '-h' || sub === 'help' ? 0 : 2;
  } catch (e: any) {
    console.error(e?.message || String(e));
    return 1;
  }
}
