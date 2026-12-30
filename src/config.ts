import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit } from './audit.js';
import { SecretStore } from './secrets.js';
import { readPrivateFile } from './secure-fs.js';
import type { GroupConfig, GroupCreationDefaults } from './group/types.js';
import { setDefaultLocale, t, type LocaleSetting, type MessageKey } from './i18n/index.js';
import { knownAgents } from './known-agents.js';
import { defaultLocaleFor } from './i18n/resolve.js';

/** How tgmux drives an agent CLI. */
export type Driver =
  | 'claude-tmux' // interactive Claude Code in tmux (hooks + transcript)
  | 'codex-tmux' // codex app-server + `codex --remote` TUI in tmux
  | 'tui' // any TUI in tmux (profile: agy | opencode | cursor | kimi | copilot | gemini | generic)
  | 'claude-stream' // headless: claude -p stream-json
  | 'codex-app' // headless: codex app-server over stdio
  | 'acp' // headless: Agent Client Protocol over stdio
  | 'adapter'; // botmux CLI adapter in tmux (src/adapters/): `cli` names the adapter

/** The tmux driver an agent behaves like (an `adapter` agent classifies by its CLI). */
export function driverKind(spec: { driver?: string; cli?: string } | undefined): Driver | undefined {
  if (!spec?.driver) return undefined;
  if (spec.driver !== 'adapter') return spec.driver as Driver;
  if (spec.cli === 'claude-code') return 'claude-tmux';
  if (spec.cli === 'codex') return 'codex-tmux';
  return 'tui';
}

/** TUI profiles whose CLI has a botmux adapter (src/adapters/glue/available.ts). */
const PROFILE_ADAPTER_CLI: Record<string, string> = {
  agy: 'antigravity',
  opencode: 'opencode',
  cursor: 'cursor',
  kimi: 'kimi',
  copilot: 'copilot',
  grok: 'grok',
  pi: 'pi',
  codebuddy: 'codebuddy',
  kiro: 'kiro-cli',
};

/**
 * The botmux adapter that runs this agent in send mode: `cli` for an `adapter` agent; for the
 * tmux drivers it replaced (claude-tmux, codex-tmux, tui profiles above), the matching adapter, so
 * a config that names one of those drivers keeps it (observe mode still runs that driver) while
 * send mode uses the adapter. `options.adapter: false` keeps such a tmux driver's own runner (for
 * a wrapper that only imitates the CLI's screen).
 */
export function adapterCliFor(spec: { driver?: string; cli?: string; options?: Record<string, unknown> } | undefined): string | undefined {
  if (!spec?.driver) return undefined;
  if (spec.driver !== 'adapter' && spec.options?.adapter === false) return undefined;
  if (spec.driver === 'adapter') return spec.cli;
  if (spec.driver === 'claude-tmux') return 'claude-code';
  if (spec.driver === 'codex-tmux') return 'codex';
  if (spec.driver === 'tui' && typeof spec.options?.profile === 'string') return PROFILE_ADAPTER_CLI[spec.options.profile];
  return undefined;
}

export interface AgentSpec {
  driver: Driver;
  /** driver "adapter": the botmux CLI adapter id (`claude-code`, …). */
  cli?: string;
  /**
   * Extra environment for the CLI (botmux per-bot `env`), e.g. ANTHROPIC_BASE_URL. Reserved names
   * (tgmux / botmux variables, Claude session markers, CLAUDE_CONFIG_DIR, CODEX_HOME …) are dropped.
   * Claude gets them through its process `--settings` file too, so ~/.claude/settings.json `env`
   * cannot override them.
   */
  env?: Record<string, string>;
  /** Executable plus leading args. */
  command: string[];
  /** Driver-specific options (e.g. codex sandbox/approvalPolicy, model). */
  options?: Record<string, unknown>;
  description?: string;
  /** /model picker: model names offered for this agent (defaults per driver in src/chatcmd/model.ts). */
  models?: string[];
  /** /effort picker: reasoning effort levels for this agent. */
  efforts?: string[];
  /**
   * Run the CLI in a bubblewrap file sandbox (Linux only): fresh root, cwd and the CLI's
   * own state dirs writable, the rest of the home hidden. `{ rw, ro }` adds paths.
   */
  sandbox?: boolean | SandboxSpec;
}

/** Per-agent sandbox options (src/runners/sandbox.ts). */
export interface SandboxSpec {
  rw?: string[];
  ro?: string[];
  /**
   * false = no network inside the sandbox (bwrap --unshare-net; macOS: deny outbound IP).
   * Most agents call their model API over the network and will fail. Default true.
   */
  net?: boolean;
  /** Variables to pass on although their name looks like a secret (`OPENROUTER_API_KEY`). */
  env?: string[];
}

/** A built-in agent whose description follows the active locale (read at display time); assigning it pins a value. */
function builtin(key: MessageKey, spec: Omit<AgentSpec, 'description'>): AgentSpec {
  return Object.defineProperty(spec, 'description', {
    enumerable: true,
    configurable: true,
    get: () => t(key),
    set(this: AgentSpec, v: string | undefined) {
      Object.defineProperty(this, 'description', { value: v, enumerable: true, configurable: true, writable: true });
    },
  }) as AgentSpec;
}

export const BUILTIN_AGENTS: Record<string, AgentSpec> = {
  // tmux: the real TUI runs in tmux; `/attach` gives the command to watch or type into it.
  // CLIs with a botmux adapter use driver "adapter" (`options.profile` is what observe mode runs).
  claude: builtin('core.config.agent.claude', { driver: 'adapter', cli: 'claude-code', command: ['claude'] }),
  codex: builtin('core.config.agent.codex', { driver: 'adapter', cli: 'codex', command: ['codex'] }),
  agy: builtin('core.config.agent.agy', { driver: 'adapter', cli: 'antigravity', command: ['agy'], options: { profile: 'agy' } }),
  opencode: builtin('core.config.agent.opencode', { driver: 'adapter', cli: 'opencode', command: ['opencode'], options: { profile: 'opencode' } }),
  cursor: builtin('core.config.agent.cursor', { driver: 'adapter', cli: 'cursor', command: ['cursor-agent'], options: { profile: 'cursor' } }),
  kimi: builtin('core.config.agent.kimi', { driver: 'adapter', cli: 'kimi', command: ['kimi'], options: { profile: 'kimi' } }),
  copilot: builtin('core.config.agent.copilot', { driver: 'adapter', cli: 'copilot', command: ['copilot'], options: { profile: 'copilot' } }),
  gemini: builtin('core.config.agent.gemini', { driver: 'tui', command: ['gemini'], options: { profile: 'gemini' } }),
  // headless: structured protocols, no terminal.
  'claude-headless': builtin('core.config.agent.claude-headless', { driver: 'claude-stream', command: ['claude'] }),
  'codex-headless': builtin('core.config.agent.codex-headless', { driver: 'codex-app', command: ['codex'] }),
  'agy-acp': builtin('core.config.agent.agy-acp', { driver: 'acp', command: ['agy', 'acp'] }),
  'opencode-acp': builtin('core.config.agent.opencode-acp', { driver: 'acp', command: ['opencode', 'acp'] }),
  'gemini-acp': builtin('core.config.agent.gemini-acp', { driver: 'acp', command: ['gemini', '--experimental-acp'] }),
  'qoder-acp': builtin('core.config.agent.qoder-acp', { driver: 'acp', command: ['qodercli', '--acp'] }),
};

/**
 * Chat-side options (package B). Each may be set globally (Config) or per bot (BotConfig);
 * the bot's value wins. See docs/chat-features.md.
 */
export interface ChatOptions {
  /**
   * UI language: "en", "zh-TW" or "auto" (Telegram language_code of the sender). Per bot wins
   * over global; a chat's /lang wins over both. Unset in an existing config = zh-TW (src/i18n/resolve.ts).
   */
  locale?: LocaleSetting;
  /** Users ignored everywhere (admins / allowedUsers cannot be blocked). */
  blockedUsers?: number[];
  /** Anyone may DM the bot (talk only; operating commands still need allowedUsers). */
  p2pOpen?: boolean;
  /** Group @ policy default: always (default) | topic | never | ambient. */
  regularGroupMentionMode?: 'always' | 'topic' | 'never' | 'ambient';
  /** A group with one human and this bot needs no @ (default true). */
  soloGroupMentionBypass?: boolean;
  /** Bind every group this bot first hears from to this directory (oncall). */
  defaultOncall?: { enabled?: boolean; workingDir?: string };
  /** Guests (chat / global grants) may only talk: no slash commands at all. */
  restrictGrantCommands?: boolean;
  /** tgmux commands users with talk access (not allowedUsers) may run, e.g. ["status","help"]. */
  canTalkDaemonCommands?: string[];
  /** Default grant length in minutes on the grant card (60 | 480 | 1440 | 10080 | 0 = forever). Default 60. */
  grantDefaultMinutes?: number;
  /** Default per-person message quota of a grant (1-1000). Default 3. */
  grantDefaultQuota?: number;
  /** Unauthorised @ in a group posts a request card (default true). */
  autoGrantRequestCards?: boolean;
  /** Send request cards to the admins' private chats instead of the group. */
  grantRequestToOwnerDm?: boolean;
  /** /models: default model / effort for new sessions of this bot. */
  defaultModel?: string;
  defaultEffort?: string;
  /** Pin the current status card in groups (needs pin rights). */
  pinStreamingCard?: boolean;
  /**
   * Thinking (CoT) side channel (botmux `cotEnabled`, default true): thinking text and tool steps read
   * passively from the CLI's own transcript / protocol for display only. false = hidden and not read
   * at all (new sessions); a chat's `/cot off` only hides it, `/cot show` shows it once.
   */
  cotEnabled?: boolean;
  /**
   * Send mode: repeat the "deliver with tgmux send" reminder and the sender with every message, also for
   * CLIs that keep the rules in context (Claude, Codex, Antigravity). Default false.
   */
  turnReminder?: boolean;
  /** Up to 4 slash-command buttons on the running status card, e.g. [{label:"🗜 壓縮", command:"/compact"}]. */
  cardCommandButtons?: { label: string; command: string }[];
  /** Post a reminder when a turn has been running this many minutes (repeats). 0 = off. */
  longTaskReminderMinutes?: number;
  /** Signature appended to the final reply footer. */
  footerSignature?: string;
  /** Strip host paths and local addresses from the agent's replies. */
  hideLocalAddresses?: boolean;
  /** 👍 / 👌 / 👎 buttons on final replies. */
  feedback?: { enabled?: boolean; reasons?: string[] };
  /** Extra slash commands passed through to the CLI as-is (besides the built-in list). */
  customPassthroughCommands?: string[];
  /** Slash commands that are refused instead of passed through. */
  disabledPassthroughCommands?: string[];
  /** Personal-assistant mode: one owner per session, per-owner workdir, sandbox required. */
  assistantMode?: boolean;
  /** Files copied into each owner's workdir before a session starts. */
  assistantTemplateDir?: string;
  /** Start a session and greet when an allowed user adds the bot to a group. */
  autoStartOnGroupJoin?: boolean;
  /** Start a session when a forum topic is created. */
  autoStartOnNewTopic?: boolean;
  /** DM the admins once when the bot first comes online. Default true. */
  welcomeDm?: boolean;
  /** /idlecompact default for new sessions. */
  idleAutoCompact?: { enabled?: boolean; minutes?: number };
}

export interface BotConfig extends ChatOptions {
  /** Short stable name, used in session keys and `tgmux handoff <name>`. */
  name: string;
  /** Secret-store name of the token. Default: "bot-token" for the first bot, "bot-token-<name>" for the others. */
  tokenSecret?: string;
  defaultAgent?: string;
  defaultCwd?: string;
  /** Overrides the global allowedUsers for this bot. */
  allowedUsers?: number[];
  /** Overrides the global admins for this bot (/admin, admin command menu). */
  admins?: number[];
  /**
   * Telegram user ids of bots in OTHER daemons whose addressed messages this bot accepts
   * (Bot API 10.0 bot-to-bot; enable it for both bots in @BotFather). Bots of this daemon
   * never need it: their handoffs are delivered in-process.
   */
  allowedBots?: number[];
  /** Self-reported capability tags and a one-line description (`tgmux bots`, hub roster). */
  capabilities?: string[];
  description?: string;
  // ---- /g group creation (src/group/)
  /** Defaults for /g from this bot: agents, autoStart, dir, backend, privateReplyMode, tag, avatar, card, roleProfile. */
  groupCreation?: GroupCreationDefaults;
}

/** Legacy `/mode` values. */
export type Mode = 'stream' | 'tmux';

export interface Config extends ChatOptions {
  /** Telegram user ids allowed to talk to the bot. Empty = nobody. */
  allowedUsers: number[];
  /** Subset of allowedUsers with admin rights (the first user paired via /pair). */
  admins: number[];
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
  hub?: {
    url: string;
    tokenFile?: string;
    /** Machine label in the hub's bot roster (default: the host name). */
    machineName?: string;
    /** Register this daemon's bots at the hub and list other machines' bots (default true). */
    roster?: boolean;
    /**
     * Take hand-offs (`tgmux handoff`) from bots on other machines. Default off: whoever may write to the
     * hub can then give this machine's agents work.
     */
    acceptHandoffs?: boolean;
    /** Private CA of the hub and / or a client certificate for mutual TLS (tgmux hub cert issue). */
    tls?: { ca?: string; cert?: string; key?: string };
    /**
     * Primary / standby: several daemons with the same bots; the one holding the hub lease
     * polls Telegram, the others wait and take over when the lease expires.
     */
    primary?: { enabled?: boolean; ttlSeconds?: number; holder?: string; /** Stop polling when the hub cannot be reached for most of a lease (default false: go on until another poller shows up). */ stopWithoutHub?: boolean };
  };
  /** Message history (local JSONL; also pushed to the hub when `hub` is set). */
  history?: { enabled?: boolean; retentionDays?: number; maxPerChat?: number; /** Tag records with this machine's hostname (sent to the hub). Default off. */ recordHost?: boolean };
  /** Management web + web terminal. Defaults: enabled, 127.0.0.1:7895 (see src/dashboard/settings.ts). */
  dashboard?: {
    enabled?: boolean;
    host?: string;
    port?: number;
    /** Base URL for links when served behind a reverse proxy, e.g. https://tgmux.example.com */
    publicUrl?: string;
    /** Lifetime of writable terminal links (/term). */
    termLinkMinutes?: number;
    /** Admins who can confirm the host terminal, set with `tgmux dashboard shell on <id>` (src/dashboard/shell-gate.ts). None = off. */
    hostTerminal?: { users?: number[] };
  };
  /** `auto`: check for a new version once a day and install it when every session is quiet (`tgmux update --auto on|off`). Default off. */
  update?: { auto?: boolean };
  /** IANA time zone for schedules (cron, "每天9:00", ISO times without offset). Default: host zone; env TGMUX_TIMEZONE wins. */
  timezone?: string;
  /** Holiday list for `tgmux schedule --workdays` (format: src/schedule/calendar.ts). Default $TGMUX_HOME/work-calendar.json. */
  workCalendar?: string;
  /** Schedule permission tiers (src/schedule/commands.ts SchedulePolicy). */
  schedule?: { permissions?: { create?: 'allowed' | 'admins'; manage?: 'allowed' | 'creator' | 'admins'; claim?: 'allowed' | 'admins' } };
  /** Workflows (src/workflow/): JSON definitions in `dir` (default $TGMUX_HOME/workflows). */
  workflows?: { enabled?: boolean; dir?: string; maxConcurrent?: number };
  /** Group context sharing: an addressed bot first sees what it missed in the group (src/group-context.ts). Default on. */
  groupContext?: { enabled?: boolean; maxMessages?: number; maxChars?: number };
  /**
   * Several Telegram bots in one daemon (see src/bots.ts). Absent = one bot whose token
   * is the `bot-token` secret. The first entry is the primary bot.
   */
  bots?: BotConfig[];
  /** Stream-mode processes idle this long are stopped (session is kept and resumed later). */
  idleMinutes: number;
  /** Min interval between edits of one streaming message. */
  editIntervalMs: number;
  /**
   * How the agent's answer reaches Telegram (src/sendmode/).
   * 'send' (default): the agent replies itself with `tgmux send --response-kind final` (botmux
   *   parity). tgmux installs no hooks, reads no transcript and edits no CLI config; turn ends come
   *   from the screen (tmux) or the protocol (headless). Claude gets tgmux's skills via --plugin-dir.
   * 'observe': the old behaviour: tgmux streams the CLI's output into the reply (Claude hooks via
   *   --settings, transcript / database / screen reading). Intrusive by design.
   */
  replyMode?: 'send' | 'observe';
  /** Show token in/out and context usage in the reply footer when the CLI reports them. Default true. */
  showUsageInFooter?: boolean;
  /**
   * How replies stream.
   * 'auto' (default): private chats stream natively (sendRichMessageDraft: status header with
   *   live elapsed time, tool steps, <tg-thinking>, reply text; native stop button), and the
   *   final reply is persisted with sendRichMessage; groups edit an HTML message.
   * 'edit': always edit an HTML message.
   * 'draft': native HTML drafts (sendMessageDraft) in private chats, final HTML message.
   * 'rich': rich messages everywhere (editMessageText rich_message in groups), native rich
   *   drafts in private chats.
   * Refused drafts fall back per chat (rich draft → HTML draft → edits), logged once.
   */
  streamMode?: 'auto' | 'edit' | 'draft' | 'rich';
  /** Terminal screenshots (/screenshot, /display). Fonts default to auto-detection (common paths, fc-match). */
  screenshot?: {
    fonts?: { mono?: string; cjk?: string; emoji?: string };
    /** px, default 14 */
    fontSize?: number;
    /** pixel scale, default 1.5 */
    scale?: number;
    /** live refresh while a turn runs, default 10000 (groups: at least 10000, within the 20 msg/min budget) */
    intervalMs?: number;
    /** Display mode of new tmux-backed sessions: live screenshots while a turn runs ('screenshot', default) or 'hidden'. */
    defaultMode?: 'screenshot' | 'hidden';
    /** How a live screenshot updates: 'resend' (default; new photo, then delete the old one, so it stays at the bottom) or 'edit' in place. */
    update?: 'resend' | 'edit';
  };
  /**
   * IPC credentials (src/turn-cred.ts). `turnGraceSeconds`: how long a turn's token (and the
   * session secret, policy "grace") stays valid after the turn ends; default 120.
   * `sessionSecret`: when the long-lived session secret may act on the chat (send, schedule,
   * handoff, ask): "grace" (default) only during a turn + grace; "always" (old behaviour);
   * "never" (turn tokens only).
   */
  ipc?: {
    turnGraceSeconds?: number;
    sessionSecret?: 'grace' | 'always' | 'never';
    /**
     * Also put the long-lived session secret into the CLI's env (TGMUX_SECRET), as before
     * per-launch process tokens existed. Default false: new launches only get short-lived tokens.
     */
    secretInEnv?: boolean;
    /** After a daemon restart, how long a turn that was in flight keeps its token. Default 30; 0 = do not persist tokens. */
    restartWindowMinutes?: number;
  };
  // ---- usage pricing and budgets (src/usage/pricing.ts, src/usage/budget.ts)
  /**
   * Price table used to estimate cost when the CLI does not report one. Either inline or a JSON
   * file path (see docs/pricing.example.json). Prices are USD per 1M tokens; verify them yourself.
   */
  pricing?: string | import('./usage/pricing.js').PricingTable;
  /** Daily spend limits (src/usage/budget.ts). */
  budgets?: import('./usage/budget.js').BudgetConfig;
  // ---- /g group creation (src/group/types.ts): backend, workspace forum, auto-title, worktrees, MTProto
  group?: GroupConfig;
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
  admins: [],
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

/**
 * Config migration for agent entries without a `driver`: an entry named after a built-in agent
 * is layered on it (so `{ "claude": { "command": [...] } }` keeps the built-in driver, now
 * "adapter"), and an entry with a `cli` becomes an adapter agent. Entries that name a driver keep it.
 */
export function migrateAgents(agents: Record<string, Partial<AgentSpec>> | undefined): Record<string, AgentSpec> {
  const out: Record<string, AgentSpec> = {};
  for (const [id, a] of Object.entries(agents ?? {})) {
    if (!a || typeof a !== 'object') continue;
    if (a.driver) out[id] = a as AgentSpec;
    else if (BUILTIN_AGENTS[id]) out[id] = { ...BUILTIN_AGENTS[id], ...a, driver: BUILTIN_AGENTS[id].driver } as AgentSpec;
    else if (a.cli) out[id] = { ...a, driver: 'adapter' } as AgentSpec;
    else out[id] = a as AgentSpec;
  }
  return out;
}

export function loadConfig(): Config {
  let raw: Partial<Config> & { defaultMode?: Mode; claudeBin?: string } = {};
  if (fs.existsSync(paths.config)) {
    raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  }
  setDefaultLocale(defaultLocaleFor(raw.locale, fs.existsSync(paths.config)));
  const cfg: Config = { ...DEFAULTS, ...raw };
  cfg.defaultCwd = expandHome(cfg.defaultCwd);
  cfg.allowedUsers = (cfg.allowedUsers || []).map(Number).filter(Number.isFinite);
  cfg.admins = (cfg.admins || []).map(Number).filter(Number.isFinite);
  // Per-bot lists are compared as numbers too (/admin, access checks).
  for (const b of cfg.bots ?? []) {
    if (Array.isArray(b.admins)) b.admins = b.admins.map(Number).filter(Number.isFinite);
    if (Array.isArray(b.allowedUsers)) b.allowedUsers = b.allowedUsers.map(Number).filter(Number.isFinite);
  }
  // CLIs beyond the built-in ones: offered when installed, and always when the config relies on them.
  const wanted = new Set([cfg.defaultAgent, ...(cfg.bots ?? []).map((b) => b.defaultAgent)].filter((x): x is string => typeof x === 'string'));
  cfg.agents = { ...BUILTIN_AGENTS, ...knownAgents(wanted), ...migrateAgents(raw.agents) };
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
  // Fresh install: English unless the environment says Chinese (TGMUX_LOCALE / LANG).
  const locale = defaultLocaleFor(undefined, false);
  fs.writeFileSync(paths.config, JSON.stringify({ locale, ...rest, defaultCwd: '~' }, null, 2) + '\n', { mode: 0o600 });
  return true;
}

/**
 * Process default locale for CLI commands, before (or without) a full loadConfig: the
 * config's `locale`, zh-TW for an existing config without one, else TGMUX_LOCALE / LANG, else en.
 */
export function initLocaleFromConfig(): void {
  let raw: { locale?: unknown } = {};
  const exists = fs.existsSync(paths.config);
  try {
    if (exists) raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  } catch {
    /* unreadable config: loadConfig reports it */
  }
  setDefaultLocale(defaultLocaleFor(raw?.locale, exists));
}

let secretStore: SecretStore | undefined;

/** The encrypted secret store under TGMUX_HOME (see src/secrets.ts). */
export function secrets(): SecretStore {
  return (secretStore ??= new SecretStore(paths.home));
}

const BOT_TOKEN = 'bot-token';

/**
 * A variable from $TGMUX_HOME/env (KEY=VALUE lines, optional `export` and quotes). The service gets
 * that file from systemd or scripts/run.sh; a command typed in a shell does not, and would otherwise
 * see other tokens than the daemon.
 */
export function envFileValue(key: string): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(paths.home, 'env'), 'utf8');
  } catch {
    return undefined;
  }
  let out: string | undefined;
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (m?.[1] === key) out = m[2].trim().replace(/^(["'])(.*)\1$/, '$2').trim(); // the last line wins, as in sh
  }
  return out || undefined;
}

/** A token variable: this process's environment, else the service's env file. */
export function tokenEnv(key: string): string | undefined {
  return process.env[key]?.trim() || envFileValue(key);
}

/**
 * Bot token: TGMUX_BOT_TOKEN (environment or $TGMUX_HOME/env), else the encrypted secret store. A legacy plain
 * ~/.tgmux/token file (must be 0600, not a symlink) is migrated into the store and
 * deleted on first read.
 */
export function loadToken(): string {
  const stored = tokenEnv('TGMUX_BOT_TOKEN') ?? loadStoredToken();
  if (stored) return stored;
  throw new Error(`no bot token: run \`tgmux setup\`, set TGMUX_BOT_TOKEN, or \`tgmux secret set bot-token\``);
}

/** The token on disk (secret store or legacy file), whatever the environment says. */
export function loadStoredToken(): string | undefined {
  if (legacyTokenExists()) {
    const legacy = readPrivateFile(paths.token).trim();
    if (!legacy) throw new Error(`${paths.token} is empty`);
    storeBotToken(legacy);
    audit('secret.migrate', { name: BOT_TOKEN, from: 'legacy token file' });
    return legacy;
  }
  return secrets().get(BOT_TOKEN) || undefined;
}

/** True when a bot token is available (env, secret store or legacy file). Does not decrypt. */
export function hasBotToken(): boolean {
  return !!tokenEnv('TGMUX_BOT_TOKEN') || legacyTokenExists() || secrets().has(BOT_TOKEN);
}

/**
 * Persist the bot token (encrypted). Callers (setup wizard, dashboard) must go
 * through this and loadToken(); the storage format is owned by the secrets layer.
 */
export function storeBotToken(token: string): void {
  ensureHome();
  const t = token.trim();
  if (!t) throw new Error('empty bot token');
  secrets().set(BOT_TOKEN, t);
  audit('secret.write', { name: BOT_TOKEN });
  // Remove the plaintext copy once the encrypted one is written.
  if (legacyTokenExists()) fs.unlinkSync(paths.token);
}

function legacyTokenExists(): boolean {
  try {
    fs.lstatSync(paths.token);
    return true;
  } catch {
    return false;
  }
}

export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}
