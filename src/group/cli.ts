/** `tgmux group login|logout|status`: the opt-in real-group backend (your own Telegram account). */
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { audit } from '../audit.js';
import { ensureHome, loadConfig, secrets } from '../config.js';
import type { SecretStore } from '../secrets.js';
import { hasUserSession, loadGram, loadUserSession, loginInteractive, logoutRemote, saveUserSession, USER_SESSION_SECRET, type GramModule, type LoginIO } from './mtproto.js';
import type { GroupConfig } from './types.js';
import { t } from '../i18n/index.js';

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
        console.error(t('automation.group.cli.needTty'));
        return 1;
      }
      if (hasUserSession(store) && !args.includes('--force')) {
        console.error(t('automation.group.cli.alreadyLoggedIn'));
        return 1;
      }
      ensureHome();
      const io = deps.io ?? terminalIO();
      try {
        console.log(t('automation.group.cli.warning'));
        const s = await loginInteractive(io, cfg?.mtproto, deps.load ?? loadGram);
        saveUserSession(store, s);
        audit('group.login', { userId: s.userId });
        console.log(t('automation.group.cli.loggedIn', { who: whoLabel(s), secret: USER_SESSION_SECRET }));
        console.log(t('automation.group.cli.next'));
        return 0;
      } catch (e: any) {
        console.error(t('automation.group.cli.loginFailed', { error: e?.message || e }));
        return 1;
      } finally {
        (io as { close?: () => void }).close?.();
      }
    }
    case 'logout': {
      const s = loadUserSession(store);
      if (!s) {
        console.log(t('automation.group.cli.notLoggedIn'));
        return 0;
      }
      const remote = await logoutRemote(s, cfg?.mtproto, deps.load ?? loadGram).catch(() => false);
      store.delete(USER_SESSION_SECRET);
      audit('group.logout', { userId: s.userId, remote });
      console.log(remote ? t('automation.group.cli.loggedOut') : t('automation.group.cli.deletedLocal'));
      return 0;
    }
    case 'status': {
      const s = (() => {
        try {
          return loadUserSession(store);
        } catch (e: any) {
          console.log(t('automation.group.cli.cannotDecrypt', { error: e?.message || e }));
          return undefined;
        }
      })();
      console.log(s ? t('automation.group.cli.statusYes', { who: whoLabel(s), saved: s.savedAt }) : t('automation.group.cli.statusNo'));
      console.log(t('automation.group.cli.backend', { backend: cfg?.backend ?? 'topic', ws: cfg?.workspaceChatId ? t('automation.group.cli.ws', { id: cfg.workspaceChatId }) : t('automation.group.cli.noWs') }));
      const pkg = await (deps.load ?? loadGram)().then(
        () => t('automation.group.cli.installed'),
        (e) => t('automation.group.cli.notInstalled', { error: e?.message || e }),
      );
      console.log(t('automation.group.cli.gramjs', { status: pkg }));
      return 0;
    }
    default:
      console.log(t('automation.group.cli.help'));
      return sub && sub !== 'help' && sub !== '--help' ? 1 : 0;
  }
}

/** " @user（id 1）" after "logged in". */
function whoLabel(s: { username?: string; userId?: string | number }): string {
  return `${s.username ? ` @${s.username}` : ''}${s.userId ? t('automation.group.cli.idLabel', { id: s.userId }) : ''}`;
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
      const onClose = () => reject(new Error(t('automation.group.cli.inputClosed')));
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
