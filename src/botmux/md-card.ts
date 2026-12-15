// Ported from botmux (MIT), src/im/lark/md-card.ts: the runtime-identity label helpers of the status /
// reply card (model, effort). Lark Markdown escaping and the non-breaking-space rewrite are dropped
// (tgmux escapes for Telegram HTML itself). See THIRD_PARTY_NOTICES.

/** Collapse to one line and clip (botmux compactRuntimeLabel without the Lark Markdown escaping). */
export function compactRuntimeLabel(value: string | undefined, maxLength: number): string | undefined {
  const normalized = value
    ?.trim()
    .replace(/[ \t]*(?:\r\n?|\n|\u2028|\u2029)+[ \t]*/g, ' ');
  if (!normalized) return undefined;
  return normalized.length > maxLength
    ? `${normalized.slice(0, Math.max(1, maxLength - 1))}…`
    : normalized;
}

/** Strip a leading `provider/` routing namespace from a model id so the card
 *  shows the bare model name (e.g. `model_hub/es1_orange_o48` →
 *  `es1_orange_o48`). Only a clean single-token prefix (alphanumerics, `.`, `_`,
 *  `-`) followed by one slash is removed, so a value with no slash
 *  (`gpt-5.6-sol`) or arbitrary text containing a slash is returned unchanged. */
export function stripModelProviderPrefix(value: string | undefined): string | undefined {
  if (!value) return value;
  return value.replace(/^[A-Za-z0-9._-]+\//, '');
}

/** Runtime effort label (botmux runtimeEffortLabel without the locale-specific source qualifier). */
export function runtimeEffortLabel(reasoningEffort: string | undefined, capitalize: boolean): string {
  const compact = compactRuntimeLabel(reasoningEffort, 10);
  if (!compact) return '';
  return capitalize
    ? (compact === 'xhigh' ? 'XHigh' : compact.charAt(0).toUpperCase() + compact.slice(1))
    : compact;
}

/** Runtime identity shared by status and reply cards, independent of metrics
 *  (botmux cardUsageRuntimeSegment, plain text). Missing model/effort is never guessed. */
export function cardUsageRuntimeSegment(usage: { model?: string; reasoningEffort?: string }): string | null {
  const model = compactRuntimeLabel(stripModelProviderPrefix(usage.model), 64);
  if (!model) return null;
  const effortLabel = runtimeEffortLabel(usage.reasoningEffort, false);
  return `${model}${effortLabel ? ` ${effortLabel}` : ''}`;
}

/** Friendly Claude model name for card copy: `claude-fable-5-1[1m]` → `Fable 5.1`,
 *  `claude-opus-5` → `Opus 5`, `claude-haiku-4-5-20251001` → `Haiku 4.5`.
 *  Anything that is not a recognised `claude-<family>-<major>[-<minor>][-<date>]`
 *  id keeps its raw form.
 *
 *  The minor is capped at TWO digits on purpose. Date-suffixed ids without a
 *  minor (`claude-opus-4-20250514`) otherwise let the minor group swallow the
 *  date and render "Opus 4.20250514"; with the cap the regex backtracks into
 *  the date branch and the id reads as plain "Opus 4". No real Claude minor has
 *  ever been longer than two digits. */
export function claudeModelLabel(id: string): string {
  const bare = id.trim().replace(/\[[^\]]*\]$/, '').trim();
  const m = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{6,})?$/i.exec(bare);
  if (!m) return id.trim();
  const family = m[1].toLowerCase();
  return `${family.charAt(0).toUpperCase()}${family.slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}`;
}
