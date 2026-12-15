/**
 * Markdown (as produced by Claude) -> Telegram HTML subset, and length-safe chunking.
 * Telegram allows: b i u s code pre a blockquote(expandable). Anything else must be escaped.
 */

export const TOOL_MARK = '\u0000T';

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function inline(s: string): string {
  // Split on inline code first so its contents are not formatted.
  const parts = s.split(/(`[^`\n]+`)/g);
  return parts
    .map((p) => {
      if (p.length > 2 && p.startsWith('`') && p.endsWith('`')) {
        return `<code>${escapeHtml(p.slice(1, -1))}</code>`;
      }
      let t = escapeHtml(p);
      // ---- chatcore: ![alt](src): a web image becomes a link, a local one a label (sent as a photo after the reply)
      t = t.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (_m, alt, src) => (/^https?:\/\//.test(src) ? `<a href="${src.replace(/"/g, '&quot;')}">🖼 ${alt || 'image'}</a>` : `🖼 ${alt || src.split('/').pop()}`));
      t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|tg:\/\/user\?id=\d+)\)/g, (_m, text, url) => `<a href="${url.replace(/"/g, '&quot;')}">${text}</a>`);
      t = t.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
      t = t.replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
      return t;
    })
    .join('');
}

export function mdToHtml(md: string): string {
  const out: string[] = [];
  const lines = md.split('\n');
  let inFence = false;
  let lang = '';
  let buf: string[] = [];
  // ---- chatcore: <details> → bold summary + expandable quote
  let details: string[] | null = null;
  let summary = '';
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      if (!inFence) {
        inFence = true;
        lang = fence[1] || '';
        buf = [];
      } else {
        inFence = false;
        const cls = lang ? ` class="language-${lang}"` : '';
        out.push(`<pre><code${cls}>${escapeHtml(buf.join('\n'))}</code></pre>`);
      }
      continue;
    }
    if (inFence) {
      buf.push(line);
      continue;
    }
    // ---- chatcore: tables, rules, task lists, <details>
    if (details === null && /^\s*<details\b[^>]*>/i.test(line)) {
      details = [];
      summary = '';
      let rest = line.replace(/^\s*<details\b[^>]*>/i, '');
      const sm = /<summary>([\s\S]*?)<\/summary>/i.exec(rest);
      if (sm) {
        summary = sm[1].trim();
        rest = rest.replace(sm[0], '');
      }
      const end = /<\/details>/i.exec(rest);
      if (end) {
        details.push(rest.slice(0, end.index));
        out.push(detailsHtml(summary, details));
        details = null;
        const after = rest.slice(end.index + end[0].length).trim();
        if (after) out.push(inline(after));
      } else if (rest.trim()) details.push(rest);
      continue;
    }
    if (details !== null) {
      const sm = /^\s*<summary>([\s\S]*?)<\/summary>\s*$/i.exec(line);
      if (sm && !summary && !details.length) {
        summary = sm[1].trim();
        continue;
      }
      const end = /<\/details>/i.exec(line);
      if (end) {
        if (line.slice(0, end.index).trim()) details.push(line.slice(0, end.index));
        out.push(detailsHtml(summary, details));
        details = null;
        const after = line.slice(end.index + end[0].length).trim();
        if (after) out.push(inline(after));
      } else details.push(line);
      continue;
    }
    if (line.includes('|') && isTableSep(lines[li + 1] ?? '')) {
      const rows = [splitRow(line)];
      const align = splitRow(lines[li + 1]).map((c) => (/^:-+:$/.test(c) ? 'c' : /-:$/.test(c) ? 'r' : 'l') as 'l' | 'r' | 'c');
      li += 1;
      while (li + 1 < lines.length && isTableRow(lines[li + 1])) rows.push(splitRow(lines[++li]));
      out.push(tableHtml(rows, align));
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      out.push('──────────');
      continue;
    }
    const task = line.match(/^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (task) {
      out.push(`${task[1]}${task[2] === ' ' ? '☐' : '☑'} ${inline(task[3])}`);
      continue;
    }
    if (line.startsWith(TOOL_MARK)) {
      out.push(`<i>${escapeHtml(line.slice(TOOL_MARK.length))}</i>`);
      continue;
    }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      out.push(`<b>${inline(h[1])}</b>`);
      continue;
    }
    const q = line.match(/^>\s?(.*)$/);
    if (q) {
      out.push(`<blockquote>${inline(q[1])}</blockquote>`);
      continue;
    }
    out.push(inline(line.replace(/^(\s*)[-*]\s+/, '$1• ')));
  }
  if (details !== null) out.push(detailsHtml(summary, details)); // ---- chatcore: unterminated while streaming
  if (inFence) {
    // Unterminated fence while streaming: render what we have.
    const cls = lang ? ` class="language-${lang}"` : '';
    out.push(`<pre><code${cls}>${escapeHtml(buf.join('\n'))}</code></pre>`);
  }
  return out.join('\n').replace(/<\/blockquote>\n<blockquote>/g, '\n');
}

// ---- chatcore: Markdown pieces Telegram HTML has no tag for ------------------------------

/** Plain text of inline Markdown (table cells, folded text): markers dropped, link text kept. */
export function inlinePlain(s: string): string {
  return s
    .replace(/!\[([^\]\n]*)\]\([^)\s]+\)/g, '🖼 $1')
    .replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/~~([^~\n]+)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/<br\s*\/?>/gi, ' ');
}

function isTableRow(line: string): boolean {
  return line.includes('|') && !!line.trim() && !/^\s*```/.test(line);
}

function isTableSep(line: string): boolean {
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes('-') && line.includes('|');
}

function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  return t.split(/(?<!\\)\|/).map((c) => inlinePlain(c.trim().replace(/\\\|/g, '|')));
}

/** Monospace display width (CJK and other wide glyphs take two cells). */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    w += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) ? 2 : 1;
  }
  return w;
}

/** A table wider than this (monospace cells) is shown as "column: value" blocks instead. */
export const TABLE_MAX_WIDTH = 60;

/** Markdown table → <pre> with columns padded to display width; too wide → one block per row. */
export function tableHtml(rows: string[][], align: ('l' | 'r' | 'c')[] = []): string {
  const n = Math.max(...rows.map((r) => r.length));
  const cells = rows.map((r) => Array.from({ length: n }, (_x, i) => r[i] ?? ''));
  const widths = Array.from({ length: n }, (_x, i) => Math.max(...cells.map((r) => displayWidth(r[i]))));
  const total = widths.reduce((a, b) => a + b, 0) + 3 * (n - 1);
  if (total <= TABLE_MAX_WIDTH) {
    // Header cells stay left; body cells follow the separator row (`--:` right, `:-:` centre).
    const pad = (s: string, w: number, a: 'l' | 'r' | 'c' = 'l') => {
      const gap = Math.max(0, w - displayWidth(s));
      const left = a === 'r' ? gap : a === 'c' ? Math.floor(gap / 2) : 0;
      return ' '.repeat(left) + s + ' '.repeat(gap - left);
    };
    const line = (r: string[], head = false) => r.map((c, i) => pad(c, widths[i], head ? 'l' : align[i])).join(' │ ').replace(/\s+$/, '');
    const sep = widths.map((w) => '─'.repeat(w)).join('─┼─');
    return `<pre>${escapeHtml([line(cells[0], true), sep, ...cells.slice(1).map((r) => line(r))].join('\n'))}</pre>`;
  }
  const head = cells[0];
  const blocks = cells.slice(1).map((r) => r.map((c, i) => `<b>${escapeHtml(head[i] || String(i + 1))}</b>: ${escapeHtml(c)}`).join('\n'));
  return blocks.join('\n\n');
}

function detailsHtml(summary: string, body: string[]): string {
  const inner = body.map((l) => inline(l.replace(/^\s*>\s?/, ''))).join('\n').replace(/^\n+|\n+$/g, '');
  const head = `<b>▸ ${inline(inlinePlain(summary.replace(/<[^>]+>/g, '')) || '…')}</b>`;
  return inner ? `${head}\n<blockquote expandable>${inner}</blockquote>` : head;
}

/** Local image paths referenced as ![alt](path) (absolute paths only; web images stay links). */
export function markdownImagePaths(md: string): string[] {
  const out: string[] = [];
  let fence = false;
  for (const line of md.split('\n')) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (fence) continue;
    for (const m of line.replace(/`[^`\n]+`/g, '').matchAll(/!\[[^\]\n]*\]\(((?:file:\/\/)?\/[^)\s]+)\)/g)) {
      const p = m[1].replace(/^file:\/\//, '');
      if (/\.(png|jpe?g|webp|gif)$/i.test(p) && !out.includes(p)) out.push(p);
    }
  }
  return out;
}

/** Plain-text fallback when Telegram rejects our HTML. */
export function stripMarkers(md: string): string {
  return md.split(TOOL_MARK).join('');
}

/**
 * Split markdown into chunks of at most `max` chars on line boundaries,
 * closing and reopening code fences across chunk borders.
 */
export function chunkMarkdown(md: string, max = 3500): string[] {
  const chunks: string[] = [];
  let cur: string[] = [];
  let curLen = 0;
  let fenceOpen: string | null = null; // the opening fence line when inside a fence

  const flush = () => {
    if (!cur.length) return;
    if (fenceOpen !== null) cur.push('```');
    chunks.push(cur.join('\n'));
    cur = fenceOpen !== null ? [fenceOpen] : [];
    curLen = cur.reduce((n, l) => n + l.length + 1, 0);
  };

  const pushLine = (line: string) => {
    if (curLen + line.length + 1 > max && cur.length > (fenceOpen !== null ? 1 : 0)) flush();
    cur.push(line);
    curLen += line.length + 1;
    if (/^\s*```/.test(line)) fenceOpen = fenceOpen === null ? line : null;
  };

  for (const line of md.split('\n')) {
    if (line.length <= max - 10) {
      pushLine(line);
      continue;
    }
    for (let i = 0; i < line.length; i += max - 10) pushLine(line.slice(i, i + max - 10));
  }
  if (cur.length) {
    chunks.push(cur.join('\n'));
  }
  return chunks.length ? chunks : [''];
}
