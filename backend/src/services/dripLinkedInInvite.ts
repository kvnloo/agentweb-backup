/**
 * The connection-request step of a sequence (ENG-3261). A request is sent, or the step is passed over and the sequence goes on: it never holds back the
 * steps after it for longer than LINKEDIN_STEP_MAX_WAIT_MS, and no path sends a second request to the same person.
 */
import { randomUUID } from 'crypto';
import { dripSequenceDb, linkedInInviteClaimKey, type LinkedInInviteClaim, type SequenceEnrollment, type SequenceStep } from './dripSequenceDb';
import { ACCOUNT_BACKOFF_MS, accountMemberId, backOffAccount, linkedInErrorKind, looksLikeLinkedInPersonId, ProfileReadHeldError, readLinkedInProfile } from './dripLinkedInReads';
import { linkedInOutreachService } from './linkedInOutreachService';
import { leadLinkedInProfile } from '../utils/leadReachability';
import { substituteVariables, unsupportedVariablesInStep } from '../utils/emailVariables';
import { isInviteStep, showsText } from '../utils/linkedInStep';

/** How long a LinkedIn step may wait (daily limit, account not connected, LinkedIn failing), counted from its first attempt. */
export const LINKEDIN_STEP_MAX_WAIT_MS = 3 * 24 * 60 * 60 * 1000;
export const LINKEDIN_STEP_RETRY_MS = 2 * 60 * 60 * 1000;
export const NOT_CONNECTED = 'your LinkedIn account is not connected';
export const LIMIT_USED_UP = 'the daily limit of your LinkedIn account was used up';
const CHANGED_RETRY_MS = 5 * 60 * 1000;
const PROFILE_GONE = 'LinkedIn does not show this profile. It may have been removed or renamed';
const NOTE_REFUSED = 'LinkedIn did not accept a note from your account. Free accounts can add a note to only a few requests a month';
const NOT_ACCEPTING = 'LinkedIn is not accepting new requests from your account for now';
const ALREADY_CONNECTED = 'you are already connected to this person';
const CHANGED = 'the contact or the sequence was changed while the request was being prepared';
const TOO_MANY_WAITING = 'more requests were waiting than your LinkedIn account can prepare at once';
/** The same two holds, for a message step: it is not a request. */
const PROFILES_WAITING = 'more contacts were waiting than your LinkedIn account can look up at once';
const NOT_ACCEPTING_MESSAGES = 'LinkedIn is not accepting new messages from your account for now';
/** A standard merge value in a note (name, company, title): one line, at most this long. A name or company longer than that is not one. */
const NOTE_VALUE_MAX_CHARS = 80;

/**
 * The step cannot go out now but may later; nothing was sent. The worker tries again after `retryMs`, and passes the step over once the wait is used up.
 * `why` is shown to the owner then ("it could not be sent for 3 days: ..."); `detail` is for the log.
 */
export class LinkedInStepWaitError extends Error {
  /** Told to the owner now, as the step's note, rather than only when the wait is over (something only they can do, in LinkedIn). */
  tellNow?: string;
  /** Set by the worker: when the wait began (time paused left out), and the sequence's paused total it was judged against. */
  since?: number;
  pausedMs?: number;
  constructor(readonly why: string, readonly retryMs: number = LINKEDIN_STEP_RETRY_MS, detail?: unknown) {
    super(detail ? `${why} (${(detail as any)?.message ?? detail})` : why);
    this.name = 'LinkedInStepWaitError';
  }
}

/** They sent the owner a connection request already: only the owner can accept it. Looked at again every 6 hours; accepted, they are connected. */
const INVITED_YOU = 'this person has already sent you a connection request; accept it in LinkedIn';
const INVITED_YOU_RETRY_MS = 6 * 60 * 60 * 1000;

/**
 * Claims whose release after a clear refusal failed twice (delete, then marking them void): nothing was sent under them. Kept in this process so a retry
 * never takes one for a request that may be out; a restart forgets them (see the dev note).
 */
const voidClaimTokens = new Set<string>();

/** `note`: what the owner should know, in plain words, when the step was passed over or did not go out as written. */
export interface LinkedInStepOutcome { delivered: boolean; note?: string }

interface InviteStepInput {
  enrollment: SequenceEnrollment;
  step: SequenceStep;
  lead: any;
  msgVars: Record<string, any>;
  /** The account the step sends from: the pinned one, or the owner's own. Throws when there is none. */
  resolveAccount: () => Promise<string>;
  /** Takes a slot of the shared daily limit and hourly pacer, or throws. Returns the function that gives the daily slot back. */
  pace: (accountId: string) => Promise<() => Promise<void>>;
  /** Asked last, after the minute the step may have spent on LinkedIn and in the pacer: is this step still to be sent to this lead? */
  stillWanted: () => Promise<boolean>;
}

/** `delivered` when a request went out, or may have (see `claimed`). A throw means the step may be tried again: nothing was sent, or the claim says so. */
export async function sendLinkedInInviteStep({ enrollment, step, lead, msgVars, resolveAccount, pace, stillWanted }: InviteStepInput): Promise<LinkedInStepOutcome> {
  const { userId, enrollmentId } = enrollment;
  const label = `[dripWorker] Connection request step ${step.stepNumber} of enrollment ${enrollmentId}`;
  const passOver = (why: string, detail?: unknown): LinkedInStepOutcome => {
    console.log(`${label} passed over, nothing sent: ${why}${detail ? ` (${(detail as any)?.message ?? detail})` : ''}`);
    return { delivered: false, note: `Connection request not sent: ${why}.` };
  };

  const url = leadLinkedInProfile(lead);
  if (!url) return passOver('this contact has no personal LinkedIn profile saved');
  const profileKey = linkedInInviteClaimKey.byProfile(userId, url);

  // Passed over because you and this person are in touch on LinkedIn already: they may answer there, so that conversation is watched like one this step
  // began. Never a profile read of its own: the person's LinkedIn id is kept when it is known, and found by the reply check otherwise.
  const watch = async (accountId: string | null, providerId?: string): Promise<void> => {
    if (enrollment.linkedInAccountId) return;
    try {
      const account = accountId ?? await resolveAccount();
      await dripSequenceDb.setEnrollmentLinkedInSender(enrollmentId, { accountId: account, providerId, senderMemberId: await accountMemberId(account) });
    } catch (err: any) {
      console.warn(`${label}: conversation not watched (${err?.message ?? err})`);
    }
  };

  // One request per person, across every sequence of this owner. The claim is written just before the request. One that this very step holds was left by an
  // attempt that died, or got no clear answer, after that point: the request may be out, so it is never sent again, it is recorded as sent, and the lead is
  // watched for a reply.
  const claimed = async (claim: LinkedInInviteClaim, key: string = profileKey): Promise<LinkedInStepOutcome> => {
    if (voidClaimTokens.has(claim.token)) {
      // Nothing was sent under it: it is not a request. Both of its claims are released when the table lets us; until then the step waits, nothing recorded.
      const keys = new Set([key, profileKey, ...(claim.senderMemberId ? [linkedInInviteClaimKey.byMember(claim.senderMemberId, claim.providerId)] : [])]);
      const gone = await Promise.all([...keys].map((k) => dripSequenceDb.releaseLinkedInInviteClaim(k, claim.token).then(() => true, () => false)));
      if (gone.every(Boolean)) voidClaimTokens.delete(claim.token);
      throw new LinkedInStepWaitError('LinkedIn could not be read', LINKEDIN_STEP_RETRY_MS, 'a claim of a refused request is still in the table');
    }
    await dripSequenceDb.setEnrollmentLinkedInSender(enrollmentId, claim);
    if (claim.claimedEnrollmentId !== enrollmentId || claim.claimedStep !== enrollment.currentStep) return passOver('this person was already invited');
    console.warn(`${label}: an earlier attempt may have sent it; not sent again`);
    if (!lead.linkedInInviteSentAt) await recordInvite({ enrollment, lead, url, accountId: claim.accountId, invitationId: '' });
    return { delivered: true, note: 'LinkedIn did not confirm the connection request. It may have been sent, so it will not be sent again.' };
  };
  const existing = await dripSequenceDb.getLinkedInInviteClaim(profileKey);
  if (existing && !existing.voided) return claimed(existing); // a void claim held nothing: it is taken over below
  if (lead.linkedInInviteSentAt) {
    await watch(null);
    return passOver('this person was already invited');
  }

  const accountId = await resolveAccount();

  // The note goes out whole or not at all: never trimmed, never dropped without the owner having chosen that.
  let note: string | undefined;
  let noteLeftOut: string | undefined;
  if (showsText(step.messageText)) {
    const tokens = unsupportedVariablesInStep({ ...step, channel: 'linkedin' });
    if (tokens.length > 0) throw new LinkedInStepWaitError('the note has merge fields that cannot be filled', LINKEDIN_STEP_RETRY_MS, tokens.join(', '));
    let valueTooLong = false;
    note = substituteVariables(step.messageText as string, msgVars, { valueMaxChars: NOTE_VALUE_MAX_CHARS, onValueTooLong: () => { valueTooLong = true; } }).trim();
    const limit = await linkedInOutreachService.getInviteCharLimitForAccount(userId, accountId);
    // A value cut short is never sent: a name, company or title longer than one can be is "too long for this contact", and the step's choice decides. A custom
    // field is bounded by the note's own limit, checked below on the merged note.
    if (valueTooLong) noteLeftOut = `the note is too long for this contact (a name, company or other contact field in it has more than ${NOTE_VALUE_MAX_CHARS} characters)`;
    else if (!showsText(note)) noteLeftOut = 'the note is empty for this contact';
    else if (note.length > limit) noteLeftOut = `the note is too long for this contact (${note.length} characters, your LinkedIn account allows ${limit})`;
    if (noteLeftOut) {
      if (step.onNoteRefused !== 'send_without_note') return passOver(noteLeftOut);
      note = undefined;
    }
  }

  // Our own records first, so many waiting leads cost LinkedIn nothing: the account's limit, its cooldown, and who it is connected to or has invited.
  const { resolveLinkedInAccountForWrite } = await import('./agentMode/linkedInDailyVolumeGate');
  const { remainingDailyInvites } = await import('./linkedInWritePacer');
  const account = await resolveLinkedInAccountForWrite(userId, accountId);
  if (!account) throw new LinkedInStepWaitError(NOT_CONNECTED);
  const budget = remainingDailyInvites(account.configuredDailyInviteCap, account.dailyVolumeState, { connectedAt: account.connectedAt });
  if (budget.remaining <= 0) throw new LinkedInStepWaitError(LIMIT_USED_UP, budget.resetsInMs || LINKEDIN_STEP_RETRY_MS);
  if (linkedInOutreachService.isUnderInvitationCooldown(accountId)) throw new LinkedInStepWaitError(NOT_ACCEPTING);
  const { getConnectionByProfileUrlAndAccount } = await import('./unipileConnectionsDb');
  const connection = await getConnectionByProfileUrlAndAccount(url, accountId);
  if (connection) {
    // The connection list keeps the person's LinkedIn id: kept for the reply check when it has the form a conversation shows (else found by a counted read).
    await watch(accountId, looksLikeLinkedInPersonId(connection.memberId) ? connection.memberId : undefined);
    return passOver(ALREADY_CONNECTED);
  }
  const { getSentInvitationByProfileUrlAndAccount, profileUrlFromPublicId } = await import('./unipileSentInvitationsDb');
  if (await getSentInvitationByProfileUrlAndAccount(url, accountId)) {
    await watch(accountId);
    return passOver('this person was already invited');
  }

  // Our own LinkedIn member, for the second claim. Not known now (LinkedIn slow): the step waits rather than send with one claim fewer.
  const senderMemberId = await accountMemberId(accountId);
  if (!senderMemberId) throw new LinkedInStepWaitError('LinkedIn could not be read', LINKEDIN_STEP_RETRY_MS, 'the account\'s member id');

  // The one read of the profile: the connection check, the identity check and the request all use it.
  let profile: any;
  try {
    profile = await readLinkedInProfile(url, accountId);
  } catch (err: any) {
    if (err instanceof ProfileReadHeldError) throw new LinkedInStepWaitError(err.accountLevel ? NOT_ACCEPTING : TOO_MANY_WAITING, err.retryMs);
    const kind = linkedInErrorKind(err);
    if (kind === 'recipient') return passOver(PROFILE_GONE, err);
    throw new LinkedInStepWaitError(kind === 'account' ? NOT_ACCEPTING : 'LinkedIn could not be read', kind === 'account' ? ACCOUNT_BACKOFF_MS : LINKEDIN_STEP_RETRY_MS, err);
  }
  const providerId = profile?.provider_id;
  if (typeof providerId !== 'string' || !providerId) return passOver(PROFILE_GONE);
  if (profile.network_distance === 'FIRST_DEGREE' || profile.network_distance === 'DISTANCE_1') {
    await watch(accountId, providerId);
    return passOver(ALREADY_CONNECTED);
  }
  // They invited the owner already: a request of ours would not go through, and only the owner can accept theirs. Told now; once accepted, they are connected.
  if (profile.invitation?.type === 'RECEIVED') {
    const wait = new LinkedInStepWaitError(INVITED_YOU, INVITED_YOU_RETRY_MS);
    wait.tellNow = `Connection request on hold: ${INVITED_YOU}. The sequence goes on once you do, or after 3 days.`;
    throw wait;
  }
  // A request pending under the address the profile has now (it was renamed since the lead was saved).
  const present = profile.public_identifier ? profileUrlFromPublicId(String(profile.public_identifier)) : url;
  if (profile.invitation?.type === 'SENT' || (present !== url && await getSentInvitationByProfileUrlAndAccount(present, accountId))) {
    await watch(accountId, providerId);
    return passOver('this person was already invited');
  }

  const { verifyLinkedInIdentityForSend } = await import('./linkedInIdentityCheck');
  const identity = await verifyLinkedInIdentityForSend({ lead, listId: enrollment.listId, leadId: enrollment.leadId, profileUrl: url, accountId, profile });
  if (!identity.allowed) return passOver('the LinkedIn profile does not appear to belong to this contact');

  const sender = { accountId, providerId, senderMemberId };
  const claim: LinkedInInviteClaim = { claimedEnrollmentId: enrollmentId, claimedStep: enrollment.currentStep, ...sender, token: randomUUID() };
  // The second claim: the same person behind another address, or this LinkedIn account used by another owner.
  const memberKey = linkedInInviteClaimKey.byMember(senderMemberId, providerId);
  // Nothing was sent: our claims go, each on its own, and this never throws. A claim that cannot be removed is marked void (it held no request, and the
  // next attempt takes it over); one that cannot be marked either is remembered in this process. None is ever read as a request that may be out.
  const release = async (): Promise<void> => {
    for (const key of [profileKey, memberKey]) {
      try {
        await dripSequenceDb.releaseLinkedInInviteClaim(key, claim.token);
      } catch (err: any) {
        console.warn(`${label}: a claim was not released (${err?.message ?? err}); marking it void`);
        try {
          await dripSequenceDb.voidLinkedInInviteClaim(key, claim.token);
        } catch (err2: any) {
          console.error(`${label}: a claim of a request that was not sent could not be removed or marked void (${err2?.message ?? err2})`);
          voidClaimTokens.add(claim.token);
        }
      }
    }
  };
  // Then the daily slot, last: a failure here must not keep the claims.
  const giveSlotBack = async (): Promise<void> => {
    try {
      await releaseSlot();
    } catch (err: any) {
      console.warn(`${label}: the daily slot was not given back (${err?.message ?? err})`);
    }
  };
  const releaseSlot = await pace(accountId);
  let holder: LinkedInInviteClaim | null;
  let holderKey = profileKey;
  try {
    if (!(await stillWanted())) throw new LinkedInStepWaitError(CHANGED, CHANGED_RETRY_MS);
    holder = await dripSequenceDb.claimLinkedInInvite(profileKey, claim);
    if (!holder) {
      holderKey = memberKey;
      holder = await dripSequenceDb.claimLinkedInInvite(memberKey, claim);
    }
  } catch (err) {
    // Nothing was sent: a claim that was written although its answer was lost must not read as a request that may be out.
    await release();
    await giveSlotBack();
    throw err;
  }
  if (holder) {
    await release(); // ours, if any (the profile claim when the member claim was held); the holder's stays
    await giveSlotBack();
    return claimed(holder, holderKey);
  }

  let result: any;
  try {
    result = await linkedInOutreachService.sendInvitation(accountId, providerId, false, note, undefined, {
      onNoteQuota: step.onNoteRefused === 'send_without_note' ? 'send_without_note' : 'skip',
      targetChecked: true,
    });
  } catch (err: any) {
    const kind = err?.noteQuotaExceeded ? 'recipient' : linkedInErrorKind(err);
    if (kind !== 'unknown') {
      await release();
      await giveSlotBack();
      if (kind === 'account') {
        backOffAccount(accountId);
        throw new LinkedInStepWaitError(NOT_ACCEPTING, ACCOUNT_BACKOFF_MS, err);
      }
      return passOver(err?.noteQuotaExceeded ? NOTE_REFUSED : 'LinkedIn refused the request for this person', err);
    }
    console.error(`${label}: no clear answer from LinkedIn (${err?.message ?? err})`);
    return claimed(claim);
  }

  console.log(`${label} sent from account ${accountId}`);
  // If this write fails the step is tried again, finds its own claim, and is recorded then (see `claimed`): the conversation is watched either way.
  await dripSequenceDb.setEnrollmentLinkedInSender(enrollmentId, sender);
  if (result?.note_dropped) noteLeftOut = NOTE_REFUSED;
  await recordInvite({ enrollment, lead, url, accountId, note: result?.note_dropped ? undefined : note, invitationId: result?.invitation_id || result?.id || '' });
  return { delivered: true, ...(noteLeftOut ? { note: `Connection request sent without the note: ${noteLeftOut}.` } : {}) };
}

/**
 * ENG-3261: what the activation question adds for a sequence with a connection-request step when more people are waiting than the account can invite within
 * the 3 days a request may wait; null otherwise, or when it cannot be worked out.
 */
export async function inviteBacklogWarning(sequence: { userId: string; sequenceId: string; steps?: SequenceStep[] }): Promise<string | null> {
  const at = (sequence.steps ?? []).findIndex((s) => isInviteStep(s));
  if (at < 0) return null;
  const step = (sequence.steps as SequenceStep[])[at];
  const accountId = step.linkedInAccountId || await linkedInOutreachService.resolveAccountId(sequence.userId, { ownOnly: true });
  if (!accountId) return null;
  const { resolveLinkedInAccountForWrite } = await import('./agentMode/linkedInDailyVolumeGate');
  const { resolveEffectiveDailyInviteCap } = await import('./linkedInWritePacer');
  const account = await resolveLinkedInAccountForWrite(sequence.userId, accountId);
  if (!account) return null;
  const perDay = resolveEffectiveDailyInviteCap(account.configuredDailyInviteCap, account.connectedAt);
  if (!Number.isFinite(perDay)) return null;
  // Only people the request is still ahead of (one who is past it got theirs, or was passed over already), counted over every page.
  const waiting = await dripSequenceDb.countActiveEnrollmentsUpToStep(sequence.sequenceId, at);
  const canSend = perDay * (LINKEDIN_STEP_MAX_WAIT_MS / (24 * 60 * 60 * 1000));
  if (waiting <= canSend) return null;
  return `Your LinkedIn account sends at most ${perDay} connection requests a day, and a request waits at most 3 days, so about ${waiting - canSend} of the ${waiting} contacts will not get one: that step is passed over for them and the sequence goes on.`;
}

/** The same records the CRM button leaves: the contact's timeline and status, and the pending-request cache. Never fails a request that is already out. */
async function recordInvite({ enrollment, lead, url, accountId, note, invitationId }: {
  enrollment: SequenceEnrollment; lead: any; url: string; accountId: string; note?: string; invitationId: string;
}): Promise<void> {
  const { userId, listId, leadId } = enrollment;
  const sentAt = new Date().toISOString();
  try {
    // The mirror, the inbox and the timeline find the person by this field: filled in when the address came from a custom field.
    if (!lead.linkedin) await (await import('./db')).crmDb.updateLead(listId, leadId, { linkedin: url });
    const { mirrorLinkedInInviteToCrm } = await import('./linkedInInviteCrmMirror');
    await mirrorLinkedInInviteToCrm({
      userId, listId, leadId, linkedinUrl: url, firstName: lead.firstName, lastName: lead.lastName, company: lead.company, title: lead.title,
      note, accountId, invitationId, sentAt,
      advanceStatus: false, // like an email step: a sequence's own step never changes the contact's status (its condition may filter on it)
    });
  } catch (err: any) {
    console.warn(`[dripWorker] Connection request of enrollment ${enrollment.enrollmentId} not recorded on the contact:`, err?.message);
    const { crmDb } = await import('./db');
    await crmDb.updateLead(listId, leadId, { linkedInInviteSentAt: sentAt }).catch(() => {});
  }
  try {
    const { upsertSentInvitation } = await import('./unipileSentInvitationsDb');
    await upsertSentInvitation({
      accountId, invitedUserPublicId: url.replace(/\/$/, '').split('/in/')[1], publicProfileUrl: url, invitationId,
      invitedUserName: [lead.firstName, lead.lastName].filter(Boolean).join(' '), invitationText: note ?? '', sentAt, syncedAt: sentAt,
    });
  } catch (err: any) {
    console.warn(`[dripWorker] Connection request of enrollment ${enrollment.enrollmentId} not cached:`, err?.message);
  }
}

/**
 * ENG-3261: in a sequence with a connection request, the LinkedIn id a message goes to, with no profile view when it can be had without one. Known (the
 * request step, or an earlier step, kept it on the enrollment; or the connection list has it in the form a conversation shows): the message is simply tried,
 * and LinkedIn's own answer decides whether they are connected yet (not connected: "not a 1st-degree connection", and the step waits as before). Our own
 * records never decide "not connected yet": an address saved in another form, or changed since, would never match them. Not known: one profile read,
 * counted in the account's reads for the pass, which also says whether they are connected.
 */
export async function linkedInMessageTarget(enrollment: SequenceEnrollment, url: string, accountId: string): Promise<string> {
  if (enrollment.linkedInProviderId) return enrollment.linkedInProviderId;
  const { getConnectionByProfileUrlAndAccount } = await import('./unipileConnectionsDb');
  const connection = await getConnectionByProfileUrlAndAccount(url, accountId).catch(() => null);
  if (connection && looksLikeLinkedInPersonId(connection.memberId)) return connection.memberId;
  let profile: any;
  try {
    profile = await readLinkedInProfile(url, accountId);
  } catch (err: any) {
    if (err instanceof ProfileReadHeldError) throw new LinkedInStepWaitError(err.accountLevel ? NOT_ACCEPTING_MESSAGES : PROFILES_WAITING, err.retryMs);
    const kind = linkedInErrorKind(err); // the read made the account back off already, when it was the account
    if (kind === 'account') throw new LinkedInStepWaitError(NOT_ACCEPTING_MESSAGES, ACCOUNT_BACKOFF_MS, err);
    if (kind === 'recipient') throw new LinkedInStepWaitError(PROFILE_GONE, LINKEDIN_STEP_RETRY_MS, err);
    throw err;
  }
  const providerId = profile?.provider_id;
  if (typeof providerId !== 'string' || !providerId) throw new LinkedInStepWaitError(PROFILE_GONE, LINKEDIN_STEP_RETRY_MS);
  const connected = profile.network_distance === 'FIRST_DEGREE' || profile.network_distance === 'DISTANCE_1' || profile.is_open_profile === true;
  if (!connected) throw new Error('Cannot send message: target is not a 1st-degree connection. Use the send-invite action first to connect.');
  return providerId;
}

/**
 * ENG-3261: what a refused message sent to a LinkedIn id means for the step. LinkedIn's "not connected" (and any other refusal about this person) is
 * "not a 1st-degree connection": the step waits 6 hours, for at most 3 days. A refusal of the account makes it back off, like a refused read. Anything else
 * (no clear answer) is passed on as it came.
 */
export function linkedInMessageRefusal(err: any, accountId: string): unknown {
  if (String(err?.message ?? '').includes('not a 1st-degree connection')) return err;
  const kind = linkedInErrorKind(err);
  if (kind === 'recipient') return new Error(`Cannot send message: target is not a 1st-degree connection (LinkedIn answered: ${err?.message ?? err})`);
  if (kind === 'account') {
    backOffAccount(accountId);
    return new LinkedInStepWaitError(NOT_ACCEPTING_MESSAGES, ACCOUNT_BACKOFF_MS, err);
  }
  return err;
}
