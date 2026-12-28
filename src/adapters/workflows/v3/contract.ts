// tgmux: stub of botmux (MIT) src/workflows/v3/contract.ts: only the names the ported adapters import; the botmux
// feature behind it has no tgmux counterpart. See THIRD_PARTY_NOTICES.md.
/** botmux workflow v3 env names; tgmux never sets them, so the adapters' checks stay off. */
export const GOAL_ENV = {
  /** Path to the single-sentence goal text file. */
  GOAL_PATH: 'BOTMUX_GOAL_PATH',
  /** Path to this node's resolved `GoalInputs` JSON. */
  INPUTS_PATH: 'BOTMUX_GOAL_INPUTS_PATH',
  /** Directory the worker may write products into (and ONLY here). */
  OUTPUT_DIR: 'BOTMUX_GOAL_OUTPUT_DIR',
  /** Path the worker MUST write its `Manifest` to before exiting. */
  MANIFEST_PATH: 'BOTMUX_GOAL_MANIFEST_PATH',
  /** This attempt's directory (logs, manifest, work/ live under it). */
  ATTEMPT_DIR: 'BOTMUX_GOAL_ATTEMPT_DIR',
  /** Set to '1' — marks a goal-mode run so worker chat/card/ask side effects
   *  stay silent (codex point 4). */
  V3_MARKER: 'BOTMUX_V3_GOAL',
} as const;

/** botmux workflow goals never run in tgmux. */
export function isBotmuxGoalObjective(_text: string): boolean {
  return false;
}
