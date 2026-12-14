import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Runner, RunnerEvents } from './types.js';
import { t } from '../i18n/index.js';

/**
 * /adopt (botmux: adopt.mdx): bridge a CLI that is already running in a tmux pane on the user's
 * own tmux server. tgmux only *observes* the pane (capture-pane) and types into it (send-keys);
 * it never kills, resizes, focuses or re-lays-out the pane. /detach, /close and daemon shutdown
 * only drop tgmux's side; the CLI keeps running.
 *
 * Output is the new screen lines of a turn (basic bridge: no transcript guessing). A turn ends
 * when the screen has been quiet for `quietMs` after it changed.
 */

export type TmuxExec = (args: string[]) => Promise<string>;

/** The user's default tmux server (not tgmux's own `-L tgmux` socket). */
export const userTmux: TmuxExec = (args) =>
  new Promise((resolve, reject) => {
    execFile('tmux', args, { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 }, (err, out, errOut) => (err ? reject(new Error(String(errOut || err.message).trim().split('\n')[0])) : resolve(String(out))));
  });

export interface PaneInfo {
  /** session:window.pane */
  target: string;
  paneId: string;
  session: string;
  command: string;
  cwd: string;
  pid: number;
  /** The CLI found in the pane's process tree (basename), if any. */
  cli?: string;
  title?: string;
}

const KNOWN_CLIS = ['claude', 'codex', 'agy', 'opencode', 'gemini', 'cursor-agent', 'kimi', 'copilot', 'qwen', 'grok', 'kiro-cli', 'q', 'pi', 'codebuddy', 'qodercli', 'crush', 'aider'];

/** Process tree (pid -> [ppid, args]) from ps. */
async function processTable(): Promise<Map<number, { ppid: number; args: string }>> {
  const out = await new Promise<string>((resolve) => execFile('ps', ['-eo', 'pid=,ppid=,args='], { maxBuffer: 8 * 1024 * 1024 }, (_e, o) => resolve(String(o ?? ''))));
  const m = new Map<number, { ppid: number; args: string }>();
  for (const line of out.split('\n')) {
    const r = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (r) m.set(Number(r[1]), { ppid: Number(r[2]), args: r[3] });
  }
  return m;
}

/** Which known CLI runs under `pid` (the pane's shell or the CLI itself). */
export function cliUnder(pid: number, table: Map<number, { ppid: number; args: string }>, names = KNOWN_CLIS): string | undefined {
  const kids = new Map<number, number[]>();
  for (const [p, v] of table) kids.set(v.ppid, [...(kids.get(v.ppid) ?? []), p]);
  const queue = [pid];
  const seen = new Set<number>();
  while (queue.length) {
    const p = queue.shift()!;
    if (seen.has(p)) continue;
    seen.add(p);
    const args = table.get(p)?.args ?? '';
    for (const word of args.split(/\s+/).slice(0, 3)) {
      const base = path.basename(word);
      if (names.includes(base)) return base;
    }
    queue.push(...(kids.get(p) ?? []));
  }
  return undefined;
}

/** Panes of the user's tmux server running a known CLI (tgmux's own sessions excluded). */
export async function listPanes(tmux: TmuxExec = userTmux): Promise<PaneInfo[]> {
  let out: string;
  try {
    out = await tmux(['list-panes', '-a', '-F', '#{session_name}:#{window_index}.#{pane_index}\t#{pane_id}\t#{session_name}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_pid}\t#{window_name}']);
  } catch {
    return [];
  }
  const table = await processTable();
  const panes: PaneInfo[] = [];
  for (const line of out.split('\n')) {
    const f = line.split('\t');
    if (f.length < 7 || f[2].startsWith('tgmux-')) continue;
    const pid = Number(f[5]);
    const cli = cliUnder(pid, table) ?? (KNOWN_CLIS.includes(f[3]) ? f[3] : undefined);
    if (!cli) continue;
    panes.push({ target: f[0], paneId: f[1], session: f[2], command: f[3], cwd: f[4], pid, cli, title: f[6] });
  }
  return panes;
}

export interface HistoryItem {
  kind: 'claude' | 'codex';
  id: string;
  cwd?: string;
  title?: string;
  mtime: number;
}

function firstLines(file: string, maxBytes = 64 * 1024): string[] {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8').split('\n').slice(0, 200);
  } finally {
    fs.closeSync(fd);
  }
}

/** Readable title of a first prompt: tgmux envelopes reduced to the user's message, other tags dropped. */
export function cleanTitle(t: string | undefined): string | undefined {
  if (!t) return undefined;
  const inner = /<user_message>([\s\S]*?)<\/user_message>/.exec(t)?.[1] ?? /<tgmux_task[^>]*>([\s\S]*?)<\/tgmux_task>/.exec(t)?.[1];
  const s = (inner ?? t.replace(/<(\w+)[^>]*>[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 60) : undefined;
}

/** Recent resumable CLI conversations on disk (Claude projects, Codex rollouts), newest first. */
export function listHistory(kind: 'claude' | 'codex', limit = 20, home = os.homedir()): HistoryItem[] {
  const items: HistoryItem[] = [];
  const walk = (dir: string, depth: number, out: string[]) => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0) walk(p, depth - 1, out);
      else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  const files: string[] = [];
  if (kind === 'claude') walk(path.join(home, '.claude', 'projects'), 1, files);
  else walk(path.join(home, '.codex', 'sessions'), 4, files);
  const stat = files
    .map((f) => {
      try {
        return { f, m: fs.statSync(f).mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((x): x is { f: string; m: number } => !!x)
    .sort((a, b) => b.m - a.m)
    .slice(0, limit * 3);
  for (const { f, m } of stat) {
    let id: string | undefined;
    let cwd: string | undefined;
    let title: string | undefined;
    for (const line of firstLines(f)) {
      if (!line.trim()) continue;
      try {
        const j = JSON.parse(line);
        if (kind === 'claude') {
          cwd ??= j.cwd;
          id ??= j.sessionId;
          if (!title && j.type === 'user' && typeof j.message?.content === 'string' && !j.isMeta) title = j.message.content;
          if (j.type === 'summary' && j.summary) title = j.summary;
        } else {
          if (j.type === 'session_meta') {
            id ??= j.payload?.id;
            cwd ??= j.payload?.cwd;
          }
          if (!title && j.type === 'response_item' && j.payload?.role === 'user') {
            const t = j.payload?.content?.find?.((c: any) => typeof c?.text === 'string')?.text;
            if (t && !t.startsWith('<')) title = t;
          }
        }
      } catch {}
    }
    if (kind === 'claude') id ??= path.basename(f, '.jsonl');
    if (!id) continue;
    items.push({ kind, id, cwd, title: cleanTitle(title), mtime: m });
    if (items.length >= limit) break;
  }
  return items;
}

/** New lines of `after` that were not on the screen `before` (UI chrome and the echoed prompt dropped). */
export function screenDelta(before: string, after: string, prompt: string): string {
  const seen = new Set(before.split('\n').map((l) => l.trimEnd()));
  const promptLines = new Set(prompt.split('\n').map((l) => l.trim()).filter(Boolean));
  const lines = after
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() && !seen.has(l))
    .filter((l) => !promptLines.has(l.replace(/^[>❯›│\s]+/, '').trim()))
    .filter((l) => !/^[\s─━═╌—_-]+$/.test(l) && !/^[╭╰│]/.test(l.trim()));
  return lines.join('\n').trim();
}

export class AdoptRunner implements Runner {
  readonly persistent = true;
  readonly adoptedFrom: string;
  private timer?: NodeJS.Timeout;
  private dead = false;
  private busy = false;
  private before = '';
  private last = '';
  private lastChange = 0;
  private changed = false;
  private sentAt = 0;
  private prompt = '';

  constructor(
    private pane: string,
    private ev: RunnerEvents,
    private o: { quietMs?: number; pollMs?: number; maxTurnMs?: number; tmux?: TmuxExec } = {},
  ) {
    this.adoptedFrom = pane;
  }

  private get tmux(): TmuxExec {
    return this.o.tmux ?? userTmux;
  }

  private screen(): Promise<string> {
    return this.tmux(['capture-pane', '-p', '-J', '-t', this.pane]);
  }

  async start(): Promise<void> {
    try {
      await this.tmux(['display-message', '-p', '-t', this.pane, '#{pane_id}']);
    } catch {
      throw new Error(t('core.runners.adopt.paneGone', { pane: this.pane }));
    }
    this.last = await this.screen().catch(() => '');
    this.timer = setInterval(() => void this.poll(), this.o.pollMs ?? 1000);
    this.timer.unref?.();
  }

  private async poll(): Promise<void> {
    if (this.dead) return;
    let s: string;
    try {
      s = await this.screen();
    } catch {
      this.dead = true;
      if (this.timer) clearInterval(this.timer);
      if (this.busy) this.ev.turnEnd({ ok: false, error: t('core.runners.adopt.paneClosed') });
      this.ev.exit(0, 'adopted pane closed');
      return;
    }
    const now = Date.now();
    if (s !== this.last) {
      this.last = s;
      this.lastChange = now;
      this.changed = true;
    }
    if (!this.busy) return;
    const quiet = now - this.lastChange >= (this.o.quietMs ?? 3000);
    const tooLong = now - this.sentAt > (this.o.maxTurnMs ?? 30 * 60_000);
    if ((this.changed && quiet && now - this.sentAt > (this.o.quietMs ?? 3000)) || tooLong) {
      this.busy = false;
      const delta = screenDelta(this.before, s, this.prompt);
      if (delta) this.ev.text(delta);
      this.ev.turnEnd(tooLong ? { ok: false, error: t('core.runners.adopt.timeout') } : { ok: true });
    }
  }

  async send(text: string): Promise<void> {
    if (this.dead) throw new Error(t('core.runners.adopt.paneClosed'));
    this.before = await this.screen().catch(() => this.last);
    this.prompt = text;
    this.changed = false;
    this.sentAt = Date.now();
    this.lastChange = this.sentAt;
    this.busy = true;
    // One line at a time: a literal newline would submit early in most TUIs.
    const lines = text.split('\n');
    for (const [i, l] of lines.entries()) {
      if (l) await this.tmux(['send-keys', '-t', this.pane, '-l', '--', l]);
      if (i < lines.length - 1) await this.tmux(['send-keys', '-t', this.pane, 'M-Enter']);
    }
    await this.tmux(['send-keys', '-t', this.pane, 'Enter']);
  }

  async interrupt(): Promise<boolean> {
    await this.tmux(['send-keys', '-t', this.pane, 'Escape']).catch(() => {});
    this.busy = false;
    return false;
  }

  /** Only tgmux's side goes away; the pane and its CLI are never touched. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.dead = true;
  }

  alive(): boolean {
    return !this.dead;
  }

  async capture(lines: number): Promise<string> {
    const s = await this.screen();
    return s.split('\n').slice(-lines).join('\n');
  }

  async sendKeys(...keys: string[]): Promise<void> {
    for (const k of keys) await this.tmux(['send-keys', '-t', this.pane, k]);
  }

  attachCommand(): string {
    return `tmux attach -t ${this.pane.split(':')[0]}`;
  }
}
