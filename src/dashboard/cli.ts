import { readHostToken } from '../api/tokens.js';
import { ensureHome, loadConfig, paths } from '../config.js';
import { callIpc } from '../ipc.js';
import { daemonPid } from '../service.js';
import { refuseBot } from '../host-only.js';
import { HostTerminals } from './host-terminal.js';
import { webCommand } from './public-url.js';
import { needsTerminal, otpCommand } from './device-cli.js';
import { shellCommand } from './shell-command.js';
import { loadOrCreateToken, rotateToken, UnsafeTokenFileError } from './auth.js';
import { baseUrl, dashboardSettings, isLoopbackHost } from './settings.js';
import { t } from '../i18n/index.js';

const USAGE = 'usage: tgmux dashboard [current|rotate|local [port]|public [port]|url [<domain|ip:port>|off]|shell [on <telegram id>|lock|off]|otp [setup|add [name]|status|devices|remove <id>|off]]';

/** `tgmux dashboard [current|rotate|local|public|url|shell|otp]`. The first output line of current / rotate is always just the URL. */
export async function dashboardCommand(args: string[]): Promise<number> {
  const sub = args[0] ?? 'current';
  // The login link and who may open a shell give power over the host.
  if (refuseBot(`tgmux dashboard ${sub}`, { tty: (sub === 'shell' && args[1] === 'on') || (sub === 'otp' && needsTerminal(args[1])) })) return 1;
  if (sub === 'otp') return otpCommand(args.slice(1));
  if (sub === 'shell') return shellCmd(args.slice(1));
  if (sub === 'local' || sub === 'public' || sub === 'url') return webCmd(args);
  if (sub !== 'current' && sub !== 'rotate') {
    console.error(USAGE);
    return 1;
  }
  ensureHome();
  const s = dashboardSettings(loadConfig());
  let token: string;
  try {
    token = sub === 'rotate' ? rotateToken(s.tokenFile) : loadOrCreateToken(s.tokenFile);
  } catch (e) {
    if (e instanceof UnsafeTokenFileError) {
      console.error(t('cli.dashboard.unsafeToken', { error: e.message }));
      return 1;
    }
    throw e;
  }
  console.log(`${baseUrl(s)}/?token=${token}`);
  if (sub === 'rotate') console.log(t('cli.dashboard.rotated'));
  if (!s.enabled) console.log(t('cli.dashboard.disabled'));
  if (isLoopbackHost(s.host) && !s.publicUrl) {
    console.log(t('cli.dashboard.loopback', { host: s.host, port: s.port }));
  }
  console.log(t('cli.dashboard.secret'));
  return 0;
}

/** The running daemon changes it itself (no restart); without one only the file is written. */
async function webCmd(args: string[]): Promise<number> {
  const value = args.join(' ');
  const text = daemonPid()
    ? await callIpc(paths.sock, { op: 'public-url', value, host: readHostToken(paths.run) } as any, 45_000)
    : await webCommand(loadConfig(), value, 'cli');
  console.log(text ?? USAGE);
  return text ? 0 : 1;
}

async function shellCmd(args: string[]): Promise<number> {
  const value = args.join(' ');
  const text = daemonPid()
    ? await callIpc(paths.sock, { op: 'host-shell', value, host: readHostToken(paths.run) } as any, 45_000)
    : await shellCommand(value, { cfg: loadConfig(), terminals: new HostTerminals(), by: 'cli', tell: async () => {} });
  console.log(String(text));
  return 0;
}
