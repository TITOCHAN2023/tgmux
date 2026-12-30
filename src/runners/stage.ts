import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { t } from '../i18n/index.js';

/**
 * Copies files a sandboxed agent wants to send to a directory it cannot reach. The daemon reads
 * them with the user's full rights, so between a check of the path and the upload the agent could
 * put a link to something else there. Here the opened file itself is checked, and that one is copied.
 */
export function stageFiles(files: { name: string; path: string }[], roots: string[], outbox: string, max: number, denied: (p: string) => boolean = () => false): { files: string[]; done(): void } {
  const dir = path.join(outbox, randomUUID());
  const done = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    return {
      files: files.map((f, i) => {
        let fd: number;
        try {
          // NONBLOCK: a pipe must not hang the daemon.
          fd = fs.openSync(f.path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        } catch {
          throw new Error(t('core.manager.send.fileMissing', { file: f.name }));
        }
        try {
          const st = fs.fstatSync(fd);
          if (!st.isFile()) throw new Error(`not a file: ${f.name}`);
          if (st.size > max) throw new Error(`file too large for Telegram (50MB): ${f.name}`);
          const real = fs.realpathSync(f.path);
          const now = fs.lstatSync(real);
          if (!roots.some((r) => real.startsWith(r + path.sep)) || denied(real) || now.ino !== st.ino || now.dev !== st.dev) throw new Error(t('core.manager.send.sandboxOnly', { file: f.name }));
          const out = path.join(dir, String(i), path.basename(f.path));
          fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
          copy(fd, out, max);
          return out;
        } finally {
          fs.closeSync(fd);
        }
      }),
      done,
    };
  } catch (e) {
    done();
    throw e;
  }
}

/** The file may still grow: never more than `max` bytes. */
function copy(fd: number, to: string, max: number): void {
  const out = fs.openSync(to, 'wx', 0o600);
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (let left = max; left > 0; ) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, left), null);
      if (!n) break;
      fs.writeSync(out, buf, 0, n);
      left -= n;
    }
  } finally {
    fs.closeSync(out);
  }
}
