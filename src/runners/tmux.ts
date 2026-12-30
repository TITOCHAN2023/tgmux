import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { scrubEnv, tmuxEnvFlags } from '../env.js';
import { paths } from '../config.js';
import { log, warn } from '../log.js';
import { ownTranscript, sandboxArgv } from './sandbox.js';
import { summarizeTool, type Runner, type RunnerEvents, type RunnerOptions } from './types.js';
import { ClaudeTranscriptUsage } from './usage.js';
import { ClaudeBackground } from './background.js';
import { startupDialogKeys } from './startup-dialog.js';

/** How long a forwarded AskUserQuestion may wait for the Telegram answer (seconds, Claude hook timeout). */
export const ASK_HOOK_TIMEOUT_S = 35 * 60;
/** PermissionRequest hook timeout (seconds): above the daemon's wait (PERM_WAIT_MS), so tgmux decides first. */
export const PERM_HOOK_TIMEOUT_S = 16 * 60;

/** Variables of a pane that may stand in tmux's arguments; the rest could be secrets. */
const PLAIN_ENV = new Set(['TGMUX_SESSION', 'TGMUX_TURN_FILE', 'TGMUX_SOCK', 'TGMUX_HOME', 'TGMUX_REPLY_MODE', 'CLAUDE_ENV_FILE', 'PATH']);

/**
 * Every account of the machine can read a process's arguments, and the tmux server keeps those of
 * the client that started it for as long as it runs. So `-e KEY=value` with a login goes into a
 * private file instead, which the pane reads, deletes, and then becomes the CLI.
 */
export function hideEnv(args: string[], dir = path.join(paths.run, 'env')): string[] {
  const sep = args.indexOf('--');
  if (sep < 0 || !/^new-(session|window)$/.test(args[0])) return args;
  const head: string[] = [];
  const lines: string[] = [];
  for (let i = 0; i < sep; i++) {
    const m = args[i] === '-e' ? /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(args[i + 1]) : null;
    if (!m || PLAIN_ENV.has(m[1])) {
      head.push(args[i]);
      if (m) head.push(args[++i]);
      continue;
    }
    lines.push(`export ${m[1]}='${m[2].replace(/'/g, `'\\''`)}'`);
    i++;
  }
  if (!lines.length) return args;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Left behind by panes that never started.
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    if (Date.now() - (fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > 10 * 60_000) fs.rmSync(p, { force: true });
  }
  const file = path.join(dir, randomUUID());
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
  return [...head, '--', '/bin/sh', '-c', '. "$0"; rm -f -- "$0"; exec "$@"', file, ...args.slice(sep + 1)];
}

const pexec = promisify(execFile);
/** tmux server socket (-L). TGMUX_TMUX_SOCKET isolates test daemons from a running one. */
export const TMUX_SOCKET = process.env.TGMUX_TMUX_SOCKET || 'tgmux';

export function tmux(args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // Scrubbed env: if this call starts the tmux server, panes must not inherit secrets.
    const env = scrubEnv(process.env);
    // tmux gives a new pane the *client's* PATH and ignores `-e PATH=…` (seen with tmux 3.5), so
    // tgmux's bin dir would never reach the CLI: run the client with the PATH the pane should get.
    const i = args.findIndex((a, j) => args[j - 1] === '-e' && a.startsWith('PATH='));
    if (i > 0) env.PATH = args[i].slice(5);
    const child = execFile('tmux', ['-L', TMUX_SOCKET, ...hideEnv(args)], { timeout: 10_000, env }, (err, stdout) =>
      err ? reject(err) : resolve(stdout),
    );
    if (input !== undefined) {
      child.stdin?.end(input);
    }
  });
}

export function tmuxHasSession(name: string): boolean {
  return spawnSync('tmux', ['-L', TMUX_SOCKET, 'has-session', '-t', `=${name}`], { env: scrubEnv(process.env) }).status === 0;
}

export interface TmuxRunnerOptions extends RunnerOptions {
  sessionName: string;
  /** Command line (already shell-quoted) that runs `tgmux hook`. */
  hookCommand: string;
  /** Transcript path from an earlier run, for reattaching to a live tmux session. */
  transcriptPath?: string;
  /** Register the PermissionRequest hook (default true). */
  permissionHook?: boolean;
  /**
   * Reattach in the middle of a turn (daemon restart): re-read the transcript from this byte
   * offset (where the turn started) instead of its end, and end the turn even if its Stop hook
   * fired while the daemon was down.
   */
  resumeOffset?: number;
}

/** Transcript entries Claude Code writes after a turn's Stop hooks ran. */
const TURN_END_MARKERS = new Set(['stop_hook_summary', 'turn_duration']);
/** A turn-end marker without a Stop hook call (the hook could not reach the daemon) ends the turn after this. */
const MISSED_STOP_MS = 2500;
/** Most that is read of a transcript at once; a file written by the agent can claim any size. */
export const MAX_READ = 64 * 1024 * 1024;
/** Claude's busy line in the pane ("esc to interrupt"). */
const BUSY_RE = /esc to (?:interrupt|cancel)/i;

/**
 * Runs interactive `claude` inside tmux so a human can `tmux attach` to the real TUI.
 * Input: bracketed paste + Enter. Output: tail Claude's JSONL transcript.
 * Turn boundaries: Claude's own SessionStart / Stop hooks call back into tgmux.
 */
export class TmuxRunner implements Runner {
  readonly persistent = true;
  private ready = false;
  private readyWaiters: Array<() => void> = [];
  private transcript?: string;
  private offset = 0;
  private partial = '';
  private pollTimer?: NodeJS.Timeout;
  private liveTimer?: NodeJS.Timeout;
  private dead = false;
  private usage = new ClaudeTranscriptUsage();
  /** Background agents / shells still running (status card after the main turn). */
  private bg = new ClaudeBackground();
  /** The current turn already ended (Stop hook or turn-end marker); reset by the next prompt. */
  private turnEnded = true;
  private endedByFallback = false;
  private missedStop?: NodeJS.Timeout;
  private idleWatch?: NodeJS.Timeout;

  constructor(private o: TmuxRunnerOptions, private ev: RunnerEvents) {}

  private get target(): string {
    return `=${this.o.sessionName}:`;
  }

  async start(): Promise<void> {
    if (tmuxHasSession(this.o.sessionName)) {
      log(`tmux: reattach ${this.o.sessionName}${this.o.resumeOffset !== undefined ? ` (turn in flight, transcript from ${this.o.resumeOffset})` : ''}`);
      if (this.o.transcriptPath) {
        if (this.o.resumeOffset !== undefined) {
          this.turnEnded = false;
          this.follow(this.o.transcriptPath, false, this.o.resumeOffset);
          this.watchIdle();
        } else this.follow(this.o.transcriptPath, true);
      }
      this.markReady();
    } else {
      await this.spawn();
    }
    this.liveTimer = setInterval(() => {
      if (!tmuxHasSession(this.o.sessionName)) this.onDead();
    }, 5000);
  }

  private async spawn(): Promise<void> {
    const hooks = {
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: `${this.o.hookCommand} session-start` }] }],
        Stop: [{ hooks: [{ type: 'command', command: `${this.o.hookCommand} stop` }] }],
        Notification: [{ hooks: [{ type: 'command', command: `${this.o.hookCommand} notification` }] }],
        // AskUserQuestion goes to Telegram; the hook blocks until the user answers there.
        PreToolUse: [{ matcher: 'AskUserQuestion', hooks: [{ type: 'command', command: `${this.o.hookCommand} ask-claude`, timeout: ASK_HOOK_TIMEOUT_S }] }],
        // Permission dialogs become allow / allow always / deny buttons. When the hook prints nothing
        // (daemon unreachable), Claude shows its dialog and the Notification path above takes over.
        ...(this.o.permissionHook === false ? {} : { PermissionRequest: [{ hooks: [{ type: 'command', command: `${this.o.hookCommand} perm-claude`, timeout: PERM_HOOK_TIMEOUT_S }] }] }),
      },
    };
    const claudeArgs = [
      ...this.o.command,
      '--permission-mode', this.o.permissionMode,
      '--append-system-prompt', this.o.systemPrompt,
      '--allowedTools', 'Bash(tgmux send:*)',
      '--settings', JSON.stringify(hooks),
      ...(this.o.resumeId ? ['--resume', this.o.resumeId] : []),
      ...this.o.extraArgs,
    ];
    const envArgs = tmuxEnvFlags(this.o.env);
    // Run the tmux server itself with the scrubbed env, so panes never inherit secrets.
    await pexec(
      'tmux',
      ['-L', TMUX_SOCKET, ...hideEnv(['new-session', '-d', '-s', this.o.sessionName, '-x', '110', '-y', '45', '-c', this.o.cwd, ...envArgs, '--', ...sandboxArgv(claudeArgs, { ...this.o, tty: true })])],
      { env: this.o.env, timeout: 10_000 },
    );
    log(`tmux: started ${this.o.sessionName} in ${this.o.cwd}`);
    void this.answerStartupPrompts();
  }

  /** Accept the one-time "trust this folder" dialog, which blocks SessionStart. */
  private async answerStartupPrompts(): Promise<void> {
    const until = Date.now() + 30_000;
    while (!this.ready && !this.dead && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 700));
      let screen = '';
      try {
        screen = await tmux(['capture-pane', '-p', '-t', this.target]);
      } catch {
        continue;
      }
      if (/trust (the files in )?this folder|Yes, I trust|Yes, proceed|Bypass Permissions mode[\s\S]*Yes, I accept/i.test(screen)) {
        log(`tmux: accepting startup prompt in ${this.o.sessionName}`);
        for (const key of startupDialogKeys(screen)) await tmux(['send-keys', '-t', this.target, key]).catch(() => {});
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  }

  /** Called by the manager when `tgmux hook <event>` reports in. */
  onHook(event: string, payload: { session_id?: string; transcript_path?: string; message?: string; notification_type?: string }): void {
    if (event === 'notification') {
      this.readNew();
      if (payload.notification_type !== 'idle_prompt') this.ev.prompt?.(payload.message || 'Claude is waiting for input');
      return;
    }
    if (payload.transcript_path && payload.transcript_path !== this.transcript) {
      this.follow(payload.transcript_path, event === 'session-start');
    }
    if (event === 'session-start') {
      if (payload.session_id) this.ev.init(payload.session_id, payload.transcript_path);
      this.markReady();
    } else if (event === 'stop') {
      // The hook is authoritative; skip it only when a fallback already ended this very turn.
      this.readNew();
      if (this.turnEnded && this.endedByFallback) return;
      this.turnEnded = false;
      void this.endTurnOnce(false);
    }
  }

  /** One turnEnd per turn, whether the Stop hook, a transcript marker or the idle pane noticed it first. */
  private endTurnOnce(fallback = true): Promise<void> {
    if (this.turnEnded) return Promise.resolve();
    this.turnEnded = true;
    this.endedByFallback = fallback;
    clearTimeout(this.missedStop);
    this.stopIdleWatch();
    return this.drainThenEnd();
  }

  /**
   * After a restart mid-turn: without transcript markers (older Claude builds) the turn is
   * over when the pane has no busy line and the transcript stays quiet for a while.
   */
  private watchIdle(): void {
    let idleSince = 0;
    let lastOffset = -1;
    const deadline = Date.now() + 6 * 3600_000;
    this.idleWatch = setInterval(() => {
      if (this.turnEnded || this.dead || Date.now() > deadline) return this.stopIdleWatch();
      void tmux(['capture-pane', '-p', '-t', this.target])
        .then((screen) => {
          if (this.turnEnded) return;
          this.readNew();
          const quiet = this.offset === lastOffset;
          lastOffset = this.offset;
          if (BUSY_RE.test(screen) || !quiet) idleSince = 0;
          else if (!idleSince) idleSince = Date.now();
          else if (Date.now() - idleSince >= 5000) {
            log(`tmux: ${this.o.sessionName} is idle; ending the turn that was in flight at restart`);
            void this.endTurnOnce();
          }
        })
        .catch(() => {});
    }, 1500);
  }

  private stopIdleWatch(): void {
    clearInterval(this.idleWatch);
    this.idleWatch = undefined;
  }

  /** Where the transcript has been read up to (complete lines), for resuming a turn after a restart. */
  position(): { transcript?: string; offset: number } {
    return { transcript: this.transcript, offset: Math.max(0, this.offset - Buffer.byteLength(this.partial)) };
  }

  /** The manager sent a prompt: a turn is open until its end is seen. */
  turnStarted(): void {
    this.turnEnded = false;
  }

  /** The Stop hook can fire before the last assistant entry is flushed; wait until the transcript is quiet. */
  private async drainThenEnd(): Promise<void> {
    const deadline = Date.now() + 6000;
    let quietSince = Date.now();
    let last = this.offset;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      this.readNew();
      if (this.offset !== last) {
        last = this.offset;
        quietSince = Date.now();
      } else if (Date.now() - quietSince >= 1200) {
        break;
      }
    }
    const u = this.usage.flush();
    if (u) this.ev.usage?.(u);
    this.ev.turnEnd({ ok: true });
    if (this.bg.count) this.ev.background?.(this.bg.count);
  }

  private markReady(): void {
    this.ready = true;
    for (const w of this.readyWaiters.splice(0)) w();
  }

  private waitReady(ms: number): Promise<void> {
    if (this.ready) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('claude did not become ready in tmux (check `tgmux attach`)')), ms);
      this.readyWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  private follow(file: string, fromEnd: boolean, at?: number): void {
    if (this.o.sandbox && !ownTranscript(file, this.o.cwd)) return warn(`tmux: ${this.o.sessionName} named a transcript that is not its own`);
    this.transcript = file;
    this.partial = '';
    this.offset = at !== undefined ? at : fromEnd && fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (!this.pollTimer) this.pollTimer = setInterval(() => this.readNew(), 400);
  }

  private readNew(): void {
    const file = this.transcript;
    if (!file || !fs.existsSync(file)) return;
    const size = fs.statSync(file).size;
    if (size < this.offset) this.offset = 0; // truncated / rewritten
    if (size === this.offset) return;
    let fd: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | (this.o.sandbox ? fs.constants.O_NOFOLLOW : 0));
    } catch {
      return;
    }
    try {
      const from = Math.max(this.offset, size - MAX_READ);
      const buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
      this.offset = size;
      const text = this.partial + buf.toString('utf8');
      const lines = text.split('\n');
      this.partial = lines.pop() ?? '';
      for (const l of lines) this.onEntry(l);
    } finally {
      fs.closeSync(fd);
    }
  }

  private onEntry(line: string): void {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    if (e.isSidechain) return;
    // Background work changed: report it (the card shows it once the main turn is over).
    if (this.bg.observe(e)) this.ev.background?.(this.bg.count);
    // `/rename` (bare: Claude picks the name) is recorded as a custom-title entry.
    if (e.type === 'custom-title' && typeof e.customTitle === 'string' && e.customTitle.trim()) {
      this.ev.title?.(e.customTitle.trim().slice(0, 64));
      return;
    }
    if (e.type === 'system' && TURN_END_MARKERS.has(e.subtype)) {
      // Normally the Stop hook got here first. If it could not reach the daemon, end the turn anyway.
      if (!this.turnEnded && !this.missedStop) {
        this.missedStop = setTimeout(() => {
          this.missedStop = undefined;
          if (!this.turnEnded) log(`tmux: ${this.o.sessionName} turn ended without a Stop hook call`);
          void this.endTurnOnce();
        }, MISSED_STOP_MS);
      }
      return;
    }
    if (e.type === 'user') {
      // A new prompt (typed in Telegram or straight into the TUI) opens a turn.
      if (typeof e.message?.content === 'string' || (Array.isArray(e.message?.content) && e.message.content.some((b: any) => b?.type === 'text'))) this.turnEnded = false;
      for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (b?.type === 'tool_result') this.ev.toolResult?.(b.tool_use_id, !b.is_error);
      }
      return;
    }
    if (e.type !== 'assistant') return;
    this.usage.onEntry(e);
    for (const b of e.message?.content || []) {
      if (b.type === 'text' && b.text) {
        this.ev.textBreak();
        this.ev.text(b.text);
      } else if (b.type === 'thinking' && b.thinking) {
        this.ev.thinking?.(b.thinking);
      } else if (b.type === 'tool_use') {
        this.ev.tool(summarizeTool(b.name, b.input), b.id);
      }
    }
  }

  async send(text: string): Promise<void> {
    await this.waitReady(60_000);
    const buf = `tgmux-${this.o.sessionName}`;
    await tmux(['load-buffer', '-b', buf, '-'], text);
    await tmux(['paste-buffer', '-p', '-d', '-b', buf, '-t', this.target]);
    await new Promise((r) => setTimeout(r, 300));
    await tmux(['send-keys', '-t', this.target, 'Enter']);
  }

  /** Claude Code's `/rename <title>` slash command (botmux buildSessionRenameCommand). Only when idle. */
  async setName(name: string): Promise<boolean> {
    if (!this.ready || this.dead) return false;
    const title = name.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 64);
    if (!title) return false;
    await this.send(`/rename ${title}`);
    return true;
  }

  /** Bare `/rename`: Claude names the session from the conversation (verified on 2.1.346). Only when idle. */
  async renameSelf(): Promise<boolean> {
    if (!this.ready || this.dead) return false;
    await this.send('/rename');
    return true;
  }

  async capture(lines: number): Promise<string> {
    const out = await tmux(['capture-pane', '-p', '-t', this.target]);
    return out.replace(/\s+$/, '').split('\n').slice(-lines).join('\n');
  }

  async sendKeys(...keys: string[]): Promise<void> {
    await tmux(['send-keys', '-t', this.target, ...keys]);
  }

  async interrupt(): Promise<boolean> {
    await tmux(['send-keys', '-t', this.target, 'Escape']).catch((e) => warn('tmux interrupt', e.message));
    return false;
  }

  async stop(): Promise<void> {
    this.cleanup();
    await tmux(['kill-session', '-t', `=${this.o.sessionName}`]).catch(() => {});
  }

  private onDead(): void {
    if (this.dead) return;
    this.cleanup();
    this.ev.exit(null, 'tmux session ended');
  }

  private cleanup(): void {
    this.dead = true;
    clearInterval(this.pollTimer);
    clearInterval(this.liveTimer);
    clearTimeout(this.missedStop);
    this.stopIdleWatch();
    this.pollTimer = this.liveTimer = undefined;
  }

  alive(): boolean {
    return !this.dead && tmuxHasSession(this.o.sessionName);
  }

  attachCommand(): string {
    return `tmux -L ${TMUX_SOCKET} attach -t ${this.o.sessionName}`;
  }
}
