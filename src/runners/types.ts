export interface TurnEnd {
  ok: boolean;
  error?: string;
  costUsd?: number;
}

/** Token usage reported by the CLI for one turn (deltas, not cumulative). Omit fields the CLI does not report. */
export interface UsageDelta {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number;
  /** Latest context-window measurement, if the CLI reports one. */
  contextUsed?: number;
  contextWindow?: number;
  model?: string;
}

/** A question the agent asks the user (AskUserQuestion, Codex request_user_input, agy ask_question). */
export interface AskRequest {
  id: string;
  questions: {
    question: string;
    header?: string;
    options: { label: string; description?: string }[];
    multiSelect?: boolean;
    /** Free-text answer allowed. */
    allowOther?: boolean;
  }[];
}

export interface RunnerEvents {
  /** Claude reported its session id (and transcript path, tmux mode). */
  init(cliSessionId: string, transcriptPath?: string): void;
  /** Streaming text. */
  text(delta: string): void;
  /** A new assistant text block starts. */
  textBreak(): void;
  /** A tool call; `id` (tool_use id) lets toolResult mark it. */
  tool(summary: string, id?: string): void;
  /** A tool call finished (✓/✗ in the timeline). Without id: the oldest open one. */
  toolResult?(id: string | undefined, ok: boolean): void;
  /** Thinking / reasoning text (shown as a snippet unless /cot off). */
  thinking?(delta: string): void;
  turnEnd(info: TurnEnd): void;
  exit(code: number | null, detail?: string): void;
  /** The agent asks whether it may run a tool. Answer with Runner.answerPermission(id, optionId). */
  permission?(req: PermissionRequest): void;
  /** Tmux mode: the TUI is waiting on a prompt (Notification hook). */
  prompt?(message: string): void;
  /** Usage for the turn that just ended (or so far). */
  usage?(u: UsageDelta): void;
  /** The agent asks the user a question; answer with Runner.answerAsk. */
  ask?(req: AskRequest): void;
  /** The CLI named its own session (Claude bare `/rename` -> transcript `custom-title`). */
  title?(name: string): void;
  /**
   * Background work the agent started is still running (Claude background agents / shells, Codex
   * collab agents). Reported when the count changes; while the main turn is over and n > 0 the card
   * shows "main turn ended · background subtasks running (n)".
   */
  background?(n: number): void;
  /** A one-off notice for the chat (botmux worker `user_notify`), already localized. */
  notice?(message: string): void;
}

export interface PermissionRequest {
  id: string;
  title: string;
  options: { id: string; label: string }[];
}

export interface Runner {
  /**
   * The routing rules stay in the CLI's context for the whole session (system prompt, or sent again
   * after a compaction): messages do not repeat them (send mode's lean envelope).
   */
  readonly keepsRules?: boolean;
  /** True once after the CLI compacted its context: the next message introduces the chat again. */
  takeCompacted?(): boolean;
  /** The agent's last text of the running turn from the CLI's own transcript; undefined = not known. */
  lastText?(): string | undefined;
  /** Whether the process survives a daemon restart (tmux) or must be resumed (everything else). */
  readonly persistent: boolean;
  start(): Promise<void>;
  send(text: string): Promise<void>;
  /** Stop the current turn; session stays. Returns true if the runner will emit turnEnd itself. */
  interrupt(): Promise<boolean>;
  stop(): Promise<void>;
  alive(): boolean;
  answerPermission?(id: string, optionId: string): void;
  /** answers[i] = chosen labels (or free text) for questions[i]; undefined = user dismissed. */
  answerAsk?(id: string, answers: string[][] | undefined): void;
  /** Tmux mode: last lines of the screen, and raw key presses. */
  capture?(lines: number): Promise<string>;
  sendKeys?(...keys: string[]): Promise<void>;
  /** The CLI finished starting and sits at an empty prompt (undefined = unknown). */
  atPrompt?(): boolean;
  /** Shell command to attach a terminal, if supported. */
  attachCommand?(): string;
  /** Set the CLI's own session/thread name (/rename). Resolves false when the CLI cannot do it now. */
  setName?(name: string): Promise<boolean>;
  /** A prompt was just sent: a turn is open (tmux runners track turn ends). */
  turnStarted?(): void;
  /** Transcript read position, persisted so a turn in flight survives a daemon restart (Claude tmux). */
  position?(): { transcript?: string; offset: number };
  /** setName works during a turn (protocol call), instead of typing into a busy TUI. */
  readonly setNameWhileBusy?: boolean;
  /** Ask the CLI to pick a session name itself (Claude: bare `/rename`); the result arrives as `title`. */
  renameSelf?(): Promise<boolean>;
}

import type { SandboxOptions } from './sandbox.js';

export interface RunnerOptions {
  /** Executable + leading args, e.g. ["claude"] or ["agy", "acp"]. */
  command: string[];
  cwd: string;
  permissionMode: string;
  extraArgs: string[];
  /** Agent-native session/thread id to resume. */
  resumeId?: string;
  /** Agent-native thread id to fork into a new thread when there is no resumeId (Codex `thread/fork`; /fork). */
  forkFrom?: string;
  /** Agent-specific knobs from config (e.g. codex sandbox / approvalPolicy). */
  agentOptions: Record<string, unknown>;
  systemPrompt: string;
  env: NodeJS.ProcessEnv;
  /**
   * A turn that started at this time (ms) was in flight when the daemon stopped: pick it up again
   * (Codex replays the turn's items from the thread; TUIs keep watching the screen).
   */
  resumeTurnAt?: number;
  /** Run the CLI inside a bubblewrap file sandbox (see sandbox.ts). */
  sandbox?: boolean | SandboxOptions;
}

/** One-line description of a tool call, e.g. "Bash: ls -la". */
export function summarizeTool(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const pick =
    i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? '';
  const arg = typeof pick === 'string' ? pick : JSON.stringify(pick);
  return `🔧 ${name}${arg ? ': ' + arg.split('\n')[0].slice(0, 160) : ''}`;
}
