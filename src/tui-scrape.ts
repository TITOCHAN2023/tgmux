/**
 * Best-effort tool calls (✓ / ✗) and thinking from screen-scraped TUIs (generic / cursor /
 * gemini profiles in src/runners/tui.ts), which have no transcript or protocol to read.
 *
 * Deliberately conservative: a line only counts as a tool call when it carries a status
 * glyph AND a known tool name, so ordinary output ("- item", "x = 1") is never mistaken
 * for one. Per-agent extra patterns can be configured (agent options `toolPattern`,
 * `thinkingPattern`).
 */

export interface ScrapedTool {
  /** One-line summary, e.g. "Shell: npm test". */
  s: string;
  /** true = succeeded, false = failed, undefined = still running / pending. */
  ok?: boolean;
}

export interface ScreenScraper {
  tool(line: string): ScrapedTool | undefined;
  thinking(line: string): string | undefined;
}

const OK = '✓✔';
const FAIL = '✗✘✕×x';

function status(glyph: string, running: string): boolean | undefined | null {
  if (OK.includes(glyph)) return true;
  if (FAIL.includes(glyph)) return false;
  if (running.includes(glyph)) return undefined;
  return null;
}

function summary(name: string, args: string): string {
  const a = args.replace(/\s+/g, ' ').trim();
  return a ? `${name}: ${a}` : name;
}

/** Spinner + subject + "(esc to cancel…" — Gemini's loading line, also used by several others. */
const SPINNER_THINKING = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷✢✳✶✻✽·*]\s+(.+?)\s+\((?:esc to (?:cancel|interrupt))\b/;

// ---------------------------------------------------------------- Gemini CLI

/** Gemini CLI tool display names (ToolMessage boxes: "│ ✓  ReadFile package.json │"). */
const GEMINI_TOOLS = ['ReadFile', 'ReadFolder', 'ReadManyFiles', 'FindFiles', 'SearchText', 'Edit', 'WriteFile', 'Shell', 'WebFetch', 'GoogleSearch', 'Save Memory', 'WriteTodos'];
const GEMINI_TOOL_RE = new RegExp(`^([✓✔xX✗✕⊷o?\\-])\\s{1,3}(${GEMINI_TOOLS.map((t) => t.replace(' ', '\\s')).join('|')})(?:\\s+(.*))?$`);

export function geminiScraper(extra?: ExtraPatterns): ScreenScraper {
  return withExtra(
    {
      tool(line) {
        const m = GEMINI_TOOL_RE.exec(line);
        if (!m) return undefined;
        // o pending, ⊷ executing, ? confirming, - canceled (counts as failed), x error.
        const st = m[1] === '-' ? false : status(m[1] === 'X' ? 'x' : m[1], '⊷o?');
        if (st === null) return undefined;
        // "(description)" after the args is Gemini's own explanation; keep the args only.
        const args = (m[3] ?? '').replace(/\s*\([^()]*\)\s*$/, '');
        return { s: summary(m[2], args), ok: st };
      },
      thinking(line) {
        return SPINNER_THINKING.exec(line)?.[1];
      },
    },
    extra,
  );
}

// ---------------------------------------------------------------- generic / Cursor

/** Tool verbs common to coding TUIs. Only lines "<✓|✗> <Verb> …" count. */
const GENERIC_TOOLS = ['Read', 'Write', 'Edit', 'MultiEdit', 'Update', 'Create', 'Delete', 'Bash', 'Shell', 'Run', 'Ran', 'Grep', 'Grepped', 'Glob', 'Globbed', 'Search', 'Searched', 'List', 'Listed', 'Fetch', 'WebFetch', 'WebSearch', 'Task'];
const GENERIC_TOOL_RE = new RegExp(`^([✓✔✗✘✕])\\s{1,3}(${GENERIC_TOOLS.join('|')})(?:\\s+(.*))?$`);
const GENERIC_THINKING = /^(?:Thinking|Reasoning)(?:\.\.\.|…|:)\s*(.+)$/;

export function genericScraper(extra?: ExtraPatterns): ScreenScraper {
  return withExtra(
    {
      tool(line) {
        const m = GENERIC_TOOL_RE.exec(line);
        if (!m) return undefined;
        return { s: summary(m[2], m[3] ?? ''), ok: OK.includes(m[1]) };
      },
      thinking(line) {
        return SPINNER_THINKING.exec(line)?.[1] ?? GENERIC_THINKING.exec(line)?.[1];
      },
    },
    extra,
  );
}

// ---------------------------------------------------------------- user patterns

/**
 * Agent options: `toolPattern` (regex source; groups `status`, `name`, `args`; status
 * ✓/✔/ok/done = success, ✗/x/fail/error = failure, anything else = running) and
 * `thinkingPattern` (regex source; group `text` or group 1).
 */
export interface ExtraPatterns {
  tool?: RegExp;
  thinking?: RegExp;
}

export function extraPatterns(opts: Record<string, unknown>): ExtraPatterns | undefined {
  const re = (v: unknown) => {
    if (typeof v !== 'string' || !v || v.length > 500) return undefined;
    try {
      return new RegExp(v);
    } catch {
      return undefined;
    }
  };
  const tool = re(opts.toolPattern);
  const thinking = re(opts.thinkingPattern);
  return tool || thinking ? { tool, thinking } : undefined;
}

function withExtra(base: ScreenScraper, extra?: ExtraPatterns): ScreenScraper {
  if (!extra) return base;
  return {
    tool(line) {
      const m = extra.tool?.exec(line);
      if (m?.groups?.name) {
        const st = (m.groups.status ?? '').toLowerCase();
        const ok = /^(✓|✔|ok|done|success)$/.test(st) ? true : /^(✗|✘|✕|x|fail(ed)?|error)$/.test(st) ? false : undefined;
        return { s: summary(m.groups.name, m.groups.args ?? ''), ok };
      }
      return base.tool(line);
    },
    thinking(line) {
      const m = extra.thinking?.exec(line);
      if (m) return (m.groups?.text ?? m[1] ?? '').trim() || undefined;
      return base.thinking(line);
    },
  };
}

// ---------------------------------------------------------------- diff tracking

export interface ScrapeEvents {
  tool(summary: string, id: string): void;
  toolResult(id: string, ok: boolean): void;
  thinking(text: string): void;
}

/**
 * Per-turn state: feeds new screen lines to a scraper and emits each tool once (with its
 * result when the status glyph turns final) and each new thinking subject once.
 */
export class ScrapeTracker {
  private tools = new Map<string, { id: string; ok?: boolean }>();
  private lastThought = '';
  private n = 0;

  constructor(
    private scraper: ScreenScraper,
    private ev: ScrapeEvents,
    private prefix = 'scr',
  ) {}

  /** A new turn: forget the previous turn's tools. */
  reset(): void {
    this.tools.clear();
    this.lastThought = '';
  }

  /** Lines (already cleaned of box chrome) currently on screen and not there before the submit. */
  feed(lines: string[]): void {
    for (const line of lines) {
      const t = this.scraper.tool(line);
      if (t) {
        const cur = this.tools.get(t.s);
        if (!cur) {
          const id = `${this.prefix}-${++this.n}`;
          this.tools.set(t.s, { id, ok: t.ok });
          this.ev.tool(`🔧 ${t.s}`, id);
          if (t.ok !== undefined) this.ev.toolResult(id, t.ok);
        } else if (cur.ok === undefined && t.ok !== undefined) {
          cur.ok = t.ok;
          this.ev.toolResult(cur.id, t.ok);
        }
        continue;
      }
      const th = this.scraper.thinking(line)?.trim();
      if (th && th !== this.lastThought && !/^(?:thinking|working|loading|generating|reasoning)\b[.…\s]*$/i.test(th)) {
        this.lastThought = th;
        this.ev.thinking(th + '\n');
      }
    }
  }

  /** Is this line UI chrome the scraper understood (kept out of the final reply text)? */
  isChrome(line: string): boolean {
    return !!this.scraper.tool(line) || !!this.scraper.thinking(line);
  }
}
