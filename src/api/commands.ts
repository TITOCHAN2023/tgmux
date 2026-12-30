import { driverKind } from '../config.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { audit } from '../audit.js';
import type { AgentSpec } from '../config.js';
import { escapeHtml } from '../render.js';
import { listHistory, listPanes, type HistoryItem, type PaneInfo, type TmuxExec } from '../runners/adopt.js';
import { SkillManager } from '../skills/index.js';
import { botOf, keyOf, type SessionRec, type Store, type Target } from '../store.js';
import type { Transport } from '../transport.js';
import type { AdoptRegistry } from './runner-wrap.js';
import { t as tr } from '../i18n/index.js';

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
  /** The agent runs in a sandbox for this bot, whatever its own setting says (assistant mode). */
  sandboxed?: (t: Target, agent: string) => boolean;
}

type Candidate = { kind: 'pane'; pane: PaneInfo } | { kind: 'history'; item: HistoryItem };

/** Which CLI family an agent belongs to (for matching panes / history). */
export function cliFamily(spec: AgentSpec | undefined): string | undefined {
  if (!spec) return undefined;
  if (driverKind(spec) === 'claude-tmux' || spec.driver === 'claude-stream') return 'claude';
  if (driverKind(spec) === 'codex-tmux' || spec.driver === 'codex-app') return 'codex';
  return path.basename(spec.command[0] ?? '');
}

const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 60 ? tr('integrations.adopt.ago.minutes', { n: m }) : m < 48 * 60 ? tr('integrations.adopt.ago.hours', { n: Math.round(m / 60) }) : tr('integrations.adopt.ago.days', { n: Math.round(m / 1440) });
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
      const mine = new Set(this.taken(t));
      const hist = (this.d.history ?? ((k) => listHistory(k)))(family).filter((h) => !mine.has(h.id));
      out.push(...hist.slice(0, 10).map((item) => ({ kind: 'history' as const, item })));
    }
    return out;
  }

  /** CLI conversations that belong to tgmux sessions: running ones, and every one of another bot. */
  private taken(t: Target): string[] {
    return this.d.store.listAll().filter((r) => r.status === 'active' || botOf(r.target) !== botOf(t)).map((r) => r.cliSessionId ?? '').filter(Boolean);
  }

  async adopt(t: Target, arg: string, userId: number): Promise<string> {
    const { agent, spec, family } = this.family(t);
    if (spec?.sandbox || this.d.sandboxed?.(t, agent)) return tr('integrations.adopt.sandbox');
    const cur = this.d.store.activeFor(keyOf(t));
    if (cur && this.d.adopted.get(cur.id)) return tr('integrations.adopt.already', { pane: escapeHtml(this.d.adopted.get(cur.id)!) });
    const a = arg.trim();
    if (!a) {
      const items = await this.candidates(t);
      if (!items.length) return tr('integrations.adopt.none', { agent: escapeHtml(family ?? agent) });
      const tok = crypto.randomBytes(4).toString('hex');
      this.picks.set(tok, { target: t, userId, items, at: Date.now() });
      for (const [k, v] of this.picks) if (Date.now() - v.at > 30 * 60_000) this.picks.delete(k);
      const rows = items.map((c, i) => [{ text: c.kind === 'pane' ? `🟢 ${c.pane.target} ${path.basename(c.pane.cwd)}`.slice(0, 60) : `🕘 ${c.item.title ?? c.item.id.slice(0, 8)} · ${ago(c.item.mtime)}`.slice(0, 60), data: `adp:${tok}:${i}` }]);
      const lines = items.map((c, i) => (c.kind === 'pane' ? `${i + 1}. 🟢 <code>${escapeHtml(c.pane.target)}</code> ${escapeHtml(c.pane.cli ?? '')} · <code>${escapeHtml(c.pane.cwd)}</code>` : `${i + 1}. 🕘 ${escapeHtml(c.item.title ?? '')} · <code>${escapeHtml(c.item.cwd ?? '')}</code> · ${ago(c.item.mtime)}`));
      await this.d.tx.send(t, tr('integrations.adopt.pick', { agent: escapeHtml(family ?? agent), lines: lines.join('\n') }), { buttons: rows });
      return '';
    }
    if (/^[\w.-]+:\d+(\.\d+)?$/.test(a) || /^%\d+$/.test(a)) {
      const panes = await listPanes(this.d.tmux);
      const p = panes.find((x) => x.target === a || x.paneId === a || x.target === `${a}.0`);
      if (!p) return tr('integrations.adopt.paneNotFound', { pane: escapeHtml(a) });
      if (p.cli !== family) return tr('integrations.adopt.wrongCli', { pane: escapeHtml(a), cli: escapeHtml(p.cli ?? '?'), agent: escapeHtml(family ?? agent) });
      if (Object.values(this.d.adopted.all()).some((x) => x.pane === p.target)) return tr('integrations.adopt.otherChat');
      return this.adoptPane(t, p, agent);
    }
    if (/^[0-9a-zA-Z_-]{8,}$/.test(a)) {
      const known = this.d.store.find(a);
      if (known) {
        if (keyOf(known.target) === keyOf(t)) return tr('integrations.adopt.ownSession');
        return tr('integrations.adopt.otherChat');
      }
      const kind = family === 'codex' ? 'codex' : 'claude';
      const item = (this.d.history ?? ((k) => listHistory(k, 200)))(kind).find((h) => h.id === a || h.id.startsWith(a));
      if (this.taken(t).some((id) => id === (item?.id ?? a) || id.startsWith(a))) return tr('integrations.adopt.otherChat');
      return this.resumeHistory(t, item ?? { kind, id: a, mtime: Date.now() }, agent);
    }
    return tr('integrations.adopt.usage');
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
    return tr('integrations.adopt.adopted', { pane: escapeHtml(p.target), cli: escapeHtml(p.cli ?? ''), cwd: escapeHtml(p.cwd) });
  }

  private async resumeHistory(t: Target, h: HistoryItem, agent: string): Promise<string> {
    await this.closeCurrent(t);
    const rec: SessionRec = this.d.store.create(t, h.cwd || process.cwd(), agent);
    this.d.store.update(rec, { cliSessionId: h.id, ...(h.title ? { title: h.title.slice(0, 50) } : {}) });
    audit('session.adopt_history', { session: rec.id, cliSessionId: h.id });
    return tr('integrations.adopt.resumed', { kind: escapeHtml(h.kind), id: escapeHtml(h.id.slice(0, 8)), cwd: h.cwd ? tr('integrations.adopt.resumedCwd', { cwd: escapeHtml(h.cwd) }) : '' });
  }

  /** Bot and chat of an `adp:` menu. */
  buttonOwner(data: string): { bot: string; chatId: number } | undefined {
    const pick = data.startsWith('adp:') ? this.picks.get(data.split(':')[1]) : undefined;
    return pick && { bot: botOf(pick.target), chatId: pick.target.chatId };
  }

  /** Inline button `adp:<tok>:<i>` (only the user who asked may pick). */
  async onButton(data: string, userId: number): Promise<string> {
    const m = /^adp:([0-9a-f]{8}):(\d+)$/.exec(data);
    const pick = m ? this.picks.get(m[1]) : undefined;
    if (!m || !pick) return tr('integrations.adopt.menuExpired');
    if (pick.userId && pick.userId !== userId) return tr('integrations.adopt.notYours');
    const c = pick.items[Number(m[2])];
    if (!c) return tr('integrations.adopt.noOption');
    this.picks.delete(m[1]);
    const { agent, spec } = this.family(pick.target);
    if (spec?.sandbox || this.d.sandboxed?.(pick.target, agent)) return tr('integrations.adopt.sandboxToast'); // changed since the menu was sent
    const html = c.kind === 'pane' ? await this.adoptPane(pick.target, c.pane, agent) : await this.resumeHistory(pick.target, c.item, agent);
    await this.d.tx.send(pick.target, html).catch(() => {});
    return tr(c.kind === 'pane' ? 'integrations.adopt.toastAdopted' : 'integrations.adopt.toastResumed');
  }

  async detach(t: Target): Promise<string> {
    const cur = this.d.store.activeFor(keyOf(t));
    const pane = cur ? this.d.adopted.get(cur.id) : undefined;
    if (!cur || !pane) return tr('integrations.adopt.noBridge');
    this.d.adopted.delete(cur.id);
    await this.d.closeById(cur.id, '/detach');
    audit('session.detach', { session: cur.id, pane });
    return tr('integrations.adopt.detached', { pane: escapeHtml(pane) });
  }

  skills(): string {
    const l = this.d.skills.list();
    if (!l.length) return tr('integrations.skills.none');
    return `${tr('integrations.skills.title')}\n${l.map((s) => `${tr('integrations.skills.item', { name: escapeHtml(s.name), targets: s.targets.join(', ') })}${s.description ? ` ${escapeHtml(s.description.slice(0, 80))}` : ''}`).join('\n')}`;
  }
}
