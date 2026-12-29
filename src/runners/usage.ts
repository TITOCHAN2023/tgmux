/**
 * Per-turn token usage from each CLI's own reports. Every runner emits one
 * `usage` event per turn with deltas (never cumulative totals); fields the CLI
 * does not report are left out.
 */
import type { UsageDelta } from './types.js';

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

function hasTokens(u: UsageDelta): boolean {
  return [u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheWriteTokens, u.costUsd, u.contextUsed].some((v) => v !== undefined);
}

function add(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

/** Anthropic `usage` object (transcript `message.usage`, stream `result.usage`). */
export function anthropicUsage(u: any): UsageDelta {
  return {
    inputTokens: num(u?.input_tokens),
    outputTokens: num(u?.output_tokens),
    cacheReadTokens: num(u?.cache_read_input_tokens),
    cacheWriteTokens: num(u?.cache_creation_input_tokens),
  };
}

/** Tokens in the context window after one Anthropic request. */
export function anthropicContext(u: any): number | undefined {
  const parts = [u?.input_tokens, u?.cache_read_input_tokens, u?.cache_creation_input_tokens].map(num);
  return parts.every((p) => p === undefined) ? undefined : parts.reduce<number>((s, p) => s + (p ?? 0), 0);
}

/**
 * Claude TUI transcript: each assistant API message is written as several entries
 * (one per content block) that repeat `message.usage`; count each message id once,
 * keeping its latest usage.
 */
export class ClaudeTranscriptUsage {
  private byId = new Map<string, any>();
  private last?: any;
  private model?: string;

  onEntry(e: any): void {
    if (e?.type !== 'assistant' || e.isSidechain || !e.message?.usage) return;
    const id = String(e.message.id ?? e.uuid ?? this.byId.size);
    this.byId.set(id, e.message.usage);
    this.last = e.message.usage;
    if (typeof e.message.model === 'string' && !e.message.model.startsWith('<')) this.model = e.message.model;
  }

  /** Usage since the last flush, or undefined if nothing was reported. */
  flush(): UsageDelta | undefined {
    if (!this.byId.size) return undefined;
    let out: UsageDelta = {};
    for (const u of this.byId.values()) {
      const d = anthropicUsage(u);
      out = {
        inputTokens: add(out.inputTokens, d.inputTokens),
        outputTokens: add(out.outputTokens, d.outputTokens),
        cacheReadTokens: add(out.cacheReadTokens, d.cacheReadTokens),
        cacheWriteTokens: add(out.cacheWriteTokens, d.cacheWriteTokens),
      };
    }
    out.contextUsed = anthropicContext(this.last);
    if (this.model) out.model = this.model;
    this.byId.clear();
    return clean(out);
  }
}

/**
 * Claude stream-json `result`: `usage` is per turn, `total_cost_usd` and `modelUsage`
 * are cumulative for the process, so cost is turned into a delta here.
 */
export class ClaudeStreamUsage {
  private prevCost = 0;
  private lastMsgUsage?: any;
  private model?: string;

  onAssistant(msg: any): void {
    if (msg?.usage) this.lastMsgUsage = msg.usage;
    if (typeof msg?.model === 'string') this.model = msg.model;
  }

  onResult(e: any): UsageDelta | undefined {
    const out: UsageDelta = anthropicUsage(e?.usage);
    const total = num(e?.total_cost_usd);
    if (total !== undefined) {
      // A respawned process (resume) starts its total from zero again.
      out.costUsd = total >= this.prevCost ? total - this.prevCost : total;
      this.prevCost = total;
    }
    out.contextUsed = anthropicContext(this.lastMsgUsage);
    const models = e?.modelUsage && typeof e.modelUsage === 'object' ? e.modelUsage : {};
    const model = this.model && models[this.model] ? this.model : Object.keys(models)[0];
    if (model) {
      out.model = model;
      const w = num(models[model]?.contextWindow);
      if (w) out.contextWindow = w;
    } else if (this.model) out.model = this.model;
    this.lastMsgUsage = undefined;
    return clean(out);
  }
}

interface CodexBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

const CODEX_KEYS: (keyof CodexBreakdown)[] = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'];

function codexBreakdown(raw: any): CodexBreakdown | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out = {} as CodexBreakdown;
  for (const k of CODEX_KEYS) {
    const v = raw[k] ?? (k === 'cacheWriteInputTokens' ? 0 : undefined);
    if (num(v) === undefined) return undefined;
    out[k] = v;
  }
  return out;
}

/**
 * Codex `thread/tokenUsage/updated`: `total` is cumulative for the thread, `last` is the
 * latest model request. A turn's usage is latestTotal - (firstTotal - firstLast), which
 * needs no knowledge of earlier turns and ignores duplicate notifications.
 */
export class CodexUsage {
  private baseline?: CodexBreakdown;
  private latest?: CodexBreakdown;
  private lastReq?: CodexBreakdown;
  private window?: number;
  private broken = false;

  onUpdate(p: any): void {
    const total = codexBreakdown(p?.tokenUsage?.total);
    const last = codexBreakdown(p?.tokenUsage?.last);
    if (!total || !last) {
      this.broken = true;
      return;
    }
    if (!this.baseline) {
      const base = {} as CodexBreakdown;
      for (const k of CODEX_KEYS) base[k] = total[k] - last[k];
      if (CODEX_KEYS.some((k) => base[k] < 0)) {
        this.broken = true;
        return;
      }
      this.baseline = base;
    }
    if (this.latest && CODEX_KEYS.some((k) => total[k] < this.latest![k])) {
      this.broken = true;
      return;
    }
    this.latest = total;
    this.lastReq = last;
    const w = num(p?.tokenUsage?.modelContextWindow);
    if (w) this.window = w;
  }

  /** The finished turn's usage; resets for the next turn. */
  flush(): UsageDelta | undefined {
    const { baseline, latest, lastReq, broken } = this;
    this.baseline = this.latest = this.lastReq = undefined;
    this.broken = false;
    if (broken || !baseline || !latest) return undefined;
    const d = {} as CodexBreakdown;
    for (const k of CODEX_KEYS) d[k] = latest[k] - baseline[k];
    // Codex inputTokens include cached reads and cache writes; report fresh input separately.
    const fresh = d.inputTokens - d.cachedInputTokens - d.cacheWriteInputTokens;
    if (fresh < 0) return undefined;
    return clean({
      inputTokens: fresh,
      outputTokens: d.outputTokens,
      cacheReadTokens: d.cachedInputTokens,
      cacheWriteTokens: d.cacheWriteInputTokens || undefined,
      contextUsed: lastReq ? lastReq.inputTokens + lastReq.outputTokens : undefined,
      contextWindow: this.window,
    });
  }
}

/**
 * ACP: `usage_update` session updates carry the context window (`used`/`size`) and a
 * cumulative `cost`; the `session/prompt` result may carry the turn's token `usage`.
 */
export class AcpUsage {
  private used?: number;
  private size?: number;
  private costTotal?: number;
  private costPrev?: number;

  onUpdate(u: any): void {
    const used = num(u?.used);
    const size = num(u?.size);
    if (used !== undefined) this.used = used;
    if (size) this.size = size;
    const amount = num(u?.cost?.amount);
    if (amount !== undefined && (!u.cost.currency || String(u.cost.currency).toUpperCase() === 'USD')) this.costTotal = amount;
  }

  /** Turn ended; `result` is the session/prompt response. */
  flush(result: any): UsageDelta | undefined {
    const r = result?.usage ?? {};
    const out: UsageDelta = {
      inputTokens: num(r.inputTokens ?? r.input_tokens),
      outputTokens: num(r.outputTokens ?? r.output_tokens),
      cacheReadTokens: num(r.cachedReadTokens ?? r.cacheReadTokens ?? r.cached_read_tokens),
      cacheWriteTokens: num(r.cachedWriteTokens ?? r.cacheWriteTokens ?? r.cached_write_tokens),
      contextUsed: this.used,
      contextWindow: this.size,
    };
    if (this.costTotal !== undefined) {
      const prev = this.costPrev ?? 0;
      out.costUsd = this.costTotal >= prev ? this.costTotal - prev : this.costTotal;
      this.costPrev = this.costTotal;
    }
    this.used = undefined;
    return clean(out);
  }
}

/** Antigravity transcript: every PLANNER_RESPONSE step has its own input/cache/output counts. */
export class AgyUsage {
  private sum: UsageDelta = {};
  private seen = false;

  onEntry(e: any): void {
    if (e?.source !== 'MODEL' || e?.type !== 'PLANNER_RESPONSE') return;
    const i = num(e.input_tokens);
    const c = num(e.cache_read_tokens);
    const o = num(e.output_tokens);
    if (i === undefined && c === undefined && o === undefined) return;
    this.seen = true;
    this.sum.inputTokens = add(this.sum.inputTokens, i);
    this.sum.cacheReadTokens = add(this.sum.cacheReadTokens, c);
    this.sum.outputTokens = add(this.sum.outputTokens, o);
    this.sum.contextUsed = (i ?? 0) + (c ?? 0) + (o ?? 0);
    if (typeof e.model === 'string') this.sum.model = e.model;
  }

  flush(): UsageDelta | undefined {
    const out = this.seen ? clean(this.sum) : undefined;
    this.sum = {};
    this.seen = false;
    return out;
  }
}

/**
 * Grok keeps a session's totals next to its transcript: usage.json (tokens, cumulative; cached reads are
 * part of the input), signals.json (context window) and summary.json (model). A turn is the difference.
 */
export class GrokUsage {
  private base: Record<'input' | 'output' | 'cached' | 'cost', number> = { input: 0, output: 0, cached: 0, cost: 0 };

  constructor(private read: (file: 'usage.json' | 'signals.json' | 'summary.json') => any) {}

  private totals(): typeof this.base {
    const s = this.read('usage.json')?.session;
    return { input: num(s?.inputTokens) ?? 0, output: num(s?.outputTokens) ?? 0, cached: num(s?.cachedReadTokens) ?? 0, cost: num(s?.costUsdTicks) ?? 0 };
  }

  model(): string | undefined {
    const m = this.read('summary.json')?.current_model_id;
    return typeof m === 'string' && m ? m : undefined;
  }

  /** What is there now belongs to earlier turns. */
  baseline(): void {
    this.base = this.totals();
  }

  flush(): UsageDelta | undefined {
    const t = this.totals();
    const b = this.base;
    if (t.input <= b.input && t.output <= b.output) return undefined;
    this.base = t;
    const cached = Math.max(0, t.cached - b.cached);
    const sig = this.read('signals.json');
    return clean({
      inputTokens: Math.max(0, t.input - b.input - cached),
      outputTokens: Math.max(0, t.output - b.output),
      cacheReadTokens: cached,
      contextUsed: num(sig?.contextTokensUsed) || undefined,
      contextWindow: num(sig?.contextWindowTokens) || undefined,
    });
  }
}

/** The model an assistant record of a JSONL transcript names (Pi / OMP `message.model`, CodeBuddy `providerData.model`, …). */
export function recordModel(e: any): string | undefined {
  const m = e?.message && typeof e.message === 'object' ? e.message : e;
  if (m?.role !== 'assistant' && e?.type !== 'assistant') return undefined;
  const id = [m?.model, e?.model, e?.providerData?.model].find((x) => typeof x === 'string' && x && !x.startsWith('<'));
  return id;
}

function clean(u: UsageDelta): UsageDelta | undefined {
  const out: UsageDelta = {};
  for (const [k, v] of Object.entries(u)) if (v !== undefined) (out as any)[k] = v;
  return hasTokens(out) ? out : undefined;
}
