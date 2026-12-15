// tgmux: stub of botmux (MIT) src/services/codex-bridge-queue.ts: only the names the ported adapters import; the
// botmux worker's turn-attribution queue has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.

/** The fields of botmux's pending-turn record the ported readers look at. */
export interface CodexPendingTurn {
  turnId: string;
  dispatchAttempt?: number;
  started: boolean;
  terminalStatus?: 'completed' | 'failed' | 'ambiguous';
  finalText?: string;
  [key: string]: unknown;
}
