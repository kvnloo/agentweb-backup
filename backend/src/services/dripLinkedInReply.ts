/**
 * Has the lead answered on LinkedIn? (ENG-3261) Read on the account that wrote to them, or on the sequence owner's own accounts, never on a shared one.
 */
import { dripSequenceDb, type DripSequence, type SequenceEnrollment } from './dripSequenceDb';
import { NativeMailCheckDeferredError } from './dripNativeMailCheck';
import { linkedInOutreachService } from './linkedInOutreachService';
import { accountMemberId, backingOffMs, linkedInErrorKind, looksLikeLinkedInPersonId, type MemberIdCache, ProfileReadHeldError, readLinkedInProfile } from './dripLinkedInReads';
import { hasInviteStep, isLinkedInStep } from '../utils/linkedInStep';
import { classifyMailFailure } from './mailFailureClass';
import { mailboxLabel } from './mailboxHoldWording';

/** We could not tell whether the lead answered on LinkedIn: the step waits under the rules of an unreadable mailbox (see the worker). */
export class LinkedInReplyUnreadableError extends NativeMailCheckDeferredError {
  /**
   * `retryMs`: when to look again, when that is known (the account's back-off ends then); otherwise the worker's own wait for an unreadable account.
   * B1-M: `source.accountId`: the account that was read (when one was picked), so the hold names it.
   */
  constructor(reason: string, accountLevel: boolean, readonly retryMs?: number, source: { accountId?: string | null } = {}) {
    const failure = classifyMailFailure({ name: 'LinkedInReplyUnreadableError', message: reason, accountLevel }, 'linkedin');
    super(reason, accountLevel, false, {
      ...failure,
      ...(source.accountId ? { account: { provider: 'linkedin' as const, accountId: source.accountId, label: mailboxLabel('linkedin') } } : {}),
    });
    this.name = 'LinkedInReplyUnreadableError';
    this.message = `Could not verify replies on LinkedIn: ${reason}`;
  }
}

export { linkedInErrorKind } from './dripLinkedInReads';

export interface LinkedInReply { id: string; provider_id: string; text: string | null; timestamp: string }

/** The account whose conversations with this lead can be trusted, or null. `strict`: one that is proven signed in. */
/** The LinkedIn account that wrote to this lead: the enrollment's, else the account of the last LinkedIn step it passed. */
function accountThatWrote(enrollment: SequenceEnrollment, sequence: DripSequence): string | undefined {
  const passed = (sequence.steps ?? []).slice(0, enrollment.currentStep).filter((s) => isLinkedInStep(s) && s.linkedInAccountId);
  return enrollment.linkedInAccountId ?? passed[passed.length - 1]?.linkedInAccountId ?? undefined;
}

export async function accountToRead(enrollment: SequenceEnrollment, sequence: DripSequence, strict: boolean, memberIds?: MemberIdCache): Promise<string | null> {
  const { resolveLinkedInAccountForWrite } = await import('./agentMode/linkedInDailyVolumeGate');
  const wrote = accountThatWrote(enrollment, sequence);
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
      if (id !== wrote && await accountMemberId(id, memberIds) === enrollment.linkedInSenderMemberId
        && await linkedInOutreachService.probeAccountSession(id) === 'connected') return id;
    }
  }
  return null;
}

/**
 * The lead's first LinkedIn message since they were enrolled, or null. In a sequence with a connection-request step, once there is a conversation to watch on
 * LinkedIn, a conversation that cannot be read throws LinkedInReplyUnreadableError instead of counting as "no reply". Every other sequence goes on, as before.
 */
export async function findLinkedInReply(
  enrollment: SequenceEnrollment,
  sequence: DripSequence,
  linkedInUrl: string | null,
  /** The conversation, when the caller already found it (the reply watch): read directly. */
  chat?: { id: string; type?: number },
  /** The pass's member-id lookups (the reply watch has its own; the worker's by default). */
  memberIds?: MemberIdCache,
  /** B1-M: told the accounts whose conversations with this lead were just read (the one read, and the one that wrote when that is another). */
  onRead?: (accountIds: string[]) => void,
): Promise<LinkedInReply | null> {
  const invites = hasInviteStep(sequence.steps);
  const inTouch = !!enrollment.lastLinkedInSentAt || !!enrollment.linkedInAccountId;
  const strict = invites && inTouch;
  // Nobody is known to be in touch with this person on LinkedIn yet and their LinkedIn id is not known: finding it costs a profile view per lead, for the whole
  // list at once, on an account that may view only so many. The request step finds it when its turn comes. A sequence with messages only looks, as before:
  // it may be stopped by a reply in an older conversation before its first message.
  if (invites && !inTouch && !enrollment.linkedInProviderId) return null;
  let readOn: string | null = null; // B1-M: the account being read, for a hold
  try {
    const accountId = await accountToRead(enrollment, sequence, strict, memberIds);
    readOn = accountId;
    if (!accountId) {
      if (strict) throw new LinkedInReplyUnreadableError('the LinkedIn account that wrote to this lead is not connected', true, undefined, { accountId: accountThatWrote(enrollment, sequence) });
      return null;
    }
    // In a sequence with a request, nothing is read on an account LinkedIn refused a moment ago, for anybody, until the back-off is over; nothing is sent meanwhile.
    const off = strict ? backingOffMs(accountId) : 0;
    if (off > 0) throw new LinkedInReplyUnreadableError('LinkedIn is not accepting requests from this account for now', true, off, { accountId });
    let providerId = enrollment.linkedInProviderId;
    if (!providerId && linkedInUrl) {
      // Counted against the account's reads in a sequence with a request; read as before in one with messages only.
      providerId = invites
        ? (await readLinkedInProfile(linkedInUrl, accountId))?.provider_id || undefined
        : await linkedInOutreachService.resolveProviderId(linkedInUrl, true, accountId).catch(() => undefined);
      // Saved the first time it is resolved: a HELD email step never reaches the LinkedIn send that used to cache it, and each look would fetch the profile again.
      if (providerId) {
        void Promise.resolve().then(() => dripSequenceDb.setEnrollmentLinkedInProviderId(enrollment.enrollmentId, providerId as string)).catch(() => {});
        if (invites) enrollment.linkedInProviderId = providerId; // the step of this pass uses it too, with no read of its own
      }
    }
    if (!providerId) return null;
    const enrolledAt = new Date(enrollment.enrolledAt).getTime();
    const wasRead = () => { try { onRead?.([...new Set([accountId, accountThatWrote(enrollment, sequence)].filter((a): a is string => !!a))]); } catch { /* a listener never fails the read */ } };
    if (!invites) {
      // A sequence with messages only judges as before, except that a LinkedIn event ("accepted your invitation", a reaction) is not a message the lead
      // wrote (ENG-3401 AR), the same rule as the request path below.
      const messages = await linkedInOutreachService.getMessagesWithContact(providerId, accountId);
      wasRead();
      const replies = messages.filter((m) => m.is_sender === 0 && m.is_event !== 1 && new Date(m.timestamp).getTime() > enrolledAt);
      return replies.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))[0] ?? null;
    }
    const messages = chat
      ? await linkedInOutreachService.getMessagesInChat(chat.id, chat.type)
      : await linkedInOutreachService.getMessagesWithContact(providerId, accountId, { oneToOne: true });
    wasRead();
    // Our own LinkedIn member, as the account reading says now (what we wrote carries its id); the one stored when we wrote only when that lookup fails.
    // `is_sender` has been wrong before, so the sender decides.
    const live = await accountMemberId(accountId, memberIds);
    const ours = live ?? enrollment.linkedInSenderMemberId ?? null;
    // In a conversation with only the lead (type 0), every message whose sender is not us is theirs, whatever form the lead's id has: only when our own id
    // has the form a conversation shows, so a sender that is us under another spelling is never taken for the lead. A group is never an answer to us.
    // Otherwise (type not given, our id unknown or of another form) only a message whose sender is the lead's own id counts.
    const fromLead = (m: { is_sender: number; is_event?: number; sender_id?: string; chat_type?: number }): boolean => {
      if (m.is_event === 1 || !m.sender_id) return false;
      if (m.chat_type === 0 && looksLikeLinkedInPersonId(ours)) return m.is_sender !== 1 && m.sender_id !== ours; // flagged as ours: never the lead's
      return (m.chat_type === 0 || m.chat_type == null) && m.is_sender === 0 && m.sender_id === providerId;
    };
    const replies = messages.filter((m) => fromLead(m) && new Date(m.timestamp).getTime() > enrolledAt);
    return replies.sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp))[0] ?? null;
  } catch (err: any) {
    if (err instanceof LinkedInReplyUnreadableError) throw err;
    if (strict) throw new LinkedInReplyUnreadableError(String(err?.message ?? err), err instanceof ProfileReadHeldError ? err.accountLevel : linkedInErrorKind(err) !== 'recipient', undefined, { accountId: readOn ?? accountThatWrote(enrollment, sequence) });
    console.error(`[dripWorker] LinkedIn reply check failed for enrollment ${enrollment.enrollmentId}:`, err);
    return null; // as before: an unreadable LinkedIn does not hold this sequence
  }
}
