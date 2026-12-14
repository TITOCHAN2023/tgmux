import { tmux } from '../runners/tmux.js';
import { parseAnsi, type Line } from './ansi.js';

/** Scrollback lines included above the visible screen. */
const HISTORY = 300;
export const MAX_TEXT = 4096;
export const MAX_PASTE = 128 * 1024;

export interface Screen {
  lines: Line[];
  cols: number;
  rows: number;
  /** Cursor position within `lines` (row index counts scrollback), or undefined when hidden. */
  cursor?: { x: number; y: number };
}

const target = (name: string) => `=${name}:`;

export async function captureScreen(name: string): Promise<Screen> {
  const [raw, info] = await Promise.all([
    tmux(['capture-pane', '-p', '-e', '-S', `-${HISTORY}`, '-t', target(name)]),
    tmux(['display-message', '-p', '-t', target(name), '#{cursor_x} #{cursor_y} #{pane_width} #{pane_height} #{cursor_flag}']),
  ]);
  const [cx, cy, cols, rows, flag] = info.trim().split(/\s+/).map(Number);
  const text = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
  const lines = parseAnsi(text);
  const top = Math.max(0, lines.length - rows);
  return {
    lines,
    cols: cols || 80,
    rows: rows || 24,
    cursor: flag === 0 ? undefined : { x: cx, y: top + cy },
  };
}

/**
 * tmux key names accepted from the browser. Anything else is refused, so a
 * client can never smuggle tmux options or commands through send-keys.
 */
const KEY_RE = /^(Enter|BSpace|Tab|BTab|Escape|Space|Up|Down|Left|Right|Home|End|PPage|NPage|DC|IC|F([1-9]|1[0-2])|C-[a-z]|C-[\\\]@^_]|M-[a-zA-Z0-9]|M-Enter|M-BSpace|S-(Up|Down|Left|Right)|C-(Up|Down|Left|Right))$/;

export function isAllowedKey(k: unknown): k is string {
  return typeof k === 'string' && KEY_RE.test(k);
}

export async function sendKeys(name: string, keys: string[]): Promise<void> {
  const ok = keys.slice(0, 64).filter(isAllowedKey);
  if (ok.length) await tmux(['send-keys', '-t', target(name), ...ok]);
}

/** Literal typing: every character goes in as-is (no key-name interpretation). */
export async function sendText(name: string, text: string): Promise<void> {
  if (!text) return;
  // Literal text must not contain newlines; those are sent as Enter by the client.
  const clean = text.slice(0, MAX_TEXT).replace(/[\r\n]/g, '');
  if (clean) await tmux(['send-keys', '-t', target(name), '-l', '--', clean]);
}

/** Bracketed paste, so multi-line text lands in the composer without being submitted line by line. */
export async function pasteText(name: string, text: string): Promise<void> {
  if (!text) return;
  const buf = `tgmux-web-${name}`;
  await tmux(['load-buffer', '-b', buf, '-'], text.slice(0, MAX_PASTE));
  await tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', target(name)]);
}
