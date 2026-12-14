/**
 * Finds CJK text in string literals (and regex literals / bare template text) of JS/TS
 * sources and in the text of HTML files, ignoring comments. Used by test/i18n.test.ts;
 * also runnable: `node --import tsx test/fixtures/cjk-scan.ts [files or dirs…]`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const CJK = /[　-〿㐀-䶿一-鿿＀-￯]/;

export interface Hit {
  file: string;
  line: number;
  text: string;
}

/** CJK-bearing literals of a JS/TS source, comments skipped. Template literals count as one literal. */
export function scanJs(src: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let i = 0;
  let line = 1;
  const n = src.length;
  // Whether a `/` here starts a regex (previous significant char is an operator or nothing).
  let prevSig = '';
  const push = (start: number, startLine: number) => {
    const text = src.slice(start, i);
    if (CJK.test(text)) out.push({ line: startLine, text });
  };
  while (i < n) {
    const c = src[i];
    if (c === '\n') {
      line++;
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const start = i;
      const startLine = line;
      i++;
      let depth = 0;
      while (i < n) {
        const d = src[i];
        if (d === '\\') {
          i += 2;
          continue;
        }
        if (d === '\n') line++;
        if (c === '`' && d === '$' && src[i + 1] === '{') depth++;
        else if (c === '`' && d === '}' && depth > 0) depth--;
        else if (d === c && depth === 0) break;
        else if (d === '\n' && c !== '`') break;
        i++;
      }
      i++;
      push(start, startLine);
      prevSig = 'a';
      continue;
    }
    if (c === '/' && (prevSig === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prevSig))) {
      const start = i;
      const startLine = line;
      i++;
      let cls = false;
      while (i < n && src[i] !== '\n') {
        const d = src[i];
        if (d === '\\') {
          i += 2;
          continue;
        }
        if (d === '[') cls = true;
        else if (d === ']') cls = false;
        else if (d === '/' && !cls) break;
        i++;
      }
      i++;
      push(start, startLine);
      prevSig = 'a';
      continue;
    }
    if (!/\s/.test(c)) {
      if (CJK.test(c)) {
        // CJK outside a literal (e.g. JSX-like text): report the line.
        const start = i;
        while (i < n && src[i] !== '\n') i++;
        push(start, line);
        continue;
      }
      prevSig = /[\w$)\]]/.test(c) ? 'a' : c;
    }
    i++;
  }
  return out;
}

/** CJK text of an HTML file outside comments, one hit per line. */
export function scanHtml(src: string): { line: number; text: string }[] {
  const noComments = src.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
  const out: { line: number; text: string }[] = [];
  noComments.split('\n').forEach((l, k) => {
    if (CJK.test(l)) out.push({ line: k + 1, text: l.trim() });
  });
  return out;
}

export function walk(root: string): string[] {
  const st = fs.statSync(root);
  if (st.isFile()) return [root];
  const out: string[] = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    out.push(...walk(path.join(root, e.name)));
  }
  return out;
}

export function scanFile(file: string): { line: number; text: string }[] {
  const src = fs.readFileSync(file, 'utf8');
  if (/\.(ts|js|mjs|cjs)$/.test(file)) return scanJs(src);
  if (/\.html?$/.test(file)) return scanHtml(src);
  return [];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const roots = process.argv.slice(2);
  let total = 0;
  for (const f of (roots.length ? roots : ['src', 'web']).flatMap(walk)) {
    if (f.includes(`i18n${path.sep}catalog`) || f.endsWith('.json')) continue;
    for (const h of scanFile(f)) {
      total++;
      console.log(`${f}:${h.line}: ${h.text.slice(0, 120).replace(/\n/g, '⏎')}`);
    }
  }
  console.log(`${total} literal(s) with CJK`);
}
