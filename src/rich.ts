/**
 * Bot API 10.1 Rich Messages (sendRichMessage / sendRichMessageDraft, editMessageText with
 * `rich_message`) for `"streamMode": "rich"`. One rich message holds up to 32768 characters
 * and renders the agent's Markdown natively (headings, tables, lists, task lists).
 *
 * The content goes in the `markdown` field: the agent's own Markdown (made safe for the
 * extensions Rich Markdown adds), with the status panel as inline HTML.
 */

/** Rich message text limit is 32768 UTF-8 characters; stay well below it. */
export const RICH_BODY_CHUNK = 16_000;
export const RICH_MAX = 32_000;

/** HTML tags Rich Markdown understands; any other `<` is escaped. */
const RICH_TAGS = 'b|strong|i|em|u|ins|s|strike|del|code|pre|a|br|p|sub|sup|mark|details|summary|blockquote|tg-spoiler|aside|cite|hr|ul|ol|li|h[1-6]';
const STRAY_LT = new RegExp(`<(?!/?(?:${RICH_TAGS})\\b)`, 'gi');

/** Escape Rich Markdown extensions in prose (outside code), so ordinary text stays text. */
function safeProse(s: string): string {
  return (
    s
      // `$x$` / `$$…$$` are formulas: "costs $5 and $10" or "$HOME and $PATH" must not become one.
      .replace(/\$/g, '\\$')
      // `||spoiler||`
      .replace(/\|\|/g, '\\|\\|')
      // `==marked==`
      .replace(/==/g, '\\=\\=')
      .replace(STRAY_LT, '&lt;')
  );
}

/** Agent Markdown → Markdown safe to send as a rich message (code spans and fences untouched). */
export function richSafeMarkdown(md: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of md.split('\n')) {
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (fence !== null) {
      out.push(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      out.push(line);
      continue;
    }
    out.push(
      line
        .split(/(`[^`\n]+`)/g)
        .map((p, i) => (i % 2 ? p : safeProse(p)))
        .join(''),
    );
  }
  return out.join('\n');
}

/** Characters that carry Markdown structure inline; as numeric references they are plain text. */
const MD_SPECIAL = /[*_~`|=$\\[\]]/g;

/**
 * Telegram-HTML status panel (src/status.ts) → Rich Markdown: Markdown specials in the text
 * become character references, quotes become single-line HTML blocks with <br>.
 */
export function panelToRich(html: string): string {
  const text = html.replace(/(<[^>]+>)|([^<]+)/g, (_m, tag: string | undefined, txt: string | undefined) => (tag ? tag : txt!.replace(MD_SPECIAL, (c) => `&#${c.charCodeAt(0)};`)));
  return text
    .replace(/<blockquote expandable>([\s\S]*?)<\/blockquote>/g, (_m, inner: string) => `\n\n<blockquote expandable>${inner.replace(/\n/g, '<br>')}</blockquote>\n\n`)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Process-wide: set once the Bot API refused rich messages as a method, so later replies go straight to HTML. */
export const richState = { unsupported: false };

/** Errors that mean "this server / chat has no rich messages" rather than "this content is bad". */
export function isRichUnsupported(e: unknown): boolean {
  const d = String((e as any)?.description ?? (e as any)?.message ?? e);
  return (e as any)?.error_code === 404 || /^(?:Not Found|[^:]*:\s*Not Found)$|unknown method|method (?:is )?not (?:found|available|supported)|rich messages? (?:are |is )?not (?:supported|available|allowed)|RICH_MESSAGES?_(?:DISABLED|UNSUPPORTED|FORBIDDEN)/i.test(d);
}
