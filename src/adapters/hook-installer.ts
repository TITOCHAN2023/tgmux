// Ported from botmux (MIT), src/adapters/hook-installer.ts. See THIRD_PARTY_NOTICES.md.
// tgmux: log messages in English (tgmux logs are English); hook ownership by the `tgmux` launcher name.
/**
 * hook-installer.ts
 *
 * 把 botmux 的 askUserQuestion hook 写入各 CLI 的配置文件。
 * 幂等：写前比对内容，相同则跳过；展开 ~ 路径；出错只 warn 不抛。
 */
import { readFileSync, mkdirSync, existsSync, chmodSync, statSync } from 'node:fs';
import { atomicWriteFileSync } from './utils/atomic-write.js';
import { withFileLockSync } from './utils/file-lock.js';
import { stewardBoardSyncHookOn, type StewardConfig } from './core/decision-board/model.js';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { logger } from './utils/logger.js';
import { antigravityBoardSyncHookCommandParts, hookCommandParts, zcodeSessionHookCommandParts } from './hook-command.js';
import { shellQuote } from './core/cli-launch-mode.js';

// ─── 类型 ────────────────────────────────────────────────────────────────────

export interface HookInstallConfig {
  readonly configPath: string;
  readonly format: 'claude-settings' | 'opencode-plugin' | 'opencode2-plugin' | 'grok-hooks' | 'zcode-hooks' | 'antigravity-hooks';
  /** Claude read-isolation: merge the shared settings `env` map into a
   *  per-bot settings file before installing hooks. Shared values win so
   *  rotated auth/provider/proxy settings refresh on every cold spawn; global
   *  hooks and unrelated top-level settings are deliberately not inherited. */
  readonly inheritClaudeEnvFrom?: string;
  /** Keys never inherited from {@link inheritClaudeEnvFrom} and removed from
   *  the per-bot env (per-bot credential source: the shared login's provider
   *  auth must not override the bot's own account). */
  readonly inheritClaudeEnvExclude?: readonly string[];
  /** 可选：SessionStart 就绪 hook 命令。
   *  - claude-settings：写全局 settings.json
   *  - grok-hooks：写 `~/.grok/hooks/*.json` 的 SessionStart
   *  见 adapters/cli/types.ts 同名字段。 */
  readonly sessionStartCommand?: string;
  /** 仅原生 Claude：PreCompact 维护事件，复用 session-ready 的作用域认证。 */
  readonly preCompactCommand?: string;
  /** 可选：UserPromptSubmit per-turn 上下文 hook 命令（#794）。
   *  仅 claude-settings：写全局 settings.json 的 hooks.UserPromptSubmit。 */
  readonly userPromptSubmitCommand?: string;
  /** 可选：StopFailure hook 命令。
   *  仅 claude-settings：写全局 settings.json 的 hooks.StopFailure。 */
  readonly stopFailureCommand?: string;
}

// ─── 工具函数 ─────────────────────────────────────────────────────────────────

/** 展开路径中的 ~ 为当前用户 home 目录。 */
function expandHome(p: string): string {
  return p.startsWith('~') ? join(homedir(), p.slice(1)) : p;
}

/** 读 JSON 文件，失败返回 null。 */
function readJsonFile<T>(filePath: string): T | null {
  try {
    const raw = readFileSync(filePath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 幂等写文件：若内容与现有相同则跳过；自动创建目录。 */
function writeIfChanged(filePath: string, content: string, mode?: number): boolean {
  try {
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, 'utf-8');
      if (existing === content) {
        if (mode !== undefined) chmodSync(filePath, mode);
        return false; // 内容相同，无需写入
      }
    }
    mkdirSync(dirname(filePath), { recursive: true });
    // 原子写：目标是 ~/.claude/settings.json 这类被 CLI 并发读写的热配置，
    // 裸写半截会让并发读者拿到坏 JSON 再整文件覆写回来(a known class of incident)。
    atomicWriteFileSync(filePath, content, mode !== undefined ? { mode } : {});
    return true;
  } catch (err: any) {
    throw new Error(`writing ${filePath} failed: ${err.message}`);
  }
}

// ─── Claude settings.json 格式 ───────────────────────────────────────────────

interface ClaudeHookEntry {
  type: 'command';
  command: string;
  timeout?: number;
}

interface ClaudeHookGroup {
  matcher?: string;
  hooks: ClaudeHookEntry[];
}

interface ClaudeSettings {
  hooks?: Record<string, ClaudeHookGroup[]>;
  [key: string]: unknown;
}

interface InheritedClaudeEnvState {
  version: 1;
  keys: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 从完整 hookCommand 中提取 `hook <cliId>` 尾签名。
 * hookCommand 形如：`"<node>" "<...dist/cli.js>" hook claude-code`，
 * 尾部 `hook <cliId>` 不随 node / cli.js 安装路径变化。
 */
function botmuxHookSuffix(hookCommand: string): string {
  const idx = hookCommand.lastIndexOf(' hook ');
  return idx === -1 ? hookCommand : hookCommand.slice(idx + 1); // "hook <cliId>"
}

/**
 * 判断一条命令字符串是否是「botmux 自己发起的 hook 调用」。
 *
 * ⚠️ 旧实现用 `command.includes('cli.js')` 来识别 botmux hook——这在 Node 态成立
 * （命令是 `"<node>" "<...>/dist/cli.js" <subcommand>`），但**编译态（单文件二进制）**
 * 下 `renderShellCommand` 写的是打包二进制路径 `"<...>/botmux-linux-x64/botmux" <subcommand>`，
 * 根本不含 `cli.js`。旧判据因此把已装 hook 误判为「未安装」。
 *
 * 后果分两种，别记成「三条一起失效」（实测口径）：
 *   - `session-ready` / `user-prompt-hook`：**每次安装都追加一条**。而 installHook 在
 *     read-isolation 路径下**每次冷 spawn 都会跑**（worker.ts `provisionIsolatedBotHome`），
 *     所以编译态盒子每开一个会话就 +1、无上限；已堆坏的盒子再装一次只会继续涨。
 *   - ask（`hook <cliId>`）：**通常不叠**——`isBotmuxAskHookGroup` 还有一条
 *     `e.command === hookCommand` 精确匹配分支，命令字符串不变时由它兜住；只有命令
 *     形态发生变化（如二进制↔Node 互切）时才会叠加。
 *
 * 稳定、与运行时形态无关的信号是 **子命令尾签名**（`hook <cliId>` / `session-ready` /
 * `user-prompt-hook`），加上调用目标名：Node 态是脚本 `cli.js`，编译态是可执行文件
 * `botmux`（`botmux-linux-x64/botmux` 的 basename 同为 `botmux`；Windows 上为 `botmux.exe`）。
 * 两者取其一即视为同一条 botmux hook，无论它指向哪个安装路径、由 node 还是打包二进制执行。
 *
 * ⚠️ basename 白名单**故意枚举正式产物名**，不要放宽成 `botmux-*` 前缀匹配：那会把
 * 第三方同前缀程序（`botmux-helper` / `botmux-wrapper` 等）也当成自己的 hook 删掉。
 * 生产安装入口通常叫 `botmux`；本地 `bun run use:here --binary` 会指向
 * `dist-bin/botmux-<plat>-<arch>[-musl]`，因此也需精确覆盖这些构建产物名。
 */
function isBotmuxHookCommand(command: string, suffix: string): boolean {
  const trimmed = command.trimEnd();
  if (!trimmed.endsWith(suffix)) return false;
  // 子命令之前紧邻的是调用目标（脚本/可执行名），去掉可能包裹它的尾部引号。
  const target = trimmed.slice(0, trimmed.length - suffix.length).trimEnd().replace(/["']+$/, '');
  if (!target) return false;
  const slash = Math.max(target.lastIndexOf('/'), target.lastIndexOf('\\'));
  const basename = target.slice(slash + 1);
  // tgmux: only the tgmux launcher. `cli.js` / `cli.ts` / `botmux` are botmux's own entries on a
  // machine running both bridges: they must stay untouched.
  return basename === 'tgmux';
}

/**
 * 判断某个 hook group 是否是 botmux ask hook（用于幂等替换）。
 *
 * 不能只按命令字符串完全相等比对：同一台机器上 dev 源码 checkout 与 npm global
 * 安装的 cli.js 绝对路径不同，命令字符串就不同，会导致两条 botmux hook 同时残留、
 * 同一次 AskUserQuestion 触发两次 → 飞书发出两张卡。
 * 因此结构化识别：命令是 botmux 自己发起的调用（cli.js 脚本或打包二进制 `botmux`）、
 * 且尾部是相同的 `hook <cliId>` 签名，即视为 botmux hook，无论它指向哪个安装路径、
 * 由 node 还是打包二进制执行。
 */
function isBotmuxAskHookGroup(group: ClaudeHookGroup, hookCommand: string): boolean {
  const suffix = botmuxHookSuffix(hookCommand); // e.g. "hook claude-code"
  return group.hooks.some(
    (e) =>
      e.type === 'command' &&
      (e.command === hookCommand || isBotmuxHookCommand(e.command, suffix)),
  );
}

function removeBotmuxAskHookGroups(
  hooks: Record<string, ClaudeHookGroup[]>,
  eventName: string,
  hookCommand: string,
): void {
  const existing = hooks[eventName] ?? [];
  const filtered = existing.filter((g) => !isBotmuxAskHookGroup(g, hookCommand));
  if (filtered.length === 0) {
    delete hooks[eventName];
  } else {
    hooks[eventName] = filtered;
  }
}

function isBotmuxTraexAskHookEntry(entry: unknown): boolean {
  return !!entry
    && typeof entry === 'object'
    && (entry as ClaudeHookEntry).type === 'command'
    && typeof (entry as ClaudeHookEntry).command === 'string'
    && isBotmuxHookCommand((entry as ClaudeHookEntry).command, 'hook traex');
}

/**
 * Codex-fork now routes native user-input through its RPC app-server. Remove only
 * legacy botmux ask-hook entries so they cannot race the RPC bridge and
 * emit a duplicate Ask card. A hook group may contain multiple commands, so
 * strip only the botmux entry and preserve unrelated user hooks in that group.
 */
export function cleanupTraexAskHooks(configPaths: readonly string[]): void {
  for (const candidatePath of configPaths) {
    const configPath = expandHome(candidatePath);
    const settings = readJsonFile<ClaudeSettings>(configPath);
    if (!settings || !isRecord(settings.hooks)) continue;
    const hooks = settings.hooks as Record<string, ClaudeHookGroup[]>;

    let changed = false;
    for (const eventName of ['PreToolUse', 'PermissionRequest']) {
      const existing = hooks[eventName] ?? [];
      if (!Array.isArray(existing)) continue;
      const filtered: ClaudeHookGroup[] = [];
      for (const group of existing) {
        if (!group || !Array.isArray(group.hooks)) {
          filtered.push(group);
          continue;
        }
        const retainedEntries = group.hooks.filter((entry) => !isBotmuxTraexAskHookEntry(entry));
        if (retainedEntries.length === group.hooks.length) {
          filtered.push(group);
        } else {
          changed = true;
          if (retainedEntries.length > 0) filtered.push({ ...group, hooks: retainedEntries });
        }
      }
      if (!changed) continue;
      if (filtered.length === 0) delete hooks[eventName];
      else hooks[eventName] = filtered;
    }
    if (!changed) continue;

    const content = JSON.stringify(settings, null, 2) + '\n';
    writeIfChanged(configPath, content);
    logger.info(`[hook] Removed legacy TRAE ask hook → ${configPath}`);
  }
}

/**
 * 判断某 hook group 是否是 botmux SessionStart 就绪 hook（用于幂等替换）。
 * 同 ask hook：结构化识别（命令是 botmux 自己发起的调用且尾部是 `session-ready`），
 * 不按完整字符串比对——dev checkout 与 npm global 的 cli.js 绝对路径不同。
 */
function isBotmuxReadyHookGroup(group: ClaudeHookGroup): boolean {
  return Array.isArray(group?.hooks) && group.hooks.some(
    (e) =>
      !!e &&
      e.type === 'command' &&
      typeof e.command === 'string' &&
      isBotmuxHookCommand(e.command, 'session-ready'),
  );
}

function removeBotmuxReadyHookGroups(hooks: Record<string, ClaudeHookGroup[]>, eventName: string): void {
  const existing = hooks[eventName] ?? [];
  const filtered = existing.filter((g) => !isBotmuxReadyHookGroup(g));
  if (filtered.length === 0) delete hooks[eventName];
  else hooks[eventName] = filtered;
}

/**
 * 判断某 hook group 是否是 botmux UserPromptSubmit 上下文 hook（用于幂等替换）。
 * 与 ready hook 同策略：结构化识别（命令是 botmux 自己发起的调用且尾部是
 * `user-prompt-hook`），不按完整字符串比对。
 */
function isBotmuxPromptHookGroup(group: ClaudeHookGroup): boolean {
  return Array.isArray(group?.hooks) && group.hooks.some(
    (e) =>
      !!e &&
      e.type === 'command' &&
      typeof e.command === 'string' &&
      isBotmuxHookCommand(e.command, 'user-prompt-hook'),
  );
}

function removeBotmuxPromptHookGroups(hooks: Record<string, ClaudeHookGroup[]>, eventName: string): void {
  const existing = hooks[eventName] ?? [];
  const filtered = existing.filter((g) => !isBotmuxPromptHookGroup(g));
  if (filtered.length === 0) delete hooks[eventName];
  else hooks[eventName] = filtered;
}

/** 判断某 hook group 是否是 botmux StopFailure hook（用于幂等替换），同上结构化识别。 */
function isBotmuxStopFailureHookGroup(group: ClaudeHookGroup): boolean {
  return Array.isArray(group?.hooks) && group.hooks.some(
    (e) =>
      !!e &&
      e.type === 'command' &&
      typeof e.command === 'string' &&
      isBotmuxHookCommand(e.command, '__claude-stop-failure-v1'),
  );
}

function removeBotmuxStopFailureHookGroups(hooks: Record<string, ClaudeHookGroup[]>, eventName: string): void {
  const existing = hooks[eventName] ?? [];
  const filtered = existing.filter((g) => !isBotmuxStopFailureHookGroup(g));
  if (filtered.length === 0) delete hooks[eventName];
  else hooks[eventName] = filtered;
}

/**
 * Read-only preflight used by the worker before it arms the ready gate.
 * Installation is intentionally best-effort, so the gate must not assume that
 * a requested SessionStart hook actually reached the CLI's effective config.
 */
export function hasInstalledSessionReadyHook(hookInstall: HookInstallConfig): boolean {
  if (!hookInstall.sessionStartCommand) return false;
  if (hookInstall.format !== 'claude-settings' && hookInstall.format !== 'grok-hooks') {
    return false;
  }
  const settings = readJsonFile<ClaudeSettings>(expandHome(hookInstall.configPath));
  const groups = settings?.hooks?.SessionStart;
  return Array.isArray(groups) && groups.some(group =>
    isBotmuxReadyHookGroup(group)
    // Preserve the old exact-match fallback for a current command whose
    // executable basename is newer than the structural whitelist. This keeps
    // path-switch recognition broad without regressing the simplest case:
    // the configured command is exactly the one installed in settings.
    || (Array.isArray(group?.hooks) && group.hooks.some(entry =>
      entry?.type === 'command'
      && entry.command === hookInstall.sessionStartCommand,
    )),
  );
}

/**
 * Read-only preflight: is the botmux UserPromptSubmit hook present in the
 * settings file the CLI actually reads? 与 SessionStart preflight 一样结构化匹配，
 * 避免 dev checkout 与 npm global 的 cli.js 绝对路径差异造成误判。
 */
export function hasInstalledPromptHook(hookInstall: HookInstallConfig): boolean {
  if (!hookInstall.userPromptSubmitCommand) return false;
  if (hookInstall.format !== 'claude-settings') return false;
  return hasInstalledPromptHookAtPath(hookInstall.configPath);
}

/** 按实际 settings 路径做 preflight。read-isolation 下 CLI 经 CLAUDE_CONFIG_DIR
 *  实际读的是 per-bot BOT_HOME/claude/settings.json，不是全局那份——调用方需传入
 *  effective 路径（与 worker 的 effectiveReadyHookInstall 改写同逻辑）。 */
export function hasInstalledPromptHookAtPath(configPath: string): boolean {
  const settings = readJsonFile<ClaudeSettings>(expandHome(configPath));
  if (settings?.disableAllHooks === true) return false;
  const groups = settings?.hooks?.UserPromptSubmit;
  return Array.isArray(groups) && groups.some((group) => isBotmuxPromptHookGroup(group));
}

/**
 * 带 60s TTL + 文件元数据（ino/size/mtimeMs/ctimeMs）校验的正向 preflight——
 * 每个 turn 都会判定一次模式，读文件虽便宜也没必要每 turn 重读，同时经一次廉价
 * `statSync` 感知外部删除/改写，避免设置被清空后仍盲目信任 60s 旧缓存。
 * 只缓存已安装的 `true`，**不缓存 `false`**：隔离沙盒 / credentialsSourceDir 的
 * per-bot `<BOT_HOME>/claude/settings.json` 由 worker 子进程安装（不同进程内存），
 * 缓存负向结果会把随后 60s 内的所有续轮/新会话错钉在 inline 模式。缓存键按 `expandHome`
 * 归一化，保证 `~/...` 与展开路径一致命中和失效。
 */
interface CachedPromptHookStat {
  at: number;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ok: true;
}
const promptHookPreflightCache = new Map<string, CachedPromptHookStat>();
const PROMPT_HOOK_PREFLIGHT_TTL_MS = 60_000;

export function invalidatePromptHookPreflightCache(configPath?: string): void {
  if (configPath === undefined) {
    promptHookPreflightCache.clear();
    return;
  }
  promptHookPreflightCache.delete(expandHome(configPath));
}

export function hasInstalledPromptHookCached(configPath: string): boolean {
  const key = expandHome(configPath);
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(key);
    if (!st.isFile()) {
      promptHookPreflightCache.delete(key);
      return false;
    }
  } catch {
    promptHookPreflightCache.delete(key);
    return false;
  }
  const now = Date.now();
  const cached = promptHookPreflightCache.get(key);
  if (
    cached
    && now - cached.at < PROMPT_HOOK_PREFLIGHT_TTL_MS
    && cached.ino === st.ino
    && cached.size === st.size
    && cached.mtimeMs === st.mtimeMs
    && cached.ctimeMs === st.ctimeMs
  ) {
    return true;
  }
  const ok = hasInstalledPromptHookAtPath(key);
  if (ok) {
    promptHookPreflightCache.set(key, {
      at: now,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      ok: true,
    });
  } else {
    promptHookPreflightCache.delete(key);
  }
  return ok;
}

/**
 * 向 Claude settings.json 的 hooks.PreToolUse 合并 botmux ask hook entry。
 * AskUserQuestion 在 bypassPermissions 模式下不会经过 PermissionRequest，
 * 但 PreToolUse 仍会在工具执行前触发，因此这里必须挂 PreToolUse。
 * 保留其他事件和 entry，不破坏无关配置。
 *
 * 若提供 sessionStartCommand，再把 SessionStart「真就绪」hook 写进 settings.json。
 * 这是 Claude-family 的单一 ready-hook 来源，也覆盖会剥掉进程级 --settings 的
 * wrapperCli set to a wrapper launcher.
 */
function installClaudeSettings(
  configPath: string,
  hookCommand: string,
  sessionStartCommand?: string,
  inheritClaudeEnvFrom?: string,
  userPromptSubmitCommand?: string,
  inheritClaudeEnvExclude: readonly string[] = [],
  stopFailureCommand?: string,
  preCompactCommand?: string,
): void {
  const settings: ClaudeSettings = readJsonFile<ClaudeSettings>(configPath) ?? {};
  let inheritedEnvState: { path: string; content: string } | undefined;
  if (inheritClaudeEnvFrom) {
    const source = readJsonFile<ClaudeSettings>(expandHome(inheritClaudeEnvFrom));
    // A malformed/unreadable shared file is treated as a transient failure: do
    // not erase the last known-good inherited env. A valid file with no `env`,
    // however, is an authoritative deletion and must remove previously copied
    // keys from the per-bot settings.
    if (source) {
      const inheritedStatePath = `${configPath}.botmux-inherited-env.json`;
      const previousState = readJsonFile<InheritedClaudeEnvState>(inheritedStatePath);
      const previousInheritedKeys = previousState?.version === 1 && Array.isArray(previousState.keys)
        ? previousState.keys.filter((key): key is string => typeof key === 'string')
        : [];
      const localEnv = isRecord(settings.env) ? { ...settings.env } : {};
      for (const key of previousInheritedKeys) delete localEnv[key];

      const sharedEnv = isRecord(source.env) ? { ...source.env } : {};
      for (const key of inheritClaudeEnvExclude) delete sharedEnv[key];
      const mergedEnv = { ...localEnv, ...sharedEnv };
      for (const key of inheritClaudeEnvExclude) delete mergedEnv[key];
      if (Object.keys(mergedEnv).length > 0) settings.env = mergedEnv;
      else delete settings.env;

      // Track exactly which keys came from the shared file so a later cold
      // spawn can propagate deletions without discarding per-bot-only entries.
      inheritedEnvState = {
        path: inheritedStatePath,
        content: `${JSON.stringify({ version: 1, keys: Object.keys(sharedEnv).sort() }, null, 2)}\n`,
      };
    }
  }
  const existingHooks = settings.hooks ?? {};

  // 构造 botmux PreToolUse hook group（只拦截 AskUserQuestion）
  const newEntry: ClaudeHookEntry = { type: 'command', command: hookCommand, timeout: 86400 };
  const newGroup: ClaudeHookGroup = { matcher: 'AskUserQuestion', hooks: [newEntry] };

  // 过滤掉旧的 botmux ask hook group（幂等 + 从 PermissionRequest 迁移到 PreToolUse）
  removeBotmuxAskHookGroups(existingHooks, 'PermissionRequest', hookCommand);
  removeBotmuxAskHookGroups(existingHooks, 'PreToolUse', hookCommand);
  existingHooks['PreToolUse'] = [...(existingHooks['PreToolUse'] ?? []), newGroup];

  // 终端权限确认桥：bypassPermissions 下 Claude 仍会为内置安全检查（如「Dangerous rm
  // operation on possibly-empty variable path」）弹终端确认框，飞书侧看不到 → 会话
  // 静默卡死。PermissionRequest 恰在弹框时触发，同一个 `botmux hook` 把它转成飞书
  // 允许/拒绝卡片。不写 matcher = 所有工具；AskUserQuestion 由 hook 客户端自行分流。
  // timeout 900s 必须大于 hook 客户端的权限等待上限（cli.ts PERMISSION_MAX_TIMEOUT_MS），
  // 让客户端先到点给出「拒绝」裁决，而不是被 Claude 杀掉后回落到终端弹框。
  existingHooks['PermissionRequest'] = [
    ...(existingHooks['PermissionRequest'] ?? []),
    { hooks: [{ type: 'command', command: hookCommand, timeout: 900 }] },
  ];

  // SessionStart 就绪 hook（幂等替换旧的 botmux 条目）
  if (sessionStartCommand) {
    removeBotmuxReadyHookGroups(existingHooks, 'SessionStart');
    existingHooks['SessionStart'] = [
      ...(existingHooks['SessionStart'] ?? []),
      { hooks: [{ type: 'command', command: sessionStartCommand }] },
    ];
  }

  if (preCompactCommand) {
    removeBotmuxReadyHookGroups(existingHooks, 'PreCompact');
    existingHooks['PreCompact'] = (existingHooks['PreCompact'] ?? []).filter(group =>
      !group.hooks?.some(entry => entry.type === 'command'
        && typeof entry.command === 'string'
        && isBotmuxHookCommand(entry.command, '__claude-compaction-v1')));
    existingHooks['PreCompact'] = [
      ...(existingHooks['PreCompact'] ?? []),
      { hooks: [{ type: 'command', command: preCompactCommand, timeout: 10 }] },
    ];
  }

  // UserPromptSubmit per-turn 上下文 hook（#794，幂等替换旧的 botmux 条目）。
  // timeout 10s：本地 IPC + 有界的 type-ahead 注册等待远低于该预算；同时防意外挂起。
  if (userPromptSubmitCommand) {
    removeBotmuxPromptHookGroups(existingHooks, 'UserPromptSubmit');
    existingHooks['UserPromptSubmit'] = [
      ...(existingHooks['UserPromptSubmit'] ?? []),
      { hooks: [{ type: 'command', command: userPromptSubmitCommand, timeout: 10 }] },
    ];
  }

  // StopFailure hook（幂等替换旧的 botmux 条目）。不写 matcher = 所有错误类型，
  // 分类在 worker 侧做（与 transcript 同一个分类器）。Claude 不等 StopFailure hook
  // 跑完；timeout 10s 只为收掉意外挂住的子进程（客户端只发一次本地 IPC）。
  if (stopFailureCommand) {
    removeBotmuxStopFailureHookGroups(existingHooks, 'StopFailure');
    existingHooks['StopFailure'] = [
      ...(existingHooks['StopFailure'] ?? []),
      { hooks: [{ type: 'command', command: stopFailureCommand, timeout: 10 }] },
    ];
  }

  settings.hooks = existingHooks;
  const content = JSON.stringify(settings, null, 2) + '\n';
  // An inherited env can contain provider credentials. Keep the per-bot copy
  // owner-only even if the pre-existing hook-only file was created as 0644.
  const changed = writeIfChanged(configPath, content, inheritClaudeEnvFrom ? 0o600 : undefined);
  if (inheritedEnvState) {
    // Publish the ownership record only after the corresponding settings write
    // succeeds, so a failed settings update cannot claim per-bot keys as shared.
    writeIfChanged(inheritedEnvState.path, inheritedEnvState.content, 0o600);
  }
  invalidatePromptHookPreflightCache(configPath);
  if (changed) {
    logger.info(`[hook] wrote Claude hooks → ${configPath}`);
  } else {
    logger.info(`[hook] Claude hooks up to date → ${configPath}`);
  }
}

// ─── OpenCode plugin format ───────────────────────────────────────────────────

/**
 * Builds the OpenCode plugin source for tgmux ask.
 *
 * Mechanism (verified on a real OpenCode 1.17.x):
 *   - OpenCode ships a native `question` tool (the equivalent of Claude AskUserQuestion); the model
 *     calls it natively, no injection needed. When called, the server publishes a `question.asked` event
 *     and blocks until a client submits answers to `/question/{id}/reply` (body `{ answers }`), then returns to the model.
 *   - The OpenCode plugin API has no dedicated hook for `question.asked`; the only way to intercept is the generic `event` hook
 *     filtering on `event.type === 'question.asked'` (the plugin export must be a "function", not an object).
 *
 * Event payload shape:
 *   { type:'question.asked', properties:{ id:'que_…', sessionID:'ses_…',
 *     questions:[{ question, header, options:[{label,description}], multiple? }] } }
 *
 * Forwarding strategy: normalize questions into a payload that `tgmux hook opencode` understands and feed it in (reusing the
 * existing Telegram Q&A path: daemon /api/asks → Telegram message → user answers → directive); the `{ answers }` read from stdout
 * is posted back to OpenCode to unblock.
 *   - **The reply must go through the client OpenCode injects into the plugin (`client._client`)**, not a bare fetch:
 *     OpenCode uses a "single server, multiple worktree instances" model; the client carries the `x-opencode-directory`
 *     header that routes the reply to the instance that raised the question, and its transport is actually reachable inside the daemon
 *     (a bare fetch to `localhost:4096` cannot connect in the daemon and lacks the directory header → the picker stays stuck forever).
 *   - **Async** answering: answering on the Telegram side can take very long (default cap 1h); never block OpenCode's single-threaded
 *     event bus with spawnSync (it would freeze the whole TUI). Use async spawn + fire-and-forget instead.
 *   - Empty stdout (passthrough: daemon unreachable / timeout / non-tgmux session) → do not reply; leave the question
 *     to the native OpenCode picker (tgmux web terminal can still answer manually).
 */
/**
 * Injected into BOTH generated plugin templates (V1 and V2).
 *
 * ⚠️ Emit this wherever `loopbackSafeFetch` is CALLED. It was first added to the
 * V2 template only, while the V1 fallback call was switched over too — the V1
 * plugin then died with `ReferenceError: loopbackSafeFetch is not defined` the
 * moment it took that path. "Changed the call, forgot the definition" is the
 * classic generated-template defect, so the definition lives in one constant and
 * is interpolated into every template that uses it.
 *
 * Why it exists at all: these plugins run inside OpenCode's **Bun** process, and
 * Bun's `fetch` auto-uses `$http_proxy` while `no_proxy` is literal-match only
 * (no CIDR, and `localhost` does not cover `127.0.0.1`). On a corporate dev box a
 * request to the LOCAL serve is handed to the proxy — the ask reply fails AND the
 * Basic password from the registration file is sent to the proxy. A generated file
 * cannot import repo helpers, so this is a minimal inline version; remote,
 * user-configurable URLs still use the native fetch.
 */
const LOOPBACK_SAFE_FETCH_SNIPPET = `
// Loopback requests to this machine must never use the global fetch. This code runs in OpenCode's **Bun** process,
// and Bun's fetch automatically uses $http_proxy, while no_proxy only does literal matching (no CIDR parsing,
// and localhost is not treated as covering 127.0.0.1). Corporate-network dev boxes commonly export exactly this combination, so
// requests to the local serve get handed to the corporate proxy: not only does answering the ask fail, the Basic password in the registration file
// is also sent to the proxy with the request. We cannot import repo helpers here (this file is a **generated** standalone
// script written to the plugin directory), so a minimal implementation is inlined; remote configurable URLs still use the native fetch, and only literal
// loopback switches to node:http (which ignores the proxy env entirely).
function isLiteralLoopback(u) {
  try {
    const p = new URL(u);
    // http: only — this helper is node:http, so claiming an https: URL is
    // loopback-safe would pick a transport that cannot serve it.
    if (p.protocol !== "http:") return false;
    // URL.hostname keeps IPv6 bracketed; node:http wants the bare address.
    const h = p.hostname.startsWith("[") && p.hostname.endsWith("]")
      ? p.hostname.slice(1, -1) : p.hostname;
    return h === "127.0.0.1" || h === "localhost" || h === "::1";
  } catch { return false; }
}
async function loopbackSafeFetch(url, init) {
  if (!isLiteralLoopback(url)) return fetch(url, init);
  const http = await import("node:http");
  const t = new URL(url);
  return await new Promise((resolve, reject) => {
    const req = http.request(
      { host: (() => {
          const h = t.hostname.startsWith("[") && t.hostname.endsWith("]")
            ? t.hostname.slice(1, -1) : t.hostname;
          return h === "localhost" ? "127.0.0.1" : h;
        })(),
        port: t.port || 80, path: t.pathname + t.search,
        method: (init && init.method) || "GET", headers: (init && init.headers) || {} },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(Buffer.from(c)));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            text: async () => buf.toString("utf8"),
            json: async () => JSON.parse(buf.toString("utf8")),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (init && init.body) req.end(init.body); else req.end();
  });
}
`;

function buildOpenCodePlugin(parts: { cmd: string; args: string[] }): string {
  // Embed as argv (no shell string concatenation, no split): paths with spaces/quotes are not broken.
  const cmdLit = JSON.stringify(parts.cmd);
  const argsLit = JSON.stringify(parts.args);
  return `// tgmux-ask opencode plugin
// Listens for the \`question.asked\` event fired by OpenCode's native \`question\` tool, forwards it to
// \`tgmux hook opencode\` (Telegram Q&A), then POSTs the answer back to OpenCode to unblock.
import { spawn } from "child_process";
import { appendFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const CMD = ${cmdLit};
const ARGS = ${argsLit};

// Diagnostic log: off by default; set TGMUX_OPENCODE_ASK_DEBUG=1 to write each step to
// ~/.tgmux/opencode-ask-debug.log for debugging the ask chain (event→forward→reply).
const DBG_ON = !!process.env.TGMUX_OPENCODE_ASK_DEBUG;
const DBG = join(homedir(), ".tgmux", "opencode-ask-debug.log");
function dbg(m) {
  if (!DBG_ON) return;
  try { appendFileSync(DBG, new Date().toISOString() + " " + m + "\\n"); } catch {}
}

// Async spawn of \`tgmux hook opencode\`: feed the payload on stdin, collect stdout.
// Any failure resolves "" (= passthrough). The child has its own timeout (the hook client self-limits via
// TGMUX_ASK_TIMEOUT_MS); we add a 25h backstop kill here to avoid zombies (unref so it does not hold the event loop).
function askTgmux(payload) {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try {
      child = spawn(CMD, ARGS, { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return done("");
    }
    const backstop = setTimeout(() => { try { child.kill(); } catch {} done(""); }, 90000000);
    if (typeof backstop.unref === "function") backstop.unref();
    child.stdout.on("data", (d) => { out += d.toString("utf-8"); });
    child.on("error", () => { clearTimeout(backstop); done(""); });
    child.on("close", (code) => { clearTimeout(backstop); done(code === 0 ? out : ""); });
    // If the hook exits without reading stdin (or is killed), the write below reports EPIPE asynchronously; with no listener it would be thrown as a
    // process-level exception and crash OpenCode. The result is still given by close above (non-zero = passthrough).
    child.stdin.on("error", () => {});
    try { child.stdin.write(payload); child.stdin.end(); } catch { clearTimeout(backstop); done(""); }
  });
}

// Post the answer back to OpenCode to unblock.
// Must go through the client OpenCode provides (client._client = the configured hey-api client) --
// it carries the \`x-opencode-directory\` header and the correct baseUrl/transport. OpenCode uses a "single server, multiple
// worktree instances" model, and that header routes the reply to the instance that raised the question; a bare fetch without this
// header hits the wrong instance (question not found → picker stuck forever). On failure fall back to bare fetch (copying its headers).
function safeStr(x) {
  try { return String(JSON.stringify(x)).slice(0, 120); } catch { return String(x); }
}

${LOOPBACK_SAFE_FETCH_SNIPPET}
async function postReply(client, serverUrl, id, answers) {
  const body = { answers };
  // 1) Via client._client (with directory header + correct transport). The only reachable path under the daemon's multiple instances:
  //    a bare fetch to localhost:4096 cannot connect in the daemon at all (OpenCode uses an interceptor transport).
  try {
    const c = client && client._client;
    if (c && typeof c.post === "function") {
      const res = await c.post({ url: "/question/" + id + "/reply", body });
      const st = res && res.response && res.response.status;
      const success = (res && res.data === true) || (st && st >= 200 && st < 300);
      dbg("CLIENT_POST id=" + id + " status=" + st + " data=" + safeStr(res && res.data) + " err=" + safeStr(res && res.error));
      if (success) return true;
    } else {
      dbg("CLIENT_POST_UNAVAILABLE id=" + id);
    }
  } catch (e) { dbg("CLIENT_POST_THREW id=" + id + " err=" + String(e)); }
  // 2) Fall back to bare fetch, copying the client's headers (including directory) and baseUrl where possible
  try {
    let base = String(serverUrl).replace(/\\/+$/, "");
    let headers = { "content-type": "application/json" };
    try {
      const cfg = client && client._client && client._client.getConfig && client._client.getConfig();
      if (cfg) {
        if (cfg.baseUrl) base = String(cfg.baseUrl).replace(/\\/+$/, "");
        if (cfg.headers) headers = Object.assign({}, cfg.headers, { "content-type": "application/json" });
      }
    } catch {}
    const url = base + "/question/" + id + "/reply";
    dbg("FETCH_POST url=" + url + " headers=" + Object.keys(headers).join(","));
    const r = await loopbackSafeFetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    let txt = ""; try { txt = await r.text(); } catch {}
    dbg("FETCH_POST_RESULT id=" + id + " status=" + r.status + " body=" + txt.slice(0, 150));
    return r.ok;
  } catch (e) { dbg("FETCH_POST_THREW id=" + id + " err=" + String(e)); return false; }
}

export const TgmuxAsk = async ({ client, serverUrl }) => {
  dbg("PLUGIN_LOADED serverUrl=" + serverUrl + " hasClient=" + !!(client && client._client));
  return {
    event: async ({ event }) => {
      if (!event || event.type !== "question.asked") return;
      const props = event.properties || {};
      const id = props.id;
      const questions = props.questions;
      dbg("EVENT question.asked id=" + id + " sessionID=" + props.sessionID + " nQ=" + (Array.isArray(questions) ? questions.length : "?"));
      if (!id || !Array.isArray(questions) || questions.length === 0) { dbg("SKIP missing id/questions"); return; }
      // fire-and-forget: do not await, to avoid blocking the event bus (answering on Telegram can take very long).
      // The question blocks independently on the server; posting the answer via reply unblocks it.
      (async () => {
        const payload = JSON.stringify({
          hook_event_name: "question.asked",
          question_id: id,
          session_id: props.sessionID,
          tool_input: { questions },
        });
        dbg("SPAWN tgmux hook opencode id=" + id);
        const stdout = (await askTgmux(payload)).trim();
        dbg("HOOK_STDOUT id=" + id + " len=" + stdout.length + " body=" + stdout.slice(0, 300));
        if (!stdout) { dbg("PASSTHROUGH empty stdout id=" + id); return; } // passthrough/timeout → do not reply, leave it to the native picker
        let directive;
        try { directive = JSON.parse(stdout); } catch (e) { dbg("PARSE_FAIL id=" + id + " err=" + String(e)); return; }
        const answers = directive && directive.answers;
        if (!Array.isArray(answers)) { dbg("NO_ANSWERS id=" + id + " directive=" + JSON.stringify(directive).slice(0, 200)); return; }
        dbg("REPLY id=" + id + " answers=" + JSON.stringify(answers));
        const ok = await postReply(client, serverUrl, id, answers);
        dbg("REPLY_DONE id=" + id + " ok=" + ok);
      })().catch((e) => { dbg("HANDLER_ERR id=" + id + " err=" + String(e)); });
    },
  };
};
`;
}

/**
 * Writes the OpenCode plugin file. Idempotent: skipped if the content is identical.
 */
function installOpenCodePlugin(configPath: string, parts: { cmd: string; args: string[] }): void {
  const content = buildOpenCodePlugin(parts);
  const changed = writeIfChanged(configPath, content);
  if (changed) {
    logger.info(`[hook] wrote OpenCode plugin → ${configPath}`);
  } else {
    logger.info(`[hook] OpenCode plugin up to date → ${configPath}`);
  }
}

// ─── OpenCode 2.0 (opencode2) plugin ─────────────────────────────────────────
//
// The V2 plugin API is completely incompatible with V1 (the loader rejects the V1 plugin format in V2, logging
// `Missing key at ["default"]["setup"]`): the module must default-export
// `{ id, setup }`, and event listening goes through the **async iterable stream** returned by
// `ctx.event.subscribe()` inside `setup(ctx)` (not a callback! callbacks are silently ignored). V2 plugin files live in the
// global discovery directory `~/.config/opencode/plugins/` (plural).
//
// V2 event shape: `{ id:'evt_…', created, type:'question.asked',
//   location:{ directory:'…' }, data:{ id:'que_…', sessionID:'ses_…', questions:[…], tool } }`
// (the openapi question.asked variant; the questions structure is the same as V1).
//
// Replying differs from V1:
//   - The endpoint is the **session-scoped** `POST {base}/api/session/{sessionID}/question/{requestID}/reply`
//     (body `{ answers: string[][] }`, success 204).
//   - The service address/credentials are discovered from a registration file: `$XDG_STATE_HOME/opencode/service.json` (default
//     `~/.local/state/opencode/service.json`) → `{ url, password }`, Basic auth with
//     the fixed username `opencode`. The opencode2 managed background service (`serve --service`) writes this
//     file; a `--standalone` private service does not register, so the plugin cannot read it → passthrough to the native picker.
//   - The `x-opencode-directory` header (= the event location.directory) is required: the shared service is a
//     "single server, multiple worktree instances" model; without it the reply is routed to the process.cwd() instance,
//     the request is not found → picker stuck forever.
function buildOpenCode2Plugin(parts: { cmd: string; args: string[] }): string {
  const cmdLit = JSON.stringify(parts.cmd);
  const argsLit = JSON.stringify(parts.args);
  return `// tgmux-ask opencode2 plugin
// Listens for the \`question.asked\` event fired by OpenCode 2.0's native \`question\` tool (event stream
// ctx.event.subscribe(), async iteration), forwards it to \`tgmux hook opencode2\` (Telegram Q&A),
// then POSTs the answer back to the session-scoped reply endpoint to unblock.
import { spawn } from "child_process";
import { readFileSync, appendFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const CMD = ${cmdLit};
const ARGS = ${argsLit};

// Diagnostic log: off by default; set TGMUX_OPENCODE_ASK_DEBUG=1 to write each step to
// ~/.tgmux/opencode2-ask-debug.log for debugging the ask chain (event→forward→reply).
const DBG_ON = !!process.env.TGMUX_OPENCODE_ASK_DEBUG;
const DBG = join(homedir(), ".tgmux", "opencode2-ask-debug.log");
function dbg(m) {
  if (!DBG_ON) return;
  try { appendFileSync(DBG, new Date().toISOString() + " " + m + "\\n"); } catch {}
}

// Async spawn of \`tgmux hook opencode2\`: feed the payload on stdin, collect stdout.
// Any failure resolves "" (= passthrough). The child has its own timeout (the hook client self-limits via
// TGMUX_ASK_TIMEOUT_MS); we add a 25h backstop kill here to avoid zombies (unref so it does not hold the event loop).
function askTgmux(payload) {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let child;
    try {
      child = spawn(CMD, ARGS, { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      return done("");
    }
    const backstop = setTimeout(() => { try { child.kill(); } catch {} done(""); }, 90000000);
    if (typeof backstop.unref === "function") backstop.unref();
    child.stdout.on("data", (d) => { out += d.toString("utf-8"); });
    child.on("error", () => { clearTimeout(backstop); done(""); });
    child.on("close", (code) => { clearTimeout(backstop); done(code === 0 ? out : ""); });
    // If the hook exits without reading stdin (or is killed), the write below reports EPIPE asynchronously; with no listener it would be thrown as a
    // process-level exception and crash OpenCode. The result is still given by close above (non-zero = passthrough).
    child.stdin.on("error", () => {});
    try { child.stdin.write(payload); child.stdin.end(); } catch { clearTimeout(backstop); done(""); }
  });
}

// Service registration file discovery: the managed background service (serve --service) writes { url, password } into
// $XDG_STATE_HOME/opencode/service.json (default ~/.local/state/opencode/service.json)
// -- only this one location is honored, no other fallback. The plugin runs inside the service process on the same host, so reading the file
// directly is enough; if unreadable (--standalone private service / first start) → null → passthrough to the native picker.
function readRegistration() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  try {
    const raw = readFileSync(join(state, "opencode", "service.json"), "utf8");
    const j = JSON.parse(raw);
    if (typeof j.url === "string" && j.url) return j;
  } catch {}
  return null;
}

// Post the answer back to OpenCode 2.0 to unblock. The x-opencode-directory header is required (multi-worktree
// routing), along with the Basic auth from the registration file.
${LOOPBACK_SAFE_FETCH_SNIPPET}
async function postReply(directory, sessionID, requestID, answers) {
  const reg = readRegistration();
  if (!reg) { dbg("NO_REGISTRATION id=" + requestID); return; }
  const headers = { "content-type": "application/json" };
  try {
    if (reg.password) headers.authorization = "Basic " + Buffer.from("opencode:" + reg.password, "utf-8").toString("base64");
  } catch {}
  if (directory) headers["x-opencode-directory"] = directory;
  const base = String(reg.url).replace(/\\/+$/, "");
  const url = base + "/api/session/" + encodeURIComponent(sessionID) + "/question/" + encodeURIComponent(requestID) + "/reply";
  dbg("POST_REPLY id=" + requestID + " url=" + url);
  try {
    const r = await loopbackSafeFetch(url, { method: "POST", headers, body: JSON.stringify({ answers }) });
    let txt = ""; try { txt = await r.text(); } catch {}
    dbg("REPLY_DONE id=" + requestID + " status=" + r.status + " body=" + txt.slice(0, 150));
    if (!r.ok) dbg("REPLY_NON_OK id=" + requestID + " status=" + r.status + " body=" + txt.slice(0, 150));
  } catch (e) { dbg("REPLY_ERR id=" + requestID + " err=" + String(e)); }
}

export default {
  id: "tgmux.ask",
  setup: async (ctx) => {
    dbg("PLUGIN_LOADED hasEvent=" + !!(ctx && ctx.event && typeof ctx.event.subscribe === "function"));
    if (!ctx || !ctx.event || typeof ctx.event.subscribe !== "function") return;
    const iterator = ctx.event.subscribe();
    const consume = async () => {
      for await (const ev of iterator) {
        if (!ev || ev.type !== "question.asked") continue;
        const data = ev.data || {};
        const id = data.id;
        const sessionID = data.sessionID;
        const questions = data.questions;
        const directory = (ev.location && ev.location.directory) || "";
        dbg("EVENT question.asked id=" + id + " sessionID=" + sessionID + " nQ=" + (Array.isArray(questions) ? questions.length : "?"));
        if (!id || !sessionID || !Array.isArray(questions) || questions.length === 0) { dbg("SKIP missing id/sessionID/questions"); continue; }
        // fire-and-forget: do not await, to avoid blocking event consumption (answering on Telegram can take very long).
        // The question blocks independently on the server; posting the answer via reply unblocks it.
        (async () => {
          const payload = JSON.stringify({
            hook_event_name: "question.asked",
            question_id: id,
            session_id: sessionID,
            tool_input: { questions },
          });
          dbg("SPAWN tgmux hook opencode2 id=" + id);
          const stdout = (await askTgmux(payload)).trim();
          dbg("HOOK_STDOUT id=" + id + " len=" + stdout.length + " body=" + stdout.slice(0, 300));
          if (!stdout) { dbg("PASSTHROUGH empty stdout id=" + id); return; } // passthrough/timeout → do not reply, leave it to the native picker
          let directive;
          try { directive = JSON.parse(stdout); } catch (e) { dbg("PARSE_FAIL id=" + id + " err=" + String(e)); return; }
          const answers = directive && directive.answers;
          if (!Array.isArray(answers)) { dbg("NO_ANSWERS id=" + id + " directive=" + JSON.stringify(directive).slice(0, 200)); return; }
          await postReply(directory, sessionID, id, answers);
        })().catch((e) => { dbg("HANDLER_ERR id=" + id + " err=" + String(e)); });
      }
    };
    consume().catch((e) => { dbg("STREAM_ERR " + String(e)); });
  },
};
`;
}

/**
 * Writes the OpenCode 2.0 plugin file (V2 plugin API). Idempotent: skipped if the content is identical.
 */
function installOpenCode2Plugin(configPath: string, parts: { cmd: string; args: string[] }): void {
  const content = buildOpenCode2Plugin(parts);
  const changed = writeIfChanged(configPath, content);
  if (changed) {
    logger.info(`[hook] wrote OpenCode 2.0 plugin → ${configPath}`);
  } else {
    logger.info(`[hook] OpenCode 2.0 plugin up to date → ${configPath}`);
  }
}

// ─── Grok hooks/*.json 格式 ───────────────────────────────────────────────────
//
// Grok discovers global hooks from `~/.grok/hooks/*.json` (always trusted).
// Schema:
//   { "hooks": { "SessionStart": [ { "hooks": [ { "type":"command", "command":"..." } ] } ] } }
// We only install SessionStart → `botmux session-ready` for the ready-gate.
// Grok has no AskUserQuestion-equivalent hook today, so ask still uses the
// botmux-ask skill / prompt catalog path.

function installGrokHooks(configPath: string, sessionStartCommand: string | undefined): void {
  if (!sessionStartCommand) {
    logger.info(`[hook] grok-hooks without sessionStartCommand, skipped → ${configPath}`);
    return;
  }
  const doc = {
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: sessionStartCommand,
              // Fail-open: Grok ignores hook failures for lifecycle events.
              // Exit 0 when BOTMUX_* env is missing so standalone `grok` is quiet.
            },
          ],
        },
      ],
    },
  };
  const content = JSON.stringify(doc, null, 2) + '\n';
  const changed = writeIfChanged(configPath, content);
  if (changed) {
    logger.info(`[hook] wrote Grok SessionStart ready hook → ${configPath}`);
  } else {
    logger.info(`[hook] Grok ready hook up to date → ${configPath}`);
  }
}

// ─── ZCode hooks.events 格式 ──────────────────────────────────────────────────
//
// ZCode reads lifecycle hooks from `~/.zcode/cli/config.json`:
//   { "hooks": { "enabled": true, "events": { "SessionStart": [ { "hooks": [
//       { "type": "process", "command": "<node>", "args": ["<cli.js>",
//         "zcode-session-hook"], "timeoutMs": 3000 } ] } ] } } }
//
// Why this exists: the bridge records the native session identity and the
// per-turn submit receipt. Without it `writeInput` never sees a receipt, so
// every message is reported as `submit_unconfirmed` while the PTY already ran
// it — and exact-resume loses the conversation on the next respawn. The bridge
// itself is `botmux zcode-session-hook` (a subcommand, not a .mjs file) so the
// invocation resolves identically under tsx / node dist / compiled binary:
// tsc does not copy .mjs into dist and the npm `files` whitelist excludes it,
// so a file-based bridge never lands on a clean install.
//
// Merge, never overwrite: the user's other events, other hook entries inside
// the same event, and every unrelated top-level key must survive. Entries
// carrying our bridge marker are replaced in place so re-running is idempotent
// and never stacks duplicate hooks.

const ZCODE_HOOK_MARKER = 'zcode-lifecycle-hook';
const ZCODE_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop'] as const;
const ZCODE_HOOK_TIMEOUT_MS = 3000;

interface ZcodeHookEntry {
  type?: string;
  command?: string;
  args?: string[];
  timeoutMs?: number;
}

interface ZcodeHookGroup {
  hooks?: ZcodeHookEntry[];
}

function isOurZcodeEntry(entry: ZcodeHookEntry): boolean {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.args) && entry.args.some(a => typeof a === 'string' && a.includes(ZCODE_HOOK_MARKER))) return true;
  // Older hand-installed configs pointed at the .mjs bridge in two shapes: as a
  // `process` entry (interpreter in `command`, bridge in `args` — covered
  // above) and as a bare `command` entry whose command IS the bridge path. The
  // latter must match too, or it survives alongside our new entry and the event
  // runs the bridge twice.
  return typeof entry.command === 'string' && entry.command.includes(ZCODE_HOOK_MARKER);
}

function installZcodeHooks(configPath: string, parts: { cmd: string; args: string[] }): void {
  // A corrupt config must never be rewritten from scratch: `readJsonFile`
  // returns null for both "missing" and "unparseable", and spreading that null
  // would silently drop the user's mcp/providers and every other top-level key.
  let existing: Record<string, any> = {};
  if (existsSync(configPath)) {
    const parsed = readJsonFile<Record<string, any>>(configPath);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      logger.warn(`[hook] ${configPath} is not a JSON object; not writing it (it would overwrite user settings). Fix the file first`);
      return;
    }
    existing = parsed;
  }
  const hooks = (existing.hooks && typeof existing.hooks === 'object' && !Array.isArray(existing.hooks))
    ? { ...existing.hooks }
    : {};
  const events = (hooks.events && typeof hooks.events === 'object' && !Array.isArray(hooks.events))
    ? { ...hooks.events }
    : {};

  const entry: ZcodeHookEntry = {
    type: 'process',
    command: parts.cmd,
    args: [...parts.args],
    timeoutMs: ZCODE_HOOK_TIMEOUT_MS,
  };

  for (const event of ZCODE_HOOK_EVENTS) {
    const groups: ZcodeHookGroup[] = Array.isArray(events[event]) ? [...events[event]] : [];
    // Drop our own previous registrations for this event, keep every foreign one.
    const cleaned: ZcodeHookGroup[] = [];
    for (const group of groups) {
      if (!group || typeof group !== 'object') continue;
      const inner = Array.isArray(group.hooks) ? group.hooks : [];
      const foreign = inner.filter(h => !isOurZcodeEntry(h));
      if (foreign.length === 0 && inner.some(h => isOurZcodeEntry(h))) continue;
      cleaned.push({ ...group, hooks: foreign });
    }
    cleaned.push({ hooks: [entry] });
    events[event] = cleaned;
  }

  hooks.events = events;
  // Never turn hooks ON behind the user's back: an explicit `enabled: false` is
  // their decision and also covers their own unrelated hooks. Ours are
  // registered anyway, so enabling later starts working with no second install.
  if (hooks.enabled === false) {
    logger.warn(`[hook] ${configPath} sets hooks.enabled to false; kept. ZCode lifecycle hooks are registered but will not run`);
  } else {
    hooks.enabled = true;
  }

  const content = JSON.stringify({ ...existing, hooks }, null, 2) + '\n';
  const changed = writeIfChanged(configPath, content);
  if (changed) {
    logger.info(`[hook] wrote ZCode lifecycle hooks (${ZCODE_HOOK_EVENTS.join('/')}) → ${configPath}`);
  } else {
    logger.info(`[hook] ZCode lifecycle hooks up to date → ${configPath}`);
  }
}

// ─── Antigravity hooks.json 格式 ──────────────────────────────────────────────
//
// agy reads global lifecycle hooks from `~/.gemini/config/hooks.json`; each
// top-level key is a named hook (merged with the others — the user's, a
// plugin's, another tool's):
//   { "botmux": { "PreToolUse": [ { "matcher": "ask_question",
//       "hooks": [ { "type": "command", "command": "…", "timeout": 90000 } ] } ] } }
// `--settings` rejects a `hooks` key ("unknown setting"), so there is no
// per-process scope: like Claude's settings.json hook, the global hook also
// runs in standalone agy, where `botmux hook antigravity` finds no session and
// prints nothing (agy then draws its own picker).
//
// agy differs from Claude in one way that shapes the command: a PreToolUse
// handler that exits non-zero, prints invalid JSON or is killed at its timeout
// FAILS the tool call (measured on 1.5.12). An uninstalled/moved botmux would
// otherwise break ask_question in every agy session, so the command checks
// its own files first; see antigravityHookCommand for why it then `exec`s.

/** Our named hook in agy's hooks.json. */
// tgmux: its own entry name (botmux's is 'botmux'), the same one `tgmux agy-hook install` uses.
export const ANTIGRAVITY_HOOK_NAME = 'tgmux';
export const ANTIGRAVITY_HOOK_INSTALL = { configPath: '~/.gemini/config/hooks.json', format: 'antigravity-hooks' } as const;
const ANTIGRAVITY_BOARD_SYNC_TIMEOUT_S = 9;
type ReadHookBots = () => readonly { cliId: string; steward?: StewardConfig }[];
/** agy kills the handler at this many seconds and fails the tool call. Above
 *  the hook client's own default ask wait (24h, cli.ts runHook), so the client
 *  answers "nobody answered" before agy kills it. */
const ANTIGRAVITY_HOOK_TIMEOUT_S = 90_000;

/** POSIX `sh -c` command for `botmux hook antigravity`.
 *
 *  `exec`: agy gives up on a handler (Esc, a stopped turn, its timeout) by
 *  SIGKILLing the process it started — only that one. Were the shell to stay
 *  in between, the hook client would survive as an orphan still holding its
 *  ask: the card would stay answerable and the next text in the thread would
 *  be read as the answer to a question nobody waits for (seen on 1.5.12).
 *
 *  The checks first: with the runtime or the script gone (a moved checkout,
 *  an uninstall) the command drains stdin and prints nothing — no decision,
 *  agy opens its own picker — instead of failing every ask_question. */
export function antigravityHookCommand(parts: { cmd: string; args: string[] }, boardSync = false): string {
  const checks = [...(boardSync ? ['[ -n "${BOTMUX_LARK_APP_ID:-}" ]'] : []), `[ -x ${shellQuote(parts.cmd)} ]`,
    ...parts.args.filter(arg => arg.startsWith('/')).map(arg => `[ -f ${shellQuote(arg)} ]`)];
  const run = [parts.cmd, ...parts.args].map(arg => /^[A-Za-z0-9_-]+$/.test(arg) ? arg : shellQuote(arg)).join(' ');
  const fallback = boardSync ? `; printf '{}\\n'` : '';
  return `if ${checks.join(' && ')}; then exec ${run}; fi; cat >/dev/null 2>&1 || :${fallback}`;
}

function installAntigravityHooks(configPath: string, parts: { cmd: string; args: string[] },
  readBots: ReadHookBots, ensureAsk: boolean): void {
  if (process.platform === 'win32') {
    // agy runs hook commands through cmd.exe there; the guard above is POSIX
    // sh, and a broken command would fail every ask_question.
    logger.info(`[hook] no Antigravity ask hook on Windows (the command is POSIX sh) → ${configPath}`);
    return;
  }
  if (!ensureAsk && !existsSync(configPath)
    && !readBots().some(bot => bot.cliId === 'antigravity' && stewardBoardSyncHookOn(bot.steward))) return;
  mkdirSync(dirname(configPath), { recursive: true });
  // Dashboard, daemon reload and session startup may arrive from different processes.
  withFileLockSync(configPath, () => writeAntigravityHooks(configPath, parts, readBots, ensureAsk));
}

function writeAntigravityHooks(configPath: string, parts: { cmd: string; args: string[] },
  readBots: ReadHookBots, ensureAsk: boolean): void {
  // Never rebuild a file agy (or the user) owns from scratch: an unparseable
  // one would lose every other named hook.
  let existing: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(configPath, 'utf-8').replace(/^\uFEFF/, '')); } catch { parsed = undefined; }
    if (!isRecord(parsed)) {
      logger.warn(`[hook] ${configPath} is not a JSON object; not writing it (it would overwrite user settings). Antigravity questions will not reach the chat`);
      return;
    }
    existing = parsed;
  }
  const previous = existing[ANTIGRAVITY_HOOK_NAME];
  const installed = isRecord(previous);
  let boardSync = false;
  try {
    boardSync = readBots().some(bot => stewardBoardSyncHookOn(bot.steward)
      && (ensureAsk || installed || bot.cliId === 'antigravity'));
  } catch (error) {
    if (!ensureAsk) throw error;
    logger.warn(`[hook] Antigravity board sync bot config unavailable: ${String(error)}`);
  }
  if (!ensureAsk && !boardSync && !(installed && (previous.PostToolUse || previous.Stop))) return;
  const spec: Record<string, unknown> = {
    // An explicit `"enabled": false` on our hook is the user's choice.
    ...(installed && previous.enabled === false ? { enabled: false } : {}),
    PreToolUse: [{
      matcher: 'ask_question',
      hooks: [{ type: 'command', command: antigravityHookCommand(parts), timeout: ANTIGRAVITY_HOOK_TIMEOUT_S }],
    }],
  };
  if (boardSync) {
    const handler = {
      type: 'command', command: antigravityHookCommand(antigravityBoardSyncHookCommandParts(), true),
      timeout: ANTIGRAVITY_BOARD_SYNC_TIMEOUT_S,
    };
    spec.PostToolUse = [{ matcher: 'run_command', hooks: [handler] }];
    spec.Stop = [handler];
  }
  const content = JSON.stringify({ ...existing, [ANTIGRAVITY_HOOK_NAME]: spec }, null, 2) + '\n';
  const changed = writeIfChanged(configPath, content);
  if (changed) {
    logger.info(`[hook] synced Antigravity hooks → ${configPath}`);
  } else {
    logger.info(`[hook] Antigravity hooks up to date → ${configPath}`);
  }
}

/** Reconcile the optional events without installing the ask hook on an unused CLI. */
export function syncAntigravityBoardSyncHooks(readBots: ReadHookBots): void {
  try {
    installAntigravityHooks(expandHome(ANTIGRAVITY_HOOK_INSTALL.configPath), hookCommandParts('antigravity'), readBots, false);
  } catch (error) {
    logger.warn(`[hook] Antigravity board sync install failed: ${String(error)}`);
  }
}

// ─── 主入口 ───────────────────────────────────────────────────────────────────

/**
 * 幂等地将 botmux ask hook 安装到指定 CLI 的配置文件。
 *
 * @param cliId - CLI 标识符（用于日志）
 * @param hookInstall - adapter 提供的安装描述（configPath + format）
 * @param hookCommand - botmux hook 子命令的完整调用字符串
 *                      例如："/usr/bin/node /path/to/cli.js hook claude-code"
 */
export function installHook(
  cliId: string,
  hookInstall: HookInstallConfig,
  hookCommand: string,
  readAntigravityBots: ReadHookBots = () => [],
): void {
  try {
    const configPath = expandHome(hookInstall.configPath);
    switch (hookInstall.format) {
      case 'claude-settings':
        installClaudeSettings(
          configPath,
          hookCommand,
          hookInstall.sessionStartCommand,
          hookInstall.inheritClaudeEnvFrom,
          hookInstall.userPromptSubmitCommand,
          hookInstall.inheritClaudeEnvExclude,
          hookInstall.stopFailureCommand,
          hookInstall.preCompactCommand,
        );
        break;
      case 'opencode-plugin':
        // OpenCode 插件走 argv parts（异步 spawn），不复用 shell 字符串，避免被 split 拆坏。
        installOpenCodePlugin(configPath, hookCommandParts(cliId));
        break;
      case 'opencode2-plugin':
        // OpenCode 2.0 插件走 argv parts（异步 spawn），新插件 API（见 buildOpenCode2Plugin）。
        installOpenCode2Plugin(configPath, hookCommandParts(cliId));
        break;
      case 'grok-hooks':
        // Grok has no ask-hook surface yet; only SessionStart ready-gate.
        installGrokHooks(configPath, hookInstall.sessionStartCommand);
        break;
      case 'zcode-hooks':
        // ZCode has no ask-hook surface: the bridge records session identity and
        // submit receipts, which is what makes submit confirmation work at all.
        installZcodeHooks(configPath, zcodeSessionHookCommandParts());
        break;
      case 'antigravity-hooks':
        // agy runs `sh -c` command strings: argv parts rendered with a guard.
        installAntigravityHooks(configPath, hookCommandParts(cliId), readAntigravityBots, true);
        break;
      default: {
        // TypeScript exhaustiveness（编译时保障，运行时防御）
        const _exhaustive: never = hookInstall.format;
        logger.warn(`[hook] unknown format: ${_exhaustive}, skipped ${cliId}`);
      }
    }
  } catch (err: any) {
    logger.warn(`[hook] install failed for ${cliId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}
