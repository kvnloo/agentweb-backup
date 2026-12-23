import { redactMetaToken } from '../utils/metaReadErrorClass';

/**
 * A Meta Toolkit call outside the external surface or refused by a guard (tool-level error).
 * ENG-3459: many refusals quote Meta's own message, and Graph can echo the access token in it, so
 * the token is cut out here once instead of at every throw site.
 */
export class MetaToolkitRefusal extends Error {
  constructor(message: string) {
    super(typeof message === 'string' ? redactMetaToken(message) : message);
    this.name = 'MetaToolkitRefusal';
  }
}

/**
 * ENG-3543: the rows of a Graph list answer. An answer with no list is a failed read, not an empty
 * list, so a caller that asks "is this in use?" or "is it gone?" can never take it for a no.
 */
export function requireMetaRows(res: any, refusal: string): any[] {
  if (!Array.isArray(res?.data)) throw new MetaToolkitRefusal(refusal);
  return res.data;
}
