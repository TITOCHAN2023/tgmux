import { driverKind } from './config.js';
import os from 'node:os';
import path from 'node:path';
import { audit } from './audit.js';
import type { BotHub, BotSpec, RemoteBot } from './bots.js';
import type { Config } from './config.js';
import { expandHome } from './config.js';
import type { HubClient } from './history/hub-client.js';
import { warn } from './log.js';
import { escapeHtml } from './render.js';
import type { Store, Target } from './store.js';
import { t } from './i18n/index.js';

/**
 * Daemon glue for the data features (history search, hub roster, workflows, schedule
 * effort, /context-sharing), kept out of cli.ts so that file only gets small hooks.
 */

export function workflowsDir(cfg: Pick<Config, 'workflows'>, home: string): string {
  return cfg.workflows?.dir ? path.resolve(expandHome(cfg.workflows.dir)) : path.join(home, 'workflows');
}

/** Can this agent take --reasoning-effort? Only rejects known-incompatible combinations. */
export function effortCheck(cfg: Pick<Config, 'agents'>, agent: string | undefined, effort: string): string | undefined {
  if (!agent) return undefined; // the chat's agent decides at run time; unsupported drivers ignore it
  const d = driverKind(cfg.agents[agent]);
  if (d === 'claude-tmux' || d === 'claude-stream') return effort === 'minimal' ? t('integrations.effort.claudeNoMinimal') : undefined;
  if (d === 'codex-tmux' || d === 'codex-app') return effort === 'max' ? t('integrations.effort.codexNoMax') : undefined;
  return t('integrations.effort.unsupported', { agent });
}

/** `/context-sharing on|off|default|status` (alias `/context_sharing`): chat-level group context switch. */
export async function contextSharingCommand(o: {
  target: Target;
  arg: string;
  userId: number;
  cfg: Config;
  store: Store;
  primaryBot: string;
  historyOn: boolean;
  botHub: BotHub;
}): Promise<string> {
  const { target, cfg, store } = o;
  const sub = o.arg.trim().toLowerCase() || 'status';
  if (target.chatId >= 0) return t('integrations.contextSharing.groupOnly');
  if (!o.historyOn) return t('integrations.contextSharing.historyOff');
  const globalOn = cfg.groupContext?.enabled !== false;
  if (sub === 'on' || sub === 'off' || sub === 'default' || sub === 'reset') {
    const v = sub === 'on' ? true : sub === 'off' ? false : undefined;
    store.setChatSettings(target.chatId, { contextSharing: v }, o.primaryBot);
    audit('chat.context_sharing', { chatId: target.chatId, value: v ?? 'default', userId: o.userId });
  } else if (sub !== 'status') return t('integrations.contextSharing.usage');
  const chat = store.chatSettings(target.chatId, o.primaryBot).contextSharing;
  const on = chat ?? globalOn;
  const rows = await o.botHub.list(target);
  const privacy = rows
    .map((r) => {
      const rt = o.botHub.runtime(r.name);
      return rt?.canReadAll === false ? t('integrations.contextSharing.privacy', { bot: r.username ? '@' + r.username : r.name }) : '';
    })
    .filter(Boolean);
  return [
    t('integrations.contextSharing.status', {
      state: t(on ? 'integrations.contextSharing.on' : 'integrations.contextSharing.off'),
      source: chat === undefined ? t('integrations.contextSharing.global', { value: globalOn }) : t('integrations.contextSharing.chat'),
    }),
    on ? t('integrations.contextSharing.explain') : '',
    privacy.length ? t('integrations.contextSharing.privacyNote', { bots: privacy.map(escapeHtml).join(t('integrations.contextSharing.listSep')) }) : '',
    t('integrations.contextSharing.edits'),
    t('integrations.contextSharing.switch'),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Register this daemon's bots at the hub (now and every 10 minutes) and list the other
 * machines' bots (cached for a minute).
 */
export function rosterSync(o: { hub: HubClient; cfg: Config; specs: BotSpec[]; botHub: BotHub; historyBot: (name: string) => string }): {
  list: () => Promise<RemoteBot[]>;
  /** Bots of other machines as last listed; never waits for the hub (undefined list = not asked yet). */
  known: () => RemoteBot[];
  stop: () => void;
} {
  const machine = (o.cfg.hub?.machineName || os.hostname()).replace(/[^\w.@-]/g, '-').slice(0, 64) || 'tgmux';
  const beat = () => {
    const bots = o.specs
      .filter((sp) => o.botHub.runtime(sp.name))
      .map((sp) => ({
        id: o.historyBot(sp.name),
        name: sp.name,
        username: o.botHub.runtime(sp.name)?.username,
        agent: sp.defaultAgent ?? o.cfg.defaultAgent,
        ...(sp.capabilities?.length ? { capabilities: sp.capabilities } : {}),
        ...(sp.description ? { description: sp.description } : {}),
        ...(o.cfg.hub?.acceptHandoffs === true ? { acceptsHandoff: true } : {}),
      }));
    if (bots.length) void o.hub.registerBots(machine, bots).catch((e) => warn('hub roster register:', e?.message || e));
  };
  const first = setTimeout(beat, 3000);
  first.unref?.();
  const timer = setInterval(beat, 10 * 60_000);
  timer.unref?.();
  let cache: { at: number; v: RemoteBot[] } | undefined;
  const list = async () => {
    if (cache && Date.now() - cache.at < 60_000) return cache.v;
    const v = await o.hub.listBots();
    cache = { at: Date.now(), v };
    return v;
  };
  // ---- hand-offs from other machines: one long poll at a time, only when this machine opted in
  let stopped = false;
  const waits = new Set<NodeJS.Timeout>();
  const pause = (ms: number) =>
    new Promise<void>((r) => {
      const w = setTimeout(() => (waits.delete(w), r()), ms);
      w.unref?.();
      waits.add(w);
    });
  const pickUp = async () => {
    let ack: string[] = [];
    let wait = 5_000;
    await pause(5_000);
    while (!stopped) {
      const ids = o.specs.filter((sp) => o.botHub.runtime(sp.name)?.id !== undefined).map((sp) => o.historyBot(sp.name));
      if (!ids.length) {
        await pause(5_000);
        continue;
      }
      try {
        const items = await o.hub.inbox(ids, ack, 20_000);
        ack = [];
        wait = 5_000;
        for (const i of items) {
          ack.push(i.id); // delivered or refused: either way it is dealt with
          if (stopped) return;
          await o.botHub.receive(i).catch((e) => warn('hand-off from the hub:', e?.message || e));
        }
      } catch (e: any) {
        warn(`hub hand-offs: ${e?.message || e}; trying again in ${wait / 1000} s`);
        await pause(wait);
        wait = Math.min(wait * 2, 5 * 60_000);
      }
    }
  };
  if (o.cfg.hub?.acceptHandoffs === true) void pickUp();
  return {
    list,
    known: () => {
      void list().catch(() => {});
      return cache?.v ?? [];
    },
    stop: () => {
      stopped = true;
      for (const w of waits) clearTimeout(w);
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
