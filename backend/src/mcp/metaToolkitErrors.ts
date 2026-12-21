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

/** A refusal because the caller named an object outside the selected ad account (HTTP 403, not 400). */
export class MetaToolkitForbidden extends MetaToolkitRefusal {
  readonly forbidden = true;
  constructor(message: string) {
    super(message);
    this.name = 'MetaToolkitForbidden';
  }
}
