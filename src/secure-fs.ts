import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Small hardened file helpers for credential-like files (secrets, keys, tokens).
 * Policy: refuse symlinks, refuse files readable/writable by group or others,
 * refuse files owned by another user, write atomically (tmp + rename) with 0600.
 */

const NOFOLLOW = process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW;

export class InsecureFileError extends Error {}

/** Throws unless `file` is a regular, non-symlink file private to the current user. */
export function assertPrivateFile(file: string): fs.Stats {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) throw new InsecureFileError(`${file} is a symlink; refusing to use it`);
  if (!st.isFile()) throw new InsecureFileError(`${file} is not a regular file`);
  if (process.platform !== 'win32') {
    if (st.mode & 0o077) throw new InsecureFileError(`${file} is accessible by other users; run: chmod 600 ${file}`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new InsecureFileError(`${file} is owned by another user (uid ${st.uid})`);
    }
  }
  return st;
}

/** Read a private file (see assertPrivateFile) without following symlinks. */
export function readPrivateFile(file: string): string {
  assertPrivateFile(file);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** Atomic 0600 write: unique O_EXCL|O_NOFOLLOW temp file in the same dir, fsync, rename. */
export function writePrivateFileAtomic(file: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, 0o600);
    fs.writeFileSync(fd, data);
    fs.fchmodSync(fd, 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // rename replaces a symlink at `file` itself, never its target.
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
}

/** Append to a 0600 file, refusing to follow a symlink at the leaf. */
export function appendPrivate(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW, 0o600);
  try {
    const buf = Buffer.from(data, 'utf8');
    const before = fs.fstatSync(fd).size;
    let done = 0;
    try {
      while (done < buf.length) done += fs.writeSync(fd, buf, done); // a full disk can also write only a part
    } catch (e) {
      // Take back a partial line, unless someone else appended after it: the next append would be glued to it.
      try {
        if (done && fs.fstatSync(fd).size === before + done) fs.ftruncateSync(fd, before);
      } catch {}
      throw e;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** Read a file that may be appended concurrently; returns '' if missing. Refuses symlinks. */
export function readNoFollow(file: string): string {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return '';
    throw e;
  }
  try {
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}
