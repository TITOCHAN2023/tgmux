// tgmux: stub of botmux (MIT) src/services/traex-tool-image-recovery.ts: the error detector only; tgmux does not rewrite CLI transcripts. See THIRD_PARTY_NOTICES.md.
export const TRAEX_TOOL_IMAGE_UPLOAD_ERROR_CODE = 'traex_tool_image_upload_failed';

/** Match the native error, not a quoted phrase in a tool result or prompt. */
export function isTraexToolImageUploadError(error: unknown): boolean {
  let value = error;
  for (let depth = 0; depth < 6; depth++) {
    if (typeof value === 'string') {
      if (value.length > 8_192) return false;
      const message = value;
      try { value = JSON.parse(message); } catch {
        return /^failed to resolve image resource:\s*tool image upload failed;\s*retry the request\s*$/i.test(message.trim());
      }
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      value = record.error ?? record.message;
    } else return false;
  }
  return false;
}
