/**
 * ENG-3401 (B2): wake on reconnect. When an owner reconnects a Gmail or Outlook mailbox (its new token saved), their leads held because that mailbox could not
 * be read (`mailbox_disconnected` on that account) are looked at again on the next worker tick, instead of waiting out the 6-hour retry.
 *
 * - Runs only when one of the owner's sequences notes the problem `disconnected|<provider>|<accountId>` (mailboxHolds): with none, no enrollment is read.
 * - Each such note is ended as `reconnect` (clearMailboxHold with the owner, so the owner's claim row gets `endedAt`): a new disconnection of the same
 *   mailbox is then news after a day, on whichever of the owner's sequences it comes back (B1-M "Exact behaviour" 5, test 41).
 * - Only this owner's rows are woken (another AgentWeb user connecting the same address is someone else), and only while each is still held for exactly that
 *   account. A mailbox reconnected under a new account id matches nothing: its leads are looked at on their 6-hour retry.
 * - Never throws and is never awaited by the route: a failure is logged, and the 6-hour retry covers it (also when the server stops half way).
 */
import { dripSequenceDb } from './dripSequenceDb';
import { mailboxHoldKey } from './mailFailureClass';

export interface WakeResult {
  /** Sequences whose `disconnected` note for this account was ended as a reconnect. */
  sequences: number;
  /** Held leads set to be looked at now. */
  woken: number;
}

export async function wakeHeldFor(userId: string, provider: 'gmail' | 'outlook', accountId: string): Promise<WakeResult> {
  if (!userId || !accountId) return { sequences: 0, woken: 0 };
  const key = mailboxHoldKey('disconnected', { provider, accountId });
  const sequences = (await dripSequenceDb.listMailboxHoldsForUser(userId)).filter((s) => !!s.mailboxHolds && Object.prototype.hasOwnProperty.call(s.mailboxHolds, key));
  if (sequences.length === 0) return { sequences: 0, woken: 0 };
  for (const s of sequences) await dripSequenceDb.clearMailboxHold(s.sequenceId, key, 'reconnect', userId);
  let woken = 0;
  for (const row of await dripSequenceDb.listHeldEnrollmentsForAccount(userId, 'mailbox_disconnected', provider, accountId)) {
    if (await dripSequenceDb.wakeHeldEnrollment(row.enrollmentId, 'mailbox_disconnected', provider, accountId)) woken++;
  }
  return { sequences: sequences.length, woken };
}

/** What the OAuth routes call after the token is saved: detached, never throws, never delays the answer. */
export function wakeHeldForDetached(userId: string, provider: 'gmail' | 'outlook', accountId: string): void {
  void wakeHeldFor(userId, provider, accountId).then(
    (r) => { if (r.woken > 0 || r.sequences > 0) console.log(`[mailboxReconnectWake] ${provider} reconnected: ${r.woken} held lead(s) woken on ${r.sequences} sequence(s)`); },
    (e) => console.error(`[mailboxReconnectWake] Could not wake leads held for a reconnected ${provider} mailbox (the 6-hour retry covers it):`, (e as Error)?.name ?? 'Error'),
  );
}
