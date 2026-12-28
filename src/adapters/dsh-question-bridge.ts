// tgmux: stub of botmux (MIT) src/adapters/dsh-question-bridge.ts: botmux patches DeepSeek Harness so its questions become Lark cards; tgmux leaves the CLI unpatched. See THIRD_PARTY_NOTICES.md.
export interface DshQuestionBridgePatch {
  patchPath: string;
  readonlyRoot: string;
}

export function ensureDshQuestionBridgePatch(_o?: Record<string, unknown>): DshQuestionBridgePatch | undefined {
  return undefined;
}
