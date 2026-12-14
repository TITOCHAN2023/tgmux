import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export type Mode = 'stream' | 'tmux';

export interface Config {
  /** Telegram user ids allowed to talk to the bot. Empty = nobody. */
  allowedUsers: number[];
  /** Working directory for new sessions. */
  defaultCwd: string;
  /** Runner used for new sessions. */
  defaultMode: Mode;
  /** Passed to `claude --permission-mode`. */
  permissionMode: string;
  /** Claude Code executable. */
  claudeBin: string;
  /** Extra args appended to every claude launch. */
  extraArgs: string[];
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
  defaultMode: 'stream',
  permissionMode: 'acceptEdits',
  claudeBin: 'claude',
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
  let raw: Partial<Config> = {};
  if (fs.existsSync(paths.config)) {
    raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  }
  const cfg = { ...DEFAULTS, ...raw };
  cfg.defaultCwd = expandHome(cfg.defaultCwd);
  cfg.allowedUsers = (cfg.allowedUsers || []).map(Number).filter(Number.isFinite);
  if (cfg.defaultMode !== 'stream' && cfg.defaultMode !== 'tmux') cfg.defaultMode = 'stream';
  return cfg;
}

export function writeDefaultConfig(): boolean {
  if (fs.existsSync(paths.config)) return false;
  fs.writeFileSync(paths.config, JSON.stringify({ ...DEFAULTS, defaultCwd: '~' }, null, 2) + '\n', { mode: 0o600 });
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

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
