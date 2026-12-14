import type { ChildProcess } from 'node:child_process';

/** How long a headless CLI gets to exit after SIGTERM before it is SIGKILLed. */
export const STOP_GRACE_MS = 3000;

function exited(p: ChildProcess): boolean {
  return p.exitCode !== null || p.signalCode !== null;
}

function waitExit(p: ChildProcess, ms: number): Promise<boolean> {
  if (exited(p)) return Promise.resolve(true);
  return new Promise((res) => {
    const t = setTimeout(() => (p.off('exit', on), res(false)), ms);
    const on = () => (clearTimeout(t), res(true));
    p.once('exit', on);
  });
}

/**
 * Stop a child process and wait for it: SIGTERM, up to `graceMs` for it to exit, then SIGKILL
 * (and a short wait for that). Resolves once the process is gone (or could not be confirmed gone).
 */
export async function stopChild(p: ChildProcess, graceMs = STOP_GRACE_MS): Promise<void> {
  if (exited(p)) return;
  p.kill('SIGTERM');
  if (await waitExit(p, graceMs)) return;
  p.kill('SIGKILL');
  await waitExit(p, 1000);
}
