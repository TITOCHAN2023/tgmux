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
