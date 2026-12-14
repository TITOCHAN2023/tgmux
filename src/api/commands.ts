import crypto from 'node:crypto';
import path from 'node:path';
import { audit } from '../audit.js';
import type { AgentSpec } from '../config.js';
import { escapeHtml } from '../render.js';
import { listHistory, listPanes, type HistoryItem, type PaneInfo, type TmuxExec } from '../runners/adopt.js';
import { SkillManager } from '../skills/index.js';
import { keyOf, type SessionRec, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import type { AdoptRegistry } from './runner-wrap.js';

/**
 * Chat commands of the integrations package: /adopt, /detach, /skills (and /tts from src/voice).
 *
 * /adopt                 list tmux panes running this chat's CLI + recent resumable conversations (buttons)
 * /adopt <session:w.p>   bridge that pane (send-keys in, screen out; the pane is never killed)
 * /adopt <cli session id> resume a Claude / Codex conversation from disk as a normal session
 * /detach                drop the bridge; the CLI keeps running
 */

export interface CommandDeps {
  store: Store;
  tx: Transport;
  agents: Record<string, AgentSpec>;
  agentFor: (t: Target) => string;
  closeById: (id: string, by: string) => Promise<boolean>;
  adopted: AdoptRegistry;
  skills: SkillManager;
  tmux?: TmuxExec;
  history?: (kind: 'claude' | 'codex') => HistoryItem[];
}

type Candidate = { kind: 'pane'; pane: PaneInfo } | { kind: 'history'; item: HistoryItem };

/** Which CLI family an agent belongs to (for matching panes / history). */
export function cliFamily(spec: AgentSpec | undefined): string | undefined {
  if (!spec) return undefined;
  if (spec.driver === 'claude-tmux' || spec.driver === 'claude-stream') return 'claude';
  if (spec.driver === 'codex-tmux' || spec.driver === 'codex-app') return 'codex';
  return path.basename(spec.command[0] ?? '');
}

const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 60 ? `${m} 分鐘前` : m < 48 * 60 ? `${Math.round(m / 60)} 小時前` : `${Math.round(m / 1440)} 天前`;
};

export class IntegrationCommands {
  private picks = new Map<string, { target: Target; userId: number; items: Candidate[]; at: number }>();

  constructor(private d: CommandDeps) {}

  private family(t: Target): { agent: string; family?: string; spec?: AgentSpec } {
    const agent = this.d.agentFor(t);
    const spec = this.d.agents[agent];
    return { agent, spec, family: cliFamily(spec) };
  }

  async candidates(t: Target): Promise<Candidate[]> {
    const { family } = this.family(t);
    const known = new Set(Object.values(this.d.adopted.all()).map((a) => a.pane));
    const panes = (await listPanes(this.d.tmux)).filter((p) => p.cli === family && !known.has(p.target));
    const out: Candidate[] = panes.map((pane) => ({ kind: 'pane', pane }));
    if (family === 'claude' || family === 'codex') {
      const mine = new Set(this.d.store.listActive().map((r) => r.cliSessionId).filter(Boolean));
      const hist = (this.d.history ?? ((k) => listHistory(k)))(family).filter((h) => !mine.has(h.id));
      out.push(...hist.slice(0, 10).map((item) => ({ kind: 'history' as const, item })));
    }
    return out;
  }

  async adopt(t: Target, arg: string, userId: number): Promise<string> {
    const { agent, spec, family } = this.family(t);
    if (spec?.sandbox) return '這個 agent 開了檔案沙盒：沙盒只能在啟動時套上，無法接入已在執行的 CLI。直接傳訊息會以沙盒方式開新會話。';
    const cur = this.d.store.activeFor(keyOf(t));
    if (cur && this.d.adopted.get(cur.id)) return `這裡已經接入 <code>${escapeHtml(this.d.adopted.get(cur.id)!)}</code>；先 /detach 再切換。`;
    const a = arg.trim();
    if (!a) {
      const items = await this.candidates(t);
      if (!items.length) return `沒有找到可接入的 ${escapeHtml(family ?? agent)}：本機 tmux 裡沒有在跑的 pane，也沒有可恢復的歷史會話。\n也可以直接 /adopt &lt;session:window.pane&gt; 或 /adopt &lt;CLI 會話 id&gt;。`;
      const tok = crypto.randomBytes(4).toString('hex');
      this.picks.set(tok, { target: t, userId, items, at: Date.now() });
      for (const [k, v] of this.picks) if (Date.now() - v.at > 30 * 60_000) this.picks.delete(k);
      const rows = items.map((c, i) => [{ text: c.kind === 'pane' ? `🟢 ${c.pane.target} ${path.basename(c.pane.cwd)}`.slice(0, 60) : `🕘 ${c.item.title ?? c.item.id.slice(0, 8)} · ${ago(c.item.mtime)}`.slice(0, 60), data: `adp:${tok}:${i}` }]);
      const lines = items.map((c, i) => (c.kind === 'pane' ? `${i + 1}. 🟢 <code>${escapeHtml(c.pane.target)}</code> ${escapeHtml(c.pane.cli ?? '')} · <code>${escapeHtml(c.pane.cwd)}</code>` : `${i + 1}. 🕘 ${escapeHtml(c.item.title ?? '')} · <code>${escapeHtml(c.item.cwd ?? '')}</code> · ${ago(c.item.mtime)}`));
      await this.d.tx.send(t, `📡 <b>選擇要接入的 ${escapeHtml(family ?? agent)} 會話</b>\n🟢 執行中（橋接原終端，原行程照常執行）　🕘 歷史（用 --resume 重新啟動）\n\n${lines.join('\n')}`, { buttons: rows });
      return '';
    }
    if (/^[\w.-]+:\d+(\.\d+)?$/.test(a) || /^%\d+$/.test(a)) {
      const panes = await listPanes(this.d.tmux);
      const p = panes.find((x) => x.target === a || x.paneId === a || x.target === `${a}.0`);
      if (!p) return `找不到執行中的 CLI pane <code>${escapeHtml(a)}</code>（tmux list-panes -a 看得到嗎？pane 裡要跑著 CLI）。`;
      if (p.cli !== family) return `pane <code>${escapeHtml(a)}</code> 跑的是 ${escapeHtml(p.cli ?? '?')}，這裡的 agent 是 ${escapeHtml(family ?? agent)}；請對同類 CLI 的 bot 或先 /agent 切換。`;
      return this.adoptPane(t, p, agent);
    }
    if (/^[0-9a-zA-Z_-]{8,}$/.test(a)) {
      const known = this.d.store.find(a);
      if (known) {
        if (keyOf(known.target) === keyOf(t)) return '這是這裡自己的 tgmux 會話；用 /resume 恢復它。';
        return '這是其他聊天的 tgmux 會話，不會搬過來；請到原聊天室用 /resume。';
      }
      const kind = family === 'codex' ? 'codex' : 'claude';
      const item = (this.d.history ?? ((k) => listHistory(k, 200)))(kind).find((h) => h.id === a || h.id.startsWith(a));
      return this.resumeHistory(t, item ?? { kind, id: a, mtime: Date.now() }, agent);
    }
    return '用法：/adopt、/adopt &lt;session:window.pane&gt;、/adopt &lt;CLI 會話 id&gt;';
  }

  private async closeCurrent(t: Target): Promise<void> {
    const cur = this.d.store.activeFor(keyOf(t));
    if (cur) await this.d.closeById(cur.id, '/adopt');
  }

  private async adoptPane(t: Target, p: PaneInfo, agent: string): Promise<string> {
    await this.closeCurrent(t);
    const rec = this.d.store.create(t, p.cwd || process.cwd(), agent);
    this.d.store.update(rec, { title: `adopt ${p.target}` });
    this.d.adopted.set(rec.id, p.target, p.cli);
    audit('session.adopt', { session: rec.id, pane: p.target, cli: p.cli });
    return `📡 已接入 <code>${escapeHtml(p.target)}</code>（${escapeHtml(p.cli ?? '')}，<code>${escapeHtml(p.cwd)}</code>）。\n這裡的訊息會直接輸入到那個終端，畫面上的新內容會同步回來（基本橋接：只看畫面）。/detach 斷開，CLI 照常執行。`;
  }

  private async resumeHistory(t: Target, h: HistoryItem, agent: string): Promise<string> {
    await this.closeCurrent(t);
    const rec: SessionRec = this.d.store.create(t, h.cwd || process.cwd(), agent);
    this.d.store.update(rec, { cliSessionId: h.id, ...(h.title ? { title: h.title.slice(0, 50) } : {}) });
    audit('session.adopt_history', { session: rec.id, cliSessionId: h.id });
    return `🕘 已恢復 ${escapeHtml(h.kind)} 會話 <code>${escapeHtml(h.id.slice(0, 8))}</code>${h.cwd ? `（<code>${escapeHtml(h.cwd)}</code>）` : ''}；下一則訊息會用 --resume 接續。`;
  }

  /** Inline button `adp:<tok>:<i>` (only the user who asked may pick). */
  async onButton(data: string, userId: number): Promise<string> {
    const m = /^adp:([0-9a-f]{8}):(\d+)$/.exec(data);
    const pick = m ? this.picks.get(m[1]) : undefined;
    if (!m || !pick) return '這張選單已失效，請重新 /adopt';
    if (pick.userId && pick.userId !== userId) return '只有發起 /adopt 的人能選';
    const c = pick.items[Number(m[2])];
    if (!c) return '沒有這個選項';
    this.picks.delete(m[1]);
    const { agent } = this.family(pick.target);
    const html = c.kind === 'pane' ? await this.adoptPane(pick.target, c.pane, agent) : await this.resumeHistory(pick.target, c.item, agent);
    await this.d.tx.send(pick.target, html).catch(() => {});
    return c.kind === 'pane' ? '已接入' : '已恢復';
  }

  async detach(t: Target): Promise<string> {
    const cur = this.d.store.activeFor(keyOf(t));
    const pane = cur ? this.d.adopted.get(cur.id) : undefined;
    if (!cur || !pane) return '這裡沒有 /adopt 接入的會話。';
    this.d.adopted.delete(cur.id);
    await this.d.closeById(cur.id, '/detach');
    audit('session.detach', { session: cur.id, pane });
    return `⏏ 已斷開 <code>${escapeHtml(pane)}</code>；本機的 CLI 繼續執行。`;
  }

  skills(): string {
    const l = this.d.skills.list();
    if (!l.length) return '還沒有用 tgmux 安裝的 skill。主機上：<code>tgmux skills add &lt;目錄或 git URL&gt;</code>';
    return `<b>已安裝的 skills</b>\n${l.map((s) => `• <code>${escapeHtml(s.name)}</code>（${s.targets.join(', ')}）${s.description ? ` ${escapeHtml(s.description.slice(0, 80))}` : ''}`).join('\n')}`;
  }
}
