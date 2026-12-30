/** Per-bot chat options: `bots[].x` wins over the global `x` (src/config.ts ChatOptions). */
import type { ChatOptions, Config } from '../config.js';

export type OptCfg = Pick<Config, 'bots'> & ChatOptions;

export function botEntry(cfg: Pick<Config, 'bots'>, bot?: string) {
  if (!bot) return undefined;
  return cfg.bots?.find((b) => String(b.name).toLowerCase() === bot.toLowerCase());
}

export function opt<K extends keyof ChatOptions>(cfg: OptCfg, bot: string | undefined, key: K): ChatOptions[K] {
  const own = botEntry(cfg, bot)?.[key];
  return (own !== undefined ? own : cfg[key]) as ChatOptions[K];
}

/** Number list option (ids may be written as strings in config.json). */
export function idList(v: unknown): number[] {
  return (Array.isArray(v) ? v : []).map(Number).filter((n) => Number.isSafeInteger(n));
}

/**
 * A per-bot list counts only when it is a non-empty array (botmux bot-allowlist: "configured" =
 * length > 0). `[]` or a missing list means the bot shares the daemon's global list, so pairing
 * with any bot of the daemon lets the user use every bot without an explicit list of its own.
 */
export function ownList(v: unknown): v is number[] {
  return Array.isArray(v) && v.length > 0;
}

/** Does this agent run in a sandbox for this bot: its own setting, or the bot's assistant mode, which forces one? */
export function runsSandboxed(cfg: OptCfg & { agents?: Record<string, { sandbox?: unknown }> }, agent: string, bot: string | undefined): boolean {
  return !!cfg.agents?.[agent]?.sandbox || !!opt(cfg, bot, 'assistantMode');
}
