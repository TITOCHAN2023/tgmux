/**
 * Terminal screenshots: render `tmux capture-pane -e -p` output (ANSI) to a PNG.
 *
 * @napi-rs/canvas is an optional dependency and is loaded lazily; when it (or a
 * usable font) is missing, callers fall back to a `<pre>` text snapshot.
 * Fonts are never shipped: they come from config / env, common system paths, or fc-match.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAnsi, type Style } from './dashboard/ansi.js';
import { warn } from './log.js';

export interface ShotFonts {
  /** Latin monospace font file (.ttf/.otf/.ttc). */
  mono?: string;
  /** CJK font file (double-width cells). */
  cjk?: string;
  /** Color emoji font file. */
  emoji?: string;
}

export interface ShotOptions {
  fonts?: ShotFonts;
  /** Font size in px at scale 1. Default 14. */
  fontSize?: number;
  /** Pixel scale (Telegram recompresses photos; >1 keeps small text readable). Default 1.5. */
  scale?: number;
}

export interface RenderOpts {
  /** Grid width (pane width). Default: widest line. */
  cols?: number;
  /** Grid height. Default: number of lines (trailing blank lines trimmed). */
  rows?: number;
  /** Cursor cell (0-based, relative to the top of the captured screen); drawn as a block. */
  cursor?: { x: number; y: number };
}

const MAX_COLS = 300;
const MAX_ROWS = 150;

// ---------------------------------------------------------------- cell width

/** Display width of one code point in a terminal: 0 (combining), 1, or 2 (East Asian wide / emoji). */
export function cellWidth(cp: number): 0 | 1 | 2 {
  if (cp === 0) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x0483 && cp <= 0x0489) ||
    (cp >= 0x0591 && cp <= 0x05bd) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  )
    return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 ||
    cp === 0x232a ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23ec) ||
    cp === 0x23f0 ||
    cp === 0x23f3 ||
    (cp >= 0x25fd && cp <= 0x25fe) ||
    (cp >= 0x2614 && cp <= 0x2615) ||
    (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f ||
    cp === 0x2693 ||
    cp === 0x26a1 ||
    (cp >= 0x26aa && cp <= 0x26ab) ||
    (cp >= 0x26bd && cp <= 0x26be) ||
    (cp >= 0x26c4 && cp <= 0x26c5) ||
    cp === 0x26ce ||
    cp === 0x26d4 ||
    cp === 0x26ea ||
    (cp >= 0x26f2 && cp <= 0x26f3) ||
    cp === 0x26f5 ||
    cp === 0x26fa ||
    cp === 0x26fd ||
    cp === 0x2705 ||
    (cp >= 0x270a && cp <= 0x270b) ||
    cp === 0x2728 ||
    cp === 0x274c ||
    cp === 0x274e ||
    (cp >= 0x2753 && cp <= 0x2755) ||
    cp === 0x2757 ||
    (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 ||
    cp === 0x27bf ||
    (cp >= 0x2b1b && cp <= 0x2b1c) ||
    cp === 0x2b50 ||
    cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f004 && cp <= 0x1f0cf) ||
    (cp >= 0x1f18e && cp <= 0x1f19a) ||
    (cp >= 0x1f200 && cp <= 0x1f251) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x1fa70 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  )
    return 2;
  return 1;
}

/** Width of a string in terminal cells. */
export function strWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += cellWidth(ch.codePointAt(0)!);
  return w;
}

export interface Cell {
  ch: string;
  w: 1 | 2;
  style: Style;
}

/** Lay styled ANSI text out on a cell grid. Wide chars take two cells (the second is null). */
export function layoutCells(ansi: string, opts: RenderOpts = {}): { grid: (Cell | null)[][]; cols: number; rows: number } {
  const lines = parseAnsi(ansi.replace(/\t/g, '    '));
  const rowsIn: (Cell | null)[][] = [];
  for (const line of lines) {
    const row: (Cell | null)[] = [];
    for (const run of line) {
      const { t, ...style } = run;
      for (const ch of t) {
        const w = cellWidth(ch.codePointAt(0)!);
        if (w === 0) {
          // Combining mark / variation selector: attach to the previous glyph.
          for (let i = row.length - 1; i >= 0; i--) {
            const c = row[i];
            if (c) {
              c.ch += ch;
              break;
            }
          }
          continue;
        }
        row.push({ ch, w, style });
        if (w === 2) row.push(null);
      }
    }
    rowsIn.push(row);
  }
  while (rowsIn.length > 1 && rowsIn[rowsIn.length - 1].every((c) => !c || (c.ch === ' ' && c.style.bg === undefined))) rowsIn.pop();
  const widest = rowsIn.reduce((n, r) => Math.max(n, r.length), 0);
  const cols = Math.max(10, Math.min(MAX_COLS, opts.cols ?? widest));
  const rows = Math.max(1, Math.min(MAX_ROWS, opts.rows ?? rowsIn.length));
  const grid = rowsIn.slice(-rows).map((r) => {
    const out = r.slice(0, cols);
    // A wide glyph cut in half at the right edge.
    const last = out[out.length - 1];
    if (last && last.w === 2) out[out.length - 1] = { ch: ' ', w: 1, style: last.style };
    return out;
  });
  return { grid, cols, rows: grid.length };
}

/** ANSI stripped, trailing blanks trimmed, last `maxChars` characters (whole lines). */
export function ansiToText(ansi: string, maxChars = 3500): string {
  const lines = parseAnsi(ansi).map((l) => l.map((r) => r.t).join('').replace(/\s+$/, ''));
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const out: string[] = [];
  let n = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (n + lines[i].length + 1 > maxChars) break;
    out.unshift(lines[i]);
    n += lines[i].length + 1;
  }
  return out.join('\n');
}

// ---------------------------------------------------------------- glyph fallback

/**
 * TUI symbols that few fonts carry (botmux maps the Misc Technical triangles the same way).
 * Each is replaced by an old BMP / ASCII look-alike, but only when no font on the host has
 * the glyph (see glyphMissing); color-emoji-only coverage counts as missing, since an emoji
 * squeezed into one cell reads worse than the plain fallback.
 */
export const GLYPH_FALLBACK: Record<string, string> = {
  '⏴': '◀',
  '⏵': '▶',
  '⏶': '▲',
  '⏷': '▼',
  '⯇': '◀',
  '⯈': '▶',
  '⏺': '●',
  '⏸': '‖',
  '⏹': '■',
  '⎿': '└',
  '⎯': '─',
  '✻': '*',
  '✶': '*',
  '✳': '*',
  '✢': '*',
  '✽': '*',
  '⏎': '↵',
};

const glyphCache = new Map<string, boolean>();

/** True when fontconfig knows no non-emoji font with this character (or fontconfig is unavailable). */
export function glyphMissing(ch: string): boolean {
  let v = glyphCache.get(ch);
  if (v !== undefined) return v;
  v = true;
  try {
    const cp = ch.codePointAt(0)!.toString(16);
    const r = spawnSync('fc-list', [`:charset=${cp}`, 'family'], { encoding: 'utf8', timeout: 3000 });
    if (r.status === 0) v = !r.stdout.split('\n').some((f) => f.trim() && !/emoji/i.test(f));
  } catch {}
  glyphCache.set(ch, v);
  return v;
}

/** Test hook: preset glyph coverage. */
export function setGlyphCoverage(map: Record<string, boolean> | undefined): void {
  glyphCache.clear();
  for (const [k, v] of Object.entries(map ?? {})) glyphCache.set(k, !v);
}

/** The character to draw for `ch`: itself, or its fallback when no host font has it. */
export function displayGlyph(ch: string): string {
  const first = String.fromCodePoint(ch.codePointAt(0)!);
  const fb = GLYPH_FALLBACK[first];
  return fb && glyphMissing(first) ? fb + ch.slice(first.length).replace(/[\ufe0e\ufe0f]/g, '') : ch;
}

// ---------------------------------------------------------------- fonts

const MONO_CANDIDATES = [
  '/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf',
  '/usr/share/fonts/dejavu/DejaVuSansMono.ttf',
  '/usr/share/fonts/TTF/DejaVuSansMono.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf',
  '/usr/share/fonts/liberation/LiberationMono-Regular.ttf',
  '/usr/share/fonts/truetype/jetbrains-mono/JetBrainsMono-Regular.ttf',
  '/System/Library/Fonts/Menlo.ttc',
  '/System/Library/Fonts/Monaco.ttf',
  'C:\\Windows\\Fonts\\consola.ttf',
];
const CJK_CANDIDATES = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansMonoCJK-Regular.ttc',
  '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc',
  '/usr/share/fonts/wqy-microhei/wqy-microhei.ttc',
  '/System/Library/Fonts/PingFang.ttc',
  '/System/Library/Fonts/Hiragino Sans GB.ttc',
  '/System/Library/Fonts/STHeiti Medium.ttc',
  'C:\\Windows\\Fonts\\msjh.ttc',
];
const EMOJI_CANDIDATES = [
  '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
  '/usr/share/fonts/noto/NotoColorEmoji.ttf',
  '/usr/share/fonts/google-noto-emoji/NotoColorEmoji.ttf',
  '/System/Library/Fonts/Apple Color Emoji.ttc',
];

function fcMatch(pattern: string): string | undefined {
  try {
    const r = spawnSync('fc-match', ['-f', '%{file}', pattern], { encoding: 'utf8', timeout: 3000 });
    const f = r.status === 0 ? r.stdout.trim() : '';
    return f && fs.existsSync(f) ? f : undefined;
  } catch {
    return undefined;
  }
}

/** Font files to use: explicit config / env first, then well-known paths, then fc-match. */
export function detectFonts(explicit: ShotFonts = {}): ShotFonts {
  const home = path.join(os.homedir(), '.tgmux', 'fonts');
  const exist = (p?: string) => (p && fs.existsSync(p) ? p : undefined);
  const first = (list: string[]) => list.find((p) => fs.existsSync(p));
  const userDir = (re: RegExp) => {
    try {
      const f = fs.readdirSync(home).find((n) => re.test(n));
      return f ? path.join(home, f) : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    mono:
      exist(explicit.mono) ?? exist(process.env.TGMUX_FONT_MONO) ?? userDir(/mono.*\.(ttf|otf)$/i) ?? first(MONO_CANDIDATES) ?? fcMatch('monospace'),
    cjk:
      exist(explicit.cjk) ?? exist(process.env.TGMUX_FONT_CJK) ?? userDir(/cjk.*\.(ttf|otf|ttc)$/i) ?? first(CJK_CANDIDATES) ?? fcMatch('sans:lang=zh-tw'),
    emoji: exist(explicit.emoji) ?? exist(process.env.TGMUX_FONT_EMOJI) ?? first(EMOJI_CANDIDATES) ?? fcMatch('emoji:color=true'),
  };
}

// ---------------------------------------------------------------- canvas (lazy)

type CanvasMod = typeof import('@napi-rs/canvas');
let canvasMod: Promise<CanvasMod | undefined> | undefined;

/** The optional @napi-rs/canvas module, or undefined when it is not installed / fails to load. */
export function loadCanvas(): Promise<CanvasMod | undefined> {
  if (process.env.TGMUX_NO_CANVAS === '1') return Promise.resolve(undefined);
  canvasMod ??= import('@napi-rs/canvas').then(
    (m) => ((m as any).createCanvas ? m : (m as any).default) as CanvasMod,
    (e) => {
      warn('screenshot: @napi-rs/canvas unavailable, using text snapshots', e?.message || e);
      return undefined;
    },
  );
  return canvasMod;
}

let registered: { key: string; families: string } | undefined;

function registerFonts(c: CanvasMod, fonts: ShotFonts): string {
  const key = JSON.stringify(fonts);
  if (registered?.key === key) return registered.families;
  const chain: string[] = [];
  const reg = (file: string | undefined, alias: string) => {
    if (!file) return;
    try {
      // Bold is synthesized by skia; registering a bold face under the same alias would replace the regular one.
      if (c.GlobalFonts.registerFromPath(file, alias)) chain.push(`"${alias}"`);
    } catch (e: any) {
      warn('screenshot: font register failed', file, e?.message);
    }
  };
  // Order matters: Latin first, or the CJK font's own ASCII glyphs win and break the grid.
  reg(fonts.mono, 'TgmuxMono');
  reg(fonts.cjk, 'TgmuxCJK');
  reg(fonts.emoji, 'TgmuxEmoji');
  chain.push('"Noto Sans Mono CJK TC"', '"Noto Sans CJK TC"', 'monospace');
  registered = { key, families: chain.join(', ') };
  return registered.families;
}

// ---------------------------------------------------------------- palette (dark)

const BG = '#1a1b26';
const FG = '#c0caf5';
const LINK = '#7aa2f7';
const ANSI16 = [
  '#15161e', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#a9b1d6',
  '#414868', '#ff899d', '#9fe044', '#faba4a', '#8db0ff', '#c7a9ff', '#a4daff', '#c0caf5',
];

export function paletteColor(c: number | string | undefined): string | undefined {
  if (c === undefined) return undefined;
  if (typeof c === 'string') return c;
  if (c < 16) return ANSI16[c];
  if (c < 232) {
    const n = c - 16;
    const ramp = [0, 95, 135, 175, 215, 255];
    const h = (v: number) => v.toString(16).padStart(2, '0');
    return `#${h(ramp[Math.floor(n / 36)])}${h(ramp[Math.floor(n / 6) % 6])}${h(ramp[n % 6])}`;
  }
  const v = (8 + (c - 232) * 10).toString(16).padStart(2, '0');
  return `#${v}${v}${v}`;
}

/** Render captured pane text (with ANSI escapes) to a PNG. Undefined when canvas is unavailable. */
export async function renderAnsiPng(ansi: string, opts: RenderOpts & ShotOptions = {}): Promise<Buffer | undefined> {
  const c = await loadCanvas();
  if (!c) return undefined;
  const families = registerFonts(c, detectFonts(opts.fonts));
  const laid = layoutCells(ansi, opts);
  const { grid, cols } = laid;
  // Trailing blank rows are trimmed, but keep the row the cursor sits on.
  const cy = opts.cursor?.y ?? -1;
  const rows = cy >= laid.rows && cy < Math.min(MAX_ROWS, opts.rows ?? MAX_ROWS) ? cy + 1 : laid.rows;
  const scale = Math.max(1, Math.min(3, opts.scale ?? 1.5));
  const size = Math.max(8, Math.min(32, opts.fontSize ?? 14));
  const font = (bold: boolean) => `${bold ? 'bold ' : ''}${size}px ${families}`;

  // Measure the cell from the Latin font.
  const probe = c.createCanvas(10, 10).getContext('2d');
  probe.font = font(false);
  const cellW = Math.max(size * 0.5, probe.measureText('M').width || size * 0.6);
  const cellH = Math.round(size * 1.3);
  const pad = 10;
  const W = Math.ceil((pad * 2 + cols * cellW) * scale);
  const H = Math.ceil((pad * 2 + rows * cellH) * scale);
  const canvas = c.createCanvas(W, H);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'middle';
  let curFont = '';

  const cur = opts.cursor && opts.cursor.y >= 0 && opts.cursor.y < rows && opts.cursor.x >= 0 && opts.cursor.x < cols ? opts.cursor : undefined;
  let curDrawn = false;
  for (let y = 0; y < rows; y++) {
    const row = grid[y] ?? [];
    for (let x = 0; x < row.length; x++) {
      const cell = row[x];
      if (!cell) continue;
      const s = cell.style;
      let fg = paletteColor(s.fg !== undefined && typeof s.fg === 'number' && s.b && s.fg < 8 ? s.fg + 8 : s.fg) ?? (s.l ? LINK : FG);
      let bg = paletteColor(s.bg);
      // The cursor is drawn as a block: the cell's colors swapped.
      const isCur = !!cur && cur.y === y && (cur.x === x || (cell.w === 2 && cur.x === x + 1));
      if (isCur) curDrawn = true;
      if (!!s.inv !== isCur) [fg, bg] = [bg ?? BG, fg];
      const px = pad + x * cellW;
      const py = pad + y * cellH;
      const w = cellW * cell.w;
      if (bg) {
        ctx.fillStyle = bg;
        ctx.fillRect(px, py, w + 0.5, cellH + 0.5);
      }
      ctx.fillStyle = fg;
      // OSC 8 hyperlinks are underlined (spaces inside a link too).
      if (s.u || s.s || s.l) ctx.fillRect(px, s.u || s.l ? py + cellH - 2 : py + cellH / 2, w, 1);
      if (cell.ch === ' ') continue;
      const f = font(!!s.b);
      if (f !== curFont) {
        ctx.font = f;
        curFont = f;
      }
      ctx.globalAlpha = s.d ? 0.6 : 1;
      const ch = displayGlyph(cell.ch);
      // Center the glyph in its cell(s): CJK glyphs are narrower than two Latin cells.
      const gw = ctx.measureText(ch).width;
      const gx = gw > 0 && gw < w ? px + (w - gw) / 2 : px;
      ctx.fillText(ch, gx, py + cellH / 2, w + 1);
      ctx.globalAlpha = 1;
    }
  }
  // Cursor past the end of its line (or on an empty row).
  if (cur && !curDrawn) {
    ctx.fillStyle = FG;
    ctx.fillRect(pad + cur.x * cellW, pad + cur.y * cellH, cellW, cellH);
  }
  return canvas.encode('png');
}
