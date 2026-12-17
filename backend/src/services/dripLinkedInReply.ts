/**
 * Has the lead answered on LinkedIn? (ENG-3261) Read on the account that wrote to them, or on the sequence owner's own accounts, never on a shared one.
 */
import { dripSequenceDb, type DripSequence, type SequenceEnrollment } from './dripSequenceDb';
import { NativeMailCheckDeferredError } from './dripNativeMailCheck';
import { linkedInOutreachService } from './linkedInOutreachService';
import { hasInviteStep, isLinkedInStep } from '../utils/linkedInStep';

/** We could not tell whether the lead answered on LinkedIn: the step waits under the rules of an unreadable mailbox (see the worker). */
export class LinkedInReplyUnreadableError extends NativeMailCheckDeferredError {
  constructor(reason: string, accountLevel: boolean) {
    super(reason, accountLevel);
    this.name = 'LinkedInReplyUnreadableError';
    this.message = `Could not verify replies on LinkedIn: ${reason}`;
  }
}

/**
 * What a failed LinkedIn call says. 'account': the account cannot do this now (signed out, rate limited, at its invitation cap). 'recipient': LinkedIn refused
 * this one person. 'unknown': a timeout, a server error, anything else; the call may have gone through.
 */
export function linkedInErrorKind(err: any): 'account' | 'recipient' | 'unknown' {
  const message = String(err?.message ?? '');
  const status = Number(err?.structuredError?.status ?? err?.status ?? err?.code);
  const classification = err?.structuredError?.classification;
  if (/cannot resend yet/i.test(message) || /limit_exceeded/.test(String(err?.structuredError?.code ?? '')) || status === 429 || status === 401 || status === 403 || classification === 'AUTH_ERROR') return 'account';
  if (/^cannot send invite:|already invited|already connected|should delay/i.test(message) || (status >= 400 && status < 500 && status !== 408)) return 'recipient';
  return 'unknown';
}

export interface LinkedInReply { id: string; provider_id: string; text: string | null; timestamp: string }

/** The account whose conversations with this lead can be trusted, or null. `strict`: one that is proven signed in. */
export async function accountToRead(enrollment: SequenceEnrollment, sequence: DripSequence, strict: boolean): Promise<string | null> {
  const { resolveLinkedInAccountForWrite } = await import('./agentMode/linkedInDailyVolumeGate');
  const passed = (sequence.steps ?? []).slice(0, enrollment.currentStep).filter((s) => isLinkedInStep(s) && s.linkedInAccountId);
  const wrote = enrollment.linkedInAccountId ?? passed[passed.length - 1]?.linkedInAccountId;
  if (wrote && await resolveLinkedInAccountForWrite(enrollment.userId, wrote)) {
    const state = await linkedInOutreachService.probeAccountSession(wrote);
    if (state === 'connected' || (state === 'unknown' && !strict)) return wrote;
    if (state === 'unknown') return null;
  }
  if (!wrote || !strict) return linkedInOutreachService.resolveAccountId(enrollment.userId, { ownOnly: true, ...(strict ? { verifiedOnly: true } : {}) });
  // The account that wrote is gone or signed out. Connecting LinkedIn again gives it a new id: the same LinkedIn member under that id has the same
  // conversations. Another member's account would show no reply whatever the lead did, so it proves nothing and is not used.
  if (enrollment.linkedInSenderMemberId) {
    for (const id of await linkedInOutreachService.listUserOwnedUnipileAccountIds(enrollment.userId, { oneNamePerAccount: true })) {
      if (id !== wrote && await linkedInOutreachService.getAccountMemberId(id) === enrollment.linkedInSenderMemberId
        && await linkedInOutreachService.probeAccountSession(id) === 'connected') return id;
    }
  }
  return null;
}

/**
 * The lead's first LinkedIn message since they were enrolled, or null. In a sequence with a connection-request step, once there is a conversation to watch on
 * LinkedIn, a conversation that cannot be read throws LinkedInReplyUnreadableError instead of counting as "no reply". Every other sequence goes on, as before.
 */
export async function findLinkedInReply(enrollment: SequenceEnrollment, sequence: DripSequence, linkedInUrl: string | null): Promise<LinkedInReply | null> {
  const invites = hasInviteStep(sequence.steps);
  const inTouch = !!enrollment.lastLinkedInSentAt || !!enrollment.linkedInAccountId;
  const strict = invites && inTouch;
  // Nobody is known to be in touch with this person yet and their LinkedIn id is not known: finding it costs a profile view per lead, for the whole list at once, on an
  // account whose requests are limited to a few a day. The step finds it when its turn comes.
  if (invites && !inTouch && !enrollment.linkedInProviderId) return null;
  try {
    const accountId = await accountToRead(enrollment, sequence, strict);
    if (!accountId) {
      if (strict) throw new LinkedInReplyUnreadableError('the LinkedIn account that wrote to this lead is not connected', true);
      return null;
    }
    let providerId = enrollment.linkedInProviderId;
    if (!providerId && linkedInUrl) {
      providerId = await linkedInOutreachService.resolveProviderId(linkedInUrl, true, accountId).catch((err) => { if (strict) throw err; return undefined; });
      // Saved the first time it is resolved: a HELD email step never reaches the LinkedIn send that used to cache it, and each look would fetch the profile again.
      if (providerId) void Promise.resolve().then(() => dripSequenceDb.setEnrollmentLinkedInProviderId(enrollment.enrollmentId, providerId as string)).catch(() => {});
    }
    if (!providerId) return null;
    const enrolledAt = new Date(enrollment.enrolledAt).getTime();
    const messages = await linkedInOutreachService.getMessagesWithContact(providerId, accountId);
    // `is_sender` has been wrong before: what the account itself wrote is never a reply. (Reactions and notices are not messages; the reader leaves them out.)
    const replies = messages.filter((m) => m.is_sender === 0 && !(m.sender_id && m.sender_id === enrollment.linkedInSenderMemberId) && new Date(m.timestamp).getTime() > enrolledAt);
    return replies.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))[0] ?? null;
  } catch (err: any) {
    if (err instanceof LinkedInReplyUnreadableError) throw err;
    if (strict) throw new LinkedInReplyUnreadableError(String(err?.message ?? err), linkedInErrorKind(err) !== 'recipient');
    console.error(`[dripWorker] LinkedIn reply check failed for enrollment ${enrollment.enrollmentId}:`, err);
    return null; // as before: an unreadable LinkedIn does not hold this sequence
  }
}
