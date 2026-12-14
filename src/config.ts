import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** How tgmux drives an agent CLI. */
export type Driver =
  | 'claude-tmux' // interactive Claude Code in tmux (hooks + transcript)
  | 'codex-tmux' // codex app-server + `codex --remote` TUI in tmux
  | 'tui' // any TUI in tmux (profile: agy | generic)
  | 'claude-stream' // headless: claude -p stream-json
  | 'codex-app' // headless: codex app-server over stdio
  | 'acp'; // headless: Agent Client Protocol over stdio

export interface AgentSpec {
  driver: Driver;
  /** Executable plus leading args. */
  command: string[];
  /** Driver-specific options (e.g. codex sandbox/approvalPolicy, model). */
  options?: Record<string, unknown>;
  description?: string;
}

export const BUILTIN_AGENTS: Record<string, AgentSpec> = {
  // tmux: the real TUI runs in tmux; `/attach` gives the command to watch or type into it.
  claude: { driver: 'claude-tmux', command: ['claude'], description: 'Claude Code（tmux TUI）' },
  codex: { driver: 'codex-tmux', command: ['codex'], description: 'OpenAI Codex（app-server + tmux TUI）' },
  agy: { driver: 'tui', command: ['agy'], options: { profile: 'agy' }, description: 'Antigravity（tmux TUI）' },
  opencode: { driver: 'tui', command: ['opencode'], options: { profile: 'generic', readyPattern: 'ctrl\\+p commands' }, description: 'OpenCode（tmux TUI，畫面擷取）' },
  // headless: structured protocols, no terminal.
  'claude-headless': { driver: 'claude-stream', command: ['claude'], description: 'Claude Code（stream-json，無終端）' },
  'codex-headless': { driver: 'codex-app', command: ['codex'], description: 'Codex（app-server，無終端）' },
  'agy-acp': { driver: 'acp', command: ['agy', 'acp'], description: 'Antigravity（ACP，無終端）' },
  'opencode-acp': { driver: 'acp', command: ['opencode', 'acp'], description: 'OpenCode（ACP，無終端）' },
  'gemini-acp': { driver: 'acp', command: ['gemini', '--experimental-acp'], description: 'Gemini CLI（ACP，無終端）' },
  'qoder-acp': { driver: 'acp', command: ['qodercli', '--acp'], description: 'Qoder CLI（ACP，無終端）' },
};

/** Legacy `/mode` values. */
export type Mode = 'stream' | 'tmux';

export interface Config {
  /** Telegram user ids allowed to talk to the bot. Empty = nobody. */
  allowedUsers: number[];
  /** Working directory for new sessions. */
  defaultCwd: string;
  /** Agent for new sessions (key of `agents`). */
  defaultAgent: string;
  /** Agents available to /agent; merged over the built-ins. */
  agents: Record<string, AgentSpec>;
  /** Passed to `claude --permission-mode`. */
  permissionMode: string;
  /** Extra args appended to every claude launch. */
  extraArgs: string[];
  /** Optional central context hub; without it history is stored locally. */
  hub?: { url: string; tokenFile?: string };
  /** Management web + web terminal. Defaults: enabled, 127.0.0.1:7895 (see src/dashboard/settings.ts). */
  dashboard?: {
    enabled?: boolean;
    host?: string;
    port?: number;
    /** Base URL for links when served behind a reverse proxy, e.g. https://tgmux.example.com */
    publicUrl?: string;
    /** Lifetime of writable terminal links (/term). */
    termLinkMinutes?: number;
  };
  /** Stream-mode processes idle this long are stopped (session is kept and resumed later). */
  idleMinutes: number;
  /** Min interval between edits of one streaming message. */
  editIntervalMs: number;
}

export const HOME = process.env.TGMUX_HOME || path.join(os.homedir(), '.tgmux');

export const paths = {
  home: HOME,
  config: path.join(HOME, 'config.json'),
  token: path.join(HOME, 'token'),
  state: path.join(HOME, 'state.json'),
  run: path.join(HOME, 'run'),
  sock: process.env.TGMUX_SOCK || path.join(HOME, 'run', 'tgmux.sock'),
  pid: path.join(HOME, 'run', 'tgmux.pid'),
  attachments: path.join(HOME, 'attachments'),
  logs: path.join(HOME, 'logs'),
};

const DEFAULTS: Config = {
  allowedUsers: [],
  defaultCwd: os.homedir(),
  defaultAgent: 'claude',
  agents: {},
  permissionMode: 'acceptEdits',
  extraArgs: [],
  idleMinutes: 30,
  editIntervalMs: 1500,
};

export function ensureHome(): void {
  for (const d of [paths.home, paths.run, paths.attachments, paths.logs]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
}

export function loadConfig(): Config {
  let raw: Partial<Config> & { defaultMode?: Mode; claudeBin?: string } = {};
  if (fs.existsSync(paths.config)) {
    raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  }
  const cfg: Config = { ...DEFAULTS, ...raw };
  cfg.defaultCwd = expandHome(cfg.defaultCwd);
  cfg.allowedUsers = (cfg.allowedUsers || []).map(Number).filter(Number.isFinite);
  cfg.agents = { ...BUILTIN_AGENTS, ...(raw.agents || {}) };
  // v0.1 compatibility
  if (raw.claudeBin) {
    cfg.agents.claude = { ...cfg.agents.claude, command: [raw.claudeBin] };
    cfg.agents['claude-headless'] = { ...cfg.agents['claude-headless'], command: [raw.claudeBin] };
  }
  if (!raw.defaultAgent && raw.defaultMode) cfg.defaultAgent = raw.defaultMode === 'tmux' ? 'claude' : 'claude-headless';
  if (!cfg.agents[cfg.defaultAgent]) throw new Error(`defaultAgent "${cfg.defaultAgent}" is not defined in agents`);
  return cfg;
}

export function writeDefaultConfig(): boolean {
  if (fs.existsSync(paths.config)) return false;
  const { agents: _a, ...rest } = DEFAULTS;
  fs.writeFileSync(paths.config, JSON.stringify({ ...rest, defaultCwd: '~' }, null, 2) + '\n', { mode: 0o600 });
  return true;
}

/** Bot token: env TGMUX_BOT_TOKEN, else ~/.tgmux/token (must not be group/world readable). */
export function loadToken(): string {
  const fromEnv = process.env.TGMUX_BOT_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (!fs.existsSync(paths.token)) {
    throw new Error(`no bot token: set TGMUX_BOT_TOKEN or write it to ${paths.token} (chmod 600)`);
  }
  const st = fs.statSync(paths.token);
  if (st.mode & 0o077) throw new Error(`${paths.token} is readable by others; run: chmod 600 ${paths.token}`);
  return fs.readFileSync(paths.token, 'utf8').trim();
}

/**
 * Persist the bot token. Storage format is owned by the secrets layer; callers
 * (setup wizard, dashboard) must go through this and loadToken().
 */
export function storeBotToken(token: string): void {
  ensureHome();
  const tmp = `${paths.token}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, token.trim() + '\n', { mode: 0o600 });
  fs.renameSync(tmp, paths.token);
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
