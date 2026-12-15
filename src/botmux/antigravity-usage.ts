// Ported from botmux (MIT), src/services/antigravity-usage.ts: getAntigravityModelContextWindow verbatim.
// The runtime-model observation reads agy's conversation database through node:sqlite, which Node 20
// does not have, so those two readers are stubs here (no model observation; the transcript's own
// `model` field and the configured model are used instead). See THIRD_PARTY_NOTICES.

export function getAntigravityModelContextWindow(model: string): number {
  const m = model.toLowerCase();
  if (m.includes('claude')) {
    if (m.includes('1m')) return 1_000_000;
    return 200_000;
  }
  if (m.includes('gemini')) {
    return 1_000_000;
  }
  return 1_000_000;
}

/** Stub (botmux reads gen_metadata from agy's SQLite database): never observes a model. */
export function readLatestAntigravityRuntimeObservation(
  _cliSessionId: string,
  _opts?: { conversationsDir?: string },
): { model?: string; latestRowIdx?: number } {
  return {};
}

/** Stub: no database signature without node:sqlite. */
export function antigravityRuntimeSignature(_cliSessionId: string, _opts?: { conversationsDir?: string }): string | undefined {
  return undefined;
}
