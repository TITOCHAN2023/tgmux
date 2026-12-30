/**
 * Commands that hand out power over the host or change its setup (BOT_COMMANDS below lists the others) are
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

type Rule = true | { readonly [word: string]: Rule };

const words = (...w: string[]): Record<string, true> => Object.fromEntries(w.map((x) => [x, true as const]));
const HELP = ['', 'help', '--help', '-h'];

/**
 * What may run inside a bot session: `true` = the command with any arguments, else the sub-commands
 * that may (`''` = none given). Everything that is not here is for the host (hostOnlyCommand), so a
 * new command has to be listed on purpose. The word must stand right after its command: with a flag
 * in between it counts as not listed. `init`, `pair` and `service` have no safe form (`--help` too runs them).
 *
 * `update`, `restart`, `stop` (and `start`, which they run) are allowed by choice: people ask their
 * agent to update tgmux.
 */
export const BOT_COMMANDS: { readonly [cmd: string]: Rule } = {
  ...words('', 'help', '--help', '-h', 'version', '--version', '-v'),
  // the session's own work, with its own credential
  ...words('send', 'history', 'schedule', 'schedules', 'bots', 'workflow', 'workflows', 'handoff', 'peers', 'ask', 'assign', 'rename', 'whiteboard', 'project', 'dispatch', 'report'),
  // run by the CLIs' hooks and the statusline
  ...words('hook', 'session-ready', 'user-prompt-hook', '__claude-compaction-v1', '__claude-stop-failure-v1', 'zcode-lifecycle-hook', 'statusline'),
  // the daemon's life
  ...words('start', 'stop', 'restart', 'update', 'upgrade'),
  // read-only
  ...words('list', 'status', 'logs', 'doctor', 'usage'),
  setup: words('--help'),
  init: {},
  pair: {},
  service: {},
  attach: {}, // the terminal of any session
  serve: {},
  dashboard: {},
  hub: { ...words(...HELP, 'status'), token: words('list'), cert: words('', 'list') },
  secret: { ...words('', 'list'), backend: words('') },
  secrets: { ...words('', 'list'), backend: words('') },
  group: words(...HELP, 'status'),
  'model-proxy': words(...HELP, 'status'),
  'agy-hook': words('', 'status'),
  plugin: { ...words(...HELP, 'list', 'ls', 'info', 'skill'), service: words('', 'status', 'logs') },
  plugins: { ...words(...HELP, 'list', 'ls', 'info', 'skill'), service: words('', 'status', 'logs') },
  decide: words(...HELP, 'ask', 'list', 'ls', 'cancel'),
  decisions: words(...HELP, 'ask', 'list', 'ls', 'cancel'),
  // headless sessions act with the host credential: any agent, folder and chat
  session: words('', '--help', 'list', 'ls', 'result', 'wait'),
  sessions: words('', '--help', 'list', 'ls', 'result', 'wait'),
  api: { ...words(''), token: words('', 'list', 'ls') },
  webhook: words('', 'list', 'ls', 'logs'),
  webhooks: words('', 'list', 'ls', 'logs'),
  hooks: words('', 'list'), // `test` runs the owner's commands
  voice: words('', 'status', 'test-tts', 'test-asr'),
  skill: words('', 'list', 'ls', 'show'),
  skills: words('', 'list', 'ls', 'show'),
  prompt: words('', 'show', 'history', 'export'),
};

/** The command (for the message) when these arguments are not for a bot session, else undefined. */
export function hostOnlyCommand(argv: string[]): string | undefined {
  const said = ['tgmux'];
  let rule: Rule = BOT_COMMANDS;
  for (let i = 0; ; i++) {
    const w = argv[i] ?? '';
    if (w && !w.startsWith('-')) said.push(w.slice(0, 40));
    const next: Rule | undefined = Object.hasOwn(rule, w) ? rule[w] : undefined;
    if (next === true) return undefined;
    if (!next) return said.join(' ');
    rule = next;
  }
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
