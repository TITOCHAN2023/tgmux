// tgmux: stub of botmux (MIT) src/services/bridge-turn-journal.ts: only the types the Doubao transcript reader names; tgmux keeps no turn journal. See THIRD_PARTY_NOTICES.md.
export interface DoubaoExportJournalCall {
  id: string;
  description?: string;
  /** Deterministic export text derived from full tool arguments/results for
   *  known description-less tools. Older checkpoints omit it. */
  anchor?: string;
  /** A manage_environment call whose matching tool_result has not arrived yet.
   *  Persisting this correlation lets a reattached worker consume that result
   *  without accepting device-shaped JSON from an unrelated tool. */
  awaitingDeviceName?: true;
}

/** Whole-turn Doubao export metadata captured at the same native frontier as
 *  nativeUserProof. Call ids make post-restore drain observation idempotent;
 *  ordered descriptions/anchors preserve duplicate text from distinct calls. */
export interface DoubaoExportJournalState {
  trajectoryOffset: number;
  calls: DoubaoExportJournalCall[];
}
