/**
 * AW-DripSequences + AW-SequenceEnrollments
 *
 * A Sequence is a named, reusable drip campaign (e-mail sequence) that belongs
 * to one user.  It supports any purpose: free→paid conversion, onboarding,
 * re-engagement, nurture, upsell, or a fully custom flow.
 *
 * Table schemas:
 *
 *   AW-DripSequences
 *     PK: sequenceId
 *     GSI: userId-createdAt-index (PK: userId, SK: createdAt)
 *
 *   AW-SequenceEnrollments
 *     PK: enrollmentId
 *     GSI: sequenceId-status-index (PK: sequenceId, SK: status) — dashboard queries
 *     GSI: userId-nextSendAt-index (PK: userId, SK: nextSendAt) — worker queries
 *     GSI: leadEmail-index (PK: leadEmail) — de-dup checks
 */

import { v4 as uuidv4 } from 'uuid';
import AWS from 'aws-sdk';
import dotenv from 'dotenv';
import path from 'path';
import { heldSenderSetting } from './heldStepNote';
import { rowHoldsPass } from './dripPassGuard'; // type-only imports there: no import cycle at run time
import { createHash } from 'crypto';
import { hasInviteStep, isUnsetChoice, withoutUnsetStepChoices } from '../utils/linkedInStep';
import { isMailboxHoldReason, type HeldAccount, type MailFailureDetail, type MailHoldReason } from './mailFailureClass';
import { sameSendWindow, type SequenceSendWindow } from './dripSendWindowSetting';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

AWS.config.update({
  region: process.env.AWS_REGION || 'us-west-2',
  accessKeyId: process.env.AWS_ACCESS_KEY_ID,
  secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
});

const dynamodb = new AWS.DynamoDB.DocumentClient();

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
const SEQUENCES_TABLE = `${TABLE_PREFIX}AW-DripSequences`;
const ENROLLMENTS_TABLE = `${TABLE_PREFIX}AW-SequenceEnrollments`;

// ─── Types ────────────────────────────────────────────────────────────────────

export type SequenceCampaignType =
  | 'conversion'
  | 'onboarding'
  | 'reengagement'
  | 'nurture'
  | 'upsell'
  | 'custom';

export type SequenceStatus = 'draft' | 'active' | 'paused' | 'archived';

export type EnrollmentTriggerType =
  | 'manual'
  | 'lifecycle_change'
  | 'list_membership'
  | 'linkedin_connection_accepted';

export type LeadLifecycle =
  | 'unknown'
  | 'inbox'
  | 'signed_up'
  | 'in_deal'
  | 'trialing'
  | 'paying'
  | 'at_risk'
  | 'churned';

export type EmailEngagementEvent = 'opened' | 'clicked' | 'replied';

export type EnrollmentStatus =
  | 'active'
  | 'completed'
  | 'exited'
  | 'unsubscribed'
  | 'bounced';

export type ExitReason =
  | 'completed'
  /**
   * Ran to the end without a single step being delivered — every step was skipped
   * because the lead could not be reached on that channel. Distinct from 'completed'
   * on purpose: those two rows are otherwise identical in the dashboard, and one means
   * the lead received the entire sequence while the other means it received nothing.
   */
  | 'completed_no_sends'
  | 'converted'
  | 'engagement'
  | 'replied' // to another outreach email of ours (services/outreachStop)
  | 'unsubscribed'
  | 'bounced'
  | 'manual'
  | 'not_messageable'
  | 'account_disconnected'
  /** ENG-3401: a LinkedIn step's profile could not be checked for replies to our outreach for 72 hours (see `exitNote`). */
  | 'reply_check_unavailable';

export type SequenceChannel = 'email' | 'linkedin';

export type StepConditionOperator = 'eq' | 'neq' | 'exists' | 'not_exists' | 'contains';

export interface StepCondition {
  field: string;              // dot-notation path on lead record, e.g. "lifecycle" or "customFields.interested_in_outreach"
  operator: StepConditionOperator;
  value?: any;                // not required for exists / not_exists
}

export interface SequenceStep {
  stepId: string;
  stepNumber: number;         // 1-based display order
  name: string;
  delayDays: number;          // days after previous step (or enrollment for step 1)
  channel?: SequenceChannel;  // defaults to 'email' for backwards compatibility
  // Email-specific fields
  subject?: string;
  bodyHtml?: string;
  senderId?: string;          // sender config id; falls back to user default
  spamCheckedAt?: string;     // ISO timestamp of last spam check
  spamPassed?: boolean;       // result of last spam check
  spamContentHash?: string;   // hash of subject+bodyHtml at check time; if content changes, result is stale
  // LinkedIn-specific fields
  messageText?: string;       // LinkedIn DM body text, or the note of a connection request (optional there)
  linkedInAccountId?: string; // specific Unipile account to send from; auto-resolved if not set
  /** ENG-3261: 'invite' makes the LinkedIn step a connection request. Absent = a direct message. Never a new `channel`: older code emails an unknown one. */
  linkedInAction?: 'message' | 'invite';
  /** When the note cannot go out (LinkedIn refuses it, it is too long, or empty for this lead): pass the lead over (default), or send without a note. */
  onNoteRefused?: 'skip' | 'send_without_note';
}

export type MailboxHoldEnd = 'good_read' | 'clean_read' | 'reconnect';

/** ENG-3401 (B1-M): one problem that holds leads of a sequence (see DripSequence.mailboxHolds). */
export interface MailboxHoldNote {
  /** When this episode was first noted. */
  since: string;
  label: string;
  /** When the owner was emailed about it in this episode (dropped when a new episode begins). */
  toldAt?: string;
  /** When the owner was last emailed about it in any episode: kept across episodes, so a problem that comes and goes is told at most once a week (unless it is a disconnection). */
  lastToldAt?: string;
  /** False once nothing is held for it (a good read of its account, or no active lead held for it): the episode is over. Noting it again starts a new one. */
  held: boolean;
  /**
   * How the last episode ended: `good_read` (another lead read its account fine), `clean_read` (the confirm read after a pass found no active lead held for
   * it), `reconnect` (the reconnect hook, B2). Kept through a new episode: a new disconnection is told at once only after a clean read or a reconnect.
   */
  endedBy?: MailboxHoldEnd;
}

/** ENG-3401: a step held because its sender may not be used. */
export interface HeldStepNote {
  senderId: string;   // the sender it was to go out through
  wording: string;    // heldStepKey of the step
  configured: string; // the step's own sender setting when it was first held ('' = the default sender)
  /** Every sender setting it was held under, as heldSenderSetting tags (a step naming the refused sender and a step using it as the default share the note). */
  configuredAll?: string[];
  stepNumber: number; // when it was held: the email shows the step's number at the time it is sent
  problem: string;    // the reason the sender was refused, as the customer reads it
  heldAt: string;
  toldAt?: string;
}

export interface DripSequence {
  sequenceId: string;
  userId: string;
  name: string;
  description?: string;
  campaignType: SequenceCampaignType;

  enrollmentTrigger: {
    type: EnrollmentTriggerType;
    lifecycleStage?: LeadLifecycle;   // used when type = 'lifecycle_change'
    listId?: string;                  // used when type = 'list_membership'
  };

  exitConditions: {
    onLifecycleChange?: LeadLifecycle[];        // exit when lead reaches these stages
    onEmailEngagement?: EmailEngagementEvent[];  // exit on engagement events
    onLinkedInReply?: boolean;                   // exit when lead replies to any LinkedIn message
    onUnsubscribe: boolean;                      // always enforced
  };

  enrollmentCondition?: StepCondition;  // if set, checked before every send; exits if not met
  /**
   * ENG-3401: the owner has said this sequence may email leads whose address has no email validation result. Absent or false: a lead enrolled
   * after the outreach gate began is held (not emailed) until validation finds the address deliverable.
   */
  allowUnvalidated?: boolean;
  /**
   * ENG-3401: steps held because their sender may not be used, keyed by heldNoteKey: the step's wording (step ids change on every save and numbers when steps
   * are added or removed) and the sender it was to go out through. `toldAt` once the owner was emailed about it. Removed when that step goes out through that
   * sender or with that sender setting, or when no step matches it any more.
   */
  senderRefusals?: Record<string, HeldStepNote>;
  /** ENG-3401: no owner email about held steps before this time (24 hours after one went out; an hour after one was started, so a failed one is retried). */
  senderRefusalEmailAt?: string;
  /**
   * ENG-3401 (B1-M): mailboxes, LinkedIn accounts and our reply record that hold some of this sequence's leads, keyed `<cls>|<provider>|<accountId>`
   * (mailboxHoldKey; busy and unknown share the `busy` key). Whether a key is due to be told is decided from the held leads themselves, not from `since`; the entry keeps when the owner was told.
   */
  mailboxHolds?: Record<string, MailboxHoldNote>;

  /**
   * When email steps may go out (weekdays, local hours, whose clock), and so how a mailbox's daily allowance is spread (dripSendPacing). Absent on every
   * sequence made before it: those send at any hour, unpaced, exactly as before. Validated on write (dripSendWindowSetting.parseSendWindowInput).
   */
  sendWindow?: SequenceSendWindow;

  // Lists configured to auto-enroll new leads into this sequence.
  // Set automatically when user enrolls via by-list; can be cleared to disable.
  autoEnrollListIds?: string[];

  steps: SequenceStep[];
  status: SequenceStatus;
  /** ENG-3261: when it stopped running (paused, or back to draft), while it does not run; and all the time it was stopped before, in milliseconds. */
  pausedAt?: string;
  pausedMs?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateSequenceInput {
  userId: string;
  name: string;
  description?: string;
  campaignType?: SequenceCampaignType;
  enrollmentTrigger?: DripSequence['enrollmentTrigger'];
  enrollmentCondition?: StepCondition;
  exitConditions?: Partial<DripSequence['exitConditions']>;
  allowUnvalidated?: boolean;
  /** Already validated by the caller. Absent or null: no window (the route applies the default for new sequences). */
  sendWindow?: SequenceSendWindow | null;
  steps?: Omit<SequenceStep, 'stepId'>[];
  status?: SequenceStatus;
}

export interface UpdateSequenceInput {
  name?: string;
  description?: string | null;
  campaignType?: SequenceCampaignType;
  enrollmentTrigger?: DripSequence['enrollmentTrigger'];
  enrollmentCondition?: StepCondition | null;
  exitConditions?: Partial<DripSequence['exitConditions']>;
  autoEnrollListIds?: string[] | null;
  allowUnvalidated?: boolean;
  /** Already validated by the caller. undefined: unchanged; null: removed (send at any hour, unpaced). */
  sendWindow?: SequenceSendWindow | null;
  steps?: Omit<SequenceStep, 'stepId'>[];
  status?: SequenceStatus;
}

/** ENG-964: optional atomic preconditions for updateSequence. */
export interface SequenceWriteGuard {
  /** Write only if the stored updatedAt still equals this value. */
  expectedUpdatedAt?: string;
  /** Write only if the stored status is not this value. */
  requireStatusNot?: SequenceStatus;
}

/** ENG-3401: one delivered email step, in the provider's own ids, so its replies and bounces can be found. */
export interface SequenceEmailSend {
  provider: 'resend' | 'gmail' | 'outlook';
  /** Connected mailbox it was sent from. Absent for Resend. */
  accountId?: string;
  messageId: string;
  threadId?: string;
  correlationId?: string;
  /** The address it went to: the lead's email can change later. */
  to: string;
}

export interface SequenceEnrollment {
  enrollmentId: string;
  sequenceId: string;
  userId: string;          // sequence owner (for worker GSI)
  listId: string;
  leadId: string;
  leadEmail: string;

  currentStep: number;     // 0-based index of the NEXT step to send
  nextSendAt: string;      // ISO — when to send the next step
  status: EnrollmentStatus;
  exitReason?: ExitReason;
  /** ENG-3401: a sentence for the customer on why the enrollment ended, when the exit reason alone does not say it. */
  exitNote?: string;

  claimedAt?: string;      // ISO — set while a worker instance is sending this
                           // enrollment's step; self-heals after the stale
                           // window so a crashed worker doesn't strand it

  linkedInProviderId?: string;       // Unipile provider_id of the lead; cached on first LinkedIn step send
  /** ENG-3261: the account that last wrote to the lead on LinkedIn, and the LinkedIn member it signs in as (the id of an account changes when it is connected again). */
  linkedInAccountId?: string;
  linkedInSenderMemberId?: string;
  /** When we last came into LinkedIn contact with the lead (a request or message sent, or found already connected or invited): the reply watch counts from it. */
  linkedInWatchFrom?: string;
  /** Since when the due LinkedIn step has been waiting, and which step that is; cleared when the step is done with. */
  linkedInWaitSince?: string;
  linkedInWaitStep?: number;
  /** Why the due LinkedIn step last had to wait, in the words the owner is told when it is passed over (the daily limit, the account not connected, ...). */
  linkedInWaitReason?: string;
  /** The sequence's `pausedMs` when the wait was last written: what it has grown by since is time paused, not waited. */
  linkedInWaitPausedMs?: number;
  /** ENG-3261: the message LinkedIn refused as written (its rendered text, hashed, and LinkedIn's code) for this step: not sent again until it reads differently. */
  linkedInMessageFault?: { step: number; of: string; code: string };
  /** ENG-3261: the profile address the request step found to be someone else's: no message step writes to it. */
  linkedInNotThisPerson?: string;
  /** Like mailDeferredSince and mailDeferredAt, for the lead's LinkedIn conversation: a streak of its own. */
  linkedInDeferredSince?: string;
  linkedInDeferredAt?: string;
  /** When the lead answered on LinkedIn, once the reply watch has dealt with it (see linkedInReplyWatch.ts). */
  linkedInReplyAt?: string;
  /**
   * Send window: the step `step` was due at `dueAt` and waits only for the window or the mailbox's pacing (written by the worker with that wait, and with a
   * next email step moved to the window's opening). When the window is removed or changed, such a wait is let go (releaseSendWindowWaits). Read only for
   * the step it names: a later step is not about it.
   */
  windowWait?: { step: number; dueAt: string };
  /** What the owner should know about a LinkedIn step that was passed over or did not go out as written, in plain words. One per step. */
  stepNotes?: SequenceStepNote[];

  enrolledAt: string;
  /** Set only when the list's auto-enrolment created it (ENG-3401). */
  autoEnrolled?: boolean;
  lastEmailSentAt?: string;
  /** Absent on enrollments whose emails all predate ENG-3401. */
  emailSends?: SequenceEmailSend[];
  /** ENG-3401: since when the sending mailbox could not be read for this enrollment's due step; cleared when a step goes out. */
  mailDeferredSince?: string;
  /** When the mailbox was last found unreadable: the unreadable streak is continuous only while this keeps up (see the worker). */
  mailDeferredAt?: string;
  /**
   * ENG-3401: like mailDeferredSince and mailDeferredAt, for a LinkedIn step whose lead's profile could not be checked for replies to our outreach (too many
   * rows share it, or its address is too long): a streak of its own; after 72 hours the enrollment ends (reply_check_unavailable).
   */
  profileCheckDeferredSince?: string;
  profileCheckDeferredAt?: string;
  lastLinkedInSentAt?: string;
  completedAt?: string;
  /**
   * ENG-3401: why the due step is held and nothing was sent, while it is: `sender_not_allowed` (the step's sender may not be used by this account),
   * `sender_check_unavailable` (that could not be checked) or `mailbox_unreadable` (the sending mailbox cannot be read at all, so whether the lead replied is
   * unknown; retried every few hours and never a reason to stop the enrollment). Since when: `heldAt`, the time the CURRENT reason began (a hold for another
   * reason starts it again). Cleared by the next snooze for another reason, or when the step goes out.
   */
  heldReason?: 'sender_not_allowed' | 'sender_check_unavailable' | 'mailbox_unreadable' | MailHoldReason | 'step_state_unclear';
  heldAt?: string;
  /**
   * ENG-3401 (B1-M): for a hold of the failure table (mailFailureClass), its detail where the table gives one (revoked, scope, missing, thread_missing ...), and
   * the account it is about. Written with every such hold (both when the reason is new and when it continues) and removed wherever heldReason is.
   */
  heldDetail?: MailFailureDetail;
  heldAccount?: HeldAccount;
  /**
   * ENG-3401 (B1-M): when the lead's current run of holds for a failed read (any reason of the failure table) began. Unlike heldAt, a change between those
   * reasons does not restart it (busy one pass, unknown the next), so the owner email's "a day on hold" clock cannot be reset forever. Set (if not there) by
   * every such hold, in both branches; removed wherever heldReason is (releaseEnrollmentClaim too: it runs only after the pass's reply checks completed), and by
   * a hold for a sender reason, so a lead that moves from a sender hold to one of these starts it now (design v2.4, section 1.2).
   */
  holdStartedAt?: string;
  /**
   * ENG-3401 (B2): for a hold about one sent email (`message_unreadable` / `thread_missing` or `bounce_unclassified`), which send (and, for a delivery notice
   * that could not be read, which notices) it is about, so the owner can continue past exactly that email. `excusedAt`: set by Continue (a second Continue
   * of the same hold writes nothing). Written with the hold, removed wherever heldReason is.
   */
  heldSend?: HeldSend;
  /** ENG-3401 (B2): how many looks in a row found the mailbox provider busy (or failing with an unknown error): the next look waits 30 min·2^busyCount, at most 6 h. Removed by any other outcome. */
  busyCount?: number;
  /** ENG-3401 (B2): sent emails (or single delivery notices) the owner chose to continue past: the mailbox check skips them (see checkNativeMailbox). Kept for the enrollment's life. */
  excusedSends?: ExcusedSend[];
  /** ENG-3401 (B2 and later): why an exit happened, beyond exitReason (an owner who ended a lead while it was on hold, ...). Removed by any exit that gives none. */
  exitCause?: ExitCause;
}

/** ENG-3401 (B2): the key of one recorded mailbox send: `<provider>|<accountId or ->|<messageId>` (see dripNativeMailCheck sendKeyOf). */
export interface HeldSend {
  sendKey: string;
  /** Message ids of the delivery notices that could not be read (bounce_unclassified only). */
  noticeIds?: string[];
  excusedAt?: string;
}

export interface ExcusedSend {
  sendKey: string;
  /** Only this delivery notice of the send's conversation is skipped (the rest is still read). Absent: the send's own conversation is not read (it cannot be found). */
  noticeId?: string;
  by: string;
  at: string;
}

export interface ExitCause {
  cause: 'reply_rule' | 'reply_check_unavailable' | 'owner_ended_held' | 'legacy_unreadable';
  at: string;
  stopAt?: string;
  stopKind?: string;
  channel?: string;
  by?: string;
  /** B2 (owner_ended_held): who acted. `by` is set only for a person (the owner, or the staff member signed in as them); an agent's call names no person. */
  actor?: ExitActor;
}

/** B2: who ended a lead (the owner in the app, staff signed in as them, or a call made by an agent, a share-link visitor or an outside agent for them). */
export type ExitActor = 'owner' | 'staff' | 'agent' | 'share_link_visitor' | 'outside_agent';

/** `hold`: told while the step waits (ENG-3261); the step's final note may still follow it. */
export interface SequenceStepNote { stepNumber: number; stepName: string; note: string; at: string; hold?: boolean }

/** ENG-3261: which enrollment sent (or was about to send) a connection request to a person, and from where. */
export interface LinkedInInviteClaim {
  claimedEnrollmentId: string;
  claimedStep: number;
  accountId: string;
  providerId: string;
  senderMemberId: string | null;
  /** New for every attempt: a claim that carries ours was written by us, whatever answer the write got. */
  token: string;
  /** Nothing was sent under this claim (LinkedIn refused and the claim could not be removed): it holds nobody back and is taken over by the next attempt. */
  voided?: boolean;
}

export interface CreateEnrollmentInput {
  sequenceId: string;
  userId: string;
  listId: string;
  leadId: string;
  leadEmail: string;
  startAt?: string;            // override first send time; defaults to now
  /**
   * Other identities this lead may already be stored under, for the dedup check only —
   * never written. `leadEmail` is derived from mutable lead data (email wins over the
   * LinkedIn URL), so an address-less lead enrolled under its profile URL gets a
   * DIFFERENT identity the day it gains an email, and re-enrols. See
   * `enrollmentIdentityCandidates`.
   */
  identityCandidates?: string[];
  /** Enrolled by the list's auto-enrolment when a lead arrived (a form, a webhook, the CRM), not picked by a person or an agent: see the outreach gate in the worker. */
  autoEnrolled?: boolean;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

export function generateSequenceId(): string {
  return `seq_${Date.now()}_${uuidv4().slice(0, 8)}`;
}

export function generateEnrollmentId(): string {
  return `enr_${Date.now()}_${uuidv4().slice(0, 8)}`;
}

function generateStepId(): string {
  return `step_${uuidv4().slice(0, 8)}`;
}

function now(): string {
  return new Date().toISOString();
}

// ─── Sequences ────────────────────────────────────────────────────────────────

/**
 * ENG-3261: stopping at a LinkedIn reply sent as null or blank is not set: left out, so the default applies on create and a stored choice is kept on update
 * (it is never stored as null or blank, which the reply watch would read as off).
 */
function withoutUnsetLinkedInReply<T extends Record<string, any> | undefined>(exitConditions: T): T {
  if (!exitConditions || typeof exitConditions !== 'object' || !('onLinkedInReply' in exitConditions) || !isUnsetChoice(exitConditions.onLinkedInReply)) return exitConditions;
  const { onLinkedInReply: _unset, ...rest } = exitConditions as any;
  return rest;
}

async function createSequence(input: CreateSequenceInput): Promise<DripSequence> {
  const sequenceId = generateSequenceId();
  const ts = now();
  input = { ...input, steps: withoutUnsetStepChoices(input.steps), exitConditions: withoutUnsetLinkedInReply(input.exitConditions) };

  const steps: SequenceStep[] = (input.steps ?? []).map((s, i) => ({
    ...s,
    stepId: generateStepId(),
    stepNumber: i + 1,
  }));

  const sequence: DripSequence = {
    sequenceId,
    userId: input.userId,
    name: input.name,
    description: input.description,
    campaignType: input.campaignType ?? 'custom',
    enrollmentTrigger: input.enrollmentTrigger ?? { type: 'manual' },
    ...(input.enrollmentCondition ? { enrollmentCondition: input.enrollmentCondition } : {}),
    exitConditions: {
      ...input.exitConditions,
      ...(hasInviteStep(steps) && input.exitConditions?.onLinkedInReply == null ? { onLinkedInReply: true } : {}),
      // Always on: a contact who opted out (or was blocked) must stop receiving the sequence; it is not a setting.
      onUnsubscribe: true,
    },
    ...(input.allowUnvalidated === true ? { allowUnvalidated: true } : {}),
    ...(input.sendWindow ? { sendWindow: input.sendWindow } : {}),
    steps,
    status: input.status ?? 'draft',
    createdAt: ts,
    updatedAt: ts,
  };

  await dynamodb.put({
    TableName: SEQUENCES_TABLE,
    Item: sequence,
    ConditionExpression: 'attribute_not_exists(sequenceId)',
  }).promise();

  return sequence;
}

async function getSequence(sequenceId: string, consistent = false): Promise<DripSequence | null> {
  const result = await dynamodb.get({
    TableName: SEQUENCES_TABLE,
    Key: { sequenceId },
    ...(consistent ? { ConsistentRead: true } : {}),
  }).promise();
  return (result.Item as DripSequence) ?? null;
}

async function listSequences(userId: string): Promise<DripSequence[]> {
  const result = await dynamodb.query({
    TableName: SEQUENCES_TABLE,
    IndexName: 'userId-createdAt-index',
    KeyConditionExpression: 'userId = :uid',
    ExpressionAttributeValues: { ':uid': userId },
    ScanIndexForward: false,
  }).promise();
  return (result.Items ?? []) as DripSequence[];
}

async function updateSequence(
  sequenceId: string,
  userId: string,
  input: UpdateSequenceInput,
  guard: SequenceWriteGuard = {},
  /** ENG-3261: set on the one retry after the status this save read changed under it (see the paused-time bookkeeping below). */
  retried = false,
): Promise<DripSequence> {
  const existing = await getSequence(sequenceId, true); // the status it decides the paused-time bookkeeping on must be the latest
  if (!existing) throw new SequenceNotFoundError(sequenceId);
  input = { ...input, steps: withoutUnsetStepChoices(input.steps), exitConditions: withoutUnsetLinkedInReply(input.exitConditions) };
  if (existing.userId !== userId) throw new SequenceAuthError();

  const updates: Partial<DripSequence> = { updatedAt: now() };
  if (input.name !== undefined) updates.name = input.name;
  if (input.description !== undefined) (updates as any).description = input.description ?? null;
  if (input.campaignType !== undefined) updates.campaignType = input.campaignType;
  if (input.enrollmentTrigger !== undefined) updates.enrollmentTrigger = input.enrollmentTrigger;
  if (input.enrollmentCondition !== undefined) {
    // null means "remove condition" → REMOVE in DynamoDB
    (updates as any).enrollmentCondition = input.enrollmentCondition ?? null;
  }
  if (typeof input.allowUnvalidated === 'boolean') updates.allowUnvalidated = input.allowUnvalidated;
  // null removes the window (REMOVE below), an object replaces it whole.
  if (input.sendWindow !== undefined) (updates as any).sendWindow = input.sendWindow ?? null;
  // ENG-3261: the save that adds the first connection request turns on stopping at a LinkedIn reply, unless that save says otherwise. A value stored before,
  // true or false, is never changed; sequences with messages only are never touched.
  const stopOnLinkedInReply = input.exitConditions?.onLinkedInReply == null && existing.exitConditions?.onLinkedInReply == null
    && hasInviteStep(input.steps) && !hasInviteStep(existing.steps);
  if (input.exitConditions !== undefined || stopOnLinkedInReply) {
    updates.exitConditions = {
      ...existing.exitConditions,
      ...input.exitConditions,
      ...(stopOnLinkedInReply ? { onLinkedInReply: true } : {}),
      onUnsubscribe: true,  // always enforced
    };
  }
  if (input.autoEnrollListIds !== undefined) {
    // null means "clear all auto-enroll lists" (disable auto-enroll) → REMOVE in DynamoDB
    (updates as any).autoEnrollListIds = input.autoEnrollListIds ?? null;
  }
  if (input.steps !== undefined) {
    updates.steps = input.steps.map((s, i) => ({
      ...s,
      stepId: generateStepId(),
      stepNumber: i + 1,
    }));
  }
  if (input.status !== undefined) updates.status = input.status;
  // ENG-3261: how long it did not run, so time paused is never counted in a LinkedIn step's 3-day wait (see linkedInWaitStart in the worker).
  // Saved as not running: when it stopped is kept, or set now if missing (also when a resume that read the same status cleared it a moment ago).
  // Saved as running after a stop: the stop is added up and cleared, only if the status and the stop are still what this save read; else read again, once.
  const stopsNow = input.status !== undefined && input.status !== 'active';
  const pauseGuard = input.status === 'active' && existing.status !== 'active' && !!existing.pausedAt;
  if (pauseGuard) {
    const stopped = Date.now() - Date.parse(existing.pausedAt as string);
    (updates as any).pausedMs = (existing.pausedMs ?? 0) + (Number.isFinite(stopped) && stopped > 0 ? stopped : 0);
    (updates as any).pausedAt = null;
  }

  // Build DynamoDB update expression. Fields explicitly set to null get REMOVED.
  const setExpressions: string[] = [];
  const removeExpressions: string[] = [];
  const names: Record<string, string> = {};
  const values: Record<string, any> = {};

  let idx = 0;
  for (const [k, v] of Object.entries(updates)) {
    const nameKey = `#f${idx}`;
    names[nameKey] = k;
    if (v === null || v === undefined) {
      removeExpressions.push(nameKey);
    } else {
      const valKey = `:v${idx}`;
      values[valKey] = v;
      setExpressions.push(`${nameKey} = ${valKey}`);
    }
    idx++;
  }

  if (stopsNow) {
    names['#pausedAt'] = 'pausedAt';
    values[':pausedAtNow'] = new Date(Date.now()).toISOString();
    setExpressions.push('#pausedAt = if_not_exists(#pausedAt, :pausedAtNow)');
  }

  let updateExpression = '';
  if (setExpressions.length > 0) updateExpression += `SET ${setExpressions.join(', ')}`;
  if (removeExpressions.length > 0) updateExpression += ` REMOVE ${removeExpressions.join(', ')}`;

  // ENG-964: optional optimistic-concurrency guard, evaluated atomically with the write so a
  // concurrent edit cannot slip between a caller's read and this update.
  const conditions = ['attribute_exists(sequenceId)'];
  if (guard.expectedUpdatedAt !== undefined) {
    names['#gUpdatedAt'] = 'updatedAt';
    values[':gUpdatedAt'] = guard.expectedUpdatedAt;
    conditions.push('#gUpdatedAt = :gUpdatedAt');
  }
  if (guard.requireStatusNot !== undefined) {
    names['#gStatus'] = 'status';
    values[':gStatusNot'] = guard.requireStatusNot;
    conditions.push('#gStatus <> :gStatusNot');
  }
  if (pauseGuard) {
    names['#gPrevStatus'] = 'status';
    names['#gPausedAt'] = 'pausedAt';
    values[':gPrevStatus'] = existing.status;
    values[':gPausedAt'] = existing.pausedAt;
    conditions.push('#gPrevStatus = :gPrevStatus AND #gPausedAt = :gPausedAt');
  }

  let result;
  try {
    result = await dynamodb.update({
      TableName: SEQUENCES_TABLE,
      Key: { sequenceId },
      UpdateExpression: updateExpression.trim(),
      ExpressionAttributeNames: names,
      ...(Object.keys(values).length > 0 ? { ExpressionAttributeValues: values } : {}),
      ConditionExpression: conditions.join(' AND '),
      ReturnValues: 'ALL_NEW',
    }).promise();
  } catch (err: any) {
    const callerGuarded = guard.expectedUpdatedAt !== undefined || guard.requireStatusNot !== undefined;
    if (err?.code === 'ConditionalCheckFailedException' && pauseGuard && !callerGuarded && !retried) {
      return updateSequence(sequenceId, userId, input, guard, true); // the status changed under this save: decided again on what is there now
    }
    if (err?.code === 'ConditionalCheckFailedException' && conditions.length > 1) {
      throw new SequenceConflictError(sequenceId);
    }
    throw err;
  }

  // Send window removed or changed: steps that wait only for the old one are let go, so none sleeps until a time the window no longer sets. In the
  // background (a large sequence has many to write); a failure is logged, and leaves those waits as they were (the next window day at most).
  if (existing.sendWindow && input.sendWindow !== undefined && !sameSendWindow(input.sendWindow, existing.sendWindow)) {
    releaseSendWindowWaits(sequenceId).then(
      (n) => { if (n > 0) console.log(`[dripSequenceDb] Send window of sequence ${sequenceId} changed: ${n} waiting step(s) made due again`); },
      (err) => console.error(`[dripSequenceDb] Send window of sequence ${sequenceId} changed, but its waiting steps could not be let go:`, err),
    );
  }
  return result.Attributes as DripSequence;
}

async function deleteSequence(sequenceId: string, userId: string): Promise<void> {
  const existing = await getSequence(sequenceId);
  if (!existing) throw new SequenceNotFoundError(sequenceId);
  if (existing.userId !== userId) throw new SequenceAuthError();

  await dynamodb.delete({
    TableName: SEQUENCES_TABLE,
    Key: { sequenceId },
  }).promise();
}

// ─── Enrollments ─────────────────────────────────────────────────────────────

/** Every identity this write could collide under — same set `getExistingEnrollment`
 * callers probe, computed once so the claim-transaction below and a caller's own
 * pre-check can never silently diverge. */
function allEnrollmentCandidates(input: CreateEnrollmentInput): string[] {
  return Array.from(new Set([input.leadEmail, ...(input.identityCandidates ?? [])])).filter(Boolean);
}

/** `claim#<sequenceId>#<identity>` — never collides with a real `generateEnrollmentId()`
 * value (always `enr_...`). Deliberately carries none of this table's GSI key
 * attributes (leadEmail; sequenceId+status; userId+nextSendAt) and never sets status to
 * 'active', so it is invisible to every existing query AND to getAllDueEnrollments'
 * scan — confirmed against every read path against ENROLLMENTS_TABLE before relying on
 * it. The only way to ever see one is a `get` by this exact key, which nothing does. */
function claimKey(sequenceId: string, identity: string): string {
  return `claim#${sequenceId}#${identity}`;
}

/**
 * A TransactWriteItems that fails because ONE of its condition checks did not hold
 * surfaces as `TransactionCanceledException` with `CancellationReasons[i].Code ===
 * 'ConditionalCheckFailed'` — a genuine duplicate: some other write already holds this
 * exact claim, so the condition itself was evaluated and failed.
 */
function isGenuineConditionalFailure(error: any): boolean {
  if (error?.code !== 'TransactionCanceledException') return false;
  const reasons = error?.CancellationReasons || [];
  return reasons.some((r: any) => r?.Code === 'ConditionalCheckFailed');
}

/**
 * `TransactionConflictException` (and the `TransactionConflict` cancellation reason) is
 * a DIFFERENT AWS error shape from a conditional failure: it means another transaction
 * was concurrently touching the same item and this one couldn't proceed — AWS's own
 * guidance is to retry, not to treat it as a resolved outcome. The condition was never
 * actually evaluated, so there's no evidence the other party's write committed either.
 *
 * Treating this the same as a genuine conditional failure (an earlier version of this
 * helper did, mirroring `llmUsageCreditService.ts`'s own `isTransactionalConditionalFailure`
 * — the same conflation exists there) would silently drop a lead from a sequence with
 * zero signal anything went wrong: indistinguishable in logs from a correct dedup skip.
 */
function isTransientTransactionConflict(error: any): boolean {
  if (error?.code === 'TransactionConflictException') return true;
  if (error?.code !== 'TransactionCanceledException') return false;
  const reasons = error?.CancellationReasons || [];
  return reasons.some((r: any) => r?.Code === 'TransactionConflict');
}

/**
 * Writes the enrollment, atomically claiming every identity candidate first.
 *
 * TODO (ENG-2127) this replaced: enrollment keys were random IDs and the only duplicate
 * check was a query against the eventually-consistent `leadEmail-index`, so two
 * concurrent callers (or the same caller a moment after its own prior write) could both
 * pass the check and both write — the whole sequence delivered twice. A
 * TransactWriteItems that conditionally claims each candidate identity against THIS
 * TABLE'S OWN PRIMARY KEY (strongly consistent, no GSI lag) in the same transaction as
 * the real enrollment write closes that window: either every claim and the enrollment
 * land together, or none of them do. No table, key, or index changed — the existing
 * `leadEmail-index` pre-check callers already do stays as the cheap fast path (and is
 * still what finds enrollments written before this fix existed, which carry no claim);
 * this transaction is the backstop for the race specifically, not a replacement for it.
 *
 * Returns `null` if a candidate was already claimed — by a concurrent request, or by an
 * enrollment this same transaction raced against — which callers must treat exactly like
 * `getExistingEnrollment` finding a row: already enrolled, skip.
 *
 * A transient `TransactionConflictException`/`TransactionConflict` is retried (bounded,
 * short backoff) rather than treated as a resolved duplicate — see
 * `isTransientTransactionConflict`'s own doc comment for why conflating the two would be
 * a silent, undetectable lead-drop. If every retry is itself a transient conflict, this
 * throws rather than guessing at the outcome — the caller's own retry/error handling
 * takes over from there, same as any other unexpected write failure.
 */
async function enrollLead(input: CreateEnrollmentInput): Promise<SequenceEnrollment | null> {
  const ts = now();
  const enrollment: SequenceEnrollment = {
    enrollmentId: generateEnrollmentId(),
    sequenceId: input.sequenceId,
    userId: input.userId,
    listId: input.listId,
    leadId: input.leadId,
    leadEmail: input.leadEmail,
    currentStep: 0,
    nextSendAt: input.startAt ?? ts,
    status: 'active',
    enrolledAt: ts,
    ...(input.autoEnrolled ? { autoEnrolled: true } : {}),
  };

  const candidates = allEnrollmentCandidates(input);
  const claimItems = candidates.map((identity) => ({
    Put: {
      TableName: ENROLLMENTS_TABLE,
      Item: {
        enrollmentId: claimKey(input.sequenceId, identity),
        claimedEnrollmentId: enrollment.enrollmentId,
        createdAt: ts,
      },
      ConditionExpression: 'attribute_not_exists(enrollmentId)',
    },
  }));

  const MAX_CONFLICT_RETRIES = 3;
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    try {
      await dynamodb.transactWrite({
        TransactItems: [
          ...claimItems,
          { Put: { TableName: ENROLLMENTS_TABLE, Item: enrollment } },
        ],
      }).promise();
      return enrollment;
    } catch (error: any) {
      if (isGenuineConditionalFailure(error)) return null;
      if (isTransientTransactionConflict(error) && attempt < MAX_CONFLICT_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        continue;
      }
      throw error;
    }
  }
  // Unreachable — the loop above always returns or throws — but TypeScript can't see
  // that the for-loop's last iteration always hits one of the three branches above.
  throw new Error('enrollLead: exhausted retries without resolving');
}

/** Bulk-enroll multiple leads; skips leads already enrolled (active or completed/converted).
 * ENG-2127: the GSI pre-check below is the cheap fast path (and still what finds
 * enrollments written before the claim-transaction existed), but `enrollLead` itself now
 * closes the race between this check and its own write — see that function's doc
 * comment. A `null` return means a candidate was already claimed; treat it exactly like
 * the pre-check finding a row.
 */
async function bulkEnroll(
  inputs: CreateEnrollmentInput[],
): Promise<{ enrolled: number; skipped: number; enrolledLeadIds: string[]; skippedReplied?: number; skippedNotInterested?: number; skippedNote?: string }> {
  let enrolled = 0;
  let skipped = 0;
  const leftOut = { replied: 0, not_interested: 0 };
  const stopOf = await stopCheck(inputs);
  const enrolledLeadIds: string[] = [];

  for (const input of inputs) {
    // Check every identity the lead could already be stored under, not just the one we
    // would write today — the identity moves when the lead's data changes, and a miss
    // here re-delivers the whole sequence.
    const candidates = allEnrollmentCandidates(input);
    let existing: SequenceEnrollment | null = null;
    for (const identity of candidates) {
      existing = await getExistingEnrollment(input.sequenceId, identity);
      if (existing) break;
    }
    if (existing) {
      skipped++;
      continue;
    }
    const stop = stopOf?.(input);
    if (stop) {
      skipped++;
      leftOut[stop === 'replied' ? 'replied' : 'not_interested']++; // ENG-3401 (B1-S): a request to stop is counted, and worded, with "not interested"
      continue;
    }
    const result = await enrollLead(input);
    if (!result) {
      skipped++;
      continue;
    }
    enrolled++;
    enrolledLeadIds.push(input.leadId);
  }

  if (leftOut.replied + leftOut.not_interested === 0) return { enrolled, skipped, enrolledLeadIds };
  const { leftOutNote } = await import('./outreachStop');
  return {
    enrolled, skipped, enrolledLeadIds,
    ...(leftOut.replied ? { skippedReplied: leftOut.replied } : {}),
    ...(leftOut.not_interested ? { skippedNotInterested: leftOut.not_interested } : {}),
    skippedNote: leftOutNote(leftOut.replied, leftOut.not_interested),
  };
}

/**
 * ENG-3401: who replied to our outreach is not enrolled, however the enrolment came (a form post too: anybody can post one with anybody's address), until a person
 * brings them back (services/outreachStop, imported here because that module reads the CRM). One batch read for all of them. Null when nobody is stopped.
 */
async function stopCheck(inputs: CreateEnrollmentInput[]) {
  if (inputs.length === 0) return null;
  return (await import('./outreachStop')).enrollmentStops(inputs[0].userId, inputs);
}

/** enrollLead for a caller with one lead: null also when the person replied to our outreach. */
async function enrollOneLead(input: CreateEnrollmentInput): Promise<SequenceEnrollment | null> {
  if ((await stopCheck([input]))?.(input)) return null;
  return enrollLead(input);
}

/**
 * Returns any existing enrollment for this lead+sequence regardless of status.
 * Used by bulkEnroll to skip leads who are active, completed, or converted —
 * only truly fresh leads (never enrolled) get added.
 */
async function getExistingEnrollment(
  sequenceId: string,
  leadEmail: string,
): Promise<SequenceEnrollment | null> {
  if (!leadEmail) return null;
  const result = await dynamodb.query({
    TableName: ENROLLMENTS_TABLE,
    IndexName: 'leadEmail-index',
    KeyConditionExpression: 'leadEmail = :email',
    FilterExpression: 'sequenceId = :sid',
    ExpressionAttributeValues: {
      ':email': leadEmail,
      ':sid': sequenceId,
    },
  }).promise();

  const items = (result.Items ?? []) as SequenceEnrollment[];
  // An enrollment that completed WITHOUT sending anything must not block a re-enrol.
  //
  // This query deliberately matches regardless of status, so a lead already enrolled is
  // never enrolled twice. But a row that skipped every step and exited
  // 'completed_no_sends' delivered nothing — and it permanently barred that lead from
  // the sequence even after the user fixed the data that made it unreachable. Ignoring
  // those rows cannot cause a double send, because by definition nothing was sent.
  const blocking = items.filter((e) => (e as any).exitReason !== 'completed_no_sends');
  return blocking[0] ?? null;
}

async function getActiveEnrollment(
  sequenceId: string,
  leadEmail: string,
): Promise<SequenceEnrollment | null> {
  const result = await dynamodb.query({
    TableName: ENROLLMENTS_TABLE,
    IndexName: 'leadEmail-index',
    KeyConditionExpression: 'leadEmail = :email',
    FilterExpression: 'sequenceId = :sid AND #s = :active',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':email': leadEmail,
      ':sid': sequenceId,
      ':active': 'active',
    },
  }).promise();

  const items = (result.Items ?? []) as SequenceEnrollment[];
  return items[0] ?? null;
}

/** `consistentRead` (ENG-3261): the row as it is now, e.g. whether a pass still holds its claim; without it, as before. */
async function getEnrollment(enrollmentId: string, opts: { consistentRead?: boolean } = {}): Promise<SequenceEnrollment | null> {
  const result = await dynamodb.get({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    ...(opts.consistentRead ? { ConsistentRead: true } : {}),
  }).promise();
  return (result.Item as SequenceEnrollment) ?? null;
}

async function listEnrollmentsForSequence(
  sequenceId: string,
  status?: EnrollmentStatus,
): Promise<SequenceEnrollment[]> {
  const params: Parameters<typeof dynamodb.query>[0] = {
    TableName: ENROLLMENTS_TABLE,
    IndexName: 'sequenceId-status-index',
    KeyConditionExpression: status
      ? 'sequenceId = :sid AND #s = :status'
      : 'sequenceId = :sid',
    ExpressionAttributeValues: status
      ? { ':sid': sequenceId, ':status': status }
      : { ':sid': sequenceId },
  };
  if (status) {
    params.ExpressionAttributeNames = { '#s': 'status' };
  }
  const result = await dynamodb.query(params).promise();
  return (result.Items ?? []) as SequenceEnrollment[];
}

/** Worker query: find all active enrollments whose nextSendAt is due. */
async function getDueEnrollments(userId: string): Promise<SequenceEnrollment[]> {
  const result = await dynamodb.query({
    TableName: ENROLLMENTS_TABLE,
    IndexName: 'userId-nextSendAt-index',
    KeyConditionExpression: 'userId = :uid AND nextSendAt <= :now',
    FilterExpression: '#s = :active',
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':uid': userId,
      ':now': now(),
      ':active': 'active',
    },
  }).promise();
  return (result.Items ?? []) as SequenceEnrollment[];
}

/** All due enrollments across all users (for the global worker). */
async function getAllDueEnrollments(): Promise<SequenceEnrollment[]> {
  // We scan with a filter. Acceptable because the table stays small and the
  // worker runs every few minutes — no hot-path concern.
  // DynamoDB applies its 1 MB page limit BEFORE the filter: follow LastEvaluatedKey, or due rows past the first page are never processed (silently).
  const items: SequenceEnrollment[] = [];
  let startKey: any = undefined;
  const nowIso = now();
  do {
    const result: any = await dynamodb.scan({
      TableName: ENROLLMENTS_TABLE,
      FilterExpression: '#s = :active AND nextSendAt <= :now',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':active': 'active',
        ':now': nowIso,
      },
      ...(startKey ? { ExclusiveStartKey: startKey } : {}),
    }).promise();
    items.push(...((result.Items ?? []) as SequenceEnrollment[]));
    startKey = result.LastEvaluatedKey;
  } while (startKey);
  return items;
}

/**
 * ENG-3261: what a worker pass judged the enrollment on: the step it worked and the claim it took (`claimedAt` as claimEnrollment wrote it). A write made
 * under it lands only while the row is still active, at that step and still under that claim. A pass that outlived its claim (another server took the stale
 * claim and moved the enrollment on, or is working it now) never rewinds or overwrites what that server wrote.
 */
export interface EnrollmentPassGuard {
  step: number;
  claimedAt?: string;
}

/** The condition and values a guarded write adds (judged on a copy of a row by dripPassGuard's `rowHoldsPass`: keep the two the same). */
function passCondition(guard: EnrollmentPassGuard): { ConditionExpression: string; names: Record<string, string>; values: Record<string, unknown> } {
  return {
    ConditionExpression: `#gPassStatus = :gPassActive AND currentStep = :gPassStep${guard.claimedAt ? ' AND claimedAt = :gPassClaim' : ''}`,
    names: { '#gPassStatus': 'status' },
    values: { ':gPassActive': 'active', ':gPassStep': guard.step, ...(guard.claimedAt ? { ':gPassClaim': guard.claimedAt } : {}) },
  };
}

/**
 * The condition of a guarded write: the guard and `extra` ANDed, each in parentheses whenever both are there, whatever either holds. DynamoDB reads AND, OR and
 * NOT in any case and binds AND tighter, so an unparenthesised OR (or `or`) in either would make the other one side of it: the guard could then be skipped.
 * One alone is the whole condition and is sent as it is. Exported for its test.
 */
export function guardedConditionExpression(guard: string, extra: string | undefined): string {
  return guard && extra ? `(${guard}) AND (${extra})` : guard || extra || '';
}

/**
 * Runs an enrollment update, guarded when a guard is given. False (and one log line) when the row moved on since the pass took it: nothing is written then.
 * Any other failure is thrown, as before. `extra`: one more condition of the write itself (see setEnrollmentStepNotes), ANDed with the guard, never in
 * place of it; its failure is also a false.
 */
async function updateEnrollment(
  params: AWS.DynamoDB.DocumentClient.UpdateItemInput, what: string, guard?: EnrollmentPassGuard,
  extra?: { condition: string; values: Record<string, unknown> },
): Promise<boolean> {
  return (await guardedUpdate(params, what, guard, extra, false)) === 'written';
}

/**
 * What a guarded write with a condition of its own came to (ENG-3261 with ENG-3401): written; refused because the row is no longer where the pass judged it
 * ('moved_on': nothing may be written for this pass, a fallback neither); or refused by `extra` alone while the pass still holds the row ('condition').
 */
type GuardedWriteResult = 'written' | 'moved_on' | 'condition';

/**
 * updateEnrollment that says which condition refused the write. A refused write with both a guard and `extra` is told apart by reading the row again,
 * consistently, and judging the guard on it (dripPassGuard's `rowHoldsPass`, the same condition): one more read, and only on a refusal. Used where a
 * refusal by `extra` alone is answered with another write (snoozeEnrollment); that write carries the guard too.
 */
async function guardedUpdateFor(
  params: AWS.DynamoDB.DocumentClient.UpdateItemInput, what: string, guard: EnrollmentPassGuard | undefined,
  extra: { condition: string; values: Record<string, unknown> },
): Promise<GuardedWriteResult> {
  return guardedUpdate(params, what, guard, extra, true);
}

async function guardedUpdate(
  params: AWS.DynamoDB.DocumentClient.UpdateItemInput, what: string, guard: EnrollmentPassGuard | undefined,
  extra: { condition: string; values: Record<string, unknown> } | undefined, tellApart: boolean,
): Promise<GuardedWriteResult> {
  if (!guard && !extra) {
    await dynamodb.update(params).promise(); // exactly the write it always was
    return 'written';
  }
  const pass = guard ? passCondition(guard) : { ConditionExpression: '', names: {}, values: {} };
  const ConditionExpression = guardedConditionExpression(pass.ConditionExpression, extra?.condition);
  // DynamoDB refuses an empty map of names (and any name or value no expression uses): only what the expressions use is sent.
  const names = { ...(params.ExpressionAttributeNames ?? {}), ...pass.names };
  const values = { ...(params.ExpressionAttributeValues ?? {}), ...pass.values, ...(extra?.values ?? {}) };
  try {
    await dynamodb.update({
      ...params,
      ConditionExpression,
      ...(Object.keys(names).length ? { ExpressionAttributeNames: names } : {}),
      ExpressionAttributeValues: values,
    }).promise();
    return 'written';
  } catch (err: any) {
    if (!conditionFailed(err)) throw err;
    const id = params.Key.enrollmentId;
    if (tellApart && extra) {
      // Only `extra` can have refused a write with no guard. With one, the row as it is now says whether the pass still holds it: the caller decides what follows.
      if (!guard || rowHoldsPass(await getEnrollment(id, { consistentRead: true }), guard)) return 'condition';
      console.log(`[dripSequenceDb] Enrollment ${id} moved on since this pass took it at step ${guard.step}: ${what} not written`);
      return 'moved_on';
    }
    console.log(guard
      ? `[dripSequenceDb] Enrollment ${id} moved on since this pass took it at step ${guard.step}: ${what} not written`
      : `[dripSequenceDb] Enrollment ${id} changed since it was read: ${what} not written`);
    return guard ? 'moved_on' : 'condition';
  }
}

/**
 * ENG-3401 with ENG-3261: a snooze written only while `first.only` holds, else as `fallback`. Both carry the pass guard when one is given (ANDed with
 * `first.only`, never in place of it). When the guard refused the first write, nothing at all is written: the row is another server's now, or moved on, and
 * a fallback would undo what that server wrote. Only when the pass still holds the row and `first.only` alone failed is the fallback written.
 */
async function conditionalSnooze(
  enrollmentId: string, guard: EnrollmentPassGuard | undefined, what: string,
  first: { UpdateExpression: string; values: Record<string, unknown>; only: { condition: string; values: Record<string, unknown> } },
  fallback: { UpdateExpression: string; values: Record<string, unknown> },
): Promise<boolean> {
  const firstResult = await guardedUpdateFor(
    { TableName: ENROLLMENTS_TABLE, Key: { enrollmentId }, UpdateExpression: first.UpdateExpression, ExpressionAttributeValues: first.values },
    what, guard, first.only,
  );
  if (firstResult !== 'condition') return firstResult === 'written';
  return updateEnrollment(
    { TableName: ENROLLMENTS_TABLE, Key: { enrollmentId }, UpdateExpression: fallback.UpdateExpression, ExpressionAttributeValues: fallback.values },
    what, guard,
  );
}

/** Everything a hold writes besides its reason and time: removed with them wherever a hold ends (ENG-3401 B1-M: never left behind to name a wrong mailbox). */
// B2: the send a hold is about, and the busy back-off count (which "any good read removes": every write that ends a hold, except the busy hold itself).
const HOLD_EXTRAS = 'heldDetail, heldAccount, holdStartedAt, heldSend, busyCount';

/** Bump nextSendAt without changing currentStep (used for retry backoff). */
async function snoozeEnrollment(
  enrollmentId: string,
  retryAt: string,
  /**
   * ENG-3401: the retry is because the lead's profile (or, before B1-M, the sending mailbox) could not be read: 'continue' keeps the streak's start,
   * 'restart' begins a new streak now. With a guard, the hold writes are conditional twice over: on the guard and on the hold's reason; when the guard refuses,
   * nothing is written (see conditionalSnooze).
   * 'keep_hold' (ENG-3401, the account-level outreach pause): only the next look and the claim change; a hold reason already shown (and when it began, with its
   * detail, account and holdStartedAt) stays, so the pause never erases why a step was held before it. The unreadable streaks end, as with every other hold
   * (this wait is not a run of failed reads).
   */
  mailboxUnreadable?: 'continue' | 'restart' | 'keep_hold' | 'next_only' | boolean,
  /** ENG-3401: the step is held for this reason (shown with the enrollment); any other snooze clears it. */
  heldReason?: SequenceEnrollment['heldReason'],
  /**
   * Whose streak `mailboxUnreadable` is about: the sending mailbox; the lead's LinkedIn conversation (ENG-3261); the lead's profile, for replies to our
   * outreach (ENG-3401). Each cause has a streak of its own. The checks run in that order in a pass, so a streak found later ends the earlier ones (they were
   * read); a streak found earlier leaves the later ones as they are (they were not reached).
   */
  unreadable: 'mailbox' | 'linkedIn' | 'profile' = 'mailbox',
  /** ENG-3261: written only while the row is where the pass judged it (see EnrollmentPassGuard). When it moved on, nothing is written. */
  guard?: EnrollmentPassGuard,
  /**
   * ENG-3401 (B1-M), with a heldReason: the hold's detail and account (each written when given and removed when not, whether the reason is new or continues);
   * `keepProfileStreak`: the profile's streak of failed checks stays (our reply record could not be read: the profile was not reached), the others end.
   * A hold for a failed read (mailFailureClass reasons) also sets holdStartedAt if it is not there, in both branches; a hold for a sender reason removes it.
   */
  hold: { detail?: MailFailureDetail; account?: HeldAccount; keepProfileStreak?: boolean; send?: HeldSend; busyCount?: number } = {},
  /** Send window: this is a wait for the window or the mailbox's pacing slot, for the step it names (see SequenceEnrollment.windowWait). */
  windowWait?: SequenceEnrollment['windowWait'],
): Promise<boolean> { // B1-M: whether it was written (false: the guard refused, the row moved on)
  const ww = windowWait ? ', windowWait = :ww' : '';
  const wwValue = windowWait ? { ':ww': windowWait } : {};
  if (mailboxUnreadable === 'next_only') {
    // The send window or the mailbox's pacing slot (see the worker): only when it is looked at next changes, and the claim is let go. Every hold, its
    // detail and every streak stay exactly as they are: this wait says nothing about any of them.
    return updateEnrollment({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId },
      UpdateExpression: `SET nextSendAt = :next${ww} REMOVE claimedAt`,
      ExpressionAttributeValues: { ':next': retryAt, ...wwValue },
    }, 'its wait for the send window', guard);
  }
  if (mailboxUnreadable === 'keep_hold') {
    return updateEnrollment({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId },
      UpdateExpression: 'SET nextSendAt = :next REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt',
      ExpressionAttributeValues: { ':next': retryAt },
    }, 'its hold', guard);
  }
  const streak = mailboxUnreadable === true ? 'continue' : mailboxUnreadable || undefined;
  if (heldReason && !streak) {
    // Held: `heldAt` is when THIS reason began. The same reason again keeps it; a different (or no) earlier reason starts it now. Any hold ends the unreadable
    // streaks: they count only a continuous run of unreadable checks, and this wait is not one (a hold is never a reason to stop the enrollment). B1-M: so a
    // build without B1-M, put back, starts a fresh 72-hour clock on a row held here.
    const streaks = hold.keepProfileStreak
      ? 'mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt'
      : 'mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt';
    const readFailure = isMailboxHoldReason(heldReason);
    // B2: `send` (the one email a message hold is about) and `busyCount` (busy looks in a row) are written when given and removed when not.
    const busy = typeof hold.busyCount === 'number' && Number.isFinite(hold.busyCount);
    const sets = [hold.detail ? 'heldDetail = :detail' : '', hold.account ? 'heldAccount = :account' : '', readFailure ? 'holdStartedAt = if_not_exists(holdStartedAt, :now)' : '',
      hold.send ? 'heldSend = :send' : '', busy ? 'busyCount = :busy' : ''].filter(Boolean);
    const removes = ['claimedAt', streaks, hold.detail ? '' : 'heldDetail', hold.account ? '' : 'heldAccount', readFailure ? '' : 'holdStartedAt',
      hold.send ? '' : 'heldSend', busy ? '' : 'busyCount'].filter(Boolean).join(', ');
    const extra = sets.length ? `, ${sets.join(', ')}` : '';
    const values = {
      ':next': retryAt, ':now': now(), ...(hold.detail ? { ':detail': hold.detail } : {}), ...(hold.account ? { ':account': hold.account } : {}),
      ...(hold.send ? { ':send': hold.send } : {}), ...(busy ? { ':busy': hold.busyCount } : {}),
    };
    return conditionalSnooze(enrollmentId, guard, 'its hold', {
      UpdateExpression: `SET nextSendAt = :next, heldAt = if_not_exists(heldAt, :now)${extra} REMOVE ${removes}`, values,
      only: { condition: 'heldReason = :why', values: { ':why': heldReason } },
    }, { UpdateExpression: `SET nextSendAt = :next, heldReason = :why, heldAt = :now${extra} REMOVE ${removes}`, values: { ...values, ':why': heldReason } });
  }
  const [at, since, over] = unreadable === 'profile' ? ['profileCheckDeferredAt', 'profileCheckDeferredSince', ', mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt']
    : unreadable === 'linkedIn' ? ['linkedInDeferredAt', 'linkedInDeferredSince', ', mailDeferredSince, mailDeferredAt'] : ['mailDeferredAt', 'mailDeferredSince', ''];
  return updateEnrollment({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: streak
      ? `SET nextSendAt = :next, ${at} = :now, ${since} = ${streak === 'restart' ? ':now' : `if_not_exists(${since}, :now)`} REMOVE claimedAt, heldReason, heldAt, ${HOLD_EXTRAS}${over}`
      : `SET nextSendAt = :next${ww} REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt, heldReason, heldAt, ${HOLD_EXTRAS}`, // any other snooze comes after checks that completed: the unreadable streaks are over
    ExpressionAttributeValues: { ':next': retryAt, ...(streak ? { ':now': now() } : wwValue) },
  }, 'its snooze', guard);
}

const SENDER_REFUSAL_EMAIL_EVERY_MS = 24 * 60 * 60 * 1000;
/** An owner email that was started and did not finish (failed, timed out, or the process stopped) is tried again after this. */
const SENDER_REFUSAL_EMAIL_RETRY_MS = 60 * 60 * 1000;

const conditionFailed = (err: any) => err?.code === 'ConditionalCheckFailedException';

/**
 * ENG-3401: records that this step was held because this sender may not be used (key: heldNoteKey). True when it is new: the owner is to be told. An existing
 * note keeps its state; only its reason is brought up to date when it changed (the owner is not told again for that).
 */
async function noteSenderRefusal(sequenceId: string, key: string, note: Omit<HeldStepNote, 'heldAt' | 'toldAt' | 'configuredAll'>): Promise<boolean> {
  const tag = heldSenderSetting(note.configured);
  const entry: HeldStepNote = { ...note, configuredAll: [tag], heldAt: now() };
  const write = () => dynamodb.update({
    TableName: SEQUENCES_TABLE,
    Key: { sequenceId },
    UpdateExpression: 'SET senderRefusals.#k = :entry',
    ConditionExpression: 'attribute_exists(sequenceId) AND attribute_not_exists(senderRefusals.#k)',
    ExpressionAttributeNames: { '#k': key },
    ExpressionAttributeValues: { ':entry': entry },
  }).promise();
  for (let attempt = 0; ; attempt++) {
    try {
      await write();
      return true;
    } catch (err: any) {
      if (conditionFailed(err)) {
        try {
          // Another sender setting under which the same step wording is held with the same sender: added, so that step is listed too.
          await dynamodb.update({
            TableName: SEQUENCES_TABLE,
            Key: { sequenceId },
            UpdateExpression: 'SET senderRefusals.#k.configuredAll = list_append(if_not_exists(senderRefusals.#k.configuredAll, :none), :tag)',
            ConditionExpression: 'attribute_exists(sequenceId) AND attribute_exists(senderRefusals.#k) AND NOT contains(senderRefusals.#k.configuredAll, :setting)',
            ExpressionAttributeNames: { '#k': key },
            ExpressionAttributeValues: { ':none': [], ':tag': [tag], ':setting': tag },
          }).promise();
        } catch (e: any) {
          if (!conditionFailed(e)) throw e;
        }
        try {
          await dynamodb.update({
            TableName: SEQUENCES_TABLE,
            Key: { sequenceId },
            UpdateExpression: 'SET senderRefusals.#k.problem = :problem',
            ConditionExpression: 'attribute_exists(sequenceId) AND attribute_exists(senderRefusals.#k) AND senderRefusals.#k.problem <> :problem',
            ExpressionAttributeNames: { '#k': key },
            ExpressionAttributeValues: { ':problem': note.problem },
          }).promise();
        } catch (e: any) {
          if (!conditionFailed(e)) throw e;
        }
        return false;
      }
      // The sequence has no entries yet: the map is made first (by whichever writer comes first), then the entry is written into it.
      if (err?.code !== 'ValidationException' || attempt > 0) throw err;
      try {
        await dynamodb.update({
          TableName: SEQUENCES_TABLE,
          Key: { sequenceId },
          UpdateExpression: 'SET senderRefusals = :empty',
          ConditionExpression: 'attribute_exists(sequenceId) AND attribute_not_exists(senderRefusals)',
          ExpressionAttributeValues: { ':empty': {} },
        }).promise();
      } catch (e: any) {
        if (!conditionFailed(e)) throw e;
      }
    }
  }
}

/**
 * ENG-3401: takes the right to email the owner about held steps now: none went out in the last 24 hours, and none was started in the last hour. Answers the
 * lease (to pass to markSenderRefusalsTold), or null. Until the email is marked sent, the lease runs out after an hour, so an email that failed, timed out or
 * was never attempted is tried again then.
 */
async function claimSenderRefusalEmail(sequenceId: string): Promise<string | null> {
  return claimOwnerEmail(sequenceId, 'senderRefusalEmailAt');
}

/**
 * ENG-3401: the owner email went out: no other for 24 hours, and these steps are marked told (each only if it still names the sender the email was about).
 */
async function markSenderRefusalsTold(sequenceId: string, lease: string, told: Array<{ key: string; senderId: string }>): Promise<void> {
  const sentAt = now();
  try {
    await dynamodb.update({
      TableName: SEQUENCES_TABLE,
      Key: { sequenceId },
      UpdateExpression: 'SET senderRefusalEmailAt = :next',
      ConditionExpression: 'attribute_exists(sequenceId) AND senderRefusalEmailAt = :lease',
      ExpressionAttributeValues: { ':next': new Date(Date.parse(sentAt) + SENDER_REFUSAL_EMAIL_EVERY_MS).toISOString(), ':lease': lease },
    }).promise();
  } catch (err: any) {
    if (!conditionFailed(err)) throw err;
  }
  for (const { key, senderId } of told) {
    try {
      await dynamodb.update({
        TableName: SEQUENCES_TABLE,
        Key: { sequenceId },
        UpdateExpression: 'SET senderRefusals.#k.toldAt = :at',
        ConditionExpression: 'attribute_exists(sequenceId) AND senderRefusals.#k.senderId = :sender',
        ExpressionAttributeNames: { '#k': key },
        ExpressionAttributeValues: { ':at': sentAt, ':sender': senderId },
      }).promise();
    } catch (err: any) {
      if (!conditionFailed(err)) throw err;
    }
  }
}

/** ENG-3401: the step went out (or no longer exists): its entry is removed, so a later refusal of it is told again. Nothing when it has none. */
async function clearSenderRefusal(sequenceId: string, key: string): Promise<void> {
  try {
    await dynamodb.update({
      TableName: SEQUENCES_TABLE,
      Key: { sequenceId },
      UpdateExpression: 'REMOVE senderRefusals.#k',
      ConditionExpression: 'attribute_exists(sequenceId) AND attribute_exists(senderRefusals.#k)',
      ExpressionAttributeNames: { '#k': key },
    }).promise();
  } catch (err: any) {
    if (!conditionFailed(err)) throw err;
  }
}

// ─── ENG-3401 (B1-M): mailbox holds on the sequence, and the owner email about them ─────────────────────────────────────────

/** The owner is told about one problem at most this often (within an episode, and across episodes unless it is a disconnection); a cleared one is remembered this long. */
export const MAILBOX_HOLD_RETELL_MS = 7 * 24 * 60 * 60 * 1000;

/** The DynamoDB error for a document path whose parent map does not exist yet. */
const missingMap = (err: any) => err?.code === 'ValidationException';

/**
 * Records that this problem holds leads of the sequence (once per pass per key, by the worker). 'new': not there before. 'revived': it was there, not held
 * (see clearMailboxHold): a new episode, so since is reset and toldAt dropped; lastToldAt is kept. 'known': already there and held; nothing changed.
 */
async function noteMailboxHold(sequenceId: string, key: string, note: { since: string; label: string }): Promise<'new' | 'revived' | 'known'> {
  const entry: MailboxHoldNote = { since: note.since, label: note.label, held: true };
  for (let attempt = 0; ; attempt++) {
    try {
      await dynamodb.update({
        TableName: SEQUENCES_TABLE,
        Key: { sequenceId },
        UpdateExpression: 'SET mailboxHolds.#k = :entry',
        ConditionExpression: 'attribute_exists(sequenceId) AND attribute_not_exists(mailboxHolds.#k)',
        ExpressionAttributeNames: { '#k': key },
        ExpressionAttributeValues: { ':entry': entry },
      }).promise();
      return 'new';
    } catch (err: any) {
      if (conditionFailed(err)) break;
      if (!missingMap(err) || attempt > 0) throw err;
      // No holds on this sequence yet: the map is made first (by whichever writer comes first), then the entry is written into it.
      try {
        await dynamodb.update({
          TableName: SEQUENCES_TABLE,
          Key: { sequenceId },
          UpdateExpression: 'SET mailboxHolds = :empty',
          ConditionExpression: 'attribute_exists(sequenceId) AND attribute_not_exists(mailboxHolds)',
          ExpressionAttributeValues: { ':empty': {} },
        }).promise();
      } catch (e: any) {
        if (!conditionFailed(e)) throw e;
      }
    }
  }
  try {
    await dynamodb.update({
      TableName: SEQUENCES_TABLE,
      Key: { sequenceId },
      UpdateExpression: 'SET mailboxHolds.#k.since = :since, mailboxHolds.#k.label = :label, mailboxHolds.#k.held = :yes REMOVE mailboxHolds.#k.toldAt',
      ConditionExpression: 'attribute_exists(sequenceId) AND mailboxHolds.#k.held = :no',
      ExpressionAttributeNames: { '#k': key },
      ExpressionAttributeValues: { ':since': note.since, ':label': note.label, ':yes': true, ':no': false },
    }).promise();
    return 'revived';
  } catch (err: any) {
    if (conditionFailed(err)) return 'known';
    throw err;
  }
}

/**
 * The problem no longer holds anyone (a read of that account succeeded, or no active lead is held for it): the episode is over ("not held"). Removed outright
 * unless the owner was told about it in the last week; then kept, not held, with lastToldAt, so if it comes back the owner is not told again within the week
 * (unless it is a disconnection: see the worker). Idempotent.
 */
async function clearMailboxHold(
  sequenceId: string, key: string, endedBy: MailboxHoldEnd,
  /**
   * The sequence's owner: when this ends a held disconnection by a clean read or a reconnect, the end is written on the owner's claim row too (endedAt), so a
   * new disconnection of that mailbox is news after a day whichever of the owner's sequences it lands on (claimOwnerMailboxHoldEmail).
   */
  ownerId?: string,
): Promise<void> {
  const weekAgo = new Date(Date.now() - MAILBOX_HOLD_RETELL_MS).toISOString();
  const forgettable = 'attribute_exists(sequenceId) AND attribute_exists(mailboxHolds.#k) AND (attribute_not_exists(mailboxHolds.#k.lastToldAt) OR mailboxHolds.#k.lastToldAt < :weekAgo)';
  const attempt = async (params: { UpdateExpression: string; ConditionExpression: string; values: Record<string, unknown> }): Promise<boolean> => {
    try {
      await dynamodb.update({
        TableName: SEQUENCES_TABLE, Key: { sequenceId }, UpdateExpression: params.UpdateExpression, ConditionExpression: params.ConditionExpression,
        ExpressionAttributeNames: { '#k': key }, ExpressionAttributeValues: params.values,
      }).promise();
      return true;
    } catch (err: any) {
      if (conditionFailed(err)) return false;
      throw err;
    }
  };
  // A held episode ends: removed when the owner was not told about it in the last week, else kept as not held (with how it ended).
  const ended = await attempt({ UpdateExpression: 'REMOVE mailboxHolds.#k', ConditionExpression: `${forgettable} AND mailboxHolds.#k.held = :yes`, values: { ':weekAgo': weekAgo, ':yes': true } })
    || await attempt({
      UpdateExpression: 'SET mailboxHolds.#k.held = :no, mailboxHolds.#k.endedBy = :by',
      ConditionExpression: 'attribute_exists(sequenceId) AND mailboxHolds.#k.held = :yes', values: { ':yes': true, ':no': false, ':by': endedBy },
    });
  if (!ended) {
    // Already over: only dropped once its week is out (idempotent; never counts as a new end).
    await attempt({ UpdateExpression: 'REMOVE mailboxHolds.#k', ConditionExpression: forgettable, values: { ':weekAgo': weekAgo } });
    return;
  }
  if (ownerId && key.startsWith('disconnected|') && (endedBy === 'clean_read' || endedBy === 'reconnect')) {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId: mailboxHoldClaimKey(ownerId, key) },
      UpdateExpression: 'SET endedAt = :now',
      ExpressionAttributeValues: { ':now': now() },
    }).promise();
  }
}

/** The right to email the owner now, on `attribute` (see claimSenderRefusalEmail): the lease, or null. */
async function claimOwnerEmail(sequenceId: string, attribute: 'senderRefusalEmailAt'): Promise<string | null> {
  const at = Date.now();
  const lease = new Date(at + SENDER_REFUSAL_EMAIL_RETRY_MS).toISOString();
  try {
    await dynamodb.update({
      TableName: SEQUENCES_TABLE,
      Key: { sequenceId },
      UpdateExpression: `SET ${attribute} = :lease`,
      ConditionExpression: `attribute_exists(sequenceId) AND (attribute_not_exists(${attribute}) OR ${attribute} <= :now)`,
      ExpressionAttributeValues: { ':lease': lease, ':now': new Date(at).toISOString() },
    }).promise();
    return lease;
  } catch (err: any) {
    if (conditionFailed(err)) return null;
    throw err;
  }
}

/** B1-M: a new disconnection after the last episode ended (a clean read or a reconnect) is told again this long after the last email. */
const MAILBOX_HOLD_NEWS_AFTER_MS = 24 * 60 * 60 * 1000;

/** B1-M: the owner's claim row for one problem (in the enrollments table, like claimLinkedInReplyAlert's; in no index: it has no sequenceId or status). */
const mailboxHoldClaimKey = (ownerId: string, key: string): string => `claim#mailbox-hold#${ownerId}#${key}`;

/**
 * B1-M: the right to email this owner about this problem now, across all their sequences and servers: the lease (until when it is ours), or null. Refused while
 * another email about it is being sent (an hour's lease, so a failed or unanswered one is tried again after the hour) and when the owner was told about it
 * less than `retellAfterMs` ago (a week; a day for a new disconnection after a reconnect or a clean read).
 */
async function claimOwnerMailboxHoldEmail(ownerId: string, key: string, retellAfterMs: number): Promise<string | null> {
  const at = Date.now();
  const lease = new Date(at + SENDER_REFUSAL_EMAIL_RETRY_MS).toISOString();
  try {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId: mailboxHoldClaimKey(ownerId, key) },
      UpdateExpression: 'SET leaseUntil = :lease',
      // A disconnection whose last episode ended (a clean read or a reconnect, endedAt) after the owner was told is news after a day, on any sequence.
      ConditionExpression: '(attribute_not_exists(leaseUntil) OR leaseUntil <= :now) AND (attribute_not_exists(toldAt) OR toldAt <= :retell OR (endedAt > toldAt AND toldAt <= :dayAgo))',
      ExpressionAttributeValues: {
        ':lease': lease, ':now': new Date(at).toISOString(), ':retell': new Date(at - retellAfterMs).toISOString(), ':dayAgo': new Date(at - MAILBOX_HOLD_NEWS_AFTER_MS).toISOString(),
      },
    }).promise();
    return lease;
  } catch (err: any) {
    if (conditionFailed(err)) return null;
    throw err;
  }
}

/** B1-M: the email about this problem went out under this lease: the owner was told now (and the lease is given up). Nothing when the lease is not ours. */
async function markOwnerMailboxHoldTold(ownerId: string, key: string, lease: string): Promise<void> {
  try {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId: mailboxHoldClaimKey(ownerId, key) },
      UpdateExpression: 'SET toldAt = :now REMOVE leaseUntil',
      ConditionExpression: 'leaseUntil = :lease',
      ExpressionAttributeValues: { ':now': now(), ':lease': lease },
    }).promise();
  } catch (err: any) {
    if (!conditionFailed(err)) throw err;
  }
}

/** B1-M: these problems of the sequence were told to its owner (each only while it is still there): toldAt for this episode, lastToldAt across episodes. */
async function markMailboxHoldsTold(sequenceId: string, keys: string[]): Promise<void> {
  const sentAt = now();
  for (const key of keys) {
    try {
      await dynamodb.update({
        TableName: SEQUENCES_TABLE,
        Key: { sequenceId },
        UpdateExpression: 'SET mailboxHolds.#k.toldAt = :at, mailboxHolds.#k.lastToldAt = :at',
        ConditionExpression: 'attribute_exists(sequenceId) AND attribute_exists(mailboxHolds.#k)',
        ExpressionAttributeNames: { '#k': key },
        ExpressionAttributeValues: { ':at': sentAt },
      }).promise();
    } catch (err: any) {
      if (!conditionFailed(err)) throw err;
    }
  }
}

/**
 * B1-M: the active enrollments of a sequence, paging to the end but at most `maxPages` pages (sequenceId-status-index), for the owner email's check of which
 * problems still hold anyone. `complete`: every active enrollment was read (a truncated read never clears a problem). Claim records (`claim#...`) share the table and are never returned.
 */
async function listActiveEnrollmentsForHoldCheck(
  sequenceId: string, maxPages = 10,
  /** No page is read after this time (epoch ms): the read is then incomplete (and clears nothing). */
  deadline = Infinity,
): Promise<{ items: SequenceEnrollment[]; complete: boolean }> {
  const items: SequenceEnrollment[] = [];
  let pages = 0;
  let start: any;
  do {
    const page: any = await dynamodb.query({
      TableName: ENROLLMENTS_TABLE,
      IndexName: 'sequenceId-status-index',
      KeyConditionExpression: 'sequenceId = :sid AND #s = :active',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':sid': sequenceId, ':active': 'active' },
      ...(start ? { ExclusiveStartKey: start } : {}),
    }).promise();
    pages++;
    items.push(...((page.Items ?? []) as SequenceEnrollment[]).filter((r) => !String(r.enrollmentId ?? '').startsWith('claim#')));
    start = page.LastEvaluatedKey;
  } while (start && pages < maxPages && Date.now() < deadline);
  return { items, complete: !start };
}

/**
 * ENG-3261: the due LinkedIn step waits. The start of the wait is kept until the step is done with, so the wait is bounded (see the worker). With a guard,
 * only while the row is still at that step under the pass's claim: a pass that outlived its claim never pulls a step another server already moved on back to
 * a few minutes from now, nor leaves its reason on it. False when it moved on: nothing written.
 */
async function waitForLinkedIn(
  enrollmentId: string, retryAt: string, since: string, step: number, pausedMs = 0, reason = '', guard?: EnrollmentPassGuard,
): Promise<boolean> {
  return updateEnrollment({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: 'SET nextSendAt = :next, linkedInWaitSince = :since, linkedInWaitStep = :step, linkedInWaitPausedMs = :paused, linkedInWaitReason = :why'
      // A wait is not a failed check: every streak of failed reads ends, the profile's (ENG-3401) too. Either this pass checked the profile and it could be
      // read, or (a message held on this pass) nothing could be sent, so no check was made: the 72-hour stop counts only an unbroken run of failed checks, and
      // ending it here only ever puts that stop later (a send still needs a check that passes on its own pass).
      + ` REMOVE claimedAt, mailDeferredSince, mailDeferredAt, linkedInDeferredSince, linkedInDeferredAt, profileCheckDeferredSince, profileCheckDeferredAt, heldReason, heldAt, ${HOLD_EXTRAS}`,
    ExpressionAttributeValues: { ':next': retryAt, ':since': since, ':step': step, ':paused': pausedMs, ':why': reason },
  }, 'its LinkedIn wait', guard);
}

/**
 * The whole list is written from the pass's copy. With a guard, only while the row is where the pass judged it. `basedOn` (ENG-3261): how many notes the
 * list was built on; the write lands only while the row still has exactly that many, so it never drops a note another server added since (notes are only
 * ever added). False when either does not hold: nothing written (the caller reads the row again and decides anew).
 */
async function setEnrollmentStepNotes(enrollmentId: string, stepNotes: SequenceStepNote[], guard?: EnrollmentPassGuard, basedOn?: number): Promise<boolean> {
  return updateEnrollment({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: 'SET stepNotes = :notes',
    ExpressionAttributeValues: { ':notes': stepNotes },
  }, 'its step note', guard, basedOn === undefined ? undefined : {
    condition: basedOn === 0 ? 'attribute_not_exists(stepNotes) OR size(stepNotes) = :gNotesBase' : 'size(stepNotes) = :gNotesBase',
    values: { ':gNotesBase': basedOn },
  });
}

async function advanceEnrollment(
  enrollmentId: string,
  nextStep: number,
  nextSendAt: string,
  channel: SequenceChannel = 'email',
  /**
   * False when the step was SKIPPED because the lead could not receive it. Stamping a
   * sent-timestamp for a message that was never sent is a false record — the worker
   * advances past undeliverable steps now, so this is reachable.
   */
  delivered: boolean = true,
  /** Written in the same update that advances the step, so a sent step never lacks its ids. */
  emailSend?: SequenceEmailSend,
  /** ENG-3261: only while the row is still where the pass judged it (see EnrollmentPassGuard). When it moved on, nothing is written. */
  guard?: EnrollmentPassGuard,
  /** Send window: the next step's due time was moved to the window's opening (see SequenceEnrollment.windowWait). */
  windowWait?: SequenceEnrollment['windowWait'],
): Promise<boolean> {
  const sentField = channel === 'linkedin' ? 'lastLinkedInSentAt' : 'lastEmailSentAt';
  const recordSend = delivered && emailSend;
  const ww = windowWait ? ', windowWait = :ww' : '';
  return updateEnrollment({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: delivered
      ? `SET currentStep = :step, nextSendAt = :next${ww}, ${sentField} = :sent${recordSend ? ', emailSends = list_append(if_not_exists(emailSends, :none), :send)' : ''} REMOVE claimedAt, mailDeferredSince, mailDeferredAt, heldReason, heldAt, ${HOLD_EXTRAS}, profileCheckDeferredSince, profileCheckDeferredAt, linkedInWaitSince, linkedInWaitStep, linkedInDeferredSince, linkedInDeferredAt, linkedInWaitReason`
      : `SET currentStep = :step, nextSendAt = :next${ww} REMOVE claimedAt, mailDeferredSince, mailDeferredAt, heldReason, heldAt, ${HOLD_EXTRAS}, profileCheckDeferredSince, profileCheckDeferredAt, linkedInWaitSince, linkedInWaitStep, linkedInDeferredSince, linkedInDeferredAt, linkedInWaitReason`,
    ExpressionAttributeValues: {
      ':step': nextStep,
      ':next': nextSendAt,
      ...(delivered ? { ':sent': now() } : {}),
      ...(recordSend ? { ':none': [], ':send': [emailSend] } : {}),
      ...(windowWait ? { ':ww': windowWait } : {}),
    },
  }, 'its move to the next step', guard);
}

/**
 * Send window removed or changed: every active enrollment of the sequence whose current step waits only for the old window or for its mailbox's pacing
 * (windowWait, for that step) is made due again: now, or the step's own due time when that is still ahead (a next step moved to the opening). The worker
 * then decides on the window the sequence has now. Each write only while the row is as read (same step, same next look, still active), so a step another
 * server sent or moved meanwhile is left alone. A step due for any other reason (its delay) is never touched. Returns how many were let go.
 */
async function releaseSendWindowWaits(sequenceId: string, nowMs: number = Date.now()): Promise<number> {
  let released = 0;
  let start: any;
  let pages = 0;
  do {
    const page: any = await dynamodb.query({
      TableName: ENROLLMENTS_TABLE,
      IndexName: 'sequenceId-status-index',
      KeyConditionExpression: 'sequenceId = :sid AND #s = :active',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':sid': sequenceId, ':active': 'active' },
      ...(start ? { ExclusiveStartKey: start } : {}),
    }).promise();
    pages++;
    for (const row of (page.Items ?? []) as SequenceEnrollment[]) {
      const wait = row.windowWait;
      if (String(row.enrollmentId ?? '').startsWith('claim#') || !wait || wait.step !== row.currentStep) continue;
      const next = Date.parse(row.nextSendAt);
      const due = Date.parse(wait.dueAt);
      if (!Number.isFinite(next) || !Number.isFinite(due) || next <= nowMs) continue; // due already: the worker takes it on its next pass
      const at = Math.max(due, nowMs);
      if (at >= next) continue;
      try {
        await dynamodb.update({
          TableName: ENROLLMENTS_TABLE,
          Key: { enrollmentId: row.enrollmentId },
          UpdateExpression: 'SET nextSendAt = :at REMOVE windowWait',
          ConditionExpression: '#s = :active AND currentStep = :step AND nextSendAt = :was',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':at': new Date(at).toISOString(), ':active': 'active', ':step': row.currentStep, ':was': row.nextSendAt },
        }).promise();
        released++;
      } catch (err: any) {
        if (err?.code !== 'ConditionalCheckFailedException') throw err;
      }
    }
    start = page.LastEvaluatedKey;
  } while (start && pages < 1000);
  return released;
}

async function completeEnrollment(
  enrollmentId: string,
  exitReason: ExitReason,
  finalStatus: EnrollmentStatus = 'completed',
  channel: SequenceChannel = 'email',
  /** See advanceEnrollment: false when the final step was skipped, not sent. */
  delivered: boolean = true,
  /** ENG-3401: written as `exitNote` only when given (every other exit writes exactly what it did before). */
  exitNote?: string,
  /** ENG-3261: see advanceEnrollment. */
  guard?: EnrollmentPassGuard,
  /** ENG-3401 (B2): why it ended, beyond the reason, written as `exitCause`; an exit without one REMOVEs any earlier cause (it is no longer why the row ended). */
  exitCause?: ExitCause,
): Promise<boolean> {
  return updateEnrollment({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    ...completionWrite(exitReason, finalStatus, channel, delivered, exitNote, exitCause),
  }, 'its completion', guard);
}

/** The expression and values of an exit (completeEnrollment, and the owner's End, which adds its own condition). */
function completionWrite(
  exitReason: ExitReason, finalStatus: EnrollmentStatus, channel: SequenceChannel, delivered: boolean, exitNote?: string, exitCause?: ExitCause,
): { UpdateExpression: string; ExpressionAttributeNames: Record<string, string>; ExpressionAttributeValues: Record<string, unknown> } {
  const sentField = channel === 'linkedin' ? 'lastLinkedInSentAt' : 'lastEmailSentAt';
  const note = exitNote ? ', exitNote = :note' : '';
  const cause = exitCause ? ', exitCause = :cause' : '';
  const dropCause = exitCause ? '' : ', exitCause';
  return {
    UpdateExpression: delivered
      ? `SET #s = :status, exitReason = :reason, completedAt = :ts, ${sentField} = :sent${note}${cause} REMOVE claimedAt, heldReason, heldAt, ${HOLD_EXTRAS}, linkedInWaitReason${dropCause}`
      : `SET #s = :status, exitReason = :reason, completedAt = :ts${note}${cause} REMOVE claimedAt, heldReason, heldAt, ${HOLD_EXTRAS}, linkedInWaitReason${dropCause}`,
    ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: {
      ':status': finalStatus,
      ':reason': exitReason,
      ':ts': now(),
      ...(delivered ? { ':sent': now() } : {}),
      ...(exitNote ? { ':note': exitNote } : {}),
      ...(exitCause ? { ':cause': exitCause } : {}),
    },
  };
}

/**
 * ENG-3261: the send record of a step that went out (or may have) on an enrollment that ended while it was sent (a reply, an unsubscribe, a manual exit), so
 * its move on or completion was refused: the sent time of its channel and, for an email, its send ids, as the move would have written them. Only while the
 * row is still at that step; the status, exit reason, step and claim stay as the exit wrote them. False when the row is at another step (another server sent
 * and recorded the step there) or is gone: nothing written.
 */
async function recordStepSent(enrollmentId: string, step: number, channel: SequenceChannel = 'email', emailSend?: SequenceEmailSend): Promise<boolean> {
  const sentField = channel === 'linkedin' ? 'lastLinkedInSentAt' : 'lastEmailSentAt';
  return updateEnrollment({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: `SET ${sentField} = :sent${emailSend ? ', emailSends = list_append(if_not_exists(emailSends, :none), :send)' : ''}`,
    ExpressionAttributeValues: { ':sent': now(), ...(emailSend ? { ':none': [], ':send': [emailSend] } : {}) },
  }, 'the record of its step that was sent', undefined, { condition: 'currentStep = :gSentStep', values: { ':gSentStep': step } });
}

/**
 * Conditionally claim an enrollment before sending its step. Self-heals like
 * db.ts's claimAction: a claim older than staleThresholdMs is reclaimable, so
 * a worker that crashed mid-send doesn't strand the enrollment forever.
 */
async function claimEnrollment(
  enrollmentId: string,
  instanceId: string,
  staleThresholdMs: number = 10 * 60 * 1000,
  /**
   * ENG-3261: the step the caller's copy of the enrollment is at. The claim is taken only while the row is still at that step and still due: a copy read
   * before another server sent the step and let go of its claim (or moved the step on to a later time) is not acted on, so the step is never sent twice.
   */
  atStep?: number,
  /** ENG-3261: the claim's time, made by the caller: the pass keeps it as its claim (see EnrollmentPassGuard). Now when not given. */
  claimAt: string = now(),
): Promise<boolean> {
  const staleThreshold = new Date(Date.now() - staleThresholdMs).toISOString();
  const at = claimAt;
  try {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId },
      UpdateExpression: 'SET claimedAt = :now, claimedBy = :instanceId',
      ConditionExpression: atStep === undefined
        ? 'attribute_not_exists(claimedAt) OR claimedAt <= :staleThreshold'
        : '(attribute_not_exists(claimedAt) OR claimedAt <= :staleThreshold) AND currentStep = :atStep AND nextSendAt <= :now',
      ExpressionAttributeValues: {
        ':now': at,
        ':instanceId': instanceId,
        ':staleThreshold': staleThreshold,
        ...(atStep === undefined ? {} : { ':atStep': atStep }),
      },
    }).promise();
    return true;
  } catch (error: any) {
    if (error.code === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

/**
 * ENG-3261: the last check before a send. The pass's claim is renewed (claimedAt set to `renewAt`) only while the row is still where the pass judged it:
 * active, at its step and under its claim (the guard). One write both checks and extends: once it lands, no other server can take the claim for the next
 * stale window, so the send that follows is this pass's alone; a pass that outlived its claim (another server took it, or sent the step and moved on) is
 * refused and must send nothing. False when refused: nothing written.
 */
async function renewEnrollmentClaim(enrollmentId: string, guard: EnrollmentPassGuard, renewAt: string): Promise<boolean> {
  return updateEnrollment({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: 'SET claimedAt = :renewAt',
    ExpressionAttributeValues: { ':renewAt': renewAt },
  }, 'its claim renewal before the send', guard);
}

/** Best-effort claim release (e.g. after a generic processing error) so the
 * enrollment can be retried on the very next tick instead of waiting out the
 * stale-claim window. Never throws — the stale threshold self-heals anyway.
 * ENG-3261: with a guard, only the pass's own claim is released: a pass that outlived its claim never removes the claim of the server working the step
 * now (a third one could then take the step and send it again). Refused, nothing is written: the claim there is someone else's, or none is left. */
async function releaseEnrollmentClaim(
  enrollmentId: string,
  guard?: EnrollmentPassGuard,
  /**
   * B1-M: whether the pass's reply checks completed before the error. Only then is the mailbox known to be readable: its streak and any hold end. An error
   * before them (the lead could not be read, say) releases the claim alone: the hold, its reason and its clock (holdStartedAt) stay as they are.
   */
  afterReplyChecks = true,
): Promise<void> {
  try {
    await updateEnrollment({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId },
      // A pass that got as far as an error other than an unreadable mailbox read it: that streak is over; the step is no longer held for its sender either.
      UpdateExpression: afterReplyChecks ? `REMOVE claimedAt, mailDeferredSince, mailDeferredAt, heldReason, heldAt, ${HOLD_EXTRAS}` : 'REMOVE claimedAt',
    }, 'its claim release', guard);
  } catch (error) {
    console.error(`[dripSequenceDb] Failed to release claim for enrollment ${enrollmentId}:`, error);
  }
}

async function exitEnrollment(
  enrollmentId: string,
  exitReason: ExitReason,
  /** ENG-3401: the customer-facing sentence, stored as `exitNote`. */
  exitNote?: string,
  /** ENG-3261: see advanceEnrollment. False when the row moved on: nothing written. */
  guard?: EnrollmentPassGuard,
  /** ENG-3401 (B2): see completeEnrollment. */
  exitCause?: ExitCause,
): Promise<boolean> {
  const finalStatus = exitStatusFor(exitReason);
  // delivered=false. An exit sends NOTHING — unsubscribe, conversion, engagement exit,
  // archived sequence, condition-not-met — so stamping a sent-timestamp records a message
  // that never existed. This is the highest-volume caller of completeEnrollment and the
  // `delivered` flag was added without reaching it.
  return completeEnrollment(enrollmentId, exitReason, finalStatus, 'email', false, exitNote, guard, exitCause);
}

const exitStatusFor = (exitReason: ExitReason): EnrollmentStatus => (exitReason === 'unsubscribed' || exitReason === 'bounced' ? exitReason : 'exited');

/** ENG-3401 (B2): what the owner's End came to (endEnrollmentByOwner). */
export type OwnerEndResult =
  | { outcome: 'ended'; cause: boolean }
  | { outcome: 'not_found' }
  | { outcome: 'already_ended'; enrollment: SequenceEnrollment };

/**
 * ENG-3401 (B2): the owner ends one lead's sequence (DELETE .../enrollments/:id). One conditional write each time, never an unconditional one: the row must
 * exist, belong to `sequenceId` and still be active, so an unknown id creates nothing, another sequence's row is not touched, and a row that already ended
 * (replied, unsubscribed, bounced, completed, or ended a moment ago by another End) keeps its exit. A row read as held (any heldReason) is ended with
 * `exitCause owner_ended_held` only while that same hold is still in force (`heldReason = :readReason`); when only that condition failed (the hold ended or
 * changed in between) the row is read again and the exit written for what it is now (at most three writes; the last never carries a cause).
 * `read`: the row as the caller read it (consistently).
 */
async function endEnrollmentByOwner(sequenceId: string, read: SequenceEnrollment, who: { actor: ExitActor; by?: string }): Promise<OwnerEndResult> {
  let row: SequenceEnrollment = read;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const heldReason = attempt < 3 && typeof row.heldReason === 'string' && row.heldReason ? row.heldReason : undefined;
    const cause: ExitCause | undefined = heldReason ? { cause: 'owner_ended_held', at: now(), actor: who.actor, ...(who.by ? { by: who.by } : {}) } : undefined;
    const write = completionWrite('manual', 'exited', 'email', false, undefined, cause);
    try {
      await dynamodb.update({
        TableName: ENROLLMENTS_TABLE,
        Key: { enrollmentId: row.enrollmentId },
        ...write,
        ConditionExpression: `attribute_exists(enrollmentId) AND sequenceId = :sid AND #s = :active${heldReason ? ' AND heldReason = :readReason' : ''}`,
        ExpressionAttributeValues: { ...write.ExpressionAttributeValues, ':sid': sequenceId, ':active': 'active', ...(heldReason ? { ':readReason': heldReason } : {}) },
      }).promise();
      return { outcome: 'ended', cause: !!cause };
    } catch (err: any) {
      if (!conditionFailed(err)) throw err;
    }
    const now_ = await getEnrollment(row.enrollmentId, { consistentRead: true });
    if (!now_ || now_.sequenceId !== sequenceId || String(now_.enrollmentId ?? '').startsWith('claim#')) return { outcome: 'not_found' };
    if (now_.status !== 'active') return { outcome: 'already_ended', enrollment: now_ };
    row = now_; // still active: only the hold changed (or ended) in between
  }
  // Three refusals of a row that stays active: it keeps changing under us. Nothing was written; the caller answers with a failure to retry.
  throw new Error(`enrollment ${read.enrollmentId} kept changing while it was being ended`);
}

/** ENG-3401 (B2): what an owner's Continue came to (excuseSend). */
export type ExcuseResult = 'written' | 'changed';

/**
 * ENG-3401 (B2): the owner continues past the one email a message hold is about (Continue on a held lead). Written only while the row is active and its hold
 * is exactly the one the owner saw (`expect`: heldReason, heldDetail) about that send, and not continued already (`heldSend.excusedAt`): one entry per
 * notice (bounce_unclassified) or one for the send (thread_missing) is appended to `excusedSends`, `heldSend.excusedAt` is set, and the lead is looked at
 * again now. The hold itself stays until that look: it reads past the excused email, then sends or holds again for something else. 'changed': nothing written.
 */
async function excuseSend(
  enrollmentId: string, send: { sendKey: string; noticeIds?: string[] }, by: string, expect: { heldReason: string; heldDetail: string },
): Promise<ExcuseResult> {
  const at = now();
  const entries: ExcusedSend[] = send.noticeIds?.length
    ? send.noticeIds.map((noticeId) => ({ sendKey: send.sendKey, noticeId, by, at }))
    : [{ sendKey: send.sendKey, by, at }];
  try {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId },
      UpdateExpression: 'SET excusedSends = list_append(if_not_exists(excusedSends, :none), :entries), heldSend.excusedAt = :at, nextSendAt = :at',
      ConditionExpression: 'attribute_exists(enrollmentId) AND #s = :active AND heldReason = :why AND heldDetail = :detail AND heldSend.sendKey = :key AND attribute_not_exists(heldSend.excusedAt)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':none': [], ':entries': entries, ':at': at, ':active': 'active', ':why': expect.heldReason, ':detail': expect.heldDetail, ':key': send.sendKey },
    }).promise();
    return 'written';
  } catch (err: any) {
    if (conditionFailed(err)) return 'changed';
    throw err;
  }
}

/**
 * ENG-3401 (B2): a held lead whose hold has no `heldSend` yet (held before B2): looked at again now, only while that same hold is in force, so the next look
 * records which email it is about. Never throws.
 */
async function lookAtHeldNow(enrollmentId: string, expect: { heldReason: string; heldDetail: string }): Promise<void> {
  try {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId },
      UpdateExpression: 'SET nextSendAt = :at',
      ConditionExpression: 'attribute_exists(enrollmentId) AND #s = :active AND heldReason = :why AND heldDetail = :detail',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':at': now(), ':active': 'active', ':why': expect.heldReason, ':detail': expect.heldDetail },
    }).promise();
  } catch (err: any) {
    if (!conditionFailed(err)) console.error(`[dripSequenceDb] Could not look at held enrollment ${enrollmentId} again now:`, err?.name);
  }
}

/** ENG-3401 (B2): the problems noted on each of a user's sequences (only `sequenceId` and `mailboxHolds`), paging to the end, for the reconnect hook. */
async function listMailboxHoldsForUser(userId: string): Promise<Array<Pick<DripSequence, 'sequenceId' | 'mailboxHolds'>>> {
  const items: Array<Pick<DripSequence, 'sequenceId' | 'mailboxHolds'>> = [];
  let start: any;
  do {
    const page: any = await dynamodb.query({
      TableName: SEQUENCES_TABLE,
      IndexName: 'userId-createdAt-index',
      KeyConditionExpression: 'userId = :uid',
      ProjectionExpression: 'sequenceId, mailboxHolds',
      ExpressionAttributeValues: { ':uid': userId },
      ...(start ? { ExclusiveStartKey: start } : {}),
    }).promise();
    items.push(...((page.Items ?? []) as DripSequence[]).map((s) => ({ sequenceId: s.sequenceId, mailboxHolds: s.mailboxHolds })));
    start = page.LastEvaluatedKey;
  } while (start);
  return items;
}

/**
 * ENG-3401 (B2): the user's active enrollments held for `heldReason` on exactly this account (`heldAccount` provider and accountId), through
 * userId-nextSendAt-index (projects ALL), paging to the end. The account is matched here too, whatever the filter did.
 */
async function listHeldEnrollmentsForAccount(userId: string, heldReason: string, provider: string, accountId: string): Promise<SequenceEnrollment[]> {
  const items: SequenceEnrollment[] = [];
  let start: any;
  do {
    const page: any = await dynamodb.query({
      TableName: ENROLLMENTS_TABLE,
      IndexName: 'userId-nextSendAt-index',
      KeyConditionExpression: 'userId = :uid',
      FilterExpression: '#s = :active AND heldReason = :why AND heldAccount.provider = :p AND heldAccount.accountId = :a',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':uid': userId, ':active': 'active', ':why': heldReason, ':p': provider, ':a': accountId },
      ...(start ? { ExclusiveStartKey: start } : {}),
    }).promise();
    items.push(...((page.Items ?? []) as SequenceEnrollment[]).filter((r) =>
      r.userId === userId && r.status === 'active' && r.heldReason === heldReason && r.heldAccount?.provider === provider && r.heldAccount?.accountId === accountId));
    start = page.LastEvaluatedKey;
  } while (start);
  return items;
}

/** ENG-3401 (B2): a lead held for this reason on this account is looked at again now (the reconnect hook). Only while that hold is still in force; false otherwise. */
async function wakeHeldEnrollment(enrollmentId: string, heldReason: string, provider: string, accountId: string): Promise<boolean> {
  try {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId },
      UpdateExpression: 'SET nextSendAt = :at',
      ConditionExpression: 'attribute_exists(enrollmentId) AND #s = :active AND heldReason = :why AND heldAccount.provider = :p AND heldAccount.accountId = :a',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':at': now(), ':active': 'active', ':why': heldReason, ':p': provider, ':a': accountId },
    }).promise();
    return true;
  } catch (err: any) {
    if (conditionFailed(err)) return false;
    throw err;
  }
}

async function getEnrollmentStats(sequenceId: string): Promise<{
  active: number;
  completed: number;
  exited: number;
  unsubscribed: number;
  bounced: number;
  total: number;
}> {
  const all = await listEnrollmentsForSequence(sequenceId);
  const counts = { active: 0, completed: 0, exited: 0, unsubscribed: 0, bounced: 0, total: all.length };
  for (const e of all) {
    if (e.status in counts) (counts as any)[e.status]++;
  }
  return counts;
}

/**
 * Store the Unipile provider_id on an enrollment once it is first resolved
 * (on connection invite send or first LinkedIn message send).
 */
async function setEnrollmentLinkedInProviderId(enrollmentId: string, linkedInProviderId: string): Promise<void> {
  await dynamodb.update({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: 'SET linkedInProviderId = :pid',
    ExpressionAttributeValues: { ':pid': linkedInProviderId },
  }).promise();
}

/** ENG-3261: the request step found the profile at `url` is someone else's (see `linkedInNotThisPerson`). */
async function setLinkedInNotThisPerson(enrollmentId: string, url: string): Promise<void> {
  await dynamodb.update({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: 'SET linkedInNotThisPerson = :u',
    ExpressionAttributeValues: { ':u': url },
  }).promise();
}

/** ENG-3261: LinkedIn refused this message as written (see `linkedInMessageFault`). */
async function setLinkedInMessageFault(enrollmentId: string, fault: { step: number; of: string; code: string }): Promise<void> {
  await dynamodb.update({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: 'SET linkedInMessageFault = :f',
    ExpressionAttributeValues: { ':f': fault },
  }).promise();
}

/** ENG-3261: remember who wrote to the lead on LinkedIn, so a reply is looked up there. */
async function setEnrollmentLinkedInSender(
  enrollmentId: string,
  sender: { accountId: string; providerId?: string; senderMemberId: string | null },
): Promise<void> {
  // A member id that could not be looked up (null) leaves the stored one as it is when the account is the same (a failed lookup is not news that it
  // changed), and removes it when the account is another one (never the member of an earlier account).
  const fields = { linkedInAccountId: sender.accountId, linkedInProviderId: sender.providerId, linkedInSenderMemberId: sender.senderMemberId, linkedInWatchFrom: now() };
  const set = Object.entries(fields).filter(([, v]) => v);
  const params = {
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: `SET ${set.map(([k]) => `${k} = :${k}`).join(', ')}`,
    ExpressionAttributeValues: Object.fromEntries(set.map(([k, v]) => [`:${k}`, v])),
  };
  if (sender.senderMemberId) {
    await dynamodb.update(params).promise();
    return;
  }
  try {
    await dynamodb.update({ ...params, ConditionExpression: 'linkedInAccountId = :linkedInAccountId' }).promise();
  } catch (error: any) {
    if (error?.code !== 'ConditionalCheckFailedException') throw error;
    await dynamodb.update({ ...params, UpdateExpression: `${params.UpdateExpression} REMOVE linkedInSenderMemberId` }).promise();
  }
}

// ENG-3261: one row per person invited from a sequence, kept for good: by the owner and the address of the person's profile, and by the LinkedIn member who
// sends and the person's LinkedIn id (the same person behind two addresses, or one LinkedIn account shared by two owners). Like `claimKey` above they have none
// of the index attributes and no status, so no query or scan of this table returns them. The parts are hashed: an address is the person's, and has no length limit.
const hashed = (...parts: string[]): string => createHash('sha256').update(parts.join('\n')).digest('hex');
export const linkedInInviteClaimKey = {
  byProfile: (userId: string, profileUrl: string): string => `claim#invite#${userId}#${hashed(profileUrl.trim().toLowerCase())}`,
  byMember: (senderMemberId: string, providerId: string): string => `claim#invite-member#${hashed(senderMemberId, providerId)}`,
};

async function getLinkedInInviteClaim(key: string): Promise<LinkedInInviteClaim | null> {
  const result = await dynamodb.get({ TableName: ENROLLMENTS_TABLE, Key: { enrollmentId: key }, ConsistentRead: true }).promise();
  return (result.Item as LinkedInInviteClaim | undefined) ?? null;
}

/** Null when the claim is ours (also when our write went through but its answer was lost); otherwise the claim that was there first. */
async function claimLinkedInInvite(key: string, claim: LinkedInInviteClaim): Promise<LinkedInInviteClaim | null> {
  // A claim read back as void (marked so between our write and the read) held no request: the write is tried once more, never taken for a request.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await dynamodb.put({
        TableName: ENROLLMENTS_TABLE,
        Item: { enrollmentId: key, ...claim, createdAt: now() },
        ConditionExpression: 'attribute_not_exists(enrollmentId) OR voided = :void', // a void claim held no request: taken over
        ExpressionAttributeValues: { ':void': true },
      }).promise();
      return null;
    } catch (error: any) {
      if (error?.code !== 'ConditionalCheckFailedException') throw error;
      const holder = await getLinkedInInviteClaim(key);
      if (!holder) throw new Error('the connection request claim changed while it was read');
      if (holder.token === claim.token) return null;
      if (!holder.voided) return holder;
    }
  }
  throw new Error('the connection request claim changed while it was read');
}

/** Only for a request that was not sent. Removes nothing but the claim written with this token. */
async function releaseLinkedInInviteClaim(key: string, token: string): Promise<void> {
  try {
    await dynamodb.delete({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId: key },
      ConditionExpression: '#t = :t',
      ExpressionAttributeNames: { '#t': 'token' },
      ExpressionAttributeValues: { ':t': token },
    }).promise();
  } catch (error: any) {
    if (error?.code !== 'ConditionalCheckFailedException') throw error; // not ours, or not there
  }
}

/** After a clear refusal, when the claim could not be removed: it held no request. Only the claim written with this token. */
async function voidLinkedInInviteClaim(key: string, token: string): Promise<void> {
  try {
    await dynamodb.update({
      TableName: ENROLLMENTS_TABLE,
      Key: { enrollmentId: key },
      UpdateExpression: 'SET voided = :void',
      ConditionExpression: '#t = :t',
      ExpressionAttributeNames: { '#t': 'token' },
      ExpressionAttributeValues: { ':t': token, ':void': true },
    }).promise();
  } catch (error: any) {
    if (error?.code !== 'ConditionalCheckFailedException') throw error; // not ours, or not there
  }
}

/** ENG-3261, the activation question: how many active enrollments the step at `step` is still ahead of. Every page. */
async function countActiveEnrollmentsUpToStep(sequenceId: string, step: number): Promise<number> {
  let count = 0;
  let start: any;
  do {
    const page = await dynamodb.query({
      TableName: ENROLLMENTS_TABLE,
      IndexName: 'sequenceId-status-index',
      KeyConditionExpression: 'sequenceId = :sid AND #s = :active',
      FilterExpression: 'attribute_not_exists(currentStep) OR currentStep <= :step',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':sid': sequenceId, ':active': 'active', ':step': step },
      Select: 'COUNT',
      ExclusiveStartKey: start,
    }).promise();
    count += page.Count ?? 0;
    start = page.LastEvaluatedKey;
  } while (start);
  return count;
}

/**
 * ENG-3261, the reply watch: every sequence with a connection-request step that stops at a LinkedIn reply, whatever its status (a reply can come after it was
 * paused or ended), but not one archived before `from`.
 */
async function getSequencesThatInvite(from: string): Promise<DripSequence[]> {
  const found: DripSequence[] = [];
  let start: any;
  do {
    const page = await dynamodb.scan({
      TableName: SEQUENCES_TABLE,
      FilterExpression: 'exitConditions.onLinkedInReply = :true AND (#s <> :archived OR updatedAt >= :from)',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':true': true, ':archived': 'archived', ':from': from },
      ExclusiveStartKey: start,
    }).promise();
    found.push(...((page.Items ?? []) as DripSequence[]).filter((s) => hasInviteStep(s.steps)));
    start = page.LastEvaluatedKey;
  } while (start);
  return found;
}

/** ENG-3261, the reply watch: the enrollments of a sequence that wrote to somebody on LinkedIn since `from` and have not had their reply dealt with. Every page. */
async function listWatchedLinkedInEnrollments(sequenceId: string, from: string): Promise<SequenceEnrollment[]> {
  const found: SequenceEnrollment[] = [];
  let start: any;
  do {
    const page = await dynamodb.query({
      TableName: ENROLLMENTS_TABLE,
      IndexName: 'sequenceId-status-index',
      KeyConditionExpression: 'sequenceId = :sid',
      FilterExpression: 'attribute_exists(linkedInAccountId) AND attribute_exists(linkedInProviderId) AND attribute_not_exists(linkedInReplyAt)'
        + ' AND (lastLinkedInSentAt >= :from OR linkedInWatchFrom >= :from'
        + ' OR (attribute_not_exists(lastLinkedInSentAt) AND attribute_not_exists(linkedInWatchFrom) AND enrolledAt >= :from))',
      ExpressionAttributeValues: { ':sid': sequenceId, ':from': from },
      ExclusiveStartKey: start,
    }).promise();
    found.push(...((page.Items ?? []) as SequenceEnrollment[]));
    start = page.LastEvaluatedKey;
  } while (start);
  return found;
}

const replyAlertKey = (userId: string, providerId: string): string => `claim#linkedin-reply#${userId}#${providerId}`;

/** True for the one caller that may tell this owner about a reply of this person today. */
async function claimLinkedInReplyAlert(userId: string, providerId: string): Promise<boolean> {
  try {
    await dynamodb.put({
      TableName: ENROLLMENTS_TABLE,
      Item: { enrollmentId: replyAlertKey(userId, providerId), createdAt: now() },
      ConditionExpression: 'attribute_not_exists(enrollmentId) OR createdAt < :dayAgo',
      ExpressionAttributeValues: { ':dayAgo': new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() },
    }).promise();
    return true;
  } catch (error: any) {
    if (error?.code === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

async function releaseLinkedInReplyAlert(userId: string, providerId: string): Promise<void> {
  await dynamodb.delete({ TableName: ENROLLMENTS_TABLE, Key: { enrollmentId: replyAlertKey(userId, providerId) } }).promise();
}

async function markLinkedInReply(enrollmentId: string, at: string): Promise<void> {
  await dynamodb.update({
    TableName: ENROLLMENTS_TABLE,
    Key: { enrollmentId },
    UpdateExpression: 'SET linkedInReplyAt = :at',
    ExpressionAttributeValues: { ':at': at },
  }).promise();
}

/**
 * Returns all active sequences for a user that have autoEnrollListIds containing listId.
 * Called when a new lead is added to a list to auto-enroll them.
 */
async function getSequencesByAutoEnrollList(userId: string, listId: string): Promise<DripSequence[]> {
  const all = await listSequences(userId);
  return all.filter(
    (s) =>
      s.status === 'active' &&
      Array.isArray(s.autoEnrollListIds) &&
      s.autoEnrollListIds.includes(listId),
  );
}

/** Scan for all active sequences with a specific enrollmentTrigger.type across all users. */
async function getAllSequencesByTriggerType(triggerType: EnrollmentTriggerType): Promise<DripSequence[]> {
  const result = await dynamodb.scan({
    TableName: SEQUENCES_TABLE,
    FilterExpression: '#status = :active AND enrollmentTrigger.#type = :trigger',
    ExpressionAttributeNames: { '#status': 'status', '#type': 'type' },
    ExpressionAttributeValues: { ':active': 'active', ':trigger': triggerType },
  }).promise();
  return (result.Items ?? []) as DripSequence[];
}

// ─── Error classes ────────────────────────────────────────────────────────────

export class SequenceNotFoundError extends Error {
  constructor(sequenceId: string) {
    super(`Sequence ${sequenceId} not found`);
    this.name = 'SequenceNotFoundError';
  }
}

export class SequenceConflictError extends Error {
  constructor(sequenceId: string) {
    super(`Sequence ${sequenceId} changed since it was read`);
    this.name = 'SequenceConflictError';
  }
}

export class SequenceAuthError extends Error {
  constructor(message = 'Not authorized to modify this sequence') {
    super(message);
    this.name = 'SequenceAuthError';
  }
}

// ─── Export ───────────────────────────────────────────────────────────────────

export const dripSequenceDb = {
  // Sequences
  createSequence,
  getSequence,
  listSequences,
  updateSequence,
  deleteSequence,
  getSequencesByAutoEnrollList,
  getAllSequencesByTriggerType,

  // Enrollments
  enrollLead: enrollOneLead,
  bulkEnroll,
  getEnrollment,
  getActiveEnrollment,
  getExistingEnrollment,
  listEnrollmentsForSequence,
  getDueEnrollments,
  getAllDueEnrollments,
  setEnrollmentLinkedInProviderId,
  setEnrollmentLinkedInSender,
  setLinkedInNotThisPerson,
  setLinkedInMessageFault,
  getLinkedInInviteClaim,
  claimLinkedInInvite,
  releaseLinkedInInviteClaim,
  voidLinkedInInviteClaim,
  countActiveEnrollmentsUpToStep,
  getSequencesThatInvite,
  listWatchedLinkedInEnrollments,
  claimLinkedInReplyAlert,
  releaseLinkedInReplyAlert,
  markLinkedInReply,
  snoozeEnrollment,
  noteSenderRefusal,
  claimSenderRefusalEmail,
  markSenderRefusalsTold,
  clearSenderRefusal,
  noteMailboxHold,
  clearMailboxHold,
  claimOwnerMailboxHoldEmail,
  markOwnerMailboxHoldTold,
  markMailboxHoldsTold,
  listActiveEnrollmentsForHoldCheck,
  waitForLinkedIn,
  setEnrollmentStepNotes,
  advanceEnrollment,
  releaseSendWindowWaits,
  completeEnrollment,
  exitEnrollment,
  endEnrollmentByOwner,
  excuseSend,
  lookAtHeldNow,
  listMailboxHoldsForUser,
  listHeldEnrollmentsForAccount,
  wakeHeldEnrollment,
  getEnrollmentStats,
  claimEnrollment,
  renewEnrollmentClaim,
  recordStepSent,
  releaseEnrollmentClaim,
};
