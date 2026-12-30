/**
 * Bring a bot that `tgmux setup --add-bot` just wrote to config.json online in the running daemon,
 * without touching the other bots or their sessions. Removing a bot or changing its token still
 * needs a restart.
 *
 * The caller names the bot only; its settings and token come from the files on this host.
 */
import fs from 'node:fs';
import { botIdOf } from './bot-token.js';
import { loadBotToken, resolveBots, type BotSpec } from './bots.js';
import { ensureHome, paths, type BotConfig, type Config } from './config.js';
import { t } from './i18n/index.js';
import { callIpc } from './ipc.js';
import { knownAgents } from './known-agents.js';
import { checkBotToken, type TokenCheck } from './probe.js';
import { readHostToken } from './api/tokens.js';

export interface LiveBots {
  cfg: Config;
  /** Shared with every part of the daemon that lists bots: changed in place. */
  specs: BotSpec[];
  tokens: Map<string, string>;
  /** Connect it to Telegram. Rejects when it cannot. */
  start: (spec: BotSpec, token: string) => Promise<void>;
  /** Undo what `start` left behind. */
  forget: (name: string) => void;
  check?: (token: string) => Promise<TokenCheck>;
}

const numbers = (v: unknown): number[] | undefined => (Array.isArray(v) ? v.map(Number).filter(Number.isFinite) : undefined);

function configured(name: string): { entry: BotConfig; spec: BotSpec; first: string } {
  const raw = JSON.parse(fs.readFileSync(paths.config, 'utf8')) as { bots?: BotConfig[] };
  const list = resolveBots(raw);
  const i = list.findIndex((s) => s.name === name);
  if (i < 0 || !raw.bots?.[i]) throw new Error(t('cli.addBot.notConfigured', { name }));
  // As loadConfig reads it: ids are compared as numbers.
  const entry = { ...raw.bots[i] };
  for (const k of ['admins', 'allowedUsers'] as const) if (numbers(entry[k])) entry[k] = numbers(entry[k]);
  return { entry, spec: list[i], first: list[0].name };
}

/** One at a time: two calls for the same bot must not both start it. */
export function botAdder(d: LiveBots): (name: string) => Promise<{ name: string; username: string }> {
  let last: Promise<unknown> = Promise.resolve();
  const add = async (wanted: string) => {
    const name = wanted.trim().toLowerCase();
    if (d.specs.some((s) => s.name === name)) throw new Error(t('cli.addBot.running', { name }));
    const { entry, spec, first } = configured(name);
    if (spec.primary || first !== d.specs[0].name) throw new Error(t('cli.addBot.mainChanged'));
    const agent = spec.defaultAgent;
    if (agent && !d.cfg.agents[agent]) {
      const known = knownAgents(new Set([agent]))[agent];
      if (!known) throw new Error(t('cli.addBot.noAgent', { agent }));
      d.cfg.agents[agent] = known;
    }
    const token = loadBotToken(spec);
    const owner = [...d.tokens].find(([, x]) => botIdOf(x) === botIdOf(token))?.[0];
    if (owner) throw new Error(t('cli.setup.tokenTaken', { name: owner }));
    // Connecting retries a dead network for ever: ask once first, with a limit.
    const me = await (d.check ?? checkBotToken)(token);
    if (!me.ok) throw new Error(me.error);

    const before = d.cfg.bots;
    d.cfg.bots = [...(before?.length ? before : [{ name: first }]), entry];
    d.specs.push(spec);
    d.tokens.set(name, token);
    try {
      await d.start(spec, token);
    } catch (e: any) {
      d.specs.splice(d.specs.indexOf(spec), 1);
      d.tokens.delete(name);
      d.cfg.bots = before;
      d.forget(name);
      throw new Error(String(e?.message || e).split(token).join('<token>'));
    }
    return { name, username: me.username };
  };
  return (name) => {
    const p = last.then(() => add(name));
    last = p.catch(() => {});
    return p;
  };
}

/** `tgmux setup`: tell the running daemon about the new bot. */
export function addBotToDaemon(name: string): Promise<{ name: string; username: string }> {
  ensureHome();
  return callIpc(paths.sock, { op: 'add-bot', name, host: readHostToken(paths.run) } as any, 60_000) as Promise<{ name: string; username: string }>;
}
