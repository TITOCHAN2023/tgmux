import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writePrivateFileAtomic } from '../secure-fs.js';

/**
 * Small JSON documents the hub keeps (rate-limit buckets, node last-seen, leases, the bot
 * roster). `update()` is an atomic read-modify-write.
 *
 * - `MemoryState`: one hub process (the documents live in this process only).
 * - `FileState`: several hub processes on one data directory (same host, or a shared file
 *   system with atomic O_EXCL create and rename). Every update takes `<name>.lock`
 *   (O_EXCL), re-reads the document, applies the change and renames a temp file over it.
 *   A lock older than `staleMs` belongs to a crashed process and is broken.
 *
 * No new dependencies and no daemons: the file system is the coordinator.
 */
export interface HubState {
  readonly shared: boolean;
  /** Atomic read-modify-write. `fn` may mutate `doc` in place; it must be synchronous and fast. */
  update<T, R>(name: string, init: () => T, fn: (doc: T) => R, opts?: { durable?: boolean }): R;
  read<T>(name: string, init: () => T): T;
}

export class MemoryState implements HubState {
  readonly shared = false;
  private docs = new Map<string, unknown>();

  update<T, R>(name: string, init: () => T, fn: (doc: T) => R): R {
    let d = this.docs.get(name) as T | undefined;
    if (d === undefined) this.docs.set(name, (d = init()));
    return fn(d);
  }

  read<T>(name: string, init: () => T): T {
    return (this.docs.get(name) as T | undefined) ?? init();
  }
}

const NAME = /^[a-z][a-z0-9-]{0,40}$/;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms: number) => Atomics.wait(sleepBuf, 0, 0, ms);

export class StateLockTimeout extends Error {}

export class FileState implements HubState {
  readonly shared = true;

  constructor(
    readonly dir: string,
    private o: { staleMs?: number; waitMs?: number } = {},
  ) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  fileOf(name: string): string {
    if (!NAME.test(name)) throw new Error(`bad state name ${name}`);
    return path.join(this.dir, `${name}.json`);
  }

  private parse<T>(file: string, init: () => T): T {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e: any) {
      if (e?.code === 'ENOENT') return init();
      throw e;
    }
    if (!raw.trim()) return init();
    try {
      return JSON.parse(raw) as T;
    } catch {
      return init(); // a torn write cannot happen (rename), but a hand edit can
    }
  }

  read<T>(name: string, init: () => T): T {
    return this.parse(this.fileOf(name), init);
  }

  update<T, R>(name: string, init: () => T, fn: (doc: T) => R, opts: { durable?: boolean } = {}): R {
    const file = this.fileOf(name);
    const release = this.lock(file + '.lock');
    try {
      const doc = this.parse(file, init);
      const before = JSON.stringify(doc);
      const r = fn(doc);
      const after = JSON.stringify(doc);
      if (after !== before) {
        if (opts.durable) writePrivateFileAtomic(file, after);
        else {
          // Volatile state (rate buckets, last seen): no fsync, a crash only loses a few seconds.
          const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
          fs.writeFileSync(tmp, after, { mode: 0o600, flag: 'wx' });
          fs.renameSync(tmp, file);
        }
      }
      return r;
    } finally {
      release();
    }
  }

  private lock(lockFile: string): () => void {
    const stale = this.o.staleMs ?? 10_000;
    const deadline = Date.now() + (this.o.waitMs ?? 3000);
    const me = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    for (let i = 0; ; i++) {
      try {
        const fd = fs.openSync(lockFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
        fs.writeSync(fd, me);
        fs.closeSync(fd);
        return () => {
          try {
            // Only remove our own lock (a slow holder whose lock was broken must not drop the next one).
            if (fs.readFileSync(lockFile, 'utf8') === me) fs.unlinkSync(lockFile);
          } catch {}
        };
      } catch (e: any) {
        if (e?.code !== 'EEXIST') throw e;
      }
      try {
        const st = fs.statSync(lockFile);
        if (Date.now() - st.mtimeMs > stale) {
          fs.unlinkSync(lockFile); // crashed holder
          continue;
        }
      } catch {
        continue; // released in between
      }
      if (Date.now() > deadline) throw new StateLockTimeout(`hub state lock busy: ${path.basename(lockFile)}`);
      sleepSync(Math.min(1 + i, 10));
    }
  }
}
