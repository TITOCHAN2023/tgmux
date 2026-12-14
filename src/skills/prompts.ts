import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Customization (botmux: dashboard.md §自定义): overrides of tgmux's built-in texts, kept in
 * $TGMUX_HOME/prompts/:
 *   system.md          replaces the system prompt the CLI is launched with
 *   system.append.md   appended to it
 *   skills/<name>.md   replaces the body of a built-in skill (tgmux-send, tgmux-history, …)
 * Every change first stores a snapshot of all overrides (prompts/snapshots/<id>.json), so the
 * dashboard and `tgmux prompt` can roll back, export and import.
 */

export const PROMPT_KEYS = ['system', 'system.append'] as const;
export type PromptKind = (typeof PROMPT_KEYS)[number];
const KEY_RE = /^(system|system\.append|skill\.[a-z0-9][a-z0-9._-]{0,63})$/;
const MAX_TEXT = 64 * 1024;
const MAX_SNAPSHOTS = 50;

export interface Snapshot {
  id: string;
  at: number;
  by?: string;
  note?: string;
  items: Record<string, string>;
}

export interface Bundle {
  version: 1;
  items: Record<string, string>;
}

export function promptsDir(home: string): string {
  return path.join(home, 'prompts');
}

export function validKey(key: string): boolean {
  return KEY_RE.test(key);
}

function fileOf(home: string, key: string): string {
  if (!validKey(key)) throw new Error(`unknown customization key: ${key}`);
  return key.startsWith('skill.') ? path.join(promptsDir(home), 'skills', `${key.slice(6)}.md`) : path.join(promptsDir(home), `${key}.md`);
}

function readIf(file: string): string | undefined {
  try {
    const t = fs.readFileSync(file, 'utf8');
    return t.trim() ? t.trimEnd() : undefined;
  } catch {
    return undefined;
  }
}

function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Current override of one key, or undefined. */
export function getOverride(home: string, key: string): string | undefined {
  return readIf(fileOf(home, key));
}

/** Every override in effect. */
export function allOverrides(home: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of PROMPT_KEYS) {
    const v = getOverride(home, k);
    if (v !== undefined) out[k] = v;
  }
  try {
    for (const f of fs.readdirSync(path.join(promptsDir(home), 'skills'))) {
      if (!f.endsWith('.md')) continue;
      const k = `skill.${f.slice(0, -3)}`;
      const v = validKey(k) ? getOverride(home, k) : undefined;
      if (v !== undefined) out[k] = v;
    }
  } catch {}
  return out;
}

/** The system prompt to launch with, or undefined to keep the built-in one. */
export function promptOverride(home: string, builtin: string): string | undefined {
  const full = getOverride(home, 'system');
  const extra = getOverride(home, 'system.append');
  if (full === undefined && extra === undefined) return undefined;
  return [full ?? builtin, extra].filter(Boolean).join('\n\n');
}

// ---------------------------------------------------------------- snapshots

const snapDir = (home: string) => path.join(promptsDir(home), 'snapshots');

export function listSnapshots(home: string): Omit<Snapshot, 'items'>[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(snapDir(home)).filter((f) => f.endsWith('.json'));
  } catch {}
  const out: Omit<Snapshot, 'items'>[] = [];
  for (const f of files) {
    try {
      const { items: _items, ...meta } = JSON.parse(fs.readFileSync(path.join(snapDir(home), f), 'utf8')) as Snapshot;
      out.push(meta);
    } catch {}
  }
  return out.sort((a, b) => b.at - a.at);
}

export function takeSnapshot(home: string, o: { by?: string; note?: string } = {}, now = Date.now()): Snapshot {
  const s: Snapshot = { id: `${now.toString(36)}${crypto.randomBytes(3).toString('hex')}`, at: now, ...(o.by ? { by: o.by } : {}), ...(o.note ? { note: o.note.slice(0, 200) } : {}), items: allOverrides(home) };
  writePrivate(path.join(snapDir(home), `${s.id}.json`), JSON.stringify(s, null, 1));
  const all = listSnapshots(home);
  for (const old of all.slice(MAX_SNAPSHOTS)) fs.rmSync(path.join(snapDir(home), `${old.id}.json`), { force: true });
  return s;
}

function applyItems(home: string, items: Record<string, string>): void {
  for (const [k, v] of Object.entries(items)) {
    if (!validKey(k)) throw new Error(`unknown customization key: ${k}`);
    if (typeof v !== 'string' || v.length > MAX_TEXT) throw new Error(`${k}: text must be a string of at most ${MAX_TEXT} characters`);
  }
  for (const k of Object.keys(allOverrides(home))) if (!(k in items)) fs.rmSync(fileOf(home, k), { force: true });
  for (const [k, v] of Object.entries(items)) writePrivate(fileOf(home, k), v.endsWith('\n') ? v : `${v}\n`);
}

// ---------------------------------------------------------------- changes (each snapshots first)

/** Set (string) or clear (null) one override. */
export function setOverride(home: string, key: string, value: string | null, by?: string, now = Date.now()): Snapshot {
  if (!validKey(key)) throw new Error(`unknown customization key: ${key}`);
  if (value !== null && (typeof value !== 'string' || value.length > MAX_TEXT)) throw new Error(`text must be at most ${MAX_TEXT} characters`);
  const snap = takeSnapshot(home, { by, note: `${value === null ? 'reset' : 'set'} ${key}` }, now);
  if (value === null || !value.trim()) fs.rmSync(fileOf(home, key), { force: true });
  else writePrivate(fileOf(home, key), value.endsWith('\n') ? value : `${value}\n`);
  return snap;
}

export function resetAll(home: string, by?: string): Snapshot {
  const snap = takeSnapshot(home, { by, note: 'reset all' });
  applyItems(home, {});
  return snap;
}

export function rollback(home: string, id: string, by?: string): void {
  if (!/^[a-z0-9]{6,32}$/.test(id)) throw new Error('bad snapshot id');
  const file = path.join(snapDir(home), `${id}.json`);
  if (!fs.existsSync(file)) throw new Error('no such snapshot');
  const s = JSON.parse(fs.readFileSync(file, 'utf8')) as Snapshot;
  takeSnapshot(home, { by, note: `before rollback to ${id}` });
  applyItems(home, s.items ?? {});
}

export function exportBundle(home: string): Bundle {
  return { version: 1, items: allOverrides(home) };
}

export function importBundle(home: string, bundle: unknown, by?: string): void {
  const b = bundle as Bundle;
  if (!b || typeof b !== 'object' || b.version !== 1 || !b.items || typeof b.items !== 'object') throw new Error('bundle must be { version: 1, items: { key: text } }');
  takeSnapshot(home, { by, note: 'before import' });
  applyItems(home, b.items);
}

// ---------------------------------------------------------------- tgmux prompt (CLI)

export function setPrompt(home: string, kind: PromptKind, text: string): { file: string; snapshot: string } {
  const s = setOverride(home, kind, text, 'cli');
  return { file: fileOf(home, kind), snapshot: s.id };
}

export function resetPrompt(home: string, kind: PromptKind): boolean {
  if (getOverride(home, kind) === undefined) return false;
  setOverride(home, kind, null, 'cli');
  return true;
}
