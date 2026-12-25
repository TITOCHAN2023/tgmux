/**
 * Which bot a token belongs to, and what happens to the bots already set up when a new one is stored.
 *
 * The number before the colon of a token is the bot's id: a renewed token of the same bot keeps it,
 * another bot's token has another. Storing another bot's token as `bot-token` takes the main bot
 * offline with all its groups at the next restart, so everything that stores one asks here first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadBotToken, resolveBots, tokenEnvKey, type BotSpec } from './bots.js';
import { envFileValue, loadStoredToken, paths, type Config } from './config.js';

export const botIdOf = (token: string): string | undefined => /^(\d+):/.exec(token.trim())?.[1];

/** The main bot's token as the service sees it. Not TGMUX_BOT_TOKEN of this shell: that may be the new one. */
export function currentMainToken(): string | undefined {
  try {
    return envFileValue('TGMUX_BOT_TOKEN') ?? loadStoredToken();
  } catch {
    return undefined;
  }
}

function tokenOf(spec: BotSpec): string | undefined {
  if (spec.primary && spec.tokenSecret === 'bot-token') return currentMainToken();
  try {
    return loadBotToken(spec);
  } catch {
    return undefined;
  }
}

/** The configured bot this token belongs to, if any (`except`: leave this one out). */
export function ownerOf(cfg: Pick<Config, 'bots'>, token: string, except?: string): string | undefined {
  const id = botIdOf(token);
  if (!id) return undefined;
  return resolveBots(cfg).find((s) => s.name !== except && botIdOf(tokenOf(s) ?? '') === id)?.name;
}

/**
 * Storing `token` for the bot `name` (default: the main bot):
 *   ok     nothing stored yet, or a new token of the same bot
 *   taken  it is another configured bot's token; two bots cannot poll with one token
 *   other  a different bot would take this one's place
 */
export function tokenChange(cfg: Pick<Config, 'bots'>, token: string, name?: string): { kind: 'ok' } | { kind: 'taken'; owner: string } | { kind: 'other'; oldId: string; groups: number } {
  const specs = resolveBots(cfg);
  const spec = specs.find((s) => (name === undefined ? s.primary : s.name === name));
  const owner = ownerOf(cfg, token, spec?.name);
  if (owner) return { kind: 'taken', owner };
  const oldId = spec && botIdOf(tokenOf(spec) ?? '');
  if (!oldId || oldId === botIdOf(token)) return { kind: 'ok' };
  return { kind: 'other', oldId, groups: groupsOf(spec!.name) };
}

/** Groups this bot has sessions or /g spaces in: what goes silent when it is replaced. */
export function groupsOf(bot: string): number {
  const ids = new Set<number>();
  const read = (file: string): any => {
    try {
      return JSON.parse(fs.readFileSync(path.join(paths.home, file), 'utf8'));
    } catch {
      return {};
    }
  };
  for (const s of Object.values(read('state.json').sessions ?? {}) as any[]) if ((s?.target?.bot ?? 'main') === bot && s.target?.chatId < 0) ids.add(s.target.chatId);
  for (const g of Object.values(read('groups.json').groups ?? {}) as any[]) if (g?.bot === bot && g.chatId < 0) ids.add(g.chatId);
  return ids.size;
}

/** The env file line that wins over what was just stored for this bot, if there is one with another token. */
export function envOverride(token: string, name?: string): string | undefined {
  const key = name === undefined ? 'TGMUX_BOT_TOKEN' : tokenEnvKey(name);
  const v = envFileValue(key);
  return v && v !== token.trim() ? key : undefined;
}
