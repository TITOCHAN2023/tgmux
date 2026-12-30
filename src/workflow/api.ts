import { audit } from '../audit.js';
import { t } from '../i18n/index.js';
import { ApiError, sees, seesAll, type RouteContext, type RouteRegistry } from '../dashboard/routes.js';
import { describeDef } from './board.js';
import { saveFrom, type WorkflowCtx } from './commands.js';
import type { NodeRun, WorkflowRun } from './engine.js';
import { allNodes, defToJson, deleteWorkflow, listWorkflows, loadWorkflowRaw, NAME_RE, saveWorkflow, validateWorkflow, WorkflowError, type NodeDef, type WorkflowDef } from './spec.js';

/**
 * Dashboard routes of the workflow tab (prefix /api/workflows, see docs/dashboard-api.md).
 * Viewers see structure and progress only: prompts, outputs, parameters, inputs and errors
 * are admin-only (as for schedules).
 */

const PREFIX = '/api/workflows';

function summary(r: WorkflowRun) {
  const count = (s: string) => r.nodes.filter((n) => !n.loop && n.status === s).length;
  return {
    id: r.id,
    workflow: r.workflow,
    status: r.status,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    target: r.target,
    via: r.startedBy.via,
    version: r.def?.version,
    nodes: r.nodes.filter((n) => !n.loop).length,
    done: count('ok') + count('skipped') + count('rejected'),
    attention: r.nodes.some((n) => n.status === 'gate') ? 'gate' : r.nodes.some((n) => n.status === 'blocked') ? 'blocked' : undefined,
    reason: r.reason,
    draft: r.source?.draft,
  };
}

const SECRET_NODE_FIELDS = ['prompt', 'send', 'abortMessage', 'cwd'] as const;

function redactDef(def: WorkflowDef): WorkflowDef {
  const strip = (n: NodeDef): NodeDef => {
    const c: any = { ...n };
    for (const k of SECRET_NODE_FIELDS) if (c[k] !== undefined) c[k] = t('workflow.api.adminOnly');
    if (c.gate && typeof c.gate === 'object' && c.gate.prompt) c.gate = { ...c.gate, prompt: t('workflow.api.adminOnly') };
    if (c.body) c.body = c.body.map(strip);
    return c;
  };
  return { ...def, params: def.params ? Object.fromEntries(Object.keys(def.params).map((k) => [k, {}])) : undefined, nodes: def.nodes.map(strip) };
}

function redactNode(n: NodeRun): NodeRun {
  return {
    ...n,
    output: undefined,
    result: undefined,
    error: n.error ? t('workflow.api.adminOnly') : undefined,
    block: n.block ? { kind: n.block.kind, reason: t('workflow.api.adminOnly') } : undefined,
    gate: n.gate ? { decision: n.gate.decision, at: n.gate.at } : undefined,
    revisitNote: undefined,
    prev: undefined,
    feedback: undefined,
    attempts: n.attempts.map((a) => ({ n: a.n, iteration: a.iteration, startedAt: a.startedAt, finishedAt: a.finishedAt, status: a.status, bot: a.bot })),
  };
}

export function runView(r: WorkflowRun, admin: boolean): WorkflowRun {
  if (admin) return r;
  return {
    ...r,
    params: Object.fromEntries(Object.keys(r.params).map((k) => [k, '…'])),
    input: r.input ? t('workflow.api.adminOnly') : '',
    def: redactDef(r.def),
    nodes: r.nodes.map(redactNode),
    events: r.events.map((e) => ({ at: e.at, kind: e.kind, node: e.node })),
    reason: r.reason ? t('workflow.api.adminOnly') : undefined,
  };
}

const isAdmin = (c: RouteContext) => c.who.role !== 'viewer';
const who = (c: RouteContext) => (c.who.userId ? t('workflow.api.dashboardUser', { id: c.who.userId }) : 'Dashboard');

function wrap<T>(fn: (c: RouteContext) => T | Promise<T>): (c: RouteContext) => Promise<T> {
  return async (c) => {
    try {
      return await fn(c);
    } catch (e: any) {
      if (e instanceof WorkflowError) throw new ApiError(e.code === 'not_found' ? 404 : 400, e.message);
      throw e;
    }
  };
}

let botOfRun: ((id: string) => string | undefined) | undefined;
/** Bot of a run (dashboard/scope.ts). */
export const runBot = (id: string): string | undefined => botOfRun?.(id);

export function registerWorkflowRoutes(reg: RouteRegistry, ctx: WorkflowCtx & { primaryBot: string; bots: () => string[] }): void {
  const eng = ctx.engine;
  const run = (c: RouteContext) => eng.get(c.params.id);
  botOfRun = (id) => {
    try {
      return eng.get(id).target.bot ?? ctx.primaryBot;
    } catch {
      return undefined;
    }
  };
  const node = (c: RouteContext) => String(c.body?.node ?? '');
  const act = (name: string, fn: (r: WorkflowRun, c: RouteContext, o: { userId?: number; by: string }) => Promise<string>) => ({
    method: 'POST' as const,
    path: `/runs/:id/${name}`,
    body: true,
    handler: wrap(async (c: RouteContext) => {
      const r = run(c);
      const message = await fn(r, c, { userId: c.who.userId, by: who(c) });
      audit('dashboard.workflow', { run: r.id, action: name, node: c.body?.node, remote: c.remote });
      return { message, run: summary(eng.get(r.id)) };
    }),
  });
  reg.register(PREFIX, [
    {
      method: 'GET',
      path: '',
      role: 'viewer',
      handler: (c) => ({
        dir: seesAll(c) ? ctx.dir : undefined,
        workflows: listWorkflows(ctx.dir).map((w) => (isAdmin(c) ? w : { ...w, error: w.error ? t('workflow.api.defInvalid') : undefined })),
        runs: eng.list((r) => sees(c, r.target.bot), 100).map((r) => ({ ...summary(r), ...(isAdmin(c) || !r.reason ? {} : { reason: t('workflow.api.adminOnly') }) })),
        drafts: isAdmin(c) ? ctx.drafts.list().filter((d) => sees(c, d.target?.bot)).slice(0, 20).map((d) => ({ id: d.id, status: d.status, name: d.name, goal: d.goal.slice(0, 200), revisions: d.revisions, runId: d.runId, updatedAt: d.updatedAt, target: d.target })) : [],
        bots: ctx.bots().filter((b) => sees(c, b)),
      }),
    },
    {
      method: 'GET',
      path: '/runs/:id',
      role: 'viewer',
      handler: wrap((c) => ({ run: runView(run(c), isAdmin(c)) })),
    },
    {
      method: 'GET',
      path: '/runs/:id/nodes/:node',
      role: 'admin',
      handler: wrap((c) => {
        const r = run(c);
        const n = eng.node(r, c.params.node);
        return { node: n, def: allNodes(r.def).find((x) => x.id === n.id), events: r.events.filter((e) => e.node === n.id) };
      }),
    },
    act('cancel', async (r, _c, o) => (await eng.cancel(r.id, o.by), t('workflow.msg.cancelled'))),
    act('retry', (r, c, o) => eng.retry(r.id, c.body?.node ? node(c) : undefined, o)),
    act('skip', (r, c, o) => eng.skip(r.id, node(c), o)),
    act('accept', (r, c, o) => eng.accept(r.id, node(c), o)),
    act('grant', (r, c, o) => eng.grant(r.id, c.body?.node ? node(c) : undefined, o)),
    act('approve', (r, c, o) => eng.approve(r.id, node(c), { ...o, option: Number(c.body?.option) || 0 })),
    act('reject', (r, c, o) => eng.reject(r.id, node(c), o)),
    act('edit', (r, c, o) => eng.editGate(r.id, node(c), String(c.body?.text ?? ''), o)),
    act('save', (r, c) => saveFrom(ctx, r.id, String(c.body?.name ?? ''), { overwrite: !!c.body?.overwrite })),
    {
      method: 'POST',
      path: '/start',
      body: true,
      handler: wrap(async (c) => {
        const b = c.body ?? {};
        const chatId = Number(b.chatId);
        if (!Number.isSafeInteger(chatId) || !chatId) throw new ApiError(400, t('workflow.api.chatIdRequired'), { field: 'chatId' });
        const threadId = b.threadId ? Number(b.threadId) : undefined;
        if (threadId !== undefined && !Number.isSafeInteger(threadId)) throw new ApiError(400, t('workflow.api.threadInvalid'), { field: 'threadId' });
        const bot = b.bot ? String(b.bot) : ctx.primaryBot;
        if (!ctx.bots().includes(bot)) throw new ApiError(400, t('workflow.api.noBot', { bot }), { field: 'bot' });
        const params: Record<string, string> = {};
        for (const [k, v] of Object.entries(b.params ?? {})) if (typeof v === 'string' && v !== '') params[k] = v;
        const r = await eng.start({ name: String(b.name ?? ''), target: { chatId, ...(threadId ? { threadId } : {}), bot }, params, input: typeof b.input === 'string' ? b.input : undefined, startedBy: { via: 'dashboard', ...(c.who.userId ? { userId: c.who.userId } : {}) } });
        audit('dashboard.workflow', { run: r.id, action: 'start', workflow: r.workflow, remote: c.remote });
        return { run: summary(r) };
      }),
    },
    {
      method: 'POST',
      path: '/validate',
      body: true,
      maxBody: 256 * 1024,
      handler: wrap((c) => {
        const raw = c.body?.def;
        const name = typeof c.body?.name === 'string' && NAME_RE.test(c.body.name) ? c.body.name : 'draft';
        const def = validateWorkflow(stripName(raw), name);
        return { ok: true, def, summary: describeDef(def) };
      }),
    },
    {
      method: 'GET',
      path: '/library/:name',
      role: 'admin',
      handler: wrap((c) => {
        const raw = loadWorkflowRaw(ctx.dir, c.params.name);
        let def: WorkflowDef | undefined;
        let error: string | undefined;
        try {
          def = validateWorkflow(stripName(raw), c.params.name);
        } catch (e: any) {
          error = e?.message || String(e);
        }
        return { name: c.params.name, raw, def, summary: def ? describeDef(def) : undefined, error };
      }),
    },
    {
      method: 'POST',
      path: '/library/:name',
      body: true,
      maxBody: 256 * 1024,
      handler: wrap((c) => {
        const def = saveWorkflow(ctx.dir, c.params.name, stripName(c.body?.def), { overwrite: !!c.body?.overwrite });
        audit('dashboard.workflow', { action: 'library.save', name: c.params.name, remote: c.remote });
        return { ok: true, name: c.params.name, summary: describeDef(def), json: defToJson(def) };
      }),
    },
    {
      method: 'POST',
      path: '/library/:name/clone',
      body: true,
      handler: wrap((c) => {
        const to = String(c.body?.to ?? '');
        saveWorkflow(ctx.dir, to, loadWorkflowRaw(ctx.dir, c.params.name));
        audit('dashboard.workflow', { action: 'library.clone', name: c.params.name, to, remote: c.remote });
        return { ok: true, name: to };
      }),
    },
    {
      method: 'POST',
      path: '/library/:name/delete',
      handler: wrap((c) => {
        deleteWorkflow(ctx.dir, c.params.name);
        audit('dashboard.workflow', { action: 'library.delete', name: c.params.name, remote: c.remote });
        return { ok: true };
      }),
    },
    {
      method: 'POST',
      path: '/drafts/:id/:op',
      body: true,
      handler: wrap(async (c) => {
        const op = c.params.op;
        const by = { via: 'dashboard' as const, ...(c.who.userId ? { userId: c.who.userId } : {}) };
        if (op === 'start') return { message: await ctx.drafts.startDraft(c.params.id, by) };
        if (op === 'save') return { message: await ctx.drafts.saveDraft(c.params.id, c.body?.name ? String(c.body.name) : undefined, { overwrite: !!c.body?.overwrite }) };
        if (op === 'cancel') return { message: await ctx.drafts.cancelDraft(c.params.id) };
        throw new ApiError(404, 'not found');
      }),
    },
  ]);
}

function stripName(def: unknown): unknown {
  if (!def || typeof def !== 'object' || Array.isArray(def)) throw new WorkflowError(t('workflow.err.defObject'));
  const { name: _n, ...rest } = def as any;
  return rest;
}
