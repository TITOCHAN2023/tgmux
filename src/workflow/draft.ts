import crypto from 'node:crypto';
import { audit } from '../audit.js';
import { t } from '../i18n/index.js';
import { localeForTarget, withTargetLocale } from '../i18n/resolve.js';
import { warn } from '../log.js';
import { escapeHtml } from '../render.js';
import { readNoFollow, writePrivateFileAtomic } from '../secure-fs.js';
import { botOf, type Target } from '../store.js';
import type { Button } from '../transport.js';
import { describeDef } from './board.js';
import type { TurnResult, WorkflowEngine } from './engine.js';
import { defToJson, extractJson, NAME_RE, saveWorkflow, validateWorkflow, WorkflowError, type WorkflowDef } from './spec.js';

/**
 * Ad-hoc workflows: `/workflow new <目標>` (botmux `/workflow <目標>`).
 *
 *   goal ─► the chat's agent session gets the drafting brief: clarify (one question at a time,
 *           with a suggested answer), then write the spec and submit it with
 *           `tgmux workflow draft <id> --file spec.json` (or end a reply with a ```json block)
 *       ─► confirmation card: the DAG summary + ▶️ 開始執行 / ✏️ 修改 / 💾 存到流程庫 / ✖️ 取消
 *       ─► ✏️: the person's reply goes back to the agent, which submits a new revision
 *       ─► ▶️: an engine run from the inline definition (the run keeps the definition, so
 *              `/workflow save <runId> <名稱>` can store it in the library later).
 *
 * botmux runs Gate-1 (requirements) and an architect pass as separate steps; here the
 * drafting agent does both in its own conversation and the card is the single gate.
 */

export interface Draft {
  id: string;
  goal: string;
  target: Target;
  createdBy: { via: 'telegram' | 'session' | 'host' | 'dashboard'; userId?: number; sessionId?: string };
  createdAt: number;
  updatedAt: number;
  status: 'drafting' | 'ready' | 'started' | 'saved' | 'cancelled';
  /** Authoring JSON of the last valid submission. */
  spec?: Record<string, unknown>;
  name?: string;
  revisions: number;
  cardId?: number;
  runId?: string;
  savedAs?: string;
  lastError?: string;
}

export interface DraftDeps {
  file: string;
  engine: WorkflowEngine;
  libraryDir: string;
  deliver: (target: Target, text: string, o: { notice?: string; fromId?: number }) => Promise<TurnResult | void>;
  send: (target: Target, html: string, buttons?: Button[][]) => Promise<number>;
  edit: (target: Target, messageId: number, html: string, buttons?: Button[][]) => Promise<void>;
  /** Bots of this daemon (name, agent) and agent names, for the brief. */
  bots: () => { name: string; agent?: string; description?: string }[];
  agents: () => string[];
  /** 💾 on the card: who may write the library. */
  canWriteLibrary?: (userId: number, bot?: string) => boolean;
  now?: () => number;
}

const MAX_DRAFTS = 50;
const EDIT_TTL = 15 * 60_000;

/** The definition cheat sheet given to the drafting agent (current locale). */
export function draftGuide(): string {
  return t('workflow.draft.guide');
}

export class DraftService {
  private drafts: Draft[] = [];
  private edits = new Map<number, { draft: string; chatId: number; threadId?: number; exp: number }>();
  private now: () => number;

  constructor(private d: DraftDeps) {
    this.now = d.now ?? Date.now;
    try {
      const raw = readNoFollow(d.file);
      if (raw.trim()) {
        const v = JSON.parse(raw);
        if (Array.isArray(v?.drafts)) this.drafts = v.drafts;
      }
    } catch (e: any) {
      if (e?.code !== 'ENOENT') warn('workflow drafts: cannot read', e?.message || e);
    }
    d.engine.textHooks.push((m) => this.route(m));
  }

  list(filter?: (x: Draft) => boolean): Draft[] {
    return this.drafts.filter((x) => !filter || filter(x)).slice().reverse();
  }

  get(ref: string): Draft {
    const hit = this.drafts.find((x) => x.id === ref) ?? (ref.length >= 4 ? this.drafts.filter((x) => x.id.startsWith(ref)) : []).at(0);
    if (!hit) throw new WorkflowError(t('workflow.err.draftNotFound', { id: ref }), 'not_found');
    return hit;
  }

  /** The newest open draft of a chat (for `tgmux workflow draft` without an id). */
  latestFor(t: Target): Draft | undefined {
    return this.list((x) => x.target.chatId === t.chatId && botOf(x.target) === botOf(t) && (x.status === 'drafting' || x.status === 'ready'))[0];
  }

  private save(): void {
    if (this.drafts.length > MAX_DRAFTS) this.drafts.splice(0, this.drafts.length - MAX_DRAFTS);
    try {
      writePrivateFileAtomic(this.d.file, JSON.stringify({ version: 1, drafts: this.drafts }));
    } catch (e: any) {
      warn('workflow drafts: cannot write', e?.message || e);
    }
  }

  /** The drafting brief for the agent, in the chat's locale. */
  brief(dr: Draft): string {
    return withTargetLocale(dr.target, () => {
      const sep = t('workflow.listSep');
      const bots = this.d.bots().map((b) => `${b.name}${b.agent ? t('workflow.paren', { text: b.agent }) : ''}${b.description ? t('workflow.colon', { text: b.description }) : ''}`);
      return [
        t('workflow.draft.briefHead', { id: dr.id }),
        dr.goal,
        '',
        t('workflow.draft.briefAsk'),
        t('workflow.draft.briefCompose'),
        t('workflow.draft.briefSubmit', { id: dr.id }),
        t('workflow.draft.briefRetry'),
        '',
        t('workflow.draft.briefBots', { bots: bots.join(sep) || t('workflow.draft.onlyYou'), agents: this.d.agents().join(sep) }),
        '',
        draftGuide(),
      ].join('\n');
    });
  }

  async create(o: { goal: string; target: Target; createdBy: Draft['createdBy'] }): Promise<Draft> {
    const goal = o.goal.trim().slice(0, 4000);
    if (!goal) throw new WorkflowError(t('workflow.draft.usageNew'));
    const open = this.drafts.filter((x) => x.status === 'drafting').length;
    if (open >= 10) throw new WorkflowError(t('workflow.draft.tooMany'));
    const dr: Draft = { id: crypto.randomBytes(3).toString('hex'), goal, target: { ...o.target, bot: botOf(o.target) }, createdBy: o.createdBy, createdAt: this.now(), updatedAt: this.now(), status: 'drafting', revisions: 0 };
    this.drafts.push(dr);
    this.save();
    audit('workflow.draft', { draft: dr.id, chatId: dr.target.chatId, via: o.createdBy.via, userId: o.createdBy.userId });
    const r = await this.d.deliver(dr.target, this.brief(dr), { notice: t('workflow.draft.notice', { id: dr.id }, localeForTarget(dr.target)), fromId: o.createdBy.userId });
    // Fallback: a ```json block in the reply of this first turn counts as a submission.
    if (r?.output) {
      void r.output.then((out) => {
        if (dr.status !== 'drafting' || dr.revisions) return;
        const j = extractJson(out);
        if (j && Array.isArray((j as any).nodes ?? (j as any).steps)) this.submit(dr.id, j).catch((e) => void this.d.send(dr.target, t('workflow.draft.badJson', { id: dr.id, error: escapeHtml(e?.message || String(e)) }, localeForTarget(dr.target))).catch(() => {}));
      });
    }
    return dr;
  }

  /** The agent hands in a spec (text or object); returns a summary for it. Throws with the problems. */
  async submit(ref: string, spec: unknown): Promise<{ draft: Draft; summary: string }> {
    const dr = this.get(ref);
    if (dr.status !== 'drafting' && dr.status !== 'ready') throw new WorkflowError(t(dr.status === 'started' ? 'workflow.draft.closedStarted' : dr.status === 'saved' ? 'workflow.draft.closedSaved' : 'workflow.draft.closedCancelled', { id: dr.id }));
    let raw: any = spec;
    if (typeof spec === 'string') {
      try {
        raw = JSON.parse(spec);
      } catch (e: any) {
        throw new WorkflowError(t('workflow.err.json', { error: e?.message || String(e) }));
      }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkflowError(t('workflow.err.defObject'));
    const name = typeof raw.name === 'string' && NAME_RE.test(raw.name) ? raw.name : `adhoc-${dr.id}`;
    const body = { ...raw };
    delete body.name;
    let def: WorkflowDef;
    try {
      def = validateWorkflow(body, name);
    } catch (e: any) {
      dr.lastError = e?.message || String(e);
      dr.updatedAt = this.now();
      this.save();
      throw e;
    }
    dr.spec = defToJson(def);
    dr.name = name;
    dr.revisions++;
    dr.status = 'ready';
    dr.lastError = undefined;
    dr.updatedAt = this.now();
    this.save();
    const html = this.cardHtml(dr, def);
    try {
      if (dr.cardId) await this.d.edit(dr.target, dr.cardId, html, this.buttons(dr));
      else dr.cardId = await this.d.send(dr.target, html, this.buttons(dr));
    } catch (e: any) {
      warn('workflow draft card', e?.message || e);
      dr.cardId = await this.d.send(dr.target, html, this.buttons(dr)).catch(() => undefined);
    }
    this.save();
    return { draft: dr, summary: t('workflow.draft.submitted', { id: dr.id, n: dr.revisions, summary: describeDef(def) }) };
  }

  private def(dr: Draft): WorkflowDef {
    if (!dr.spec || !dr.name) throw new WorkflowError(t('workflow.draft.noDef', { id: dr.id }));
    return validateWorkflow(dr.spec, dr.name);
  }

  /** The confirmation card, in the chat's locale (`note` is a key, rendered there too). */
  private cardHtml(dr: Draft, def: WorkflowDef, note?: () => string): string {
    return withTargetLocale(dr.target, () =>
      [
        t('workflow.draft.cardHead', { id: dr.id, n: dr.revisions, name: escapeHtml(dr.name ?? '') }),
        t('workflow.draft.cardGoal', { goal: escapeHtml(dr.goal.slice(0, 300)) }),
        `<pre>${escapeHtml(describeDef(def).slice(0, 3000))}</pre>`,
        note ? note() : t('workflow.draft.cardNote'),
      ].join('\n'),
    );
  }

  private buttons(dr: Draft): Button[][] {
    const loc = localeForTarget(dr.target);
    return [
      [{ text: t('workflow.draft.btn.start', undefined, loc), data: `wf:dg:${dr.id}` }, { text: t('workflow.draft.btn.edit', undefined, loc), data: `wf:de:${dr.id}` }],
      [{ text: t('workflow.draft.btn.save', undefined, loc), data: `wf:ds:${dr.id}` }, { text: t('workflow.draft.btn.cancel', undefined, loc), data: `wf:dx:${dr.id}` }],
    ];
  }

  async startDraft(ref: string, by: { via: Draft['createdBy']['via']; userId?: number }): Promise<string> {
    const dr = this.get(ref);
    if (dr.status !== 'ready' && dr.status !== 'saved') throw new WorkflowError(dr.status === 'drafting' ? t('workflow.draft.noDefYet') : dr.status === 'started' ? t('workflow.draft.alreadyStarted', { id: String(dr.runId) }) : t('workflow.draft.alreadyEnded'));
    const def = this.def(dr);
    const run = await this.d.engine.start({ def: { ...dr.spec, name: dr.name }, name: def.name, target: dr.target, startedBy: { via: by.via, ...(by.userId ? { userId: by.userId } : {}) }, input: dr.goal, source: { draft: dr.id } });
    dr.status = 'started';
    dr.runId = run.id;
    dr.updatedAt = this.now();
    this.save();
    if (dr.cardId) await this.d.edit(dr.target, dr.cardId, this.cardHtml(dr, def, () => t('workflow.draft.startedNote', { id: run.id }))).catch(() => {});
    return t('workflow.draft.startedRun', { id: run.id });
  }

  async saveDraft(ref: string, name?: string, o: { overwrite?: boolean } = {}): Promise<string> {
    const dr = this.get(ref);
    const def = this.def(dr);
    const n = name ?? dr.name!;
    if (!NAME_RE.test(n)) throw new WorkflowError(t('workflow.err.nameInvalid', { name: n }));
    saveWorkflow(this.d.libraryDir, n, dr.spec, o);
    dr.savedAs = n;
    if (dr.status === 'ready') dr.status = 'saved';
    this.save();
    if (dr.cardId) await this.d.edit(dr.target, dr.cardId, this.cardHtml(dr, def, () => t('workflow.draft.savedNote', { name: escapeHtml(n) })), dr.status === 'saved' ? [[{ text: t('workflow.draft.btn.start', undefined, localeForTarget(dr.target)), data: `wf:dg:${dr.id}` }]] : undefined).catch(() => {});
    audit('workflow.save', { draft: dr.id, name: n });
    return t('workflow.draft.saved', { name: n });
  }

  async cancelDraft(ref: string): Promise<string> {
    const dr = this.get(ref);
    if (dr.status === 'started' || dr.status === 'cancelled') throw new WorkflowError(t('workflow.draft.ended'));
    dr.status = 'cancelled';
    this.save();
    if (dr.cardId && dr.spec) await this.d.edit(dr.target, dr.cardId, this.cardHtml(dr, this.def(dr), () => t('workflow.draft.cancelledNote'))).catch(() => {});
    return t('workflow.draft.cancelled');
  }

  /** A person's change request goes back to the drafting agent. */
  async revise(ref: string, text: string, userId?: number): Promise<string> {
    const dr = this.get(ref);
    if (dr.status !== 'ready' && dr.status !== 'drafting') throw new WorkflowError(t('workflow.draft.ended'));
    dr.status = 'drafting';
    this.save();
    await this.d.deliver(dr.target, t('workflow.draft.revise', { id: dr.id, text: text.trim().slice(0, 4000) }, localeForTarget(dr.target)), { fromId: userId });
    return t('workflow.draft.revised');
  }

  /** Telegram button `wf:d?:<id>`. */
  async onCallback(op: string, id: string, userId: number): Promise<string> {
    try {
      if (op === 'dg') return await this.startDraft(id, { via: 'telegram', userId });
      if (op === 'ds') {
        if (this.d.canWriteLibrary && !this.d.canWriteLibrary(userId, this.get(id).target.bot)) return t('workflow.draft.adminOnly');
        return await this.saveDraft(id);
      }
      if (op === 'dx') return await this.cancelDraft(id);
      if (op === 'de') {
        const dr = this.get(id);
        if (dr.status !== 'ready') return t('workflow.draft.notEditable');
        this.edits.set(userId, { draft: dr.id, chatId: dr.target.chatId, threadId: dr.target.threadId, exp: this.now() + EDIT_TTL });
        await this.d.send(dr.target, t('workflow.draft.editPrompt', { id: dr.id }, localeForTarget(dr.target))).catch(() => {});
        return t('workflow.draft.replyEdit');
      }
      return t('workflow.err.unknownButton');
    } catch (e: any) {
      return e instanceof WorkflowError ? e.message : t('workflow.err.generic', { error: e?.message || String(e) });
    }
  }

  private route(m: { target: Target; text: string; fromId: number }): boolean {
    const p = this.edits.get(m.fromId);
    if (!p) return false;
    if (p.exp <= this.now()) {
      this.edits.delete(m.fromId);
      return false;
    }
    if (p.chatId !== m.target.chatId || (p.threadId ?? 0) !== (m.target.threadId ?? 0) || !m.text.trim() || m.text.startsWith('/')) return false;
    this.edits.delete(m.fromId);
    void this.revise(p.draft, m.text, m.fromId).catch((e) => this.d.send(m.target, escapeHtml(e?.message || String(e))).catch(() => {}));
    return true;
  }
}
