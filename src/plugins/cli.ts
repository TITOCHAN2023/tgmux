/** `tgmux plugin …`: install / list / enable / disable / remove, host services, plugin skills. */
import { loadConfig, paths } from '../config.js';
import { resolveBots } from '../bots.js';
import { callIpc } from '../ipc.js';
import { readHostToken } from '../api/tokens.js';
import { sessionAuthFromEnv } from '../turn-cred.js';
import { capabilities } from './manifest.js';
import { PluginRegistry } from './registry.js';
import { pluginSkillText } from './session.js';
import type { ServiceStatus } from './supervisor.js';
import { t } from '../i18n/index.js';

/** Usage text in the current locale. */
export function pluginUsage(): string {
  return t('integrations.plugin.usage');
}


async function daemon(req: Record<string, unknown>): Promise<any> {
  return callIpc(paths.sock, { op: 'plugin', host: readHostToken(paths.run), ...req } as any, 30_000);
}

async function runningOnDaemon(): Promise<(id: string) => boolean> {
  try {
    const r = await daemon({ action: 'status' });
    const up = new Set((r.services as ServiceStatus[]).filter((s) => ['running', 'starting', 'backoff'].includes(s.state)).map((s) => s.id));
    return (id) => up.has(id);
  } catch {
    return () => false;
  }
}

async function reloadDaemon(): Promise<void> {
  await daemon({ action: 'reload' }).catch(() => {}); // a host op: daemon() carries the host credential
}

function botNames(): string[] {
  try {
    return resolveBots(loadConfig()).map((b) => b.name);
  } catch {
    return ['main'];
  }
}

function fmtService(s: ServiceStatus): string {
  const extra = [s.pid ? `pid ${s.pid}` : '', s.port ? `port ${s.port}` : '', s.restarts ? t('integrations.plugin.restarts', { n: s.restarts }) : '', s.lastExit ? t('integrations.plugin.lastExit', { code: s.lastExit.code ?? '-', signal: s.lastExit.signal ?? '-' }) : ''].filter(Boolean).join(t('integrations.plugin.sep'));
  return `${s.id.padEnd(20)} ${s.state.padEnd(8)} ${s.mode}${extra ? `  ${extra}` : ''}`;
}

export async function pluginCmd(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const reg = new PluginRegistry(paths.home);
  const flag = (name: string) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const free = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--bot'].includes(rest[i - 1])));
  try {
    switch (sub) {
      case undefined:
      case 'list':
      case 'ls': {
        const list = reg.list();
        if (rest.includes('--json')) {
          console.log(JSON.stringify(list.map((r) => ({ ...r, capabilities: (m => (m ? capabilities(m) : []))(reg.manifest(r.id)) })), null, 2));
          return 0;
        }
        if (!list.length) {
          console.log(t('integrations.plugin.none'));
          return 0;
        }
        for (const r of list) {
          const m = reg.manifest(r.id);
          const scope = r.enabled ? t('integrations.plugin.allBots') : r.bots.length ? `bot: ${r.bots.join(', ')}` : t('integrations.plugin.disabled');
          console.log(`${r.id.padEnd(20)} ${r.version.padEnd(10)} ${scope.padEnd(16)} ${m ? capabilities(m).join(' ') : t('integrations.plugin.unreadable')}${r.linked ? '  [link]' : ''}`);
        }
        return 0;
      }
      case 'info': {
        const m = reg.manifest(free[0] ?? '');
        if (!m) throw new Error(t('integrations.plugin.notInstalled', { id: free[0] ?? '' }));
        console.log(JSON.stringify({ ...reg.get(m.id), manifest: m }, null, 2));
        return 0;
      }
      case 'install':
      case 'add': {
        if (!free[0]) throw new Error(pluginUsage());
        const r = reg.install(free[0], { link: rest.includes('--link'), running: await runningOnDaemon() });
        console.log(t('integrations.plugin.installed', { id: r.id, version: r.version, link: r.linked ? t('integrations.plugin.linkTag') : '' }));
        await reloadDaemon();
        return 0;
      }
      case 'enable':
      case 'disable': {
        if (!free[0]) throw new Error(pluginUsage());
        const bot = flag('--bot');
        reg.setEnabled(free[0], sub === 'enable', bot, botNames());
        console.log(t(sub === 'enable' ? 'integrations.plugin.enabled' : 'integrations.plugin.disabledMsg', { id: free[0], scope: bot ? `bot: ${bot}` : t('integrations.plugin.allBots') }));
        await reloadDaemon();
        return 0;
      }
      case 'remove':
      case 'rm':
      case 'uninstall': {
        if (!free[0]) throw new Error(pluginUsage());
        reg.remove(free[0], { running: await runningOnDaemon() });
        console.log(t('integrations.plugin.removed', { id: free[0] }));
        await reloadDaemon();
        return 0;
      }
      case 'service': {
        const [action = 'status', id] = free;
        if (action === 'status') {
          const r = await daemon({ action: 'status' });
          if (!r.services.length) console.log(t('integrations.plugin.noServices'));
          for (const s of r.services) console.log(fmtService(s));
          return 0;
        }
        if (!['start', 'stop', 'restart', 'logs'].includes(action) || !id) throw new Error(pluginUsage());
        const r = await daemon({ action, id });
        if (action === 'logs') {
          console.log('── stdout'.padEnd(40, '─'));
          for (const l of r.out) console.log(l);
          console.log('── stderr'.padEnd(40, '─'));
          for (const l of r.err) console.log(l);
        } else console.log(fmtService(r));
        return 0;
      }
      case 'skill': {
        const ref = free[0] ?? '';
        const auth = sessionAuthFromEnv(paths.run);
        // Inside a session ask the daemon (it knows the session's bot); on the host read the files.
        const text = auth ? (await callIpc(paths.sock, { op: 'plugin', action: 'skill', ref, ...auth } as any)).text : pluginSkillText(reg, ref);
        if (!text) throw new Error(t('integrations.plugin.skillNotFound', { ref }));
        process.stdout.write(text.endsWith('\n') ? text : text + '\n');
        return 0;
      }
      case '--help':
      case '-h':
      case 'help':
        console.log(pluginUsage());
        return 0;
      default:
        console.error(pluginUsage());
        return 2;
    }
  } catch (e: any) {
    console.error(e?.message || String(e));
    return 1;
  }
}
