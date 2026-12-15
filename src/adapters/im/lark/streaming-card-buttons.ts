// tgmux: partial port of botmux (MIT) src/im/lark/streaming-card-buttons.ts: only the advisor model check
// claude-advisor-session.ts needs. See THIRD_PARTY_NOTICES.md.
const ADVISOR_MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]*(?:\[[A-Za-z0-9]+\])?$/;
const ADVISOR_MODEL_MAX = 64;

export function normalizeClaudeAdvisorButtonModel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const model = value.trim();
  return model.length <= ADVISOR_MODEL_MAX && ADVISOR_MODEL_SHAPE.test(model) ? model : undefined;
}
