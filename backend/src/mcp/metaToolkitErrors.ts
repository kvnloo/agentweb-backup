import { redactMetaToken } from '../utils/metaReadErrorClass';

/** Why an ad platform failed a call: its short code and HTTP status, never its text. */
export interface PlatformFailure { errorCode?: string; code?: number }

/**
 * A Meta Toolkit call outside the external surface or refused by a guard (tool-level error).
 * ENG-3459: many refusals quote Meta's own message, and Graph can echo the access token in it, so
 * the token is cut out here once instead of at every throw site.
 * ENG-3630: `failure` is set when the platform failed the call, not Zoma; such a call leaves a failed-call row.
 */
export class MetaToolkitRefusal extends Error {
  constructor(message: string, readonly failure?: PlatformFailure) {
    super(typeof message === 'string' ? redactMetaToken(message) : message);
    this.name = 'MetaToolkitRefusal';
  }
}

/** ENG-3706: Meta answered, but not in a way we can use. The platform failed the call, so it leaves a failed-call row. */
export const UNUSABLE_ANSWER: PlatformFailure = { errorCode: 'invalid_output' };

/**
 * ENG-3543: the rows of a Graph list answer. An answer with no list is a failed read, not an empty
 * list, so a caller that asks "is this in use?" or "is it gone?" can never take it for a no.
 */
export function requireMetaRows(res: any, refusal: string): any[] {
  if (!Array.isArray(res?.data)) throw new MetaToolkitRefusal(refusal, UNUSABLE_ANSWER);
  return res.data;
}
