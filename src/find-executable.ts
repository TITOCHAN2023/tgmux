import fs from 'node:fs';
import path from 'node:path';

/** Absolute path of `cmd` on PATH (or `cmd` itself if it is a path and executable). */
export function findExecutable(cmd: string, envPath = process.env.PATH || ''): string | undefined {
  const isExec = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (cmd.includes('/')) return isExec(cmd) ? path.resolve(cmd) : undefined;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, cmd);
    if (isExec(p)) return p;
  }
  return undefined;
}
