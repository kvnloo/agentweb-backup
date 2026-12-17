/**
 * The connection-request step of a sequence (ENG-3261). A request is sent, or the step is passed over and the sequence goes on: it never holds back the
 * steps after it for longer than LINKEDIN_STEP_MAX_WAIT_MS, and no path sends a second request to the same person.
 */
import { dripSequenceDb, type LinkedInInviteClaim, type SequenceEnrollment, type SequenceStep } from './dripSequenceDb';
import { linkedInErrorKind } from './dripLinkedInReply';
import { linkedInOutreachService } from './linkedInOutreachService';
import { leadLinkedInProfile } from '../utils/leadReachability';
import { substituteVariables, unsupportedVariablesInStep } from '../utils/emailVariables';
import { showsText } from '../utils/linkedInStep';

/** How long a LinkedIn step may wait (daily limit, account not connected, LinkedIn failing), counted from its first attempt. */
export const LINKEDIN_STEP_MAX_WAIT_MS = 3 * 24 * 60 * 60 * 1000;
export const LINKEDIN_STEP_RETRY_MS = 2 * 60 * 60 * 1000;
export const NOT_CONNECTED = 'your LinkedIn account is not connected';
export const LIMIT_USED_UP = 'the daily limit of your LinkedIn account was used up';
const CHANGED_RETRY_MS = 5 * 60 * 1000;
const PROFILE_GONE = 'LinkedIn does not show this profile. It may have been removed or renamed';
const NOTE_REFUSED = 'LinkedIn did not accept a note from your account. Free accounts can add a note to only a few requests a month';
const NOT_ACCEPTING = 'LinkedIn is not accepting new requests from your account for now';

/**
 * The step cannot go out now but may later; nothing was sent. The worker tries again after `retryMs`, and passes the step over once the wait is used up.
 * `why` is shown to the owner then ("it could not be sent for 3 days: ..."); `detail` is for the log.
 */
export class LinkedInStepWaitError extends Error {
  constructor(readonly why: string, readonly retryMs: number = LINKEDIN_STEP_RETRY_MS, detail?: unknown) {
    super(detail ? `${why} (${(detail as any)?.message ?? detail})` : why);
    this.name = 'LinkedInStepWaitError';
  }
}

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

  // Passed over because you and this person are in touch on LinkedIn already: they may answer there, so that conversation is watched like one this step began.
  const watch = async (providerId?: string): Promise<void> => {
    if (enrollment.linkedInAccountId) return;
    try {
      const account = await resolveAccount();
      const id = providerId ?? await linkedInOutreachService.resolveProviderId(url, true, account);
      await dripSequenceDb.setEnrollmentLinkedInSender(enrollmentId, { accountId: account, providerId: id, senderMemberId: await linkedInOutreachService.getAccountMemberId(account) });
    } catch (err: any) {
      console.warn(`${label}: conversation not watched (${err?.message ?? err})`);
    }
  };

  // One request per person, across every sequence of this owner. The claim is written just before the request. One that this very step holds was left by an
  // attempt that died, or got no clear answer, after that point: the request may be out, so it is never sent again and the lead is watched for a reply.
  const claimed = async (claim: LinkedInInviteClaim): Promise<LinkedInStepOutcome> => {
    await dripSequenceDb.setEnrollmentLinkedInSender(enrollmentId, claim);
    if (claim.claimedEnrollmentId !== enrollmentId || claim.claimedStep !== enrollment.currentStep) return passOver('this person was already invited');
    console.warn(`${label}: an earlier attempt may have sent it; not sent again`);
    return { delivered: true, note: 'LinkedIn did not confirm the connection request. It may have been sent, so it will not be sent again.' };
  };
  const existing = await dripSequenceDb.getLinkedInInviteClaim(userId, url);
  if (existing) return claimed(existing);
  if (lead.linkedInInviteSentAt) {
    await watch();
    return passOver('this person was already invited');
  }

  const accountId = await resolveAccount();

  // The note goes out whole or not at all: never trimmed, never dropped without the owner having chosen that.
  let note: string | undefined;
  let noteLeftOut: string | undefined;
  if (showsText(step.messageText)) {
    const tokens = unsupportedVariablesInStep({ ...step, channel: 'linkedin' });
    if (tokens.length > 0) throw new LinkedInStepWaitError('the note has merge fields that cannot be filled', LINKEDIN_STEP_RETRY_MS, tokens.join(', '));
    note = substituteVariables(step.messageText as string, msgVars).trim();
    const limit = await linkedInOutreachService.getInviteCharLimitForAccount(userId, accountId);
    if (!showsText(note)) noteLeftOut = 'the note is empty for this contact';
    else if (note.length > limit) noteLeftOut = `the note is too long for this contact (${note.length} characters, your LinkedIn account allows ${limit})`;
    if (noteLeftOut) {
      if (step.onNoteRefused !== 'send_without_note') return passOver(noteLeftOut);
      note = undefined;
    }
  }

  // Read from our own record before anything is asked of LinkedIn, so many waiting leads cost LinkedIn nothing.
  const { resolveLinkedInAccountForWrite } = await import('./agentMode/linkedInDailyVolumeGate');
  const { remainingDailyInvites } = await import('./linkedInWritePacer');
  const account = await resolveLinkedInAccountForWrite(userId, accountId);
  if (!account) throw new LinkedInStepWaitError(NOT_CONNECTED);
  const budget = remainingDailyInvites(account.configuredDailyInviteCap, account.dailyVolumeState, { connectedAt: account.connectedAt });
  if (budget.remaining <= 0) throw new LinkedInStepWaitError(LIMIT_USED_UP, budget.resetsInMs || LINKEDIN_STEP_RETRY_MS);
  if (linkedInOutreachService.isUnderInvitationCooldown(accountId)) throw new LinkedInStepWaitError(NOT_ACCEPTING);

  let profile: any;
  try {
    profile = await linkedInOutreachService.getLinkedInProfile(url, accountId);
  } catch (err: any) {
    if (linkedInErrorKind(err) === 'recipient') return passOver(PROFILE_GONE, err);
    throw new LinkedInStepWaitError('LinkedIn could not be read', LINKEDIN_STEP_RETRY_MS, err);
  }
  const providerId = profile?.provider_id;
  if (typeof providerId !== 'string' || !providerId) return passOver(PROFILE_GONE);
  if (profile.network_distance === 'FIRST_DEGREE' || profile.network_distance === 'DISTANCE_1') {
    await watch(providerId);
    return passOver('you are already connected to this person');
  }
  const { getSentInvitationByProfileUrlAndAccount, profileUrlFromPublicId } = await import('./unipileSentInvitationsDb');
  const aliases = new Set([url, ...(profile.public_identifier ? [profileUrlFromPublicId(String(profile.public_identifier))] : [])]);
  let pending = profile.invitation?.type === 'SENT';
  for (const alias of aliases) pending = pending || !!(await getSentInvitationByProfileUrlAndAccount(alias, accountId));
  if (pending) {
    await watch(providerId);
    return passOver('this person was already invited');
  }

  const { crossCheckProfileIdentity, verifyLinkedInIdentityForSend } = await import('./linkedInIdentityCheck');
  const identity = await verifyLinkedInIdentityForSend({ lead, listId: enrollment.listId, leadId: enrollment.leadId, profileUrl: url, accountId });
  // The shared check lets a send through when its own read of the profile fails. This step has read the profile, so it judges that one.
  if (!identity.allowed || (!identity.verified && crossCheckProfileIdentity(profile, lead).verdict === 'mismatch')) {
    return passOver('the LinkedIn profile does not appear to belong to this contact');
  }

  const sender = { accountId, providerId, senderMemberId: await linkedInOutreachService.getAccountMemberId(accountId) };
  const releaseSlot = await pace(accountId);
  let holder: LinkedInInviteClaim | null;
  try {
    if (!(await stillWanted())) throw new LinkedInStepWaitError('the contact or the sequence was changed while the request was being prepared', CHANGED_RETRY_MS);
    holder = await dripSequenceDb.claimLinkedInInvite(userId, url, { claimedEnrollmentId: enrollmentId, claimedStep: enrollment.currentStep, ...sender });
  } catch (err) {
    // Nothing was sent: a claim that was written although its answer was lost must not read as a request that may be out.
    await dripSequenceDb.releaseLinkedInInviteClaim(userId, url, enrollmentId).catch(() => {});
    await releaseSlot();
    throw err;
  }
  if (holder) {
    await releaseSlot();
    return claimed(holder);
  }

  let result: any;
  try {
    result = await linkedInOutreachService.sendInvitation(accountId, providerId, false, note, undefined, {
      onNoteQuota: step.onNoteRefused === 'send_without_note' ? 'send_without_note' : 'skip',
    });
  } catch (err: any) {
    const kind = err?.noteQuotaExceeded ? 'recipient' : linkedInErrorKind(err);
    if (kind !== 'unknown') {
      await releaseSlot();
      await dripSequenceDb.releaseLinkedInInviteClaim(userId, url, enrollmentId);
      if (kind === 'account') throw new LinkedInStepWaitError(NOT_ACCEPTING, LINKEDIN_STEP_RETRY_MS, err);
      return passOver(err?.noteQuotaExceeded ? NOTE_REFUSED : 'LinkedIn refused the request for this person', err);
    }
    console.error(`${label}: no clear answer from LinkedIn (${err?.message ?? err})`);
    return claimed({ claimedEnrollmentId: enrollmentId, claimedStep: enrollment.currentStep, ...sender });
  }

  await dripSequenceDb.setEnrollmentLinkedInSender(enrollmentId, sender);
  console.log(`${label} sent from account ${accountId}`);
  if (result?.note_dropped) noteLeftOut = NOTE_REFUSED;
  await recordInvite({ enrollment, lead, url, accountId, note: result?.note_dropped ? undefined : note, invitationId: result?.invitation_id || result?.id || '' });
  return { delivered: true, ...(noteLeftOut ? { note: `Connection request sent without the note: ${noteLeftOut}.` } : {}) };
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
