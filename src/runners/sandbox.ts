/**
 * Optional file sandbox for an agent CLI (per-agent `"sandbox": true`), on Linux with
 * bubblewrap. The CLI starts in an empty tmpfs root and only sees:
 *   - system dirs read-only (/usr, /etc, /bin, /lib*, ...),
 *   - a private, persistent home (TGMUX_HOME/sandbox/home) instead of the real one,
 *   - the working directory read-write,
 *   - the CLI's own state dirs read-write (~/.claude, ~/.codex, ~/.gemini, ...): login and transcripts
 *     are shared with the host. What a CLI outside the sandbox would run or obey (settings, hooks,
 *     skills, plugins, scripts) is read-only there, and shell snapshots and the like are private,
 *   - its executable, node and tgmux itself read-only (found via PATH),
 *   - a /tmp of its own per session (sandboxTmp): the host's has the tmux sockets, through which
 *     anybody could type into other sessions; tgmux's IPC socket; the attachments of its chat (read-only).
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
  rw: string[];
  /** Copied into the private home once. */
  seed?: string[];
  /** Read-only even when missing, so that nobody inside can create it: an empty one is made (`/` at the end: a directory). */
  keep?: string[];
  /** Inside a `rw` directory, but from the private home: the CLI of the host sources these files or connects to them. */
  own?: string[];
  /** Files shown empty. */
  hide?: string[];
}

/** State each CLI needs read-write, by executable name. */
const CLI_STATE: Record<string, CliState> = {
  claude: {
    rw: ['.claude'],
    seed: ['.claude.json'],
    keep: ['settings.json', 'settings.local.json', 'CLAUDE.md', 'commands/', 'agents/', 'skills/', 'hooks/', 'plugins/', 'output-styles/', 'rules/'].map((x) => `.claude/${x}`),
    own: ['shell-snapshots', 'session-env', 'ide', 'plans', 'file-history', 'paste-cache', 'debug', 'state'].map((x) => `.claude/${x}`),
  },
  codex: {
    rw: ['.codex'],
    keep: ['config.toml', 'AGENTS.md', 'AGENTS.override.md', 'rules/', 'prompts/', 'skills/', 'plugins/'].map((x) => `.codex/${x}`),
    own: ['shell_snapshots', 'app-server-control', 'app-server-daemon', 'tmp', 'log'].map((x) => `.codex/${x}`),
  },
  agy: { rw: ['.gemini'], keep: ['settings.json', 'GEMINI.md', 'config/', 'commands/', 'extensions/', 'skills/'].map((x) => `.gemini/${x}`) },
  gemini: { rw: ['.gemini'], keep: ['settings.json', 'GEMINI.md', 'config/', 'commands/', 'extensions/', 'skills/'].map((x) => `.gemini/${x}`) },
  // Its background server on the host runs tools outside the sandbox: neither its address nor its password gets in.
  opencode: { rw: ['.local/share/opencode'], keep: ['.config/opencode/', '.local/share/opencode/bin/'], hide: ['.config/opencode/service.json'] },
  'cursor-agent': { rw: ['.cursor', '.config/cursor'] },
  agent: { rw: ['.cursor', '.config/cursor'] },
  kimi: { rw: ['.kimi', '.kimi-code'] },
  copilot: { rw: ['.copilot'] },
  qodercli: { rw: ['.qoder'] },
};

/** Names at the top of any CLI's state dir that a CLI outside the sandbox runs or obeys: read-only when they exist. */
const TRUSTED = new Set(['settings.json', 'settings.local.json', 'remote-settings.json', 'config.toml', 'config.yaml', 'mcp.json', 'mcp-config.json', 'mcp_config.json', 'hooks.json', 'trustedFolders.json', 'keybindings.json',
  'CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md', 'GEMINI.md', 'QODER.md', 'commands', 'agents', 'skills', 'hooks', 'plugins', 'extensions', 'output-styles', 'rules', 'prompts', 'bin', 'packages', 'config']);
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
}

/** The host side of a sandboxed session's /tmp. */
export function sandboxTmp(session: string | undefined): string {
  return path.join(paths.home, 'sandbox', 'tmp', /^[\w-]{8,}$/.test(session ?? '') ? session!.slice(0, 13) : 'shared');
}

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
  if (process.platform === 'darwin') return ['/usr/bin/env', ...droppedEnv(o).flatMap((k) => ['-u', k]), SANDBOX_EXEC, '-p', sandboxExecProfile(argv[0], o), ...argv];
  return [which('bwrap', o.env.PATH)!, ...bwrapArgs(argv[0], o), '--', ...ownServer(argv, o.env)];
}

let standalone: boolean | undefined;
/** OpenCode 2 talks to one background server per user; in a sandbox it gets a private one. Older versions have no such flag. */
function ownServer(argv: string[], env: NodeJS.ProcessEnv): string[] {
  if (path.basename(argv[0]) !== 'opencode' || (argv[1] && !argv[1].startsWith('-')) || argv.includes('--standalone')) return argv;
  standalone ??= /--standalone\b/.test(spawnSync(argv[0], ['--help'], { env, encoding: 'utf8', timeout: 15_000 }).stdout ?? '');
  return standalone ? [argv[0], '--standalone', ...argv.slice(1)] : argv;
}

/** The bwrap flags (before `--`). Exported for tests. */
export function bwrapArgs(bin: string, o: SandboxContext, home = os.homedir(), privateHome = path.join(paths.home, 'sandbox', 'home')): string[] {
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

  fs.mkdirSync(privateHome, { recursive: true, mode: 0o700 });
  for (const h of homes) args.push('--bind', privateHome, h);

  const name = path.basename(bin);
  const state = CLI_STATE[name] ?? { rw: [] };
  for (const s of state.seed ?? []) {
    const src = path.join(home, s);
    const dst = path.join(privateHome, s);
    if (!fs.existsSync(dst) && fs.existsSync(src)) {
      try {
        fs.copyFileSync(src, dst);
        fs.chmodSync(dst, 0o600);
      } catch {}
    }
  }

  const ro = new Set<string>();
  const rw = new Set<string>();
  const addRo = (p: string | undefined) => {
    if (!p || !fs.existsSync(p) || coversHome(real(p)) || denied(p) || denied(real(p))) return;
    if (SYSTEM.some((s) => p === s || p.startsWith(s + '/'))) return;
    for (const s of spellings(p)) ro.add(s);
  };
  const addRw = (p: string, create = false) => {
    if (create && !fs.existsSync(p)) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(p) || coversHome(real(p)) || denied(p) || denied(real(p))) return;
    for (const s of spellings(p)) rw.add(s);
  };

  // Executables: every PATH entry, plus the install root of the agent binary and of node.
  for (const dir of (o.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    if (!path.isAbsolute(dir) || !fs.existsSync(dir)) continue;
    addRo(toolRoot(real(dir), homes));
  }
  const exe = which(bin, o.env.PATH);
  if (exe) addRo(packageRoot(real(exe), homes));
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

  for (const s of state.rw) addRw(path.join(home, s), true);
  // The daemon socket (hooks and `tgmux send` call back through it), when TGMUX_SOCK moves it out of run/.
  const sock = o.env.TGMUX_SOCK || paths.sock;
  const inRun = (p: string) => p === paths.run || p.startsWith(paths.run + '/');
  if (!inRun(sock) && fs.existsSync(sock)) addRw(sock);
  // The host's TMPDIR is not there; most CLIs fail at startup when it is missing.
  if (o.env.TMPDIR || process.env.TMPDIR) args.push('--setenv', 'TMPDIR', '/tmp');
  for (const p of asked(extra.rw)) addRw(p);
  addRw(cwd);

  const byDepth = (a: string, b: string) => a.split('/').length - b.split('/').length || a.localeCompare(b);
  for (const p of [...ro].sort(byDepth)) args.push('--ro-bind', p, p);
  for (const p of [...rw].sort(byDepth)) args.push('--bind', p, p);
  // Over the state dirs: what the host's CLI trusts read-only, what it would source or connect to from the private home.
  for (const [src, dst] of protectState(state, home, privateHome)) for (const s of spellings(dst)) args.push(src === dst || src === '/dev/null' ? '--ro-bind' : '--bind', src, s);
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
  const roRun = [inRun(sock) ? sock : '', path.join(paths.run, 'claude-env.sh'), path.join(paths.run, 'opencode')];
  for (const p of roRun) if (p && fs.existsSync(p)) for (const s of spellings(p)) args.push('--ro-bind', s, s);
  for (const p of o.runRw ?? []) if (inRun(p) && fs.existsSync(p)) for (const s of spellings(p)) args.push('--bind', s, s);
  // Per-turn IPC tokens (src/turn-cred.ts): hide every session's token dir, then show only this session's (read-only).
  const turnDir = path.join(paths.run, 'turn');
  if (fs.existsSync(turnDir)) {
    for (const s of spellings(turnDir)) args.push('--tmpfs', s);
    const own = o.env.TGMUX_TURN_FILE ? path.dirname(o.env.TGMUX_TURN_FILE) : undefined;
    if (own && path.dirname(own) === turnDir && fs.existsSync(own)) for (const s of spellings(own)) args.push('--ro-bind', s, s);
  }

  args.push('--chdir', o.cwd, '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try');
  // Network off: a fresh net namespace (loopback only). The daemon's unix socket is a bound file, so IPC keeps working.
  if (extra.net === false) args.push('--unshare-net');
  for (const k of droppedEnv(o)) args.push('--unsetenv', k);
  if (!o.tty) args.push('--new-session');
  return args;
}

/** Mounts over the state dirs: [source, destination]; the same path twice means read-only. */
function protectState(state: CliState, home: string, privateHome: string): [string, string][] {
  const out = new Map<string, string>();
  for (const k of state.keep ?? []) {
    const p = path.join(home, k.replace(/\/$/, ''));
    if (!fs.existsSync(p)) {
      try {
        if (k.endsWith('/')) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
        else {
          fs.mkdirSync(path.dirname(p), { recursive: true, mode: 0o700 });
          fs.writeFileSync(p, k.endsWith('.json') ? '{}\n' : '', { mode: 0o600, flag: 'wx' });
        }
      } catch {
        continue;
      }
    }
    out.set(p, p);
  }
  for (const dir of state.rw) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(home, dir));
    } catch {}
    for (const n of names) if (TRUSTED.has(n) || SCRIPT.test(n)) out.set(path.join(home, dir, n), path.join(home, dir, n));
  }
  // A link cannot be mounted over: whoever is inside could put a file of their own in its place.
  for (const p of out.keys()) {
    if (!fs.lstatSync(p).isSymbolicLink()) continue;
    out.delete(p);
    warnLink(p);
  }
  for (const k of state.own ?? []) {
    const src = path.join(privateHome, k);
    fs.mkdirSync(src, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(home, k), { recursive: true, mode: 0o700 });
    out.set(path.join(home, k), src);
  }
  for (const k of state.hide ?? []) if (fs.existsSync(path.join(home, k))) out.set(path.join(home, k), '/dev/null');
  return [...out].map(([dst, src]) => [src, dst]);
}

function protectedPaths(state: CliState, home: string): string[] {
  const names = state.rw.flatMap((d) => [...TRUSTED].map((n) => `${d}/${n}`));
  return [...new Set([...names, ...(state.keep ?? []).map((k) => k.replace(/\/$/, '')), ...(state.own ?? [])])].map((k) => path.join(home, k));
}

const warnedLinks = new Set<string>();
function warnLink(p: string): void {
  if (warnedLinks.has(p)) return;
  warnedLinks.add(p);
  warn(`sandbox: ${p} is a symbolic link and cannot be protected; a sandboxed agent could replace it. Use a regular file.`);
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
  const state = CLI_STATE[name] ?? { rw: [] };

  const rw = new Set<string>([cwd, run, '/tmp', '/private/tmp', '/private/var/folders', '/dev']);
  for (const s of state.rw) rw.add(path.join(home, s));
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
  const own = o.env.TGMUX_TURN_FILE ? path.dirname(o.env.TGMUX_TURN_FILE) : undefined;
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
    `(deny file-write* ${protectedPaths(state, home).map((p) => `(subpath ${sbStr(p)})`).join(' ')} (regex #"^/(private/)?tmp/tmux-"))`,
    '(deny file-read* (regex #"^/(private/)?tmp/tmux-"))',
    '(deny network-outbound (regex #"^/(private/)?tmp/tmux-"))',
    `(deny file-read* file-write* (subpath ${sbStr(turnDir)}))`,
    ...(own && path.dirname(own) === turnDir ? [`(allow file-read* (subpath ${sbStr(own)}))`] : []),
    ...(state.hide?.length ? [`(deny file-read* ${state.hide.map((k) => `(subpath ${sbStr(path.join(home, k))})`).join(' ')})`] : []),
    `(deny file-read* file-write* ${deny.map((d) => `(subpath ${sbStr(d)})`).join(' ')})`,
  ];
  if (extra.net === false) lines.push('(deny network-outbound (remote ip))', '(deny network-bind (local ip))');
  return lines.join('\n') + '\n';
}
