/**
 * Daily budgets per chat and per bot (config `budgets`).
 *
 *   "budgets": {
 *     "chatDaily": { "usd": 5 },               // every chat (all topics), per bot
 *     "botDaily":  { "usd": 20, "tokens": 5e7 },
 *     "chats": { "-1001234567890": { "usd": 10 } },   // overrides by chat id
 *     "bots":  { "main": { "usd": 50 } },              // overrides by bot name
 *     "warnAt": 0.8
 *   }
 *
 * Spend = CLI-reported cost, else the price-table estimate (src/usage/pricing.ts); tokens = all
 * four buckets. "Today" is the local day in `timezone` (config) or the host zone. At `warnAt` the
 * chat gets one warning per scope and day; at 100% new turns of that chat (or of the whole bot)
 * are paused until the day ends or an admin sends `/budget override` in the chat.
 * Overrides live in memory: a daemon restart drops them.
 */
import type { UsageRecord } from './ledger.js';
import { t } from '../i18n/index.js';

export interface BudgetLimit {
  usd?: number;
  tokens?: number;
}

export interface BudgetConfig {
  chatDaily?: BudgetLimit;
  botDaily?: BudgetLimit;
  /** Per chat id (string key) overrides of chatDaily. */
  chats?: Record<string, BudgetLimit>;
  /** Per bot name overrides of botDaily. */
  bots?: Record<string, BudgetLimit>;
  /** Warn once at this fraction (default 0.8). */
  warnAt?: number;
}

interface Spend {
  usd: number;
  tokens: number;
}

export type BudgetScope = 'chat' | 'bot';

export interface BudgetState {
  scope: BudgetScope;
  unit: 'usd' | 'tokens';
  spent: number;
  limit: number;
  ratio: number;
}

export interface BudgetCheck {
  /** Highest ratio among the limits that apply (undefined: no limits). */
  worst?: BudgetState;
  over: boolean;
  /** An admin lifted the limit for this chat today. */
  overridden: boolean;
  states: BudgetState[];
}

/** Local YYYY-MM-DD of a timestamp in a time zone (invalid zone: host zone). */
export function dayKey(ms: number, tz?: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || undefined, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  }
}

function validLimit(l: unknown): BudgetLimit | undefined {
  if (!l || typeof l !== 'object') return undefined;
  const out: BudgetLimit = {};
  const usd = (l as any).usd;
  const tokens = (l as any).tokens;
  if (typeof usd === 'number' && Number.isFinite(usd) && usd >= 0) out.usd = usd;
  if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0) out.tokens = tokens;
  return out.usd !== undefined || out.tokens !== undefined ? out : undefined;
}

export function recordSpend(r: Pick<UsageRecord, 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'costUsd' | 'estCostUsd'>): Spend {
  return {
    usd: typeof r.costUsd === 'number' ? r.costUsd : typeof r.estCostUsd === 'number' ? r.estCostUsd : 0,
    tokens: r.inputTokens + r.outputTokens + r.cacheReadTokens + r.cacheWriteTokens,
  };
}

export class BudgetTracker {
  private day = '';
  private chat = new Map<string, Spend>();
  private bot = new Map<string, Spend>();
  private warned = new Set<string>();
  private overrides = new Set<string>();
  private seen = new Set<string>();

  constructor(
    readonly cfg: BudgetConfig,
    /** Ledger records with ts >= since (the tracker filters by local day itself). */
    private readLedger: (since: number) => UsageRecord[],
    private tz?: string,
    private now: () => number = Date.now,
  ) {}

  enabled(): boolean {
    const c = this.cfg;
    return !!(validLimit(c.chatDaily) || validLimit(c.botDaily) || Object.values(c.chats ?? {}).some(validLimit) || Object.values(c.bots ?? {}).some(validLimit));
  }

  private get warnAt(): number {
    const w = this.cfg.warnAt;
    return typeof w === 'number' && w > 0 && w < 1 ? w : 0.8;
  }

  /** New day: reload today's spend from the ledger, drop warnings and overrides. */
  private roll(): void {
    const today = dayKey(this.now(), this.tz);
    if (today === this.day) return;
    this.day = today;
    this.chat.clear();
    this.bot.clear();
    this.warned.clear();
    this.overrides.clear();
    this.seen.clear();
    let records: UsageRecord[] = [];
    try {
      records = this.readLedger(this.now() - 2 * 86400_000);
    } catch {}
    for (const r of records) {
      if (r.kind === 'ownership' || dayKey(Date.parse(r.ts), this.tz) !== today) continue;
      this.addRaw(r);
    }
  }

  private addRaw(r: UsageRecord): void {
    const id = `${r.bot ?? ''}\0${r.recordId}`;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    const s = recordSpend(r);
    for (const [m, k] of [
      [this.chat, `${r.bot}/${r.chatId}`],
      [this.bot, String(r.bot)],
    ] as const) {
      const cur = m.get(k) ?? { usd: 0, tokens: 0 };
      m.set(k, { usd: cur.usd + s.usd, tokens: cur.tokens + s.tokens });
    }
  }

  private limits(botName: string, chatId: number): { scope: BudgetScope; limit: BudgetLimit }[] {
    const out: { scope: BudgetScope; limit: BudgetLimit }[] = [];
    const c = validLimit(this.cfg.chats?.[String(chatId)]) ?? validLimit(this.cfg.chatDaily);
    if (c) out.push({ scope: 'chat', limit: c });
    const b = validLimit(this.cfg.bots?.[botName]) ?? validLimit(this.cfg.botDaily);
    if (b) out.push({ scope: 'bot', limit: b });
    return out;
  }

  /** Where this chat stands today. `botId` is the ledger's bot id, `botName` the config name. */
  check(botId: string, botName: string, chatId: number): BudgetCheck {
    this.roll();
    const states: BudgetState[] = [];
    for (const { scope, limit } of this.limits(botName, chatId)) {
      const spent = (scope === 'chat' ? this.chat.get(`${botId}/${chatId}`) : this.bot.get(botId)) ?? { usd: 0, tokens: 0 };
      if (limit.usd !== undefined) states.push({ scope, unit: 'usd', spent: spent.usd, limit: limit.usd, ratio: limit.usd > 0 ? spent.usd / limit.usd : spent.usd > 0 ? Infinity : 1 });
      if (limit.tokens !== undefined) states.push({ scope, unit: 'tokens', spent: spent.tokens, limit: limit.tokens, ratio: limit.tokens > 0 ? spent.tokens / limit.tokens : spent.tokens > 0 ? Infinity : 1 });
    }
    const worst = states.slice().sort((a, b) => b.ratio - a.ratio)[0];
    const overridden = this.overrides.has(`${botId}/${chatId}`);
    return { worst, states, overridden, over: !!worst && worst.ratio >= 1 && !overridden };
  }

  /**
   * Count a ledger record. Returns the limits this record pushed past `warnAt` or 100% for the
   * first time today (each scope/unit warns once per level).
   */
  add(r: UsageRecord, botName: string): { state: BudgetState; level: 'warn' | 'over' }[] {
    this.roll();
    this.addRaw(r);
    const out: { state: BudgetState; level: 'warn' | 'over' }[] = [];
    const chk = this.check(String(r.bot), botName, r.chatId);
    for (const st of chk.states) {
      const level = st.ratio >= 1 ? 'over' : st.ratio >= this.warnAt ? 'warn' : undefined;
      if (!level) continue;
      const key = `${level}:${st.scope}:${st.scope === 'chat' ? `${r.bot}/${r.chatId}` : r.bot}:${st.unit}`;
      if (this.warned.has(key)) continue;
      this.warned.add(key);
      if (level === 'over') this.warned.add(key.replace(/^over:/, 'warn:'));
      out.push({ state: st, level });
    }
    return out;
  }

  /** Admin: let this chat run past its limits until the day ends. */
  override(botId: string, chatId: number): void {
    this.roll();
    this.overrides.add(`${botId}/${chatId}`);
  }

  clearOverride(botId: string, chatId: number): boolean {
    this.roll();
    return this.overrides.delete(`${botId}/${chatId}`);
  }
}

export function fmtBudget(st: BudgetState): string {
  const scope = t(st.scope === 'chat' ? 'integrations.usage.budget.chat' : 'integrations.usage.budget.bot');
  const v = (n: number) => (st.unit === 'usd' ? `$${n.toFixed(2)}` : `${Math.round(n).toLocaleString('en-US')} tokens`);
  return t('integrations.usage.budget.line', { scope, spent: v(st.spent), limit: v(st.limit), pct: Number.isFinite(st.ratio) ? Math.round(st.ratio * 100) : '∞' });
}
