import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { paths } from '../config.js';
import { warn } from '../log.js';

/**
 * Login files of a sandboxed CLI. CLIs renew their login and save it by renaming a new file over the
 * old one, which a mounted file does not survive on either side; and renewing makes the old one
 * invalid, so a plain copy would log the other side out. So each private home has a copy, and the
 * daemon carries changes over in both directions. What comes out of a sandbox must look like the
 * login it replaces. A login made inside for the first time stays there.
 */
interface Entry {
  home: string;
  real: string;
  /** File (relative to the homes) -> hash of what both sides had last. */
  files: Record<string, string>;
}

const MAX = 256 * 1024;
const EVERY_MS = 3000;
const hash = (b: Buffer | undefined) => (b ? createHash('sha256').update(b).digest('hex') : '');
/** Next to the private home, which the sandbox cannot reach. */
const record = (home: string) => path.join(path.dirname(home), 'login.json');

const entries = new Map<string, Entry>();
let timer: NodeJS.Timeout | undefined;

export function shareLogin(home: string, real: string, files: string[]): void {
  const e: Entry = entries.get(home) ?? load(record(home)) ?? { home, real, files: {} };
  for (const f of files) e.files[f] ??= '';
  entries.set(home, e);
  sync(e);
  start();
}

/** Before the private home of a session is deleted: what it renewed last. */
export function endLogin(dir: string): void {
  const file = path.join(dir, 'login.json');
  const e = [...entries.values()].find((x) => record(x.home) === file) ?? load(file);
  if (!e) return;
  if (fs.existsSync(e.home)) sync(e);
  entries.delete(e.home);
}

/** After a restart of the daemon: sessions still running keep theirs in step. */
export function resumeLogins(root = path.join(paths.home, 'sandbox', 's')): void {
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(root);
  } catch {}
  for (const d of dirs) {
    const e = load(path.join(root, d, 'login.json'));
    if (e) entries.set(e.home, e);
  }
  if (entries.size) start();
}

function start(): void {
  timer ??= setInterval(() => {
    for (const [k, e] of entries) if (fs.existsSync(e.home)) sync(e);
      else entries.delete(k);
  }, EVERY_MS).unref();
}

function load(file: string): Entry | undefined {
  try {
    const e = JSON.parse(fs.readFileSync(file, 'utf8'));
    return e && typeof e.home === 'string' && typeof e.real === 'string' && e.files ? e : undefined;
  } catch {
    return undefined;
  }
}

/** Exported for tests. */
export function sync(e: Entry): void {
  let changed = false;
  for (const f of Object.keys(e.files)) {
    try {
      const outer = path.join(e.real, f);
      const whole = read(outer);
      const a = part(f, whole);
      const b = part(f, within(e.home, f, false, (dir, name) => read(path.join(dir, name), true)));
      const [ha, hb] = [hash(a), hash(b)];
      const last = e.files[f];
      if (ha === hb) {
        if (ha && ha !== last) (e.files[f] = ha), (changed = true);
        continue;
      }
      if (!a) continue; // no login on the host: the one inside stays inside
      if (b && last && hb !== last && ha === last) {
        if (!alike(a, b)) continue;
        write(path.dirname(outer), path.basename(outer), merge(f, whole!, b));
        audit('sandbox.login_renewed', { file: f });
        e.files[f] = hb;
      } else if (!b || ha !== last) {
        within(e.home, f, true, (dir, name) => write(dir, name, a));
        e.files[f] = ha;
      } else continue;
      changed = true;
    } catch (err: any) {
      // Every few seconds: said once.
      const text = `${e.home} ${f} ${err?.code ?? err?.message}`;
      if (!warned.has(text)) warn(`sandbox login ${f}`, err?.message);
      warned.add(text);
    }
  }
  if (!changed) return;
  try {
    write(path.dirname(e.home), 'login.json', Buffer.from(JSON.stringify(e)));
  } catch (err: any) {
    warn('sandbox login', err?.message);
  }
}

const warned = new Set<string>();

/** Claude keeps the logins of MCP servers in the same file: they do not get in, nor come out. */
const ONLY: Record<string, string> = { '.claude/.credentials.json': 'claudeAiOauth' };

function part(f: string, b: Buffer | undefined): Buffer | undefined {
  const key = ONLY[f];
  if (!key || !b) return b;
  try {
    const v = JSON.parse(b.toString('utf8'))?.[key];
    return v ? Buffer.from(JSON.stringify({ [key]: v })) : undefined;
  } catch {
    return undefined;
  }
}

const merge = (f: string, whole: Buffer, b: Buffer): Buffer => (ONLY[f] ? Buffer.from(JSON.stringify({ ...JSON.parse(whole.toString('utf8')), ...JSON.parse(b.toString('utf8')) })) : b);

/** The same account and the same fields; only values such as tokens and dates differ. */
function alike(a: Buffer, b: Buffer): boolean {
  if (!b.length) return false;
  const shape = (v: any, k = ''): string => {
    if (Array.isArray(v)) return '[]';
    if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((x) => `${x}:${shape(v[x], x)}`).join(',')}}`;
    return /account|user|email|org|type|mode|scope/i.test(k) ? JSON.stringify(v) : typeof v;
  };
  try {
    return shape(JSON.parse(a.toString('utf8'))) === shape(JSON.parse(b.toString('utf8')));
  } catch {
    // Not JSON on the host either: one line of about the same length.
    try {
      JSON.parse(a.toString('utf8'));
      return false;
    } catch {
      return Math.abs(a.length - b.length) < 64;
    }
  }
}

function read(file: string, inside = false): Buffer | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (inside ? fs.constants.O_NOFOLLOW : 0));
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ELOOP') return undefined;
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX) return undefined;
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function write(dir: string, name: string, data: Buffer): void {
  // A login that is a link (dotfiles kept elsewhere) is replaced at its target.
  let to = path.join(dir, name);
  if (!dir.startsWith('/proc/self/fd/')) {
    try {
      to = fs.realpathSync(to);
    } catch {}
  }
  const tmp = path.join(path.dirname(to), `.${name}.${randomUUID()}`);
  fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx' });
  try {
    fs.renameSync(tmp, to);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Opens the directory of `rel` step by step without following links, since the agent owns everything
 * below `home` and may swap a directory for a link at any time. Linux only, like bubblewrap.
 */
function within<T>(home: string, rel: string, create: boolean, fn: (dir: string, name: string) => T): T | undefined {
  const parts = rel.split('/');
  const name = parts.pop()!;
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let fd = fs.openSync(home, flags);
  try {
    for (const p of parts) {
      const next = `/proc/self/fd/${fd}/${p}`;
      if (create) {
        try {
          fs.mkdirSync(next, { mode: 0o700 });
        } catch (e: any) {
          if (e?.code !== 'EEXIST') throw e;
        }
      }
      let n: number;
      try {
        n = fs.openSync(next, flags);
      } catch (e: any) {
        if (!create && e?.code === 'ENOENT') return undefined;
        throw e;
      }
      fs.closeSync(fd);
      fd = n;
    }
    return fn(`/proc/self/fd/${fd}`, name);
  } finally {
    fs.closeSync(fd);
  }
}
