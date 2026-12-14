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
  /** Stream mode: Claude asks whether it may run a tool. Answer with Runner.answerPermission. */
  permission?(req: { id: string; tool: string; summary: string }): void;
  /** Tmux mode: the TUI is waiting on a prompt (Notification hook). */
  prompt?(message: string): void;
}

export interface Runner {
  readonly kind: 'stream' | 'tmux';
  start(): Promise<void>;
  send(text: string): Promise<void>;
  /** Stop the current turn; session stays. Returns true if the runner will emit turnEnd itself. */
  interrupt(): Promise<boolean>;
  stop(): Promise<void>;
  alive(): boolean;
  answerPermission?(id: string, allow: boolean): void;
  /** Tmux mode: last lines of the screen, and raw key presses. */
  capture?(lines: number): Promise<string>;
  sendKeys?(...keys: string[]): Promise<void>;
  /** Shell command to attach a terminal, if supported. */
  attachCommand?(): string;
}

export interface RunnerOptions {
  claudeBin: string;
  cwd: string;
  permissionMode: string;
  extraArgs: string[];
  resumeId?: string;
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
