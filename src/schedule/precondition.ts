import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { scrubEnv } from '../env.js';

/**
 * `--if '<shell cmd>'`: a bash precondition run before a scheduled prompt. The task only
 * fires when it exits 0. It runs:
 * - as the daemon's own OS user (never another uid/gid, never via sudo),
 * - in the target session's working directory,
 * - with the daemon's environment minus TGMUX_* / BOTMUX_* (no bot token, no session secret),
 * - in its own process group, killed on timeout,
 * - outside any agent sandbox: it is host code, so it is refused for sandboxed agents.
 */

export const DEFAULT_IF_TIMEOUT_MS = 30_000;
export const MAX_IF_TIMEOUT_MS = 10 * 60_000;
export const MAX_IF_LENGTH = 2000;
const MAX_OUTPUT = 4096;

export interface PreconditionResult {
  /** true = exit code 0: fire. */
  pass: boolean;
  code: number | null;
  timedOut: boolean;
  /** The command could not be started (bad cwd, no shell). */
  error?: string;
  /** First bytes of stdout+stderr, for the run history. */
  output: string;
  durationMs: number;
}

export function validatePrecondition(cmd: string): string {
  const c = cmd.trim();
  if (!c) throw new Error('--if 不能是空的');
  if (c.length > MAX_IF_LENGTH) throw new Error(`--if 太長（上限 ${MAX_IF_LENGTH} 字）`);
  if (c.includes('\0')) throw new Error('--if 不能包含 NUL 字元');
  return c;
}

export function runPrecondition(cmd: string, cwd: string, timeoutMs = DEFAULT_IF_TIMEOUT_MS): Promise<PreconditionResult> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    if (!fs.existsSync(cwd)) {
      resolve({ pass: false, code: null, timedOut: false, error: `工作目錄不存在：${cwd}`, output: '', durationMs: 0 });
      return;
    }
    let out = '';
    let timedOut = false;
    const child = spawn('bash', ['-c', cmd], { cwd, env: scrubEnv(process.env), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    const collect = (b: Buffer) => {
      if (out.length < MAX_OUTPUT) out += b.toString('utf8').slice(0, MAX_OUTPUT - out.length);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.min(Math.max(timeoutMs, 1000), MAX_IF_TIMEOUT_MS));
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ pass: false, code: null, timedOut: false, error: e.message, output: out, durationMs: Date.now() - t0 });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      // Background children of the command must not outlive it.
      if (!timedOut) kill();
      resolve({ pass: !timedOut && code === 0, code, timedOut, output: out.trim(), durationMs: Date.now() - t0 });
    });
  });
}
