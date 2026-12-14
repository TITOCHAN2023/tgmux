import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { scrubEnv } from '../env.js';
import { t } from '../i18n/index.js';

/**
 * `--if '<shell cmd>'`: a bash precondition run before a scheduled prompt. The task only
 * fires when it exits 0. It runs:
 * - as the daemon's own OS user (never another uid/gid, never via sudo),
 * - in the target session's working directory,
 * - with the daemon's environment minus TGMUX_* / BOTMUX_* (no bot token, no session secret),
 * - in its own process group, killed on timeout,
 * - outside any agent sandbox: it is host code, so it is refused for sandboxed agents.
 *
 * Whatever it writes to file descriptor 3 (`echo "…" >&3`) is appended to the prompt of
 * that run (botmux parity); stdout/stderr only go to the run history.
 */

export const DEFAULT_IF_TIMEOUT_MS = 30_000;
export const MAX_IF_TIMEOUT_MS = 10 * 60_000;
export const MAX_IF_LENGTH = 2000;
const MAX_OUTPUT = 4096;
/** Max FD 3 text appended to the prompt. */
export const MAX_FD3 = 8000;

export interface PreconditionResult {
  /** true = exit code 0: fire. */
  pass: boolean;
  code: number | null;
  timedOut: boolean;
  /** The command could not be started (bad cwd, no shell). */
  error?: string;
  /** First bytes of stdout+stderr, for the run history. */
  output: string;
  /** What the command wrote to FD 3 (appended to the prompt when it passes). */
  extra?: string;
  durationMs: number;
}

export function validatePrecondition(cmd: string): string {
  const c = cmd.trim();
  if (!c) throw new Error(t('automation.schedule.if.empty'));
  if (c.length > MAX_IF_LENGTH) throw new Error(t('automation.schedule.if.tooLong', { max: MAX_IF_LENGTH }));
  if (c.includes('\0')) throw new Error(t('automation.schedule.if.nul'));
  return c;
}

export function runPrecondition(cmd: string, cwd: string, timeoutMs = DEFAULT_IF_TIMEOUT_MS): Promise<PreconditionResult> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    if (!fs.existsSync(cwd)) {
      resolve({ pass: false, code: null, timedOut: false, error: t('automation.schedule.if.noCwd', { cwd }), output: '', durationMs: 0 });
      return;
    }
    let out = '';
    let fd3 = '';
    let timedOut = false;
    const child = spawn('bash', ['-c', cmd], { cwd, env: scrubEnv(process.env), stdio: ['ignore', 'pipe', 'pipe', 'pipe'], detached: true });
    const collect = (b: Buffer) => {
      if (out.length < MAX_OUTPUT) out += b.toString('utf8').slice(0, MAX_OUTPUT - out.length);
    };
    child.stdout!.on('data', collect);
    child.stderr!.on('data', collect);
    const extra = child.stdio[3] as NodeJS.ReadableStream | null;
    extra?.on('data', (b: Buffer) => {
      if (fd3.length < MAX_FD3) fd3 += b.toString('utf8').slice(0, MAX_FD3 - fd3.length);
    });
    extra?.on('error', () => {});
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
      resolve({ pass: !timedOut && code === 0, code, timedOut, output: out.trim(), durationMs: Date.now() - t0, ...(fd3.trim() ? { extra: fd3 } : {}) });
    });
  });
}
