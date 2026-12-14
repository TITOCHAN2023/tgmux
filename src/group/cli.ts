/** `tgmux group login|logout|status`: the opt-in real-group backend (your own Telegram account). */
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { audit } from '../audit.js';
import { ensureHome, loadConfig, secrets } from '../config.js';
import type { SecretStore } from '../secrets.js';
import { hasUserSession, loadGram, loadUserSession, loginInteractive, logoutRemote, saveUserSession, USER_SESSION_SECRET, type GramModule, type LoginIO } from './mtproto.js';
import type { GroupConfig } from './types.js';

const HELP = `tgmux group — /g 的真群組模式（選用）

Telegram bot 不能自己建群組。登入你自己的 Telegram 帳號後，/g 可以用這個帳號建一個真正的超級群組，
把這個 daemon 的 bot 加進去並設為管理員。預設的 /g 只開話題，不需要這一步。

  tgmux group login    互動式登入（api_id / api_hash、手機號碼、登入碼、兩步驟驗證密碼）
  tgmux group status   顯示登入狀態與 /g 設定
  tgmux group logout   登出（撤銷 Telegram 端的 session）並刪除本機加密的 session

登入後在 config.json 設定 "group": { "backend": "mtproto" }（或 "auto"），或每次用 /g --real。
風險：這個 session 等同你帳號的完整權限；Telegram 對建群有頻率限制，濫用可能讓帳號受限。詳見 SECURITY.md。`;

export async function groupCmd(args: string[], deps: { store?: SecretStore; load?: () => Promise<GramModule>; io?: LoginIO } = {}): Promise<number> {
  const sub = args[0];
  const store = deps.store ?? secrets();
  let cfg: GroupConfig | undefined;
  try {
    cfg = loadConfig().group;
  } catch {
    cfg = undefined;
  }
  switch (sub) {
    case 'login': {
      if (!deps.io && !process.stdin.isTTY) {
        console.error('tgmux group login 需要在終端機互動執行（會問登入碼和密碼）。');
        return 1;
      }
      if (hasUserSession(store) && !args.includes('--force')) {
        console.error('已經登入過了。要換帳號先執行 tgmux group logout，或加 --force 覆蓋。');
        return 1;
      }
      ensureHome();
      const io = deps.io ?? terminalIO();
      try {
        console.log('⚠️ 這會讓 tgmux 以你的 Telegram 帳號身分建群組。session 只以加密方式存在本機的 secret store，請勿在共用主機上使用。');
        const s = await loginInteractive(io, cfg?.mtproto, deps.load ?? loadGram);
        saveUserSession(store, s);
        audit('group.login', { userId: s.userId });
        console.log(`✓ 已登入${s.username ? ` @${s.username}` : ''}${s.userId ? `（id ${s.userId}）` : ''}，session 已加密儲存（secret「${USER_SESSION_SECRET}」）。`);
        console.log('接著在 config.json 設定 "group": { "backend": "mtproto" }（或 "auto"），然後 tgmux restart；或每次用 /g --real。');
        return 0;
      } catch (e: any) {
        console.error(`登入失敗：${e?.message || e}`);
        return 1;
      } finally {
        (io as { close?: () => void }).close?.();
      }
    }
    case 'logout': {
      const s = loadUserSession(store);
      if (!s) {
        console.log('沒有登入。');
        return 0;
      }
      const remote = await logoutRemote(s, cfg?.mtproto, deps.load ?? loadGram).catch(() => false);
      store.delete(USER_SESSION_SECRET);
      audit('group.logout', { userId: s.userId, remote });
      console.log(remote ? '✓ 已登出並刪除本機 session。' : '✓ 已刪除本機 session（無法連線到 Telegram 撤銷；到 Telegram 設定 → 裝置 手動結束「tgmux」）。');
      return 0;
    }
    case 'status': {
      const s = (() => {
        try {
          return loadUserSession(store);
        } catch (e: any) {
          console.log(`session：無法解密（${e?.message || e}）`);
          return undefined;
        }
      })();
      console.log(`登入：${s ? `是${s.username ? ` @${s.username}` : ''}${s.userId ? `（id ${s.userId}）` : ''}，${s.savedAt}` : '否'}`);
      console.log(`後端：${cfg?.backend ?? 'topic'}${cfg?.workspaceChatId ? `；工作區 ${cfg.workspaceChatId}` : '；未設定工作區'}`);
      const pkg = await (deps.load ?? loadGram)().then(
        () => '已安裝',
        (e) => `未安裝（${e?.message || e}）`,
      );
      console.log(`gramjs：${pkg}`);
      return 0;
    }
    default:
      console.log(HELP);
      return sub && sub !== 'help' && sub !== '--help' ? 1 : 0;
  }
}

/** Line prompter on the terminal; hidden answers are not echoed. */
function terminalIO(): LoginIO & { close(): void } {
  let muted = false;
  const out = new Writable({
    write: (chunk, _enc, cb) => {
      if (!muted) process.stdout.write(chunk);
      cb();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output: out, terminal: true });
  const ask = (q: string, hide = false) =>
    new Promise<string>((resolve, reject) => {
      const onClose = () => reject(new Error('輸入已結束'));
      rl.once('close', onClose);
      process.stdout.write(`${q}: `);
      muted = hide;
      rl.question('', (a) => {
        muted = false;
        rl.off('close', onClose);
        if (hide) process.stdout.write('\n');
        resolve(a);
      });
    });
  return {
    ask: (q) => ask(q),
    hidden: (q) => ask(q, true),
    log: (s) => console.log(s),
    close: () => rl.close(),
  };
}
