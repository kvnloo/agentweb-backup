/**
 * ENG-3401 / ENG-2981: a bounce of an email sent directly from a connected Gmail mailbox (Emma's own sends, a manual send) lands in that mailbox's inbox, and nothing
 * read it, so the address stayed contactable. Bounces of sequence sends are read from the sent message's own thread (dripNativeMailCheck); this reads the notices themselves.
 *
 * A notice marks a lead do-not-contact only when ALL of these hold:
 *  - it names its failed recipient in its machine-readable part (Final-Recipient / X-Failed-Recipients), never guessed from the text;
 *  - it refers (In-Reply-To / References) to an email THIS mailbox sent, and the failed address is one of that email's recipients: a forged or unrelated notice marks nobody;
 *  - it is Gmail's own notice (sent from mailer-daemon@googlemail.com, DKIM-passed according to the first Authentication-Results header, not in Spam or Trash) AND addressed to the sender
 *    of the email it is about (a genuine notice that was sent on to us unchanged still passes DKIM, but is addressed to someone else): anyone who has seen a Message-ID we sent could write a
 *    mail that looks like a notice for it;
 *  - the status code that proves it comes from a Final-Recipient block of the delivery report that names the address (X-Failed-Recipients alone can end an enrollment, never write a lead off);
 *  - the bounce is hard AND rests on a status code that names a missing recipient (the classifier ignores our own subject echoed in the notice).
 * Anything else is only counted.
 */
import { classifyNativeBounceWithBasis, isAuthenticGmailNotice, provableFailedRecipients } from './dripNativeMailCheck';
import { suppressBouncedAddress } from './bounceSuppression';
import type { IEmailService, ThreadMessage } from './emailProviderService';

export interface GmailBounceSweepResult {
  scanned: number;
  /** Notices that name a recipient of an email this mailbox sent. */
  ours: number;
  /** Leads marked do-not-contact. */
  flagged: number;
  /** Notices left alone (not ours, no named recipient, not a provable hard bounce). */
  ignored: number;
  /** Marking or lookups that failed: the notice is looked at again by the next run. */
  failed: number;
}

type Provider = Pick<IEmailService, 'findDeliveryFailures' | 'getSentRecipients'>;

const messageIdsOf = (m: ThreadMessage): string[] => {
  const raw = [m.headers['in-reply-to'] ?? '', m.headers['references'] ?? ''].flat().join(' ');
  return [...new Set([...raw.matchAll(/<([^<>\s]{1,300})>/g)].map((r) => r[1]))].slice(0, 5);
};

const SEEN_LIMIT = 5000;

/** Reads one mailbox's recent delivery-failure notices and marks the leads they prove dead. `seen` (notice ids) only saves repeat work; the marking is idempotent without it. */
export async function sweepGmailBounces(
  userId: string,
  accountId: string,
  provider: Provider,
  opts: { after: Date; seen?: Set<string>; max?: number },
): Promise<GmailBounceSweepResult> {
  const result: GmailBounceSweepResult = { scanned: 0, ours: 0, flagged: 0, ignored: 0, failed: 0 };
  if (!provider.findDeliveryFailures || !provider.getSentRecipients) return result;
  const notices = await provider.findDeliveryFailures(userId, accountId, { after: opts.after, max: opts.max, skip: (id) => !!opts.seen?.has(`${userId}|${accountId}|${id}`) });
  for (const notice of notices) {
    const key = `${userId}|${accountId}|${notice.id}`;
    if (opts.seen?.has(key)) continue;
    result.scanned++;
    try {
      const failed = provableFailedRecipients(notice);
      const refs = messageIdsOf(notice);
      if (failed.length === 0 || refs.length === 0) { result.ignored++; opts.seen?.add(key); continue; }
      // The email this mailbox sent that the notice is about.
      const sent: Array<{ recipients: string[]; subject: string; from: string }> = [];
      for (const ref of refs) {
        const found = await provider.getSentRecipients(userId, accountId, ref);
        if (found) sent.push(found);
      }
      if (sent.length === 0) {
        result.ignored++;
        // A young notice may be ahead of the Sent search index: look again at the next run. An older one is not about an email this mailbox can find: remember it.
        if (!(Date.now() - (Date.parse(notice.receivedAt ?? '') || 0) < 30 * 60 * 1000)) opts.seen?.add(key);
        continue;
      }
      if (!isAuthenticGmailNotice(notice, [...sent.map((x) => x.from), accountId])) { result.ignored++; opts.seen?.add(key); continue; } // not Gmail's own notice, or not one addressed to this mailbox: never writes a lead off
      let handled = true;
      for (const address of failed) {
        const original = sent.find((s) => s.recipients.includes(address));
        if (!original) { result.ignored++; continue; }
        if (!isAuthenticGmailNotice(notice, [original.from, accountId])) { result.ignored++; continue; } // addressed to the sender of THAT email
        result.ours++;
        const verdict = classifyNativeBounceWithBasis(notice, address, original.subject.replace(/^\s*(?:(?:re|fw|fwd)\s*:\s*)+/i, '').trim().toLowerCase());
        if (verdict.kind !== 'hard' || !verdict.byCode) { result.ignored++; continue; }
        const { flagged, failed: failedSteps } = await suppressBouncedAddress({ userId }, address, `Delivery failure of an email sent from a connected Gmail mailbox (notice ${notice.id})`);
        result.flagged += flagged;
        if (failedSteps > 0) { result.failed++; handled = false; } // look at this notice again on the next run
      }
      if (handled) opts.seen?.add(key);
    } catch (error) {
      result.failed++;
      console.error(`[gmailBounceSweep] notice ${notice.id} of ${accountId}:`, (error as Error).message);
    }
  }
  if (opts.seen && opts.seen.size > SEEN_LIMIT) opts.seen.clear();
  return result;
}
