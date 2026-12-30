import type { EventBus, EventPayload } from '../events.js';
import { log, warn } from '../log.js';
import { escapeHtml } from '../render.js';
import type { Target } from '../store.js';
import { t } from '../i18n/index.js';
import { localeForTarget } from '../i18n/resolve.js';

/**
 * Provider recovery (botmux: bots-json.md §额度用完, global-settings.md §暂态故障自动续跑):
 *   - transient failures (overloaded, 5xx, connection reset): send "continue" up to N times, then
 *     post a failure note with a 🔁 retry button;
 *   - quota / rate-limit exhaustion: switch the chat to the next agent of `quotaFallbackChain`
 *     and re-send the last prompt there with a short summary of where it stopped.
 * Config: `recovery: { transientRetries: 2, transientDelayMs: 5000, quotaFallbackChain: ["codex"] }`.
 */

export interface RecoveryConfig {
  /** Auto-continue attempts after a transient failure (0 = off). Default 0. */
  transientRetries?: number;
  transientDelayMs?: number;
  /** Agents to switch to, in order, when the current one is out of quota. */
  quotaFallbackChain?: string[];
}

export const QUOTA_RE = /quota|usage limit|rate[ -]?limit|\b429\b|insufficient[_ ]quota|exceeded your|credit balance|limit reached|out of credits|額度|限額/i;
export const TRANSIENT_RE = /overloaded|\b5\d\d\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|network error|temporar|service unavailable|internal server error|stream (?:error|ended)/i;

export function classifyError(msg: string | undefined): 'quota' | 'transient' | undefined {
  if (!msg) return undefined;
  if (QUOTA_RE.test(msg)) return 'quota';
  if (TRANSIENT_RE.test(msg)) return 'transient';
  return undefined;
}

export interface RecoveryDeps {
  cfg: () => RecoveryConfig | undefined;
  send: (t: Target, html: string, buttons?: { text: string; data: string }[][]) => Promise<unknown>;
  /** Deliver an automated message (manager.onMessage with auto). */
  deliver: (t: Target, text: string, notice: string, fromId?: number) => Promise<void>;
  /** Switch the chat's agent (opens a new session). */
  switchAgent: (t: Target, agent: string) => Promise<void>;
  agentOf: (t: Target) => string;
  lastPrompt: (sessionId: string) => string | undefined;
  hasAgent: (a: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class Recovery {
  private attempts = new Map<string, { n: number; at: number }>();

  constructor(private d: RecoveryDeps) {}

  attach(bus: EventBus): () => void {
    const u1 = bus.subscribe('turn.finished', (p) => this.onTurn(p));
    return () => u1();
  }

  private key(p: EventPayload<'turn.finished'>): string {
    return `${p.bot ?? ''}/${p.chatId}:${p.threadId ?? 0}`;
  }

  async onTurn(p: EventPayload<'turn.finished'>): Promise<void> {
    const cfg = this.d.cfg();
    if (!cfg || p.chatId === undefined || p.chatId === -1) return;
    const now = (this.d.now ?? Date.now)();
    const k = this.key(p);
    if (p.terminalStatus === 'completed') {
      this.attempts.delete(k);
      return;
    }
    if (p.terminalStatus !== 'failed') return;
    const kind = classifyError(p.error);
    if (!kind) return;
    const target: Target = { chatId: p.chatId, threadId: p.threadId, bot: p.bot };
    const loc = localeForTarget(target);
    const prev = this.attempts.get(k);
    const n = prev && now - prev.at < 15 * 60_000 ? prev.n : 0;
    this.attempts.set(k, { n: n + 1, at: now });
    try {
      if (kind === 'transient') {
        const max = cfg.transientRetries ?? 0;
        if (max <= 0) return;
        if (n >= max) {
          this.attempts.delete(k);
          await this.d.send(target, t('core.recovery.retriesFailed', { max, error: escapeHtml((p.error ?? '').slice(0, 300)) }, loc), p.sessionId ? [[{ text: t('core.recovery.retryBtn', undefined, loc), data: `retry:${p.sessionId}` }]] : undefined);
          return;
        }
        await (this.d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(cfg.transientDelayMs ?? 5000);
        log(`recovery: transient failure in ${k}, continuing (${n + 1}/${max})`);
        await this.d.deliver(target, t('core.recovery.continuePrompt', undefined, loc), t('core.recovery.continueNotice', { n: n + 1, max }, loc), p.senderId);
        return;
      }
      const chain = (cfg.quotaFallbackChain ?? []).filter((a) => this.d.hasAgent(a));
      const cur = p.agent ?? this.d.agentOf(target);
      const i = chain.indexOf(cur);
      const next = chain[i + 1] ?? (i < 0 ? chain[0] : undefined);
      if (!next || n >= chain.length) {
        if (chain.length) await this.d.send(target, t('core.recovery.quotaExhausted', { error: escapeHtml((p.error ?? '').slice(0, 300)) }, loc));
        return;
      }
      const prompt = p.sessionId ? this.d.lastPrompt(p.sessionId) : undefined;
      await this.d.switchAgent(target, next);
      log(`recovery: ${cur} out of quota in ${k}; switched to ${next}`);
      const carry = [
        t('core.recovery.carry', { agent: cur, output: p.output ? t('core.recovery.carryOutput', { output: p.output.slice(-1500) }, loc) : '' }, loc),
        prompt ? t('core.recovery.carryPrompt', { prompt }, loc) : '',
      ].join('');
      await this.d.deliver(target, carry, t('core.recovery.switched', { from: escapeHtml(cur), to: escapeHtml(next) }, loc), p.senderId);
    } catch (e: any) {
      warn('recovery', e?.message || e);
    }
  }
}
