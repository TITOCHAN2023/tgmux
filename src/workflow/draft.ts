import crypto from 'node:crypto';
import { audit } from '../audit.js';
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

export const DRAFT_GUIDE = `tgmux workflow 定義（JSON，version 2）：
{
  "name": "小寫英數-名稱",
  "description": "一句話說明",
  "params": { "repo": { "default": "." } },          // 可省略；模板用 {{params.repo}}
  "nodeTarget": "here" | "topic",                     // 節點預設落點：這個聊天室／每個節點開新 forum 話題
  "concurrency": 3,                                    // 同時執行的節點數
  "nodes": [
    { "id": "research", "title": "調研", "prompt": "…", "bot": "其他bot名", "agent": "claude", "model": "…", "effort": "high", "cwd": "/abs/dir", "target": "topic", "timeout": "30m" },
    { "id": "review", "depends": ["research"], "prompt": "…", "result": { "verdict": { "enum": ["pass", "fix"] } } },
    { "id": "fix", "depends": [{ "from": "review", "when": { "field": "verdict", "equals": "fix" } }], "prompt": "…" },
    { "id": "merge", "depends": ["review", "fix"], "trigger": "any", "prompt": "…" },
    { "id": "loop1", "type": "loop", "maxIterations": 3, "until": { "node": "test", "field": "pass", "equals": true },
      "body": [ { "id": "code", "prompt": "… {{loop.feedback}}" }, { "id": "test", "depends": ["code"], "prompt": "跑測試", "result": { "pass": { "type": "boolean" } } } ] },
    { "id": "pick", "type": "gate", "gate": { "prompt": "選方案", "options": ["A", "B"] } },
    { "id": "announce", "depends": ["merge"], "send": "完成：{{nodes.merge.output}}", "gate": true }
  ]
}
規則：沒有依賴的節點會並行；depends 可帶 when 條件（contains / matches / equals / notEquals / gt / lt / status，field 測 result 欄位）；
trigger：all（預設）/ any / done / {"quorum": N}；gate: true 或 {prompt, options, approvers} 會在節點執行前發核准卡；
onError：block（預設，等人處理）/ fail / continue；retries 0–3；revisitTo: ["上游id"] 讓節點退回上游重做；
模板：{{nodes.ID.output}}、{{nodes.ID.result.欄位}}、{{nodes.ID.choice}}、{{params.X}}、{{input}}、{{loop.iteration}}、{{loop.feedback}}。
沒寫模板時，上游產出會自動附在 prompt 後面。同一個 bot 在同一個聊天室／話題只有一個會話，要真正並行就用不同 bot 或 "target": "topic"。`;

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
    if (!hit) throw new WorkflowError(`找不到草稿：${ref}`);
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

  brief(dr: Draft): string {
    const bots = this.d.bots().map((b) => `${b.name}${b.agent ? `（${b.agent}）` : ''}${b.description ? `：${b.description}` : ''}`);
    return [
      `[Workflow 草稿 ${dr.id}] 使用者想用多步驟 workflow 完成這個目標：`,
      dr.goal,
      '',
      '請先把需求問清楚：一次只問一個問題，並附上你建議的答案；使用者說「用預設」「別問了」或資訊已經足夠時就不要再問。',
      '需求清楚後，把它編成 workflow：拆成有依賴順序的節點（能並行的就並行，需要對外發訊息或高風險動作的節點加 gate 讓人核准），',
      `寫成 JSON 檔後執行：tgmux workflow draft ${dr.id} --file <檔案路徑>`,
      '（指令會回報格式錯誤，修正後再送一次即可；也可以在最終回覆最後放一個 ```json 區塊。）送出後使用者會在 Telegram 看到確認卡，按「開始執行」才會跑。',
      '',
      `這個 daemon 的 bot：${bots.join('、') || '（只有你）'}；可用的 agent：${this.d.agents().join('、')}。`,
      '',
      DRAFT_GUIDE,
    ].join('\n');
  }

  async create(o: { goal: string; target: Target; createdBy: Draft['createdBy'] }): Promise<Draft> {
    const goal = o.goal.trim().slice(0, 4000);
    if (!goal) throw new WorkflowError('用法：/workflow new <目標>');
    const open = this.drafts.filter((x) => x.status === 'drafting').length;
    if (open >= 10) throw new WorkflowError('進行中的草稿太多了（10 個），先處理或取消一些');
    const dr: Draft = { id: crypto.randomBytes(3).toString('hex'), goal, target: { ...o.target, bot: botOf(o.target) }, createdBy: o.createdBy, createdAt: this.now(), updatedAt: this.now(), status: 'drafting', revisions: 0 };
    this.drafts.push(dr);
    this.save();
    audit('workflow.draft', { draft: dr.id, chatId: dr.target.chatId, via: o.createdBy.via, userId: o.createdBy.userId });
    const r = await this.d.deliver(dr.target, this.brief(dr), { notice: `🧩 <b>Workflow 草稿</b> <code>${dr.id}</code>：先釐清需求，再編排流程。`, fromId: o.createdBy.userId });
    // Fallback: a ```json block in the reply of this first turn counts as a submission.
    if (r?.output) {
      void r.output.then((out) => {
        if (dr.status !== 'drafting' || dr.revisions) return;
        const j = extractJson(out);
        if (j && Array.isArray((j as any).nodes ?? (j as any).steps)) this.submit(dr.id, j).catch((e) => void this.d.send(dr.target, `⚠️ 草稿 <code>${dr.id}</code> 的 JSON 不合格：${escapeHtml(e?.message || String(e))}`).catch(() => {}));
      });
    }
    return dr;
  }

  /** The agent hands in a spec (text or object); returns a summary for it. Throws with the problems. */
  async submit(ref: string, spec: unknown): Promise<{ draft: Draft; summary: string }> {
    const dr = this.get(ref);
    if (dr.status !== 'drafting' && dr.status !== 'ready') throw new WorkflowError(`草稿 ${dr.id} 已${dr.status === 'started' ? '開始執行' : dr.status === 'saved' ? '存檔' : '取消'}；要新流程請再用 /workflow new`);
    let raw: any = spec;
    if (typeof spec === 'string') {
      try {
        raw = JSON.parse(spec);
      } catch (e: any) {
        throw new WorkflowError(`JSON 格式錯誤：${e?.message || e}`);
      }
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkflowError('定義要是 JSON 物件');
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
    return { draft: dr, summary: `草稿 ${dr.id}（第 ${dr.revisions} 版）已送出，等使用者在 Telegram 確認。\n${describeDef(def)}` };
  }

  private def(dr: Draft): WorkflowDef {
    if (!dr.spec || !dr.name) throw new WorkflowError(`草稿 ${dr.id} 還沒有流程定義`);
    return validateWorkflow(dr.spec, dr.name);
  }

  private cardHtml(dr: Draft, def: WorkflowDef, note?: string): string {
    return [
      `🧩 <b>Workflow 草稿</b> <code>${dr.id}</code>（第 ${dr.revisions} 版）· <b>${escapeHtml(dr.name ?? '')}</b>`,
      `目標：${escapeHtml(dr.goal.slice(0, 300))}`,
      `<pre>${escapeHtml(describeDef(def).slice(0, 3000))}</pre>`,
      note ?? '確認後才會開始執行。要調整請按「修改」並回覆你的意見。',
    ].join('\n');
  }

  private buttons(dr: Draft): Button[][] {
    return [
      [{ text: '▶️ 開始執行', data: `wf:dg:${dr.id}` }, { text: '✏️ 修改', data: `wf:de:${dr.id}` }],
      [{ text: '💾 存到流程庫', data: `wf:ds:${dr.id}` }, { text: '✖️ 取消', data: `wf:dx:${dr.id}` }],
    ];
  }

  async startDraft(ref: string, by: { via: Draft['createdBy']['via']; userId?: number }): Promise<string> {
    const dr = this.get(ref);
    if (dr.status !== 'ready' && dr.status !== 'saved') throw new WorkflowError(dr.status === 'drafting' ? '草稿還沒有流程定義' : `草稿已${dr.status === 'started' ? `開始執行（run ${dr.runId}）` : '結束'}`);
    const def = this.def(dr);
    const run = await this.d.engine.start({ def: { ...dr.spec, name: dr.name }, name: def.name, target: dr.target, startedBy: { via: by.via, ...(by.userId ? { userId: by.userId } : {}) }, input: dr.goal, source: { draft: dr.id } });
    dr.status = 'started';
    dr.runId = run.id;
    dr.updatedAt = this.now();
    this.save();
    if (dr.cardId) await this.d.edit(dr.target, dr.cardId, this.cardHtml(dr, def, `▶️ 已開始執行：run <code>${run.id}</code>。存到流程庫：/workflow save ${run.id} &lt;名稱&gt;`)).catch(() => {});
    return `已開始 run ${run.id}`;
  }

  async saveDraft(ref: string, name?: string, o: { overwrite?: boolean } = {}): Promise<string> {
    const dr = this.get(ref);
    const def = this.def(dr);
    const n = name ?? dr.name!;
    if (!NAME_RE.test(n)) throw new WorkflowError(`名稱只能用小寫英數、- 和 _：${n}`);
    saveWorkflow(this.d.libraryDir, n, dr.spec, o);
    dr.savedAs = n;
    if (dr.status === 'ready') dr.status = 'saved';
    this.save();
    if (dr.cardId) await this.d.edit(dr.target, dr.cardId, this.cardHtml(dr, def, `💾 已存成 <b>${escapeHtml(n)}</b>：/workflow run ${escapeHtml(n)}`), dr.status === 'saved' ? [[{ text: '▶️ 開始執行', data: `wf:dg:${dr.id}` }]] : undefined).catch(() => {});
    audit('workflow.save', { draft: dr.id, name: n });
    return `已存成 workflow「${n}」`;
  }

  async cancelDraft(ref: string): Promise<string> {
    const dr = this.get(ref);
    if (dr.status === 'started' || dr.status === 'cancelled') throw new WorkflowError('草稿已經結束');
    dr.status = 'cancelled';
    this.save();
    if (dr.cardId && dr.spec) await this.d.edit(dr.target, dr.cardId, this.cardHtml(dr, this.def(dr), '✖️ 已取消')).catch(() => {});
    return '已取消草稿';
  }

  /** A person's change request goes back to the drafting agent. */
  async revise(ref: string, text: string, userId?: number): Promise<string> {
    const dr = this.get(ref);
    if (dr.status !== 'ready' && dr.status !== 'drafting') throw new WorkflowError('草稿已經結束');
    dr.status = 'drafting';
    this.save();
    await this.d.deliver(dr.target, `[Workflow 草稿 ${dr.id}] 使用者要求修改流程：\n${text.trim().slice(0, 4000)}\n\n請修改後再執行 tgmux workflow draft ${dr.id} --file <檔案路徑> 送出新版本。`, { fromId: userId });
    return '已把修改意見交給 agent';
  }

  /** Telegram button `wf:d?:<id>`. */
  async onCallback(op: string, id: string, userId: number): Promise<string> {
    try {
      if (op === 'dg') return await this.startDraft(id, { via: 'telegram', userId });
      if (op === 'ds') {
        if (this.d.canWriteLibrary && !this.d.canWriteLibrary(userId, this.get(id).target.bot)) return '只有管理者能存到流程庫';
        return await this.saveDraft(id);
      }
      if (op === 'dx') return await this.cancelDraft(id);
      if (op === 'de') {
        const dr = this.get(id);
        if (dr.status !== 'ready') return '草稿目前不能修改';
        this.edits.set(userId, { draft: dr.id, chatId: dr.target.chatId, threadId: dr.target.threadId, exp: this.now() + EDIT_TTL });
        await this.d.send(dr.target, `✏️ 請<b>回覆這則訊息</b>，說明草稿 <code>${dr.id}</code> 要怎麼改（15 分鐘內有效）。`).catch(() => {});
        return '請回覆修改意見';
      }
      return '看不懂的按鈕';
    } catch (e: any) {
      return e instanceof WorkflowError ? e.message : `錯誤：${e?.message || e}`;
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
