/** Pure multimodal attachment helpers shared by the Pi sandbox loop and tests. */

export const MODEL_INPUT_MODALITIES = ['text', 'image'];
export const MAX_MODEL_REQUEST_BYTES = 32 * 1024 * 1024;
export const MAX_PROMPT_IMAGES = 4;
export const MAX_IMAGE_BASE64_LENGTH = 14_000_000;
export const ALLOWED_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]);

/**
 * Normalizes wire turn attachments into Pi `ImageContent` entries
 * (`{ type: 'image', mimeType, data }`). Invalid, empty, oversize, or
 * non-image entries are safely dropped rather than crashing the loop.
 */
export function normalizePromptImages(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return [];
  const images = [];
  for (const item of attachments) {
    if (images.length >= MAX_PROMPT_IMAGES) break;
    if (!item || typeof item !== 'object') continue;
    const kind = typeof item.kind === 'string' ? item.kind.toLowerCase() : 'image';
    if (kind !== 'image') continue;

    let raw = item.data_base64 ?? item.dataBase64 ?? item.data;
    if (typeof raw !== 'string') continue;
    raw = raw.trim();

    let inferredMime = null;
    if (raw.startsWith('data:')) {
      const idx = raw.indexOf(';base64,');
      if (idx > 5) {
        inferredMime = raw.slice(5, idx).trim().toLowerCase();
        raw = raw.slice(idx + ';base64,'.length).trim();
      }
    }

    const mimeType = String(
      item.mime_type ?? item.mimeType ?? inferredMime ?? '',
    )
      .trim()
      .toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) continue;

    const compact = raw.replace(/\s+/g, '');
    if (!compact || compact.length > MAX_IMAGE_BASE64_LENGTH) continue;
    images.push({ type: 'image', mimeType, data: compact });
  }
  return images;
}
