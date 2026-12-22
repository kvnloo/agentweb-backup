/**
 * Drip sequence worker — advances due enrollment steps.
 *
 * Call `processDueEnrollments()` on a regular interval (e.g. every 5 minutes)
 * from the task monitor or a separate cron.  Each invocation:
 *   1. Fetches all active enrollments whose nextSendAt <= now
 *   2. For each enrollment:
 *      a. Load the sequence definition
 *      b. Check exit conditions (lifecycle change, email engagement, unsubscribe)
 *      c. If exiting: mark exited
 *      d. Otherwise: send the email via Resend, advance to next step (or complete)
 */

import { heldSenderSetting } from './heldStepNote';
import { passGuard, PassNotHeldError, rowHoldsPass } from './dripPassGuard';
import { dripSequenceDb, DripSequence, HeldStepNote, MAILBOX_HOLD_RETELL_MS, SequenceEnrollment, SequenceEmailSend, SequenceStep, StepCondition, SequenceChannel, type EnrollmentPassGuard } from './dripSequenceDb';
import { isReachableEmail, canonicalLinkedInProfile, leadLinkedInProfile } from '../utils/leadReachability';
import { isPushedToSmartlead } from './smartleadMarkers';
import { isPushedToLemlist } from './lemlistMarkers';
import { sendAsSender, SenderDailyLimitExceededError } from './sendAsSender';
import { findProvenSpamReply } from './dripSpamReplyCheck';
import { SenderLimitUnverifiedError } from './senderUsageTracker';
import { SenderAddressNotAllowedError, SENDER_CHECK_UNAVAILABLE_CODE } from './senderAddressPolicy';
import { escapeHtml } from './dripSequenceMergeFields';
import { assertOutreachNotPaused, OutreachPausedError } from './outreachPause';
import { linkedInOutreachService } from './linkedInOutreachService';
import { crmDb, userDb } from './db';
import { emailEventsDb } from './emailEventsDb';
import { isDoNotContact } from '../utils/leadContactStatus';
import { substituteVariables, injectUnsubscribeUrl, rewriteS3ImageUrls, normalizeYoutubeUrls, unsupportedVariablesInStep } from '../utils/emailVariables';
import { getMailingAddress } from './mailingAddress';
import { planFollowUp } from './sequenceFollowUpThread';
import { listUnsubscribeHeaders, signOneClickUnsubscribeUrl, signUnsubscribeUrl } from '../utils/unsubscribeUrl';
import { loadSenderConfig as loadCrmSenderConfig } from './crmSenderService';
import { CrmSender } from './crmSenderTypes';
import { settingsService } from './settingsService';
import { v4 as uuidv4 } from 'uuid';
import { createHash } from 'crypto';
import { isSuspectedMachineEngagement, parseResendTimestamp } from './machineEngagement';
import { exitCauseOfTrigger, replyExitCause, selectEngagementExitTrigger } from './dripEngagementExit';
import { checkNativeMailbox, NativeMailCheckDeferredError, type DeferredFailure, type NativeMailVerdict } from './dripNativeMailCheck';
import { ACCOUNT_CLASSES, BUSY_COUNT_MAX, backsOffAsBusy, heldReasonFor, mailboxHoldKey, mailboxHoldKeyOf, retryAfterMs, type HeldAccount, type MailFailureCls, type MailFailureProvider } from './mailFailureClass';
import { FALLBACK_MAILBOX_LABEL, LINKEDIN_LABEL, labelFromAccountRecord, mailboxHoldEmail, mailboxLabel, type MailboxHoldToTell } from './mailboxHoldWording';
import { findLinkedInReply, LinkedInReplyUnreadableError } from './dripLinkedInReply';
import { accountMemberId, startLinkedInPass } from './dripLinkedInReads';
import { heldAsWritten, holdIfBackingOff, LIMIT_USED_UP, LINKEDIN_SEND_TIMEOUT_MS, LINKEDIN_STEP_MAX_WAIT_MS, linkedInIdFromProfile, LinkedInMessageMaybeSent, LinkedInMessagePassOver, LinkedInStepWaitError, linkedInMessageRefusal, linkedInMessageTarget, NOT_CONNECTED, refusedAsWritten, sendLinkedInInviteStep, type LinkedInStepOutcome } from './dripLinkedInInvite';
import { hasInviteStep, isInviteStep } from '../utils/linkedInStep';
import { suppressBouncedAddress } from './bounceSuppression';
import { isEnrollmentStopped, type StopRow } from './outreachStop';
import { emailTrust, type EmailTrust } from './emailTrust';
import { leadAddressVerdicts } from './contactGuard';
import { OUTREACH_GATE_FROM_MS } from './outreachGateConfig';
import { withoutAddresses } from '../utils/withoutAddresses';
import { effectiveSendWindow, sendWindowDecision, windowDay, windowLengthMs, type SequenceSendWindow } from './dripSendWindowSetting';
import { claimSendSlot, pacingGapMs, pacingStore, pacingTarget, peekSendSlot, WORKER_TICK_MS } from './dripSendPacing';

// Identifies this process for the claimedBy field — mirrors
// socialEngagementExecutor.ts's INSTANCE_ID, used for log correlation only.
const INSTANCE_ID = uuidv4();

const PINNED_ACCOUNT_SNOOZE_MS = 30 * 60 * 1000;
/** ENG-3401: spread over this much more, so the enrollments of one held step do not all come back in the same tick. */
const HELD_SENDER_JITTER_MS = 5 * 60 * 1000;
/** ENG-3401: back-off when a mailbox's daily limit could not be checked (see the catch below). */
const SENDER_LIMIT_UNVERIFIED_SNOOZE_MS = 30 * 60 * 1000;
const NATIVE_MAIL_CHECK_SNOOZE_MS = 30 * 60 * 1000;
/**
 * ENG-3401: a lead whose LinkedIn profile has not been checkable for replies this long ends (ProfileNotCheckable, reply_check_unavailable, with a note): the
 * one declared exception, as the profile may be gone for good. B1-M: nothing else ends by time; a mailbox, a LinkedIn conversation or our reply record that
 * cannot be read holds the lead, visibly, for as long as it lasts.
 */
const NATIVE_MAIL_CHECK_GIVE_UP_MS = 72 * 60 * 60 * 1000;
/**
 * ENG-3401: shown to the customer on an enrollment that ended because its lead's LinkedIn profile could not be checked for replies (exit reason reply_check_unavailable).
 * True whether or not earlier steps of the sequence went out (only what came after is not sent), and the portal's own sentence for this reason with the cause added.
 * It does not offer enrolling them again: an exited enrollment keeps the lead out of this sequence (getExistingEnrollment ignores only completed_no_sends).
 */
export const REPLY_CHECK_UNAVAILABLE_NOTE = 'Stopped: for three days in a row this person\'s LinkedIn profile could not be checked for replies to your earlier outreach (too many contacts share it, or its address is too long), so nothing more was sent from this sequence.';
/** See the profile check below: two unreadable checks further apart than this are not one streak. */
const NATIVE_MAIL_CHECK_STREAK_GAP_MS = 6 * 60 * 60 * 1000;

/** B1-M: a pass's record of the leads it held because something could not be read, for the owner email and the ops alert after (or during) the pass. */
interface MailboxHoldPass {
  /**
   * `sequenceId|key` → the problem, noted on the sequence once per pass: since when the longest-held lead held for it in this pass has been held, and whether a
   * disconnection is sure (a typed error or status, or the words a second time in a row) and so told at once.
   */
  noted: Map<string, { sequenceId: string; ownerId: string; key: string; since: number; label: string; sure: boolean }>;
  /** `sequenceId|key` of problems cleared by a good read in this pass (once each). */
  cleared: Set<string>;
  /** Whether this pass alerted ops about our reply record. */
  opsAlerted: boolean;
  /** The mailbox address of a connected account, looked up once per pass (`userId|provider|accountId`). */
  labels: Map<string, Promise<string>>;
  /** The ops alert, when this pass started one (awaited, bounded, at the end of the pass). */
  opsAlert?: Promise<void>;
  /** Enrollments whose reply checks (mailbox, LinkedIn conversation, our reply record) all completed in this pass: an error after them ends a hold. */
  repliesChecked: Set<string>;
}
const newMailboxHoldPass = (): MailboxHoldPass => ({ noted: new Map(), cleared: new Set(), opsAlerted: false, labels: new Map(), repliesChecked: new Set() });
/**
 * B1-M: ops are alerted only when a lead held for our reply record has been held for it this long, that is it failed again on its next look (30 minutes later).
 * A single blip (one 1.5 s stop-store timeout with one retry fails every lead of that pass together) alerts nobody: none of those leads was held for it before.
 */
const REPLY_RECORD_ALERT_AFTER_MS = 30 * 60 * 1000;
/** B1-M: how many leads were held for our reply record since the process started (in the ops alert). */
let replyRecordHoldsSinceStart = 0;

const OUTREACH_HOLD_SNOOZE_MS = 6 * 60 * 60 * 1000;
const OUTREACH_HOLD_JITTER_MS = 2 * 60 * 60 * 1000;
/** A hold that has gone on for this long since enrolment is looked at less often (daily), not ended: ending it would bar the lead from the sequence for good. */
const OUTREACH_LONG_HOLD_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const OUTREACH_LONG_HOLD_SNOOZE_MS = 24 * 60 * 60 * 1000;
// ENG-3401: an account whose outreach is paused is looked at again after this (plus jitter), so a resume takes effect within about half an hour
// without a paused account's enrollments being claimed every 5-minute tick. A pause that could not be checked is looked at again sooner.
const OUTREACH_PAUSE_SNOOZE_MS = 30 * 60 * 1000;
const OUTREACH_PAUSE_JITTER_MS = 5 * 60 * 1000;
const OUTREACH_PAUSE_UNVERIFIED_SNOOZE_MS = 10 * 60 * 1000;

let heldValidationsInFlight = 0;
const HELD_VALIDATIONS_MAX = 8;

class OutreachHeldError extends Error {
  constructor(readonly trust: string) { super(`email address is ${trust === 'risky' ? 'marked risky' : trust === 'unchecked' ? 'could not be checked against do-not-contact and email validation' : 'not validated'}`); this.name = 'OutreachHeldError'; }
}

/**
 * ENG-2529: the shared LinkedIn write gate (daily volume cap + hourly pacer) refused this step's send.
 * Not a failure of the step: the enrollment is deferred (snoozed, step NOT advanced) and retried later.
 */
export class LinkedInWriteDeferredError extends Error {
  /** `retryAfterMs`: when the gate said the room comes back (the daily window's real renewal), when it said so. */
  constructor(public readonly gate: string, public readonly reason: string, public readonly accountId: string, public readonly retryAfterMs?: number) {
    super(`LinkedIn write deferred by ${gate} on account ${accountId}: ${reason}`);
    this.name = 'LinkedInWriteDeferredError';
  }
}

/** How long to defer an enrollment whose LinkedIn send was refused by the hourly pacer. */
export const LINKEDIN_PACER_DEFER_MS = 30 * 60 * 1000;

/** Retry time for a deferred LinkedIn send: next UTC midnight for the daily cap, else a short pacer backoff. */
export function linkedInDeferRetryAt(gate: string, now: Date = new Date(), retryAfterMs?: number): string {
  if (gate === 'daily_volume') {
    // When the account's daily window renews (a rolling 24 hours, so not UTC midnight), when the gate said; else the next UTC midnight. Spread over the half
    // hour after it (ENG-3261), so the leads held by a used-up day do not all come due in the same pass.
    const jitter = Math.floor(Math.random() * 30 * 60 * 1000);
    const renews = typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? now.getTime() + retryAfterMs
      : Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    return new Date(renews + jitter).toISOString();
  }
  return new Date(now.getTime() + LINKEDIN_PACER_DEFER_MS).toISOString();
}

/**
 * ENG-3401: the step holds a merge token the renderer does not fill ({{companyName}}, {{signature}}), so sending it would
 * put the literal braces in front of the lead. The routes refuse to enrol into or activate such a sequence; this is the
 * backstop for what they cannot see: older sequences, and leads auto-enrolled when they arrive (a form, a webhook, an
 * import), whose creation is never blocked. The step is held (not sent, not advanced, not skipped) until the owner fixes it.
 */
export class UnsupportedStepVariablesError extends Error {
  constructor(public readonly stepNumber: number, public readonly tokens: string[]) {
    super(`step ${stepNumber} contains merge variables that would be sent as literal text: ${tokens.join(', ')}`);
    this.name = 'UnsupportedStepVariablesError';
  }
}

/**
 * ENG-3401: an email step names a sender that is not in the owner's sender settings (deleted after the step was saved, or the settings could not be
 * parsed). It used to go out quietly from the account's legacy default address, a mailbox nobody chose. Held until the owner fixes it.
 */
export class UnknownStepSenderError extends Error {
  constructor(public readonly stepNumber: number) {
    super(`step ${stepNumber} names a sender that is not in the sender settings`);
    this.name = 'UnknownStepSenderError';
  }
}

/** Throws UnsupportedStepVariablesError before anything is rendered or sent for a step the renderer cannot fill. */
function assertStepRenderable(step: any): void {
  const tokens = unsupportedVariablesInStep(step);
  if (tokens.length > 0) throw new UnsupportedStepVariablesError(step?.stepNumber, tokens);
}

/**
 * An email step of a sequence with a send window was due outside it (for this lead's clock). Nothing was sent, no daily slot or pacing slot was used:
 * the enrollment waits until `retryAt`, when the window next opens.
 */
export class SendWindowDeferredError extends Error {
  constructor(public readonly retryAt: string) {
    super(`outside the sequence's send window; next window opens at ${retryAt}`);
    this.name = 'SendWindowDeferredError';
  }
}

/** The mailbox's next pacing slot (dripSendPacing) is taken: another sequence email from it went out moments ago. Nothing was sent; waits until `retryAt`. */
export class SendPacedError extends Error {
  constructor(public readonly retryAt: string) {
    super(`the mailbox's next send slot frees at ${retryAt} (sends are spread over the send window)`);
    this.name = 'SendPacedError';
  }
}

/**
 * The queues of a paced mailbox (owner + pacing key), as this process hands them out: one per window day, keyed by that day's close, so leads whose
 * window days differ (another zone, another sequence's window) never push each other's queue. An enrollment told to wait for a slot gets the next
 * position after the last one given in its window day (the tail), so a backlog wakes about once each, at its turn, instead of all of it every slot; the
 * tail carries over from pass to pass, so a backlog read over several passes is not queued twice into the same slots. Never beyond its window day: what
 * does not fit in the slots left (spaced by TODAY's limit, warmup included, as the gap was computed now) waits for the next opening, spread over its
 * first quarter, and is queued again then with that day's limit. Window days that overlap in time (two zones' afternoons) hand out positions for the
 * same slots: extra wakes, never an extra send (the slot is compare-and-swap). So a raised limit, the warmup ramp, another mailbox or a removed window
 * reach a waiting backlog within a day, and no enrollment sleeps on an old pace.
 *
 * Positions are a little closer than the mean gap (QUEUE_SPACING): the slot itself moves by a random 80-120% of the gap per send, so a woken enrollment
 * is then more often a little early than late. Early, its slot is still taken: it was given its position by this process, so it waits once for the exact
 * time the slot frees (queuedSlot), instead of going to the back of the queue; a late one would leave the slot idle. Only a wake-time hint, per process
 * (another server keeps its own): the slot is still taken by compare-and-swap, so two servers handing out the same position make one of the two wait
 * again, at the back of its server's queue (the next day at worst).
 */
const QUEUE_SPACING = 0.9;
let queueTail = new Map<string, { tail: number; closesAt: number }>();
let queuedSlot = new Map<string, number>();
function queuedWaitUntil(
  enrollmentId: string, ownerUserId: string, key: string, freesAt: number, gap: number, window: SequenceSendWindow, lead: unknown,
  random: () => number = Math.random,
): string {
  const day = windowDay(window, lead, new Date(freesAt));
  // Woken at its turn (its position came in the last gap and pass), the slot before it ran a little long: it waits for the moment the slot frees, once.
  const position = queuedSlot.get(enrollmentId);
  queuedSlot.delete(enrollmentId);
  const now = Date.now();
  if (position !== undefined && position <= now && now - position <= gap + WORKER_TICK_MS && day.opensAt.getTime() === freesAt) return new Date(freesAt).toISOString();
  const closesAt = day.closesAt.getTime();
  const id = `${ownerUserId}|${key}|${closesAt}`;
  const at = Math.max(day.opensAt.getTime(), queueTail.get(id)?.tail ?? 0);
  if (at < closesAt) {
    queueTail.set(id, { tail: at + QUEUE_SPACING * gap, closesAt });
    queuedSlot.set(enrollmentId, at);
    return new Date(at).toISOString();
  }
  // Spread over the next opening's first quarter: the backlog re-queues over many passes, not in one or two.
  const opens = sendWindowDecision(window, lead, day.closesAt).nextAt.getTime();
  return new Date(opens + Math.floor(random() * (windowLengthMs(window) / 4))).toISOString();
}
/** Forgets window days that have closed, and queue positions a day old (kept that long for the one exact retry), so the maps stay small. */
function pruneSendQueue(now: number): void {
  for (const [id, q] of queueTail) if (q.closesAt <= now) queueTail.delete(id);
  for (const [id, at] of queuedSlot) if (at < now - 24 * 60 * 60 * 1000) queuedSlot.delete(id);
}
/** Tests: a fresh queue (the queue is per process and outlives a pass). */
export function resetSendQueueForTests(): void {
  queueTail = new Map();
  queuedSlot = new Map();
}

/** Spread a window opening over its first minutes (at most 10, never past a quarter of the window), so a backlog does not wake in one instant. */
const WINDOW_OPEN_JITTER_MS = 10 * 60 * 1000;
function windowRetryAt(opensAt: Date, window: SequenceSendWindow, random: () => number = Math.random): string {
  return new Date(opensAt.getTime() + Math.floor(random() * Math.min(WINDOW_OPEN_JITTER_MS, windowLengthMs(window) / 4))).toISOString();
}

/** A LinkedIn step pins an account the sequence owner no longer owns or shares. */
export class PinnedLinkedInAccountNotConnectedError extends Error {
  constructor(stepNumber: number, userId: string) {
    super(`LinkedIn step ${stepNumber} references an account that is not connected to user ${userId}`);
    this.name = 'PinnedLinkedInAccountNotConnectedError';
  }
}

/** A LinkedIn step with no pinned account, and no LinkedIn account of the owner's own that is connected. */
export class NoOwnLinkedInAccountError extends Error {
  constructor(userId: string) {
    super(`No LinkedIn account of their own is connected for user ${userId}`);
    this.name = 'NoOwnLinkedInAccountError';
  }
}

type DripPassStats = {
  processed: number;
  sent: number;
  /** Steps the LEAD could not receive. Distinct from `errors`: nothing is wrong. */
  skipped: number;
  exited: number;
  errors: number;
};

let passRunning = false;

/**
 * One scheduled pass. A pass that is still running when the next tick fires (reading mailboxes made passes longer) makes that tick do nothing:
 * two passes over the same due list could each send the step the other had just sent.
 */
export async function processDueEnrollments(): Promise<DripPassStats> {
  if (passRunning) {
    console.log('[dripWorker] Previous pass is still running; this tick does nothing');
    return { processed: 0, sent: 0, skipped: 0, exited: 0, errors: 0 };
  }
  passRunning = true;
  try {
    return await runDuePass();
  } finally {
    passRunning = false;
  }
}

async function runDuePass(): Promise<DripPassStats> {
  const stats = { processed: 0, sent: 0, skipped: 0, exited: 0, errors: 0 };
  const heldBySender = new Map<string, string>(); // ENG-3401: sequences with a step held by a refused sender in this pass → their owner; told after the pass
  const notedThisPass = new Set<string>(); // ENG-3401: sequence and note already written in this pass
  const mailboxHolds = newMailboxHoldPass(); // B1-M: leads held because something could not be read; the owners are told after the pass
  startLinkedInPass(); // ENG-3261: the LinkedIn profiles a pass may read are counted per pass
  pruneSendQueue(Date.now()); // send window: the mailbox queues outlive a pass

  let due: SequenceEnrollment[];
  try {
    due = await dripSequenceDb.getAllDueEnrollments();
  } catch (err) {
    console.error('[dripWorker] Failed to fetch due enrollments:', err);
    return stats;
  }

  for (const enrollment of due) {
    // Claim before sending so a process killed between the send and the
    // advance/complete write doesn't get its step re-sent by the very next
    // tick (or by another instance). A claim self-heals after its stale
    // window, so a crash never strands the enrollment permanently.
    let claimed: boolean;
    try {
      // Only while the row is still at the step and still due (ENG-3261): a copy read before another server sent this step is not acted on.
      const claimAt = new Date(Date.now()).toISOString();
      claimed = await dripSequenceDb.claimEnrollment(enrollment.enrollmentId, INSTANCE_ID, undefined, enrollment.currentStep, claimAt);
      if (claimed) enrollment.claimedAt = claimAt; // this pass's claim, as written: the LinkedIn step's writes are made only while it still holds (passGuard)
    } catch (err) {
      console.error(`[dripWorker] Failed to claim enrollment ${enrollment.enrollmentId}:`, err);
      continue;
    }
    if (!claimed) continue; // another instance or a recent crash still holds this enrollment

    stats.processed++;
    try {
      await processEnrollment(enrollment, stats, mailboxHolds);
    } catch (err: any) {
      // ENG-3261: every write below is made only while the row is still where this pass judged it: active, at its step and under its claim. A pass that
      // outlived its 10-minute claim (another server took it, sent the step and moved on, or is working it now) never pulls a moved-on step back to a
      // retry, exits it, or removes the other server's claim (a third one could then send the step again). Refused, nothing is written: whoever moved the row
      // or holds its claim owns its next write, and a claim of ours that nobody took is still ours (so a single server is never refused).
      if (err instanceof PassNotHeldError) {
        // ENG-3261: found right before a send: another server holds the enrollment now (or moved it on). Nothing was sent; no write is tried.
        console.log(`[dripWorker] ${err.message}`);
        continue;
      }
      const guard = passGuard(enrollment);
      if (err instanceof OutreachPausedError) {
        // ENG-3401: the account's outreach is paused (or the pause could not be checked). Not an error and not a failure: hold the enrollment at
        // its current step, send nothing, and look again later. Checked before SenderDailyLimitExceededError, which it extends.
        const retryAt = new Date(Date.now() + (err.unverified ? OUTREACH_PAUSE_UNVERIFIED_SNOOZE_MS : OUTREACH_PAUSE_SNOOZE_MS + Math.floor(Math.random() * OUTREACH_PAUSE_JITTER_MS))).toISOString();
        // ENG-3261: only while this pass still holds the row (the guard); when another server moved it on, nothing is written.
        // A hold reason shown before the pause (a sender that may not be used, a mailbox that could not be read) is kept ('keep_hold'), not erased.
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, 'keep_hold', undefined, 'mailbox', guard).catch(() => {});
        console.log(`[dripWorker] Held enrollment ${enrollment.enrollmentId} until ${retryAt}: ${err.unverified ? 'the outreach pause could not be checked' : 'outreach is paused for this account'}`);
        continue;
      }
      if (err instanceof OutreachHeldError) {
        // ENG-3401: not an error: the lead's address has no validation result, so the step is held (and nothing sent) until it is validated, or the sequence is
        // set to allowUnvalidated. The hold is never ended by time: an enrollment that exits cannot be enrolled again (the claim on the lead stays), so it would
        // be lost to the sequence for good. After two weeks it is only looked at less often.
        const age = Date.now() - (Date.parse(enrollment.enrolledAt) || 0);
        const jitter = Math.floor(Math.random() * OUTREACH_HOLD_JITTER_MS); // so a bulk enrol does not wake all its held leads in the same tick, four times a day
        const retryAt = new Date(Date.now() + (age > OUTREACH_LONG_HOLD_AFTER_MS ? OUTREACH_LONG_HOLD_SNOOZE_MS : OUTREACH_HOLD_SNOOZE_MS) + jitter).toISOString();
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, undefined, 'mailbox', guard).catch(() => {});
        console.log(`[dripWorker] Held enrollment ${enrollment.enrollmentId} until ${retryAt}: its lead's ${err.message} (validate the list, or set allowUnvalidated on the sequence)`);
        continue;
      }
      if (err instanceof SendWindowDeferredError || err instanceof SendPacedError) {
        // Send window / pacing, found right before the send (after every reply check of this pass completed): not an error, nothing sent, no daily slot
        // used. An ordinary snooze, as for the daily limit below (the reply checks read the mailbox: its streaks and holds end), except for a hold about
        // the step's SENDER: that is judged in sendAsSender, after this gate, so it was not looked at and stays.
        const senderHold = enrollment.heldReason === 'sender_not_allowed' || enrollment.heldReason === 'sender_check_unavailable';
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, err.retryAt, senderHold ? 'next_only' : undefined, undefined, 'mailbox', guard).catch(() => {});
        console.log(`[dripWorker] Deferred enrollment ${enrollment.enrollmentId} until ${err.retryAt}, nothing sent: ${err.message}`);
        continue;
      }
      if (err instanceof SenderAddressNotAllowedError) {
        // ENG-3401: the step's sender may not be used by this account (or that could not be checked). Held like the steps below, with the reason recorded on
        // the enrollment. A refusal is noted on the sequence by step and sender; the owner is emailed after the pass (tellOwnersOfHeldSteps).
        const retryAt = new Date(Date.now() + PINNED_ACCOUNT_SNOOZE_MS + Math.floor(Math.random() * HELD_SENDER_JITTER_MS)).toISOString();
        const unavailable = err.code === SENDER_CHECK_UNAVAILABLE_CODE;
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, unavailable ? 'sender_check_unavailable' : 'sender_not_allowed', 'mailbox', guard).catch(() => {});
        console.warn(`[dripWorker] Held enrollment ${enrollment.enrollmentId} of sequence ${enrollment.sequenceId} until ${retryAt}, nothing sent: ${err.message}`);
        const where = unavailable ? undefined : refusedAt.get(err);
        if (where) {
          // Written once per pass, and not when the sequence as read already shows this note with this reason; the owner is told while it is untold.
          const passKey = `${enrollment.sequenceId}|${where.key}|${where.configured}`;
          const known = where.known;
          if (!notedThisPass.has(passKey) && !(known && known.problem === err.message && heldUnder(known, where.configured))) {
            await dripSequenceDb.noteSenderRefusal(enrollment.sequenceId, where.key, {
              senderId: where.senderId, wording: where.wording, configured: where.configured, stepNumber: where.stepNumber, problem: err.message,
            }).catch((e) => console.error(`[dripWorker] Could not note a held step of sequence ${enrollment.sequenceId}:`, withoutAddresses(e)));
          }
          notedThisPass.add(passKey);
          if (!known?.toldAt) heldBySender.set(enrollment.sequenceId, enrollment.userId);
        }
        continue;
      }
      if (err instanceof UnsupportedStepVariablesError || err instanceof UnknownStepSenderError) {
        // ENG-3401: a step the owner has to fix. Nothing was sent. Retrying every tick cannot succeed, so back off; kept SHORT for the same reason as
        // the pinned account below (an edit does not reset nextSendAt). One line, not an error with a stack: a large sequence holds many leads at once.
        const retryAt = new Date(Date.now() + PINNED_ACCOUNT_SNOOZE_MS).toISOString();
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, undefined, 'mailbox', guard).catch(() => {});
        console.warn(`[dripWorker] Held enrollment ${enrollment.enrollmentId} of sequence ${enrollment.sequenceId} until ${retryAt}, nothing sent: ${err.message} (edit the step to fix it)`);
        continue;
      }
      if (err instanceof LinkedInStepWaitError) {
        const retryAt = new Date(Date.now() + err.retryMs).toISOString();
        const written = await dripSequenceDb.waitForLinkedIn(
          enrollment.enrollmentId, retryAt, new Date(err.since ?? Date.now()).toISOString(), enrollment.currentStep, err.pausedMs ?? 0, err.why, guard,
        ).catch(() => true);
        if (written !== false) console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} waits for LinkedIn until ${retryAt}, nothing sent: ${err.message}`);
        continue;
      }
      stats.errors++;
      console.error(`[dripWorker] Error processing enrollment ${enrollment.enrollmentId}:`, withoutAddresses(err));
      // Not-connected: snooze 6 hours so we stop hammering every 5 minutes.
      // The LinkedIn connection sync will re-enroll via auto-enroll once the
      // connection is accepted, but for manually enrolled leads we use backoff.
      if (err?.message?.includes('not a 1st-degree connection')) {
        const retryAt = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, undefined, 'mailbox', guard).catch(() => {});
        console.log(`[dripWorker] Snoozed enrollment ${enrollment.enrollmentId} until ${retryAt} (not yet connected)`);
      } else if (err instanceof PinnedLinkedInAccountNotConnectedError || err instanceof NoOwnLinkedInAccountError) {
        // A config problem the owner has to fix (re-pick or reconnect the account). Retrying every 5-minute
        // tick cannot succeed and only burns claims and log noise, so back off. Deliberately SHORT (30 min,
        // not the 6h used for 'not yet connected'): editing a sequence does not reset an enrollment's
        // nextSendAt, so a long snooze would delay sending long after the user has fixed the step.
        const retryAt = new Date(Date.now() + PINNED_ACCOUNT_SNOOZE_MS).toISOString();
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, undefined, 'mailbox', guard).catch(() => {});
        console.log(`[dripWorker] Snoozed enrollment ${enrollment.enrollmentId} until ${retryAt} (${err.name})`);
      } else if (err instanceof LinkedInWriteDeferredError) {
        // ENG-2529: the shared LinkedIn gate refused the send. Defer — do not fail, do not advance —
        // so the step is sent once the pacer/daily cap has room.
        const retryAt = linkedInDeferRetryAt(err.gate, new Date(), err.retryAfterMs);
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, undefined, 'mailbox', guard).catch(() => {});
        console.log(`[dripWorker] Deferred enrollment ${enrollment.enrollmentId} until ${retryAt} (LinkedIn ${err.gate} refused on ${err.accountId}: ${err.reason})`);
      } else if (err instanceof NativeMailCheckDeferredError) {
        // ENG-3401 (B1-M): we could not tell whether the lead replied or bounced, so nothing is sent. The lead is held with the reason (mailFailureClass) and
        // looked at again when that class says; it is never ended by time. The owner is told after the pass when the problem is due (tellOwnersOfHeldMailboxes).
        const linkedIn = err instanceof LinkedInReplyUnreadableError;
        await holdForUnreadable(enrollment, {
          cls: err.cls, ...(err.detail ? { detail: err.detail } : {}), ...(err.account ? { account: err.account } : {}),
          ...(err.provider ? { provider: err.provider } : {}), ...(err.send ? { send: err.send } : {}),
        }, {
          provider: linkedIn ? 'linkedin' : 'mail', retryMs: linkedIn ? (err as LinkedInReplyUnreadableError).retryMs : undefined, why: err.message, stopStore: err.stopStore, errorName: err.name,
        }, guard, mailboxHolds);
      } else if (err instanceof SenderLimitUnverifiedError) {
        // ENG-3401: the mailbox's limit could not be checked (settings unreadable, a limit that is not a whole number, the sender gone from the
        // settings, the counter failing). Nothing was sent. Not a midnight snooze (it may clear in minutes, or once the settings are fixed), and
        // not a released claim (that retries every 5-minute tick): a short back-off.
        const retryAt = new Date(Date.now() + SENDER_LIMIT_UNVERIFIED_SNOOZE_MS).toISOString();
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, undefined, 'mailbox', guard).catch(() => {});
        console.warn(`[dripWorker] Deferred enrollment ${enrollment.enrollmentId} until ${retryAt}, nothing sent: ${err.message}`);
      } else if (err instanceof SenderDailyLimitExceededError) {
        // ENG-265: the sender's daily counter resets at UTC midnight — releasing
        // the claim here would just re-fail on the very next 5-minute tick until
        // then. Snooze straight to the reset instead of hammering.
        const now = new Date();
        const nextUtcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, nextUtcMidnight, undefined, undefined, 'mailbox', guard).catch(() => {});
        console.log(`[dripWorker] Snoozed enrollment ${enrollment.enrollmentId} until ${nextUtcMidnight} (sender ${err.senderId} hit its daily limit)`);
      } else {
        // Generic/transient error: release the claim so this enrollment is
        // retried on the very next tick, same as today's behavior, instead
        // of waiting out the stale-claim window.
        // B1-M: a hold and its clock end only if the reply checks completed in this pass (the mailbox was read); an error before them keeps them.
        await dripSequenceDb.releaseEnrollmentClaim(enrollment.enrollmentId, guard, mailboxHolds.repliesChecked.has(enrollment.enrollmentId)).catch(() => {});
      }
    }
  }

  await tellOwnersOfHeldSteps(heldBySender);
  await tellOwnersOfHeldMailboxes(mailboxHolds.noted);
  if (mailboxHolds.opsAlert) await boundedWait(mailboxHolds.opsAlert, HELD_STEP_EMAIL_TIMEOUT_MS);

  if (stats.processed > 0) {
    console.log(`[dripWorker] Done: ${JSON.stringify(stats)}`);
  }

  return stats;
}

async function processEnrollment(
  enrollment: SequenceEnrollment,
  stats: { sent: number; skipped: number; exited: number },
  mailboxHolds: MailboxHoldPass = newMailboxHoldPass(),
): Promise<void> {
  const sequence = await dripSequenceDb.getSequence(enrollment.sequenceId);
  if (!sequence || sequence.status === 'archived') {
    await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, 'manual');
    stats.exited++;
    return;
  }

  // Draft/paused sequences: skip silently (don't exit, just don't advance)
  if (sequence.status === 'draft' || sequence.status === 'paused') return;

  // ENG-3401: the account-level outreach pause holds every step (email and LinkedIn) before anything else is looked at. sendAsSender checks it
  // again right before an email goes out.
  await assertOutreachNotPaused([enrollment.userId, (sequence as { userId?: string }).userId], 'sequence');

  // The send window, for a sequence that has one (absent on older sequences: nothing below changes for them). Looked at before the reply checks, so a
  // step that may not go out yet costs no mailbox read: outside the window, or the mailbox's pacing slot taken, the enrollment waits (only its next look
  // changes: holds and streaks stay, as the checks that would change them did not run). sendEmailStep looks again, authoritatively, right before the send.
  const { window: sendWindow, corrupt: corruptWindow } = effectiveSendWindow((sequence as { sendWindow?: unknown }).sendWindow);
  if (corruptWindow) console.warn(`[dripWorker] Sequence ${sequence.sequenceId} has a send window that does not validate; the default window (Mon-Fri 9-17) is applied`);
  if (sendWindow) {
    const waitUntil = await sendWindowPreGate(enrollment, sequence.steps[enrollment.currentStep], sendWindow);
    if (waitUntil) {
      await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, waitUntil, 'next_only', undefined, 'mailbox', passGuard(enrollment));
      console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} waits until ${waitUntil}, nothing sent: outside the send window, or its mailbox's next send slot is taken`);
      return;
    }
  }

  // ENG-3261: a LinkedIn message after a request that will not go out on this pass (decided on our own records) is held before anything else, so no LinkedIn
  // reply check is made for it either: the reply watch reads the account's conversations meanwhile.
  const linkedInHold = await linkedInMessageHold(enrollment, sequence);

  // Check exit conditions before sending
  const linkedInRead: string[] = []; // B1-M: the LinkedIn accounts read for this lead on this pass
  const shouldExit = await checkExitConditions(enrollment, sequence, { skipLinkedInReply: linkedInHold !== null, onLinkedInRead: (ids) => linkedInRead.push(...ids) });
  if (shouldExit) {
    // B1-S: an exit the reply rule decided carries its cause, in the same write; every other exit is written exactly as before.
    if (shouldExit.cause) await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, shouldExit.exit, undefined, undefined, shouldExit.cause);
    else await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, shouldExit.exit);
    stats.exited++;
    return;
  }
  // B1-M: every mailbox this enrollment sent from (and the LinkedIn account read for it) was read: a problem noted on the sequence for one of them is over
  // (its leads come back on their next look).
  await clearRecoveredMailboxes(enrollment, sequence, mailboxHolds, linkedInRead);

  const step = sequence.steps[enrollment.currentStep];
  if (!step) {
    // No more steps — sequence complete. delivered=false: this branch sends nothing, it
    // just notices there is nothing left to send.
    //
    // Same everDelivered test as the completion branch below. Writing a flat 'completed'
    // here contradicted it: an enrollment that reached this branch having sent nothing
    // (its sequence was shortened under it, say) was recorded as fully delivered AND
    // permanently barred from re-enrolment, which is the pair of defects
    // 'completed_no_sends' exists to separate.
    const everDelivered = !!(enrollment as any).lastEmailSentAt || !!(enrollment as any).lastLinkedInSentAt;
    await dripSequenceDb.completeEnrollment(
      enrollment.enrollmentId,
      everDelivered ? 'completed' : 'completed_no_sends',
      'completed',
      'email',
      false,
    );
    stats.exited++;
    return;
  }

  // Normalised the same way requiredChannels does in the route. Lower-casing only there
  // turned a dead misconfiguration into a live one: a step authored as 'LinkedIn' passed
  // the route's reachability test, then failed `channel === 'linkedin'` here and was sent
  // down the EMAIL branch — a blank email, counted as sent, stamped into lastEmailSentAt.
  const channel: SequenceChannel =
    (String(step.channel ?? 'email').trim().toLowerCase() as SequenceChannel);

  // Build variable context for substitution (shared by both channels)
  // A failed READ is not "no such lead": sending on with no lead would skip every per-lead check (do-not-contact, a Smartlead marker). It throws,
  // so the enrollment is neither sent nor advanced and is retried on the next pass. (A lead that is simply gone still reads as null.)
  let leadReadFailed = false;
  const lead = await crmDb.getLeadById(enrollment.listId, enrollment.leadId, { consistentRead: true }).catch(() => { leadReadFailed = true; return null; });
  if (leadReadFailed) throw new Error(`Could not read lead ${enrollment.leadId} for enrollment ${enrollment.enrollmentId}; will retry`);

  // ENG-673: this send must not reach a contact that is gone or marked do-not-contact, whatever the sequence's exit settings say (a sequence saved
  // with onUnsubscribe off, or an older one without the field, used to skip the check in checkExitConditions). Checked on the lead just read,
  // right before the send, so it cannot be skipped by a second read failing.
  if (!lead || isDoNotContact(lead)) {
    console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: ${lead ? 'lead is marked do-not-contact' : 'lead no longer exists'}`);
    await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, lead ? ((lead as any).contactStatusReason === 'bounced' ? 'bounced' : 'unsubscribed') : 'manual'); // a lead the bounce monitor wrote off exits as bounced
    stats.exited++;
    return;
  }

  // ENG-3401: nor one who replied to any outreach of ours (setting reply_stops_outreach_mode). When that cannot be read the step waits. A LinkedIn message held
  // on this pass (ENG-3261, linkedInMessageHold) sends nothing whatever this says, so it is not read then: the hold alone decides when the step is looked at
  // again (a failed read would otherwise pull it back to 30 minutes, and could end it for a profile it never needed), and it is read on the pass that may send.
  // In a pass this check comes after the mailbox and the LinkedIn conversation were read (checkExitConditions): a streak it writes ends theirs.
  // Its waits and its 72-hour stop are written only while this pass still holds the enrollment (ENG-3261's pass guard), like the other waits of a pass.
  let stopped = false;
  let stopRow: StopRow | undefined; // B1-S: the stop that decides, for the exit's cause
  if (linkedInHold === null) {
    const guard = passGuard(enrollment);
    try {
      stopped = await isEnrollmentStopped(enrollment, lead, { linkedin: channel === 'linkedin' }, (row) => { stopRow = row; }); // a LinkedIn step: by everyone on the lead's profile
    } catch (err) {
      const retryAt = new Date(Date.now() + NATIVE_MAIL_CHECK_SNOOZE_MS).toISOString();
      if ((err as Error)?.name === 'ProfileNotCheckable') {
        // The lead's LinkedIn profile cannot be checked at all (more rows than one check reads, or a URL too long to look up): retrying does not change that, so the
        // step waits up to 72 hours, on a streak of its own (profileCheckDeferredSince; same continuity rule as the mailbox's), then the enrollment ends with its
        // own reason and a note.
        const last = Date.parse(enrollment.profileCheckDeferredAt ?? '');
        const continuous = Number.isFinite(last) && Date.now() - last < NATIVE_MAIL_CHECK_STREAK_GAP_MS;
        const since = continuous ? Date.parse(enrollment.profileCheckDeferredSince ?? '') : NaN;
        if (Number.isFinite(since) && Date.now() - since > NATIVE_MAIL_CHECK_GIVE_UP_MS) {
          // B1-S: with its cause (reply_check_unavailable), in the same guarded write: refused, neither is written.
          if ((await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, 'reply_check_unavailable', REPLY_CHECK_UNAVAILABLE_NOTE, guard, { cause: 'reply_check_unavailable', at: new Date().toISOString() })) !== false) {
            console.warn(`[dripWorker] Stopped enrollment ${enrollment.enrollmentId}: its lead's LinkedIn profile could not be checked for replies since ${enrollment.profileCheckDeferredSince}; nothing more is sent to this lead from this sequence`);
            stats.exited++;
          }
          return;
        }
        await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, continuous ? 'continue' : 'restart', undefined, 'profile', guard);
        console.warn(`[dripWorker] Deferred enrollment ${enrollment.enrollmentId} until ${retryAt}, nothing sent: its lead's LinkedIn profile could not be checked for replies`);
        return;
      }
      // B1-M: our record of replies could not be read: held as reply_record_unavailable (visible, retried in half an hour, ops alerted when it lasts). The
      // profile streak stays as it is (a profile that could not be checked before keeps counting towards its 72 hours); the mailbox and the LinkedIn
      // conversation were read this pass, so their streaks of failed reads, and a hold for them, end.
      await holdForUnreadable(enrollment, { cls: 'reply_record_unavailable' }, {
        provider: 'none', why: `could not check whether the lead replied to earlier outreach (${(err as Error)?.name ?? 'Error'})`, stopStore: true, errorName: (err as Error)?.name, keepProfileStreak: true,
      }, guard, mailboxHolds);
      return;
    }
  }
  if (stopped) {
    console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: the lead replied to an outreach email`);
    // B1-S: always with the rule's cause (this exit is the reply rule's own: the sequence's end-on-reply checks ran above and did not end it), in the same write.
    await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, 'replied', undefined, undefined, {
      cause: 'reply_rule', at: new Date().toISOString(), ...(stopRow?.at ? { stopAt: stopRow.at } : {}), ...(stopRow ? { stopKind: stopRow.kind } : {}), ...(stopRow?.channel ? { channel: stopRow.channel } : {}),
    });
    stats.exited++;
    return;
  }
  mailboxHolds.repliesChecked.add(enrollment.enrollmentId); // B1-M: every reply check of this pass completed

  // Check enrollment condition — exit (not just skip) if lead no longer meets it
  if (sequence.enrollmentCondition) {
    if (!evaluateCondition(sequence.enrollmentCondition, lead)) {
      console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: condition not met (${sequence.enrollmentCondition.field} ${sequence.enrollmentCondition.operator} ${sequence.enrollmentCondition.value})`);
      await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, 'manual');
      stats.exited++;
      return;
    }
  }

  const user = await userDb.getUserById(enrollment.userId).catch(() => null);

  const msgVars: Record<string, any> = {
    firstName: lead?.firstName ?? '',
    lastName: lead?.lastName ?? '',
    // NOT enrollment.leadEmail — that is the dedup IDENTITY, and for a lead with no
    // address it holds the LinkedIn URL. msgVars is shared by both channels, so a
    // {{email}} token in a LinkedIn DM rendered the recipient their own profile URL.
    email: lead?.email ?? '',
    company: lead?.company ?? '',
    title: lead?.title ?? '',
    senderName: user?.displayName ?? user?.name ?? '',
    senderEmail: user?.email ?? '',
    customFields: lead?.customFields ?? {},
  };

  // A step the LEAD cannot receive is skipped, not failed. It used to throw, and the
  // throw propagated out of here, so the enrollment retried the same undeliverable step
  // forever and never reached the steps it COULD receive: an email-only lead in a
  // mixed sequence got its email and then jammed. Configuration problems (no sender, no
  // LinkedIn account, empty message text) still throw, because those are worth retrying
  // once the user fixes them.
  // A person or an agent choosing leads to email (the lead panel, Emma, an import, enrolling a whole list) is cold outreach and is held. What the list's own auto-enrolment
  // created when a lead arrived (a form, a webhook) mostly welcomes people who just gave their own address, and nothing validates those leads, so holding them
  // would stop the flow for good: they are not held, but never get an address validation found undeliverable. The record of HOW it was enrolled is on the enrollment: the
  // sequence's trigger type cannot say (every sequence defaults to 'manual' and is auto-enrolled through its list), and it can be edited.
  // An enrollment whose date cannot be read is held, not waved through.
  // The exemption belongs to an address a PERSON gave: the enrollment was made under an email address (a form lead). A LinkedIn-only webhook lead is enrolled under its LinkedIn identity, not an
  // address; if enrichment later gives it a guessed address, nobody gave that address, so it is held like any other. A form lead whose email the customer later corrects keeps the exemption
  // (it began as a person's own address, and a correction by the customer is not a guess).
  const addressWasGiven = /^[^\s@/]+@[^\s@/]+$/.test(String(enrollment.leadEmail ?? '').trim());
  const holdUnvalidated = sequence.allowUnvalidated !== true && !(enrollment.autoEnrolled === true && addressWasGiven) && !(Date.parse(enrollment.enrolledAt) < OUTREACH_GATE_FROM_MS);
  const exitOnReply = !!sequence.exitConditions?.onEmailEngagement?.includes('replied');
  const emailSend = channel === 'linkedin' ? null : await sendEmailStep(enrollment, step, user, msgVars, lead, holdUnvalidated, exitOnReply, sendWindow).catch((e) => {
    const where = refusedAt.get(e);
    if (where) where.known = sequence.senderRefusals?.[where.key]; // ENG-3401: the note as this pass read it
    throw e;
  });
  if (emailSend === 'replied_in_spam') {
    // ENG-3401: the last-moment veto (dripSpamReplyCheck): every check above let this step through, and right before it went out a proven reply of the lead was
    // found in Gmail Spam. It ends as a reply in the inbox ends a sequence set to end on a reply: the cause `reply`, no stop, nobody marked. Nothing was sent.
    console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: engagement (replied_in_spam), the lead's reply was found in Gmail Spam right before step ${step.stepNumber}; nothing sent`);
    await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, 'engagement', undefined, undefined, replyExitCause({ channel: 'gmail' }));
    stats.exited++;
    return;
  }
  if (emailSend === 'do_not_contact') {
    console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: the lead's address is marked do-not-contact on another lead of this account`);
    await dripSequenceDb.exitEnrollment(enrollment.enrollmentId, 'unsubscribed');
    stats.exited++;
    return;
  }
  const linkedIn = channel === 'linkedin' ? await runLinkedInStep(enrollment, sequence, step, lead, msgVars, linkedInHold) : null;
  const delivered = linkedIn ? linkedIn.delivered : emailSend !== null;
  if (linkedIn?.note) await recordStepNote(enrollment, step, linkedIn.note, false, delivered);

  // Advance or complete either way — a skipped step is done with, not pending.
  const nextStepIndex = enrollment.currentStep + 1;
  // ENG-3261: after any step (a LinkedIn step's long reads and waits, an email step's mailbox checks), only while the row is still where this pass judged
  // it: never over a server that moved it on. A step that went out (or may have) is recorded at its step whoever holds the claim now (see passGuard); one
  // passed over sent nothing from this pass, and is recorded only under this pass's own claim, so a pass that outlived it never moves on a step another
  // server is sending, or has already moved past.
  const stepGuard = passGuard(enrollment, !delivered);
  let moved: boolean;
  if (nextStepIndex >= sequence.steps.length) {
    // Did this enrollment EVER send anything? The send timestamps are stamped only on
    // delivery, so their absence — plus this final step also being skipped — means the
    // lead received nothing at all. Recording that as plain 'completed' barred it from
    // ever being re-enrolled (getExistingEnrollment matches regardless of status), which
    // is what this distinction is for.
    //
    // It does NOT yet change any dashboard: getEnrollmentStats buckets on `status`, and
    // these rows keep `status: 'completed'`. Nothing outside dripSequenceDb reads
    // `exitReason` today. Surfacing "enrolled but never reachable" in the UI is a
    // separate change; this one only unblocks re-enrolment.
    const everDelivered = delivered
      || !!(enrollment as any).lastEmailSentAt
      || !!(enrollment as any).lastLinkedInSentAt;
    moved = await dripSequenceDb.completeEnrollment(
      enrollment.enrollmentId,
      everDelivered ? 'completed' : 'completed_no_sends',
      'completed',
      channel,
      delivered,
      undefined,
      stepGuard,
    );
  } else {
    const nextStep = sequence.steps[nextStepIndex];
    // With a send window, an email step's due time is moved to the window's next opening for this lead, so the time shown is the time it will go out.
    const due = addDays(new Date(), nextStep.delayDays);
    const nextIsEmail = String(nextStep.channel ?? 'email').trim().toLowerCase() !== 'linkedin';
    const nextSendAt = (sendWindow && nextIsEmail ? sendWindowDecision(sendWindow, lead, due).nextAt : due).toISOString();
    moved = await dripSequenceDb.advanceEnrollment(
      enrollment.enrollmentId, nextStepIndex, nextSendAt, channel, delivered,
      emailSend ?? undefined, stepGuard,
    );
  }

  // ENG-3261: a step this pass sent (or may have) on an enrollment that ended meanwhile (a reply, an unsubscribe, a manual exit): its move was refused, the
  // exit stays as written, and the send is recorded at its step all the same. Never on a row another server moved on: that server recorded the step there.
  if (moved === false && delivered) moved = await recordSendOnEndedEnrollment(enrollment, channel, emailSend ?? undefined);
  // ENG-3261: a move another server's write made needless (refused, nothing written) is that server's to count.
  if (moved !== false) {
    if (delivered) stats.sent++;
    else stats.skipped++;
  }
  // ENG-3401: a held step went out: its notes are removed (those for the sender it went out through, for the sender setting it has now, and those of its wording
  // that no step matches any more: its sender was changed), so a later refusal is told again. Another step going out changes nothing, even one with the same
  // wording and another sender.
  const via = emailSend && typeof emailSend === 'object' ? sentVia.get(emailSend) : undefined;
  if (delivered && sequence.senderRefusals && via !== undefined) {
    const wording = heldStepKey(step);
    const configured = String(step.senderId ?? '');
    for (const [key, note] of Object.entries(sequence.senderRefusals)) {
      if (note.wording !== wording) continue;
      // Cleared when it went out through the note's sender, or when every step the note is about now has this step's sender setting (none left: its sender
      // was changed). A same-wording step still held under another setting keeps it.
      if (note.senderId === via || !heldStepsOf(sequence, note).some((st) => String(st.senderId ?? '') !== configured)) await dripSequenceDb.clearSenderRefusal(sequence.sequenceId, key).catch(() => {});
    }
  }
}

/**
 * ENG-3261: the send record of a step that went out (or may have) on an enrollment whose move on was refused: written only while the row is still at that
 * step (it ended there), and never fails the pass, which sent the step. False when nothing was written: the row is at another step, or the write failed.
 */
async function recordSendOnEndedEnrollment(enrollment: SequenceEnrollment, channel: SequenceChannel, emailSend?: SequenceEmailSend): Promise<boolean> {
  try {
    const recorded = await dripSequenceDb.recordStepSent(enrollment.enrollmentId, enrollment.currentStep, channel, emailSend);
    if (recorded) console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} ended while its step ${enrollment.currentStep + 1} was sent: the send is recorded, the exit kept`);
    return recorded;
  } catch (err: any) {
    console.error(`[dripWorker] Enrollment ${enrollment.enrollmentId}: the send of its step ${enrollment.currentStep + 1} was not recorded (${err?.message ?? err})`);
    return false;
  }
}

/**
 * ENG-3401: which step a held-step note is about: a hash of the step's channel and wording. A step's id is made anew on every save and its number changes when
 * steps are added or removed, so neither survives an edit; its wording does. Editing a step's subject or body makes it a new step for this purpose (it may be
 * told about again, still at most once a day); two steps with the same wording share one note.
 */
export function heldStepKey(step: { channel?: string; subject?: string; bodyHtml?: string }): string {
  return createHash('sha256').update(JSON.stringify([step.channel ?? 'email', step.subject ?? '', step.bodyHtml ?? ''])).digest('hex').slice(0, 24);
}

/** ENG-3401: the note key of a step held with this sender: its wording and the sender it was to go out through. */
export function heldNoteKey(step: { channel?: string; subject?: string; bodyHtml?: string }, senderId: string): string {
  return `${heldStepKey(step)}:${senderId}`;
}

/** ENG-3401: which step and sender a sender refusal came from (and the note as the pass read it). */
const refusedAt = new WeakMap<Error, { key: string; wording: string; configured: string; stepNumber: number; senderId: string; known?: HeldStepNote }>();
/** ENG-3401: the sender each email step went out through. */
const sentVia = new WeakMap<SequenceEmailSend, string>();

/** A sequence name as it goes in the alert: one line, at most 80 characters (as task emails do). */
const alertSequenceName = (name: unknown) => String(name ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Untitled sequence';

/** One owner email that has not answered after this long counts as failed for the pass (if it does go out later, its steps are still marked told). */
const HELD_STEP_EMAIL_TIMEOUT_MS = 30 * 1000;
/** All owner emails of one pass together take at most this long; the rest wait for the next pass. Sends never wait on more than this. */
const HELD_STEP_EMAILS_PER_PASS_MS = 60 * 1000;

/** ENG-3401: whether a note was held under this sender setting ('' = the default sender). */
function heldUnder(note: HeldStepNote, configured: string): boolean {
  return [heldSenderSetting(note.configured), ...(note.configuredAll ?? [])].includes(heldSenderSetting(configured));
}

/** ENG-3401: the steps a note is about now: same wording, with a sender setting it was held under (or naming the refused sender). */
function heldStepsOf(sequence: Pick<DripSequence, 'steps'>, note: HeldStepNote): SequenceStep[] {
  return (sequence.steps ?? []).filter((st) => heldStepKey(st) === note.wording && (heldUnder(note, String(st.senderId ?? '')) || st.senderId === note.senderId));
}

const stepsLabel = (numbers: number[]) => (numbers.length === 1 ? `Step ${numbers[0]}` : `Steps ${numbers.slice(0, -1).join(', ')} and ${numbers[numbers.length - 1]}`);

/**
 * ENG-3401: after the pass, each owner with held steps gets one email listing every step of their sequences not yet told about. Per sequence: at most one email
 * a day, each step and sender told once (again after that step has gone out, or for another sender). Bounded: the emails of one pass take at most a minute.
 */
async function tellOwnersOfHeldSteps(heldBySender: Map<string, string>): Promise<void> {
  if (heldBySender.size === 0) return;
  const byOwner = new Map<string, string[]>();
  for (const [sequenceId, ownerId] of heldBySender) byOwner.set(ownerId, [...(byOwner.get(ownerId) ?? []), sequenceId]);
  const deadline = Date.now() + HELD_STEP_EMAILS_PER_PASS_MS;
  for (const [ownerId, sequenceIds] of byOwner) {
    const left = deadline - Date.now();
    if (left <= 0) { console.warn(`[dripWorker] Owner emails about held steps took this pass's minute; the rest are tried in the next pass`); return; }
    await tellOwnerOfHeldSteps(ownerId, sequenceIds, Math.min(HELD_STEP_EMAIL_TIMEOUT_MS, left));
  }
}

/**
 * ENG-3401: one owner's email. An email that fails or does not answer in time leaves its steps untold, tried again in about an hour (the lease); one that goes
 * out after the time is up still marks them told. Never throws.
 */
async function tellOwnerOfHeldSteps(ownerId: string, sequenceIds: string[], timeoutMs: number): Promise<void> {
  try {
    const parts: Array<{ sequenceId: string; name: string; lease: string; untold: Array<{ key: string; senderId: string; numbers: number[]; problem: string }> }> = [];
    for (const sequenceId of sequenceIds) {
      try { // one sequence that cannot be read or leased never stops the owner's email about the others
        const sequence = await dripSequenceDb.getSequence(sequenceId, true);
        if (!sequence?.senderRefusals || sequence.userId !== ownerId) continue; // only the sequence's own owner is emailed about it
        const untold: (typeof parts)[number]['untold'] = [];
        for (const [key, note] of Object.entries(sequence.senderRefusals)) {
          const sharing = heldStepsOf(sequence, note);
          if (sharing.length === 0) { await dripSequenceDb.clearSenderRefusal(sequenceId, key); continue; } // edited, re-sent or deleted since
          if (!note.toldAt) untold.push({ key, senderId: note.senderId, numbers: sharing.map((st) => Number(st.stepNumber)).sort((a, b) => a - b), problem: note.problem });
        }
        if (untold.length === 0) continue;
        const lease = await dripSequenceDb.claimSenderRefusalEmail(sequenceId);
        if (!lease) continue; // one went out in the last 24 hours, or one was started in the last hour
        untold.sort((a, b) => a.numbers[0] - b.numbers[0]);
        parts.push({ sequenceId, name: alertSequenceName(sequence.name), lease, untold });
      } catch (e) {
        console.error(`[dripWorker] Could not read the held steps of sequence ${sequenceId}; its owner is told about the others:`, withoutAddresses(e));
      }
    }
    if (parts.length === 0) return;
    const owner = await userDb.getUserById(ownerId);
    if (!owner?.email) return;
    const steps = parts.reduce((n, p) => n + p.untold.reduce((m, u) => m + u.numbers.length, 0), 0);
    const subject = parts.length === 1
      ? `Your sequence "${parts[0].name}" is not sending: its sender needs your attention`
      : `${parts.length} of your sequences are not sending: their senders need your attention`;
    const lines = [
      ...parts.flatMap((p) => p.untold.map((u) => `${stepsLabel(u.numbers)} of your sequence "${p.name}" ${u.numbers.length === 1 ? 'was not sent because its sender cannot be used' : 'were not sent because their sender cannot be used'}: ${u.problem.replace(/^Not sent: /, '')}`)),
      `Nothing was sent. We try again every 30 minutes. To fix it, open ${parts.length === 1 ? 'the sequence' : 'each sequence'} and pick a sender on one of your registered sending domains for ${steps === 1 ? 'that step' : 'those steps'}.`,
      'We email you once for each held step and sender, and at most once a day. If a step is held again after it has gone out, or with another sender, we will tell you again.',
    ];
    const { emailService } = await import('./emailService');
    // The send is kept: if it answers after the time is up and went out, its steps are still marked told (the leases hold for an hour).
    const sending = Promise.resolve()
      .then(() => emailService.sendEmail(owner.email, subject, lines.join('\n\n'), lines.map((l) => `<p>${escapeHtml(l)}</p>`).join('')))
      .then(async (outcome) => {
        if (outcome === 'failed') return 'failed' as const;
        for (const p of parts) {
          await dripSequenceDb.markSenderRefusalsTold(p.sequenceId, p.lease, p.untold.map(({ key, senderId }) => ({ key, senderId })))
            .catch((e) => console.error(`[dripWorker] Could not mark the held steps of sequence ${p.sequenceId} told:`, withoutAddresses(e)));
        }
        return 'sent' as const;
      })
      .catch((e) => { console.error(`[dripWorker] Owner email about held steps (${parts.length} sequence(s)) failed:`, withoutAddresses(e)); return 'failed' as const; });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([sending, new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), timeoutMs); })]).finally(() => clearTimeout(timer));
    if (outcome !== 'sent') console.error(`[dripWorker] Owner email about held steps of ${parts.map((p) => p.sequenceId).join(', ')} ${outcome === 'late' ? 'did not answer in time' : 'could not be sent'}; tried again in about an hour`);
  } catch (e) {
    console.error(`[dripWorker] Could not tell an owner about held steps:`, withoutAddresses(e));
  }
}

// ─── ENG-3401 (B1-M): leads held because a mailbox, a LinkedIn conversation or our reply record could not be read ───────────────

/** Waits for `work` at most `ms`; never throws. */
async function boundedWait(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work.catch(() => undefined), new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
}

/** A new disconnection episode is told at once only this long after the last email about it (and only after a reconnect or a clean confirm read). */
const MAILBOX_HOLD_DISCONNECT_RETELL_MS = 24 * 60 * 60 * 1000;
/** A problem other than a disconnected mailbox is told once its oldest held lead has waited this long. A test server may set it lower; production never. */
const MAILBOX_HOLD_ALERT_AFTER_MS = 24 * 60 * 60 * 1000;
function mailboxHoldAlertAfterMs(): number {
  // Ignored in production however NODE_ENV is spelled there, and unless the setting is a plain number of milliseconds (an empty value is not 0).
  if ((process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production') return MAILBOX_HOLD_ALERT_AFTER_MS;
  const raw = (process.env.DRIP_MAILBOX_HOLD_ALERT_AFTER_MS ?? '').trim();
  return /^\d{1,12}$/.test(raw) ? Number(raw) : MAILBOX_HOLD_ALERT_AFTER_MS;
}

/** The label of a held account: LinkedIn's own; a mailbox's address from its connected-account record (once per pass), else "your connected mailbox". */
function accountLabel(userId: string, account: HeldAccount, pass: MailboxHoldPass): Promise<string> {
  if (account.provider === 'linkedin') return Promise.resolve(LINKEDIN_LABEL);
  const cacheKey = `${userId}|${account.provider}|${account.accountId}`;
  let label = pass.labels.get(cacheKey);
  if (!label) {
    label = (async () => {
      try {
        const { getAccountById } = await import('./connectedAccountsDb');
        return labelFromAccountRecord(await getAccountById(account.accountId, userId, account.provider));
      } catch {
        return FALLBACK_MAILBOX_LABEL;
      }
    })();
    pass.labels.set(cacheKey, label);
  }
  return label;
}

/**
 * B1-M: holds the lead (nothing is sent) because whether it replied could not be read, with the reason, detail and account, and looks again when the failure's
 * class says (mailFailureClass). Never ends it. Notes the problem on the sequence once per pass, for the owner email after the pass, and alerts ops when our
 * own reply record keeps failing. Never throws.
 */
async function holdForUnreadable(
  enrollment: SequenceEnrollment,
  failure: DeferredFailure,
  how: { provider: 'mail' | 'linkedin' | 'none'; retryMs?: number; why: string; stopStore?: boolean; errorName?: string; keepProfileStreak?: boolean },
  guard: EnrollmentPassGuard,
  pass: MailboxHoldPass,
): Promise<void> {
  try {
    const provider: MailFailureProvider | 'none' = how.provider === 'linkedin' ? 'linkedin' : how.provider === 'none' ? 'none' : (failure.account?.provider ?? 'none');
    const reason = heldReasonFor(failure, provider);
    const heldSince = enrollment.heldReason === reason ? Date.parse(enrollment.heldAt ?? '') : NaN; // the same reason continues: its clock goes on
    const heldForMs = Number.isFinite(heldSince) ? Math.max(0, Date.now() - heldSince) : 0;
    // The run of holds for a failed read goes on across a change of reason (busy, then unknown): the owner email's clock, as the hold write keeps it
    // (holdStartedAt, if_not_exists).
    const runStart = Date.parse(enrollment.holdStartedAt ?? '');
    const since = Number.isFinite(runStart) && runStart <= Date.now() ? runStart : Date.now();
    // B2: a mailbox's busy (or unknown) failure backs off 30 min·2^n (n = busy looks in a row, kept on the row as busyCount, capped), with jitter; any
    // other outcome removes the count (the hold write does, when it is not given).
    const busy = backsOffAsBusy(failure, provider);
    const busyCount = busy ? Math.min(Math.max(0, Math.floor(Number(enrollment.busyCount) || 0)), BUSY_COUNT_MAX) : undefined;
    const retryAt = new Date(Date.now() + retryAfterMs(failure, provider, heldForMs, how.retryMs, busyCount)).toISOString();
    const account = failure.account ? { ...failure.account, label: await accountLabel(enrollment.userId, failure.account, pass) } : undefined;
    const written = await dripSequenceDb.snoozeEnrollment(enrollment.enrollmentId, retryAt, undefined, reason, 'mailbox', guard, {
      ...(failure.detail ? { detail: failure.detail } : {}), ...(account ? { account } : {}), ...(how.keepProfileStreak ? { keepProfileStreak: true } : {}),
      ...(failure.cls === 'message' && failure.send ? { send: failure.send } : {}),
      ...(busyCount !== undefined ? { busyCount: Math.min(busyCount + 1, BUSY_COUNT_MAX) } : {}),
    }).then((w) => w !== false, (e) => { console.error(`[dripWorker] Could not write the hold of enrollment ${enrollment.enrollmentId}:`, withoutAddresses(e)); return false; });
    if (!written) {
      // Not held (another pass moved the row on, or the write failed): nothing is noted for the owner from this lead; the next pass looks again.
      console.warn(`[dripWorker] Enrollment ${enrollment.enrollmentId}: the hold as ${reason} was not written (${how.why}); nothing sent, nothing noted`);
      return;
    }
    console.warn(`[dripWorker] Held enrollment ${enrollment.enrollmentId} as ${reason}${failure.detail ? `/${failure.detail}` : ''} until ${retryAt}, nothing sent: ${how.why}`);

    // A LinkedIn hold is keyed as LinkedIn's even when its account is not known (`<cls>|linkedin|-`): LinkedIn wording and timing, never a mailbox's.
    const key = mailboxHoldKey(failure.cls, account ?? (provider === 'linkedin' ? { provider: 'linkedin' } : failure.provider ? { provider: failure.provider } : null));
    const passKey = `${enrollment.sequenceId}|${key}`;
    const noted = pass.noted.get(passKey);
    // A disconnection found by the error's words alone (detail `regex`) is sure only when the lead was already held disconnected: a second failure in a row
    // (a passing "unauthorized" must not email the owner). Any earlier disconnected detail counts: that failure was sure, or the second of its own.
    const sure = failure.cls === 'disconnected' && (failure.detail !== 'regex' || enrollment.heldReason === 'mailbox_disconnected');
    if (noted) {
      noted.since = Math.min(noted.since, since);
      noted.sure ||= sure;
    } else {
      const label = account?.label ?? mailboxLabel(provider);
      pass.noted.set(passKey, { sequenceId: enrollment.sequenceId, ownerId: enrollment.userId, key, since, label, sure });
      await Promise.resolve()
        .then(() => dripSequenceDb.noteMailboxHold(enrollment.sequenceId, key, { since: new Date(since).toISOString(), label }))
        .catch((e) => console.error(`[dripWorker] Could not note a mailbox hold of sequence ${enrollment.sequenceId}:`, withoutAddresses(e)));
    }

    if (how.stopStore) {
      replyRecordHoldsSinceStart++;
      // Held for our reply record for 30 minutes or more (since the reason began: heldAt, not the run, which may have begun with a mailbox problem).
      const longHeld = enrollment.heldReason === 'reply_record_unavailable' && heldForMs >= REPLY_RECORD_ALERT_AFTER_MS;
      if (!pass.opsAlerted && longHeld) {
        pass.opsAlerted = true;
        pass.opsAlert = alertOpsReplyRecordsUnavailable(how.errorName, 'a lead has been held for it for 30 minutes or more');
      }
    }
  } catch (e) {
    console.error(`[dripWorker] Could not hold enrollment ${enrollment.enrollmentId} for an unreadable reply check:`, withoutAddresses(e));
  }
}

/** B1-M: tells on-call that our record of replies (the outreach stop store) keeps failing. Names no lead or address. Never throws. */
async function alertOpsReplyRecordsUnavailable(errorName: string | undefined, why: string): Promise<void> {
  console.error(`[dripWorker] Reply records unavailable: ${why} (${replyRecordHoldsSinceStart} lead(s) held for it since start, last error ${errorName ?? 'unknown'}); alerting on-call`);
  try {
    const { sendAgentModeOncallAlert } = await import('../utils/agentModeAlerts');
    await sendAgentModeOncallAlert({
      subject: 'Reply records unavailable',
      message: `Drip sequences cannot read or write the outreach stop store (our record of replies), so leads are held and nothing is sent to them until it works: ${why}.`,
      context: { count: replyRecordHoldsSinceStart, errorName: errorName ?? 'unknown' },
      dedupeKey: 'reply-record-unavailable',
      dedupeWindowMs: 60 * 60 * 1000,
    });
  } catch (e) {
    console.error('[dripWorker] Could not alert on-call that reply records are unavailable:', withoutAddresses(e));
  }
}

/**
 * B1-M: every mailbox this enrollment sent from was just read without a failure: a problem of one of those accounts noted on the sequence is over. Cleared once
 * per pass per key, and not when this pass held another lead for it (it is still failing). Never throws.
 */
async function clearRecoveredMailboxes(enrollment: SequenceEnrollment, sequence: DripSequence, pass: MailboxHoldPass, linkedInRead: string[] = []): Promise<void> {
  const holds = sequence.mailboxHolds;
  const accounts: Array<{ provider: MailFailureProvider; accountId: string }> = [
    ...(enrollment.emailSends ?? []).filter((s) => s.provider !== 'resend' && s.accountId).map((s) => ({ provider: s.provider as MailFailureProvider, accountId: s.accountId as string })),
    ...linkedInRead.map((accountId) => ({ provider: 'linkedin' as MailFailureProvider, accountId })),
  ];
  if (!holds || accounts.length === 0) return;
  for (const [key, note] of Object.entries(holds)) {
    if (!note?.held) continue;
    // Only problems of the whole account (a message problem is one lead's, and stays while the account reads fine; our reply record is not an account).
    const ours = ACCOUNT_CLASSES.some((cls) => accounts.some((a) => mailboxHoldKey(cls, a) === key));
    const passKey = `${sequence.sequenceId}|${key}`;
    if (!ours || pass.cleared.has(passKey) || pass.noted.has(passKey)) continue;
    pass.cleared.add(passKey);
    await Promise.resolve()
      .then(() => dripSequenceDb.clearMailboxHold(sequence.sequenceId, key, 'good_read'))
      .catch((e) => console.error(`[dripWorker] Could not clear a recovered mailbox hold of sequence ${sequence.sequenceId}:`, withoutAddresses(e)));
  }
}

/**
 * B1-M: owners whose email about held leads failed or did not answer in time, and the sequences it was about: looked at again in every pass for a few hours,
 * so the email is retried once its hour's lease is out (spec test 15) even when none of those leads is due in that pass. Per process; another server, or a
 * restart, falls back to the leads' own next look.
 */
const pendingMailboxTells = new Map<string, Map<string, number>>();
const PENDING_MAILBOX_TELL_MS = 3 * 60 * 60 * 1000;
/** Tests only: forget the owners whose mailbox-hold email is to be retried (per-process state). */
export const __resetMailboxHoldTellsForTests = (): void => pendingMailboxTells.clear();
/** Sequences not looked at in this pass for want of time: looked at in the next passes (a retry already waiting keeps its own end). */
function lookAgainLater(ownerId: string, sequenceIds: Iterable<string>): void {
  const later = pendingMailboxTells.get(ownerId) ?? new Map<string, number>();
  for (const id of sequenceIds) if (!later.has(id)) later.set(id, Date.now() + PENDING_MAILBOX_TELL_MS);
  if (later.size > 0) pendingMailboxTells.set(ownerId, later);
}

/**
 * B1-M: after the pass, each owner with leads held in it (or with an email to retry) gets one email listing every problem that is due and not told: a sure
 * disconnection of a mailbox at once, anything else once its oldest held lead has waited a day. One paragraph per problem, naming every sequence of theirs it
 * holds leads in. Each problem is claimed per owner (claimOwnerMailboxHoldEmail): never told twice, from two sequences or two servers; once per episode and
 * again at most every 7 days while it lasts. Bounded: the emails of one pass take at most a minute.
 */
async function tellOwnersOfHeldMailboxes(noted: MailboxHoldPass['noted']): Promise<void> {
  const byOwner = new Map<string, Set<string>>();
  for (const { sequenceId, ownerId } of noted.values()) byOwner.set(ownerId, (byOwner.get(ownerId) ?? new Set()).add(sequenceId));
  for (const [ownerId, sequences] of pendingMailboxTells) {
    for (const [sequenceId, until] of sequences) {
      if (until <= Date.now()) sequences.delete(sequenceId);
      else byOwner.set(ownerId, (byOwner.get(ownerId) ?? new Set()).add(sequenceId));
    }
    if (sequences.size === 0) pendingMailboxTells.delete(ownerId);
  }
  if (byOwner.size === 0) return;
  const deadline = Date.now() + HELD_STEP_EMAILS_PER_PASS_MS;
  const visited = new Set<string>();
  for (const [ownerId, sequenceIds] of byOwner) {
    const left = deadline - Date.now();
    if (left <= 0) {
      console.warn(`[dripWorker] Owner emails about held mailboxes took this pass's minute; the rest are tried in the next pass`);
      for (const [owner, ids] of byOwner) if (!visited.has(owner)) lookAgainLater(owner, ids);
      return;
    }
    visited.add(ownerId);
    await tellOwnerOfHeldMailboxes(ownerId, [...sequenceIds], noted, Math.min(HELD_STEP_EMAIL_TIMEOUT_MS, left), deadline);
  }
}

/**
 * B1-M: one owner's email. Which problems still hold anyone, and since when, is read from each sequence's active leads themselves (and this pass's own holds,
 * which an index read may not show yet); a problem that holds nobody is ended. An email that fails or does not answer in time leaves its problems untold,
 * tried again after the hour's lease. Never throws.
 */
async function tellOwnerOfHeldMailboxes(ownerId: string, sequenceIds: string[], noted: MailboxHoldPass['noted'], timeoutMs: number, deadline = Infinity): Promise<void> {
  try {
    // key → the problem across this owner's sequences
    const due = new Map<string, { hold: MailboxHoldToTell; sequences: Array<{ sequenceId: string; name: string }>; news: boolean }>();
    const looked = new Set<string>(); // the sequences read without an error (a pending retry is dropped for them once nothing is left to tell)
    const toldWithinWeek = (at?: string) => !!at && Date.now() - Date.parse(at) < MAILBOX_HOLD_RETELL_MS;
    for (const sequenceId of sequenceIds) {
      // The reads of one pass are bounded by its minute: the sequences left are looked at in the next pass.
      if (Date.now() >= deadline) {
        console.warn(`[dripWorker] Mailbox-hold reads took this pass's minute; the rest are looked at in the next pass`);
        lookAgainLater(ownerId, sequenceIds.slice(sequenceIds.indexOf(sequenceId)));
        break;
      }
      try { // one sequence that cannot be read never stops the owner's email about the others
        const sequence = await dripSequenceDb.getSequence(sequenceId, true);
        if (!sequence?.mailboxHolds || sequence.userId !== ownerId) { looked.add(sequenceId); continue; } // only the sequence's own owner is emailed about it
        const entries = Object.entries(sequence.mailboxHolds);
        // Nothing held and nothing to drop yet: no need to read its leads.
        if (!entries.some(([, n]) => n.held || !toldWithinWeek(n.lastToldAt))) { looked.add(sequenceId); continue; }
        const { items, complete } = await dripSequenceDb.listActiveEnrollmentsForHoldCheck(sequenceId, 10, deadline);
        looked.add(sequenceId);
        const live = new Map<string, { oldest: number; label?: string; sure: boolean }>();
        for (const row of items) {
          const key = mailboxHoldKeyOf(row);
          if (!key) continue;
          const at = Date.parse(row.holdStartedAt ?? row.heldAt ?? ''); // the run of holds, not the current reason: a reason change does not reset the clock
          const was = live.get(key);
          // A row held disconnected by a typed error or a status is sure (a retry of a failed email, with no hold in this pass, still tells it at once).
          const sure = row.heldReason === 'mailbox_disconnected' && !!row.heldDetail && row.heldDetail !== 'regex';
          live.set(key, { oldest: Math.min(was?.oldest ?? Infinity, Number.isFinite(at) ? at : Date.now()), label: was?.label ?? row.heldAccount?.label, sure: (was?.sure ?? false) || sure });
        }
        // The accounts on which some lead is held for a whole-account reason (live, or held in this pass): a disconnection there is not over.
        const accountWide = new Set<string>();
        for (const key of [...live.keys(), ...[...noted.values()].filter((n) => n.sequenceId === sequenceId).map((n) => n.key)]) {
          const [cls, provider, accountId] = key.split('|');
          if ((cls === 'disconnected' || cls === 'busy') && accountId !== '-') accountWide.add(`${provider}|${accountId}`);
        }
        for (const [key, note] of entries) {
          const thisPass = noted.get(`${sequenceId}|${key}`);
          const held = live.get(key);
          const [cls, provider, accountId] = key.split('|') as [MailFailureCls, string, string];
          if (!held && !thisPass) {
            // Nobody is held for it (every active lead was read): the episode is over. Never on a truncated read. A disconnection is not over while a lead is
            // held for another whole-account reason on the same account (a flaky mailbox flipping between a passing 401 and a 5xx would otherwise be told
            // "reconnect" every other day). A note already not held is written again only to drop it once its week is out (clearMailboxHold is idempotent).
            if (cls === 'disconnected' && accountWide.has(`${provider}|${accountId}`)) continue;
            if (complete && (note.held || !toldWithinWeek(note.lastToldAt))) await dripSequenceDb.clearMailboxHold(sequenceId, key, 'clean_read', ownerId);
            continue;
          }
          if (!note.held) continue; // a read of that account succeeded since: the leads still held come back on their next look, and note it again
          // Once per episode, again at most every 7 days while it lasts; a new episode is told only after 7 days since the last email, except a disconnection
          // after the last episode ended by a reconnect or a clean confirm read, more than a day after the last email (the owner must reconnect again: news).
          // A good read of the account by another lead is not enough: Outlook raises its typed revoked error on any 401, passing ones too.
          if (toldWithinWeek(note.toldAt)) continue;
          // The owner was told this week to reconnect this account and a lead is held for that right now: its provider failing as well is no news.
          if (cls === 'busy' && accountId !== '-') {
            const disconnectedKey = `disconnected|${provider}|${accountId}`;
            const heldDisconnected = live.has(disconnectedKey) || noted.has(`${sequenceId}|${disconnectedKey}`);
            if (heldDisconnected && toldWithinWeek(sequence.mailboxHolds[disconnectedKey]?.toldAt)) continue;
          }
          const lastToldMs = note.lastToldAt ? Date.now() - Date.parse(note.lastToldAt) : Infinity;
          const newsAgain = cls === 'disconnected' && lastToldMs > MAILBOX_HOLD_DISCONNECT_RETELL_MS && (note.endedBy === 'reconnect' || note.endedBy === 'clean_read');
          if (toldWithinWeek(note.lastToldAt) && !newsAgain) continue;
          const oldest = Math.min(held?.oldest ?? Infinity, thisPass?.since ?? Infinity);
          // A mailbox disconnection that is sure is told at once; one found by words alone, and a LinkedIn one, after a day like the rest.
          const atOnce = cls === 'disconnected' && provider !== 'linkedin' && (!!thisPass?.sure || !!held?.sure);
          if (!atOnce && Date.now() - oldest < mailboxHoldAlertAfterMs()) continue;
          const kind = (provider === 'gmail' || provider === 'outlook' || provider === 'linkedin' ? provider : 'none') as MailFailureProvider | 'none';
          const label = kind === 'linkedin' ? LINKEDIN_LABEL : held?.label ?? thisPass?.label ?? note.label ?? FALLBACK_MAILBOX_LABEL;
          const problem = due.get(key) ?? { hold: { cls, provider: kind, label }, sequences: [], news: false };
          if (problem.hold.label === FALLBACK_MAILBOX_LABEL && label !== FALLBACK_MAILBOX_LABEL) problem.hold.label = label; // a real address wins
          problem.sequences.push({ sequenceId, name: alertSequenceName(sequence.name) });
          problem.news ||= newsAgain;
          due.set(key, problem);
        }
      } catch (e) {
        console.error(`[dripWorker] Could not read the mailbox holds of sequence ${sequenceId}; its owner is told about the others:`, withoutAddresses(e));
      }
    }
    const pending = pendingMailboxTells.get(ownerId);
    if (due.size === 0) {
      for (const id of looked) pending?.delete(id);
      return;
    }
    // One claim per owner and problem: never two emails about one problem (three sequences on one mailbox, two servers); a week before it is told again (a day
    // for a new disconnection after a reconnect or a clean read). A claim refused now is someone else's email, or one told recently.
    const claimed: Array<{ key: string; lease: string; hold: MailboxHoldToTell; sequences: Array<{ sequenceId: string; name: string }> }> = [];
    for (const [key, p] of due) {
      const lease = await dripSequenceDb.claimOwnerMailboxHoldEmail(ownerId, key, p.news ? MAILBOX_HOLD_DISCONNECT_RETELL_MS : MAILBOX_HOLD_RETELL_MS)
        .catch((e) => { console.error(`[dripWorker] Could not claim the owner email about a mailbox hold:`, withoutAddresses(e)); return null; });
      if (lease) claimed.push({ key, lease, hold: p.hold, sequences: p.sequences });
    }
    if (claimed.length === 0) return; // being sent elsewhere, or told recently (a pending retry stays until its email goes out or its time is up)
    const order: MailFailureCls[] = ['disconnected', 'busy', 'unknown', 'reply_record_unavailable', 'message'];
    claimed.sort((a, b) => order.indexOf(a.hold.cls) - order.indexOf(b.hold.cls));
    const remember = () => {
      const retry = pendingMailboxTells.get(ownerId) ?? new Map<string, number>();
      for (const c of claimed) for (const s of c.sequences) retry.set(s.sequenceId, Date.now() + PENDING_MAILBOX_TELL_MS);
      pendingMailboxTells.set(ownerId, retry);
    };
    const owner = await userDb.getUserById(ownerId);
    if (!owner?.email) return;
    const { subject, paragraphs } = mailboxHoldEmail(claimed.map((c) => ({ hold: c.hold, sequenceNames: c.sequences.map((s) => s.name) })));
    const { emailService } = await import('./emailService');
    // The send is kept: if it answers after the time is up and went out, its problems are still marked told (the leases hold for an hour).
    const sending = Promise.resolve()
      .then(() => emailService.sendEmail(owner.email, subject, paragraphs.join('\n\n'), paragraphs.map((l) => `<p>${escapeHtml(l)}</p>`).join('')))
      .then(async (outcome) => {
        if (outcome === 'failed') return 'failed' as const;
        const bySequence = new Map<string, string[]>();
        for (const c of claimed) {
          await dripSequenceDb.markOwnerMailboxHoldTold(ownerId, c.key, c.lease)
            .catch((e) => console.error(`[dripWorker] Could not mark an owner email about a mailbox hold told:`, withoutAddresses(e)));
          for (const s of c.sequences) bySequence.set(s.sequenceId, [...(bySequence.get(s.sequenceId) ?? []), c.key]);
        }
        for (const [sequenceId, keys] of bySequence) {
          await dripSequenceDb.markMailboxHoldsTold(sequenceId, keys)
            .catch((e) => console.error(`[dripWorker] Could not mark the mailbox holds of sequence ${sequenceId} told:`, withoutAddresses(e)));
          pendingMailboxTells.get(ownerId)?.delete(sequenceId);
        }
        return 'sent' as const;
      })
      .catch((e) => { console.error(`[dripWorker] Owner email about held mailboxes failed:`, withoutAddresses(e)); return 'failed' as const; });
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([sending, new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), timeoutMs); })]).finally(() => clearTimeout(timer));
    const about = [...new Set(claimed.flatMap((c) => c.sequences.map((s) => s.sequenceId)))].join(', ');
    if (outcome !== 'sent') {
      remember();
      console.error(`[dripWorker] Owner email about held mailboxes of ${about} ${outcome === 'late' ? 'did not answer in time' : 'could not be sent'}; tried again in about an hour`);
    } else console.log(`[dripWorker] Told the owner of ${about} about ${claimed.length} mailbox hold problem(s)`);
  } catch (e) {
    console.error(`[dripWorker] Could not tell an owner about held mailboxes:`, withoutAddresses(e));
  }
}

async function sendEmailStep(
  enrollment: SequenceEnrollment,
  step: any,
  user: any,
  msgVars: Record<string, any>,
  lead: any,
  holdUnvalidated: boolean = false,
  /** ENG-3401: the sequence ends on a reply: a Gmail send asks dripSpamReplyCheck right before it goes out (vetoBeforeDispatch). */
  exitOnReply: boolean = false,
  /** The sequence's send window: checked again, and the mailbox's pacing slot taken, right before the send. Null: neither (older sequences). */
  sendWindow: SequenceSendWindow | null = null,
): Promise<SequenceEmailSend | 'do_not_contact' | 'replied_in_spam' | null> {
  // The enrollment's `leadEmail` is its dedup IDENTITY, not necessarily an address: a
  // lead with no email carries its LinkedIn URL there (see sequences.ts
  // enrollmentIdentity). Sending to that would hand a profile URL to the mail provider.
  //
  // Prefer the LIVE row. The identity is frozen at enrolment, so a lead that has GAINED
  // an address since would otherwise have its email step skipped forever and consumed —
  // a silent lost send, which is exactly what this whole change set out to stop. The
  // LinkedIn step already reads the live lead; this makes the two consistent.
  //
  // And the check is a SHAPE, not `includes('@')`: db.ts stores `lead.linkedin`
  // verbatim for anything that is not a personal /in/ profile, so a handle like
  // `@ada-lovelace` passed the old test and reached the mail provider. Shared with the
  // enrol routes so the two cannot disagree about who is reachable.
  const recipient = String(lead?.email ?? enrollment.leadEmail ?? '').trim();
  if (!isReachableEmail(recipient)) {
    console.log(`[dripWorker] Email step ${step.stepNumber} skipped for enrollment ${enrollment.enrollmentId}: lead has no email address`);
    return null;
  }

  // ENG-673: a lead pushed to a customer's Smartlead campaign is being emailed from there. AgentWeb's own sequence must not also write to
  // them (two senders, and Smartlead's unsubscribe and bounce handling would not see these emails). Checked HERE, at send time, not at
  // enrolment, because a lead can be pushed after it was enrolled. The step is skipped like any step the lead cannot receive; LinkedIn
  // steps are unaffected.
  if (isPushedToSmartlead(lead)) {
    console.log(`[dripWorker] Email step ${step.stepNumber} skipped for enrollment ${enrollment.enrollmentId}: lead is being emailed through Smartlead`);
    return null;
  }

  // The same for a lead pushed to the customer's Lemlist campaign (a signed marker only, see lemlistMarkers.ts).
  if (isPushedToLemlist(lead)) {
    console.log(`[dripWorker] Email step ${step.stepNumber} skipped for enrollment ${enrollment.enrollmentId}: lead is being emailed through Lemlist`);
    return null;
  }

  // ENG-3401: before anything is rendered or sent, and before a paid validation is asked for: a step that cannot go out as written is held.
  assertStepRenderable({ ...step, channel: 'email' });

  // ENG-3401: an address email validation has found undeliverable is never emailed; one with no validation result (or a risky one) is held when
  // this enrollment is under the outreach gate.
  // The address, not the row: another copy of it in another list (or a teammate's) may carry an opt-out or a newer result. A lookup that fails, or cannot see
  // all our copies, holds the enrollment whatever it is gated by: an opt-out nobody could read must not be sent past.
  const verdict = await leadAddressVerdicts([enrollment.userId], [recipient]).then((m) => m.get(recipient.toLowerCase())).catch(() => undefined);
  if (verdict?.blocked) return 'do_not_contact';
  if (!verdict || verdict.unsure) throw new OutreachHeldError('unchecked'); // held and looked at again later, not retried every tick as an error
  const trust: EmailTrust = verdict.trust === 'unvalidated' ? emailTrust(lead) : verdict.trust; // no copy with a result found (the index can lag): the lead just read decides
  if (trust === 'undeliverable') {
    console.log(`[dripWorker] Email step ${step.stepNumber} skipped for enrollment ${enrollment.enrollmentId}: the lead's address was found undeliverable by email validation`);
    return null;
  }
  if (holdUnvalidated && trust !== 'deliverable') {
    // A held enrollment would wait for ever if nothing ever validated the address (leads added by a webhook or by Emma are not validated on creation): ask for it, every time the hold is looked at.
    // With the validator out of credits this does nothing (and the on-call has been told), and the hold stays.
    if (trust === 'unvalidated' && heldValidationsInFlight < HELD_VALIDATIONS_MAX) {
      heldValidationsInFlight++; // at most a few at once: hundreds of held leads coming due together must not fan out to the validator and the table (the rest are asked for at their next look)
      void import('./enrichSoLeadValidation')
        .then((m) => (m.isEnrichSoCreditsRecentlyExhausted() ? undefined : m.validateLeadEmailInBackground(enrollment.listId, enrollment.leadId, recipient, enrollment.userId)))
        .catch(() => undefined)
        .finally(() => { heldValidationsInFlight--; });
    }
    throw new OutreachHeldError(trust);
  }

  // Load configured senders for this user
  const senderConfig = await loadSenderConfig(enrollment.userId);

  const subject = substituteVariables(step.subject ?? '', msgVars);
  let bodyHtml = substituteVariables(step.bodyHtml ?? '', msgVars);

  const assetBaseUrl = process.env.EMAIL_ASSET_BASE_URL || 'https://api.agentweb.pro';
  bodyHtml = rewriteS3ImageUrls(bodyHtml, assetBaseUrl);
  bodyHtml = normalizeYoutubeUrls(bodyHtml);

  const CUSTOMER_FRONTEND_URL = process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro';
  // `recipient`, NOT enrollment.leadEmail. The identity is the LinkedIn URL for a lead
  // that had no address at enrolment, and crmPublic's unsubscribe handler compares the
  // `email` param against lead.email — so the link in a cold email 403'd and the
  // recipient could not unsubscribe. This became reachable the moment the email step
  // started sending to the live address instead of skipping.
  // ENG-3401: signed, and with the one-click header, as group and direct sends are. Only a verified signature opts the person out of every list of this
  // customer: an unsigned link marked just this row, so they could still be emailed from another list.
  const unsubscribeIds = { listId: enrollment.listId, leadId: enrollment.leadId, email: recipient };
  const unsubscribeUrl = signUnsubscribeUrl({ baseUrl: CUSTOMER_FRONTEND_URL, ...unsubscribeIds });
  const unsubscribeHeaders = listUnsubscribeHeaders(signOneClickUnsubscribeUrl({ baseUrl: process.env.BACKEND_URL || 'https://api.agentweb.pro', ...unsubscribeIds }));
  // CAN-SPAM: the account's company mailing address goes in the same footer. A sequence that is already active keeps sending without one (activation
  // needs it; see routes/sequences.ts), and that is logged here and shown on the sequence (mailingAddressMissing).
  let mailingAddress: string | null = null;
  try {
    mailingAddress = await getMailingAddress(enrollment.userId);
    if (!mailingAddress) console.warn(`[dripWorker] Enrollment ${enrollment.enrollmentId} of sequence ${enrollment.sequenceId}: user ${enrollment.userId} has no company mailing address; sending without it`);
  } catch (error) {
    console.warn(`[dripWorker] Enrollment ${enrollment.enrollmentId} of sequence ${enrollment.sequenceId}: company mailing address of user ${enrollment.userId} could not be read (${(error as Error)?.name ?? 'Error'}); sending without it`);
  }
  bodyHtml = injectUnsubscribeUrl(bodyHtml, unsubscribeUrl, undefined, mailingAddress);

  const sender = resolveStepSender(step, senderConfig, user);

  if (!sender) {
    console.error(`[dripWorker] Skipping enrollment ${enrollment.enrollmentId}: user ${enrollment.userId} has no email sender configured`);
    throw new Error(`No email sender configured for user ${enrollment.userId}`);
  }

  if (sendWindow) {
    // After every check that can skip or hold this step (so a skipped step costs no slot), before the claim renewal and the daily-limit reservation in
    // sendAsSender (so a deferred step uses neither).
    const now = Date.now();
    const decision = sendWindowDecision(sendWindow, lead, new Date(now));
    const target = pacingTarget(sender, senderConfig.senders, new Date(now));
    const gap = pacingGapMs(sendWindow, target); // null: not paced (a limit of 0 is refused by sendAsSender as before; a Resend sender with no limit)
    if (!decision.inside) {
      throw new SendWindowDeferredError(gap === null
        ? windowRetryAt(decision.nextAt, sendWindow)
        : queuedWaitUntil(enrollment.enrollmentId, enrollment.userId, target.key, decision.nextAt.getTime(), gap, sendWindow, lead));
    }
    if (gap !== null) {
      const slot = await claimSendSlot(pacingStore(), enrollment.userId, target.key, gap, now);
      if (!slot.ok) throw new SendPacedError(queuedWaitUntil(enrollment.enrollmentId, enrollment.userId, target.key, slot.retryAt, gap, sendWindow, lead));
    }
  }

  // Graph's sendMail returns no id, so an Outlook send carries one we choose.
  const correlationId = sender.senderProvider === 'outlook' ? uuidv4() : undefined;
  // A follow-up to the lead's previous email from this mailbox goes out as a real reply in its thread; anything else is a new email with no "Re:"
  // (sequenceFollowUpThread). Before the claim renewal, which stays the last thing before the send. Never throws.
  const followUp = await planFollowUp({
    userId: enrollment.userId, enrollmentId: enrollment.enrollmentId, sends: enrollment.emailSends, sender, recipient, stepSubject: subject,
    sequenceId: enrollment.sequenceId, stepNumber: Number(step.stepNumber), msgVars,
  });
  await holdClaimForSend(enrollment, 'email'); // ENG-3261: the last thing before the send
  let sendResult;
  try {
    sendResult = await sendAsSender(enrollment.userId, sender, {
      to: recipient,
      subject: followUp.subject,
      html: bodyHtml,
      headers: unsubscribeHeaders,
      outreach: true,
      activityKey: `drip:${enrollment.enrollmentId}:${step.stepNumber}`, // HubSpot activity sync: a step sent twice is logged once
      ...(correlationId ? { correlationId } : {}),
      // ENG-3401: after every check of this pass and of sendAsSender (pause, daily limit), right before Gmail is called: a proven reply of the lead that Gmail
      // filed in Spam stops this send. Fail-open: an error or timeout of that check sends exactly as without it. Gmail only; Outlook and Resend are untouched.
      ...(exitOnReply && sender.senderProvider === 'gmail' ? { vetoBeforeDispatch: async () => (await findProvenSpamReply(enrollment)) !== null } : {}),
      ...(followUp.replyThread ? { replyThread: followUp.replyThread } : {}),
    });
  } catch (error) {
    if ((error as Error)?.name === 'SendVetoedError') return 'replied_in_spam'; // sendAsSender's SendVetoedError: nothing was sent (read by name, as suites that stub sendAsSender have no such class)
    console.error(`[dripWorker] Send failed for step ${step.stepNumber} of enrollment ${enrollment.enrollmentId}:`, withoutAddresses(error));
    if (error instanceof SenderAddressNotAllowedError) {
      const senderId = String(sender.id ?? '');
      refusedAt.set(error, { key: heldNoteKey(step, senderId), wording: heldStepKey(step), configured: String(step.senderId ?? ''), stepNumber: Number(step.stepNumber) || enrollment.currentStep + 1, senderId });
    }
    throw error;
  }

  console.log(`[dripWorker] Sent email step ${step.stepNumber} of enrollment ${enrollment.enrollmentId} via ${sendResult.provider} (id: ${sendResult.messageId})`);
  return withSender(String(sender.id ?? ''), {
    provider: sendResult.provider,
    messageId: sendResult.messageId,
    to: recipient,
    ...(sender.connectedAccountId ? { accountId: sender.connectedAccountId } : {}),
    ...(sendResult.threadId ? { threadId: sendResult.threadId } : {}),
    ...(correlationId ? { correlationId } : {}),
  });
}

/**
 * The cheap look before the reply checks, for an email step of a sequence with a send window: when the step should wait (an ISO time), or null to go on.
 * Outside the window → its next opening; inside with the mailbox's pacing slot taken → when it frees. Either way, for a paced mailbox, the enrollment
 * takes the mailbox's next queue position (queuedWaitUntil), so a backlog is spread over its slots instead of all waking at the same time. Anything
 * it cannot read (the lead, the senders) → null: the reply checks run and sendEmailStep decides, as it always does.
 */
async function sendWindowPreGate(enrollment: SequenceEnrollment, step: SequenceStep | undefined, window: SequenceSendWindow): Promise<string | null> {
  if (!step || String(step.channel ?? 'email').trim().toLowerCase() === 'linkedin') return null; // LinkedIn steps keep their own pacing and waits
  const lead = await crmDb.getLeadById(enrollment.listId, enrollment.leadId).catch(() => null);
  if (!lead) return null; // gone or unreadable: the checks below deal with it
  // A step that will be skipped (no address, or the lead is emailed from Smartlead or Lemlist) neither waits for the window nor for a slot: it is passed
  // over now, as before, and the lead's next step (a LinkedIn one, say) is not held up.
  if (!isReachableEmail(String((lead as any).email ?? enrollment.leadEmail ?? '').trim()) || isPushedToSmartlead(lead) || isPushedToLemlist(lead)) return null;
  const now = Date.now();
  const decision = sendWindowDecision(window, lead, new Date(now));
  try {
    const config = await loadSenderConfig(enrollment.userId);
    const sender = resolveStepSender(step, config, null);
    const target = sender ? pacingTarget(sender, config.senders, new Date(now)) : null;
    const gap = target ? pacingGapMs(window, target) : null;
    if (!decision.inside) return target && gap !== null ? queuedWaitUntil(enrollment.enrollmentId, enrollment.userId, target.key, decision.nextAt.getTime(), gap, window, lead) : windowRetryAt(decision.nextAt, window);
    if (!target || gap === null) return null;
    const freesAt = await peekSendSlot(pacingStore(), enrollment.userId, target.key, now, gap);
    return freesAt === null ? null : queuedWaitUntil(enrollment.enrollmentId, enrollment.userId, target.key, freesAt, gap, window, lead);
  } catch {
    return decision.inside ? null : windowRetryAt(decision.nextAt, window);
  }
}

/** ENG-3401: remembers which sender a send went out through (for clearing held-step notes), without changing the record that is stored. */
function withSender(senderId: string, send: SequenceEmailSend): SequenceEmailSend {
  sentVia.set(send, senderId);
  return send;
}

/**
 * The sender an email step goes out through: the one it names, or (none named; an empty id means none, as the save says) the default sender.
 * ENG-3401: a named sender that no longer exists is never replaced by another address; it throws and the step is held.
 */
function resolveStepSender(
  step: Pick<SequenceStep, 'senderId' | 'stepNumber'>,
  config: { senders: CrmSender[]; defaultSenderId: string | null },
  user: Parameters<typeof legacyDefaultSender>[0],
): CrmSender | null {
  if (step.senderId) {
    const named = config.senders.find((s) => s.id === step.senderId);
    if (!named) throw new UnknownStepSenderError(step.stepNumber);
    return named;
  }
  return config.senders.find((s) => s.id === config.defaultSenderId) ?? legacyDefaultSender(user);
}

/**
 * When the wait of the due LinkedIn step began, time the sequence was paused left out, however short or long: the start moves on by what the sequence's
 * paused total grew by since the wait was last written. Anew when nobody looked at the step for a day (the worker was down, or a wait from before the paused
 * total was kept), and when the wait was for another step (steps were put in or taken out above it).
 */
function linkedInWaitStart(enrollment: SequenceEnrollment, sequence: DripSequence): number {
  const since = Date.parse(enrollment.linkedInWaitSince ?? '');
  const unattended = Date.now() - Date.parse(enrollment.nextSendAt) > 24 * 60 * 60 * 1000;
  const sameStep = enrollment.linkedInWaitStep === enrollment.currentStep;
  if (!Number.isFinite(since) || since > Date.now() || unattended || !sameStep) return Date.now();
  const total = sequence.pausedMs ?? 0;
  const paused = total - (enrollment.linkedInWaitPausedMs ?? total);
  return Math.min(Date.now(), since + (Number.isFinite(paused) && paused > 0 ? paused : 0));
}

/** Why a LinkedIn write was held by the shared gate, in the owner's words: the daily limit, the hourly pace, or our own table. */
function deferredWhy(err: LinkedInWriteDeferredError): string {
  if (err.gate === 'daily_volume') return LIMIT_USED_UP;
  if (err.gate === 'write_pacer') return 'your LinkedIn account had sent as many as it may in an hour';
  return 'it could not be checked or sent because of a technical problem';
}

/**
 * ENG-3261: a LinkedIn step, and for how long it may hold up the steps after it. A connection request waits at most LINKEDIN_STEP_MAX_WAIT_MS, whatever is in
 * its way, and is then passed over; every attempt, the last one too, first tries to send. In a sequence with a connection-request step the same bound holds
 * for a message the lead cannot get yet (not connected, or no account to send from). A sequence with messages only keeps waiting, as before.
 */
async function runLinkedInStep(
  enrollment: SequenceEnrollment,
  sequence: DripSequence,
  step: SequenceStep,
  lead: any,
  msgVars: Record<string, any>,
  /** What holds a message step on this pass, found before the exit checks (see linkedInMessageHold). */
  held: unknown = null,
): Promise<LinkedInStepOutcome> {
  const invite = isInviteStep(step);
  if (!invite && step.linkedInAction && step.linkedInAction !== 'message') {
    console.error(`[dripWorker] LinkedIn step ${step.stepNumber} skipped for enrollment ${enrollment.enrollmentId}: unknown action`);
    return { delivered: false, note: 'LinkedIn step not sent: its action is not known.' };
  }
  try {
    if (!invite) {
      // In a sequence with a connection request, a message goes to the profile the request went to, also one found in a custom field.
      const invites = hasInviteStep(sequence.steps);
      const profile = invites && !canonicalLinkedInProfile(lead?.linkedin) ? leadLinkedInProfile(lead) : null;
      const delivered = await sendLinkedInStep(enrollment, step, profile ? { ...lead, linkedin: profile } : lead, msgVars, { invites, held, sequenceOwnerId: sequence.userId });
      return { delivered, ...(!delivered && invites ? { note: 'LinkedIn message not sent: this contact has no personal LinkedIn profile saved.' } : {}) };
    }
    return await sendLinkedInInviteStep({
      enrollment, step, lead, msgVars,
      resolveAccount: () => resolveStepLinkedInAccount(enrollment, step),
      pace: (accountId) => paceDripLinkedInWrite(enrollment.userId, accountId, 'send-invite'),
      // ENG-3401: the outreach pause is asked again right before the request (the exit checks before it can take seconds).
      stillWanted: async () => { await assertOutreachNotPaused([enrollment.userId, sequence.userId], 'sequence'); return stillWanted(enrollment, step); },
    });
  } catch (err: any) {
    if (err instanceof OutreachPausedError) throw err; // ENG-3401: a pause holds the step (processDueEnrollments); it is never a wait or a pass-over
    // ENG-3261: a message step done with now (the profile is gone or someone else's, the person cannot get messages, another refusal about them, a send
    // LinkedIn did not confirm).
    if (err instanceof LinkedInMessagePassOver) return { delivered: false, note: err.note };
    // The send was called and did not answer clearly: it may have gone out, so it counts as sent (never sent again), with a note that it was not confirmed.
    if (err instanceof LinkedInMessageMaybeSent) return { delivered: true, note: err.note };
    if (err instanceof LinkedInStepWaitError && err.tellNow) await recordStepNote(enrollment, step, err.tellNow, true);
    // Every wait carries the sequence's paused total it was judged against, also one that is not bounded and goes out as it came.
    if (err instanceof LinkedInStepWaitError && err.pausedMs === undefined) err.pausedMs = sequence.pausedMs ?? 0;
    const notAccepted = !!err?.message?.includes('not a 1st-degree connection');
    const noAccount = err instanceof NoOwnLinkedInAccountError || err instanceof PinnedLinkedInAccountNotConnectedError;
    // A message with no account of the owner's own to send it from waits the same 3 days in any sequence, then is passed over with a note.
    // In a sequence with a request, a message step waits at most 3 days also as the last step: never a 6-hour loop without end.
    const bounded = invite || noAccount || (hasInviteStep(sequence.steps) && (notAccepted || err instanceof LinkedInStepWaitError));
    if (!bounded) throw err;
    const why = err instanceof LinkedInStepWaitError ? err.why
      : notAccepted ? 'this person is not connected to you yet'
        : noAccount ? NOT_CONNECTED
          : err instanceof LinkedInWriteDeferredError ? deferredWhy(err)
            : 'it could not be checked or sent because of a technical problem';
    const since = linkedInWaitStart(enrollment, sequence);
    const left = since + LINKEDIN_STEP_MAX_WAIT_MS - Date.now();
    if (left <= 0) {
      console.warn(`[dripWorker] LinkedIn step ${step.stepNumber} passed over for enrollment ${enrollment.enrollmentId} after waiting since ${enrollment.linkedInWaitSince}: ${err?.message}`);
      return { delivered: false, note: `${invite ? 'Connection request' : 'LinkedIn message'} not sent after 3 days of trying: ${why}.` };
    }
    // Not connected yet: looked at again in 6 hours, from the connection list only; spread over half an hour, so a list enrolled at once does not come due at once.
    const retryMs = err instanceof LinkedInStepWaitError ? err.retryMs
      : notAccepted ? 6 * 60 * 60 * 1000 + (invite ? 0 : Math.floor(Math.random() * 30 * 60 * 1000))
        : noAccount ? PINNED_ACCOUNT_SNOOZE_MS : LINKEDIN_PACER_DEFER_MS;
    const wait = new LinkedInStepWaitError(why, Math.min(retryMs, left), err);
    wait.since = since;
    wait.pausedMs = sequence.pausedMs ?? 0;
    throw wait;
  }
}

/**
 * Nothing changed since this pass began: the enrollment and the sequence still run, the enrollment is at the same step and the step reads the same, the lead
 * still meets the sequence's condition, and has not opted out, gone, replied (to this sequence, or to any outreach of ours by the reply rule) or been invited by
 * hand.
 */
async function stillWanted(enrollment: SequenceEnrollment, step: SequenceStep): Promise<boolean> {
  const [current, sequence, lead] = await Promise.all([
    dripSequenceDb.getEnrollment(enrollment.enrollmentId, { consistentRead: true }),
    dripSequenceDb.getSequence(enrollment.sequenceId),
    crmDb.getLeadById(enrollment.listId, enrollment.leadId, { consistentRead: true }) as Promise<any>,
  ]);
  // ENG-3261: and this pass still holds its claim. One that outlived it (another server took it over and may be sending this very step) sends nothing: its
  // wait is then refused too, and the server holding the claim decides the step.
  if (!rowHoldsPass(current, passGuard(enrollment)) || sequence?.status !== 'active') return false;
  if (!lead || isDoNotContact(lead) || lead.linkedInInviteSentAt) return false;
  if (sequence.enrollmentCondition && !evaluateCondition(sequence.enrollmentCondition, lead)) return false;
  if (!sameStepToSend(sequence.steps[enrollment.currentStep], step)) return false;
  if (await checkExitConditions(enrollment, sequence)) return false;
  // ENG-3261: and the person has not replied to any outreach of ours since the pass read that (ENG-3401's reply rule, read again on the fresh lead, by everyone on
  // its profile as for any LinkedIn step). Stopped, or not readable now: not wanted from this pass, the CHANGED wait; the next pass reads the rule itself and
  // exits as replied, or waits.
  if (await isEnrollmentStopped(enrollment, lead, { linkedin: true }).catch(() => true)) return false;
  // ENG-3261: last, the pass renews its claim, as before an email or a message (holdClaimForSend): the request that follows cannot be started by another
  // server for a stale window. Refused (the claim was taken over since the read above), it is not wanted from this pass: the CHANGED wait, refused in turn.
  return renewClaimForSend(enrollment);
}

/**
 * The step still sends the same thing, the same way: compared by the fields that decide that, not by the text of two reads (the order of keys in a stored
 * item is not fixed, and a field that changes nothing, such as a spam-check time, must not hold a request back).
 */
const SENT_FIELDS = ['stepId', 'channel', 'linkedInAction', 'messageText', 'linkedInAccountId', 'onNoteRefused', 'subject', 'bodyHtml', 'senderId'] as const;
export function sameStepToSend(a: SequenceStep | undefined, b: SequenceStep | undefined): boolean {
  if (!a || !b) return false;
  return SENT_FIELDS.every((k) => (a[k] ?? null) === (b[k] ?? null));
}

/** Attempts at adding a step note when other servers keep adding theirs to the same list meanwhile. */
const STEP_NOTE_ATTEMPTS = 3;

/**
 * Tells the owner, on the enrollment and on the contact's timeline, why a step was passed over or did not go out as written. Never fails the step.
 * `delivered`: the step went out, or may have (see passGuard); a hold note, or the note of a step passed over, needs this pass's claim.
 */
async function recordStepNote(enrollment: SequenceEnrollment, step: SequenceStep, note: string, hold = false, delivered = false): Promise<void> {
  const stepNumber = enrollment.currentStep + 1;
  const guard = passGuard(enrollment, hold || !delivered);
  const at = new Date().toISOString();
  try {
    // Added to the list as it is on the row (ENG-3261): the write lands only while the row still has the notes it was built on, so a note another server
    // added at the same time is never dropped. When it changed, the row is read again: moved on, nothing is written; told already, nothing is added.
    let notes = enrollment.stepNotes ?? [];
    for (let attempt = 0; attempt < STEP_NOTE_ATTEMPTS; attempt++) {
      const told = notes.filter((n) => n.stepNumber === stepNumber);
      // One final note per step (told already, by a pass that died before it could go on); a note told while the step waits does not stop the final one.
      if (told.some((n) => !n.hold) || (hold && told.length > 0)) return;
      const stepNotes = [...notes, { stepNumber, stepName: step.name, note, at, ...(hold ? { hold: true } : {}) }];
      if ((await dripSequenceDb.setEnrollmentStepNotes(enrollment.enrollmentId, stepNotes, guard, notes.length)) !== false) {
        enrollment.stepNotes = stepNotes; // a final note in this same pass keeps this one
        await crmDb.addLeadEngagement(enrollment.listId, enrollment.leadId, {
          eventType: 'linkedin.sequence.note',
          eventData: { message: `${note} (Sequence step ${stepNumber})`, sequenceId: enrollment.sequenceId }, // no sequence name: db.ts scans this text for words like "reply" and marks the contact engaged
          createdAt: at,
        });
        return;
      }
      const row = await dripSequenceDb.getEnrollment(enrollment.enrollmentId, { consistentRead: true });
      if (!rowHoldsPass(row, guard)) return; // moved on (or the claim is another server's now): that server tells the owner
      notes = row?.stepNotes ?? [];
    }
    console.warn(`[dripWorker] Step note of enrollment ${enrollment.enrollmentId} not recorded: its notes kept changing`);
  } catch (err: any) {
    console.warn(`[dripWorker] Step note of enrollment ${enrollment.enrollmentId} not recorded: ${err?.message}`);
  }
}

/**
 * The account a LinkedIn step sends from: the pinned one, always (gone: the step waits, and the owner is told); for a step without a pin, the one that already
 * wrote to this lead (the conversation is there), else one of the owner's own. Never one from the site-wide shared pool: nothing goes out under a stranger's name.
 */
async function resolveStepLinkedInAccount(enrollment: SequenceEnrollment, step: SequenceStep): Promise<string> {
  if (!step.linkedInAccountId && enrollment.linkedInAccountId) {
    const { resolveLinkedInAccountForWrite } = await import('./agentMode/linkedInDailyVolumeGate');
    if (await resolveLinkedInAccountForWrite(enrollment.userId, enrollment.linkedInAccountId)) return enrollment.linkedInAccountId;
  }
  if (step.linkedInAccountId) {
    // ENG-2205: a pinned account must be the sequence owner's own or org-shared one. Checked here
    // as well as on sequence write because sequences saved before that check may name any account.
    // A config problem, so it throws (retried once the user fixes the step) rather than skipping.
    const { resolveLinkedInAccountForWrite } = await import('./agentMode/linkedInDailyVolumeGate');
    if (!(await resolveLinkedInAccountForWrite(enrollment.userId, step.linkedInAccountId))) {
      console.error(`[dripWorker] LinkedIn step ${step.stepNumber} for enrollment ${enrollment.enrollmentId}: pinned account is not connected to user ${enrollment.userId}`);
      throw new PinnedLinkedInAccountNotConnectedError(step.stepNumber, enrollment.userId);
    }
    return step.linkedInAccountId;
  }
  const accountId = await linkedInOutreachService.resolveAccountId(enrollment.userId, { ownOnly: true });
  if (!accountId) throw new NoOwnLinkedInAccountError(enrollment.userId);
  return accountId;
}

/**
 * ENG-3261: right before an email or LinkedIn message is sent, the pass renews its own claim on the enrollment, only while the row is still active, at this
 * step and under this pass's claim. A pass that outlived its claim (another server took it after the stale window, is sending this step now, or already sent
 * it and moved on) is refused and sends nothing: PassNotHeldError, nothing written. Renewed, the claim cannot be taken for another stale window, so no
 * other server can start this step while this send runs. The pass's copy keeps the renewed claim: its later writes are made under it.
 */
async function holdClaimForSend(enrollment: SequenceEnrollment, what: string): Promise<void> {
  if (!(await renewClaimForSend(enrollment))) throw new PassNotHeldError(enrollment.enrollmentId, what);
}

/** The renewal itself: true and the pass's copy keeps the renewed claim, or false when refused (nothing written). */
async function renewClaimForSend(enrollment: SequenceEnrollment): Promise<boolean> {
  const renewAt = new Date(Date.now()).toISOString();
  if ((await dripSequenceDb.renewEnrollmentClaim(enrollment.enrollmentId, passGuard(enrollment), renewAt)) === false) return false;
  enrollment.claimedAt = renewAt;
  return true;
}

async function sendLinkedInStep(
  enrollment: SequenceEnrollment,
  step: any,
  lead: any,
  msgVars: Record<string, any>,
  /** `invites`: the sequence has a connection-request step (ENG-3261): whether they are connected is decided on our own records, not by profile views. */
  /** `sequenceOwnerId`: the sequence's owner, whose account's outreach pause is asked too (ENG-3401), as before a connection request. */
  opts: { invites?: boolean; held?: unknown; sequenceOwnerId?: string } = {},
): Promise<boolean> {
  // SEND THE CANONICAL URL, NOT THE RAW FIELD.
  //
  // Must be a PERSONAL profile. db.ts stores `lead.linkedin` verbatim for anything that
  // is not a /in/ URL — company and school pages, handles, free text from a CSV — and
  // sendMessage throws on those. That throw is not a lead-data skip, so it retried
  // forever: the exact failure this whole change set out to kill, surviving in the one
  // case the emptiness check does not catch.
  //
  // The predicate normalises before judging (it strips query/fragment and lower-cases),
  // so it accepts `?originalSubdomain=uk`, `#about` and `/IN/Ada`. Gating on the
  // normalised value and then sending the RAW one reopened that same retry-forever jam
  // on every URL the widening newly admitted: linkedInOutreachService.getLinkedInProfile
  // does a plain case-sensitive `split('/in/')` and passes the tail to Unipile verbatim,
  // so the raw value arrives as `ada?originalSubdomain=uk` (404) or, for `/IN/Ada`,
  // fails `parts.length < 2` and throws outright. leadLinkedinCanonicalizer exists
  // because pre-ENG-787 rows hold exactly these shapes, so the population is real.
  //
  // Take the value the predicate actually validated.
  const linkedInUrl = canonicalLinkedInProfile(lead?.linkedin);
  if (!linkedInUrl) {
    // A LEAD-DATA gap, not a failure. Throwing here rethrew out of processEnrollment, so the
    // enrollment retried this step forever and never reached the steps it COULD receive.
    // The configuration throws below are deliberately left as throws: retrying those is
    // correct, because they start working the moment the user fixes the config.
    console.log(`[dripWorker] LinkedIn step ${step.stepNumber} skipped for enrollment ${enrollment.enrollmentId}: lead has no personal LinkedIn profile URL (${String(lead?.linkedin ?? '').trim() || 'empty'})`);
    return false;
  }
  if (opts.invites && opts.held) throw opts.held; // held before the exit checks: not sent on this pass, whatever changed since

  const accountId = await resolveStepLinkedInAccount(enrollment, step);

  assertStepRenderable({ ...step, channel: 'linkedin' }); // ENG-3401: before the daily slot is reserved and anything is sent
  const messageText = substituteVariables(step.messageText ?? '', msgVars);
  if (!messageText.trim()) {
    throw new Error(`LinkedIn step ${step.stepNumber} has empty message text`);
  }

  // ENG-3261: in a sequence with a request, nothing goes to LinkedIn for a person who is not on the connection list (see linkedInMessageTarget). A message
  // LinkedIn refused as written is not sent again until the step is edited; held with no call, at most 3 days.
  const written = opts.invites ? stepTextHash(step) : '';
  const fault = enrollment.linkedInMessageFault;
  if (opts.invites && fault?.step === enrollment.currentStep && fault.of === written) throw heldAsWritten(fault.code);
  let providerId = opts.invites ? (await linkedInMessageTarget(enrollment, linkedInUrl, accountId)) ?? undefined : undefined;
  if (opts.invites) holdIfBackingOff(accountId); // checked again right before the send, and before any of the account's budget is taken
  // On the list by the address under an id of another form: one profile read for the id, counted in the account's reads for the pass.
  const failureKey = `${enrollment.enrollmentId}|${enrollment.currentStep}`;
  if (opts.invites && !providerId) providerId = await linkedInIdFromProfile(linkedInUrl, accountId, failureKey);

  const releaseSlot = await paceDripLinkedInWrite(enrollment.userId, accountId, 'send-message');
  // ENG-3261: a reply is looked up on the account that wrote (also after a send that may have gone out). Never fails the step.
  const recordWriter = async (): Promise<void> => {
    try {
      await dripSequenceDb.setEnrollmentLinkedInSender(enrollment.enrollmentId, { accountId, senderMemberId: await accountMemberId(accountId) });
    } catch { /* non-critical */ }
  };

  try {
    await assertOutreachNotPaused([enrollment.userId, opts.sequenceOwnerId], 'sequence'); // ENG-3401: asked again right before the message (the exit checks can take seconds), for the enrollment's and the sequence owner's accounts, like the request
    await holdClaimForSend(enrollment, 'LinkedIn message'); // ENG-3261: the last thing before the send
  } catch (err) {
    try { await releaseSlot(); } catch { /* the slot comes back with its window */ } // nothing was sent: the daily slot is given back
    throw err;
  }

  try {
    if (!opts.invites) await linkedInOutreachService.sendMessage(accountId, linkedInUrl, true, messageText);
    // Only the send itself is timed: one that has not answered in time may still arrive, and is never sent again (see linkedInMessageRefusal).
    else await linkedInOutreachService.sendMessage(accountId, providerId as string, false, messageText, { targetChecked: true, sendTimeoutMs: LINKEDIN_SEND_TIMEOUT_MS });
  } catch (err) {
    if (!opts.invites) {
      // ENG-2529: a send that failed must not keep its daily slot, or a repeatedly failing
      // enrollment drains the account's daily budget with nothing sent. (The hourly pace it used is not given back: it was a real call to LinkedIn.)
      await releaseSlot();
      throw err;
    }
    const refusal = linkedInMessageRefusal(err, accountId, failureKey);
    if (refusal instanceof LinkedInMessageMaybeSent) {
      // It may be out: it keeps its daily slot, and the conversation is watched as after a send.
      await recordWriter();
      if (!enrollment.linkedInProviderId && providerId) await dripSequenceDb.setEnrollmentLinkedInProviderId(enrollment.enrollmentId, providerId).catch(() => {});
      throw refusal;
    }
    await releaseSlot();
    const code = refusedAsWritten(err);
    if (code) await dripSequenceDb.setLinkedInMessageFault(enrollment.enrollmentId, { step: enrollment.currentStep, of: written, code }).catch(() => {});
    throw refusal;
  }
  console.log(`[dripWorker] Sent LinkedIn step ${step.stepNumber} to ${linkedInUrl} (account: ${accountId})`);
  await recordWriter();

  // Cache the provider_id so reply-exit checks don't need to re-resolve the URL
  if (!enrollment.linkedInProviderId && providerId) {
    await dripSequenceDb.setEnrollmentLinkedInProviderId(enrollment.enrollmentId, providerId).catch(() => {});
  } else if (!enrollment.linkedInProviderId) {
    try {
      const providerId = await linkedInOutreachService.resolveProviderId(linkedInUrl, true, accountId);
      if (providerId) await dripSequenceDb.setEnrollmentLinkedInProviderId(enrollment.enrollmentId, providerId);
    } catch { /* non-critical */ }
  }
  return true;
}

/**
 * ENG-2529: every drip LinkedIn write goes through the same gate as the agent tool and CRM routes.
 * The last check before a write: an account that is not the sequence owner's own, or shared with
 * them in their organization, is refused here whatever chose it.
 * Throws LinkedInWriteDeferredError on refusal so the caller never sends.
 */
export async function paceDripLinkedInWrite(userId: string, accountId: string, action: 'send-message' | 'send-invite'): Promise<() => Promise<void>> {
  const { resolveLinkedInAccountForWrite, paceLinkedInWrite, releaseLinkedInDailySlot } = await import('./agentMode/linkedInDailyVolumeGate');
  const resolved = await resolveLinkedInAccountForWrite(userId, accountId);
  if (!resolved) throw new NoOwnLinkedInAccountError(userId);
  const paced = await paceLinkedInWrite(action, resolved, accountId);
  if (paced.refusal) {
    throw new LinkedInWriteDeferredError(paced.refusal.gate, paced.refusal.error.split('\n')[0], accountId, paced.refusal.retryAfterMs);
  }
  return () => releaseLinkedInDailySlot(action, resolved, accountId, paced.reservedWindowStartedAt);
}

/** ENG-3261: the step text a refusal "as written" is kept against: the step must be edited before it is sent again. */
function stepTextHash(step: SequenceStep): string {
  return createHash('sha256').update(String(step.messageText ?? '')).digest('hex').slice(0, 32);
}

/**
 * ENG-3261: in a sequence with a request, what holds the due LinkedIn message step on this pass, decided on our own records with no LinkedIn call: the
 * account's back-off, the message LinkedIn refused as written (unchanged since), the profile being someone else's, no account to send from, or the person
 * not on the connection list. Null when it may go (or this cannot be told now: the step then decides as usual, after the reply check).
 */
async function linkedInMessageHold(enrollment: SequenceEnrollment, sequence: DripSequence): Promise<unknown> {
  const step = sequence.steps?.[enrollment.currentStep];
  if (!step || !hasInviteStep(sequence.steps) || isInviteStep(step) || String(step.channel ?? '').trim().toLowerCase() !== 'linkedin') return null;
  if (step.linkedInAction && step.linkedInAction !== 'message') return null;
  const fault = enrollment.linkedInMessageFault;
  if (fault?.step === enrollment.currentStep && fault.of === stepTextHash(step)) return heldAsWritten(fault.code);
  let lead: any;
  try {
    lead = await crmDb.getLeadById(enrollment.listId, enrollment.leadId);
  } catch {
    return null;
  }
  const url = canonicalLinkedInProfile(lead?.linkedin) ?? canonicalLinkedInProfile(leadLinkedInProfile(lead));
  if (!url) return null; // the step passes over with its own note
  try {
    const accountId = await resolveStepLinkedInAccount(enrollment, step);
    await linkedInMessageTarget(enrollment, url, accountId);
    // Room to send now, read only (nothing reserved): a lead waiting on the account's daily limit or hourly pace is not read on LinkedIn at every look.
    const { resolveLinkedInAccountForWrite, peekLinkedInWriteRoom } = await import('./agentMode/linkedInDailyVolumeGate');
    let resolved: Awaited<ReturnType<typeof resolveLinkedInAccountForWrite>>;
    try {
      resolved = await resolveLinkedInAccountForWrite(enrollment.userId, accountId);
    } catch {
      return null; // cannot be told now: the step decides as usual, after the reply check
    }
    if (!resolved) return new NoOwnLinkedInAccountError(enrollment.userId);
    const full = peekLinkedInWriteRoom('send-message', resolved, accountId);
    return full ? new LinkedInWriteDeferredError(full.gate, full.reason, accountId, full.gate === 'daily_volume' ? full.retryAfterMs : undefined) : null;
  } catch (err) {
    return err;
  }
}

async function checkExitConditions(
  enrollment: SequenceEnrollment,
  sequence: DripSequence,
  /** `skipLinkedInReply`: the step will not go out on this pass (ENG-3261), so its LinkedIn conversation is not read; the reply watch covers it. */
  opts: { skipLinkedInReply?: boolean; onLinkedInRead?: (accountIds: string[]) => void } = {},
): Promise<{ exit: 'converted' | 'engagement' | 'unsubscribed' | 'bounced'; cause?: NativeMailVerdict['cause'] } | null> {
  const { exitConditions } = sequence;

  // Fetch lead once — needed for lifecycle, unsubscribe AND the engagement key.
  // onEmailEngagement was NOT in this condition, so for a sequence configured with only
  // that exit the lead was null and the engagement lookup fell back to the enrollment
  // identity — which for an address-less lead is its LinkedIn URL, and matches no Resend
  // event. The exit could never fire.
  let lead: any = null;
  let leadReadFailed = false;
  if (
    exitConditions.onLifecycleChange?.length
    || exitConditions.onUnsubscribe
    || exitConditions.onEmailEngagement?.length
    || enrollment.emailSends?.length // the mailbox check below needs to know where the lead is reached now
  ) {
    lead = await crmDb.getLeadById(enrollment.listId, enrollment.leadId).catch(() => { leadReadFailed = true; return null; });
  }

  // Check if lead has unsubscribed. (processEnrollment also checks right before the send, whatever this setting says.)
  if (exitConditions.onUnsubscribe && lead && isDoNotContact(lead)) {
    console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: the lead has unsubscribed`);
    return { exit: (lead as any).contactStatusReason === 'bounced' ? 'bounced' : 'unsubscribed' }; // a lead the bounce monitor wrote off is a bounce, not an opt-out
  }

  // Check lifecycle-based exit (e.g. lead became "paying")
  if (exitConditions.onLifecycleChange?.length) {
    if (lead?.lifecycle && exitConditions.onLifecycleChange.includes(lead.lifecycle as any)) {
      return { exit: 'converted' };
    }
  }

  // Check email engagement exit
  //
  // This used to pass '' as the emailDomain — which is the GSI PARTITION KEY. DynamoDB
  // rejects empty key values, and the .catch() swallowed it, so the query could never
  // match and these exits never fired for anyone (ENG-298). It also only ever evaluated
  // 'opened' and 'clicked': a sequence set to stop when a lead REPLIED kept on sending.
  if (exitConditions.onEmailEngagement?.length) {
    const user = await userDb.getUserById(enrollment.userId).catch(() => null);
    // Opslane run 1268 P2: CRM sending domains live in emailDomains[] (ENG-265); the
    // legacy single emailDomain may be empty for accounts set up after that. Read events
    // for every domain the account sends from, deduped.
    const domainSet = new Set<string>();
    const legacyDomain = String((user as any)?.emailDomain ?? '').trim();
    if (legacyDomain) domainSet.add(legacyDomain);
    for (const d of ((user as any)?.emailDomains ?? []) as Array<{ domain?: string }>) {
      const name = String(d?.domain ?? '').trim();
      if (name) domainSet.add(name);
    }
    const emailDomains = [...domainSet];
    const emailDomain = emailDomains[0];

    // A mailbox-only sender (Gmail/Outlook) has no Resend domain, so Resend holds no events
    // for it. Skip rather than query with a key we know is invalid; replies to mailbox sends
    // are read from the mailbox itself below (ENG-3401).
    if (!emailDomain) {
      console.log(
        `[dripWorker] Skipping engagement exit check for enrollment ${enrollment.enrollmentId}: ` +
        `user ${enrollment.userId} has no sending domain, so no email events exist`,
      );
    } else {
      // Keyed on the address Resend actually saw, not on the enrollment identity. For a
      // lead enrolled without an address the identity is its LinkedIn URL, so this query
      // matched nothing and a sequence set to stop on 'replied' kept sending to someone
      // who had already replied. `lead` is loaded above for the unsubscribe check.
      const engagementKey = String((lead as any)?.email ?? '').trim() || enrollment.leadEmail;
      const events = (
        await Promise.all(
          emailDomains.map((d) =>
            emailEventsDb.getEventsByEmailDomainAndLeadEmail(d, engagementKey).catch(() => []),
          ),
        )
      ).flat();

      // Scope to engagement that happened AFTER this enrollment started.
      //
      // The query returns EVERY event for that lead, ever — it is not scoped to a sequence
      // or a time window. Without this bound, a lead who opened some unrelated email months
      // ago would exit a sequence enrolled yesterday before it ever sent them anything. The
      // LinkedIn reply exit below already does exactly this.
      //
      // An event with no createdAt cannot be proven to post-date enrollment, so it does not
      // count — better to keep sending than to silently kill a live sequence.
      const enrolledAt = new Date(enrollment.enrolledAt).getTime();
      const wanted = exitConditions.onEmailEngagement;
      // ENG-2548: opens/clicks go through dripEngagementClassifier — link scanners and
      // image proxies no longer exit a lead. Replies always count.
      const { trigger, suppressed, bounced } = selectEngagementExitTrigger(events, enrolledAt, wanted, {
        emailEverSent: !!(enrollment as any).lastEmailSentAt,
        leadEmail: engagementKey,
      });
      // ENG-3401 AR (Opslane run 3279 P2): a delivery report about this lead (dead address, or unreadable) ends it as bounced. The address is not marked
      // do-not-contact here: an inbound report cannot be authenticated the way the connected-mailbox path authenticates Gmail's own notice.
      if (bounced) {
        console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: a delivery report about the lead (event ${(trigger as any)?.eventId})`);
        return { exit: 'bounced' };
      }
      for (const s of suppressed) {
        // A reply a machine wrote (ENG-3401 AR) was logged once, when the webhook classified it (resendReplyClass): not again on every pass.
        if (s.event?.eventType === 'email.received') continue;
        const detail = s.event?.data?.click || s.event?.data?.open || {};
        console.warn('[dripWorker] suspected_machine_engagement', JSON.stringify({
          enrollmentId: enrollment.enrollmentId,
          sequenceId: enrollment.sequenceId,
          eventType: s.event?.eventType,
          reason: s.reason,
          exitSuppressed: true,
          userAgent: detail.userAgent || null,
        }));
      }

      if (trigger) {
        // Name the exact event that caused this, and carry the two fields that would expose
        // a false positive.
        //
        // Opens and clicks can be machine-generated: corporate link scanners (Microsoft Safe
        // Links, Proofpoint, Mimecast) click every link on delivery, and Apple Mail
        // pre-fetches tracking pixels. Neither is visible in today's traffic — sampled prod
        // clicks sit 18s–250s after send, and the dominant open user-agent is Gmail's image
        // proxy, which represents a REAL human open. But cold outreach into corporate M365
        // tenants is exactly the workload that produces scanner engagement, and we do not
        // have any of that yet.
        //
        // So instead of guessing at a filter we cannot calibrate, log the evidence. A
        // scanner shows up here as a sub-second gap and a datacenter user-agent. If that
        // starts appearing, we will know rather than infer. Tracked separately.
        const t = trigger as any;
        const detail = t.data?.click || t.data?.open || {};
        const sentAt = parseResendTimestamp(t.data?.created_at) ?? NaN;
        const eventAt = new Date(t.createdAt).getTime();
        const gapSeconds = Number.isFinite(sentAt) ? Math.round((eventAt - sentAt) / 1000) : null;

        console.log(
          `[dripWorker] Enrollment ${enrollment.enrollmentId} exited: engagement — ` +
          `lead ${enrollment.leadEmail} triggered "${t.eventType}" at ${t.createdAt} ` +
          `(enrolled ${enrollment.enrolledAt}; sequence exits on: ${wanted.join(', ')}; ` +
          `gapFromSend=${gapSeconds === null ? 'unknown' : `${gapSeconds}s`}; ` +
          `userAgent=${detail.userAgent || 'n/a'})`,
        );
        // ENG-2524: make the tripwire observable. Logging only — the exit is unchanged.
        const gapMs = Number.isFinite(sentAt) ? eventAt - sentAt : null;
        if (isSuspectedMachineEngagement(t.eventType, gapMs)) {
          console.warn('[dripWorker] suspected_machine_engagement', JSON.stringify({
            enrollmentId: enrollment.enrollmentId,
            sequenceId: enrollment.sequenceId,
            eventType: t.eventType,
            gapFromSendMs: gapMs,
            userAgent: detail.userAgent || null,
            ipAddress: detail.ipAddress || null,
          }));
        }
        // The exit records why (exitCause reply, open or click), so a reply is never mistaken later for an open or a click, nor one for a reply.
        const cause = exitCauseOfTrigger(t);
        return { exit: 'engagement', ...(cause ? { cause } : {}) };
      }
    }
  }

  // ENG-3401: replies to, and bounces of, the emails this enrollment sent from a connected mailbox.
  // Throws NativeMailCheckDeferredError when the mailbox cannot be read, so nothing is sent unverified.
  // Where the lead is reached NOW decides whether a bounce is theirs; a failed read of the lead is not a reason to guess from the address the enrollment started with.
  if (leadReadFailed) throw new Error('the lead record could not be read'); // an error like any other failed read of the lead here: nothing is sent, the claim is released, the next tick tries again
  const reachedAt = String((lead as any)?.email ?? '').trim() || enrollment.leadEmail;
  const native = await checkNativeMailbox(enrollment, sequence, reachedAt);
  if (native) {
    console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: ${native.exit} found in the sending mailbox${native.cause ? ` (${native.cause.cause})` : ''}`);
    // The enrollment stops for either kind of hard bounce; only one that rests on a status code naming a missing recipient is written off as do-not-contact.
    if (native.exit === 'bounced') {
      // The exit ends THIS enrollment only. A dead address must also stay out of every later enrollment, import and send, as a Resend or Outlook bounce already does.
      // Awaited before the exit and retried a few times (a throttled write must not silently leave the address contactable); a failure never blocks the exit itself.
      const note = `Delivery failure on a sequence email sent from a connected mailbox (address ${String(reachedAt).trim().toLowerCase()}, sequence ${sequence.sequenceId}, enrollment ${enrollment.enrollmentId})`;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const { flagged, failed } = await suppressBouncedAddress({ userId: enrollment.userId, listId: enrollment.listId, leadId: enrollment.leadId }, reachedAt, note);
          console.log(`[dripWorker] bounce of ${enrollment.enrollmentId}: ${flagged} lead(s) marked do-not-contact${failed ? `, ${failed} step(s) failed (attempt ${attempt})` : ''}`);
          if (failed === 0) break;
        } catch (err) {
          console.error(`[dripWorker] bounce of ${enrollment.enrollmentId}: could not mark the lead do-not-contact (attempt ${attempt}):`, (err as Error).message);
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, 150 * attempt));
      }
    }
    return native.exit === 'bounced_unproven' ? { exit: 'bounced' } : { exit: native.exit, ...(native.cause ? { cause: native.cause } : {}) };
  }

  // Check LinkedIn reply exit — fetch messages and look for inbound after enrollment
  if (exitConditions.onLinkedInReply && !opts.skipLinkedInReply) {
    // Same canonical URL the send path uses, not a third predicate.
    //
    // This was `includes('linkedin.com')` over the RAW field, and it handed that raw
    // value to resolveProviderId. For a profile carrying `?originalSubdomain=uk` the
    // resolve is `.catch(() => null)`-wrapped, so it failed silently and the reply-exit
    // never fired at all — a sequence set to stop on a LinkedIn reply kept DMing someone
    // who had already replied. The `linkedInProviderId` cache does not save it: the send
    // that would populate the cache is the one that was throwing.
    //
    // `enrollment.leadEmail` is still the fallback because for an address-less lead that
    // field holds the canonical profile URL — it IS the dedup identity.
    const linkedInUrl = canonicalLinkedInProfile(lead?.linkedin)
      ?? canonicalLinkedInProfile(enrollment.leadEmail);
    if (linkedInUrl || enrollment.linkedInAccountId) { // an address removed from the lead since does not end the watch
      if (await findLinkedInReply(enrollment, sequence, linkedInUrl, undefined, undefined, opts.onLinkedInRead)) {
        console.log(`[dripWorker] Enrollment ${enrollment.enrollmentId} exited: LinkedIn reply detected from ${linkedInUrl ?? enrollment.linkedInProviderId}`);
        return { exit: 'engagement', cause: replyExitCause({ channel: 'linkedin' }) };
      }
    }
  }

  return null;
}

function getNestedValue(obj: any, path: string): any {
  return path.split('.').reduce((cur, key) => (cur != null ? cur[key] : undefined), obj);
}

function evaluateCondition(condition: StepCondition, lead: any): boolean {
  const actual = getNestedValue(lead, condition.field);
  switch (condition.operator) {
    case 'exists':     return actual !== undefined && actual !== null;
    case 'not_exists': return actual === undefined || actual === null;
    case 'eq':         return String(actual) === String(condition.value);
    case 'neq':        return String(actual) !== String(condition.value);
    case 'contains':   return typeof actual === 'string' && actual.includes(String(condition.value));
    default:           return false;
  }
}

function addDays(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

async function loadSenderConfig(userId: string): Promise<{ senders: CrmSender[]; defaultSenderId: string | null }> {
  const config = await loadCrmSenderConfig(userId);
  return { senders: config.senders, defaultSenderId: config.defaultSenderId };
}

/**
 * Pre-dates CRM senders entirely: a user with no sender configured at all still
 * gets a best-effort custom-domain address built from their own account fields.
 * Synthesized as a resend CrmSender so it can go through sendAsSender like any
 * other sender.
 */
function legacyDefaultSender(user: any): CrmSender | null {
  if (!user?.emailDomain || !user?.defaultSenderUsername) {
    return null;
  }
  return {
    id: '__legacy_user_default__',
    email: `${user.defaultSenderUsername}@${user.emailDomain}`,
    fromName: user?.fromName ?? user?.displayName ?? user?.name ?? '',
    senderProvider: 'resend',
  };
}
