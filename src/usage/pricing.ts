/**
 * Price table for cost attribution when a CLI reports tokens but no cost.
 *
 * tgmux ships NO prices: the table comes from the user's config (`"pricing": {...}` inline, or
 * `"pricing": "~/.tgmux/pricing.json"`), see docs/pricing.example.json. Prices change and differ
 * per plan, region and provider; whatever is computed from this table is an estimate and is
 * stored as `estCostUsd`, never as the CLI-reported `costUsd`.
 *
 * Prices are USD per 1M tokens. Model keys are matched case-insensitively: exact key first,
 * then `*` wildcard patterns (most specific = longest pattern first), then the agent id
 * (`agents` table), else nothing is estimated.
 */
import fs from 'node:fs';
import { expandHome } from '../config.js';
import type { UsageTotals } from './ledger.js';

export interface Price {
  /** USD per 1M uncached input tokens. */
  input?: number;
  /** USD per 1M output tokens. */
  output?: number;
  /** USD per 1M cache-read input tokens (defaults to `input` when absent). */
  cacheRead?: number;
  /** USD per 1M cache-write input tokens (defaults to `input` when absent). */
  cacheWrite?: number;
}

export interface PricingTable {
  /** Free text, e.g. where and when the prices were checked. Ignored by tgmux. */
  note?: string;
  /** Model id or wildcard pattern -> price. */
  models?: Record<string, Price>;
  /** Agent id (config.agents key) -> price, used when the model is unknown or unmatched. */
  agents?: Record<string, Price>;
}

function cleanPrice(p: unknown): Price | undefined {
  if (!p || typeof p !== 'object') return undefined;
  const out: Price = {};
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
    const v = (p as any)[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`pricing: "${k}" must be a non-negative number (USD per 1M tokens)`);
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanMap(m: unknown, what: string): Record<string, Price> | undefined {
  if (m === undefined) return undefined;
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error(`pricing: "${what}" must be an object`);
  const out: Record<string, Price> = {};
  for (const [k, v] of Object.entries(m)) {
    const p = cleanPrice(v);
    if (p) out[k.toLowerCase()] = p;
  }
  return out;
}

/** Validate a table (inline config or parsed file). Throws with a readable message. */
export function parsePricing(raw: unknown): PricingTable {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('pricing must be an object with "models" and/or "agents"');
  const r = raw as any;
  return {
    ...(typeof r.note === 'string' ? { note: r.note } : {}),
    ...(r.models !== undefined ? { models: cleanMap(r.models, 'models') } : {}),
    ...(r.agents !== undefined ? { agents: cleanMap(r.agents, 'agents') } : {}),
  };
}

/** Config value -> table. A string is a JSON file path (~ allowed). Undefined when not configured. */
export function loadPricing(v: string | PricingTable | undefined): PricingTable | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') {
    const file = expandHome(v);
    return parsePricing(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  return parsePricing(v);
}

function globRe(pattern: string): RegExp {
  return new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
}

/** The price that applies to a usage event, and which table key matched. */
export function priceFor(t: PricingTable | undefined, model?: string, agent?: string): { price: Price; key: string } | undefined {
  if (!t) return undefined;
  const m = model?.toLowerCase();
  if (m && t.models) {
    if (t.models[m]) return { price: t.models[m], key: `model:${m}` };
    const pats = Object.keys(t.models)
      .filter((k) => k.includes('*'))
      .sort((a, b) => b.replace(/\*/g, '').length - a.replace(/\*/g, '').length || a.localeCompare(b));
    for (const k of pats) if (globRe(k).test(m)) return { price: t.models[k], key: `model:${k}` };
  }
  const a = agent?.toLowerCase();
  if (a && t.agents?.[a]) return { price: t.agents[a], key: `agent:${a}` };
  return undefined;
}

/** Estimated USD for token deltas (rounded to 1e-6). */
export function estimateCost(p: Price, d: Pick<UsageTotals, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number {
  const input = p.input ?? 0;
  const usd =
    (d.inputTokens * input + d.outputTokens * (p.output ?? 0) + d.cacheReadTokens * (p.cacheRead ?? input) + d.cacheWriteTokens * (p.cacheWrite ?? input)) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}
