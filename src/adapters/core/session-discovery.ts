// tgmux: stub of botmux (MIT) src/core/session-discovery.ts: only the process-table snapshot the NCA adapter reads. See THIRD_PARTY_NOTICES.md.
import { execSync } from 'node:child_process';

const PROCESS_TABLE_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Read the process table ONCE and answer "children of pid" from that copy.
 * One `ps` fork per walk, however deep the launch chain is. An unreadable table yields no children.
 */
export function snapshotChildPids(): (pid: number) => number[] {
  const byParent = new Map<number, number[]>();
  try {
    const out = execSync('ps -A -o pid= -o ppid=', {
      encoding: 'utf-8',
      maxBuffer: PROCESS_TABLE_MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length < 2) continue;
      const childPid = Number(parts[0]);
      const parentPid = Number(parts[1]);
      if (isNaN(childPid) || isNaN(parentPid)) continue;
      const siblings = byParent.get(parentPid);
      if (siblings) siblings.push(childPid);
      else byParent.set(parentPid, [childPid]);
    }
  } catch {
    // ps unavailable: every lookup answers "no children".
  }
  return pid => [...(byParent.get(pid) ?? [])];
}
