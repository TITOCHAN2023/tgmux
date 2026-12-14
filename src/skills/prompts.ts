import fs from 'node:fs';
import path from 'node:path';

/**
 * Built-in prompt override (botmux: dashboard.md §自定义). The CLI's tgmux system prompt can be
 * replaced by $TGMUX_HOME/prompts/system.md, or extended with prompts/system.append.md. Every
 * `tgmux prompt set` keeps the previous version in prompts/history/ (snapshots for the dashboard).
 */

export function promptsDir(home: string): string {
  return path.join(home, 'prompts');
}

function readIf(file: string): string | undefined {
  try {
    const t = fs.readFileSync(file, 'utf8');
    return t.trim() ? t.trimEnd() : undefined;
  } catch {
    return undefined;
  }
}

/** The prompt to launch with, or undefined to keep the built-in one. */
export function promptOverride(home: string, builtin: string): string | undefined {
  const dir = promptsDir(home);
  const full = readIf(path.join(dir, 'system.md'));
  const extra = readIf(path.join(dir, 'system.append.md'));
  if (full === undefined && extra === undefined) return undefined;
  return [full ?? builtin, extra].filter(Boolean).join('\n\n');
}

export type PromptKind = 'system' | 'system.append';

export function setPrompt(home: string, kind: PromptKind, text: string, now = Date.now()): { file: string; snapshot?: string } {
  const dir = promptsDir(home);
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${kind}.md`);
  let snapshot: string | undefined;
  if (fs.existsSync(file)) {
    snapshot = path.join(dir, 'history', `${kind}-${new Date(now).toISOString().replace(/[:.]/g, '-')}.md`);
    fs.copyFileSync(file, snapshot);
  }
  fs.writeFileSync(file, text.endsWith('\n') ? text : text + '\n', { mode: 0o600 });
  return { file, snapshot };
}

export function resetPrompt(home: string, kind: PromptKind, now = Date.now()): boolean {
  const file = path.join(promptsDir(home), `${kind}.md`);
  if (!fs.existsSync(file)) return false;
  setPrompt(home, kind, fs.readFileSync(file, 'utf8'), now); // snapshot first
  fs.rmSync(file);
  return true;
}

export function promptHistory(home: string): { file: string; kind: string; at: string }[] {
  const dir = path.join(promptsDir(home), 'history');
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {}
  return files
    .map((f) => {
      const m = /^(system(?:\.append)?)-(.+)\.md$/.exec(f);
      return { file: path.join(dir, f), kind: m?.[1] ?? '?', at: m?.[2] ?? '' };
    })
    .sort((a, b) => b.at.localeCompare(a.at));
}
