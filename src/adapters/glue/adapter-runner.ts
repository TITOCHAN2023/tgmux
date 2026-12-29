/**
 * tgmux glue: runs a botmux CliAdapter (src/adapters/cli/) as a tgmux `Runner`.
 *
 * This is the part of botmux's worker.ts (a 64k-line process per session) that drives the CLI,
 * cut down to what a tgmux session needs; everything that talks to the CLI is botmux's own code:
 *
 *  - launch: `adapter.buildArgs()` (flags, process-scoped `--settings`, system prompt, plugin dir),
 *    `adapter.spawnEnv`, per-agent `env` (botmux per-bot `env`, sanitized by core/per-bot-env.ts),
 *    the global hooks of `adapter.hookInstall` (hook-installer.ts), botmux's tmux backend
 *    (backend/tmux-pipe-backend.ts: FIFO + pipe-pane output, send-keys / paste-buffer input);
 *  - startup: botmux's trust-dialog auto-accept (Enter once, 400 ms later), the SessionStart
 *    `session-ready` gate (when the hook is installed), the startup-blocker notices
 *    (core/cli-startup-blocker.ts: login / update / terms / API key / permission mode, never answered);
 *  - input: `adapter.writeInput()` (bracketed paste or chunked typing, submit key, transcript
 *    confirmation with Enter retries, `recheck`);
 *  - turn end: botmux's IdleDetector fed the raw pane bytes through the OSC 7501 framing parser,
 *    with botmux's busy-marker deferral (`busyPattern` on the viewport holds the idle);
 *  - interrupt: `adapter.interruptKey`; rename: `buildSessionRenameCommand` / `sessionAutoRenameCommand`;
 *  - usage: the statusline snapshot `tgmux statusline` writes (services/statusline-*.ts).
 *
 * tgmux keeps its own reply path (`tgmux send`, routing prompt, per-session skills), CoT side channel
 * (src/sendmode/cot.ts) and Telegram rendering. Screen dialogs (a permission menu with no hook) are
 * reported as `prompt` like tgmux's other tmux runners.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { createCliAdapterSync } from '../cli/registry.js';
import type { CliAdapter, CliId } from '../cli/types.js';
import { withTgmuxSystemPrompt } from '../cli/shared-hints.js';
import { claudeJsonlPathForSession, DEFAULT_CLAUDE_DATA_DIR, resolveShadowedStatusLine } from '../cli/claude-code.js';
import { TmuxPipeBackend } from '../backend/tmux-pipe-backend.js';
import { IdleDetector, stripAnsiScreenText } from '../utils/idle-detector.js';
import { ProgramStatusFramingStream } from '../utils/program-status-parser.js';
import { busyProbeRegion } from '../utils/busy-probe.js';
import { detectCliStartupBlocker, startupBlockerKey } from '../core/cli-startup-blocker.js';
import { StructuredBridge } from './structured-bridge.js';
import { cliMajorVersion, findCliLeafPid, probeCliVersion } from './cli-pid.js';
import { applyAdapterSpawnEnv, programStatusEnabledForLaunch } from '../core/program-status-gate.js';
import { codexReasoningEffortDroppedNotice, isCodexReasoningEffort, resolveCodexLaunchReasoningEffort } from '../services/codex-reasoning-effort.js';
import { loadCodexServiceTierCatalog } from '../services/codex-service-tier-catalog.js';
import { sanitizePerBotEnv } from '../core/per-bot-env.js';
import { hasInstalledSessionReadyHook, installHook } from '../hook-installer.js';
import { hookCommandFor } from '../hook-command.js';
import { readStatuslineSnapshot } from '../services/statusline-snapshot.js';
import { archiveZcodeSessionMarker } from '../services/zcode-session.js';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import { lookupCliDisplayName } from '../cli/display-names.js';
import { tmuxHasSession, TMUX_SOCKET } from '../../runners/tmux.js';
import type { Runner, RunnerEvents, RunnerOptions, TurnEnd, UsageDelta } from '../../runners/types.js';
import { claudeCot, opencodeCot, type CotChannel } from '../../sendmode/cot.js';
import { CLAUDE_ALLOWED, CLAUDE_BACKGROUND, CLAUDE_PROMPT } from '../../sendmode/runners.js';
import { t } from '../../i18n/index.js';
import { paths } from '../../config.js';
import { log, warn } from '../../log.js';

export interface AdapterRunnerOptions extends RunnerOptions {
  sessionName: string;
  /** botmux CLI id (`claude-code`, …). */
  cli: string;
  /** tgmux session id (statusline snapshot key; the pane's TGMUX_SESSION). */
  sessionKey?: string;
  /** `--plugin-dir` with tgmux's skills. */
  pluginDir?: string;
  /** Read the CoT side channel (bot option `cotEnabled`, default true). */
  cot?: boolean;
  /** Per-agent `env` (botmux per-bot `env`). */
  agentEnv?: Record<string, unknown>;
  /** Install the CLI's global hooks (default true). */
  installHooks?: boolean;
}

/** botmux worker.ts TRUST_DIALOG_PATTERN. */
const TRUST_DIALOG_PATTERN = /Yes, I trust this folder|Yes, continue|Trust and continue/;
/** tgmux: the selection marker sits on a declining option ("No, exit", "No, quit"). */
const TRUST_DECLINE_SELECTED = /^[ \t│]*[❯›>][ \t]*(?:\d+[.)][ \t]*)?No\b/m;
/** tgmux: the accepting option is the line right under the selected "No". */
const TRUST_YES_BELOW = /^[ \t│]*[❯›>][ \t]*(?:\d+[.)][ \t]*)?No\b[^\n]*\n[ \t│]*(?:\d+[.)][ \t]*)?Yes, I trust this folder[ \t]*$/m;
/** botmux worker.ts READY_SIGNAL_TIMEOUT_MS. */
const READY_SIGNAL_TIMEOUT_MS = Number(process.env.TGMUX_TEST_READY_SIGNAL_TIMEOUT_MS) || 45_000;
/** botmux worker IDLE_PROBE_INTERVAL_MS (busy-marker re-probe). */
const IDLE_PROBE_INTERVAL_MS = 1000;
const STARTUP_POLL_MS = 300;
/** Adapters whose launch flags or input path read `cliVersion` (botmux buildArgs). */
const VERSIONED_CLIS = new Set(['antigravity', 'opencode', 'opencode2']);
/**
 * CLIs whose messages need no repeated reminder: Claude has the rules in its system prompt; Codex and
 * Antigravity record compactions, so the rules are sent again after one.
 */
const KEEPS_RULES = new Set(['claude-code', 'codex', 'antigravity']);
/** The CLI's own commands that start an empty conversation in the same process. */
/** Launched with the session id tgmux picked (`--session-id`, `--set-session`, `--session`): the id is known from the start. */
const PINS_SESSION_ID = new Set(['claude-code', 'seed', 'relay', 'genius', 'coco', 'mtr', 'codem', 'ebsd', 'grok']);
const CLEARS_CONTEXT = /^\/(?:clear|new|reset)(?:\s|$)/;
const SLASH_COMMAND = /^\/[\w:-]+(?:\s|$)/;
const TRANSCRIPT_TERMINAL_GRACE_MS = 30_000;
/** botmux worker SUBMIT_DEFERRED_RECHECK_MS. */
const SUBMIT_DEFERRED_RECHECK_MS = Number(process.env.TGMUX_TEST_SUBMIT_DEFERRED_RECHECK_MS) || 20_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** tgmux-side screen knowledge per CLI: dialogs to forward as `prompt`, background-work footer. */
const SCREEN_HINTS: Partial<Record<string, { dialog?: RegExp; background?: RegExp; allowedTools?: string[] }>> = {
  'claude-code': { dialog: CLAUDE_PROMPT, background: CLAUDE_BACKGROUND, allowedTools: CLAUDE_ALLOWED },
  // Codex approval overlays (without --dangerously-bypass-approvals-and-sandbox).
  codex: { dialog: /Would you like to (?:run|make|apply)|Allow command\?|Press enter to confirm or esc to cancel/ },
};
const DEFAULT_DIALOG = /\b(Do you want|Allow|Approve|Proceed)\b.*\?|\(y\/n\)|\[Y\/n\]/i;

export class AdapterRunner implements Runner {
  readonly persistent = true;
  readonly keepsRules: boolean;
  readonly adapter: CliAdapter;
  private backend: TmuxPipeBackend;
  private detector: IdleDetector;
  private framing = new ProgramStatusFramingStream();
  private ready = false;
  private dead = false;
  private turn: 'idle' | 'open' = 'idle';
  private submittedAt = 0;
  private cliSessionId?: string;
  private trustHandled = false;
  private sessionReadySeen = false;
  private expectReadyHook = false;
  private spawnedAt = 0;
  /** The model in use was reported (usage of a turn, or the status line). */
  private modelSeen = false;
  private lastDataAt = 0;
  private needsPreamble = false;
  private compacted = false;
  private reportedBlockers = new Set<string>();
  private prompted = false;
  private lastScreen = '';
  private dialogSince = 0;
  private lastBackground = 0;
  private timers: NodeJS.Timeout[] = [];
  private busyProbe?: NodeJS.Timeout;
  private cot?: CotChannel;
  private bridge?: StructuredBridge;
  private idleSince = 0;
  private cliPidResolved = false;
  /** botmux programStatusEnabledForLaunch: OSC 7501 reports are trusted on this launch. */
  private programStatus = true;
  private readonly cliName: string;

  constructor(private o: AdapterRunnerOptions, private ev: RunnerEvents) {
    const bin = o.command[0];
    // OpenCode 2 also installs itself as `opencode`; its flags and database are those of the opencode2 adapter.
    const cli = o.cli === 'opencode' && (cliMajorVersion(bin) ?? 1) >= 2 ? 'opencode2' : o.cli;
    this.adapter = createCliAdapterSync(cli as CliId, bin);
    this.keepsRules = KEEPS_RULES.has(this.adapter.id);
    this.cliName = lookupCliDisplayName(o.cli) ?? o.cli;
    this.backend = new TmuxPipeBackend(o.sessionName);
    this.detector = new IdleDetector(this.adapter, () => this.backend.captureViewport());
  }

  private get hints() {
    return SCREEN_HINTS[this.adapter.id] ?? {};
  }

  // ------------------------------------------------------------- launch

  async start(): Promise<void> {
    this.backend.onData((d) => this.onData(d));
    this.backend.onExit(() => this.onDead());
    const reattached = tmuxHasSession(this.o.sessionName);
    if (reattached) {
      log(`adapter: reattach ${this.o.sessionName} (${this.adapter.id})`);
      this.cliSessionId = this.o.resumeId;
      this.pinTranscript();
      // The ZCode adapter learns its receipt id from buildArgs, which a reattach does not run.
      if (this.adapter.id === 'zcode') this.adapter.buildArgs({ sessionId: this.zcodeSession(true), resume: false } as Parameters<CliAdapter['buildArgs']>[0]);
      this.backend.reattach();
      this.ready = true;
      this.detector.adoptPromptReady();
    } else {
      await this.spawn();
    }
    this.startCot();
    this.startBridge(reattached);
    this.every(1000, () => this.watchScreen());
    this.every(1000, () => this.watchModel());
  }

  /** botmux structured bridge (adapter `bridgeSpec`): CoT, native session id, transcript turn terminal, usage. */
  private startBridge(reattached: boolean): void {
    const spec = this.adapter.bridgeSpec;
    if (!spec || this.adapter.claudeDataDir) return; // the Claude family is read by startCot()
    this.bridge = new StructuredBridge({
      spec,
      cli: this.adapter.id,
      onLateUsage: (u) => this.ev.usage?.(u),
      cwd: this.o.cwd,
      baselineExisting: reattached || !!this.o.resumeId || !!this.o.forkFrom,
      sessionId: () => this.cliSessionId,
      pid: () => this.cliPid(),
      events: this.o.cot === false ? {} : { thinking: (d) => this.ev.thinking?.(d), tool: (s, id) => this.ev.tool(s, id), toolResult: (id, ok) => this.ev.toolResult?.(id, ok) },
      onSessionId: (sid) => {
        if (sid === this.cliSessionId) return;
        this.cliSessionId = sid;
        this.ev.init(sid);
      },
      onCompacted: () => this.contextLost(),
      onTerminal: (term) => {
        if (this.turn !== 'open') return;
        if (term.status === 'failed') this.finishTurn({ ok: false, error: term.error || 'failed' });
        else this.finishTurn({ ok: true });
      },
    });
    this.bridge.start();
  }

  private async spawn(): Promise<void> {
    const a = this.adapter;
    if (this.o.installHooks !== false && a.hookInstall) {
      // botmux installs the CLI's hooks globally (idempotent); see docs/guide/agents.md.
      installHook(a.id, a.hookInstall, hookCommandFor(a.id));
    }
    this.expectReadyHook = !!a.injectsReadyHook && !!a.hookInstall && hasInstalledSessionReadyHook(a.hookInstall);
    const extra = [...this.o.extraArgs];
    // Claude forks with --resume <parent> --fork-session; other CLIs get the parent as forkFrom.
    const forkSession = extra.includes('--fork-session') || (!this.o.resumeId && !!this.o.forkFrom);
    const passArgs = extra.filter((x) => x !== '--fork-session');
    const resumeFrom = this.o.resumeId ?? this.o.forkFrom;
    const resume = !!resumeFrom;
    const sessionId = resume ? resumeFrom! : crypto.randomUUID();
    const disableCliBypass = this.o.permissionMode !== 'bypassPermissions';
    const agentEnv = sanitizePerBotEnv(this.o.agentEnv ?? {});
    const settingsFilePath = path.join(paths.run, `${this.o.sessionName}.claude-settings.json`);
    // botmux probes `<cli> --version` once: bracketed paste, OSC 7501 and flag support depend on it.
    // Only adapters whose behaviour depends on it (a version-gated OSC 7501, version-gated flags).
    const cliVersion = a.programStatusMinVersion || VERSIONED_CLIS.has(a.id) ? await probeCliVersion(a.resolvedBin) : undefined;
    this.programStatus = programStatusEnabledForLaunch(a, { cliVersion, env: { ...this.o.env, ...agentEnv } as Record<string, string> });
    const model = typeof this.o.agentOptions?.model === 'string' ? this.o.agentOptions.model : undefined;
    const effort = await this.launchEffort(model);
    const zcodeSession = a.id === 'zcode' ? this.zcodeSession(resume) : undefined;
    const args = withTgmuxSystemPrompt(this.o.systemPrompt, () =>
      a.buildArgs({
        sessionId,
        resume,
        resumeSessionId: resume ? resumeFrom : undefined,
        forkSession,
        workingDir: this.o.cwd,
        disableCliBypass,
        skillPluginDir: this.o.pluginDir,
        settingsEnv: Object.keys(agentEnv).length ? agentEnv : undefined,
        settingsFilePath,
        model,
        cliVersion,
        reasoningEffort: effort,
        // botmux defaults: Codex hook-trust bypass ON (with the approval bypass), low-quota model nudge hidden.
        bypassHookTrust: true,
        hideRateLimitModelNudge: true,
        // Codex does not hand its env to shell commands by default: `tgmux send` needs the session.
        shellSubprocessEnv: { TGMUX_SESSION: this.o.env.TGMUX_SESSION, TGMUX_SOCK: this.o.env.TGMUX_SOCK, TGMUX_HOME: this.o.env.TGMUX_HOME, ...(zcodeSession ? { TGMUX_ZCODE_SESSION: zcodeSession } : {}) },
        onResumeTarget: (sid: string) => {
          this.backend.expectedCodexSessionId = sid;
        },
      } as Parameters<CliAdapter['buildArgs']>[0]),
    );
    // tgmux: without bypass, keep tgmux's configured permission mode and let its own commands through.
    if (disableCliBypass && this.hints.allowedTools) args.push('--permission-mode', this.o.permissionMode, '--allowedTools', ...this.hints.allowedTools);
    args.push(...passArgs);
    if (PINS_SESSION_ID.has(a.id)) {
      // Claude takes the id tgmux picks (--session-id); a fork gets its id from SessionStart.
      if (!forkSession) this.cliSessionId = sessionId;
    } else {
      // Other CLIs mint their own id: only a plain resume knows it up front; the bridge learns the rest.
      this.cliSessionId = resume && !forkSession ? sessionId : undefined;
    }
    this.pinTranscript(sessionId);
    this.needsPreamble = !a.injectsSessionContext && !resume;
    // botmux applyAdapterSpawnEnv: Antigravity's OSC 7501 variables only when the protocol is on for this launch.
    const childEnv: NodeJS.ProcessEnv = {};
    applyAdapterSpawnEnv(childEnv, a, { programStatusEnabled: this.programStatus, botEnv: agentEnv });
    const inject: Record<string, string> = { ...agentEnv, ...(childEnv as Record<string, string>) };
    if (a.id === 'claude-code') {
      // botmux: the process-scoped statusLine shadows the user's; `tgmux statusline` forwards to it.
      const shadowed = resolveShadowedStatusLine({ workingDir: this.o.cwd, userSettingsPath: `${DEFAULT_CLAUDE_DATA_DIR}/settings.json` });
      if (shadowed.command) inject.TGMUX_STATUSLINE_CHAIN = shadowed.command;
    }
    if (zcodeSession) inject.TGMUX_ZCODE_SESSION = zcodeSession;
    this.spawnedAt = Date.now();
    await this.backend.spawn(a.resolvedBin, args, { cwd: this.o.cwd, env: this.o.env, cols: 200, rows: 50, sandbox: this.o.sandbox, injectEnv: inject });
    this.backend.cliCwd = this.o.cwd;
    const pid = this.backend.getChildPid();
    if (pid) this.backend.cliPid = pid;
    log(`adapter: started ${this.o.sessionName}: ${a.id} ${resume ? `--resume ${sessionId}` : sessionId}`);
    if (this.cliSessionId) this.ev.init(this.cliSessionId);
    void this.waitStartup();
  }

  /**
   * ZCode's lifecycle hook files its native session id and submit receipts under this id: one per tgmux
   * session, so a reattach finds them. A fresh conversation puts the previous one's records aside.
   */
  private zcodeSession(resume: boolean): string {
    const h = crypto.createHash('sha256').update(this.o.sessionName).digest('hex');
    const id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
    if (!resume) archiveZcodeSessionMarker(id, { reason: 'new-conversation' });
    return id;
  }

  /**
   * botmux worker resolveCodexLaunchReasoningEffort: a reasoning level the model does not support is
   * dropped for this launch (the saved setting stays) and the chat is told why.
   */
  private async launchEffort(model: string | undefined): Promise<string | undefined> {
    const raw = this.o.agentOptions?.reasoningEffort;
    if (typeof raw !== 'string' || !raw) return undefined;
    if (!isCodexReasoningEffort(raw)) return raw;
    const env = { ...process.env, ...this.o.env, ...(this.adapter.spawnEnv ?? {}) };
    const decision = await resolveCodexLaunchReasoningEffort({
      cliId: this.adapter.id,
      model,
      effort: raw,
      loadCatalog: this.adapter.id === 'codex' ? () => loadCodexServiceTierCatalog({ cliBin: this.adapter.resolvedBin, env }) : null,
    });
    if (decision.dropped) {
      log(`adapter: ${this.o.sessionName} reasoning effort ${decision.dropped.effort} not supported by model=${model?.trim() || '(CLI default)'}; launching without it`);
      this.ev.notice?.(codexReasoningEffortDroppedNotice(model, decision.dropped));
    }
    return decision.effort;
  }

  /** botmux: the Claude bridge watches `<data>/projects/<cwd>/<sid>.jsonl` (worker.ts claudeJsonlPath). */
  private pinTranscript(sid = this.cliSessionId): void {
    if (!sid || !this.adapter.claudeDataDir) return;
    this.backend.claudeJsonlPath = claudeJsonlPathForSession(sid, this.o.cwd, this.adapter.claudeDataDir);
  }

  /** CoT side channel for CLIs whose bridge does not carry it: Claude's transcript, OpenCode's database. */
  /** Where claudeCot looks: a Claude Code fork (seed, relay, genius) keeps its transcripts in its own data dir. */
  private transcriptEnv(): NodeJS.ProcessEnv {
    const dir = this.adapter.claudeDataDir;
    return dir && this.adapter.id !== 'claude-code' ? { ...this.o.env, CLAUDE_CONFIG_DIR: dir } : this.o.env;
  }

  private startCot(): void {
    const factory = this.adapter.claudeDataDir ? claudeCot : this.adapter.id === 'opencode' || this.adapter.id === 'opencode2' ? opencodeCot : undefined;
    if (this.o.cot === false || !factory) return;
    try {
      this.cot = factory(
        { cwd: this.o.cwd, env: this.transcriptEnv(), sessionId: this.cliSessionId ?? this.o.resumeId, currentId: () => this.cliSessionId, marker: `tgmux:${this.o.sessionName}`, startedAt: this.spawnedAt || Date.now() },
        { thinking: (d) => this.ev.thinking?.(d), tool: (s, id) => this.ev.tool(s, id), toolResult: (id, ok) => this.ev.toolResult?.(id, ok) },
      );
    } catch (e: any) {
      warn('cot side channel', e?.message);
    }
  }

  private every(ms: number, fn: () => void): void {
    const tm = setInterval(fn, ms);
    tm.unref?.();
    this.timers.push(tm);
  }

  // ------------------------------------------------------------- output stream

  private onData(data: string): void {
    this.lastDataAt = Date.now();
    for (const part of this.framing.feed(data)) {
      if (part.type === 'probe') {
        // botmux: answer the program-status probe with the OSC 7501 handshake.
        this.backend.write('\x1b]7501;?\x1b\\');
      } else if (part.type === 'status') {
        if (!this.programStatus) continue;
        const ev = this.adapter.normalizeProgramStatusEvent ? this.adapter.normalizeProgramStatusEvent(part.event as any) : part.event;
        if (ev) this.detector.observeProgramStatus(ev as any);
      } else {
        this.detector.feed(part.text);
        if (!this.trustHandled && !this.ready) this.checkTrust(part.text);
      }
    }
  }

  /** botmux worker: trust dialog → Enter once per spawn, 400 ms later. */
  private checkTrust(text: string): void {
    const stripped = text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
    if (!TRUST_DIALOG_PATTERN.test(stripped)) return;
    this.trustHandled = true;
    log(`adapter: ${this.o.sessionName}: trust dialog detected, auto-accepting`);
    setTimeout(() => {
      if (this.dead) return;
      // tgmux: Claude Code 2.1.347 pre-selects "No, exit", so a bare Enter (botmux) quits the CLI.
      // The folder-only dialog is still accepted as botmux intends: move to "Yes" first. The
      // repository-wide variant ("trust this folder and its repository", e.g. when the home folder
      // is a git repository) is left to the user; the folder-trust startup blocker reports it.
      const screen = stripAnsiScreenText(this.backend.captureViewport());
      if (TRUST_DECLINE_SELECTED.test(screen)) {
        if (/Yes, I trust this folder and its repository/.test(screen) || !TRUST_YES_BELOW.test(screen)) {
          warn(`adapter: ${this.o.sessionName}: trust dialog covers a whole repository; not answering it`);
          return;
        }
        this.detector.resetReadyEvidence();
        this.backend.sendSpecialKeys('Down', 'Enter');
        return;
      }
      this.detector.resetReadyEvidence();
      this.backend.sendSpecialKeys('Enter');
    }, 400);
  }

  /** Startup: wait for the ready hook (when installed) and a quiet composer; 45 s fallback. */
  private async waitStartup(): Promise<void> {
    const deadline = this.spawnedAt + READY_SIGNAL_TIMEOUT_MS;
    while (!this.ready && !this.dead && Date.now() < deadline) {
      await sleep(STARTUP_POLL_MS);
      const screen = stripAnsiScreenText(this.backend.captureViewport());
      if (!this.trustHandled && TRUST_DIALOG_PATTERN.test(screen)) {
        this.checkTrust(screen);
        continue;
      }
      if (this.expectReadyHook && !this.sessionReadySeen) continue;
      const composer = !this.adapter.readyPattern || this.adapter.readyPattern.test(screen);
      if (composer && Date.now() - this.lastDataAt > 800 && !detectCliStartupBlocker(screen)) this.markReady();
    }
    if (!this.ready && !this.dead) {
      warn(`adapter: ${this.o.sessionName} not ready after ${Math.round(READY_SIGNAL_TIMEOUT_MS / 1000)}s; sending anyway`);
      this.markReady();
    }
  }

  private markReady(): void {
    if (this.ready) return;
    this.ready = true;
    this.detector.seedReadyEvidence(true);
  }

  /** While a message waits for startup: tell the chat once per blocker (botmux startup_blocked notices). */
  private reportBlocker(): void {
    const b = detectCliStartupBlocker(this.backend.captureViewport());
    if (!b) return;
    const key = startupBlockerKey(b);
    if (this.reportedBlockers.has(key)) return;
    this.reportedBlockers.add(key);
    if (b.kind === 'first_run') {
      // One-time setup the user finishes in a terminal: a plain notice quoting the screen, no answer buttons.
      this.ev.notice?.(t('adapters.blocked.first_run', { cli: this.cliName, bin: this.adapter.resolvedBin, screen: b.excerpt ?? '' }));
      return;
    }
    this.ev.prompt?.(t(`adapters.blocked.${b.kind}` as any, { cli: this.cliName, folder: b.folder ?? t('adapters.blocked.folderUnknown') }));
  }

  // ------------------------------------------------------------- turns

  async send(text: string): Promise<void> {
    while (!this.ready && !this.dead) {
      if (Date.now() - this.spawnedAt > 3000) this.reportBlocker();
      await sleep(STARTUP_POLL_MS);
    }
    if (this.dead) throw new Error('CLI exited');
    if (this.needsPreamble && !SLASH_COMMAND.test(text)) {
      text = `<tgmux_instructions tgmux:${this.o.sessionName}>\n${this.o.systemPrompt}\n</tgmux_instructions>\n\n${text}`;
      this.needsPreamble = false;
    }
    try {
      this.cot?.turnStart();
      this.bridge?.turnStart();
    } catch {}
    this.openTurn();
    this.cliPid();
    const res = await this.adapter.writeInput(this.backend, text);
    if (CLEARS_CONTEXT.test(text)) this.contextLost();
    if (!res) return;
    if (res.cliSessionId && res.cliSessionId !== this.cliSessionId) {
      this.cliSessionId = res.cliSessionId;
      this.ev.init(res.cliSessionId, this.backend.claudeJsonlPath);
    }
    if (res.submitted) return;
    if (res.failureReason) {
      this.finishTurn({ ok: false, error: t('adapters.submitFailed', { cli: this.cliName, reason: res.failureReason }) });
      return;
    }
    // botmux (queued-activation-receipts): an unconfirmed submit is rechecked every
    // SUBMIT_DEFERRED_RECHECK_MS while its turn is current. It is never replayed and the
    // user is not interrupted; the turn's own idle/turn-end settles it.
    const recheck = res.recheck;
    if (!recheck) return;
    const turnAt = this.submittedAt;
    const poll = async (): Promise<void> => {
      if (this.dead || this.turn !== 'open' || this.submittedAt !== turnAt) return;
      let ok: unknown = false;
      try {
        ok = await recheck();
      } catch {}
      if (typeof ok === 'object' && ok ? (ok as { submitted: boolean }).submitted : ok === true) return;
      if (this.dead || this.turn !== 'open' || this.submittedAt !== turnAt) return;
      log(`adapter: ${this.o.sessionName} submit not yet confirmed in the transcript`);
      setTimeout(() => void poll(), SUBMIT_DEFERRED_RECHECK_MS).unref?.();
    };
    setTimeout(() => void poll(), SUBMIT_DEFERRED_RECHECK_MS).unref?.();
  }

  /** The conversation was compacted or cleared: repeat the rules (unless they are in the system prompt) and introduce the chat again. */
  private contextLost(): void {
    if (!this.keepsRules) return;
    this.compacted = true;
    if (!this.adapter.injectsSessionContext) this.needsPreamble = true;
  }

  takeCompacted(): boolean {
    const was = this.compacted;
    this.compacted = false;
    return was;
  }

  lastText(): string | undefined {
    return this.bridge?.lastText ?? this.cot?.lastText?.();
  }

  private openTurn(): void {
    this.turn = 'open';
    this.idleSince = 0;
    this.submittedAt = Date.now();
    this.prompted = false;
    this.detector.reset({ inputCycle: true });
    this.detector.onIdle(() => this.onIdle());
  }

  /** A turn is in flight (a prompt was sent, or a daemon restart found one open). */
  turnStarted(): void {
    // Before the CLI is ready the prompt has not been written yet: send() opens the turn once it is.
    // Opening it here would let the idle detector end a turn the CLI never received.
    if (this.turn === 'open' || !this.ready) return;
    this.openTurn();
  }

  /** botmux deferPromptReadyWhileBusy: a busy marker on the viewport holds the idle edge. */
  private onIdle(): void {
    if (this.turn !== 'open' || this.dead) return;
    if (this.awaitTranscriptTerminal()) return;
    if (this.viewportBusy()) {
      this.detector.reset();
      this.scheduleBusyProbe();
      return;
    }
    this.finishTurn({ ok: true });
  }

  /**
   * botmux reliableTurnTerminal + programStatusYieldsToTranscriptTerminal: once the transcript is
   * found, its terminal record ends the turn, not the idle screen. The bridge is read once more first;
   * after TRANSCRIPT_TERMINAL_GRACE_MS of idle without a terminal record, the idle screen wins.
   */
  private awaitTranscriptTerminal(): boolean {
    if (!this.bridge || !this.adapter.reliableTurnTerminal) return false;
    this.bridge.poll(true);
    if (this.turn !== 'open') return true;
    if (!this.bridge.located) return false;
    if (!this.idleSince) this.idleSince = Date.now();
    if (Date.now() - this.idleSince > TRANSCRIPT_TERMINAL_GRACE_MS) return false;
    clearTimeout(this.busyProbe);
    this.busyProbe = setTimeout(() => this.onIdle(), IDLE_PROBE_INTERVAL_MS);
    return true;
  }

  /** The real CLI process under the pane (botmux findLaunchedCliPid); the pane pid until found. */
  private cliPid(): number | undefined {
    if (!this.cliPidResolved) {
      const pane = this.backend.getChildPid();
      const leaf = pane ? findCliLeafPid(pane, this.adapter.resolvedBin) : undefined;
      if (leaf) {
        this.backend.cliPid = leaf;
        this.cliPidResolved = true;
      } else if (pane) this.backend.cliPid = pane;
    }
    return this.backend.cliPid;
  }

  private viewportBusy(): boolean {
    const p = this.adapter.busyPattern;
    if (!p) return false;
    const screen = this.backend.captureViewport();
    return !!screen && p.test(busyProbeRegion(screen, this.adapter.id));
  }

  private scheduleBusyProbe(): void {
    clearTimeout(this.busyProbe);
    this.busyProbe = setTimeout(() => {
      if (this.turn !== 'open' || this.dead) return;
      if (this.viewportBusy()) return this.scheduleBusyProbe();
      if (this.awaitTranscriptTerminal()) return;
      if (Date.now() - this.lastDataAt > 1500) this.finishTurn({ ok: true });
      else this.scheduleBusyProbe();
    }, IDLE_PROBE_INTERVAL_MS);
  }

  private finishTurn(info: TurnEnd): void {
    if (this.turn !== 'open') return;
    this.turn = 'idle';
    this.prompted = false;
    clearTimeout(this.busyProbe);
    let usage: UsageDelta | undefined;
    try {
      this.cot?.drain();
      usage = this.cot?.flushUsage?.();
      const bu = this.bridge?.turnEnd();
      if (bu) usage = { ...(usage ?? {}), ...bu };
    } catch (e: any) {
      warn('cot side channel', e?.message);
    }
    const sl = this.statusline();
    if (sl) usage = { ...sl, ...(usage ?? {}), ...(sl.contextUsed !== undefined ? { contextUsed: sl.contextUsed } : {}), ...(sl.contextWindow !== undefined ? { contextWindow: sl.contextWindow } : {}) };
    if (usage?.model) this.modelSeen = true;
    if (usage) this.ev.usage?.(usage);
    log(`adapter: ${this.o.sessionName} turn end after ${Math.round((Date.now() - this.submittedAt) / 1000)}s${info.ok ? '' : ` (${info.error})`}${usage?.model ? ` model ${usage.model}` : ''}`);
    this.ev.turnEnd(info);
  }

  /**
   * The model as soon as the CLI's status line or transcript names it, so that the first card of a
   * session shows it too.
   */
  private watchModel(): void {
    if (this.modelSeen || this.dead) return;
    const model = this.statusline()?.model ?? this.bridge?.currentModel ?? this.cot?.model?.();
    if (!model) return;
    this.modelSeen = true;
    this.ev.usage?.({ model });
  }

  /** Context-window numbers and model from the statusline snapshot (Claude, Antigravity). */
  private statusline(): UsageDelta | undefined {
    if (!this.o.sessionKey) return undefined;
    const snap = readStatuslineSnapshot(resolveBotmuxDataDir({ env: this.o.env }), this.o.sessionKey, { notBefore: this.spawnedAt || undefined });
    if (!snap) return undefined;
    const out: UsageDelta = {};
    if (snap.model) out.model = snap.model;
    if (snap.contextUsedTokens !== undefined) out.contextUsed = snap.contextUsedTokens;
    if (snap.contextWindowTokens !== undefined) out.contextWindow = snap.contextWindowTokens;
    return Object.keys(out).length ? out : undefined;
  }

  /** Screen poll: dialogs waiting on the user (→ prompt) and the background-work footer. */
  private watchScreen(): void {
    if (this.dead || !this.ready) return;
    const screen = stripAnsiScreenText(this.backend.captureViewport());
    const tail = screen.replace(/\s+$/, '').split('\n');
    if (this.hints.background) {
      const m = tail.slice(-6).join('\n').match(this.hints.background);
      const n = m ? Number(m[1]) || 0 : 0;
      if (n !== this.lastBackground) {
        this.lastBackground = n;
        this.ev.background?.(n);
      }
    }
    if (this.turn !== 'open') return;
    // A quick answer may repaint too little for the idle detector: the CLI's own end record counts.
    const ended = this.cot?.ended?.();
    if (ended) return this.finishTurn(ended.error ? { ok: false, error: ended.error } : { ok: true });
    const bottom = tail.slice(-15).join('\n');
    const dialog = (this.hints.dialog ?? DEFAULT_DIALOG).test(bottom);
    if (!dialog) {
      this.dialogSince = 0;
      this.prompted = false;
      this.lastScreen = screen;
      return;
    }
    if (!this.dialogSince) this.dialogSince = Date.now();
    this.lastScreen = screen;
    if (!this.prompted && Date.now() - this.dialogSince >= 1500 && Date.now() - this.submittedAt > 2500) {
      this.prompted = true;
      this.ev.prompt?.(t('core.runners.tui.waitingConfirm'));
    }
  }

  async interrupt(): Promise<boolean> {
    this.backend.sendSpecialKeys(this.adapter.interruptKey === 'esc' ? 'Escape' : 'C-c');
    // The caller ends the turn (like tgmux's other screen runners).
    this.turn = 'idle';
    clearTimeout(this.busyProbe);
    return false;
  }

  // ------------------------------------------------------------- hooks (tgmux hook clients → IPC)

  onHook(event: string, payload: Record<string, unknown> = {}): void {
    if (event === 'session-ready') {
      this.sessionReadySeen = true;
      const sid = typeof payload.session_id === 'string' ? payload.session_id : undefined;
      if (sid && sid !== this.cliSessionId) {
        this.cliSessionId = sid;
        this.pinTranscript(sid);
        this.ev.init(sid, this.backend.claudeJsonlPath);
      }
      return;
    }
    if (event === 'compaction') return this.contextLost();
    if (event === 'stop-failure') {
      const msg = typeof payload.last_assistant_message === 'string' ? payload.last_assistant_message : typeof payload.error === 'string' ? payload.error : 'error';
      this.finishTurn({ ok: false, error: msg });
    }
  }

  // ------------------------------------------------------------- misc

  async setName(name: string): Promise<boolean> {
    const cmd = this.adapter.buildSessionRenameCommand?.(name);
    if (!cmd || this.turn === 'open' || !this.ready) return false;
    return this.typeCommand(cmd);
  }

  async renameSelf(): Promise<boolean> {
    const cmd = this.adapter.sessionAutoRenameCommand;
    if (!cmd || this.turn === 'open' || !this.ready) return false;
    return this.typeCommand(cmd);
  }

  private async typeCommand(cmd: string): Promise<boolean> {
    if (!this.backend.sendText(cmd)) return false;
    await sleep(300);
    return this.backend.sendSpecialKeys('Enter');
  }

  atPrompt(): boolean {
    return this.ready && !this.dead && this.turn !== 'open';
  }

  async capture(lines: number): Promise<string> {
    const out = await this.backend.captureViewportAsync();
    return out.replace(/\s+$/, '').split('\n').slice(-lines).join('\n');
  }

  async sendKeys(...keys: string[]): Promise<void> {
    this.backend.sendSpecialKeys(...keys);
  }

  async stop(): Promise<void> {
    this.cleanup();
    this.backend.kill();
  }

  private onDead(): void {
    if (this.dead) return;
    this.cleanup();
    if (this.turn === 'open') this.ev.turnEnd({ ok: false, error: 'CLI exited' });
    this.turn = 'idle';
    this.ev.exit(null, 'tmux session ended');
  }

  private cleanup(): void {
    this.dead = true;
    for (const tm of this.timers) clearInterval(tm);
    this.timers = [];
    clearTimeout(this.busyProbe);
    try {
      this.cot?.stop();
    } catch {}
    this.cot = undefined;
    this.bridge?.stop();
    this.detector.dispose();
  }

  alive(): boolean {
    return !this.dead && this.backend.isAlive();
  }

  attachCommand(): string {
    return `tmux -L ${TMUX_SOCKET} attach -t ${this.o.sessionName}`;
  }
}
