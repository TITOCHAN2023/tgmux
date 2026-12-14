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
  for (const line of lines) {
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
  if (inFence) {
    // Unterminated fence while streaming: render what we have.
    const cls = lang ? ` class="language-${lang}"` : '';
    out.push(`<pre><code${cls}>${escapeHtml(buf.join('\n'))}</code></pre>`);
  }
  return out.join('\n').replace(/<\/blockquote>\n<blockquote>/g, '\n');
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
