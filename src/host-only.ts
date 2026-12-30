/**
 * Commands that hand out power over the host (dashboard token, who may open the host terminal) are
 * for a person at a terminal of the host, not for an agent that a bot user talks to, and not for the
 * dashboard's own shell. This stops an agent from doing it on request. It is not a sandbox: a program
 * with the same system account can always read the files itself.
 */
import { execFileSync } from 'node:child_process';
import { daemonPid } from './service.js';
import { t } from './i18n/index.js';

export interface Proc {
  pid: number;
  ppid: number;
  command: string;
}

function processes(): Proc[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'command='], { encoding: 'utf8', maxBuffer: 16 << 20, timeout: 5000 });
  return out.split('\n').flatMap((l) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }] : [];
  });
}

/** Does this process come from a tgmux session: under the daemon, or in a pane of tgmux's tmux server? */
export function startedByBot(o: { env?: NodeJS.ProcessEnv; pid?: number; daemon?: number | null; socket?: string; list?: () => Proc[] } = {}): boolean {
  const env = o.env ?? process.env;
  if (env.TGMUX_SESSION || env.TGMUX_TURN_FILE || env.TGMUX_TURN_TOKEN) return true;
  const socket = o.socket ?? (env.TGMUX_TMUX_SOCKET || 'tgmux');
  if (env.TMUX && env.TMUX.split(',')[0].split('/').pop() === socket) return true;
  const daemon = o.daemon === undefined ? daemonPid() : o.daemon;
  let list: Proc[];
  try {
    list = (o.list ?? processes)();
  } catch {
    return false; // no ps here: the environment is all there is to go by
  }
  const byPid = new Map(list.map((p) => [p.pid, p]));
  const seen = new Set<number>();
  for (let p = byPid.get(o.pid ?? process.pid); p && !seen.has(p.pid); p = byPid.get(p.ppid)) {
    seen.add(p.pid);
    if (p.pid === daemon) return true;
    const m = /^(?:\S*\/)?tmux(?::\s+server)?\s+(?:.*?\s)?-L\s*(\S+)/.exec(p.command);
    if (m && m[1] === socket) return true;
  }
  return false;
}

/** Prints why and returns true when the command must not go on. `tty`: also needs somebody at a keyboard. */
export function refuseBot(cmd: string, o: { tty?: boolean } = {}): boolean {
  if (startedByBot()) {
    console.error(t('cli.hostOnly.bot', { cmd }));
    return true;
  }
  if (o.tty && !(process.stdin.isTTY && process.stdout.isTTY)) {
    console.error(t('cli.hostOnly.tty', { cmd }));
    return true;
  }
  return false;
}
