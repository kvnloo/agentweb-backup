/**
 * ENG-3401: the proof that an email in a customer's Sent folder was outreach this platform sent (a sequence step or an agent's direct send), not a person's own mail.
 * Gmail returns its own id for a send, not the Message-ID a reply cites, so the sent email itself carries the mark: an HMAC over the mailbox owner's user id, in a header.
 * It is read only from the copy in that mailbox's Sent folder, which a stranger cannot write to; quoting, forwarding or answering an email by hand does not copy the header.
 */
import { createHmac, timingSafeEqual } from 'crypto';
import { getJwtSecret } from '../config/jwt';

export const OUTREACH_MARK_HEADER = 'X-Send-Ref';

export const outreachMark = (userId: string): string => createHmac('sha256', getJwtSecret()).update(`outreach-mark|${userId}`).digest('hex');

/** True only for exactly one header holding the mark of this user. */
export function isOutreachMark(values: readonly string[], userId: string): boolean {
  const value = values.length === 1 ? values[0].trim() : '';
  if (!userId || !/^[0-9a-f]{64}$/.test(value)) return false;
  return timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(outreachMark(userId), 'hex'));
}
