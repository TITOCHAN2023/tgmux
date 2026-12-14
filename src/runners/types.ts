export interface TurnEnd {
  ok: boolean;
  error?: string;
  costUsd?: number;
}

export interface RunnerEvents {
  /** Claude reported its session id (and transcript path, tmux mode). */
  init(cliSessionId: string, transcriptPath?: string): void;
  /** Streaming text. */
  text(delta: string): void;
  /** A new assistant text block starts. */
  textBreak(): void;
  tool(summary: string): void;
  turnEnd(info: TurnEnd): void;
  exit(code: number | null, detail?: string): void;
  /** The agent asks whether it may run a tool. Answer with Runner.answerPermission(id, optionId). */
  permission?(req: PermissionRequest): void;
  /** Tmux mode: the TUI is waiting on a prompt (Notification hook). */
  prompt?(message: string): void;
}

export interface PermissionRequest {
  id: string;
  title: string;
  options: { id: string; label: string }[];
}

export interface Runner {
  /** Whether the process survives a daemon restart (tmux) or must be resumed (everything else). */
  readonly persistent: boolean;
  start(): Promise<void>;
  send(text: string): Promise<void>;
  /** Stop the current turn; session stays. Returns true if the runner will emit turnEnd itself. */
  interrupt(): Promise<boolean>;
  stop(): Promise<void>;
  alive(): boolean;
  answerPermission?(id: string, optionId: string): void;
  /** Tmux mode: last lines of the screen, and raw key presses. */
  capture?(lines: number): Promise<string>;
  sendKeys?(...keys: string[]): Promise<void>;
  /** Shell command to attach a terminal, if supported. */
  attachCommand?(): string;
}

export interface RunnerOptions {
  /** Executable + leading args, e.g. ["claude"] or ["agy", "acp"]. */
  command: string[];
  cwd: string;
  permissionMode: string;
  extraArgs: string[];
  /** Agent-native session/thread id to resume. */
  resumeId?: string;
  /** Agent-specific knobs from config (e.g. codex sandbox / approvalPolicy). */
  agentOptions: Record<string, unknown>;
  systemPrompt: string;
  env: NodeJS.ProcessEnv;
}

/** One-line description of a tool call, e.g. "Bash: ls -la". */
export function summarizeTool(name: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const pick =
    i.command ?? i.file_path ?? i.path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? i.prompt ?? '';
  const arg = typeof pick === 'string' ? pick : JSON.stringify(pick);
  return `🔧 ${name}${arg ? ': ' + arg.split('\n')[0].slice(0, 160) : ''}`;
}
