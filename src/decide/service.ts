/**
 * Decision board + steward (botmux decision-board.md, reduced to what Telegram needs).
 *
 * A session that needs a human call runs `tgmux decide ask` (IPC, turn-authenticated). The steward
 * bot posts a decision card with one inline button per option to the steward chat (config
 * `steward.chatId`; without one, to the asking chat). The owner answers on the card or on the
 * dashboard board (option + note); the answer goes back into the asking conversation as a new
 * message, so the agent never blocks while waiting.
 *
 *   "steward": { "enabled": true, "bot": "main", "chatId": 123456789, "owners": [123456789] }
 */
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import { ApiError, registerRoutes, sees, type RouteContext } from '../dashboard/routes.js';
import type { SessionExtender } from '../extension.js';
import { warn } from '../log.js';
import { t } from '../i18n/index.js';
import { withTargetLocale } from '../i18n/resolve.js';
import { escapeHtml } from '../render.js';
import type { SessionRec, Target } from '../store.js';
import type { Button, Transport } from '../transport.js';
import { DecisionStore, type Decision, type DecisionOption } from './store.js';

export interface StewardConfig {
  enabled?: boolean;
  /** The steward bot (default: the primary bot). */
  bot?: string;
  /** Where decision cards go (usually the owner's private chat with the steward bot). */
  chatId?: number;
  threadId?: number;
  /** Who may answer (default: the steward bot's admins, else its allowed users). */
  owners?: number[];
  /** Max open decisions per session (default 10). */
  maxPendingPerSession?: number;
}

declare module '../config.js' {
  interface Config {
    // ---- decision board (src/decide/)
    steward?: StewardConfig;
  }
}

export interface AskInput {
  question: string;
  options: string[];
  recommend?: string;
  reason?: string;
  context?: string;
  key?: string;
}

export interface DecideDeps {
  cfg: Config;
  home: string;
  primaryBot: string;
  tx: Transport;
  /** Deliver a message into a conversation (Manager.onMessage). */
  deliver: (target: Target, text: string, fromId?: number) => Promise<void>;
  sessionActive: (sessionId: string) => boolean;
  adminsOf: (bot: string) => number[];
  allowedOf: (bot: string) => number[];
  /** Dashboard base URL for card links, if reachable from Telegram. */
  boardUrl?: () => string | undefined;
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,7}$/;

/** "A=do X → result" → { key: 'A', label: 'do X → result' }; without "=" keys are A, B, C … */
export function parseOptions(raw: string[]): DecisionOption[] {
  const out: DecisionOption[] = [];
  for (const [i, o] of raw.entries()) {
    const m = /^([A-Za-z0-9][A-Za-z0-9_-]{0,7})\s*[=:：]\s*([\s\S]+)$/.exec(o.trim());
    const key = m ? m[1] : String.fromCharCode(65 + i);
    const label = (m ? m[2] : o).trim().slice(0, 300);
    if (!label) throw new Error(t('chat.decide.optEmpty', { n: i + 1 }));
    if (out.some((x) => x.key.toLowerCase() === key.toLowerCase())) throw new Error(t('chat.decide.optDup', { key }));
    out.push({ key, label });
  }
  return out;
}

let current: DecisionStore | undefined;
/** Bot that asked for a decision (dashboard/scope.ts). */
export const decisionBot = (id: string): string | undefined => current?.get(id)?.bot;

export class DecisionService {
  readonly store: DecisionStore;

  constructor(private d: DecideDeps) {
    this.store = new DecisionStore(d.home);
  }

  get steward(): StewardConfig | undefined {
    const s = this.d.cfg.steward;
    return s && s.enabled !== false ? s : undefined;
  }

  get stewardBot(): string {
    return this.steward?.bot ?? this.d.primaryBot;
  }

  /** Where a decision's card goes. */
  cardTarget(dec: Decision): Target {
    const s = this.steward;
    if (s?.chatId) return { chatId: s.chatId, ...(s.threadId ? { threadId: s.threadId } : {}), bot: this.stewardBot };
    return dec.target;
  }

  owners(dec?: Decision): number[] {
    const s = this.steward;
    if (s?.owners?.length) return s.owners;
    const bot = s?.chatId ? this.stewardBot : (dec?.bot ?? this.stewardBot);
    const admins = this.d.adminsOf(bot);
    return admins.length ? admins : this.d.allowedOf(bot);
  }

  canAnswer(userId: number, dec?: Decision): boolean {
    return this.owners(dec).includes(userId);
  }

  list(q: { state?: string; sessionId?: string } = {}): Decision[] {
    return this.store
      .all()
      .filter((x) => (!q.state || q.state === 'all' || x.state === q.state) && (!q.sessionId || x.sessionId === q.sessionId))
      .sort((a, b) => (a.state === 'pending' ? 0 : 1) - (b.state === 'pending' ? 0 : 1) || b.createdAt - a.createdAt);
  }

  // ------------------------------------------------------------ card

  cardHtml(dec: Decision): string {
    const head = dec.state === 'pending' ? t('chat.decide.card.pending') : dec.state === 'answered' ? t('chat.decide.card.answered') : t('chat.decide.card.cancelled');
    const lines = [`${head} · #${dec.id}`, '', `<b>${escapeHtml(dec.question)}</b>`];
    if (dec.context) lines.push('', escapeHtml(dec.context.slice(0, 1200)));
    if (dec.options.length) {
      lines.push('');
      for (const o of dec.options) lines.push(`<b>${escapeHtml(o.key)}.</b> ${escapeHtml(o.label)}${dec.recommend === o.key ? t('chat.decide.card.recommended') : ''}`);
    }
    if (dec.reason) lines.push('', t('chat.decide.card.reason', { reason: escapeHtml(dec.reason.slice(0, 600)) }));
    const where = [dec.bot, dec.sessionTitle || dec.agent, dec.target.chatId > 0 ? t('chat.decide.card.private') : t('chat.decide.card.chat', { id: dec.target.chatId, topic: dec.target.threadId ? ` / ${dec.target.threadId}` : '' })].filter(Boolean).join(' · ');
    lines.push('', t('chat.decide.card.from', { where: escapeHtml(where) }));
    if (dec.answer) {
      const opt = dec.options.find((o) => o.key === dec.answer!.choice);
      const who = dec.answer.byName || (dec.answer.by ? String(dec.answer.by) : '');
      const via = { telegram: 'Telegram', dashboard: t('chat.decide.via.dashboard'), cli: t('chat.decide.via.cli') }[dec.answer.via];
      lines.push('', t('chat.decide.card.decision', { choice: opt ? `${escapeHtml(opt.key)}. ${escapeHtml(opt.label)}` : t('chat.decide.card.textOnly') }));
      if (dec.answer.text) lines.push(`📝 ${escapeHtml(dec.answer.text.slice(0, 1500))}`);
      lines.push(`<i>${escapeHtml(who)}${who ? ' · ' : ''}${via}</i>`);
      if (dec.delivery) lines.push(dec.delivery.ok ? t('chat.decide.card.delivered') : t('chat.decide.card.deliveryFailed', { error: escapeHtml(dec.delivery.error ?? '') }));
    }
    const url = this.d.boardUrl?.();
    if (url && dec.state === 'pending') lines.push(t('chat.decide.card.boardLink', { url: escapeHtml(url) }));
    return lines.join('\n');
  }

  private buttons(dec: Decision): Button[][] | undefined {
    if (dec.state !== 'pending') return undefined;
    const rows: Button[][] = dec.options.map((o, i) => [{ text: `${dec.recommend === o.key ? '⭐ ' : ''}${o.key}. ${o.label}`.slice(0, 60), data: `dc:a:${dec.id}:${i}` }]);
    rows.push([{ text: t('chat.decide.btn.skip'), data: `dc:s:${dec.id}` }]);
    return rows;
  }

  private async postCard(dec: Decision): Promise<void> {
    const target = this.cardTarget(dec);
    // i18n: the card is shown in its own chat (the steward's or the asking one), whoever triggered it.
    return withTargetLocale(target, () => this.postCardIn(dec, target));
  }

  private async postCardIn(dec: Decision, target: Target): Promise<void> {
    const html = this.cardHtml(dec);
    if (dec.card) {
      try {
        await this.d.tx.edit(dec.card.target, dec.card.messageId, html, { buttons: this.buttons(dec) ?? [] });
        return;
      } catch {}
    }
    try {
      const messageId = await this.d.tx.send(target, html, { buttons: this.buttons(dec) });
      if (messageId) this.store.update(dec.id, (x) => (x.card = { target, messageId }));
    } catch (e: any) {
      warn('decide: card', e?.message);
    }
  }

  private async refreshCard(id: string): Promise<void> {
    const dec = this.store.get(id);
    if (!dec?.card) return;
    const card = dec.card;
    await withTargetLocale(card.target, () => this.d.tx.edit(card.target, card.messageId, this.cardHtml(dec), { buttons: this.buttons(dec) ?? [] })).catch((e) => warn('decide: card edit', e?.message));
  }

  // ------------------------------------------------------------ actions

  async ask(rec: SessionRec, bot: string, a: AskInput): Promise<{ id: string; updated: boolean; card: Target }> {
    const question = String(a.question ?? '').trim();
    if (!question) throw new Error(t('chat.decide.err.noQuestion'));
    if (question.length > 2000) throw new Error(t('chat.decide.err.tooLong'));
    const options = parseOptions((a.options ?? []).map(String));
    if (options.length < 1 || options.length > 8) throw new Error(t('chat.decide.err.optCount'));
    const recommend = a.recommend ? options.find((o) => o.key.toLowerCase() === String(a.recommend).toLowerCase())?.key : undefined;
    if (a.recommend && !recommend) throw new Error(t('chat.decide.err.badRecommend', { key: a.recommend }));
    if (a.key !== undefined && !/^[\w:.#/-]{1,80}$/.test(String(a.key))) throw new Error(t('chat.decide.err.badKey'));
    const max = this.steward?.maxPendingPerSession ?? 10;
    const open = this.store.all().filter((x) => x.sessionId === rec.id && x.state === 'pending');
    const updating = !!a.key && open.some((x) => x.key === a.key);
    if (!updating && open.length >= max) throw new Error(t('chat.decide.err.tooMany', { n: open.length }));
    const { decision, updated } = this.store.upsert({
      sessionId: rec.id,
      bot,
      target: rec.target,
      ...(rec.title ? { sessionTitle: rec.title } : {}),
      agent: rec.agent,
      question,
      options,
      ...(recommend ? { recommend } : {}),
      ...(a.reason ? { reason: String(a.reason).slice(0, 1000) } : {}),
      ...(a.context ? { context: String(a.context).slice(0, 4000) } : {}),
      ...(a.key ? { key: String(a.key) } : {}),
    });
    audit('decision.ask', { id: decision.id, session: rec.id, updated });
    await this.postCard(decision);
    return { id: decision.id, updated, card: this.cardTarget(decision) };
  }

  /** Record an answer and route it into the asking conversation. */
  async answer(id: string, a: { choice?: string; text?: string; by?: number; byName?: string; via: 'telegram' | 'dashboard' | 'cli' }): Promise<Decision> {
    const cur = this.store.get(id);
    if (!cur) throw new Error(t('chat.decide.err.notFound', { id }));
    if (cur.state !== 'pending') throw new Error(cur.state === 'answered' ? t('chat.decide.err.hasAnswer') : t('chat.decide.err.cancelled'));
    const choice = a.choice ? cur.options.find((o) => o.key.toLowerCase() === a.choice!.toLowerCase())?.key : undefined;
    if (a.choice && !choice) throw new Error(t('chat.decide.err.noOption', { key: a.choice }));
    const text = a.text?.trim().slice(0, 4000) || undefined;
    if (!choice && !text) throw new Error(t('chat.decide.err.needAnswer'));
    const dec = this.store.update(id, (x) => {
      x.state = 'answered';
      x.answer = { ...(choice ? { choice } : {}), ...(text ? { text } : {}), ...(a.by ? { by: a.by } : {}), ...(a.byName ? { byName: a.byName.slice(0, 64) } : {}), via: a.via, at: Date.now() };
    })!;
    audit('decision.answer', { id, via: a.via, by: a.by });
    await this.deliver(dec);
    return this.store.get(id)!;
  }

  async skip(id: string, by?: number): Promise<Decision> {
    const cur = this.store.get(id);
    if (!cur || cur.state !== 'pending') throw new Error(t('chat.decide.err.handled'));
    const dec = this.store.update(id, (x) => {
      x.state = 'cancelled';
      x.answer = { text: t('chat.decide.skipText'), ...(by ? { by } : {}), via: 'telegram', at: Date.now() };
    })!;
    await this.deliver(dec);
    return this.store.get(id)!;
  }

  /** The asking session withdrew it (no message back). */
  async cancel(id: string): Promise<Decision> {
    const dec = this.store.update(id, (x) => {
      if (x.state === 'pending') x.state = 'cancelled';
    });
    if (!dec) throw new Error(t('chat.decide.err.notFound', { id }));
    audit('decision.cancel', { id });
    await this.refreshCard(id);
    return dec;
  }

  messageFor(dec: Decision): string {
    const opt = dec.options.find((o) => o.key === dec.answer?.choice);
    const lines = [t('chat.decide.msg.head', { id: dec.id }), t('chat.decide.msg.question', { q: dec.question })];
    if (dec.state === 'cancelled') lines.push(t('chat.decide.msg.skipped'));
    else lines.push(t('chat.decide.msg.decision', { choice: opt ? `${opt.key} — ${opt.label}` : t('chat.decide.msg.noChoice') }));
    if (dec.answer?.text && dec.state !== 'cancelled') lines.push(t('chat.decide.msg.note', { text: dec.answer.text }));
    if (!this.d.sessionActive(dec.sessionId)) lines.push(t('chat.decide.msg.newSession'));
    lines.push(t('chat.decide.msg.continue'));
    return lines.join('\n');
  }

  async deliver(dec: Decision): Promise<void> {
    let delivery: Decision['delivery'];
    try {
      await this.d.deliver(dec.target, withTargetLocale(dec.target, () => this.messageFor(dec)), dec.answer?.by);
      delivery = { ok: true, at: Date.now() };
    } catch (e: any) {
      delivery = { ok: false, at: Date.now(), error: String(e?.message || e).slice(0, 200) };
      warn(`decide: deliver ${dec.id}`, delivery.error);
    }
    this.store.update(dec.id, (x) => (x.delivery = delivery));
    await this.refreshCard(dec.id);
  }

  async redeliver(id: string): Promise<Decision> {
    const dec = this.store.get(id);
    if (!dec || dec.state === 'pending') throw new Error(t('chat.decide.err.redeliver'));
    await this.deliver(dec);
    return this.store.get(id)!;
  }

  // ------------------------------------------------------------ Telegram

  /** Inline button `dc:a:<id>:<i>` (answer) / `dc:s:<id>` (skip). */
  async callback(data: string, userId: number): Promise<string> {
    const m = /^dc:(a|s):([0-9a-f]{8})(?::(\d))?$/.exec(data);
    if (!m) return t('chat.decide.cb.unknown');
    const dec = this.store.get(m[2]);
    if (!dec) return t('chat.decide.cb.gone');
    if (!this.canAnswer(userId, dec)) return t('chat.decide.cb.ownerOnly');
    if (dec.state !== 'pending') return t('chat.decide.err.handled');
    try {
      if (m[1] === 's') {
        await this.skip(dec.id, userId);
        return t('chat.decide.cb.skipped');
      }
      const o = dec.options[Number(m[3])];
      if (!o) return t('chat.decide.cb.noOption');
      await this.answer(dec.id, { choice: o.key, by: userId, via: 'telegram' });
      return t('chat.decide.cb.chosen', { key: o.key });
    } catch (e: any) {
      return e?.message || String(e);
    }
  }

  /** `/decisions [<id>]`: pending list, or re-post one card. */
  async command(target: Target, arg: string, userId: number): Promise<string> {
    const id = arg.trim().replace(/^#/, '');
    if (id) {
      const dec = this.store.get(id);
      if (!dec) return t('chat.decide.cmd.notFound');
      if (!this.canAnswer(userId, dec)) return t('chat.decide.cmd.ownerOnly');
      await this.d.tx.send(target, this.cardHtml(dec), { buttons: this.buttons(dec) });
      return '';
    }
    const pending = this.list({ state: 'pending' }).filter((x) => this.canAnswer(userId, x));
    if (!pending.length) return t('chat.decide.cmd.none');
    const lines = [t('chat.decide.cmd.title', { n: pending.length })];
    for (const x of pending.slice(0, 20)) lines.push(t('chat.decide.cmd.item', { id: x.id, q: escapeHtml(x.question.slice(0, 80)), bot: escapeHtml(x.bot), title: x.sessionTitle ? ` · ${escapeHtml(x.sessionTitle)}` : '' }));
    lines.push('', t('chat.decide.cmd.hint'));
    return lines.join('\n');
  }

  // ------------------------------------------------------------ sessions

  /** Tells every session about `tgmux decide`; the steward's own session also learns `list --all`. */
  extender(): SessionExtender {
    return ({ rec, bot }) => {
      if (!this.steward) return undefined;
      const s = this.steward;
      const isSteward = bot === this.stewardBot && (!s.chatId || (rec.target.chatId === s.chatId && (s.threadId ?? 0) === (rec.target.threadId ?? 0)));
      const lines = [
        'When the user must make a call you should not make yourself (irreversible, costly, or several valid directions), ask with',
        '  tgmux decide ask "<question>" --option "A=<choice → consequence>" --option "B=…" [--recommend A --reason "…"] [--context "…"]',
        `The owner gets a decision card; the answer arrives later as a new message ("${t('chat.decide.msg.head', { id: 'id' })}"), so end your turn after asking. tgmux decide list / cancel <id> manage your open ones.`,
      ];
      if (isSteward && s.chatId) lines.push('You are the steward: decisions from all sessions are collected in this chat. `tgmux decide list --all` lists every open one.');
      return { systemExtra: lines.join('\n'), claudeArgs: ['--allowedTools', 'Bash(tgmux decide:*)'] };
    };
  }

  /** IPC `op: decide` from a session (auth done by the caller). */
  async ipc(req: any, rec: SessionRec, bot: string): Promise<unknown> {
    switch (req.action) {
      case 'ask':
        return this.ask(rec, bot, req);
      case 'list': {
        const s = this.steward;
        const isSteward = bot === this.stewardBot && !!s?.chatId && rec.target.chatId === s.chatId;
        const list = req.all && isSteward ? this.list({ state: req.state ?? 'pending' }) : this.list({ state: req.state ?? 'all', sessionId: rec.id });
        return list.slice(0, 50).map((x) => ({ id: x.id, state: x.state, question: x.question, options: x.options, recommend: x.recommend, answer: x.answer, createdAt: x.createdAt, bot: x.bot, sessionTitle: x.sessionTitle }));
      }
      case 'cancel': {
        const dec = this.store.get(String(req.id ?? ''));
        if (!dec || dec.sessionId !== rec.id) throw new Error(t('chat.decide.err.cancelOwn'));
        return this.cancel(dec.id);
      }
      default:
        throw new Error(`unknown decide action ${req.action}`);
    }
  }

  // ------------------------------------------------------------ dashboard

  registerApi(): void {
    const view = (x: Decision) => ({ ...x, activeSession: this.d.sessionActive(x.sessionId) });
    /** As the owner of the session: whoever may answer may also withdraw it or send the answer again. */
    const mine = (c: RouteContext): Decision => {
      const dec = this.store.get(c.params.id);
      if (!dec) throw new ApiError(404, t('chat.decide.api.notFound'));
      if (c.who.role !== 'owner' && !(c.who.userId && this.canAnswer(c.who.userId, dec))) throw new ApiError(403, t('chat.decide.cb.ownerOnly'));
      return dec;
    };
    /** Viewers: which question is open and what was chosen, not what people wrote about it. */
    const shown = (c: RouteContext, x: Decision) =>
      c.who.role !== 'viewer' ? view(x) : { ...view(x), context: undefined, reason: undefined, answer: x.answer && { ...x.answer, text: undefined }, delivery: x.delivery && { ...x.delivery, error: undefined } };
    current = this.store;
    registerRoutes('/api/decisions', [
      { method: 'GET', path: '', role: 'viewer', handler: (c) => ({ decisions: this.list({ state: c.url.searchParams.get('state') ?? 'all' }).filter((x) => sees(c, x.bot)).map((x) => shown(c, x)), steward: this.steward && sees(c, this.stewardBot) ? { bot: this.stewardBot, chatId: this.steward.chatId ?? null } : null }) },
      {
        method: 'POST',
        path: '/:id/answer',
        body: true,
        handler: async (c) => {
          const dec = mine(c);
          try {
            return view(await this.answer(dec.id, { choice: c.body?.choice || undefined, text: c.body?.text || undefined, by: c.who.userId, byName: c.who.userId ? undefined : t('chat.decide.dashboardName'), via: 'dashboard' }));
          } catch (e: any) {
            throw new ApiError(400, e?.message || String(e));
          }
        },
      },
      {
        method: 'POST',
        path: '/:id/cancel',
        handler: async (c) => {
          const dec = mine(c);
          try {
            return view(await this.cancel(dec.id));
          } catch (e: any) {
            throw new ApiError(400, e?.message || String(e));
          }
        },
      },
      {
        method: 'POST',
        path: '/:id/redeliver',
        handler: async (c) => {
          const dec = mine(c);
          try {
            return view(await this.redeliver(dec.id));
          } catch (e: any) {
            throw new ApiError(400, e?.message || String(e));
          }
        },
      },
    ]);
  }
}
