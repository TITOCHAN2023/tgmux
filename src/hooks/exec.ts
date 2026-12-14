import { spawn } from 'node:child_process';

/** Variables a hook process inherits from the daemon; everything else (tokens, API keys) is dropped. */
const KEEP_ENV = ['PATH', 'HOME', 'TMPDIR', 'SHELL', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM'];

export function hookEnv(event: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of KEEP_ENV) if (base[k] !== undefined) env[k] = base[k];
  env.TGMUX_HOOK_EVENT = event;
  // Scripts written for botmux keep working.
  env.BOTMUX_HOOK_EVENT = event;
  return env;
}

/**
 * Split a command line into argv without a shell: whitespace separates words, single and double
 * quotes group, backslash escapes the next character (outside single quotes). No `~`, globs,
 * pipes or redirections; use a script or `bash -c '…'` for those.
 */
export function splitCommand(cmd: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q: '"' | "'" | undefined;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (q === "'") {
      if (c === "'") q = undefined;
      else cur += c;
      continue;
    }
    if (c === '\\' && i + 1 < cmd.length) {
      cur += cmd[++i];
      has = true;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = undefined;
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") {
      q = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (q) throw new Error(`unterminated ${q} quote`);
  if (has || cur) out.push(cur);
  return out;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The command could not be started (ENOENT, EACCES…). */
  spawnError?: string;
  ms: number;
}

const MAX_OUT = 64 * 1024;

/**
 * Run argv with `stdin` as input, a scrubbed env and a timeout. On timeout the whole process
 * group gets SIGTERM, then SIGKILL 250 ms later (also when the direct child already exited).
 */
export function runCommand(argv: string[], o: { stdin: string; env: NodeJS.ProcessEnv; timeoutMs: number; cwd?: string }): Promise<RunResult> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e: any) {
      return resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut: false, spawnError: e?.message || String(e), ms: 0 });
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let done = false;
    const pid = child.pid;
    const killGroup = (sig: NodeJS.Signals) => {
      if (!pid) return;
      try {
        process.kill(-pid, sig);
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 250).unref?.();
    }, Math.max(0, o.timeoutMs));
    child.stdout!.on('data', (c: Buffer) => {
      if (stdout.length < MAX_OUT) stdout += c.toString('utf8');
    });
    child.stderr!.on('data', (c: Buffer) => {
      if (stderr.length < MAX_OUT) stderr += c.toString('utf8');
    });
    child.stdin!.on('error', () => {}); // the hook may not read stdin
    child.stdin!.end(o.stdin);
    const finish = (r: Partial<RunResult>) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // Children of a wrapper script that outlived it go too, once the deadline passed.
      if (timedOut) setTimeout(() => killGroup('SIGKILL'), 250).unref?.();
      resolve({ code: null, signal: null, stdout, stderr, timedOut, ms: Date.now() - t0, ...r });
    };
    child.on('error', (e: NodeJS.ErrnoException) => finish({ spawnError: e.message }));
    child.on('close', (code, signal) => finish({ code, signal }));
  });
}
