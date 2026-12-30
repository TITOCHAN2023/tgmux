import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paths } from '../config.js';
import { tmuxEnvFlags } from '../env.js';
import { log, warn } from '../log.js';
import { MAX_READ, tmux, tmuxHasSession, TMUX_SOCKET } from './tmux.js';
import { startupDialogKeys } from './startup-dialog.js';
import { opencodeDbBridge } from './opencode-db.js';
import { sandboxArgv } from './sandbox.js';
import { summarizeTool, type Runner, type RunnerEvents, type RunnerOptions, type UsageDelta } from './types.js';
import { AgyUsage } from './usage.js';
import { EXTRA_PROFILES } from './profiles-extra.js';
import { extraPatterns, geminiScraper, genericScraper, ScrapeTracker, type ScreenScraper } from '../tui-scrape.js';
import { t } from '../i18n/index.js';

export type TuiItem = { kind: 'text' | 'tool'; s: string };

/** Reads the agent's own transcript file to get clean output instead of scraping the screen. */
export interface TranscriptBridge {
  /** Transcript for a known agent session id. */
  fileFor(sessionId: string): string;
  /** Find the transcript of a fresh session: created after `since`, containing `marker`. */
  discover(cwd: string, since: number, marker: string): { file: string; sessionId: string } | undefined;
  parse(line: string): TuiItem[];
}

/** Reads output from the CLI's own database (OpenCode SQLite) at the end of a turn. */
export interface TuiDbBridge {
  /** The database and a query engine exist. */
  available(): boolean;
  /** Session id of a fresh session whose first prompt contains `marker`. */
  discover(since: number, marker: string): string | undefined;
  /** Assistant output and usage of the turn that started at `since` (ms). */
  turn(sessionId: string, since: number): { items: TuiItem[]; usage?: UsageDelta; done: boolean };
}

export interface UsageTracker {
  line(l: string): void;
  flush(): UsageDelta | undefined;
}

export interface TuiProfile {
  /** Full argv (command + flags) to run in tmux. */
  argv(o: RunnerOptions): string[];
  env?: Record<string, string>;
  /** bracketed: tmux paste-buffer -p; plain: typed keys with `newlineKey` between lines. */
  input: 'bracketed' | 'plain';
  /** Soft newline for plain input (default M-Enter). */
  newlineKey?: string;
  /** Screen pattern meaning "still working" (overrides quiet-screen idle detection). */
  busyPattern?: RegExp;
  /** The CLI reports turn state over OSC 7501 (working / blocked / done / idle / error). */
  osc7501?: boolean;
  /** Screen pattern meaning "composer ready", used for idle detection and startup. */
  readyPattern?: RegExp;
  /** Screen pattern meaning "a dialog waits for the user" (replaces the generic y/n / "Do you want" check). */
  promptPattern?: RegExp;
  /** Startup dialogs answered with Enter (e.g. folder trust). */
  trustPattern?: RegExp;
  /** Prefix the first message of a new session with the tgmux instructions. */
  preamble?: boolean;
  transcript?: TranscriptBridge;
  /** Token usage from transcript lines. */
  usage?: () => UsageTracker;
  db?: TuiDbBridge;
  /** Screen-scraped CLIs: best-effort tool calls (✓/✗) and thinking from screen diffs (src/tui-scrape.ts). */
  scrape?: (o: RunnerOptions) => ScreenScraper;
  /** Another source (e.g. Codex's app-server) says a turn is still running: the screen may not end it yet. */
  busy?: () => boolean;
  /**
   * Footer text counting background work still running (first capture group = count), looked for
   * in the bottom lines of the screen; reported as the runner `background` event.
   */
  backgroundPattern?: RegExp;
}

export interface TuiRunnerOptions extends RunnerOptions {
  sessionName: string;
  /** Transcript known from an earlier run (reattach). */
  transcriptPath?: string;
  /** Restart mid-turn: transcript byte offset where the turn started (re-read from there). */
  resumeOffset?: number;
  /** tmux window the TUI runs in (default: the session's current window). */
  window?: string;
  /**
   * The tmux session is created by someone else (Codex: app-server + `codex --remote` windows):
   * 'fresh' = just started, wait for the composer; 'reattach' = it survived a daemon restart.
   */
  external?: 'fresh' | 'reattach';
}

const OSC_RE = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Any interactive CLI in tmux, attachable by a human.
 * Turn boundaries: OSC 7501 status when the CLI emits it, else "screen quiet + ready pattern".
 * Output: the CLI's transcript when a bridge exists, else the new screen lines of the turn.
 */
export class TuiRunner implements Runner {
  readonly persistent = true;
  private ready = false;
  private dead = false;
  private turn: 'idle' | 'submitted' | 'working' = 'idle';
  private submittedAt = 0;
  private prompted = false;
  private needsPreamble = false;
  private startedAt = Date.now();
  private marker = '';
  private pipeFile: string;
  private pipeOffset = 0;
  private transcript?: string;
  private tOffset = 0;
  private tPartial = '';
  private before = new Set<string>();
  private sentText = '';
  private lastScreen = '';
  private lastChange = 0;
  private timers: NodeJS.Timeout[] = [];
  private usage?: UsageTracker;
  private db?: TuiDbBridge;
  private dbSession?: string;
  private scrape?: ScrapeTracker;
  /** The turn in flight was picked up after a daemon restart. */
  private resumed = false;
  /** OSC 7501 said done / idle / error while the daemon was down: end the resumed turn. */
  private endedWhileDown?: { ok: boolean; error?: string };
  /** Start of the turn for database reads (the original start after a restart). */
  private turnSince = 0;
  private lastBackground = 0;

  constructor(private o: TuiRunnerOptions, private p: TuiProfile, private ev: RunnerEvents) {
    this.pipeFile = path.join(paths.run, `${o.sessionName}.pipe`);
    this.marker = `tgmux:${o.sessionName}`;
    this.usage = p.usage?.();
    if (p.db?.available()) {
      this.db = p.db;
      this.dbSession = o.resumeId;
    }
    // Only when nothing better (transcript / database) reports the turn.
    if (p.scrape && !p.transcript && !this.db) {
      this.scrape = new ScrapeTracker(p.scrape(o), {
        tool: (s, id) => this.ev.tool(s, id),
        toolResult: (id, ok) => this.ev.toolResult?.(id, ok),
        thinking: (t) => this.ev.thinking?.(t),
      });
    }
  }

  private get target(): string {
    return `=${this.o.sessionName}:${this.o.window ?? ''}`;
  }

  async start(): Promise<void> {
    if (this.o.external === 'fresh') {
      // Session created by the caller a moment ago: wait for the composer below.
      fs.writeFileSync(this.pipeFile, '', { mode: 0o600 });
      this.needsPreamble = !!this.p.preamble && !this.o.resumeId;
    } else if (this.o.external === 'reattach' || tmuxHasSession(this.o.sessionName)) {
      const midTurn = this.o.resumeTurnAt !== undefined;
      log(`tmux: reattach ${this.o.sessionName}${midTurn ? ' (turn in flight)' : ''}`);
      if (fs.existsSync(this.pipeFile)) {
        this.pipeOffset = fs.statSync(this.pipeFile).size;
        if (midTurn && this.p.osc7501) this.endedWhileDown = this.lastOscEnd();
      }
      if (this.o.transcriptPath) {
        if (midTurn && this.o.resumeOffset !== undefined) this.follow(this.o.transcriptPath, false, this.o.resumeOffset);
        else this.follow(this.o.transcriptPath, true);
      }
      if (midTurn) {
        this.resumed = true;
        // Screen-diff output: only what appears from now on (the screen before the restart is unknown).
        this.before = new Set(TuiRunner.clean(await this.screen().catch(() => '')));
      }
      this.ready = true;
    } else {
      fs.writeFileSync(this.pipeFile, '', { mode: 0o600 });
      await tmux([
        'new-session', '-d', '-s', this.o.sessionName, '-x', '110', '-y', '45', '-c', this.o.cwd,
        ...tmuxEnvFlags(this.o.env, this.p.env), '--', ...sandboxArgv(this.p.argv(this.o), { ...this.o, tty: true }),
      ]);
      log(`tmux: started ${this.o.sessionName}: ${this.p.argv(this.o)[0]}`);
      this.needsPreamble = !!this.p.preamble && !this.o.resumeId;
      if (this.o.resumeId && this.p.transcript) this.follow(this.p.transcript.fileFor(this.o.resumeId), true);
    }
    if (this.p.osc7501) {
      await tmux(['pipe-pane', '-O', '-t', this.target, `cat >> '${this.pipeFile}'`]);
      this.every(300, () => this.readOsc());
    }
    this.every(1000, () => void this.watchScreen());
    this.every(5000, () => {
      if (!tmuxHasSession(this.o.sessionName)) this.onDead();
    });
    if (!this.ready) await this.waitStartup();
  }

  /** The last OSC 7501 state in the pane log, if it ended a turn (done / idle / error). */
  private lastOscEnd(): { ok: boolean; error?: string } | undefined {
    try {
      const size = fs.statSync(this.pipeFile).size;
      const start = Math.max(0, size - 256 * 1024);
      const fd = fs.openSync(this.pipeFile, 'r');
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      const all = [...buf.toString('latin1').matchAll(OSC_RE)];
      const raw = all[all.length - 1]?.[1];
      const state = raw?.match(/(?:^|:)state=([a-z]+)/)?.[1];
      if (state === 'done' || state === 'idle') return { ok: true };
      if (state === 'error') return { ok: false, error: 'error' };
    } catch {}
    return undefined;
  }

  private every(ms: number, fn: () => void): void {
    this.timers.push(setInterval(fn, ms));
  }

  private async screen(): Promise<string> {
    return tmux(['capture-pane', '-p', '-t', this.target]);
  }

  /** Answer trust dialogs, then wait until the composer is ready. */
  private async waitStartup(): Promise<void> {
    const deadline = Date.now() + 45_000;
    while (!this.ready && !this.dead && Date.now() < deadline) {
      await sleep(700);
      const screen = await this.screen().catch(() => '');
      if (this.p.trustPattern?.test(screen)) {
        log(`tmux: accepting startup prompt in ${this.o.sessionName}`);
        // Move the selection onto the affirmative option first: newer Claude builds default to "No, exit".
        for (const key of startupDialogKeys(screen)) await tmux(['send-keys', '-t', this.target, key]).catch(() => {});
        await sleep(1500);
        continue;
      }
      if (!this.p.readyPattern || this.p.readyPattern.test(screen)) {
        if (screen === this.lastScreen && Date.now() - this.lastChange > 1500) this.ready = true;
      }
    }
    if (!this.ready) warn(`tmux: ${this.o.sessionName} not ready after 45s; sending anyway`);
    this.ready = true;
  }

  // ------------------------------------------------------------- turn state

  private readOsc(): void {
    if (!fs.existsSync(this.pipeFile)) return;
    const size = fs.statSync(this.pipeFile).size;
    if (size < this.pipeOffset) this.pipeOffset = 0;
    if (size === this.pipeOffset) return;
    // Rotate the raw pane log once it gets large.
    const fd = fs.openSync(this.pipeFile, 'r');
    const start = Math.max(this.pipeOffset, size - 256 * 1024);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    this.pipeOffset = size;
    if (size > 20 * 1024 * 1024) {
      fs.truncateSync(this.pipeFile, 0);
      this.pipeOffset = 0;
    }
    for (const m of buf.toString('latin1').matchAll(OSC_RE)) this.onStatus(m[1]);
  }

  private onStatus(raw: string): void {
    const f: Record<string, string> = {};
    for (const part of raw.split(':')) {
      const i = part.indexOf('=');
      if (i > 0) f[part.slice(0, i)] = part.slice(i + 1);
    }
    const state = f.state;
    const msg = f.msg ? Buffer.from(f.msg, 'base64').toString('utf8') : '';
    if (state === 'working') {
      if (this.turn !== 'working') this.turn = 'working';
      this.prompted = false;
    } else if (state === 'blocked') {
      if (this.turn === 'idle' && !this.ready) return; // startup dialogs are handled by waitStartup
      if (!this.prompted) {
        this.prompted = true;
        this.ev.prompt?.(msg || blockedText(f.kind));
      }
    } else if (state === 'done' || state === 'error' || state === 'idle') {
      if (!this.ready && state === 'idle') this.ready = true;
      // A turn picked up after a restart may have missed its `working` report.
      if (this.turn === 'working' || (this.resumed && this.turn === 'submitted')) void this.finishTurn(state !== 'error', state === 'error' ? msg || 'error' : undefined);
    }
  }

  /** Idle detection for CLIs without OSC 7501; also feeds startup readiness. */
  private async watchScreen(): Promise<void> {
    if (this.dead) return;
    const screen = await this.screen().catch(() => '');
    if (this.p.backgroundPattern) this.checkBackground(screen);
    if (screen !== this.lastScreen) {
      const blinkOnly = TuiRunner.unblink(screen) === TuiRunner.unblink(this.lastScreen);
      this.lastScreen = screen;
      if (this.scrape && this.turn !== 'idle') this.scrape.feed(TuiRunner.clean(screen).filter((l) => !this.before.has(l)));
      // The dialog was answered (in Telegram or the terminal): a later one is announced again.
      if (this.prompted && !this.p.osc7501 && !this.dialog().test(screen.split('\n').slice(-15).join('\n'))) this.prompted = false;
      // Claude blinks the tool bullet while a permission dialog waits: that is not activity, or the
      // screen would never be quiet and the dialog never reach Telegram.
      if (!blinkOnly) {
        this.lastChange = Date.now();
        return;
      }
    }
    if (this.p.osc7501 || this.turn === 'idle') return;
    if (Date.now() - this.submittedAt < 2500 || Date.now() - this.lastChange < 3000) return;
    if (this.p.busyPattern?.test(screen.split('\n').slice(-12).join('\n'))) return;
    if (this.p.busy?.()) return;
    if (this.dialog().test(screen.split('\n').slice(-15).join('\n'))) {
      if (!this.prompted) {
        this.prompted = true;
        this.ev.prompt?.(t('core.runners.tui.waitingConfirm'));
      }
      return;
    }
    if (this.p.readyPattern && !this.p.readyPattern.test(screen)) return;
    void this.finishTurn(true);
  }

  /** Background work counted in the screen's footer (botmux 「後台子任務運行中」). */
  private checkBackground(screen: string): void {
    const tail = screen.replace(/\s+$/, '').split('\n').slice(-6).join('\n');
    const m = tail.match(this.p.backgroundPattern!);
    const n = m ? Number(m[1]) || 0 : 0;
    if (n === this.lastBackground) return;
    this.lastBackground = n;
    this.ev.background?.(n);
  }

  private dialog(): RegExp {
    return this.p.promptPattern ?? /\b(Do you want|Allow|Approve|Proceed)\b.*\?|\(y\/n\)|\[Y\/n\]/i;
  }

  private async finishTurn(ok: boolean, error?: string): Promise<void> {
    if (this.turn === 'idle') return;
    this.turn = 'idle';
    this.prompted = false;
    if (this.db) {
      await this.collectDb();
    } else if (this.p.transcript) {
      this.locateTranscript();
      await this.drainTranscript();
    } else {
      // Last look for tool results that turned final after the previous poll.
      if (this.scrape) this.scrape.feed(TuiRunner.clean(await this.screen().catch(() => '')).filter((l) => !this.before.has(l)));
      const text = await this.screenSinceAnchor().catch(() => '');
      if (text) {
        this.ev.textBreak();
        this.ev.text(text);
      }
    }
    const u = this.usage?.flush();
    if (u) this.ev.usage?.(u);
    this.ev.turnEnd({ ok, error });
  }

  // ------------------------------------------------------------- output

  /** OpenCode: read the turn's assistant messages from its database (waits briefly for them to finish). */
  private async collectDb(): Promise<void> {
    const db = this.db!;
    if (!this.dbSession) {
      this.dbSession = db.discover(this.startedAt, this.marker);
      if (this.dbSession) this.ev.init(this.dbSession);
    }
    if (!this.dbSession) {
      const text = await this.screenSinceAnchor().catch(() => '');
      if (text) {
        this.ev.textBreak();
        this.ev.text(text);
      }
      return;
    }
    let turn = db.turn(this.dbSession, this.turnSince - 1000);
    for (const deadline = Date.now() + 5000; !turn.done && Date.now() < deadline; ) {
      await sleep(400);
      turn = db.turn(this.dbSession, this.turnSince - 1000);
    }
    if (!turn.items.length) {
      const text = await this.screenSinceAnchor().catch(() => '');
      if (text) {
        this.ev.textBreak();
        this.ev.text(text);
      }
    }
    for (const it of turn.items) {
      if (it.kind === 'text') {
        this.ev.textBreak();
        this.ev.text(it.s);
      } else this.ev.tool(it.s);
    }
    if (turn.usage) this.ev.usage?.(turn.usage);
  }

  private follow(file: string, fromEnd = false, at?: number): void {
    if (this.transcript === file) return;
    this.transcript = file;
    this.tPartial = '';
    this.tOffset = at !== undefined ? at : fromEnd && fs.existsSync(file) ? fs.statSync(file).size : 0;
    this.every(500, () => this.readTranscript());
  }

  /** Transcript read position (complete lines), persisted with the turn for a daemon restart. */
  position(): { transcript?: string; offset: number } {
    return { transcript: this.transcript, offset: Math.max(0, this.tOffset - Buffer.byteLength(this.tPartial)) };
  }

  private locateTranscript(): void {
    if (this.transcript || !this.p.transcript) return;
    const found = this.p.transcript.discover(this.o.cwd, this.startedAt, this.marker);
    if (found) {
      this.follow(found.file);
      this.ev.init(found.sessionId, found.file);
    }
  }

  private readTranscript(): boolean {
    const file = this.transcript;
    if (!file || !fs.existsSync(file) || !this.p.transcript) return false;
    const size = fs.statSync(file).size;
    if (size < this.tOffset) this.tOffset = 0;
    if (size === this.tOffset) return false;
    const fd = fs.openSync(file, 'r');
    const from = Math.max(this.tOffset, size - MAX_READ);
    const buf = Buffer.alloc(size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    fs.closeSync(fd);
    this.tOffset = size;
    const lines = (this.tPartial + buf.toString('utf8')).split('\n');
    this.tPartial = lines.pop() ?? '';
    for (const l of lines) {
      this.usage?.line(l);
      for (const it of this.p.transcript.parse(l)) {
        if (it.kind === 'text') {
          this.ev.textBreak();
          this.ev.text(it.s);
        } else this.ev.tool(it.s);
      }
    }
    return true;
  }

  private async drainTranscript(): Promise<void> {
    const deadline = Date.now() + 5000;
    let quiet = Date.now();
    while (Date.now() < deadline) {
      if (this.readTranscript()) quiet = Date.now();
      else if (Date.now() - quiet > 1000) break;
      await sleep(250);
    }
  }

  /** Visible lines with UI chrome (box drawing, gutters) stripped. */
  /** The screen without blinking status bullets (Claude's ● / ⏺ toggle with a space). */
  static unblink(screen: string): string {
    return screen.replace(/[●⏺]/g, ' ');
  }

  static clean(screen: string): string[] {
    return screen
      .split('\n')
      .map((l) => l.replace(/^[\s│┃▌]+/, '').replace(/[\s│┃]+$/, ''))
      .filter((l) => l && !/^[\s─━╌═│┃╭╮╰╯▀▄█>›❯]*$/.test(l));
  }

  /**
   * Output of the turn for CLIs without a transcript: visible lines that were not on screen
   * before the submit (works for alt-screen TUIs too), minus the echoed input.
   */
  private async screenSinceAnchor(): Promise<string> {
    const now = TuiRunner.clean(await this.screen());
    const sent = new Set(this.sentText.split('\n').map((l) => l.trim()).filter(Boolean));
    const fresh = now.filter((l) => !this.before.has(l) && !sent.has(l.replace(/^[>›❯]\s*/, '').trim()) && !this.scrape?.isChrome(l));
    return fresh.join('\n').trim();
  }

  // ------------------------------------------------------------- input

  async send(text: string): Promise<void> {
    while (!this.ready && !this.dead) await sleep(300);
    if (this.needsPreamble) {
      text = `<tgmux_instructions ${this.marker}>\n${this.o.systemPrompt}\n</tgmux_instructions>\n\n${text}`;
      this.needsPreamble = false;
    } else if ((!this.transcript && this.p.transcript) || (this.db && !this.dbSession)) {
      text = `${text}\n\n(${this.marker})`;
    }
    this.before = new Set(TuiRunner.clean(await this.screen().catch(() => '')));
    this.sentText = text;
    this.scrape?.reset();
    if (this.p.input === 'bracketed') {
      const buf = `tgmux-${this.o.sessionName}`;
      await tmux(['load-buffer', '-b', buf, '-'], text);
      await tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', this.target]);
    } else {
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) await tmux(['send-keys', '-t', this.target, '-l', '--', lines[i]]);
        if (i < lines.length - 1) await tmux(['send-keys', '-t', this.target, this.p.newlineKey ?? 'M-Enter']);
      }
    }
    await sleep(300);
    await tmux(['send-keys', '-t', this.target, 'Enter']);
    this.turn = 'submitted';
    this.submittedAt = this.turnSince = Date.now();
    this.lastChange = Date.now();
    this.resumed = false;
    setTimeout(() => this.locateTranscript(), 3000);
  }

  /** A turn is in flight (a prompt was sent, or a daemon restart found one open): watch for its end. */
  turnStarted(): void {
    if (this.turn !== 'idle') return;
    this.turn = 'submitted';
    this.submittedAt = Date.now();
    // After a restart the database query starts at the turn's original start.
    this.turnSince = this.resumed && this.o.resumeTurnAt ? this.o.resumeTurnAt : this.submittedAt;
    this.lastChange = Date.now();
    const ended = this.endedWhileDown;
    this.endedWhileDown = undefined;
    if (ended) {
      log(`tmux: ${this.o.sessionName} finished its turn while tgmux was down`);
      setTimeout(() => void this.finishTurn(ended.ok, ended.error), 300);
    }
  }

  async interrupt(): Promise<boolean> {
    await tmux(['send-keys', '-t', this.target, 'Escape']).catch(() => {});
    if (this.p.osc7501) return true;
    this.turn = 'idle';
    return false;
  }

  async capture(lines: number): Promise<string> {
    const out = await this.screen();
    return out.replace(/\s+$/, '').split('\n').slice(-lines).join('\n');
  }

  async sendKeys(...keys: string[]): Promise<void> {
    await tmux(['send-keys', '-t', this.target, ...keys]);
  }

  async stop(): Promise<void> {
    this.cleanup();
    await tmux(['kill-session', '-t', `=${this.o.sessionName}`]).catch(() => {});
    fs.rmSync(this.pipeFile, { force: true });
  }

  private onDead(): void {
    if (this.dead) return;
    this.cleanup();
    if (this.turn !== 'idle') this.ev.turnEnd({ ok: false, error: 'CLI exited' });
    this.ev.exit(null, 'tmux session ended');
  }

  private cleanup(): void {
    this.dead = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  alive(): boolean {
    return !this.dead && tmuxHasSession(this.o.sessionName);
  }

  attachCommand(): string {
    return `tmux -L ${TMUX_SOCKET} attach -t ${this.o.sessionName}`;
  }
}

// ------------------------------------------------------------- profiles

/**
 * Extra argv for a TUI agent: its own `options.args`. The global `extraArgs` are Claude flags
 * (e.g. `--model haiku`) and would break other CLIs, so they are not passed here.
 */
function agentArgs(o: RunnerOptions): string[] {
  const a = o.agentOptions.args;
  return Array.isArray(a) ? a.map(String) : [];
}

const AGY_BRAIN = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain');

function agyFile(id: string): string {
  return path.join(AGY_BRAIN, id, '.system_generated', 'logs', 'transcript_full.jsonl');
}

export const agyTranscript: TranscriptBridge = {
  fileFor: agyFile,
  discover(_cwd, since, marker) {
    if (!fs.existsSync(AGY_BRAIN)) return undefined;
    const candidates = fs
      .readdirSync(AGY_BRAIN)
      .map((id) => ({ id, file: agyFile(id) }))
      .filter((c) => fs.existsSync(c.file) && fs.statSync(c.file).mtimeMs >= since - 5000)
      .sort((a, b) => fs.statSync(b.file).mtimeMs - fs.statSync(a.file).mtimeMs);
    for (const c of candidates) {
      if (fs.readFileSync(c.file, 'utf8').includes(marker)) return { file: c.file, sessionId: c.id };
    }
    return undefined;
  },
  parse(line) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return [];
    }
    if (e.source !== 'MODEL' || e.type !== 'PLANNER_RESPONSE') return [];
    const out: TuiItem[] = [];
    let calls: any = e.tool_calls;
    if (typeof calls === 'string') {
      try {
        calls = JSON.parse(calls);
      } catch {
        calls = [];
      }
    }
    for (const c of Array.isArray(calls) ? calls : []) {
      const a = c.args || {};
      out.push({
        kind: 'tool',
        s: summarizeTool(c.name, {
          command: a.CommandLine,
          file_path: a.Path ?? a.TargetFile ?? a.AbsolutePath ?? a.SearchPath ?? a.DirectoryPath,
          query: a.Query ?? a.Pattern,
          url: a.Url,
        }),
      });
    }
    if (e.content) out.push({ kind: 'text', s: String(e.content) });
    return out;
  },
};

/**
 * tgmux commands agy may run without asking (its own approval dialog asks even in `auto` mode).
 * agy rules prefix-match the binary and subcommand: `command(tgmux send)` covers any `tgmux send …`.
 */
export const AGY_ALLOWED = ['command(tgmux send)', 'command(tgmux history)', 'command(tgmux skill)', 'command(tgmux bots)', 'command(tgmux rename)', 'command(tgmux list)', 'command(tgmux peers)', 'command(tgmux ask)'];

/**
 * `agy --settings <json>`: settings for this process only, never saved (agy --help). Only an allow
 * list for tgmux's own commands; nothing is written to ~/.gemini. Left out when the agent's own args
 * already pass --settings (agy takes one), or with agent option `allowTgmux: false`.
 */
export function agySettingsArgs(o: RunnerOptions): string[] {
  if (o.agentOptions.allowTgmux === false || agentArgs(o).some((a) => a === '--settings' || a.startsWith('--settings='))) return [];
  return ['--settings', JSON.stringify({ permissions: { allow: AGY_ALLOWED } })];
}

export function agyProfile(): TuiProfile {
  return {
    argv: (o) => [
      ...o.command,
      ...(o.resumeId ? ['--conversation', o.resumeId] : []),
      ...(o.agentOptions.model ? ['--model', String(o.agentOptions.model)] : []),
      ...(o.agentOptions.mode ? ['--mode', String(o.agentOptions.mode)] : []),
      ...agySettingsArgs(o),
      ...agentArgs(o),
    ],
    env: { AGY_CLI_OSC7501: 'on', AGY_CLI_OSC7501_MESSAGES: 'brief' },
    input: 'plain',
    osc7501: true,
    readyPattern: /\? for shortcuts|esc to cancel|auto · |^>\s*$/m,
    trustPattern: /trust this folder|Do you trust/i,
    preamble: true,
    transcript: agyTranscript,
    usage: () => {
      const u = new AgyUsage();
      return {
        line: (l) => {
          try {
            u.onEntry(JSON.parse(l));
          } catch {}
        },
        flush: () => u.flush(),
      };
    },
  };
}

/** Any other TUI: screen output and idle detection. `readyPattern` from agent options if given. */
export function genericProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...agentArgs(o)],
    input: 'bracketed',
    trustPattern: /trust (this|the) (folder|files|directory)|Do you trust/i,
    preamble: true,
    scrape: (o) => genericScraper(extraPatterns(o.agentOptions)),
  };
}

const opt = (o: RunnerOptions, k: string) => o.agentOptions[k];
const modelArgs = (o: RunnerOptions, flag = '--model') => (opt(o, 'model') ? [flag, String(opt(o, 'model'))] : []);

/** OpenCode TUI: output and usage from its SQLite database when a query engine exists, else the screen. */
export function opencodeProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...(o.resumeId ? ['--session', o.resumeId] : []), ...modelArgs(o, '-m'), ...agentArgs(o)],
    input: 'bracketed',
    readyPattern: /ctrl\+p commands/,
    trustPattern: /trust (this|the) (folder|files|directory)|Do you trust/i,
    preamble: true,
    db: opencodeDbBridge(),
  };
}

const CURSOR_PLACEHOLDER = '(?:Plan, search, build anything|Add a follow-up)';

/** Cursor Agent CLI (`cursor-agent`). Untested here: the local install would not start. */
export function cursorProfile(): TuiProfile {
  return {
    // --trust answers the workspace-trust dialog; --force (opt-in) skips tool approvals.
    argv: (o) => [...o.command, '--trust', ...(opt(o, 'force') ? ['--force'] : []), ...modelArgs(o), ...(o.resumeId ? ['--resume', o.resumeId] : []), ...agentArgs(o)],
    input: 'plain',
    newlineKey: 'C-j',
    readyPattern: new RegExp(`→\\s+${CURSOR_PLACEHOLDER}|^\\s*>\\s+${CURSOR_PLACEHOLDER}`, 'm'),
    busyPattern: /ctrl\+c to stop/i,
    preamble: true,
    scrape: (o) => genericScraper(extraPatterns(o.agentOptions)),
  };
}

/** Kimi Code CLI. Reports turn state over OSC 7501 when PI_PROGRAM_STATUS=1. Untested here (not installed). */
export function kimiProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...(opt(o, 'auto') ? ['--auto'] : []), ...modelArgs(o), ...(o.resumeId ? ['--session', o.resumeId] : []), ...agentArgs(o)],
    env: { PI_PROGRAM_STATUS: '1' },
    input: 'bracketed',
    osc7501: true,
    preamble: true,
  };
}

/** GitHub Copilot CLI (`copilot`). Untested here (not installed). */
export function copilotProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...(opt(o, 'allowAllTools') ? ['--allow-all-tools'] : []), ...modelArgs(o), ...(o.resumeId ? ['--resume', o.resumeId] : []), ...agentArgs(o)],
    input: 'bracketed',
    trustPattern: /Do you trust the files in this folder/i,
    preamble: true,
  };
}

/** Gemini CLI TUI. Untested here (not installed). */
export function geminiProfile(): TuiProfile {
  return {
    argv: (o) => [...o.command, ...modelArgs(o, '-m'), ...(opt(o, 'yolo') ? ['--yolo'] : []), ...agentArgs(o)],
    input: 'bracketed',
    readyPattern: /Type your message/,
    busyPattern: /esc to cancel/i,
    trustPattern: /Do you trust this folder/i,
    preamble: true,
    scrape: (o) => geminiScraper(extraPatterns(o.agentOptions)),
  };
}

const PROFILES: Record<string, () => TuiProfile> = {
  agy: agyProfile,
  generic: genericProfile,
  opencode: opencodeProfile,
  cursor: cursorProfile,
  kimi: kimiProfile,
  copilot: copilotProfile,
  gemini: geminiProfile,
  // ---- integrations (src/runners/profiles-extra.ts): grok, pi, codebuddy, kiro, qwen
  ...EXTRA_PROFILES,
};

/** Profile by name (agent option `profile`); unknown names get the generic profile. */
export function tuiProfile(name: string | undefined): TuiProfile {
  return (PROFILES[name ?? 'generic'] ?? genericProfile)();
}

/** OSC 7501 `blocked` without a message: what the CLI waits for, by kind. */
function blockedText(kind: string | undefined): string {
  if (kind === 'permission') return t('core.runners.tui.blockedPermission');
  if (kind === 'question') return t('core.runners.tui.blockedQuestion');
  return t('core.runners.tui.blockedInput');
}
