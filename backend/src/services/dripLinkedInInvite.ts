/**
 * The connection-request step of a sequence (ENG-3261). A request is sent, or the step is passed over and the sequence goes on: it never holds back the
 * steps after it for longer than LINKEDIN_STEP_MAX_WAIT_MS, and no path sends a second request to the same person.
 */
import { randomUUID } from 'crypto';
import { dripSequenceDb, linkedInInviteClaimKey, type LinkedInInviteClaim, type SequenceEnrollment, type SequenceStep } from './dripSequenceDb';
import { ACCOUNT_BACKOFF_MS, accountMemberId, backingOffMs, backOffAccount, linkedInErrorKind, looksLikeLinkedInPersonId, ProfileReadHeldError, readLinkedInProfile } from './dripLinkedInReads';
import { linkedInOutreachService } from './linkedInOutreachService';
import { leadLinkedInProfile } from '../utils/leadReachability';
import { substituteVariables, unsupportedVariablesInStep } from '../utils/emailVariables';
import { isInviteStep, showsText } from '../utils/linkedInStep';
import { passGuard, rowHoldsPass } from './dripPassGuard';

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
const NOT_ACCEPTING_MESSAGES = 'LinkedIn is not accepting new messages from your account for now';
const NOT_THIS_PERSON = 'the LinkedIn profile does not appear to belong to this contact';
const PROFILES_WAITING = 'more contacts were waiting than your LinkedIn account can check at once';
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
  // began. The person's LinkedIn id is kept when it is known (the reply watch follows only people whose id it has); else the worker's reply check finds it.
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
    const ours = claim.claimedEnrollmentId === enrollmentId && claim.claimedStep === enrollment.currentStep;
    // ENG-3261: a request claim of this very step is ours only while this pass still holds the enrollment's claim (read consistently). A pass that outlived
    // its claim may be looking at the claim of the server that took it over and is waiting for LinkedIn's answer right now: that request may yet be
    // refused, so it records, notes and moves on nothing (its wait is refused too). The server holding the enrollment's claim decides: the one sending it,
    // or the next pass after one that died once LinkedIn took the request (it holds the claim then, and records it once).
    if (ours && !rowHoldsPass(await dripSequenceDb.getEnrollment(enrollmentId, { consistentRead: true }), passGuard(enrollment))) {
      console.log(`${label}: its request claim is held while this pass no longer holds the enrollment; left to the pass that does`);
      throw new LinkedInStepWaitError(CHANGED, CHANGED_RETRY_MS, 'this pass no longer holds the enrollment');
    }
    await dripSequenceDb.setEnrollmentLinkedInSender(enrollmentId, claim);
    if (!ours) return passOver('this person was already invited');
    console.warn(`${label}: an earlier attempt may have sent it; not sent again`);
    if (!lead.linkedInInviteSentAt) await recordInvite({ enrollment, lead, url, accountId: claim.accountId, invitationId: '', requestKey: claim.token });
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
    // The connection list keeps the person's LinkedIn id: kept when it has the form a conversation shows. An older row keeps another form: one counted read
    // finds the id, so the reply watch follows them like anyone else (it would otherwise miss a reply there once the sequence has no step left to check it).
    // No read when this enrollment already watches a LinkedIn conversation (an earlier step recorded it): the result would be thrown away.
    let providerId: string | undefined = looksLikeLinkedInPersonId(connection.memberId) ? connection.memberId : undefined;
    if (!providerId && !enrollment.linkedInAccountId) {
      try {
        const found = (await readLinkedInProfile(url, accountId))?.provider_id;
        if (typeof found === 'string' && found) providerId = found;
      } catch (err: any) {
        // Reads used up for this pass, or the account backing off: wait, a later pass reads it (cheap, no request is ever due for this person).
        if (err instanceof ProfileReadHeldError) throw new LinkedInStepWaitError(err.accountLevel ? NOT_ACCEPTING : TOO_MANY_WAITING, err.retryMs);
        // Any other failure (gone, refused, unclear): passed over as connected at once, as before this read existed, with the account watched and the id
        // left unknown (the worker's reply check can still find the conversation). Holding the person's later steps for days over an id is not worth it.
        console.warn(`${label}: LinkedIn id of a connected person not read (${linkedInErrorKind(err)}: ${err?.message ?? err}); passed over as connected`);
      }
    }
    await watch(accountId, providerId);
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
  if (!identity.allowed) {
    // Kept, so a message step after this one never writes to that profile, also when it is on the connection list (ENG-3261).
    try {
      await dripSequenceDb.setLinkedInNotThisPerson(enrollmentId, url);
    } catch (err) {
      throw new LinkedInStepWaitError('LinkedIn could not be read', LINKEDIN_STEP_RETRY_MS, err);
    }
    return passOver(NOT_THIS_PERSON);
  }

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
  await recordInvite({
    enrollment, lead, url, accountId, note: result?.note_dropped ? undefined : note, invitationId: result?.invitation_id || result?.id || '', requestKey: claim.token,
  });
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

/**
 * The same records the CRM button leaves: the contact's timeline and status, and the pending-request cache. Never fails a request that is already out.
 * `requestKey` (the request claim's token) makes it one record per request, whoever records it: the server that sent it, or a pass that found its claim
 * (a stale one, or the retry after a lost answer) records it only when it is not on the contact yet, read consistently, never from its own copy of the lead.
 */
async function recordInvite({ enrollment, lead, url, accountId, note, invitationId, requestKey }: {
  enrollment: SequenceEnrollment; lead: any; url: string; accountId: string; note?: string; invitationId: string; requestKey: string;
}): Promise<void> {
  const { userId, listId, leadId } = enrollment;
  const sentAt = new Date().toISOString();
  let onContactAlready = false;
  try {
    // The mirror, the inbox and the timeline find the person by this field: filled in when the address came from a custom field.
    if (!lead.linkedin) await (await import('./db')).crmDb.updateLead(listId, leadId, { linkedin: url });
    const { mirrorLinkedInInviteToCrm } = await import('./linkedInInviteCrmMirror');
    const mirrored = await mirrorLinkedInInviteToCrm({
      userId, listId, leadId, linkedinUrl: url, firstName: lead.firstName, lastName: lead.lastName, company: lead.company, title: lead.title,
      note, accountId, invitationId, sentAt, requestKey,
      advanceStatus: false, // like an email step: a sequence's own step never changes the contact's status (its condition may filter on it)
    });
    onContactAlready = mirrored?.engagementLogged === false;
  } catch (err: any) {
    console.warn(`[dripWorker] Connection request of enrollment ${enrollment.enrollmentId} not recorded on the contact:`, err?.message);
    const { crmDb } = await import('./db');
    await crmDb.updateLead(listId, leadId, { linkedInInviteSentAt: sentAt }).catch(() => {});
  }
  // Recorded already (by the server that sent it, with LinkedIn's id): a record without the id never writes over its cached request.
  if (onContactAlready && !invitationId) return;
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

/** ENG-3261: a message step that is done with now, nothing sent and nothing to wait for; `note` tells the owner why. */
export class LinkedInMessagePassOver extends Error {
  constructor(readonly note: string, detail?: unknown) {
    super(detail ? `${note} (${(detail as any)?.message ?? detail})` : note);
    this.name = 'LinkedInMessagePassOver';
  }
}

/**
 * ENG-3261: the send itself was called and did not answer clearly (a timeout, a reset connection, a 500, 502 or 504): the message may have gone out. It is
 * never sent again; the step counts as sent (the reply watch counts from it) and `note` tells the owner it was not confirmed.
 */
export class LinkedInMessageMaybeSent extends Error {
  constructor(readonly note: string, detail?: unknown) {
    super(`${note} (${(detail as any)?.message ?? detail})`);
    this.name = 'LinkedInMessageMaybeSent';
  }
}
/**
 * Unclear answers that show the send was not taken, even once it was called: the service said it is unavailable (503), or the connection was never made
 * (refused, unknown host, a name lookup that failed, a connect timeout). Every other unclear answer after the send was called may mean it went out.
 */
const NOT_TAKEN_NETWORK = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);
/**
 * Node's dual-stack connect (happy eyeballs) reports a connection it never made as ETIMEDOUT with an AggregateError cause whose every attempt failed at
 * `connect`: not taken, unlike a timeout on a made connection.
 */
function connectNeverMade(err: any): boolean {
  const cause = err?.cause;
  const attempts = cause?.errors;
  return cause?.code === 'ETIMEDOUT' && Array.isArray(attempts) && attempts.length > 0 && attempts.every((e: any) => e?.syscall === 'connect');
}
/** Enrollment and step whose unclear failure already made the account back off: a person whose failure repeats costs the account one hour, once. */
const unclearBackedOff = new Set<string>();
function backOffOnceFor(accountId: string, key?: string): void {
  if (key && unclearBackedOff.has(key)) return;
  if (key) {
    if (unclearBackedOff.size > 10_000) unclearBackedOff.clear(); // bounded: forgetting only means one more hour of back-off
    unclearBackedOff.add(key);
  }
  backOffAccount(accountId);
}
/** Forgets which enrollments backed their account off (tests). */
export function forgetUnclearBackoffs(): void {
  unclearBackedOff.clear();
}
export const MAYBE_SENT_NOTE = 'LinkedIn message may not have been sent: LinkedIn did not confirm it. It is not sent again, so this person never gets it twice.';
/** After an unclear answer that did not reach the send (or a 503, a refused connection), looked at again after this long, within the 3 days. */
export const LINKEDIN_UNCLEAR_RETRY_MS = 30 * 60 * 1000;

/** Not connected yet: the worker's own words for it (in a sequence with a request it waits 6 hours, for at most 3 days, then is passed over). */
const NOT_CONNECTED_YET = 'Cannot send message: target is not a 1st-degree connection. Use the send-invite action first to connect.';
const TECHNICAL = 'it could not be checked or sent because of a technical problem';
/** A message LinkedIn refused as written is looked at again this often, with no LinkedIn call, until it reads differently (or the 3 days are over). */
export const LINKEDIN_MESSAGE_FAULT_RETRY_MS = 30 * 60 * 1000;
/** Longest the send itself (startNewChat) may take: one that has not answered by then may still arrive, so it is never sent again. */
export const LINKEDIN_SEND_TIMEOUT_MS = 30 * 1000;

/** Nothing goes to LinkedIn on an account it refused a moment ago, for anybody, until the back-off is over. */
export function holdIfBackingOff(accountId: string): void {
  const off = backingOffMs(accountId);
  if (off > 0) throw new LinkedInStepWaitError(NOT_ACCEPTING_MESSAGES, off);
}

/** The words the owner is told while a message LinkedIn refused as written is held. */
export function heldAsWritten(code: string): LinkedInStepWaitError {
  const wait = new LinkedInStepWaitError(`LinkedIn refused the message as written (${code})`, LINKEDIN_MESSAGE_FAULT_RETRY_MS);
  wait.tellNow = `LinkedIn message on hold: LinkedIn refused the message as written for this contact (${code}). It is sent once the step is edited, or passed over after 3 days.`;
  return wait;
}

/**
 * ENG-3261: in a sequence with a request, whom a message step may write to now, decided on our own records only: no LinkedIn call is made for anybody who
 * is not on the synced connection list (every 10 minutes). In order: the account's back-off; the request step found the profile is someone else's (passed
 * over); on the list by the LinkedIn id the request kept (the table's own key, so a changed address still matches), else by the address. Returns the id to
 * write to, or null to write to the address (on the list, but under an id of another form). Not on the list: "not a 1st-degree connection", and the step
 * waits 6 hours, for at most 3 days.
 */
export async function linkedInMessageTarget(enrollment: SequenceEnrollment, url: string, accountId: string): Promise<string | null> {
  holdIfBackingOff(accountId);
  if (enrollment.linkedInNotThisPerson && enrollment.linkedInNotThisPerson === url) throw new LinkedInMessagePassOver(`LinkedIn message not sent: ${NOT_THIS_PERSON}.`);
  const known = enrollment.linkedInProviderId;
  const { getConnectionByMemberAndAccount, getConnectionByProfileUrlAndAccount } = await import('./unipileConnectionsDb');
  try {
    if (known && looksLikeLinkedInPersonId(known) && await getConnectionByMemberAndAccount(accountId, known)) return known;
    const connection = await getConnectionByProfileUrlAndAccount(url, accountId);
    if (connection) return known ?? (looksLikeLinkedInPersonId(connection.memberId) ? connection.memberId : null);
  } catch (err) {
    throw new LinkedInStepWaitError(TECHNICAL, LINKEDIN_MESSAGE_FAULT_RETRY_MS, err);
  }
  throw new Error(NOT_CONNECTED_YET);
}

/**
 * ENG-3261: the LinkedIn id of a person on the connection list by the address under an id of another form: one profile read, counted in the account's
 * reads for the pass and held while the account backs off. Gone: passed over. An unclear failure makes the account back off and waits 30 minutes.
 */
export async function linkedInIdFromProfile(url: string, accountId: string, key?: string): Promise<string> {
  let profile: any;
  try {
    profile = await readLinkedInProfile(url, accountId);
  } catch (err: any) {
    if (err instanceof ProfileReadHeldError) throw new LinkedInStepWaitError(err.accountLevel ? NOT_ACCEPTING_MESSAGES : PROFILES_WAITING, err.retryMs);
    const kind = linkedInErrorKind(err); // the read made the account back off already, when it was the account
    if (kind === 'account') throw new LinkedInStepWaitError(NOT_ACCEPTING_MESSAGES, ACCOUNT_BACKOFF_MS, err);
    if (kind === 'recipient') throw new LinkedInMessagePassOver(`LinkedIn message not sent: ${PROFILE_GONE}.`, err);
    backOffOnceFor(accountId, key);
    throw new LinkedInStepWaitError(TECHNICAL, LINKEDIN_UNCLEAR_RETRY_MS, err);
  }
  const id = profile?.provider_id;
  if (typeof id !== 'string' || !id) throw new LinkedInMessagePassOver(`LinkedIn message not sent: ${PROFILE_GONE}.`);
  return id;
}

// What a refused message means, by the type Unipile gives it (`structuredError.code`, filled from the body's `type` by linkedInOutreachService.handleError).
// The names are those of Unipile's reference for sending a message (developer.unipile.com, "Start a new chat", read 2026-12-18); which one LinkedIn
// gives in each case is not documented.
const ACCOUNT_REFUSALS = new Set(['errors/invalid_account', 'errors/insufficient_credits', 'errors/payment_error']);
const GONE = new Set(['errors/resource_not_found', 'errors/invalid_resource_identifier', 'errors/invalid_recipient']);
const UNREACHABLE: Record<string, string> = {
  'errors/blocked_recipient': 'LinkedIn says this person is blocked, so they cannot get messages from your account',
  'errors/user_unreachable': 'LinkedIn says this person cannot be reached',
  'errors/cant_send_message': 'LinkedIn does not let your account send this person a message',
};
const AS_WRITTEN = new Set(['errors/content_too_large', 'errors/too_many_characters', 'errors/invalid_message', 'errors/unescaped_characters']);
/** A refusal LinkedIn gives for the message as written: the code the owner is told (without "errors/"), or null. */
export function refusedAsWritten(err: any): string | null {
  const code = String(err?.structuredError?.code ?? err?.body?.type ?? '');
  return AS_WRITTEN.has(code) ? code.replace(/^errors\//, '') : null;
}

/**
 * ENG-3261: what a refused message means for the step, the person's own refusals first (a blocked person must never read as an account problem). Gone,
 * cannot get messages, or any other refusal about this person: passed over now, never tried again. Not connected yet (`no_connection_with_recipient`):
 * waits. The account (a refusal of it, no credits, a payment problem, a rate limit): the account backs off for an hour. The message as written: held (see
 * heldAsWritten). No clear answer: the account backs off for an hour. Once the send itself was called (`sendAttempted`), it may have gone out unless the
 * answer shows it was not taken (a 503, a refused connection, an unknown host, a failed name lookup, a connect timeout, a connection never made): never
 * sent again, and the account always backs off (that step ends, so it cannot repeat). A failure that waits and retries backs the account off only the first
 * time for this enrollment and step (`key`), so one person's repeating failure costs the account one hour; an outage costs at most one person per account
 * an hour on a server. Before the send was called (also a 408 then), or not taken: not sent, waits 30 minutes, within the 3 days.
 * Unipile's 408 (`errors/request_timeout`) does not say whether LinkedIn took the message; after the send was called it counts as "may have gone out".
 */
export function linkedInMessageRefusal(err: any, accountId: string, key?: string): unknown {
  if (err instanceof LinkedInStepWaitError || err instanceof LinkedInMessagePassOver || err instanceof LinkedInMessageMaybeSent) return err;
  const code = String(err?.structuredError?.code ?? err?.body?.type ?? '');
  const status = Number(err?.structuredError?.status ?? err?.status);
  const name = code.replace(/^errors\//, '');
  if (code === 'errors/no_connection_with_recipient' || String(err?.message ?? '').includes('not a 1st-degree connection')) return new Error(NOT_CONNECTED_YET);
  if (GONE.has(code) || status === 404) return new LinkedInMessagePassOver(`LinkedIn message not sent: ${PROFILE_GONE}.`, err);
  if (UNREACHABLE[code]) return new LinkedInMessagePassOver(`LinkedIn message not sent: ${UNREACHABLE[code]}.`, err);
  const asWritten = refusedAsWritten(err);
  if (asWritten) return heldAsWritten(asWritten);
  if (ACCOUNT_REFUSALS.has(code) || linkedInErrorKind(err) === 'account') {
    backOffAccount(accountId);
    return new LinkedInStepWaitError(NOT_ACCEPTING_MESSAGES, ACCOUNT_BACKOFF_MS, err);
  }
  if (status >= 400 && status < 500 && status !== 408) {
    return new LinkedInMessagePassOver(`LinkedIn message not sent: LinkedIn refused the message for this person (${name || status}).`, err);
  }
  const notTaken = status === 503 || connectNeverMade(err)
    || [err?.structuredError?.code, err?.cause?.code, err?.code].some((c) => NOT_TAKEN_NETWORK.has(String(c ?? '')));
  if (err?.sendAttempted === true && !notTaken) {
    backOffAccount(accountId);
    return new LinkedInMessageMaybeSent(MAYBE_SENT_NOTE, err);
  }
  backOffOnceFor(accountId, key);
  return new LinkedInStepWaitError(TECHNICAL, LINKEDIN_UNCLEAR_RETRY_MS, err);
}
