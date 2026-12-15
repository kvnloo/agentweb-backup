export const IMAGE_MODEL_IDS = [
  "gpt-image-1",
  "gpt-image-2",
  "gemini-2.5-flash-image",
  "gemini-3-pro-image",
  "gemini-3.1-flash-image",
  // Retired preview ids, accepted as aliases (LEGACY_IMAGE_MODEL_ALIASES) so that
  // persisted settings, in-flight sessions, scheduled chats and the customer portal's
  // picker keep working. Normalized to the GA id before dispatch.
  "gemini-3-pro-image-preview",
  "gemini-3.1-flash-image-preview",
  "gen4_image",
  "gemini_2.5_flash",
] as const;

/**
 * Retired image-model id -> its GA id. Google lists 2026-06-25 as the earliest shutdown
 * date for both preview endpoints and documents no redirect, so neither may reach the API.
 */
const LEGACY_IMAGE_MODEL_ALIASES: Readonly<Record<string, string>> = {
  "gemini-3-pro-image-preview": "gemini-3-pro-image",
  "gemini-3.1-flash-image-preview": "gemini-3.1-flash-image",
};

export function isLegacyImageModelId(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(LEGACY_IMAGE_MODEL_ALIASES, id);
}

/**
 * Normalize a legacy image-model id to its canonical (GA) equivalent.
 * Unknown/canonical ids (and undefined) pass through unchanged.
 */
export function normalizeImageModel<T extends string | undefined>(model: T): T {
  return model && isLegacyImageModelId(model) ? (LEGACY_IMAGE_MODEL_ALIASES[model] as T) : model;
}
