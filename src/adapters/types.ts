// tgmux: stub of botmux (MIT) src/types.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
/** Codex App caller metadata (Lark listener provenance); opaque to tgmux. */
export interface TrustedCaller { [k: string]: unknown }
export interface CodexAppTurnInput { text: string; [k: string]: unknown }

export interface CodexAppEffortResult {
  status: 'applied' | 'future_only' | 'invalid' | 'unavailable' | 'error';
  choices?: string[];
  reason?: 'step_model_switching_disabled' | 'target_unavailable' | 'cli_next_turn' | 'cli_menu_unavailable' | 'shared_adopt';
  /** Qoder only: outcome of compensating an ambiguous native effort write. */
  rollback?: 'succeeded' | 'failed';
  observedModel?: string;
  observedReasoningEffort?: string | null;
}
