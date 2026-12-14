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
  const d = cfg.agents[agent]?.driver;
  if (d === 'claude-tmux' || d === 'claude-stream') return effort === 'minimal' ? 'Claude 的 --effort 沒有 minimal（可用 low / medium / high / xhigh / max）' : undefined;
  if (d === 'codex-tmux' || d === 'codex-app') return effort === 'max' ? 'Codex 的思考強度沒有 max（可用 minimal / low / medium / high / xhigh）' : undefined;
  return `agent「${agent}」不支援 --reasoning-effort（目前只有 Claude、Codex）`;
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
  if (target.chatId >= 0) return '群組近況共享只用在群組；私聊沒有要補看的訊息。';
  if (!o.historyOn) return '訊息紀錄已關閉（history.enabled = false），群組近況共享無法使用。';
  const globalOn = cfg.groupContext?.enabled !== false;
  if (sub === 'on' || sub === 'off' || sub === 'default' || sub === 'reset') {
    const v = sub === 'on' ? true : sub === 'off' ? false : undefined;
    store.setChatSettings(target.chatId, { contextSharing: v }, o.primaryBot);
    audit('chat.context_sharing', { chatId: target.chatId, value: v ?? 'default', userId: o.userId });
  } else if (sub !== 'status') return '用法：/context-sharing on | off | default | status';
  const chat = store.chatSettings(target.chatId, o.primaryBot).contextSharing;
  const on = chat ?? globalOn;
  const rows = await o.botHub.list(target);
  const privacy = rows
    .map((r) => {
      const rt = o.botHub.runtime(r.name);
      return rt?.canReadAll === false ? `${r.username ? '@' + r.username : r.name}（隱私模式開啟：只收得到指令、@ 和回覆它的訊息）` : '';
    })
    .filter(Boolean);
  return [
    `群組近況共享：<b>${on ? '開啟' : '關閉'}</b>（${chat === undefined ? `沿用全域設定 groupContext.enabled = ${globalOn}` : '這個聊天室的設定'}）`,
    on ? '被叫到時，bot 會先看到自己上次發言後錯過的群組訊息（含其他 bot 的回覆），標成背景資料。' : '',
    privacy.length ? `注意：${privacy.map(escapeHtml).join('、')}。在 @BotFather 關閉隱私模式或設為群組管理員，才看得到其他訊息。` : '',
    '已編輯的訊息會以新內容出現；Telegram 不會通知 bot 訊息被刪除，已刪除的訊息會留在近況裡直到過期。',
    '切換：/context-sharing on | off | default',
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
      }));
    if (bots.length) void o.hub.registerBots(machine, bots).catch((e) => warn('hub roster register:', e?.message || e));
  };
  const first = setTimeout(beat, 3000);
  first.unref?.();
  const timer = setInterval(beat, 10 * 60_000);
  timer.unref?.();
  let cache: { at: number; v: RemoteBot[] } | undefined;
  return {
    list: async () => {
      if (cache && Date.now() - cache.at < 60_000) return cache.v;
      const v = await o.hub.listBots();
      cache = { at: Date.now(), v };
      return v;
    },
    stop: () => {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
