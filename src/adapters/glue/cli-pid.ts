/**
 * tgmux glue, reduced from botmux core/session-discovery.ts (findCliProcess / findLaunchedCliPid):
 * the pid of the real CLI under a tmux pane. The pane's own pid is often a launcher (a sandbox
 * wrapper, or npm's Node shim that forks the native `codex`), and the transcript readers that look a
 * session up by pid (`/proc/<pid>/fd`) need the process that holds the transcript open.
 * A breadth-first walk over one `ps` snapshot returns the shallowest descendant whose comm is the
 * CLI's executable name.
 */
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

interface Proc {
  pid: number;
  ppid: number;
  comm: string;
}

function snapshot(): Proc[] {
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'comm='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    return out
      .split('\n')
      .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), comm: m[3].trim() }));
  } catch {
    return [];
  }
}

/** comm is the executable's basename, cut to 15 bytes on Linux. */
function commMatches(comm: string, names: readonly string[]): boolean {
  return names.some((n) => comm === n || (n.length > 15 && comm === n.slice(0, 15)));
}

/** The shallowest process under `rootPid` (itself included) named like the CLI; undefined if none yet. */
export function findCliLeafPid(rootPid: number, bin: string, maxDepth = 16): number | undefined {
  const names = [...new Set([path.basename(bin), path.basename(bin).replace(/\.(js|mjs|cjs|exe)$/, '')])];
  const procs = snapshot();
  const children = new Map<number, Proc[]>();
  for (const p of procs) {
    const list = children.get(p.ppid);
    if (list) list.push(p);
    else children.set(p.ppid, [p]);
  }
  const self = procs.find((p) => p.pid === rootPid);
  let frontier: Proc[] = self ? [self] : (children.get(rootPid) ?? []);
  for (let depth = 0; depth <= maxDepth && frontier.length; depth++) {
    const hit = frontier.find((p) => commMatches(p.comm, names));
    if (hit) return hit.pid;
    frontier = frontier.flatMap((p) => children.get(p.pid) ?? []);
  }
  return undefined;
}

const versions = new Map<string, Promise<string | undefined>>();

/** botmux's per-install `--version` probe (raw output, cached per binary for this process). */
const majors = new Map<string, number | undefined>();

/** Major version of a CLI, asked once per binary (blocking: for choices made before the launch). */
export function cliMajorVersion(bin: string): number | undefined {
  if (!majors.has(bin)) {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000 });
    const m = r.status === 0 ? /(\d+)\.\d+/.exec(r.stdout) : null;
    if (!m) return undefined; // not installed (yet), or too slow this time: ask again next time
    majors.set(bin, Number(m[1]));
  }
  return majors.get(bin);
}

export function probeCliVersion(bin: string): Promise<string | undefined> {
  let p = versions.get(bin);
  if (!p) {
    p = new Promise((resolve) => {
      execFile(bin, ['--version'], { encoding: 'utf8', timeout: 5000 }, (err, stdout) => resolve(err ? undefined : stdout.trim() || undefined));
    });
    versions.set(bin, p);
  }
  return p;
}
