import { ensureHome, loadConfig } from '../config.js';
import { loadOrCreateToken, rotateToken, UnsafeTokenFileError } from './auth.js';
import { baseUrl, dashboardSettings, isLoopbackHost } from './settings.js';
import { t } from '../i18n/index.js';

/** `tgmux dashboard [current|rotate]`. The first output line is always just the URL. */
export function dashboardCommand(args: string[]): number {
  const sub = args[0] ?? 'current';
  if (sub !== 'current' && sub !== 'rotate') {
    console.error('usage: tgmux dashboard [current|rotate]');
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
