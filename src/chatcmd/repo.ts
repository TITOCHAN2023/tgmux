/** /repo: the repositories under the default working directory, one level deep (git first, recent first). */
import fs from 'node:fs';
import path from 'node:path';

export interface RepoEntry {
  name: string;
  path: string;
  git: boolean;
  mtime: number;
}

export function scanRepos(root: string, max = 200): RepoEntry[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: RepoEntry[] = [];
  for (const name of names) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const p = path.join(root, name);
    let st: fs.Stats;
    try {
      st = fs.statSync(p);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    let git = false;
    let mtime = st.mtimeMs;
    try {
      const g = fs.statSync(path.join(p, '.git'));
      git = true;
      // A repo's activity shows in .git (index, HEAD) more than in the directory itself.
      mtime = Math.max(mtime, g.mtimeMs, ...['index', 'HEAD', 'FETCH_HEAD'].map((f) => statMs(path.join(p, '.git', f))));
    } catch {}
    out.push({ name, path: p, git, mtime });
  }
  out.sort((a, b) => Number(b.git) - Number(a.git) || b.mtime - a.mtime || a.name.localeCompare(b.name));
  return out.slice(0, max);
}

function statMs(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

export const REPO_PAGE = 8;
