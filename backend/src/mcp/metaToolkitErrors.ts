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
