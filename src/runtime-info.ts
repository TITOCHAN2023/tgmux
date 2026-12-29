/**
 * Runtime identity of a session for the status card header and the final footer (botmux
 * md-card `cardUsageRuntimeSegment`): model, reasoning effort, context use, working directory and
 * git branch. Pure helpers plus a cheap `.git/HEAD` reader; nothing here runs git or the CLI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { compactRuntimeLabel, runtimeEffortLabel, stripModelProviderPrefix } from './botmux/md-card.js';
import { getAntigravityModelContextWindow } from './botmux/antigravity-usage.js';

export interface Runtime {
  model?: string;
  effort?: string;
  /** Context window use in percent (0-100+). */
  ctxPct?: number;
  /** Working directory (only its last segment is shown). */
  cwd?: string;
  branch?: string;
}

/** Model id as the card shows it (botmux: provider prefix stripped, compact, `<synthetic>` ignored). */
export function modelLabel(id: string | undefined): string {
  const raw = (id ?? '').trim();
  if (!raw || raw.startsWith('<')) return '';
  return compactRuntimeLabel(stripModelProviderPrefix(raw.replace(/[\x00-\x1f\x7f]+/g, ' ')), 64) ?? '';
}

/**
 * Context window (tokens) of well-known models, for the context percentage when the CLI reports
 * only the tokens in use. Unknown models: undefined (no percentage is shown).
 */
export function contextWindowFor(model: string | undefined): number | undefined {
  const m = (model ?? '').toLowerCase();
  if (!m) return undefined;
  if (/\[1m\]|-1m\b/.test(m)) return 1_000_000;
  if (/claude|opus|sonnet|haiku|fable/.test(m)) return 200_000;
  if (/gpt-5|codex/.test(m)) return 400_000;
  if (/gpt-4\.1/.test(m)) return 1_000_000;
  if (/gpt-4o|o3|o4/.test(m)) return 128_000;
  if (/gemini/.test(m)) return getAntigravityModelContextWindow(m);
  if (/kimi/.test(m)) return 256_000;
  if (/deepseek/.test(m)) return 128_000;
  return undefined;
}

/** Context percentage from tokens in use and the window (reported, else from the model table). */
export function contextPct(used: number | undefined, window: number | undefined, model?: string): number | undefined {
  const w = window && window > 0 ? window : contextWindowFor(model);
  if (!used || used <= 0 || !w) return undefined;
  return Math.round((used / w) * 100);
}

/**
 * Current git branch of `dir` by reading `.git/HEAD` (walking up; worktrees and submodules have a
 * `.git` file pointing at their git dir). Detached HEAD: the short commit. Undefined outside git.
 */
export function gitBranch(dir: string | undefined): string | undefined {
  if (!dir) return undefined;
  let d = path.resolve(dir);
  for (let i = 0; i < 40; i++) {
    const dotGit = path.join(d, '.git');
    try {
      const st = fs.statSync(dotGit);
      let gitDir = dotGit;
      if (st.isFile()) {
        const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
        if (!m) return undefined;
        gitDir = path.resolve(d, m[1].trim());
      }
      const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
      const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
      if (ref) return ref[1];
      return /^[0-9a-f]{7,}$/i.test(head) ? head.slice(0, 7) : undefined;
    } catch {
      // not here: go up
    }
    const up = path.dirname(d);
    if (up === d) return undefined;
    d = up;
  }
  return undefined;
}

/** "Opus 4.5 · high · ctx 23% · 📁 tgmux (main)": parts that are known, in this order. The icon keeps a folder called "claude" from reading as a model. */
export function runtimeText(r: Runtime | undefined, o: { ctx?: boolean } = {}): string {
  if (!r) return '';
  const parts: string[] = [];
  const model = modelLabel(r.model);
  if (model) parts.push(model);
  const effort = runtimeEffortLabel(r.effort, false);
  if (effort) parts.push(effort);
  if (o.ctx !== false && r.ctxPct !== undefined) parts.push(`ctx ${r.ctxPct}%`);
  const dir = r.cwd ? path.basename(r.cwd.replace(/[\\/]+$/, '')) || r.cwd : '';
  if (dir) parts.push(r.branch ? `📁 ${dir} (${r.branch})` : `📁 ${dir}`);
  else if (r.branch) parts.push(`(${r.branch})`);
  return parts.join(' · ');
}
