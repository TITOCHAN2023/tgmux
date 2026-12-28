// tgmux: stub of botmux (MIT) src/services/codex-bridge-queue.ts: only the names the ported adapters import; the
// botmux worker's turn-attribution queue has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
import { createHash } from 'node:crypto';
import { normaliseForFingerprint } from '../../botmux/claude-transcript.js';

/** Identity of a whole input, whitespace-normalised. */
export function wholeInputHash(text: string): string {
  return createHash('sha256').update(normaliseForFingerprint(text), 'utf8').digest('hex');
}

/** The fields of botmux's pending-turn record the ported readers look at. */
export interface CodexPendingTurn {
  turnId: string;
  dispatchAttempt?: number;
  started: boolean;
  terminalStatus?: 'completed' | 'failed' | 'ambiguous';
  finalText?: string;
  userText?: string;
  submittedInputText?: string;
  wholeInputHash?: string;
  isLocal?: boolean;
  nativeInputText?: string;
  nativeUserProof?: { uuid: string; hash: string; timestampMs: number };
  transcriptStartTimeMs?: number;
  [key: string]: unknown;
}
