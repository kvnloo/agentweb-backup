/**
 * /api/crm/sequences — drip sequence CRUD + enrollment management
 *
 * All routes require authentication.  Users can only access their own sequences.
 */

import { emailTrust } from '../services/emailTrust';
import { isReachableEmail } from '../utils/leadReachability';
import { outreachGateStarted, outreachGateDateText } from '../services/outreachGateConfig';
import express, { Request, Response } from 'express';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import {
  dripSequenceDb,
  SequenceNotFoundError,
  SequenceStatus,
  SequenceAuthError,
  CreateSequenceInput,
  UpdateSequenceInput,
} from '../services/dripSequenceDb';
import { crmDb } from '../services/db';
import { isSessionList, SESSION_LIST_SEQUENCE_ERROR } from '../utils/sessionList';
import { resolveSenderForRouteSend, loadSenderConfig } from '../services/crmSenderService';
import { getMailingAddressOrNull, isMailingAddressMissing, mailingAddressRefusal, sequenceHasEmailStep } from '../services/mailingAddress';
import { testRecipientRefusals } from '../services/crmSendGuard';
import { sendSenderRefusal } from '../services/senderAddressPolicy';
import { CrmSender } from '../services/crmSenderTypes';
import { sendAsSender } from '../services/sendAsSender';
import { fetchPublicHtml, SsrfBlockedError } from '../utils/ssrfGuard';
import { extractVariables, leadHasVariable, isSupportedVariable, leadFieldOf, unsupportedVariablesInSteps, unsupportedVariablesError, injectUnsubscribeUrl, inlineEmailStyles, rewriteS3ImageUrls, normalizeYoutubeUrls } from '../utils/emailVariables';
import { LLMService } from '../utils/llmService';
import { LEAD_LIFECYCLES, defaultStatusConfigFor } from '../utils/leadSchema';
import { computeLifecycle, LifecycleStage } from '../services/lifecycleService';
import {
  requiredChannels, leadIsReachable, skipKeyForChannels, enrollmentIdentity,
  enrollmentIdentityCandidates,
} from '../utils/leadReachability';
import { INVITE_NOTE_MAX_CHARS, inviteStepProblem, withoutUnsetStepChoices } from '../utils/linkedInStep';
import { parseSendWindowInput, type SequenceSendWindow } from '../services/dripSendWindowSetting';
import { ACTION_COPY, actorOf, isContinuable, mayAct, notContinuableMessage, personOf, plausibleId, stateOf } from '../services/heldEnrollmentActions';

/**
 * ENG-2127: the by-list enrol accepts a `lifecycle` filter and hands it to
 * crmDb.getLeadsByStatus, which queries the `status` attribute on listId-status-index and
 * never reads `lifecycle` at all. The two vocabularies are disjoint — measured against
 * production, `status` holds contacted/new/qualified/open/lost/closed/won/… while
 * `lifecycle` holds inbox/signed_up — so a lifecycle-filtered enrol can never match
 * anything. It returns an empty array, which is a legitimate result, so the caller reports
 * "0 leads enrolled" and nothing anywhere says why.
 *
 * Fixing it properly means deciding what the filter should mean (a listId-lifecycle-index,
 * or dropping the control) and is tracked on ENG-2127. Until then this at least refuses to
 * fail silently.
 */
const LIFECYCLE_STAGES: ReadonlySet<string> = new Set<string>(LEAD_LIFECYCLES);

function lifecycleForLead(lead: any): LifecycleStage {
  const currentLifecycle = LIFECYCLE_STAGES.has(lead?.lifecycle)
    ? lead.lifecycle as LifecycleStage
    : undefined;
  const computed = computeLifecycle({
    email: lead?.email ?? undefined,
    phone: lead?.phone ?? undefined,
    domain: lead?.domain ?? undefined,
    hasUserRecord: lead?.hasUserRecord ?? undefined,
    subscriptionState: lead?.subscriptionState ?? undefined,
    lastActivityAt: lead?.lastActivityAt ?? undefined,
    lastUsageAt: lead?.lastUsageAt ?? undefined,
    healthScore: lead?.healthScore ?? undefined,
    currentLifecycle,
    openDealStages: lead?.openDealStages ?? undefined,
  });

  if (!currentLifecycle || computed === currentLifecycle) return computed;

  const subscriptionIsDefinitive =
    lead?.subscriptionState === 'active' ||
    lead?.subscriptionState === 'trialing' ||
    lead?.subscriptionState === 'past_due' ||
    lead?.subscriptionState === 'canceled';
  const hasOpenDeal =
    Array.isArray(lead?.openDealStages) && lead.openDealStages.length > 0;
  const dealCanPromoteCurrent =
    hasOpenDeal &&
    (currentLifecycle === 'unknown' ||
      currentLifecycle === 'inbox' ||
      currentLifecycle === 'signed_up');
  const provesSignup =
    lead?.hasUserRecord === true &&
    (currentLifecycle === 'unknown' || currentLifecycle === 'inbox');

  const nowMs = Date.now();
  const ageDays = (value: unknown): number | null => {
    if (typeof value !== 'string' || !value) return null;
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed) || parsed > nowMs) return null;
    return (nowMs - parsed) / (24 * 60 * 60 * 1000);
  };
  const activityProvesChurn = (ageDays(lead?.lastActivityAt) ?? 0) > 60;
  const payingOrAtRisk =
    currentLifecycle === 'paying' || currentLifecycle === 'at_risk';
  const healthProvesRisk =
    payingOrAtRisk &&
    typeof lead?.healthScore === 'number' &&
    lead.healthScore < 40;
  const usageProvesRisk =
    payingOrAtRisk && (ageDays(lead?.lastUsageAt) ?? 0) > 30;

  return subscriptionIsDefinitive ||
    dealCanPromoteCurrent ||
    provesSignup ||
    activityProvesChurn ||
    healthProvesRisk ||
    usageProvesRisk
    ? computed
    : currentLifecycle;
}

async function getAllLeadsByStatus(
  listId: string,
  status: string,
  pageSize = 200,
): Promise<any[]> {
  const items: any[] = [];
  let lastKey: any = undefined;
  do {
    const page = await crmDb.getLeadsByStatus(listId, status, pageSize, lastKey);
    if (Array.isArray(page)) return page;
    items.push(...((page as any).items ?? (page as any).leads ?? []));
    lastKey = (page as any).lastEvaluatedKey;
  } while (lastKey);
  return items;
}

/**
 * ENG-3401: enrolling is not sending. From the gate date on, email steps to a lead whose address has no passing validation are HELD by the drip worker (nothing is sent) unless
 * the sequence allows unvalidated leads, so the answer to an enrol says how many of the NEWLY enrolled leads that is: an enrolled count alone reads as "being emailed".
 * Older enrolments and leads that came in by a form or webhook with an email address are not held, and are not counted here (a webhook lead that came with only a LinkedIn profile is held).
 */
function heldUnvalidated(sequence: any, leads: any[], channels: ReadonlySet<string>, result: { enrolled: number; enrolledLeadIds?: string[] }): { held?: number; heldNote?: string } {
  const enrolledNow = result.enrolled;
  if (!outreachGateStarted() || sequence?.allowUnvalidated === true || !channels.has('email') || !(enrolledNow > 0)) return {};
  // Only the leads this call actually enrolled (not the ones skipped as already enrolled) and only those with an email address (a LinkedIn-only lead is not held).
  const ids = Array.isArray(result.enrolledLeadIds) ? new Set(result.enrolledLeadIds) : null;
  // Only a lead the worker will really email once it may: a reachable address, and not one validation found undeliverable (that one is skipped for good, not held).
  const candidates = leads.filter((l) => isReachableEmail(String(l?.email ?? '').trim()) && (!ids || (l?.leadId !== undefined && ids.has(l.leadId))));
  const trusts = candidates.map((l) => emailTrust(l));
  const held = Math.min(trusts.filter((t) => t === 'unvalidated' || t === 'risky').length, enrolledNow);
  // A lead whose address validation found undeliverable is not held, it is skipped for good: say so too, or it reads as "being emailed".
  const dead = Math.min(trusts.filter((t) => t === 'undeliverable').length, Math.max(enrolledNow - held, 0));
  if (held === 0 && dead === 0) return {};
  const heldPart = held > 0
    ? `${ids ? '' : 'Up to '}${held} of the ${enrolledNow} newly enrolled leads have no passing email validation: their email steps are held (nothing is sent to them) until their address is validated, or until the sequence is set to allow unvalidated leads. Leads enrolled before ${outreachGateDateText()}, or that came in by a form or webhook, are not held.`
    : '';
  const deadPart = dead > 0
    ? `${ids ? '' : 'Up to '}${dead} of the ${enrolledNow} newly enrolled leads have an address that email validation found undeliverable: they will not be emailed (their enrollment ends with no emails sent).`
    : '';
  return { ...(held > 0 ? { held } : {}), heldNote: [heldPart, deadPart].filter(Boolean).join(' ') };
}

/**
 * The send window a write asks for: undefined (not given), null (none: send at any hour, unpaced) or a validated window. `current` (an update) supplies
 * the timezone and its mode when the body leaves them out. An invalid one is refused with a 400 before anything is written.
 */
function sendWindowOfBody(raw: unknown, current?: SequenceSendWindow | null): { value?: SequenceSendWindow | null; error?: string } {
  if (raw === undefined) return {};
  if (raw === null) return { value: null };
  const parsed = parseSendWindowInput(raw, current);
  return parsed.ok ? { value: parsed.value } : { error: parsed.error };
}

const invalidSendWindow = (error: string) => ({ error: `Invalid send window: ${error}`, code: 'invalid_send_window' });

const router = express.Router();

// ─── Sequences CRUD ───────────────────────────────────────────────────────────

/** A sequence whose missing mailing address matters: it has an email step and sends or can be started (not archived). */
const emailSequenceInPlay = (s: { status?: string; steps?: unknown } | null | undefined): boolean => !!s && s.status !== 'archived' && sequenceHasEmailStep(s.steps);

// GET /api/crm/sequences
router.get('/', authenticateToken, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    const [sequences, addressMissing] = await Promise.all([dripSequenceDb.listSequences(authReq.user!.userId), isMailingAddressMissing(authReq.user!.userId)]);
    // CAN-SPAM: the account has no company mailing address and has an email sequence that sends or can be started (active, paused or draft). Active
    // sequences still send (without it); the portal and the agent say so. An account with no such sequence is not told.
    const mailingAddressMissing = addressMissing && sequences.some(emailSequenceInPlay);
    res.json({ sequences, mailingAddressMissing });
  } catch (err) {
    console.error('[sequences] listSequences error:', err);
    res.status(500).json({ error: 'Failed to fetch sequences' });
  }
});

// ENG-2205: a step's linkedInAccountId is the Unipile account the drip worker will SEND from.
// It arrives in the request body, so it must be an account the caller owns or that is shared with
// their org — otherwise any user could name the site-wide pool account (whose id is disclosed in
// agent tool responses) or another customer's account and have the worker send from it. Same
// check send-linkedin-message/-invite, withdraw and accept-invitation already apply.
const LINKEDIN_STEP_ACCOUNT_ERROR = 'A LinkedIn step references an account that is not connected to your user.';

/**
 * ENG-3401: the senderIds on email steps that are not in the caller's sender settings. The drip worker sends a step
 * from the sender whose id matches and, when none does, quietly falls back to the account's legacy default address:
 * a typo or a deleted sender sent cold email from a mailbox nobody chose. Refused at save instead. Strict: a senderId
 * that is not a string is unknown; an empty or absent one means "the default sender" and is allowed. A senderId left
 * on a LinkedIn step is never used to send, so it is not judged (as for the LinkedIn pin below).
 * `alreadyStored` (an update that does not activate) holds the ids already on the caller's own sequence: a sender may have
 * been deleted since, and an unrelated edit must still save. They cannot be abused to send: the worker holds such a step.
 */
async function unknownStepSenderIds(userId: string, steps: unknown, alreadyStored: ReadonlySet<unknown> = new Set()): Promise<string[]> {
  if (!Array.isArray(steps)) return [];
  const pinned = steps
    .filter((s: any) => s && typeof s === 'object' && !isLinkedInChannelStep(s))
    .map((s: any) => s.senderId)
    .filter((id: unknown) => id !== undefined && id !== null && id !== '' && !alreadyStored.has(id));
  if (pinned.length === 0) return [];
  const known = new Set((await loadSenderConfig(userId)).senders.map((s) => s.id).filter((id) => typeof id === 'string' && id));
  return Array.from(new Set(pinned.filter((id: unknown) => typeof id !== 'string' || !known.has(id)).map((id: unknown) => String(id))));
}

const unknownSenderError = (ids: string[]) => ({
  error: 'unknown_sender',
  code: 'unknown_sender',
  message: `A step names a sender that is not in your sender settings (${ids.join(', ')}). Pick one of your senders, or leave it empty to use your default sender.`,
  unknownSenderIds: ids,
});

// `alreadyPinned` (PUT only) holds the account ids already stored on the caller's own sequence. Those are not
// re-validated: a user can legitimately have a sequence whose pinned account was later disconnected, and an
// unrelated edit must still save. They cannot be abused to send, because the drip worker re-checks the pin at
// send time. Only a NEW or CHANGED pin has to be an account the caller owns or shares.
// Mirrors the drip worker's channel derivation (dripSequenceWorker.ts): a step is a LinkedIn step only when its
// channel normalises to 'linkedin'. A pin left behind on an email step is never used to send, so it is neither
// validated here nor trusted as an already-stored pin.
const isLinkedInChannelStep = (step: any): boolean =>
  String(step?.channel ?? 'email').trim().toLowerCase() === 'linkedin';

async function stepsReferenceForeignLinkedInAccount(
  userId: string,
  steps: unknown,
  alreadyPinned: ReadonlySet<string> = new Set(),
): Promise<boolean> {
  if (!Array.isArray(steps)) return false;
  const { resolveLinkedInAccountForWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
  for (const step of steps) {
    if (!isLinkedInChannelStep(step)) continue; // pin on a non-LinkedIn step is inert
    const id = step?.linkedInAccountId;
    if (id === undefined || id === null || id === '') continue; // auto-resolved by the worker
    if (typeof id !== 'string') return true;
    if (alreadyPinned.has(id)) continue;
    if (!(await resolveLinkedInAccountForWrite(userId, id))) return true;
  }
  return false;
}

/** ENG-3261: the longest note the step's account can send. LinkedIn's own maximum when no account is connected yet; the worker judges it again when it sends. */
async function inviteNoteLimit(userId: string, step: Record<string, any>): Promise<number> {
  const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
  const accountId = step.linkedInAccountId || await linkedInOutreachService.resolveAccountId(userId, { ownOnly: true }).catch(() => null);
  return accountId ? linkedInOutreachService.getInviteCharLimitForAccount(userId, accountId) : INVITE_NOTE_MAX_CHARS;
}

// POST /api/crm/sequences
router.post('/', authenticateToken, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const { name, description, campaignType, enrollmentTrigger, enrollmentCondition, exitConditions, status, allowUnvalidated } = req.body;
  const steps = withoutUnsetStepChoices(req.body.steps); // ENG-3261: a LinkedIn choice sent as null or blank is not set, never refused or stored
  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'name is required' });
  }
  // No window unless the body sets one (absent or null: email steps go out at any hour as soon as they are due, as before, which onboarding and
  // conversion mail needs). The portal and the tools offer business hours for cold outreach.
  const window = sendWindowOfBody(req.body.sendWindow);
  if (window.error) return res.status(400).json(invalidSendWindow(window.error));
  const sendWindow = window.value ?? null;

  try {
    if (await stepsReferenceForeignLinkedInAccount(authReq.user!.userId, steps)) {
      return res.status(403).json({ error: LINKEDIN_STEP_ACCOUNT_ERROR });
    }
    const inviteProblem = await inviteStepProblem(steps, (step) => inviteNoteLimit(authReq.user!.userId, step));
    if (inviteProblem) return res.status(400).json({ error: inviteProblem });
    const unknownSenders = await unknownStepSenderIds(authReq.user!.userId, steps);
    if (unknownSenders.length > 0) return res.status(422).json(unknownSenderError(unknownSenders));
    // ENG-3401: a sequence created straight into 'active' starts sending; it may not hold a token the worker would send as literal text.
    if (status === 'active') {
      const unsupported = unsupportedVariablesInSteps(steps);
      if (unsupported.length > 0) return res.status(422).json(unsupportedVariablesError(unsupported, 'activate this sequence'));
      // CAN-SPAM: a sequence that sends email is not started without the account's company mailing address.
      const noAddress = sequenceHasEmailStep(steps) ? await mailingAddressRefusal(authReq.user!.userId, 'activate this sequence') : null;
      if (noAddress) return res.status(noAddress.status).json({ error: noAddress.message, code: noAddress.code });
    }
    const input: CreateSequenceInput = {
      userId: authReq.user!.userId,
      name: name.trim(),
      description,
      campaignType,
      enrollmentTrigger,
      enrollmentCondition,
      exitConditions,
      ...(typeof allowUnvalidated === 'boolean' ? { allowUnvalidated } : {}),
      sendWindow,
      steps,
      status,
    };
    const sequence = await dripSequenceDb.createSequence(input);
    res.status(201).json({ sequence });
  } catch (err) {
    console.error('[sequences] createSequence error:', err);
    res.status(500).json({ error: 'Failed to create sequence' });
  }
});

// GET /api/crm/sequences/:sequenceId
router.get('/:sequenceId', authenticateToken, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    const sequence = await dripSequenceDb.getSequence(req.params.sequenceId);
    if (!sequence) return res.status(404).json({ error: 'Sequence not found' });
    if (sequence.userId !== authReq.user!.userId) return res.status(403).json({ error: 'Forbidden' });
    // ENG-2573: read-only hint so UI/Emma can warn that open/click exits may be machine-triggered.
    const { machineSusceptibleExits } = await import('../services/exitConditionTrust');
    const mailingAddressMissing = emailSequenceInPlay(sequence) ? await isMailingAddressMissing(authReq.user!.userId) : false;
    res.json({ sequence, machineSusceptibleExits: machineSusceptibleExits(sequence.exitConditions), mailingAddressMissing });
  } catch (err) {
    console.error('[sequences] getSequence error:', err);
    res.status(500).json({ error: 'Failed to fetch sequence' });
  }
});

// PUT /api/crm/sequences/:sequenceId
router.put('/:sequenceId', authenticateToken, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const { name, description, campaignType, enrollmentTrigger, enrollmentCondition, exitConditions, autoEnrollListIds, status, expectedUpdatedAt, requireStatusNot, allowUnvalidated } = req.body;
  const steps = withoutUnsetStepChoices(req.body.steps); // ENG-3261: as on create (steps are replaced whole on update, so not set means the default)
  try {
    // ENG-2311: auto-enrolment is driven solely by autoEnrollListIds, so refusing a session
    // list HERE (the only writer besides by-list enrol, guarded below) keeps every enrol path
    // — crm.ts, webhooks.ts, imports — from ever seeing a sequence bound to one.
    if (Array.isArray(autoEnrollListIds)) {
      for (const lid of autoEnrollListIds) {
        const bound = typeof lid === 'string' && lid ? await crmDb.getLeadListById(lid).catch(() => null) : null;
        if (isSessionList(bound)) return res.status(400).json({ error: SESSION_LIST_SEQUENCE_ERROR });
      }
    }
    // Only trust the stored pins of the CALLER's own sequence (updateSequence rejects anyone else below).
    // A failed read is NOT treated as "no stored pins": that would turn a transient DynamoDB error into a
    // misleading 403. It propagates to the generic handler (500, retryable) like updateSequence's own read would.
    const stored = Array.isArray(steps) ? await dripSequenceDb.getSequence(req.params.sequenceId) : null;
    const alreadyPinned = new Set<string>(
      stored && stored.userId === authReq.user!.userId
        ? (stored.steps ?? [])
            .filter(isLinkedInChannelStep)
            .map((st: any) => st?.linkedInAccountId)
            .filter((v: unknown): v is string => typeof v === 'string' && !!v)
        : [],
    );
    if (await stepsReferenceForeignLinkedInAccount(authReq.user!.userId, steps, alreadyPinned)) {
      return res.status(403).json({ error: LINKEDIN_STEP_ACCOUNT_ERROR });
    }
    const inviteProblem = await inviteStepProblem(steps, (step) => inviteNoteLimit(authReq.user!.userId, step));
    if (inviteProblem) return res.status(400).json({ error: inviteProblem });
    const current = stored ?? (status === 'active' ? await dripSequenceDb.getSequence(req.params.sequenceId) : null);
    const own = current && current.userId === authReq.user!.userId ? current : null;
    // A client may send the status back with every save: 'active' on a sequence that is active already activates nothing.
    const activates = status === 'active' && own?.status !== 'active';
    // Activating judges every sender the sequence will hold; any other save only the ones this write adds.
    const storedSenders = new Set<unknown>(activates ? [] : (own?.steps ?? []).filter((st: any) => st && !isLinkedInChannelStep(st)).map((st: any) => st.senderId).filter((id: unknown) => typeof id === 'string'));
    const unknownSenders = await unknownStepSenderIds(authReq.user!.userId, Array.isArray(steps) ? steps : activates ? own?.steps : undefined, storedSenders);
    if (unknownSenders.length > 0) return res.status(422).json(unknownSenderError(unknownSenders));
    // ENG-3401: the sequence this write leaves behind may not be active with a token the worker would send as literal
    // text: judged on the steps it will hold (the new ones, or the stored ones) and the status it will have. Only when
    // this write activates it or sets the steps, so renaming or pausing an older active sequence is not refused. The
    // stored steps are read only for the caller's own sequence (anyone else gets updateSequence's 403, and learns nothing).
    if (activates || Array.isArray(steps)) {
      const willBeActive = status !== undefined ? status === 'active' : own?.status === 'active';
      if (willBeActive) {
        const unsupported = unsupportedVariablesInSteps(Array.isArray(steps) ? steps : own?.steps);
        if (unsupported.length > 0) return res.status(422).json(unsupportedVariablesError(unsupported, activates ? 'activate this sequence' : 'save these steps on an active sequence'));
        // CAN-SPAM: starting to send email needs the account's company mailing address: activating a sequence with an email step, or giving an active
        // sequence (LinkedIn-only until now) its first email step. A sequence that already sends email is never stopped or blocked from saving by this
        // (it sends without the address and says so: mailingAddressMissing).
        const addsFirstEmailStep = !activates && own !== null && Array.isArray(steps) && sequenceHasEmailStep(steps) && !sequenceHasEmailStep(own.steps);
        if (activates || addsFirstEmailStep) {
          const noAddress = sequenceHasEmailStep(Array.isArray(steps) ? steps : own?.steps)
            ? await mailingAddressRefusal(authReq.user!.userId, activates ? 'activate this sequence' : 'add email steps to this active sequence')
            : null;
          if (noAddress) return res.status(noAddress.status).json({ error: noAddress.message, code: noAddress.code });
        }
      }
    }
    // A window without a timezone (or its mode) keeps the stored one. Read only for the caller's own sequence; anyone else gets updateSequence's 403.
    let windowBase: SequenceSendWindow | null | undefined = own?.sendWindow;
    if (req.body.sendWindow && typeof req.body.sendWindow === 'object' && !own) {
      const read = await dripSequenceDb.getSequence(req.params.sequenceId);
      windowBase = read && read.userId === authReq.user!.userId ? read.sendWindow : undefined;
    }
    const window = sendWindowOfBody(req.body.sendWindow, windowBase);
    if (window.error) return res.status(400).json(invalidSendWindow(window.error));
    const input: UpdateSequenceInput = {
      name,
      description,
      campaignType,
      enrollmentTrigger,
      enrollmentCondition,
      exitConditions,
      autoEnrollListIds,
      ...(typeof allowUnvalidated === 'boolean' ? { allowUnvalidated } : {}),
      ...(window.value !== undefined ? { sendWindow: window.value } : {}),
      steps,
      status,
    };
    const guard: { expectedUpdatedAt?: string; requireStatusNot?: SequenceStatus } = {
      ...(typeof expectedUpdatedAt === 'string' ? { expectedUpdatedAt } : {}),
      ...(['draft', 'active', 'paused', 'archived'].includes(requireStatusNot) ? { requireStatusNot: requireStatusNot as SequenceStatus } : {}),
    };
    const sequence = Object.keys(guard).length > 0
      ? await dripSequenceDb.updateSequence(req.params.sequenceId, authReq.user!.userId, input, guard)
      : await dripSequenceDb.updateSequence(req.params.sequenceId, authReq.user!.userId, input);
    res.json({ sequence });
  } catch (err: any) {
    if (err?.name === 'SequenceConflictError') return res.status(409).json({ error: err.message, code: 'sequence_conflict' });
    if (err instanceof SequenceNotFoundError) return res.status(404).json({ error: err.message });
    if (err instanceof SequenceAuthError) return res.status(403).json({ error: err.message });
    console.error('[sequences] updateSequence error:', err);
    res.status(500).json({ error: 'Failed to update sequence' });
  }
});

// DELETE /api/crm/sequences/:sequenceId
router.delete('/:sequenceId', authenticateToken, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  try {
    await dripSequenceDb.deleteSequence(req.params.sequenceId, authReq.user!.userId);
    res.json({ success: true });
  } catch (err: any) {
    if (err instanceof SequenceNotFoundError) return res.status(404).json({ error: err.message });
    if (err instanceof SequenceAuthError) return res.status(403).json({ error: err.message });
    console.error('[sequences] deleteSequence error:', err);
    res.status(500).json({ error: 'Failed to delete sequence' });
  }
});

// ─── Enrollments ──────────────────────────────────────────────────────────────

// GET /api/crm/sequences/:sequenceId/enrollments
router.get(
  '/:sequenceId/enrollments',
  authenticateToken,
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    try {
      const sequence = await dripSequenceDb.getSequence(req.params.sequenceId);
      if (!sequence) return res.status(404).json({ error: 'Sequence not found' });
      if (sequence.userId !== authReq.user!.userId) return res.status(403).json({ error: 'Forbidden' });

      const status = req.query.status as any;
      const enrollments = await dripSequenceDb.listEnrollmentsForSequence(
        req.params.sequenceId,
        status,
      );
      const stats = await dripSequenceDb.getEnrollmentStats(req.params.sequenceId);
      res.json({ enrollments, stats });
    } catch (err) {
      console.error('[sequences] listEnrollments error:', err);
      res.status(500).json({ error: 'Failed to fetch enrollments' });
    }
  },
);

// POST /api/crm/sequences/:sequenceId/enrollments — bulk enroll leads
router.post(
  '/:sequenceId/enrollments',
  authenticateToken,
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const { leads, startAt } = req.body;
    if (!Array.isArray(leads) || leads.length === 0) {
      return res.status(400).json({ error: 'leads array is required' });
    }

    try {
      const sequence = await dripSequenceDb.getSequence(req.params.sequenceId);
      if (!sequence) return res.status(404).json({ error: 'Sequence not found' });
      if (sequence.userId !== authReq.user!.userId) return res.status(403).json({ error: 'Forbidden' });
      if (sequence.steps.length === 0) {
        return res.status(400).json({ error: 'Sequence has no steps' });
      }
      // ENG-3401: no lead is enrolled into a sequence that would send it a token as literal text ("Hi {{companyName}}").
      const unsupportedTokens = unsupportedVariablesInSteps(sequence.steps);
      if (unsupportedTokens.length > 0) return res.status(422).json(unsupportedVariablesError(unsupportedTokens, 'enroll leads'));

      // Reachability is decided from the CRM ROW, not the request body. This route's
      // payload is `{ listId, leadId, leadEmail }` — `linkedin` was never part of its
      // contract, so reading `l.linkedin` here meant every lead looked unreachable to a
      // LinkedIn sequence and the route enrolled NOBODY. That is the identical regression
      // this guard was introduced to fix, reintroduced on the sibling route; the by-list
      // route escaped it only because it reads real rows. The lead is loaded once per
      // entry and reused for the identity below.
      const channels = requiredChannels(sequence);

      // AUTHORIZE EVERY LIST BEFORE READING ANY LEAD.
      //
      // `listId` and `leadId` come straight out of the request body, and `getLeadById` is
      // a bare GetItem with no ownership filter. Authorizing only the SEQUENCE — which is
      // all this route did — let a caller read any lead row in the table through their own
      // sequence: the skipped-count became a per-lead "does this lead have an email"
      // oracle, and the victim's address was written into the caller's enrollment and
      // handed back by GET /:sequenceId/enrollments. Before this commit the route touched
      // no CRM data at all, so adding the read added the hole. The sibling by-list route
      // has always done exactly this check.
      //
      // Deduped: one authorization per distinct listId, not per lead.
      const listIds = Array.from(new Set(leads.map((l: any) => String(l.listId ?? ''))));
      const listAuth = new Map<string, boolean>();
      const sessionListIdsInRequest: string[] = [];
      for (const lid of listIds) {
        if (!lid) { listAuth.set(lid, false); continue; }
        const list = await crmDb.getLeadListById(lid).catch(() => null);
        listAuth.set(lid, !!list && await crmDb.canOrgMemberAccessList(authReq.user!.userId, list));
        if (isSessionList(list)) sessionListIdsInRequest.push(lid);
      }
      if (sessionListIdsInRequest.length > 0) {
        return res.status(400).json({ error: SESSION_LIST_SEQUENCE_ERROR });
      }
      const unauthorized = listIds.filter((lid) => !listAuth.get(lid));
      if (unauthorized.length > 0) {
        // Refuse the whole call rather than silently enrolling the authorized subset —
        // a partial success here is indistinguishable from "that lead was unreachable",
        // which is the oracle this guard exists to close.
        return res.status(403).json({ error: 'Forbidden' });
      }

      // BatchGetItem-style chunking rather than one promise per lead: `leads` is
      // caller-supplied and capped only by the 50mb body limit, so an unbounded
      // Promise.all over it is a self-inflicted load problem — and a throttled read
      // degrades to the payload, which for a LinkedIn sequence means reporting the
      // caller's own leads as unreachable.
      const CHUNK = 25;
      const resolved: Array<{ input: any; lead: any; readFailed: boolean }> = [];
      for (let i = 0; i < leads.length; i += CHUNK) {
        const batch = await Promise.all(leads.slice(i, i + CHUNK).map(async (l: any) => {
          // Promise.resolve().then(...) so a SYNCHRONOUS throw is caught too — a bare
          // `.catch()` only handles a rejection.
          const row = await Promise.resolve()
            .then(() => crmDb.getLeadById(l.listId, l.leadId))
            .catch(() => null);
          // `||` not `??`: a row that exists with `email: ''` must not block an address
          // the caller supplied. `??` only falls through on null/undefined, so an empty
          // string on the row dropped a lead the caller could legitimately enrol.
          //
          // `linkedin` comes ONLY from the CRM row. This route's payload contract is
          // { listId, leadId, leadEmail } — `linkedin` was never part of it, and
          // honouring it let a caller enrol a genuinely unreachable lead by supplying a
          // profile URL the lead does not have, under a dedup identity of their
          // choosing. leadEmail stays honoured because it IS in the contract.
          return {
            input: l,
            lead: {
              email: (row as any)?.email || l.leadEmail || l.email || '',
              linkedin: (row as any)?.linkedin || '',
              customFields: (row as any)?.customFields, // the CRM row's own validation result (never the caller's)
            },
            readFailed: row === null,
          };
        }));
        resolved.push(...batch);
      }
      const enrollable = resolved.filter((r) => leadIsReachable(r.lead, channels));
      // Separate "we could not check" from "we checked and cannot reach".
      //
      // readFailed was computed and then never read. A throttled or failing getLeadById
      // leaves the lead with no CRM data, so for a LinkedIn sequence it falls out as
      // unreachable and is reported in the same bucket as a lead that genuinely has no
      // profile — indistinguishable from real data, and silently lost. A deleted lead
      // takes the same path, which is fine; the point is that the caller can tell.
      const notEnrollable = resolved.filter((r) => !leadIsReachable(r.lead, channels));
      const skippedReadFailed = notEnrollable.filter((r) => r.readFailed).length;
      const skippedUnreachable = notEnrollable.length - skippedReadFailed;
      const inputs = enrollable.map((r) => ({
        sequenceId: req.params.sequenceId,
        userId: authReq.user!.userId,
        listId: r.input.listId,
        leadId: r.input.leadId,
        leadEmail: enrollmentIdentity(r.lead),
        identityCandidates: enrollmentIdentityCandidates(r.lead),
        startAt: startAt ?? undefined,
      }));

      const result = await dripSequenceDb.bulkEnroll(inputs);
      const skipKey = skipKeyForChannels(channels);
      const held = heldUnvalidated(sequence, enrollable.map((r) => ({ ...r.lead, leadId: r.input.leadId })), channels, result);
      const { enrolledLeadIds: _enrolledLeadIds, ...resultCounts } = result; // the ids are for the held count only: a 10k list would send 10k ids back
      res.json({
        ...resultCounts,
        ...held,
        ...(skippedUnreachable > 0 ? { [skipKey]: skippedUnreachable } : {}),
        ...(skippedReadFailed > 0 ? { skippedReadFailed } : {}),
      });
    } catch (err: any) {
      if (err instanceof SequenceNotFoundError) return res.status(404).json({ error: err.message });
      if (err instanceof SequenceAuthError) return res.status(403).json({ error: err.message });
      console.error('[sequences] bulkEnroll error:', err);
      res.status(500).json({ error: 'Failed to enroll leads' });
    }
  },
);

// POST /api/crm/sequences/:sequenceId/enrollments/by-list — enroll all leads from a list
router.post(
  '/:sequenceId/enrollments/by-list',
  authenticateToken,
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const { listId, lifecycle, status: rawStatus, startAt, confirm } = req.body;
    // Blank status is absent, including for lifecycle validation and auto-enrollment.
    const status = rawStatus != null && String(rawStatus).trim() !== '' ? String(rawStatus) : undefined;
    if (!listId) return res.status(400).json({ error: 'listId is required' });

    try {
      const sequence = await dripSequenceDb.getSequence(req.params.sequenceId);
      if (!sequence) return res.status(404).json({ error: 'Sequence not found' });
      if (sequence.userId !== authReq.user!.userId) return res.status(403).json({ error: 'Forbidden' });
      if (sequence.steps.length === 0) {
        return res.status(400).json({ error: 'Sequence has no steps' });
      }
      // ENG-3401: no lead is enrolled into a sequence that would send it a token as literal text ("Hi {{companyName}}").
      const unsupportedTokens = unsupportedVariablesInSteps(sequence.steps);
      if (unsupportedTokens.length > 0) return res.status(422).json(unsupportedVariablesError(unsupportedTokens, 'enroll leads'));

      // Verify the caller owns (or org-shares) the list before reading its leads.
      const list = await crmDb.getLeadListById(listId);
      if (!list) return res.status(404).json({ error: 'List not found' });
      if (!(await crmDb.canOrgMemberAccessList(authReq.user!.userId, list))) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      // ENG-2311: a session list's rows are per-visit telemetry, never enrolled in sequences.
      if (isSessionList(list)) return res.status(400).json({ error: SESSION_LIST_SEQUENCE_ERROR });

      // The historical request field `lifecycle` also carried lead status values.
      // Keep that compatibility for current or still-materialized legacy statuses, while
      // lifecycle-only values are derived from the complete lead rows.
      const storedStatusConfig = (list as any)?.statusConfig;
      const effectiveStatusConfig = Array.isArray(storedStatusConfig) && storedStatusConfig.length > 0
        ? storedStatusConfig
        : defaultStatusConfigFor((list as any)?.listType);
      const listStatuses = new Set(effectiveStatusConfig.map((entry: any) => String(entry?.value)));
      // Defaults are not a stored vocabulary: older lists may have arbitrary statuses.
      if (status != null && Array.isArray(storedStatusConfig) && storedStatusConfig.length > 0 && !listStatuses.has(status)) {
        return res.status(400).json({
          error: 'invalid_status',
          message: `Unknown status "${status}". Allowed values: ${Array.from(listStatuses).join(', ')}.`,
        });
      }

      const legacyValue = lifecycle != null ? String(lifecycle) : undefined;
      // With both fields supplied, lifecycle is canonical (not the legacy status alias).
      // Validate it even when a status query would otherwise return no candidates.
      if (status != null && legacyValue !== undefined && !LIFECYCLE_STAGES.has(legacyValue)) {
        return res.status(400).json({
          error: 'invalid_lifecycle',
          message: `Unknown lifecycle stage "${legacyValue}". Use status for custom lead statuses.`,
        });
      }
      const legacyIsLifecycle =
        legacyValue !== undefined &&
        LIFECYCLE_STAGES.has(legacyValue) &&
        (status != null || !listStatuses.has(legacyValue));

      let legacyStatusProbeLeads: any[] | undefined;
      if (
        status == null &&
        legacyValue !== undefined &&
        !legacyIsLifecycle &&
        !listStatuses.has(legacyValue)
      ) {
        legacyStatusProbeLeads = await getAllLeadsByStatus(listId, legacyValue);
        if (legacyStatusProbeLeads.length === 0) {
          return res.status(400).json({
            error: 'invalid_lifecycle',
            message: `Unknown lifecycle stage "${legacyValue}". Use status for custom lead statuses.`,
          });
        }
      }

      const requestedStatus = status != null
        ? String(status)
        : (legacyValue && !legacyIsLifecycle ? legacyValue : undefined);
      const requestedLifecycle = legacyIsLifecycle ? legacyValue : undefined;

      let leads: any[];
      if (requestedStatus) {
        if (legacyStatusProbeLeads !== undefined) {
          leads = legacyStatusProbeLeads;
        } else {
          leads = await getAllLeadsByStatus(listId, requestedStatus);
        }
      } else if (requestedLifecycle) {
        const allLeads = await crmDb.getAllLeadsByListId(listId);
        leads = allLeads.filter(
          (lead: any) => lifecycleForLead(lead) === requestedLifecycle,
        );
      } else {
        leads = await crmDb.getAllLeadsByListId(listId);
      }
      // Both filters are an intersection: status match AND derived lifecycle match.
      if (requestedStatus && requestedLifecycle) {
        leads = leads.filter((lead: any) => lifecycleForLead(lead) === requestedLifecycle);
      }

      // Filtered HERE, before coverage — not at the mapper. A lead the sequence can reach
      // on no channel would enrol into a row that skips every step and completes having
      // sent nothing; and an empty identity is the leadEmail-index partition key, so the
      // row is invisible to getExistingEnrollment and is re-created on every run.
      //
      // (The older rationale — that the worker RETHROWS and the enrollment retries
      // forever — described behaviour that has since been fixed: undeliverable steps are
      // skipped now. Left corrected rather than deleted because that change is precisely
      // why this test is at-least-one rather than every-channel.)
      //
      // Filtering up front rather than at the mapper keeps one population throughout:
      // leadCount, the missing/present warning counts and the confirm gate all describe
      // exactly the leads that will be enrolled. Filtering later made the dialog report a
      // different set than the one it enrolled — and could raise needsConfirmation over
      // variables missing only on leads that were never candidates.
      //
      // Email-less leads were already reachable (LinkedIn imports, the invite mirror);
      // ENG-2082 made a whole new list type produce them.
      // Both counts, deliberately. Filtering silently would shrink leadCount from 100 to 20
      // with nothing on screen to explain where 80 went — the dialog would look like leads
      // had vanished. Reporting the population AND the enrollable subset lets the caller say
      // "20 of 100 leads can be emailed", which is the true statement.
      const totalLeads = leads.length;
      // Channel-aware: the first version tested `l.email` only, which excluded a
      // LinkedIn-only lead from a LinkedIn sequence the worker could actually deliver.
      const channels = requiredChannels(sequence);
      leads = leads.filter((l: any) => leadIsReachable(l, channels));
      const enrollableLeads = leads.length;

      // Variable coverage across all steps + channels (email subject/body + LinkedIn
      // messageText). Warn — but allow override via `confirm` — when a supported
      // variable is missing for any lead. An unsupported token is no longer a warning:
      // it was refused above (ENG-3401), and `confirm` does not reach past that; the
      // `unsupported` field stays in the warning, always empty, for older clients.
      const templateText = sequence.steps
        .map((s: any) => `${s.subject ?? ''} ${s.bodyHtml ?? ''} ${s.messageText ?? ''}`)
        .join(' ');
      // "first name" counts as firstName: a lead without one would get "Hi ," whichever way it is written.
      const vars = Array.from(new Set(extractVariables(templateText).map(leadFieldOf)))
        .filter((v) => v !== 'senderName' && v !== 'senderEmail');
      const unsupported: string[] = [];
      const supported = vars.filter((v) => isSupportedVariable(v));
      const missing: { variable: string; missing: number; present: number }[] = [];
      for (const v of supported) {
        let miss = 0;
        let pres = 0;
        for (const lead of leads) {
          if (leadHasVariable(lead, v)) pres++;
          else miss++;
        }
        if (miss > 0) missing.push({ variable: v, missing: miss, present: pres });
      }

      if (missing.length > 0 && !confirm) {
        return res.json({
          enrolled: false,
          needsConfirmation: true,
          leadCount: leads.length,
          totalLeads,
          enrollableLeads,
          ...(totalLeads > enrollableLeads ? { [skipKeyForChannels(channels)]: totalLeads - enrollableLeads } : {}),
          warnings: { unsupported, missing },
        });
      }

      const inputs = leads
        .map((l: any) => ({
          sequenceId: req.params.sequenceId,
          userId: authReq.user!.userId,
          listId,
          leadId: l.leadId,
          leadEmail: enrollmentIdentity(l),
          identityCandidates: enrollmentIdentityCandidates(l),
          startAt: startAt ?? undefined,
        }));

      const result = await dripSequenceDb.bulkEnroll(inputs);
      const counts = {
        ...heldUnvalidated(sequence, leads, channels, result),
        totalLeads,
        enrollableLeads,
        ...(totalLeads > enrollableLeads ? { [skipKeyForChannels(channels)]: totalLeads - enrollableLeads } : {}),
      };

      // Auto-enroll is on by default: add listId to sequence's autoEnrollListIds
      // unless it's already there. This means new leads added to this list later
      // will be automatically enrolled.
      const existing = sequence.autoEnrollListIds ?? [];
      // A filtered enrollment is a one-shot selection. Persisting only the list id would
      // discard the filter and auto-enroll every future lead from the list.
      if (!requestedStatus && !requestedLifecycle && !existing.includes(listId)) {
        void dripSequenceDb.updateSequence(req.params.sequenceId, authReq.user!.userId, {
          autoEnrollListIds: [...existing, listId],
        }).catch((e) => console.error('[sequences] autoEnrollListIds update error:', e));
      }

      const { enrolledLeadIds: _enrolledLeadIds, ...resultCounts } = result;
      res.json({ ...resultCounts, ...counts });
    } catch (err: any) {
      if (err instanceof SequenceNotFoundError) return res.status(404).json({ error: err.message });
      if (err instanceof SequenceAuthError) return res.status(403).json({ error: err.message });
      console.error('[sequences] enrollByList error:', err);
      res.status(500).json({ error: 'Failed to enroll leads from list' });
    }
  },
);

// DELETE /api/crm/sequences/:sequenceId/enrollments/:enrollmentId — the owner ends one lead's sequence (exited, manual)
// ENG-3401 (B2): one conditional write (dripSequenceDb.endEnrollmentByOwner): an unknown id or another sequence's enrollment is 404 with nothing written; a
// lead whose sequence already ended is 409 with its current state, untouched (it used to be overwritten as `manual`, and an unknown id made an empty record).
// A lead ended while on hold records exitCause owner_ended_held, only while that hold is still in force. Staff signed in as the customer may end (it only stops
// sending); `by` is then the staff member.
router.delete(
  '/:sequenceId/enrollments/:enrollmentId',
  authenticateToken,
  async (req: Request, res: Response) => {
    const { sequenceId, enrollmentId } = req.params;
    try {
      if (!plausibleId(sequenceId)) return res.status(404).json({ error: ACTION_COPY.sequenceNotFound, message: ACTION_COPY.sequenceNotFoundMessage });
      const sequence = await dripSequenceDb.getSequence(sequenceId);
      if (!sequence) return res.status(404).json({ error: ACTION_COPY.sequenceNotFound, message: ACTION_COPY.sequenceNotFoundMessage });
      const allowed = mayAct('end', req, sequence);
      if (!allowed.ok) return res.status(403).json({ error: 'Forbidden', message: allowed.message });

      const notFound = () => res.status(404).json({ code: 'enrollment_not_found', message: ACTION_COPY.enrollmentNotFound });
      if (!plausibleId(enrollmentId)) return notFound();
      const enrollment = await dripSequenceDb.getEnrollment(enrollmentId, { consistentRead: true });
      if (!enrollment || enrollment.sequenceId !== sequenceId) return notFound();
      const alreadyEnded = (e: typeof enrollment) => res.status(409).json({
        code: 'enrollment_already_ended', status: e.status, exitReason: e.exitReason, completedAt: e.completedAt, message: ACTION_COPY.alreadyEnded(e.exitReason),
      });
      if (enrollment.status !== 'active') return alreadyEnded(enrollment);

      const result = await dripSequenceDb.endEnrollmentByOwner(sequenceId, enrollment, actorOf(req));
      if (result.outcome === 'not_found') return notFound();
      if (result.outcome === 'already_ended') return alreadyEnded(result.enrollment);
      res.json({ success: true, endedWhileHeld: result.cause });
    } catch (err) {
      console.error('[sequences] exitEnrollment error:', (err as Error)?.name, (err as Error)?.message);
      res.status(500).json({ error: 'Failed to exit enrollment', message: ACTION_COPY.endFailed });
    }
  },
);

// POST /api/crm/sequences/:sequenceId/enrollments/:enrollmentId/continue-held — ENG-3401 (B2): the owner continues a lead held because one email we sent it
// cannot be checked for a reply (message_unreadable: thread_missing or bounce_unclassified). The check then reads past that one email (or those notices) and
// the next step goes, unless something else holds it. Body: { heldReason, heldDetail } as the page showed them (optional heldAt and sendKey, checked when
// given). Only the sequence's owner, as a person in the app (personRequest). Any other hold, or one that changed since the page was read, is 409.
router.post(
  '/:sequenceId/enrollments/:enrollmentId/continue-held',
  authenticateToken,
  async (req: Request, res: Response) => {
    const { sequenceId, enrollmentId } = req.params;
    try {
      if (!plausibleId(sequenceId)) return res.status(404).json({ error: ACTION_COPY.sequenceNotFound, message: ACTION_COPY.sequenceNotFoundMessage });
      const sequence = await dripSequenceDb.getSequence(sequenceId);
      if (!sequence) return res.status(404).json({ error: ACTION_COPY.sequenceNotFound, message: ACTION_COPY.sequenceNotFoundMessage });
      const allowed = mayAct('continue', req, sequence);
      if (!allowed.ok) return res.status(403).json({ code: 'person_only', message: allowed.message });

      const notFound = () => res.status(404).json({ code: 'enrollment_not_found', message: ACTION_COPY.enrollmentNotFound });
      if (!plausibleId(enrollmentId)) return notFound();
      const body = (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {};
      const short = (v: unknown, max: number) => typeof v === 'string' && v.length > 0 && v.length <= max;
      const optional = (v: unknown, max: number) => v === undefined || short(v, max);
      // heldDetail may be absent (a busy or unknown hold has none); sendKey is required below whenever the row names an email.
      if (!short(body.heldReason, 64) || !optional(body.heldDetail, 64) || !optional(body.heldAt, 64) || !optional(body.sendKey, 1024)) {
        return res.status(400).json({ code: 'bad_request', message: ACTION_COPY.badRequest });
      }

      const read = () => dripSequenceDb.getEnrollment(enrollmentId, { consistentRead: true });
      let enrollment = await read();
      if (!enrollment || enrollment.sequenceId !== sequenceId) return notFound();
      // In this order: ended; a hold Continue is not for (whatever the page sent: the sentence says what to do instead); a hold other than the one the page
      // showed; the page did not say which email it showed although the row names one; a different email.
      const refuse = (e: NonNullable<typeof enrollment>) => {
        if (e.status !== 'active') {
          return res.status(409).json({ code: 'enrollment_already_ended', ...stateOf(e), message: ACTION_COPY.alreadyEnded(e.exitReason) });
        }
        if (e.heldReason && !isContinuable(e.heldReason, e.heldDetail)) {
          return res.status(409).json({ code: 'not_continuable', ...stateOf(e), message: notContinuableMessage(e) });
        }
        const same = e.heldReason === body.heldReason && e.heldDetail === body.heldDetail && (body.heldAt === undefined || e.heldAt === body.heldAt);
        if (!same) return res.status(409).json({ code: 'hold_changed', ...stateOf(e), message: ACTION_COPY.holdChanged });
        const rowKey = e.heldSend?.sendKey;
        if (rowKey && body.sendKey === undefined) return res.status(400).json({ code: 'send_key_required', message: ACTION_COPY.sendKeyMissing });
        if (body.sendKey !== undefined && rowKey !== body.sendKey) return res.status(409).json({ code: 'hold_changed', ...stateOf(e), message: ACTION_COPY.holdChanged });
        return null;
      };
      const refused = refuse(enrollment);
      if (refused) return refused;
      const expect = { heldReason: enrollment.heldReason as string, heldDetail: enrollment.heldDetail as string };
      if (enrollment.heldSend?.excusedAt) return res.json({ continued: true, alreadyContinued: true }); // a second Continue of the same hold writes nothing
      const notices = enrollment.heldSend?.noticeIds;
      const bounce = expect.heldDetail === 'bounce_unclassified';
      if (!enrollment.heldSend?.sendKey || (bounce && !(Array.isArray(notices) && notices.length > 0))) {
        // Held before this change: which email it is about is not on the row yet (for a bounce, which notices: excusing the whole conversation instead would
        // stop it being read). The lead is looked at now, so the next look records it.
        await dripSequenceDb.lookAtHeldNow(enrollmentId, expect);
        return res.status(409).json({ code: 'hold_not_identified', ...stateOf(enrollment), message: ACTION_COPY.holdNotIdentified });
      }

      const written = await dripSequenceDb.excuseSend(enrollmentId, {
        sendKey: enrollment.heldSend.sendKey,
        ...(bounce ? { noticeIds: notices } : {}),
      }, personOf(req), expect);
      if (written === 'written') return res.json({ continued: true });
      // Refused: the row changed in between. Read it again and say where it stands (another Continue got there first: nothing more to do).
      enrollment = await read();
      if (!enrollment || enrollment.sequenceId !== sequenceId) return notFound();
      const again = refuse(enrollment);
      if (again) return again;
      if (enrollment.heldSend?.excusedAt) return res.json({ continued: true, alreadyContinued: true });
      return res.status(409).json({ code: 'hold_changed', ...stateOf(enrollment), message: ACTION_COPY.holdChanged });
    } catch (err) {
      console.error('[sequences] continueHeld error:', (err as Error)?.name, (err as Error)?.message);
      res.status(500).json({ error: 'Failed to continue enrollment', message: ACTION_COPY.continueFailed });
    }
  },
);

// ─── Step Utilities ───────────────────────────────────────────────────────────

/**
 * @route POST /api/crm/sequences/:sequenceId/steps/test-email
 * @desc Send a test email for a specific step's content
 */
router.post(
  '/:sequenceId/steps/test-email',
  authenticateToken,
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { senderId, senderEmail, senderName, subject, htmlContent, recipients } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!senderEmail || !senderName || !subject || !htmlContent) {
      return res.status(400).json({ message: 'senderEmail, senderName, subject, and htmlContent are required' });
    }

    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ message: 'At least one recipient email is required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    const validEmails = recipients.filter((e: string) => emailRegex.test(e.trim()));

    if (validEmails.length === 0) {
      return res.status(400).json({ message: 'No valid email addresses provided' });
    }

    const CUSTOMER_FRONTEND_URL = process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro';
    const testUnsubscribeUrl = `${CUSTOMER_FRONTEND_URL}/crm-unsubscribe?listId=TEST&leadId=TEST&email=${encodeURIComponent(recipients[0]?.trim() || 'test@example.com')}`;

    const testBanner = `<div style="background-color: #ff9800; color: white; padding: 10px; text-align: center; font-weight: bold; margin-bottom: 20px;">TEST EMAIL - This is a test sequence step email</div>`;

    // Inject banner: inside <body> for full HTML documents, or prepend for fragments
    const withBanner = /<body\b/i.test(htmlContent)
      ? htmlContent.replace(/<body([^>]*)>/i, `<body$1>${testBanner}`)
      : testBanner + htmlContent;
    // Rewrite S3 image URLs through the asset proxy (same as production send path).
    // Use EMAIL_ASSET_BASE_URL so URLs in emails are publicly accessible even when
    // the test send originates from a dev environment with a private BACKEND_URL.
    const assetBaseUrl = process.env.EMAIL_ASSET_BASE_URL || 'https://api.agentweb.pro';
    const withRewrittenImages = rewriteS3ImageUrls(withBanner, assetBaseUrl);
    const withNormalizedUrls = normalizeYoutubeUrls(withRewrittenImages);
    // Wire up unsubscribe URL with the real portal domain
    // The company mailing address goes in, as in the real send, so the test shows what leads get (none set: the test shows none).
    const testHtml = injectUnsubscribeUrl(withNormalizedUrls, testUnsubscribeUrl, undefined, await getMailingAddressOrNull(userId));

    // ENG-266 Part 3: route through the sender's real provider (same fallback pattern
    // as the crm.ts send sites).
    const senderChoice = await resolveSenderForRouteSend(userId, senderId, senderEmail, senderName);
    if (!senderChoice.sender) return sendSenderRefusal(res, senderChoice.refusal);
    const sender: CrmSender = senderChoice.sender;

    let sent = 0;
    let failedCount = 0;
    const failedEmails: string[] = [];
    const failureReasons: Array<{ email: string; reason: string }> = [];

    // ENG-3401: a test goes to the user's own addresses freely; any other address is checked like a real send.
    const refusals = await testRecipientRefusals([userId], authReq.user?.email, validEmails);
    const firstRefusal = refusals.size === validEmails.length ? refusals.get(validEmails[0]) : undefined;
    if (firstRefusal) return res.status(firstRefusal.status).json({ code: firstRefusal.code, message: firstRefusal.message });

    for (const email of validEmails) {
      const refusal = refusals.get(email);
      if (refusal) {
        failedCount++;
        failedEmails.push(email);
        failureReasons.push({ email, reason: refusal.message });
        continue;
      }
      try {
        await sendAsSender(userId, sender, {
          to: email.trim(),
          subject: `[TEST] ${subject}`,
          html: testHtml,
        });
        sent++;
      } catch (err: any) {
        const reason = err.message || String(err);
        console.error(`[sequences] Failed to send test email to ${email}:`, reason);
        failedCount++;
        failedEmails.push(email);
        failureReasons.push({ email, reason });
      }
    }

    return res.json({
      total: validEmails.length,
      sent,
      failed: failedCount,
      failedEmails,
      failureReasons,
    });
  },
);

/**
 * @route POST /api/crm/sequences/:sequenceId/steps/spam-check
 * @desc Use Claude to analyse the email for spam/deliverability issues
 */
router.post(
  '/:sequenceId/steps/spam-check',
  authenticateToken,
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { subject, htmlContent, senderEmail } = req.body;

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!subject || !htmlContent) return res.status(400).json({ message: 'subject and htmlContent are required' });

    try {
      const llm = new LLMService('anthropic.claude-sonnet-4-6', 0, 2000);
      const systemPrompt = `You are an email deliverability expert. Analyse the provided marketing email for spam and deliverability issues.

Return a JSON object with this exact shape:
{
  "passed": boolean,
  "issues": [
    {
      "severity": "error or warning",
      "code": "SNAKE_CASE_CODE",
      "message": "One-sentence description of the issue and why it matters."
    }
  ]
}

Severity rules:
- "error": will definitely cause spam filtering (broken/missing unsubscribe link, deceptive content, URL mismatch)
- "warning": reduces deliverability score (spam trigger words, missing physical address, external font loading, HTML-only with no text alternative, suspicious sender domain)

IMPORTANT — template variables: This is a drip sequence template. Placeholders like {{unsubscribeUrl}}, {{firstName}}, {{email}}, {{companyName}} are intentional template variables that will be replaced with real values at send time. Do NOT flag these as broken links or missing content.

IMPORTANT — image hosting: Images hosted on api.agentweb.pro/asset/ are served through our own domain proxy and are fine. Flag images whose src domain does not match the sending domain AND is not api.agentweb.pro (e.g. raw S3 URLs, external CDNs).

Be precise. Only report genuine issues. If the email looks clean, return an empty issues array.`;

      const userPrompt = `Sender email: ${senderEmail ?? 'not provided'}\nSubject: ${subject}\n\nHTML:\n${htmlContent}`;

      const parsed = await llm.generateJsonRobust<{ passed: boolean; issues: any[] }>(systemPrompt, userPrompt, undefined, {
        userId,
        feature: 'content_gen',
      });
      const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
      const errors = issues.filter((i: any) => i.severity === 'error');
      return res.json({
        passed: errors.length === 0,
        issues,
        errorCount: errors.length,
        warningCount: issues.length - errors.length,
      });
    } catch (err: any) {
      console.error('[spam-check] LLM error:', err.message || err);
      return res.status(500).json({ message: 'Spam check failed' });
    }
  },
);

/**
 * @route POST /api/crm/sequences/:sequenceId/steps/spam-repair
 * @desc Use Claude to fix all spam/deliverability issues in the email.
 *
 * Body:
 *   subject      — current subject line
 *   htmlContent  — current email HTML
 *   issues       — the issues array returned by spam-check
 *   context      — optional free-text user context (e.g. "company is Acme Corp, address is 123 Main St")
 */
router.post(
  '/:sequenceId/steps/spam-repair',
  authenticateToken,
  async (req: Request, res: Response) => {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { subject, htmlContent, issues, context = '' } = req.body as {
      subject: string;
      htmlContent: string;
      issues: Array<{ severity: string; code: string; message: string }>;
      context?: string;
    };

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!htmlContent || !Array.isArray(issues) || issues.length === 0) {
      return res.status(400).json({ message: 'htmlContent and issues[] are required' });
    }

    try {
      const llm = new LLMService('anthropic.claude-sonnet-4-6', 0, 16000);
      const issueList = issues.map(i => `- [${i.severity.toUpperCase()}] ${i.code}: ${i.message}`).join('\n');
      const contextSection = context.trim() ? `\nUser-provided context:\n${context.trim()}\n` : '';

      const systemPrompt = `You are an expert email developer fixing spam and deliverability issues in a marketing email.

Fix EVERY issue listed below. Rules:
1. For unsubscribe links: use {{unsubscribeUrl}} as the href — do NOT invent a URL. If there is no unsubscribe link at all, add a simple unsubscribe footer before </body>.
2. For external font loading (Google Fonts <link> tags, @import url()): remove them entirely from the HTML.
3. For missing physical address: add it to the footer using the user-provided context. If no address is given in context, add a placeholder "[Company Name, Street Address, City, State ZIP]" styled as small grey text.
4. For spam trigger words in the subject: rewrite the subject to communicate the same intent without the triggering words.
5. Preserve the email's visual design, brand, and all content exactly — only make the targeted fixes.

Return your response in this exact format:
<subject>updated subject line here</subject>
<html_content>complete fixed HTML here</html_content>`;

      const userPrompt = `Issues to fix:\n${issueList}\n${contextSection}\nSubject: ${subject}\n\nHTML:\n${htmlContent}`;

      const rawText = await llm.generateRaw(systemPrompt, userPrompt, undefined, {
        userId,
        feature: 'content_gen',
      });

      const htmlMatch = rawText.match(/<html_content>([\s\S]*?)<\/html_content>/i);
      const subjectMatch = rawText.match(/<subject>([\s\S]*?)<\/subject>/i);

      if (!htmlMatch) {
        console.error('[spam-repair] LLM did not return expected tags. Raw:', rawText.slice(0, 500));
        return res.status(500).json({ message: 'Repair failed: model did not return expected format' });
      }

      return res.json({
        subject: subjectMatch ? subjectMatch[1].trim() : subject,
        htmlContent: htmlMatch[1].trim(),
      });
    } catch (err: any) {
      console.error('[spam-repair] LLM error:', err.message || err);
      return res.status(500).json({ message: 'Repair failed' });
    }
  },
);

/**
 * @route POST /api/crm/sequences/:sequenceId/steps/verify-variables
 * @desc Verify template variables in subject+html are covered by leads in enrolled lists
 */
router.post(
  '/:sequenceId/steps/verify-variables',
  authenticateToken,
  async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const userId = authReq.user?.userId;
      const { subject, htmlContent, listId } = req.body;

      if (!userId) {
        return res.status(401).json({ message: 'Unauthorized' });
      }

      // AUTHORIZE BEFORE READING ANYTHING.
      //
      // This route read three things belonging to whoever the ids pointed at, with no
      // ownership check of any kind: the list's leads, the sequence definition, and — in
      // the else-branch — the sequence's enrollments and then each enrolled lead. Both
      // ids come straight from the request, so a caller could aim it at another tenant
      // and read back `totalLeads`, per-variable coverage counts, and a skip-reason key
      // whose NAME leaks whether the victim's sequence contains a LinkedIn step.
      //
      // The sibling enrol-by-list route has always done exactly these two checks. This
      // one is a copy of that check, not an invention.
      //
      // The 'test' sentinel keeps its existing meaning: no sequence to authorize.
      const hasSequence = !!req.params.sequenceId && req.params.sequenceId !== 'test';
      const sequenceForVerify = hasSequence
        ? await dripSequenceDb.getSequence(req.params.sequenceId).catch(() => null)
        : null;
      if (hasSequence) {
        if (!sequenceForVerify) return res.status(404).json({ error: 'Sequence not found' });
        if (sequenceForVerify.userId !== userId) return res.status(403).json({ error: 'Forbidden' });
      }
      if (listId) {
        const list = await crmDb.getLeadListById(listId).catch(() => null);
        if (!list) return res.status(404).json({ error: 'List not found' });
        if (!(await crmDb.canOrgMemberAccessList(userId, list))) {
          return res.status(403).json({ error: 'Forbidden' });
        }
      }

      const allTemplate = (subject || '') + (htmlContent || '');
      const variables = extractVariables(allTemplate);

      let leads: any[] = [];
      let verifyTotalLeads = 0;
      // Declared out here so the response below can name the skip reason after the
      // channel that was actually missing, the same way the two enrol routes do.
      let verifyChannels = new Set<string>(['email']);
      if (listId) {
        // getAllLeadsByListId, not getLeadsByListId.
        //
        // getLeadsByListId returns ONE ~1MB DynamoDB page; db.ts says verbatim "Use this
        // anywhere a complete list is required (enrollment, coverage counts)". The enrol
        // route paginates, so on any list over a page this screen reported coverage over
        // a different, smaller population than the one that gets enrolled — while the
        // comment here claimed they matched. Two screens, same list, contradictory
        // numbers, and coverage warnings computed from a truncated sample.
        const leadsResult = await crmDb.getAllLeadsByListId(listId);
        leads = Array.isArray(leadsResult)
          ? leadsResult
          : ((leadsResult as any).items ?? (leadsResult as any).leads ?? []);
        // Same population the enrol routes use. Without this, this screen reported variable
        // coverage over leads enrol-by-list will never enrol — two screens, same list,
        // contradictory numbers, and coverage warnings raised over rows that were never
        // candidates. ENG-2082 made address-less leads common enough to diverge visibly.
        verifyTotalLeads = leads.length;
        // Mirrors the enrol routes exactly — including their channel awareness, or this
        // screen reports coverage over a different population again.
        verifyChannels = requiredChannels(sequenceForVerify);
        leads = leads.filter((l: any) => leadIsReachable(l, verifyChannels));
      } else if (req.params.sequenceId && req.params.sequenceId !== 'test') {
        // Verify against the sequence's enrolled leads
        const enrollments = await dripSequenceDb.listEnrollmentsForSequence(req.params.sequenceId);
        const leadFetches = enrollments.map((e) =>
          crmDb.getLeadById(e.listId, e.leadId).catch(() => null),
        );
        leads = (await Promise.all(leadFetches)).filter(Boolean);
      }

      const variableCoverage: Record<string, { present: number; missing: number }> = {};
      for (const v of variables) {
        variableCoverage[v] = { present: 0, missing: 0 };
      }

      for (const lead of leads) {
        for (const v of variables) {
          if (leadHasVariable(lead, v)) {
            variableCoverage[v].present++;
          } else {
            variableCoverage[v].missing++;
          }
        }
      }

      return res.json({
        variables,
        variableCoverage,
        leadCount: leads.length,
        ...(verifyTotalLeads > leads.length
          ? { totalLeads: verifyTotalLeads, [skipKeyForChannels(verifyChannels)]: verifyTotalLeads - leads.length }
          : {}),
      });
    } catch (error) {
      console.error('[sequences] verify-variables error:', error);
      return res.status(500).json({ message: 'Failed to verify variables' });
    }
  },
);

/**
 * @route POST /api/crm/sequences/load-from-url
 * @desc Load HTML content from a URL for use in sequence step editing
 */
router.post('/load-from-url', authenticateToken, async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { url } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!url || typeof url !== 'string') {
      return res.status(400).json({ message: 'URL is required and must be a string' });
    }

    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return res.status(400).json({ message: 'Invalid URL format. Must be HTTP or HTTPS.' });
    }

    // ENG-2425: SSRF-safe (DNS-pinned, per-hop re-validated, size-capped).
    let html: string;
    try {
      html = await fetchPublicHtml(url);
    } catch (fetchErr) {
      if (fetchErr instanceof SsrfBlockedError) {
        return res.status(400).json({ message: 'URL must point to a public internet address' });
      }
      throw fetchErr;
    }

    // Extract title
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
    let extractedTitle = titleMatch ? titleMatch[1].trim() : '';
    if (!extractedTitle) {
      const h1Match = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
      extractedTitle = h1Match ? h1Match[1].trim() : 'Newsletter';
    }
    extractedTitle = extractedTitle
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'");

    let bodyContent = '';

    // If this is a complete HTML email document, preserve it as-is (only strip scripts).
    // Stripping <style> or collapsing whitespace destroys email formatting.
    const isFullHtmlDocument = /<html[\s>]/i.test(html);
    if (isFullHtmlDocument) {
      bodyContent = html
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '');
    } else {
      // For plain HTML fragments, extract body content and clean up
      const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
      bodyContent = bodyMatch ? bodyMatch[1] : html;

      bodyContent = bodyContent
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
        .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
        .replace(/<noscript[^>]*>[\s\S]*?<\/noscript>/gi, '');

      // Try to extract main content from semantic tags
      const mainContentSelectors = [
        /<main[^>]*>([\s\S]*?)<\/main>/i,
        /<article[^>]*>([\s\S]*?)<\/article>/i,
        /<div[^>]*class="[^"]*content[^"]*"[^>]*>([\s\S]*?)<\/div>/i,
      ];
      for (const selector of mainContentSelectors) {
        const match = bodyContent.match(selector);
        if (match && match[1].trim().length > 50) {
          bodyContent = match[1];
          break;
        }
      }

      bodyContent = bodyContent
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/\s+/g, ' ')
        .replace(/>\s+</g, '><')
        .trim();
    }

    if (bodyContent.length > 200000) {
      bodyContent = bodyContent.substring(0, 200000);
    }

    // Convert class-based CSS to inline styles now so the stored HTML is email-client-safe.
    // Doing this at import time avoids the LLM call at every test-send or real send.
    // ENG-1961: the inlining LLM call is this user's import, not "system".
    const { html: inlinedContent } = await inlineEmailStyles(bodyContent, { userId });

    return res.json({
      success: true,
      title: extractedTitle,
      message: inlinedContent,
    });
  } catch (error: any) {
    console.error('[sequences] load-from-url error:', error.message || error);
    return res.status(500).json({ message: 'Failed to load content from URL' });
  }
});

export default router;
