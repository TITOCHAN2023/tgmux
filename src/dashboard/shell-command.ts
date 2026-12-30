/**
 * Who may confirm the host terminal (shell-gate.ts). Adding somebody gives power over the host, so it
 * is done on the host only: `tgmux dashboard shell on <Telegram id>`. The chat can only take it away:
 * `/dash shell lock|off`, for global admins.
 */
import type { Config } from '../config.js';
import { audit } from '../audit.js';
import { t, type Locale } from '../i18n/index.js';
import { updateConfigFile } from '../pairing.js';
import type { HostTerminals } from './host-terminal.js';
import type { ShellGate } from './shell-gate.js';

export interface ShellCommandDeps {
  cfg: Config;
  /** Absent when no daemon runs: only the file is changed. */
  gate?: ShellGate;
  terminals: HostTerminals;
  /** 'cli', or the Telegram user. */
  by: 'cli' | number;
  /** Tell these admins about a change, not waited for (Telegram may be down); `text` is called in each one's language. */
  tell(uids: number[], text: (loc: Locale) => string): Promise<void>;
}

/** Returns HTML for the chat and plain text for the CLI. */
export async function shellCommand(arg: string, d: ShellCommandDeps): Promise<string> {
  const { cfg, by } = d;
  const [sub = '', id = '', extra] = arg.trim().split(/\s+/);
  const cmd = sub.toLowerCase();
  const host = by === 'cli';
  // Admins of a single bot are not admins of the host.
  if (!host && !cfg.admins.includes(by)) return t('dashboard.shell.adminsOnly');
  const users = (cfg.dashboard?.hostTerminal?.users ?? []).map(Number);
  const save = (list: number[]) => {
    updateConfigFile((raw) => {
      raw.dashboard = { ...raw.dashboard, hostTerminal: { ...raw.dashboard?.hostTerminal, users: list } };
    });
    cfg.dashboard = { ...cfg.dashboard, hostTerminal: { ...cfg.dashboard?.hostTerminal, users: list } };
  };
  // On the host a mistake is an error (exit code 1), in the chat an answer.
  const wrong = (text: string) => {
    if (host) throw new Error(text);
    return text;
  };
  const usage = () => wrong(t(host ? 'dashboard.shell.usageHost' : 'dashboard.shell.usage'));
  if (extra !== undefined || (id && !(host && cmd === 'on'))) return usage();
  switch (cmd) {
    case '':
      if (host) return t('dashboard.shell.statusHost', { ids: users.join(', ') || '-' });
      return t(users.includes(by) ? 'dashboard.shell.statusOn' : 'dashboard.shell.statusOff', { id: by });
    case 'on': {
      if (!host) return t('dashboard.shell.hostOnly', { id: by });
      const uid = Number(id);
      if (!cfg.admins.includes(uid)) return wrong(t('dashboard.shell.pickAdmin', { ids: cfg.admins.join(', ') || '-' }));
      if (!users.includes(uid)) {
        save([...users, uid]);
        audit('dashboard.shell_gate', { action: 'register', userId: uid, by });
        void d.tell([...users, uid], (loc) => t('dashboard.shell.registeredNotice', { id: uid }, loc));
      }
      return t('dashboard.shell.on', { id: uid });
    }
    case 'lock':
      return t('dashboard.shell.lockedN', { n: d.gate?.lock(undefined, by) ?? 0 });
    case 'off': {
      // For everyone: this is also the emergency stop.
      d.gate?.lock(undefined, by);
      const list = await d.terminals.list();
      for (const x of list) await d.terminals.kill(x.name).catch(() => false);
      // Last: a config file that cannot be written must not keep the shells alive.
      save([]);
      audit('dashboard.shell_gate', { action: 'off', by, ended: list.length });
      void d.tell(users.filter((u) => u !== by), (loc) => t('dashboard.shell.offNotice', { id: by }, loc));
      return t('dashboard.shell.offDone', { n: list.length });
    }
    default:
      return usage();
  }
}
