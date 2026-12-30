/**
 * Optional file sandbox for an agent CLI (per-agent `"sandbox": true`), on Linux with
 * bubblewrap. The CLI starts in an empty tmpfs root and only sees:
 *   - system dirs read-only (/usr, /etc, /bin, /lib*, ...),
 *   - a home and a /tmp of its own per session ($TGMUX_HOME/sandbox/s/<session>),
 *   - the working directory read-write,
 *   - from the CLI's state in the real home: the transcripts of this directory read-write (tgmux reads
 *     them), and settings, skills, plugins and the like read-only. Everything else a CLI writes stays
 *     in the private home. So nothing a CLI outside the sandbox runs or obeys can be changed, also not
 *     by creating a file that does not exist yet. The login is copied in and kept in step (sandbox-login.ts),
 *   - its executable, node and tgmux itself read-only (found via PATH),
 *   - tgmux's IPC socket and the attachments of its chat (read-only).
 * Variables of the daemon that look like secrets are dropped, except the logins of the CLIs and `env`.
 * Everything else in the real home (~/.ssh, ~/.aws, ~/.tgmux secrets, other projects)
 * does not exist inside. Network is not restricted unless `"sandbox": { "net": false }`
 * (bwrap --unshare-net: only loopback inside; the IPC socket still works, but agents that
 * call a remote model API will fail).
 *
 * macOS: `sandbox-exec` with a generated profile (sandboxExecProfile). UNTESTED on real macOS.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from '../config.js';
import { CLI_LOGIN_ENV_KEYS } from '../env.js';
import type { SandboxOwn } from '../extension.js';
import { warn } from '../log.js';
import { shareLogin } from './sandbox-login.js';
import { t } from '../i18n/index.js';

export interface SandboxOptions {
  /** Extra read-write paths (~ allowed). */
  rw?: string[];
  /** Extra read-only paths (~ allowed). */
  ro?: string[];
  /** false: no network (see the file comment). Default true. */
  net?: boolean;
  /** Variables to pass on although their name looks like a secret (`OPENROUTER_API_KEY`). */
  env?: string[];
  /** Set by tgmux per session (src/extension.ts), never from the config. */
  own?: SandboxOwn;
}

/** Never bound, even when asked for. Relative to the real home. */
const DENY = ['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.netrc', '.password-store', '.pki', '.git-credentials', '.config/gh', '.config/gcloud'];

interface CliState {
  /** Copied into the private home once. */
  seed?: string[];
  /** Login files, kept in step with the host (sandbox-login.ts). Directly in one of `show`. */
  login?: string[];
  /** State dirs whose settings (TRUSTED, scripts) are shown read-only. */
  show?: string[];
  /** Shared with the host read-write: transcripts, which the daemon reads at the same path. A `/` at the end: a directory. */
  share?: (cwd: string) => string[];
  /** Files of `show` that are left out. */
  hide?: string[];
}

/** Claude keeps the transcripts of a directory under its path; a long one gets a suffix nobody else knows. */
const claudeProject = (cwd: string) => {
  const slug = cwd.replace(/[^A-Za-z0-9-]/g, '-');
  return slug.length > 200 ? '.claude/projects/' : `.claude/projects/${slug}/`;
};

/** State each CLI has in the home, by executable name. */
const CLI_STATE: Record<string, CliState> = {
  claude: { seed: ['.claude.json'], login: ['.claude/.credentials.json'], show: ['.claude'], share: (cwd) => [claudeProject(cwd)] },
  codex: { login: ['.codex/auth.json'], show: ['.codex'], share: () => ['.codex/sessions/', '.codex/history.jsonl'] },
  agy: {
    login: ['.gemini/oauth_creds.json', '.gemini/antigravity-cli/antigravity-oauth-token'],
    show: ['.gemini', '.gemini/antigravity-cli'],
    share: () => ['brain/', 'conversations/', 'history.jsonl'].map((x) => `.gemini/antigravity-cli/${x}`),
  },
  gemini: { login: ['.gemini/oauth_creds.json'], show: ['.gemini'] },
  // Its background server on the host runs tools outside the sandbox: neither its address nor its password gets in.
  opencode: { login: ['.local/share/opencode/auth.json'], show: ['.config/opencode'], hide: ['.config/opencode/service.json'] },
  'cursor-agent': { login: ['.config/cursor/auth.json'], show: ['.cursor', '.config/cursor'], share: () => ['.cursor/projects/', '.cursor/chats/'] },
  agent: { login: ['.config/cursor/auth.json'], show: ['.cursor', '.config/cursor'], share: () => ['.cursor/projects/', '.cursor/chats/'] },
  kimi: { show: ['.kimi', '.kimi-code'], share: () => ['.kimi/sessions/', '.kimi-code/sessions/'] },
  copilot: { show: ['.copilot'], share: () => ['.copilot/session-state/'] },
  qodercli: { show: ['.qoder'], share: () => ['.qoder/projects/'] },
};

/** Names in a CLI's state dir that configure it: shown read-only when they exist. */
const TRUSTED = new Set(['settings.json', 'settings.local.json', 'remote-settings.json', 'config.toml', 'config.yaml', 'mcp.json', 'mcp-config.json', 'mcp_config.json', 'hooks.json', 'trustedFolders.json', 'keybindings.json', 'opencode.json', 'opencode.jsonc',
  'CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md', 'QODER.md', 'commands', 'agents', 'skills', 'hooks', 'plugins', 'extensions', 'output-styles', 'rules', 'prompts', 'bin', 'packages', 'config', 'local', 'builtin', 'themes']);
const SCRIPT = /\.(sh|bash|zsh|fish|py|rb|pl|js|cjs|mjs|ts)$/;

/** Variables that must not get in: names that look like secrets, and sockets of the desktop session. */
const SECRET_ENV = /TOKEN|SECRET|PASSW|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|COOKIE|_AUTH$|_PAT$|^(SSH_AUTH_SOCK|SSH_AGENT_PID|GPG_AGENT_INFO|DBUS_SESSION_BUS_ADDRESS|DATABASE_URL|REDIS_URL|TMUX|TMUX_PANE)$/i;

/** Home dirs exposed whole (read-only) when a PATH entry is inside them. */
const TOOLCHAINS = ['.nodenv', '.nvm', '.npm-global', '.npm-packages', '.volta', '.bun', '.deno', '.cargo', '.rustup', '.pyenv', '.rbenv', '.asdf', '.sdkman', '.fnm', '.linuxbrew'];

const SYSTEM = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/etc', '/opt', '/nix', '/snap'];

let probe: { ok: boolean; error?: string } | undefined;

/** Whether bubblewrap can run here (Linux, bwrap on PATH, unprivileged user namespaces). */
export function sandboxAvailable(env: NodeJS.ProcessEnv = process.env): { ok: boolean; error?: string } {
  if (probe) return probe;
  if (process.platform === 'darwin') {
    return (probe = fs.existsSync(SANDBOX_EXEC) ? { ok: true } : { ok: false, error: t('core.sandbox.noSandboxExec', { bin: SANDBOX_EXEC }) });
  }
  if (process.platform !== 'linux') return (probe = { ok: false, error: t('core.sandbox.unsupported') });
  const bwrap = which('bwrap', env.PATH);
  if (!bwrap) return (probe = { ok: false, error: t('core.sandbox.noBwrap') });
  const r = spawnSync(bwrap, ['--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--unshare-pid', '--', 'true'], { timeout: 10_000, encoding: 'utf8' });
  if (r.status !== 0) {
    return (probe = { ok: false, error: t('core.sandbox.bwrapFailed', { err: (r.stderr || r.error?.message || '').trim().slice(0, 200) }) });
  }
  return (probe = { ok: true });
}

export interface SandboxContext {
  cwd: string;
  env: NodeJS.ProcessEnv;
  sandbox?: SandboxOptions | boolean;
  /** tmux drivers keep the controlling terminal (no --new-session). */
  tty?: boolean;
  /** Directories under $TGMUX_HOME/run this CLI must write (e.g. its codex app-server socket dir). */
  runRw?: string[];
  /** Files under $TGMUX_HOME/run this CLI must read. */
  roRun?: string[];
}

/** What a sandboxed session has of its own on the host: `home` and `tmp`. */
export function sandboxDir(session: string | undefined): string {
  return path.join(paths.home, 'sandbox', 's', /^[\w-]{8,}$/.test(session ?? '') ? session!.slice(0, 13) : 'shared');
}

/** The host side of its /tmp. */
export const sandboxTmp = (session: string | undefined): string => path.join(sandboxDir(session), 'tmp');

/** Names of the daemon's variables a sandboxed CLI must not see; what tgmux set for this session (another value) stays. */
export function droppedEnv(o: Pick<SandboxContext, 'env' | 'sandbox'>, host: NodeJS.ProcessEnv = process.env): string[] {
  const extra = typeof o.sandbox === 'object' ? o.sandbox.env ?? [] : [];
  const keep = new Set<string>([...CLI_LOGIN_ENV_KEYS, ...extra]);
  return Object.keys(host).filter((k) => SECRET_ENV.test(k) && !keep.has(k) && (o.env[k] === undefined || o.env[k] === host[k]) && !/^TGMUX_/.test(k)).sort();
}

/** Wrap argv in bwrap when the agent is sandboxed; otherwise return it unchanged. */
export function sandboxArgv(argv: string[], o: SandboxContext): string[] {
  if (!o.sandbox) return argv;
  const ok = sandboxAvailable(o.env);
  if (!ok.ok) throw new Error(ok.error);
  if (typeof o.sandbox === 'object' && o.sandbox.net === false) warnNoNet(argv[0]);
  if (process.platform === 'darwin') return [...without(dropped(o)), SANDBOX_EXEC, '-p', sandboxExecProfile(argv[0], o), ...argv];
  // Files of run/ that the command line names (Claude's settings file).
  const roRun = argv.filter((a) => a.startsWith(paths.run + '/') && fs.statSync(a, { throwIfNoEntry: false })?.isFile());
  // Dropped before bwrap: it stays as PID 1 inside, where anybody can read the environment it started with.
  const args = bwrapArgs(argv[0], { ...o, roRun });
  return [...without(dropped(o)), which('bwrap', o.env.PATH)!, ...args, '--', ...sameDirs(o), ...ownServer(argv, o.env)];
}

/**
 * bwrap resolves the paths when it starts, and another sandboxed session that can write above one could
 * put a link in its place after our check. So the first thing inside compares what was mounted.
 */
function sameDirs(o: SandboxContext): string[] {
  const extra: SandboxOptions = typeof o.sandbox === 'object' ? o.sandbox : {};
  const want: string[] = [];
  for (const p of new Set([o.cwd, ...[...(extra.rw ?? []), ...(extra.ro ?? [])].map((x) => expand(x, os.homedir()))].map((x) => real(x)))) {
    let fd: number;
    try {
      fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (e: any) {
      if (e?.code === 'ENOENT' && p !== real(o.cwd)) continue; // not mounted either
      throw e;
    }
    try {
      if (process.platform === 'linux' && fs.readlinkSync(`/proc/self/fd/${fd}`) !== p) throw new Error(t('core.sandbox.cwdMoved', { cwd: o.cwd, now: p }));
      const st = fs.fstatSync(fd, { bigint: true });
      want.push(p, `${st.dev}:${st.ino}`);
    } finally {
      fs.closeSync(fd);
    }
  }
  // The working directory comes first and has to be there; the others may have been refused.
  const script = 'c=$1; while [ "$1" != -- ]; do i=$(/usr/bin/stat -c %d:%i -- "$1" 2>/dev/null); m=$(/usr/bin/stat -c %m -- "$1" 2>/dev/null); if [ "$i" != "$2" ] && { [ "$1" = "$c" ] || [ "$m" = "$1" ]; }; then echo "tgmux: $1 was replaced while the sandbox started" >&2; exit 126; fi; shift 2; done; shift; exec "$@"';
  return ['/bin/sh', '-c', script, 'sh', ...want, '--'];
}

const without = (names: string[]) => (names.length ? ['/usr/bin/env', ...names.flatMap((k) => ['-u', k])] : []);

/** A pane also gets what the tmux server was started with, maybe by an earlier daemon. */
function dropped(o: SandboxContext): string[] {
  if (!o.tty) return droppedEnv(o);
  const r = spawnSync('tmux', ['-L', process.env.TGMUX_TMUX_SOCKET || 'tgmux', 'show-environment', '-g'], { encoding: 'utf8', timeout: 5000 });
  const server = Object.fromEntries((r.stdout ?? '').split('\n').flatMap((l) => (/^[A-Za-z_]\w*=/.test(l) ? [[l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]] : [])));
  return droppedEnv(o, { ...server, ...process.env });
}

let standalone: boolean | undefined;
/** OpenCode 2 talks to one background server per user; in a sandbox it gets a private one. Older versions have no such flag. */
function ownServer(argv: string[], env: NodeJS.ProcessEnv): string[] {
  if (path.basename(argv[0]) !== 'opencode' || (argv[1] && !argv[1].startsWith('-')) || argv.includes('--standalone')) return argv;
  standalone ??= /--standalone\b/.test(spawnSync(argv[0], ['--help'], { env, encoding: 'utf8', timeout: 15_000 }).stdout ?? '');
  return standalone ? [argv[0], '--standalone', ...argv.slice(1)] : argv;
}

/** The bwrap flags (before `--`). Exported for tests. */
export function bwrapArgs(bin: string, o: SandboxContext, home = os.homedir(), privateHome = path.join(sandboxDir(o.env.TGMUX_SESSION), 'home')): string[] {
  const realHome = real(home);
  const homes = [...new Set([home, realHome])];
  const inHome = (p: string) => homes.some((h) => p === h || p.startsWith(h + '/'));
  const rel = (p: string) => {
    for (const h of homes) if (p.startsWith(h + '/')) return p.slice(h.length + 1);
    return undefined;
  };
  const tgHome = real(paths.home);
  /** tgmux's own state: tokens, secrets, the config, other sandboxes. */
  const isTgmux = (p: string) => [paths.home, tgHome].some((h) => p === h || p.startsWith(h + '/') || h.startsWith(p.endsWith('/') ? p : p + '/'));
  const denied = (p: string) => {
    const r = rel(p);
    return r !== undefined && DENY.some((d) => r === d || r.startsWith(d + '/'));
  };
  /** Same path seen through each spelling of the home dir. */
  const spellings = (p: string) => {
    const out = new Set([p, real(p)]);
    for (const s of [...out]) {
      const r = rel(s);
      if (r !== undefined) for (const h of homes) out.add(path.join(h, r));
    }
    return [...out];
  };
  const coversHome = (p: string) => homes.some((h) => h === p || h.startsWith(p.endsWith('/') ? p : p + '/')) || p === '/';

  const cwd = real(o.cwd);
  if (coversHome(cwd)) throw new Error(t('core.sandbox.homeCwd', { cwd: o.cwd }));
  if (denied(cwd) || isTgmux(cwd)) throw new Error(t('core.sandbox.deniedCwd', { cwd: o.cwd }));

  const args = ['--tmpfs', '/'];
  // System dirs; symlinks (merged /usr) are recreated, links pointing elsewhere are dropped.
  for (const d of SYSTEM) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(d);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      const t = fs.readlinkSync(d);
      const abs = path.resolve(path.dirname(d), t);
      if (SYSTEM.some((s) => abs === s || abs.startsWith(s + '/'))) args.push('--symlink', t, d);
    } else if (st.isDirectory()) {
      args.push('--ro-bind', d, d);
    }
  }
  const tmp = sandboxTmp(o.env.TGMUX_SESSION);
  fs.mkdirSync(tmp, { recursive: true, mode: 0o700 });
  args.push('--proc', '/proc', '--dev', '/dev', '--bind', tmp, '/tmp');
  // resolv.conf is often a link into /run.
  for (const f of ['/etc/resolv.conf', '/etc/hosts']) {
    try {
      const target = real(f);
      if (target.startsWith('/run/')) args.push('--ro-bind-try', path.dirname(target), path.dirname(target));
    } catch {}
  }

  const fresh = !fs.existsSync(privateHome);
  fs.mkdirSync(privateHome, { recursive: true, mode: 0o700 });
  for (const h of homes) args.push('--bind', privateHome, h);

  const name = path.basename(bin);
  const state = CLI_STATE[name] ?? {};
  // Only into a new one: later the agent may have put links there.
  for (const s of fresh ? state.seed ?? [] : []) {
    try {
      fs.copyFileSync(path.join(home, s), path.join(privateHome, s));
      fs.chmodSync(path.join(privateHome, s), 0o600);
    } catch {}
  }
  if (state.login) shareLogin(privateHome, home, state.login);

  const ro = new Set<string>();
  const rw = new Set<string>();
  const addRo = (p: string | undefined) => {
    if (!p || !fs.existsSync(p) || coversHome(real(p)) || denied(p) || denied(real(p))) return;
    if (SYSTEM.some((s) => p === s || p.startsWith(s + '/'))) return;
    for (const s of spellings(p)) ro.add(s);
  };
  const addRw = (p: string) => {
    if (!fs.existsSync(p) || coversHome(real(p)) || denied(p) || denied(real(p))) return;
    for (const s of spellings(p)) rw.add(s);
  };

  /** Tools: found through links, which an agent may have made when they are in a directory it can write. */
  const writable = [cwd, ...(typeof o.sandbox === 'object' ? o.sandbox.rw ?? [] : []).map((p) => real(expand(p, home)))];
  const addTool = (from: string, p: string) => {
    if (isTgmux(p) || writable.some((w) => real(path.dirname(from)) === w || real(path.dirname(from)).startsWith(w + '/'))) return;
    addRo(p);
  };
  // Executables: every PATH entry, plus the install root of the agent binary and of node.
  for (const dir of (o.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (!path.isAbsolute(dir) || !fs.existsSync(dir)) continue;
    addTool(dir, toolRoot(real(dir), homes));
  }
  const exe = which(bin, o.env.PATH);
  if (exe) addTool(exe, packageRoot(real(exe), homes));
  addRo(path.dirname(path.dirname(real(process.execPath))));
  // tgmux itself (hooks run `node dist/cli.js hook`) and its node_modules.
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  addRo(real(root));
  if (fs.existsSync(path.join(root, 'node_modules'))) addRo(real(path.join(root, 'node_modules')));
  addRo(path.join(home, '.gitconfig'));
  const extra: SandboxOptions = typeof o.sandbox === 'object' ? o.sandbox : {};
  for (const p of [extra.own?.attachments, ...(extra.own?.ro ?? [])]) addRo(p);
  const asked = (list: string[] | undefined) => (list ?? []).map((p) => expand(p, home)).filter((p) => !isTgmux(p) && !isTgmux(real(p)));
  for (const p of asked(extra.ro)) addRo(p);

  // The daemon socket (hooks and `tgmux send` call back through it), when TGMUX_SOCK moves it out of run/.
  const sock = o.env.TGMUX_SOCK || paths.sock;
  const inRun = (p: string) => p === paths.run || p.startsWith(paths.run + '/');
  if (!inRun(sock) && fs.existsSync(sock)) addRw(sock);
  // The host's TMPDIR is not there; most CLIs fail at startup when it is missing.
  if (o.env.TMPDIR || process.env.TMPDIR) args.push('--setenv', 'TMPDIR', '/tmp');
  for (const p of asked(extra.rw)) addRw(p);
  addRw(cwd);

  // Mount points in the private home: older versions of bwrap follow links there, out to the host.
  if (!fresh) for (const p of [...ro, ...rw, ...stateMounts(state, home, cwd).map(([, dst]) => dst)]) {
    const r = rel(p);
    if (r) dropLinks(privateHome, r);
  }

  const byDepth = (a: string, b: string) => a.split('/').length - b.split('/').length || a.localeCompare(b);
  for (const p of [...ro].sort(byDepth)) args.push('--ro-bind', p, p);
  for (const p of [...rw].sort(byDepth)) args.push('--bind', p, p);
  for (const [src, dst, flag] of stateMounts(state, home, cwd)) for (const s of spellings(dst)) args.push(flag, src, s);
  // What is never shown stays out when a directory above it was asked for.
  for (const h of homes) {
    for (const d of DENY.map((x) => path.join(h, x))) {
      if (![...rw, ...ro].some((p) => d.startsWith(p + '/'))) continue;
      const st = fs.statSync(d, { throwIfNoEntry: false });
      if (st) args.push(...(st.isDirectory() ? ['--tmpfs', d] : ['--ro-bind', '/dev/null', d]));
    }
  }
  // tgmux's own code stays read-only when the working directory holds it, and the tmux sockets hidden.
  const covered = (p: string) => [...rw, ...ro].some((d) => p === d || p.startsWith(d + '/'));
  if ([...rw].some((d) => real(root) === d || real(root).startsWith(d + '/'))) args.push('--ro-bind', real(root), real(root));
  const sockets = path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid?.() ?? 0}`);
  if (covered(sockets) || covered(real(sockets))) args.push('--tmpfs', real(sockets));
  // run/ holds every session's pane logs and codex sockets and tgmux's own helper scripts, which
  // unsandboxed sessions load: never writable as a whole. An empty tmpfs, then only what this CLI
  // needs: the daemon socket (bound read-only: connect works, it cannot be removed or replaced),
  // tgmux's helper files read-only, and the directories its runner asks for.
  for (const s of spellings(paths.run)) args.push('--tmpfs', s);
  const roRun = [inRun(sock) ? sock : '', path.join(paths.run, 'claude-env.sh'), path.join(paths.run, 'opencode'), ...(o.roRun ?? [])];
  for (const p of roRun) if (p && fs.existsSync(p)) for (const s of spellings(p)) args.push('--ro-bind', s, s);
  for (const p of o.runRw ?? []) if (inRun(p) && fs.existsSync(p)) for (const s of spellings(p)) args.push('--bind', s, s);
  // Per-turn IPC tokens (src/turn-cred.ts): hide every session's token dir, then show only this session's (read-only).
  const turnDir = path.join(paths.run, 'turn');
  if (fs.existsSync(turnDir)) {
    for (const s of spellings(turnDir)) args.push('--tmpfs', s);
    const own = o.env.TGMUX_TURN_FILE ? path.dirname(o.env.TGMUX_TURN_FILE) : undefined;
    if (own && path.dirname(own) === turnDir && fs.existsSync(own)) for (const s of spellings(own)) args.push('--ro-bind', s, s);
  }

  args.push('--chdir', cwd, '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try');
  // Network off: a fresh net namespace (loopback only). The daemon's unix socket is a bound file, so IPC keeps working.
  if (extra.net === false) args.push('--unshare-net');
  if (!o.tty) args.push('--new-session');
  return args;
}

/** Removes links on the way to `rel` below `base`. */
function dropLinks(base: string, rel: string): void {
  let p = base;
  for (const part of rel.split('/')) {
    p = path.join(p, part);
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink()) return fs.unlinkSync(p);
  }
}

/** May tgmux read this file as the transcript of a sandboxed Claude? Its hooks tell the path, so anything can come in. */
export function ownTranscript(file: string, cwd: string, home = os.homedir()): boolean {
  const dir = real(path.join(home, claudeProject(real(cwd))));
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st && !st.isFile()) return false;
  const parent = real(path.dirname(file));
  return parent === dir || (path.basename(dir) === 'projects' && path.dirname(parent) === dir);
}

/** Mounts of the CLI's state from the real home: [source, destination, flag]. */
function stateMounts(state: CliState, home: string, cwd: string): [string, string, string][] {
  const out: [string, string, string][] = [];
  const hide = new Set(state.hide ?? []);
  for (const dir of state.show ?? []) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(home, dir));
    } catch {}
    for (const n of names) {
      const p = path.join(home, dir, n);
      if ((TRUSTED.has(n) || SCRIPT.test(n)) && !hide.has(`${dir}/${n}`) && fs.existsSync(p)) out.push([real(p), p, '--ro-bind']);
    }
  }
  for (const k of state.share?.(cwd) ?? []) {
    const p = path.join(home, k.replace(/\/$/, ''));
    if (!fs.existsSync(p)) {
      fs.mkdirSync(k.endsWith('/') ? p : path.dirname(p), { recursive: true, mode: 0o700 });
      if (!k.endsWith('/')) fs.writeFileSync(p, '', { mode: 0o600, flag: 'a' });
    }
    out.push([real(p), p, '--bind']);
  }
  return out;
}

/**
 * Directories a sandboxed session may send files from: what is mounted for it, minus what never is.
 * `cwd` is the real path of its working directory.
 */
export function sandboxRoots(o: Pick<SandboxContext, 'sandbox'> & { cwd: string; session: string }, home = os.homedir()): { roots: string[]; denied(p: string): boolean } {
  const extra: SandboxOptions = typeof o.sandbox === 'object' ? o.sandbox : {};
  const tg = real(paths.home);
  const covers = (p: string, q: string) => q === p || q.startsWith(p.endsWith('/') ? p : p + '/');
  const user = [o.cwd, ...[...(extra.rw ?? []), ...(extra.ro ?? [])].map((p) => real(expand(p, home)))].filter((p) => !covers(p, real(home)) && !covers(p, tg) && !covers(tg, p));
  const deny = DENY.map((d) => real(path.join(home, d)));
  return { roots: [...user, real(sandboxTmp(o.session)), ...(extra.own?.attachments ? [real(extra.own.attachments)] : [])], denied: (p) => deny.some((d) => covers(d, p)) };
}

/** What to expose for a PATH entry: the entry itself, except toolchain trees (~/.nodenv/shims -> ~/.nodenv). */
function toolRoot(dir: string, homes: string[]): string {
  for (const h of homes) {
    if (!dir.startsWith(h + '/')) continue;
    const parts = dir.slice(h.length + 1).split('/');
    // ~/.local and ~/.config hold many apps' data; only take the exact entry there.
    // Version managers and package prefixes: shims and symlinks point elsewhere in the same tree.
    if (TOOLCHAINS.includes(parts[0])) return path.join(h, parts[0]);
    return dir;
  }
  return dir;
}

/** Install root of a resolved executable: nearest package.json ancestor (npm), else ~/.local/share/<app>, else its dir. */
function packageRoot(file: string, homes: string[]): string {
  let d = path.dirname(file);
  for (let i = 0; i < 5 && d !== '/'; i++, d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'package.json'))) return d;
  }
  for (const h of homes) {
    const m = file.slice(h.length + 1).match(/^\.local\/share\/[^/]+/);
    if (file.startsWith(h + '/') && m) return path.join(h, m[0]);
  }
  return toolRoot(path.dirname(file), homes);
}

function real(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function expand(p: string, home: string): string {
  return p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : path.resolve(p);
}

export function which(bin: string, PATH = process.env.PATH ?? ''): string | undefined {
  if (bin.includes('/')) return fs.existsSync(bin) ? path.resolve(bin) : undefined;
  for (const dir of PATH.split(path.delimiter).filter(Boolean)) {
    const f = path.join(dir, bin);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return undefined;
}

// ================================================================ network warning

const warnedNoNet = new Set<string>();
function warnNoNet(bin: string): void {
  if (warnedNoNet.has(bin)) return;
  warnedNoNet.add(bin);
  warn(`sandbox: network disabled for ${path.basename(bin)} ("sandbox": {"net": false}); agents that call a remote model API will fail`);
}

// ================================================================ macOS sandbox-exec (UNTESTED on real macOS)

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** SBPL string literal. */
function sbStr(p: string): string {
  return '"' + p.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Seatbelt profile for `sandbox-exec -p`. macOS cannot swap the home directory like bwrap, so the
 * profile works on the real paths: writes are denied everywhere except the working directory, the
 * CLI's state dirs, temp dirs and tgmux's run dir; reads inside the home are denied except for
 * those plus PATH tool dirs and extra `ro` paths; the DENY list (~/.ssh, ~/.aws, ...) and other
 * sessions' turn tokens are denied last (later rules win in SBPL). `net: false` denies outbound IP
 * (unix sockets, i.e. the tgmux IPC, still work).
 *
 * Generated and unit-tested as text only; it has NOT been run on a real Mac.
 */
export function sandboxExecProfile(bin: string, o: SandboxContext, home = os.homedir(), tgmuxHome = paths.home, run = paths.run): string {
  const cwd = real(o.cwd);
  const inHome = (p: string) => p === home || p.startsWith(home + '/');
  const covers = (p: string) => p === '/' || home === p || home.startsWith(p.endsWith('/') ? p : p + '/');
  if (covers(cwd)) throw new Error(t('core.sandbox.homeCwd', { cwd: o.cwd }));
  const deny = DENY.map((d) => path.join(home, d));
  if ([...deny, tgmuxHome].some((d) => cwd === d || cwd.startsWith(d + '/')) || tgmuxHome.startsWith(cwd + '/')) throw new Error(t('core.sandbox.deniedCwd', { cwd: o.cwd }));
  const extra: SandboxOptions = typeof o.sandbox === 'object' ? o.sandbox : {};
  const name = path.basename(bin);
  const state = CLI_STATE[name] ?? {};
  const own = [...(state.show ?? []), ...(state.share?.(cwd) ?? []), ...(name === 'opencode' ? ['.local/share/opencode', '.local/state/opencode', '.cache/opencode'] : [])].map((x) => x.replace(/\/$/, ''));

  const rw = new Set<string>([cwd, run, '/tmp', '/private/tmp', '/private/var/folders', '/dev']);
  for (const s of own) rw.add(path.join(home, s));
  for (const s of state.seed ?? []) rw.add(path.join(home, s));
  if (o.env.TMPDIR) rw.add(real(o.env.TMPDIR));
  const sock = o.env.TGMUX_SOCK || paths.sock;
  rw.add(sock);
  for (const p of extra.rw ?? []) rw.add(expand(p, home));

  const ro = new Set<string>([home, path.join(home, '.gitconfig')]);
  for (const dir of (o.env.PATH ?? '').split(path.delimiter).filter(Boolean)) if (path.isAbsolute(dir) && inHome(dir)) ro.add(dir);
  const exe = which(bin, o.env.PATH);
  if (exe && inHome(real(exe))) ro.add(packageRoot(real(exe), [home]));
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  if (inHome(root)) ro.add(root);
  for (const p of extra.ro ?? []) ro.add(expand(p, home));

  const turnDir = path.join(run, 'turn');
  const turn = o.env.TGMUX_TURN_FILE ? path.dirname(o.env.TGMUX_TURN_FILE) : undefined;
  const lines = [
    '(version 1)',
    ';; Generated by tgmux (src/runners/sandbox.ts). UNTESTED on real macOS.',
    '(allow default)',
    '(deny file-write* (subpath "/"))',
    `(allow file-write* ${[...rw].sort().map((p) => `(subpath ${sbStr(p)})`).join(' ')})`,
    `(deny file-read* (subpath ${sbStr(home)}))`,
    // The home dir itself must be listable / stat-able; ro entries are subpaths.
    `(allow file-read* (literal ${sbStr(home)}) ${[...ro].filter((p) => p !== home).sort().map((p) => `(subpath ${sbStr(p)})`).join(' ')} ${[...rw].filter(inHome).sort().map((p) => `(subpath ${sbStr(p)})`).join(' ')})`,
    // tgmux's own state (secrets, config) stays hidden even if it is inside an allowed path.
    `(deny file-read* file-write* (subpath ${sbStr(tgmuxHome)}))`,
    `(allow file-read* file-write* (subpath ${sbStr(run)}))`,
    ...[extra.own?.attachments, ...(extra.own?.ro ?? [])].flatMap((p) => (p ? [`(allow file-read* (subpath ${sbStr(p)}))`] : [])),
    // The host's CLI runs or obeys these; tmux sockets reach every other session.
    `(deny file-write* ${(state.show ?? []).flatMap((d) => [...TRUSTED].map((n) => path.join(home, d, n))).map((p) => `(subpath ${sbStr(p)})`).join(' ')} (regex #"^/(private/)?tmp/tmux-"))`,
    '(deny file-read* (regex #"^/(private/)?tmp/tmux-"))',
    '(deny network-outbound (regex #"^/(private/)?tmp/tmux-"))',
    `(deny file-read* file-write* (subpath ${sbStr(turnDir)}))`,
    ...(turn && path.dirname(turn) === turnDir ? [`(allow file-read* (subpath ${sbStr(turn)}))`] : []),
    ...(state.hide?.length ? [`(deny file-read* ${state.hide.map((k) => `(subpath ${sbStr(path.join(home, k))})`).join(' ')})`] : []),
    `(deny file-read* file-write* ${deny.map((d) => `(subpath ${sbStr(d)})`).join(' ')})`,
  ];
  if (extra.net === false) lines.push('(deny network-outbound (remote ip))', '(deny network-bind (local ip))');
  return lines.join('\n') + '\n';
}
