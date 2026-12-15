// Ported from botmux (MIT), src/core/assistant-mode.ts: only the credential-file helper cli-credential-source
// uses. See THIRD_PARTY_NOTICES.md.
export const ASSISTANT_NO_REFRESH_TOKEN = 'botmux-assistant-mode-no-refresh';

export function stripRefreshToken(raw: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return raw; }
  if (!parsed || typeof parsed !== 'object') return raw;
  const o = parsed as Record<string, unknown>;
  const oauth = o.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object') return raw;
  return JSON.stringify({ ...o, claudeAiOauth: { ...(oauth as Record<string, unknown>), refreshToken: ASSISTANT_NO_REFRESH_TOKEN } });
}
