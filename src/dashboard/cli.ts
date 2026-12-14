import { ensureHome, loadConfig } from '../config.js';
import { loadOrCreateToken, rotateToken, UnsafeTokenFileError } from './auth.js';
import { baseUrl, dashboardSettings, isLoopbackHost } from './settings.js';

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
      console.error(`拒絕使用 token 檔：${e.message}`);
      return 1;
    }
    throw e;
  }
  console.log(`${baseUrl(s)}/?token=${token}`);
  if (sub === 'rotate') console.log('已輪換 token：舊的登入連結、已登入的瀏覽器和所有終端連結都已失效。');
  if (!s.enabled) console.log('注意：config.json 裡 dashboard.enabled 是 false，daemon 不會啟動管理後台。');
  if (isLoopbackHost(s.host) && !s.publicUrl) {
    console.log(`只監聽本機 ${s.host}:${s.port}。從別台電腦開請用 SSH 轉發：ssh -L ${s.port}:127.0.0.1:${s.port} <這台主機>`);
  }
  console.log('這個連結等於管理員密碼：只給自己用，不要貼到群組。外流時執行 tgmux dashboard rotate。');
  return 0;
}
