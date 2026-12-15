// tgmux: stub of botmux (MIT) src/utils/process-identity.ts: only the names the ported adapters import; the botmux
// feature behind it (Darwin libproc, sandbox runtime identities) is not ported. See THIRD_PARTY_NOTICES.md.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

/** A process's start identity: Linux /proc starttime (clock ticks since boot), else `ps -o lstart`. */
export function readProcessStartIdentity(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const start = fields[19];
    if (start) return `linux:${start}`;
  } catch {}
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LANG: 'C' } }).trim();
    return out ? `ps:${out}` : undefined;
  } catch {
    return undefined;
  }
}

export function readAttestedProcessStartIdentity(pid: number): string | undefined {
  return readProcessStartIdentity(pid);
}
