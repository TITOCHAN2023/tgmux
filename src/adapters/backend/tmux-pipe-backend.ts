// Ported from botmux (MIT), src/adapters/backend/tmux-pipe-backend.ts (partial). See THIRD_PARTY_NOTICES.md.
//
// botmux's default tmux backend: the CLI runs in a detached tmux session; `pipe-pane -O` copies every
// byte the pane writes into a FIFO the worker reads (the idle detector and the OSC 7501 parser see the
// raw stream), and input goes in with `send-keys` / `load-buffer` + `paste-buffer`. Kept here: the FIFO
// reader, the input methods the adapters call through PtyHandle (sendText with the trailing-`;` fix,
// sendSpecialKeys, sendLines, pasteText, sendUnbracketedText, submitUnbracketedText, sendBracketedPaste,
// submitBracketedPaste, the dead-pane paste guard) and screen capture. Not ported: adopt / pinned-pane
// witnesses, server-scrub, remain-on-exit corpses, the lifecycle prober (tgmux polls has-session), and the
// pane-launch file (tgmux launches with argv, like its other tmux runners).
import * as fs from 'node:fs';
import * as net from 'node:net';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { scrubEnv, tmuxEnvFlags } from '../../env.js';
import { tmux, tmuxHasSession, TMUX_SOCKET } from '../../runners/tmux.js';
import { sandboxArgv } from '../../runners/sandbox.js';
import type { RunnerOptions } from '../../runners/types.js';
import type { PtyHandle } from '../cli/types.js';

/** tmux's single-command cap (botmux pane-launch.ts TMUX_COMMAND_MAX_BYTES). */
export const TMUX_COMMAND_MAX_BYTES = 16_364;
export const TMUX_INPUT_BATCH_MAX_BYTES = TMUX_COMMAND_MAX_BYTES;
export const TMUX_LITERAL_CHUNK_MAX_BYTES = 1024;
const PASTE_REFUSED_DEAD_PANE = 'tgmux-paste-refused-dead-pane';

/** Bytes tmux packs for `argv` (botmux pane-launch.ts). */
export function tmuxCommandBytes(argv: readonly string[]): number {
  let total = 0;
  for (const arg of argv) total += Buffer.byteLength(arg, 'utf8') + 1;
  return total;
}

/** tmux argv for typing `text` literally (see botmux: a trailing `;` is a tmux command separator, so it
 *  goes as `send-keys -H 3b`). tgmux requires tmux >= 3.0. */
export function literalSendKeysArgs(target: string, text: string): string[] {
  const body = text.replace(/;+$/, '');
  const semicolons = text.length - body.length;
  if (semicolons === 0) return ['send-keys', '-t', target, '-l', '--', text];
  const hex = ['send-keys', '-t', target, '-H', ...Array.from({ length: semicolons }, () => '3b')];
  return body ? ['send-keys', '-t', target, '-l', '--', body, ';', ...hex] : hex;
}

/** Split `text` into runs of at most `maxBytes` UTF-8 bytes without cutting a code point (botmux). */
export function splitLiteralTextChunks(text: string, maxBytes = TMUX_LITERAL_CHUNK_MAX_BYTES): string[] {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    if (Buffer.byteLength(rest, 'utf8') <= maxBytes) {
      chunks.push(rest);
      break;
    }
    let cutChars = 0;
    let cutBytes = 0;
    for (const char of rest) {
      const bytes = Buffer.byteLength(char, 'utf8');
      if (cutBytes + bytes > maxBytes) break;
      cutChars += char.length;
      cutBytes += bytes;
    }
    let end = cutChars;
    while (end > 0 && rest[end - 1] === ';') end -= 1;
    if (end === 0) end = cutChars;
    chunks.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return chunks;
}

/** Pack commands into batches whose packed argv stays within `maxBytes` (botmux). */
export function batchTmuxInputCommands(
  commands: readonly (readonly string[])[],
  sizeOf: (batch: readonly (readonly string[])[]) => number,
  maxBytes = TMUX_INPUT_BATCH_MAX_BYTES,
): (readonly string[])[][] {
  const batches: (readonly string[])[][] = [];
  let current: (readonly string[])[] = [];
  for (const command of commands) {
    if (current.length > 0 && sizeOf([...current, command]) > maxBytes) {
      batches.push(current);
      current = [];
    }
    current.push(command);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

function tmuxQuote(s: string): string {
  return `"${s.replace(/[\\"$~]/g, '\\$&')}"`;
}

export interface TmuxSpawnOpts {
  cwd: string;
  env: NodeJS.ProcessEnv;
  cols: number;
  rows: number;
  /** tgmux bubblewrap sandbox (src/runners/sandbox.ts). */
  sandbox?: RunnerOptions['sandbox'];
  /** Extra `-e` assignments for the pane (on top of tgmux's own list). */
  injectEnv?: Record<string, string>;
}

export class TmuxPipeBackend implements PtyHandle {
  readonly paneTarget: string;
  claudeJsonlPath?: string;
  cliPid?: number;
  expectedCodexSessionId?: string;
  cliCwd?: string;
  private readonly fifoPath = join(tmpdir(), `tgmux-pipe-${process.pid}-${randomBytes(6).toString('hex')}.fifo`);
  private fifoFd: number | null = null;
  private readStream?: net.Socket;
  private readonly decoder = new StringDecoder('utf8');
  private dataCbs: Array<(data: string) => void> = [];
  private exitCbs: Array<(code: number | null, signal: string | null) => void> = [];
  private exited = false;
  private liveTimer?: NodeJS.Timeout;
  lastInjectedCancelAt?: number;

  constructor(readonly sessionName: string) {
    this.paneTarget = `=${sessionName}:`;
  }

  static hasSession(name: string): boolean {
    return tmuxHasSession(name);
  }

  /** Create the detached session running `bin args` (tgmux: argv launch, scrubbed tmux client env). */
  async spawn(bin: string, args: string[], opts: TmuxSpawnOpts): Promise<void> {
    const argv = sandboxArgv([bin, ...args], { cwd: opts.cwd, env: opts.env, sandbox: opts.sandbox, tty: true });
    await tmux([
      'new-session', '-d', '-s', this.sessionName, '-x', String(opts.cols), '-y', String(opts.rows), '-c', opts.cwd,
      ...tmuxEnvFlags(opts.env, opts.injectEnv ?? {}),
      '--', ...argv,
    ]);
    // A wide history so screenshots / scrollback have the conversation.
    await tmux(['set-option', '-t', `=${this.sessionName}`, 'history-limit', '50000']).catch(() => {});
    this.attachPipe();
  }

  /** Attach to an existing session (daemon restart): only the pipe is set up again. */
  reattach(): void {
    this.attachPipe();
  }

  private tmuxSync(args: string[], opts: { input?: string; capture?: boolean; timeout?: number } = {}): string {
    const out = execFileSync('tmux', ['-L', TMUX_SOCKET, ...args], {
      input: opts.input,
      encoding: 'utf8',
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', opts.capture ? 'pipe' : 'ignore', 'ignore'],
      timeout: opts.timeout ?? 5000,
      env: scrubEnv(process.env),
    });
    return typeof out === 'string' ? out : '';
  }

  /**
   * FIFO + `pipe-pane -O` (botmux steps 1-3). The read end is opened O_RDWR so it never sees EOF.
   * tgmux: read through a libuv pipe handle (net.Socket), not botmux's fs.createReadStream: that
   * parks one threadpool thread in read() per FIFO, which is fine in botmux's one-worker-per-session
   * processes but would starve tgmux's single daemon (4 threads) after four sessions.
   */
  private attachPipe(): void {
    try {
      execFileSync('mkfifo', [this.fifoPath]);
    } catch (e: any) {
      throw new Error(`could not create tmux FIFO ${this.fifoPath}: ${e?.message ?? e}`);
    }
    const fd = fs.openSync(this.fifoPath, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
    this.fifoFd = fd;
    this.readStream = new net.Socket({ fd, readable: true, writable: false });
    this.readStream.on('data', (chunk: Buffer | string) => {
      const data = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
      for (const cb of this.dataCbs) {
        try {
          cb(data);
        } catch {
          /* a listener crash must not kill the stream */
        }
      }
    });
    this.readStream.on('error', () => {});
    const q = `'${this.fifoPath.replace(/'/g, `'\\''`)}'`;
    this.tmuxSync(['pipe-pane', '-O', '-t', this.paneTarget, `cat > ${q}`]);
    this.liveTimer = setInterval(() => {
      if (!this.exited && !tmuxHasSession(this.sessionName)) this.fireExit(null, null);
    }, 1000);
    this.liveTimer.unref?.();
  }

  private fireExit(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.closePipe();
    for (const cb of this.exitCbs) {
      try {
        cb(code, signal);
      } catch {}
    }
  }

  private closePipe(): void {
    clearInterval(this.liveTimer);
    try {
      this.readStream?.destroy();
    } catch {}
    this.fifoFd = null;
    try {
      fs.unlinkSync(this.fifoPath);
    } catch {}
  }

  onData(cb: (data: string) => void): void {
    this.dataCbs.push(cb);
  }

  onExit(cb: (code: number | null, signal: string | null) => void): void {
    this.exitCbs.push(cb);
  }

  isAlive(): boolean {
    return !this.exited;
  }

  /** Stop observing without touching the session (daemon shutdown: the CLI keeps running). */
  detach(): void {
    try {
      this.tmuxSync(['pipe-pane', '-t', this.paneTarget]);
    } catch {}
    this.exitCbs = [];
    this.exited = true;
    this.closePipe();
  }

  /** Kill the session. */
  kill(): void {
    try {
      this.tmuxSync(['kill-session', '-t', `=${this.sessionName}`]);
    } catch {}
    this.fireExit(null, 'SIGHUP');
  }

  /** A tmux write that never throws (botmux guardedSend): false when it failed. */
  private guardedSend(run: () => void): boolean {
    if (this.exited) return false;
    try {
      run();
      return true;
    } catch {
      if (!tmuxHasSession(this.sessionName)) this.fireExit(null, null);
      return false;
    }
  }

  write(data: string): boolean {
    return this.sendText(data);
  }

  sendText(text: string): boolean {
    return this.guardedSend(() => this.tmuxSync(literalSendKeysArgs(this.paneTarget, text)));
  }

  sendSpecialKeys(...keys: string[]): boolean {
    if (keys.includes('C-c')) this.lastInjectedCancelAt = Date.now();
    return this.guardedSend(() => this.tmuxSync(['send-keys', '-t', this.paneTarget, ...keys]));
  }

  sendLines(lines: string[], softNewlineKey: string): boolean {
    if (this.exited || lines.length === 0) return false;
    const commands: string[][] = [];
    for (const [index, line] of lines.entries()) {
      if (index > 0) commands.push(['send-keys', '-t', this.paneTarget, softNewlineKey]);
      if (line.length > 0) {
        for (const chunk of splitLiteralTextChunks(line)) {
          const args = literalSendKeysArgs(this.paneTarget, chunk);
          const sep = args.indexOf(';');
          commands.push(...(sep < 0 ? [args] : [args.slice(0, sep), args.slice(sep + 1)]));
        }
      }
    }
    if (commands.length === 0) return true;
    if (commands.some((c) => c.some((a) => a.includes('\0')))) return false;
    const size = (b: readonly (readonly string[])[]) => tmuxCommandBytes(b.flatMap((c, i) => (i > 0 ? [';', ...c] : [...c])));
    for (const batch of batchTmuxInputCommands(commands, size)) {
      const argv = batch.flatMap((c, i) => (i > 0 ? [';', ...c] : [...c]));
      if (!this.guardedSend(() => this.tmuxSync(argv))) return false;
    }
    return true;
  }

  pasteText(text: string): boolean {
    return this.pasteBuffer(text, false);
  }

  sendUnbracketedText(text: string): boolean {
    return this.pasteBuffer(text, false, true);
  }

  submitUnbracketedText(text: string, submitKey: string): boolean {
    if (text.length > 0 && !this.sendUnbracketedText(text)) return false;
    return this.sendSpecialKeys(submitKey);
  }

  sendBracketedPaste(text: string): boolean {
    return this.pasteBuffer(text, true);
  }

  /** Framed paste, then Enter as its own write (botmux: crossterm needs a fresh readiness edge). */
  submitBracketedPaste(text: string): boolean {
    if (!this.sendBracketedPaste(text)) return false;
    return this.guardedSend(() => this.tmuxSync(['send-keys', '-t', this.paneTarget, '-l', '--', '\r']));
  }

  private pasteBuffer(text: string, framed: boolean, unbracketed = false): boolean {
    const bufferName = `tgmux-${randomBytes(8).toString('hex')}`;
    return this.guardedSend(() => {
      if (framed && text.length === 0) {
        this.tmuxSync(['send-keys', '-t', this.paneTarget, '-l', '--', '\x1b[200~\x1b[201~']);
        return;
      }
      let loaded = false;
      try {
        this.tmuxSync(['load-buffer', '-b', bufferName, '-'], { input: text });
        loaded = true;
        const guardedPaste = [
          'if-shell', '-F', '-t', this.paneTarget, '#{pane_dead}',
          `display-message -p ${PASTE_REFUSED_DEAD_PANE}`,
          ['paste-buffer', '-b', bufferName, '-t', this.paneTarget, '-d', framed || unbracketed ? '-r' : '-p'].map(tmuxQuote).join(' '),
        ];
        const commands = framed
          ? ['send-keys', '-t', this.paneTarget, '-l', '--', '\x1b[200~', ';', ...guardedPaste, ';', 'send-keys', '-t', this.paneTarget, '-l', '--', '\x1b[201~']
          : guardedPaste;
        const printed = this.tmuxSync(commands, { capture: true });
        if (printed.split('\n').some((l) => l.trim() === PASTE_REFUSED_DEAD_PANE)) throw new Error('pane is dead; paste refused');
        loaded = false;
      } finally {
        if (loaded) {
          try {
            this.tmuxSync(['delete-buffer', '-b', bufferName], { timeout: 1000 });
          } catch {}
        }
      }
    });
  }

  /** Whole pane including scrollback, rendered text (no ANSI). */
  captureCurrentScreen(): string {
    if (this.exited) return '';
    try {
      return this.tmuxSync(['capture-pane', '-p', '-J', '-t', this.paneTarget, '-S', '-', '-E', '-'], { capture: true, timeout: 2000 });
    } catch {
      return '';
    }
  }

  /** Visible screen only. */
  captureViewport(): string {
    if (this.exited) return '';
    try {
      return this.tmuxSync(['capture-pane', '-p', '-t', this.paneTarget], { capture: true, timeout: 2000 });
    } catch {
      return '';
    }
  }

  captureViewportAsync(): Promise<string> {
    if (this.exited) return Promise.resolve('');
    return tmux(['capture-pane', '-p', '-t', this.paneTarget]).catch(() => '');
  }

  captureInputState(): { viewport: string; cursor: { x: number; y: number } } | null {
    if (this.exited) return null;
    try {
      const pos = this.tmuxSync(['display-message', '-p', '-t', this.paneTarget, '#{cursor_x} #{cursor_y}'], { capture: true, timeout: 2000 }).trim().split(' ');
      return { viewport: this.captureViewport(), cursor: { x: Number(pos[0]) || 0, y: Number(pos[1]) || 0 } };
    } catch {
      return null;
    }
  }

  /** PID of the process running in the pane. */
  getChildPid(): number | null {
    try {
      const pid = Number(this.tmuxSync(['display-message', '-p', '-t', this.paneTarget, '#{pane_pid}'], { capture: true, timeout: 2000 }).trim());
      return Number.isFinite(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }
}
