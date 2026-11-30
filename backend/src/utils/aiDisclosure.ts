/**
 * Per-video AI disclosure, as handed over by content-factory.
 *
 * The factory persists it on each approved job at `job.json` →
 * `ai_disclosure.contains_synthetic_media` and forwards that block unchanged. YouTube
 * receives it as `status.containsSyntheticMedia` on `videos.update`.
 *
 * The value is a legal disclosure, so it is never guessed: an absent block means "no
 * disclosure supplied" (the upload behaves exactly as before), while a block that is
 * present but not a strict boolean refuses the publish.
 */

export interface PublishDisclosure {
  /** YouTube `status.containsSyntheticMedia`. Undefined → field not sent. */
  containsSyntheticMedia?: boolean;
}

export class InvalidAiDisclosure extends Error {
  constructor(detail: string) {
    super(`ai_disclosure.contains_synthetic_media must be true or false (${detail}); nothing was published.`);
    this.name = 'InvalidAiDisclosure';
  }
}

/**
 * Parse a job.json-shaped `ai_disclosure` block. Undefined in → undefined out, so a
 * caller that supplies nothing reaches the adapter exactly as before. Throws
 * InvalidAiDisclosure on a malformed block.
 */
export function parseAiDisclosure(raw: unknown): PublishDisclosure | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidAiDisclosure(`got ${raw === null ? 'null' : Array.isArray(raw) ? 'an array' : typeof raw} for ai_disclosure`);
  }
  const value = (raw as Record<string, unknown>).contains_synthetic_media;
  if (typeof value !== 'boolean') {
    throw new InvalidAiDisclosure(value === undefined ? 'field missing' : `got ${value === null ? 'null' : typeof value}`);
  }
  return { containsSyntheticMedia: value };
}
