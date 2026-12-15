// tgmux: stub of botmux (MIT) src/services/bridge-fallback-gate.ts: only the sentinel helpers the ported adapters import; the
// botmux transcript-reply fallback behind it has no tgmux counterpart (replies come from `tgmux send`). See THIRD_PARTY_NOTICES.md.
import { SENTINEL } from '../../sendmode/prompts.js';

/** tgmux's "nothing to send" token (botmux: BOTMUX_NOTHING_TO_SEND). */
export const BRIDGE_NOTHING_TO_SEND_SENTINEL = SENTINEL;
/** Superseded botmux token name, still recognized in transcripts. */
export const BRIDGE_NO_REPLY_SENTINEL_LEGACY = 'BOTMUX_NO_REPLY';

const OAI_MEMORY_CITATION_OPEN = '<oai-mem-citation>';
const OAI_MEMORY_CITATION_SUFFIX = /^<oai-mem-citation>\s*<citation_entries>(?:(?!<\/citation_entries>)[\s\S])*?<\/citation_entries>\s*<rollout_ids>(?:(?!<\/rollout_ids>)[\s\S])*?<\/rollout_ids>\s*<\/oai-mem-citation>\s*$/;

/** Remove a Codex-family CLI's internal memory-attribution envelope when it is a
 * complete suffix of an outbound answer. The rollout keeps the block in its
 * source transcript; only the copy headed to a user-facing surface is cleaned.
 *
 * Deliberately conservative:
 *   - the block must begin at a line boundary and be the final non-whitespace
 *     content;
 *   - both required child sections and every closing tag must be present;
 *   - inline/mid-body mentions, malformed blocks, and fenced examples (whose
 *     closing fence follows the XML) are preserved verbatim. */
export function stripTrailingOaiMemoryCitation(text: string): string {
  const start = text.lastIndexOf(OAI_MEMORY_CITATION_OPEN);
  if (start < 0) return text;
  if (start > 0 && text[start - 1] !== '\n' && text[start - 1] !== '\r') return text;
  if (!OAI_MEMORY_CITATION_SUFFIX.test(text.slice(start))) return text;

  // Remove the blank-line separator that belonged to the metadata suffix, but
  // otherwise leave the visible answer byte-for-byte unchanged.
  return text.slice(0, start).replace(/[ \t]*(?:\r?\n[ \t]*)+$/, '');
}

const BRIDGE_SENTINEL_TOKENS: readonly string[] = [
  BRIDGE_NOTHING_TO_SEND_SENTINEL,
  BRIDGE_NO_REPLY_SENTINEL_LEGACY,
];

export function isBridgeNothingToSendFinal(finalText: string | undefined): boolean {
  if (finalText === undefined) return false;
  const visibleFinalText = stripTrailingOaiMemoryCitation(finalText);
  // "Genuine silence" signal: the final, after stripping a trailing sentinel
  // line, has NOTHING left. This is the #554 case the sentinel exists for — the
  // model was triggered (e.g. ambient group chatter, or a message addressed to
  // another bot) and deliberately produced no answer, terminating with only the
  // sentinel. Suppress the whole turn so no noise reaches chat.
  //
  // NOTE (behavior change vs the old drop-whole-turn rule): a final that is
  // PROSE followed by a trailing sentinel line is NO LONGER treated as silence.
  // Earlier the whole turn was dropped, which ghosted users who did real work,
  // forgot to `botmux send`, and ended with the sentinel. Now the prose is the
  // real answer: stripTrailingBridgeSentinelLine removes the sentinel line and
  // callers forward the remainder through the normal send-marker gate (so a turn
  // that already `botmux send`-ed is still suppressed, but an un-sent answer is
  // delivered instead of lost). Only a final that is EMPTY once the sentinel is
  // stripped counts as silence here.
  return stripTrailingBridgeSentinelLine(visibleFinalText).trim().length === 0
    && hasTrailingBridgeSentinelLine(visibleFinalText);
}

/** True when the LAST non-empty line of `finalText` is exactly a sentinel token
 *  (current or legacy). Used to tell "model deliberately terminated with the
 *  sentinel" apart from a normal answer that merely mentions the token inline
 *  or has prose after it. */
export function hasTrailingBridgeSentinelLine(finalText: string): boolean {
  const lines = finalText.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.length === 0) continue;
    return BRIDGE_SENTINEL_TOKENS.includes(line);
  }
  return false;
}

/** Remove the trailing RUN of standalone sentinel lines (current or legacy
 *  token, mixable) plus interleaved blank lines from `finalText`, returning the
 *  text that should actually reach chat.
 *
 *  Stripping the whole trailing run — not just one line — is required to keep the
 *  "literal token never reaches chat" guarantee: a model can emit the sentinel
 *  more than once (`prose\nTOKEN\nTOKEN`, or a bare `TOKEN\nTOKEN`). A one-line
 *  strip would leave a surviving token to leak, and a bare multi-token final
 *  would be misjudged as "not silence" and post a literal token — a regression
 *  vs the old whole-turn suppression. We peel blank + sentinel lines off the end
 *  until the last remaining line is real prose (or nothing is left).
 *
 *    - `BOTMUX_NOTHING_TO_SEND`                 → "" (silence)
 *    - `TOKEN\nTOKEN` / `TOKEN\n\nTOKEN`        → "" (silence — all tokens peeled)
 *    - `<prose>\n\nBOTMUX_NOTHING_TO_SEND`      → `<prose>` (the real answer)
 *    - `<prose>\nTOKEN\nTOKEN`                  → `<prose>` (both tokens peeled)
 *    - `<prose ending mid-sentence …TOKEN>`     → unchanged (token inline)
 *    - `TOKEN\n\n<more prose>`                  → unchanged (token not trailing)
 *  When the last non-empty line is NOT a sentinel, the input is returned as-is;
 *  leading content is untouched. Mixed current/legacy tokens in the run all peel. */
export function stripTrailingBridgeSentinelLine(finalText: string): string {
  const lines = finalText.split('\n');
  // Walk back from the end, skipping blank lines and standalone sentinel lines.
  // Stop at the first line that is real prose (or run off the top).
  let end = lines.length - 1;
  let strippedASentinel = false;
  while (end >= 0) {
    const trimmed = lines[end].trim();
    if (trimmed.length === 0) { end--; continue; }          // blank — peel
    if (BRIDGE_SENTINEL_TOKENS.includes(trimmed)) {          // standalone token — peel
      strippedASentinel = true;
      end--;
      continue;
    }
    break;                                                   // real prose — stop
  }
  // If the tail had no standalone sentinel at all, return verbatim (don't trim
  // trailing blanks of an ordinary answer — matches prior behavior).
  if (!strippedASentinel) return finalText;
  // Drop any blank lines now orphaned before the first surviving prose line.
  while (end >= 0 && lines[end].trim().length === 0) end--;
  return lines.slice(0, end + 1).join('\n');
}
