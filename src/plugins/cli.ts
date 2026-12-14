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

export const PLUGIN_USAGE = `用法：
  tgmux plugin list [--json]                    已安裝的插件、啟用範圍、能力
  tgmux plugin info <id>                        manifest 詳細內容
  tgmux plugin install <目錄|.tgz|npm 套件> [--link]
                                                安裝（不執行插件程式碼、不啟動服務）；--link 連結本機目錄（開發用）
  tgmux plugin enable <id> [--bot <名稱|all>]   對所有 bot（預設）或指定 bot 啟用；新會話生效
  tgmux plugin disable <id> [--bot <名稱|all>]
  tgmux plugin remove <id>                      解除安裝（服務要先停止；有插件依賴它時拒絕）
  tgmux plugin service status|start|stop|restart|logs [<id>]
                                                host service（需要 daemon 在執行）
  tgmux plugin skill <id>/<skill>               印出插件 skill（會話裡給非 Claude 的 CLI 用）

插件格式見 docs/plugins-api.md。`;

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
  const extra = [s.pid ? `pid ${s.pid}` : '', s.port ? `port ${s.port}` : '', s.restarts ? `重啟 ${s.restarts} 次` : '', s.lastExit ? `上次結束 code=${s.lastExit.code ?? '-'} signal=${s.lastExit.signal ?? '-'}` : ''].filter(Boolean).join('，');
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
          console.log('還沒有安裝插件。tgmux plugin install <目錄|.tgz|npm 套件>');
          return 0;
        }
        for (const r of list) {
          const m = reg.manifest(r.id);
          const scope = r.enabled ? '所有 bot' : r.bots.length ? `bot: ${r.bots.join(', ')}` : '未啟用';
          console.log(`${r.id.padEnd(20)} ${r.version.padEnd(10)} ${scope.padEnd(16)} ${m ? capabilities(m).join(' ') : '（安裝內容讀不到）'}${r.linked ? '  [link]' : ''}`);
        }
        return 0;
      }
      case 'info': {
        const m = reg.manifest(free[0] ?? '');
        if (!m) throw new Error(`沒有安裝插件 ${free[0] ?? ''}`);
        console.log(JSON.stringify({ ...reg.get(m.id), manifest: m }, null, 2));
        return 0;
      }
      case 'install':
      case 'add': {
        if (!free[0]) throw new Error(PLUGIN_USAGE);
        const r = reg.install(free[0], { link: rest.includes('--link'), running: await runningOnDaemon() });
        console.log(`已安裝 ${r.id} ${r.version}${r.linked ? '（link）' : ''}。啟用：tgmux plugin enable ${r.id}`);
        await reloadDaemon();
        return 0;
      }
      case 'enable':
      case 'disable': {
        if (!free[0]) throw new Error(PLUGIN_USAGE);
        const bot = flag('--bot');
        reg.setEnabled(free[0], sub === 'enable', bot, botNames());
        console.log(`${sub === 'enable' ? '已啟用' : '已停用'} ${free[0]}（${bot ? `bot: ${bot}` : '所有 bot'}）。新開的會話才會載入 skill / MCP；插件指令立即生效。`);
        await reloadDaemon();
        return 0;
      }
      case 'remove':
      case 'rm':
      case 'uninstall': {
        if (!free[0]) throw new Error(PLUGIN_USAGE);
        reg.remove(free[0], { running: await runningOnDaemon() });
        console.log(`已解除安裝 ${free[0]}`);
        await reloadDaemon();
        return 0;
      }
      case 'service': {
        const [action = 'status', id] = free;
        if (action === 'status') {
          const r = await daemon({ action: 'status' });
          if (!r.services.length) console.log('沒有提供 host service 的插件。');
          for (const s of r.services) console.log(fmtService(s));
          return 0;
        }
        if (!['start', 'stop', 'restart', 'logs'].includes(action) || !id) throw new Error(PLUGIN_USAGE);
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
        if (!text) throw new Error(`找不到插件 skill：${ref}`);
        process.stdout.write(text.endsWith('\n') ? text : text + '\n');
        return 0;
      }
      case '--help':
      case '-h':
      case 'help':
        console.log(PLUGIN_USAGE);
        return 0;
      default:
        console.error(PLUGIN_USAGE);
        return 2;
    }
  } catch (e: any) {
    console.error(e?.message || String(e));
    return 1;
  }
}
