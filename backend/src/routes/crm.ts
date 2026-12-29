import { withStoredEmailValidation, emailTrust } from '../services/emailTrust';
import { leadAddressVerdicts, recipientTrust } from '../services/contactGuard';
import { doNotContactRefusal, isReplyToReceivedEmail, testRecipientRefusals, undeliverableRefusal } from '../services/crmSendGuard';
import { outreachStopView, resumeOutreach, stoppedAmong, isStoppedLead } from '../services/outreachStop';
/** ENG-3401: the group email preview and prepare when who replied to earlier outreach could not be read. */
const REPLIED_UNVERIFIED_PREVIEW = 'Could not check who has replied to your earlier outreach, so nothing was prepared. Try again in a minute.';
import express, { Request, Response } from 'express';
import { STATUS_NOTE_MAX_CHARS } from '../utils/agentEngagementLimits';
import { statusAfterReviewedSend, missingReviewDraftError, REVIEW_DRAFT_STATUS } from '../utils/leadSchema';
import { authenticateToken, AuthenticatedRequest } from '../middleware/auth';
import { crmDb, taskDb, subscriberDb, userDb, orgDb, type User } from '../services/db';
import { resolveOrgProfileField } from '../services/orgProfileResolver';
import {
  canAccessCrmList,
  canDestructiveCrmList,
  CRM_EDITOR_REQUIRED_MESSAGE,
  CRM_SHARING_DISABLED_MESSAGE,
  getReadableOrgMemberIds,
} from '../services/crmAccessControl';
import {
  findOwnUnipileAccount,
  isSendRefusedOnLapsedList,
  LIST_ACCOUNT_UNAVAILABLE,
  resolveListLinkedInAccountId,
} from '../services/unipileAccountOwnership';
import { probeIdForAccount } from '../utils/scheduledRunAccountGate';
import { settingsService } from '../services/settingsService';
import { resendService } from '../services/resendService';
import { leadListAlertService } from '../services/leadListAlertService';
import { substituteVariables, extractVariables, leadHasVariable, injectUnsubscribeUrl, checkEmailFormat, injectColorSchemeMeta, appendMailingAddressText } from '../utils/emailVariables';
import { getMailingAddress, getMailingAddressOrNull, mailingAddressRequiredMessage, MAILING_ADDRESS_UNVERIFIED_MESSAGE, MAILING_ADDRESS_MISSING_NOTE, normalizeMailingAddress, mailingAddressEditAllowance, mailingAddressScopeOf, setMailingAddress } from '../services/mailingAddress';
import axios from 'axios';
import { assertPublicHostname, SsrfBlockedError } from '../utils/ssrfGuard';
import { signUnsubscribeUrl, signOneClickUnsubscribeUrl, listUnsubscribeHeaders } from '../utils/unsubscribeUrl';
import { outreachFooterForLead } from '../services/directSendUnsubscribe';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { parse } from 'csv-parse/sync';
import AdmZip from 'adm-zip';
import { emailEventsDb } from '../services/emailEventsDb';
import { dynamodb } from '../config/aws';
import { io } from '../server';
import { isDoNotContact, getDoNotContactReason, staleBounceReasonUpdate } from '../utils/leadContactStatus';
import { isPushedToSmartlead } from '../services/smartleadMarkers';
import { isPushedToLemlist } from '../services/lemlistMarkers';
import { contactSuppressionAuditEnabled, contactSuppressionAuditEvent, guardLeadPutBody, leadWriteChannel, stripServerOwnedCreateKeys, touchesContactSuppression } from '../utils/leadWriteGuard';
import { suppressLeadSideEffects } from '../utils/sessionList';
import { isLinkedInInfraError, LINKEDIN_UNAVAILABLE_MESSAGE } from '../utils/linkedInInfraError';
import { isValidLeadLifecycle, LEAD_LIFECYCLES, isLeadListType, type LeadListType } from '../utils/leadSchema';
import { requiredChannels, leadIsReachable, enrollmentIdentity, enrollmentIdentityCandidates } from '../utils/leadReachability';
import { isEligibleGroupEmailRecipient } from '../utils/groupEmailRecipientValidation';
import { syncContact, SyncInput } from '../services/contactSyncService';
import { isCardRevenueField } from '../services/enrichmentGroups';
import { stripImplicitCardRevenueRouting } from '../services/enrichmentConfigService';
import { normalizeLeadSelection, checkEstimateConfirmation } from '../services/enrichmentCostEstimate';
import { priceEnrichment, quoteEnrichment, quoteFromPriced, type QuoteDeps } from '../services/enrichmentQuote';
import { enrichContact, defaultEnrichmentCache, EnrichmentDeps } from '../services/internalEnrichmentService';
import { dedupContactsForUser } from '../services/contactDedupService';
import {
  dealDb,
  DealAuthError,
  DealNotFoundError,
  DEAL_STAGES,
  DealStage,
  ContactRef,
} from '../services/dealDb';
import Stripe from 'stripe';
import { createStripeClient } from '../services/stripeClientFactory';
import {
  buildBuiltInPresets,
  validateCreateInput,
  generateViewId,
  VALID_SCOPES,
  isPresetViewId,
  SavedView as SavedViewUtil,
  SavedViewScope as SavedViewScopeUtil,
} from '../utils/savedViews';
import { externalCrmSyncService } from '../services/externalCrmSyncService';
import { normalizeAttribution } from '../types/attribution';
import {
  EnrichmentInputError,
  validateFieldDescriptions,
  validateFieldName,
  validateGoal,
  validateInstruction,
  validateOptionalTemplate,
  validateOutputFields,
  validateSources,
  validateSourcesPerField,
} from '../utils/enrichmentValidation';
import { dripSequenceDb } from '../services/dripSequenceDb';
import {
  getEnrichmentConfig as svcGetEnrichmentConfig,
  setEnrichmentConfig as svcSetEnrichmentConfig,
  suggestFieldTypes as svcSuggestFieldTypes,
} from '../services/enrichmentConfigService';
import { buildConfigServiceDeps } from '../services/enrichmentConfigDeps';
import { runEnrichment as svcRunEnrichmentV3 } from '../services/crmEnrichmentServiceV3';
import { buildOrchestratorDeps as buildV3OrchestratorDeps } from '../services/enrichmentV3RealDeps';
import { sanitizeLeadForResponse, shouldHideCardRevenueForViewer } from '../utils/enrichmentMetadataPresentation';
import { getExternalCrmConnection, getMappedAgentwebFields, mappedFieldChanged, resolveSyncStatus } from '../utils/leadSyncStatus';

const LINKEDIN_ACCOUNT_NOT_YOURS_MESSAGE =
  'That LinkedIn account is not connected to your user. Send from one of your own connected LinkedIn accounts (Settings → Connected Accounts).';

const d1StripeSecretKey = process.env.STRIPE_SECRET_KEY;

const enrichmentConfigDeps = buildConfigServiceDeps();
const d1StripeClient = d1StripeSecretKey
  ? createStripeClient(d1StripeSecretKey)
  : null;

const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';

/**
 * Fire-and-forget: enroll a single newly created lead into any sequences that
 * have autoEnrollListIds containing this list. Errors are logged but never surfaced.
 */
// Exported for tests: these decide WHICH leads get auto-enrolled, and the decision
// was previously unpinned — a mutation restoring the email-only gate passed the
// whole suite. Testing the shared predicates is not enough; this pins that crm.ts
// actually calls them.
export async function autoEnrollLeadInSequences(
  userId: string,
  listId: string,
  leadId: string,
  lead: { email?: string; linkedin?: string } | string,
): Promise<void> {
  // Channel-aware, like the two enrol ROUTES.
  //
  // This gated on `if (!leadEmail) return` — so once enrolling a LinkedIn-only list
  // into a LinkedIn sequence became possible, by-list enrolment switched auto-enroll
  // ON for that list (sequences.ts adds it to autoEnrollListIds) while every lead
  // arriving afterwards was silently dropped here for having no address. The feature
  // worked exactly once, for the leads present at the time.
  //
  // Accepts a bare string for the legacy email-only call shape.
  const leadObj = typeof lead === 'string' ? { email: lead } : (lead ?? {});
  try {
    const sequences = await dripSequenceDb.getSequencesByAutoEnrollList(userId, listId);
    for (const seq of sequences) {
      const channels = requiredChannels(seq);
      if (!leadIsReachable(leadObj, channels)) continue;
      const identity = enrollmentIdentity(leadObj);
      // leadEmail is the partition key of leadEmail-index; an empty one makes the row
      // invisible to dedup, so it is recreated and the lead re-messaged every run.
      if (!identity) continue;
      await dripSequenceDb.bulkEnroll([{
        sequenceId: seq.sequenceId,
        userId,
        listId,
        leadId,
        leadEmail: identity,
        identityCandidates: enrollmentIdentityCandidates(leadObj),
        // NOT marked autoEnrolled (ENG-3401): this copy runs for every lead created through the CRM, including the ones an agent adds (MCP manage_leads add, Emma) and the lead
        // panel's Add lead: those are people nobody has validated, and they are held. Only the inbound webhook (a lead who sent their own address) is exempt.
      }]);
    }
  } catch (err) {
    console.error('[crm] autoEnrollLeadInSequences error:', err);
  }
}

/**
 * Fire-and-forget: after a bulk import, re-run bulkEnroll for all current leads
 * in the list against any sequences watching it. The bulkEnroll dedup ensures
 * already-enrolled leads are skipped; only genuinely new leads get added.
 */
export async function autoEnrollListIntoSequences(userId: string, listId: string): Promise<void> {
  try {
    const sequences = await dripSequenceDb.getSequencesByAutoEnrollList(userId, listId);
    if (sequences.length === 0) return;

    // getAllLeadsByListId: getLeadsByListId returns ONE ~1MB page, so a bulk import
    // into a large list auto-enrolled only the first page and silently skipped the rest.
    const leadsResult = await crmDb.getAllLeadsByListId(listId);
    const leads = Array.isArray(leadsResult)
      ? leadsResult
      : ((leadsResult as any).items ?? (leadsResult as any).leads ?? []);

    for (const seq of sequences) {
      const channels = requiredChannels(seq);
      const inputs = leads
        // Channel-aware and predicate-based, matching the enrol routes. `l.email`
        // truthiness admitted junk addresses and excluded LinkedIn-only leads.
        .filter((l: any) => leadIsReachable(l, channels) && !!enrollmentIdentity(l))
        .map((l: any) => ({
          sequenceId: seq.sequenceId,
          userId,
          listId,
          leadId: l.leadId,
          leadEmail: enrollmentIdentity(l),
          identityCandidates: enrollmentIdentityCandidates(l),
        }));
      if (inputs.length > 0) {
        await dripSequenceDb.bulkEnroll(inputs);
      }
    }
  } catch (err) {
    console.error('[crm] autoEnrollListIntoSequences error:', err);
  }
}

/**
 * Normalize LinkedIn URL to standard format: https://www.linkedin.com/in/<username>
 * Strips trailing slashes, query parameters, fragments, and ensures consistent protocol
 */
function normalizeLinkedInUrl(url: string): string {
  if (!url) return '';

  try {
    // Remove whitespace and convert to lowercase
    let normalized = url.trim().toLowerCase();

    // Add https:// if missing
    if (!normalized.startsWith('http://') && !normalized.startsWith('https://')) {
      normalized = 'https://' + normalized;
    }

    // Parse URL
    const urlObj = new URL(normalized);

    // Only accept linkedin.com domains
    if (!urlObj.hostname.endsWith('linkedin.com')) {
      return '';
    }

    // Extract pathname and clean it
    let pathname = urlObj.pathname;

    // Remove trailing slash
    pathname = pathname.replace(/\/$/, '');

    // Only accept /in/ profile URLs (not company pages, etc.)
    const match = pathname.match(/^\/in\/([a-zA-Z0-9_-]+)/);
    if (!match) {
      return '';
    }

    const username = match[1];

    // Return canonical format
    return `https://www.linkedin.com/in/${username}`;
  } catch {
    return '';
  }
}

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50MB limit
  },
});

// Apply authentication middleware to all routes
router.use(authenticateToken);

// enrich.so routes (validate-email, lookup-by-email) live in their own
// sub-router so they can be unit-tested without mocking all of crm.ts.
import enrichSoSubRouter from './crmEnrichSo';
import { validateLeadEmailInBackground, validateLeadsInBackground } from '../services/enrichSoLeadValidation';
import { applyLeadImportFollowups } from '../services/leadImportFollowups';

/** ENG-2996: enrich.so validated this lead's email as deliverable. */
const isValidatedDeliverable = (lead: any): boolean => emailTrust(lead) === 'deliverable'; // the result must be for THIS address (it was bound to the old one when the address changed); a catch-all is not a yes

router.use(enrichSoSubRouter);

// Apollo people-enrichment routes (lookup-by-linkedin, reveal-phone, bulk
// enrich, and the /webhooks/apollo callback). The webhook handler attaches
// its own express.raw body parser before HMAC verification — keep this
// mounted before any global JSON body parser if we add one in the future.
import apolloSubRouter from './crmApollo';
import {
  loadSenderConfig,
  serializeSender,
  validateSender,
  senderSettingName,
  resolveSenderForRouteSend,
  normalizeSender,
} from '../services/crmSenderService';
import { ownedSendingDomains, sendSenderRefusal } from '../services/senderAddressPolicy';
import { withoutAddresses } from '../utils/withoutAddresses';
import { MAILBOX_PROVIDERS, CrmSender, isMailboxSender } from '../services/crmSenderTypes';
import { sendAsSender, SenderDailyLimitExceededError, SenderSendTimeoutError } from '../services/sendAsSender';
import { SenderLimitUnverifiedError } from '../services/senderUsageTracker';
import { confirmEmailDomainClaim } from '../services/emailDomainClaimService';
import { abandonEmailDomainRegistration, assertRegistrableDomain, carryOutEmailDomainPlan, claimForRegistration, domainStaysOnAccount, EmailDomainRefusedError, holderRowLetsRegister, letGoOfEmailDomain, letGoOfReplacedDomain, planEmailDomainRegistration } from '../services/emailDomainRegistration';
import { OutreachPausedError, outreachPauseRefusal } from '../services/outreachPause';
import {
  claimGroupEmail,
  dismissPendingGroupEmail,
  EndedGroupEmail,
  finishGroupEmail,
  groupEmailAddressKey,
  GroupEmailClaim,
  groupEmailContentHash,
  GroupEmailPendingBatch,
  GroupEmailTooLargeError,
  lastEndedGroupEmail,
  loadOpenGroupEmails,
  markGroupEmailAttempted,
  PendingBatchConflictError,
  PendingGroupEmail,
  planGroupEmail,
  recallGroupEmails,
  rememberOldRecipients,
  shownPendingGroupEmail,
  stillOwed,
} from '../services/groupEmailPendingBatchService';
import { certainlyNotSent, failureKind, markNotSent, retryAfterMs } from '../services/sendOutcome';
import { effectiveDailyLimit } from '../services/senderUsageTracker';
import { senderUsageTracker } from '../services/senderUsageTrackerFactory';
import { brandMessagingContextFromGuidelines } from '../services/brandMessagingContext';
import { recordAdminAudit } from '../services/adminAuditLog';
import { validateEmail } from '../utils/validation';
import { parseListPage, pageOf, newestFirst } from '../utils/listPage';
router.use(apolloSubRouter);

const normalizeAlertEvents = (alertEvents: any) => {
  if (alertEvents === undefined) {
    return undefined;
  }
  if (!Array.isArray(alertEvents)) {
    throw new Error('alertEvents must be an array');
  }
  const normalized = alertEvents
    .map((event) => (typeof event === 'string' ? event.trim().toLowerCase() : ''))
    .filter(Boolean);
  return Array.from(new Set(normalized));
};

const getCrmSenderIds = async (userId: string) => {
  const config = await loadSenderConfig(userId);
  return config.senders.map((sender) => sender.id).filter(Boolean);
};


const normalizeSenderId = (senderId: any) => {
  if (senderId === null || senderId === undefined || senderId === '') {
    return null;
  }
  if (typeof senderId !== 'string') {
    return senderId;
  }
  return senderId.trim();
};

const leadMatchesSearch = (lead: any, rawSearchQuery: string): boolean => {
  const searchQuery = rawSearchQuery.trim().toLowerCase();
  if (!searchQuery) {
    return true;
  }

  const standardFieldValues = [
    lead.email,
    lead.firstName,
    lead.lastName,
    `${lead.firstName || ''} ${lead.lastName || ''}`.trim(),
    lead.company,
    lead.phone,
    lead.title,
    lead.notes,
    lead.linkedin,
  ];

  if (
    standardFieldValues.some((value) =>
      String(value || '').toLowerCase().includes(searchQuery)
    )
  ) {
    return true;
  }

  const customFields = lead.customFields && typeof lead.customFields === 'object'
    ? lead.customFields
    : {};

  const customFieldValueMatch = Object.values(customFields).some((value) =>
    String(value || '').toLowerCase().includes(searchQuery)
  );
  if (customFieldValueMatch) {
    return true;
  }

  return Object.keys(customFields).some((key) =>
    key.toLowerCase().includes(searchQuery)
  );
};

const ENGAGED_EVENT_KEYWORDS = ['clicked', 'replied', 'received'];

const textIncludesEngagementKeyword = (value: any): boolean => {
  const normalized = String(value || '').toLowerCase();
  return ENGAGED_EVENT_KEYWORDS.some((keyword) => normalized.includes(keyword));
};

const leadHasManualEngagedEvents = (lead: any): boolean => {
  const manualEngagements = Array.isArray(lead?.engagements) ? lead.engagements : [];
  return manualEngagements.some((engagement: any) =>
    textIncludesEngagementKeyword(engagement?.eventType) ||
    textIncludesEngagementKeyword(JSON.stringify(engagement?.eventData || {}))
  );
};

const buildEngagedLeadLookup = async (listId: string, userId: string): Promise<{
  engagedEmails: Set<string>;
  engagedLinkedinUrls: Set<string>;
}> => {
  const engagedEmails = new Set<string>();
  const engagedLinkedinUrls = new Set<string>();

  try {
    const user = await userDb.getUserById(userId);
    const userEmailDomain = user?.emailDomain?.trim();

    if (userEmailDomain) {
      const domainEvents = await emailEventsDb.getEventsByEmailDomain(userEmailDomain);
      for (const event of domainEvents) {
        if (
          textIncludesEngagementKeyword(event?.eventType) ||
          textIncludesEngagementKeyword(JSON.stringify(event?.data || {}))
        ) {
          const leadEmail = String(event?.leadEmail || '').trim().toLowerCase();
          if (leadEmail) {
            engagedEmails.add(leadEmail);
          }
        }
      }
    }

    const linkedInEvents = await emailEventsDb.getEventsByEmailDomain(`linkedin-${listId}`);
    for (const event of linkedInEvents) {
      if (
        textIncludesEngagementKeyword(event?.eventType) ||
        textIncludesEngagementKeyword(JSON.stringify(event?.data || {}))
      ) {
        const linkedInUrl = String(event?.leadEmail || '').trim().toLowerCase();
        if (linkedInUrl) {
          engagedLinkedinUrls.add(linkedInUrl);
        }
      }
    }
  } catch (error) {
    console.error(`Error building engaged lead lookup for list ${listId}:`, error);
  }

  return {
    engagedEmails,
    engagedLinkedinUrls,
  };
};

const leadMatchesEngagedLookup = (
  lead: any,
  lookup: { engagedEmails: Set<string>; engagedLinkedinUrls: Set<string> }
): boolean => {
  if (leadHasManualEngagedEvents(lead)) {
    return true;
  }

  const normalizedEmail = String(lead?.email || '').trim().toLowerCase();
  if (normalizedEmail && lookup.engagedEmails.has(normalizedEmail)) {
    return true;
  }

  const normalizedLinkedIn = String(lead?.linkedin || '').trim().toLowerCase();
  if (normalizedLinkedIn && lookup.engagedLinkedinUrls.has(normalizedLinkedIn)) {
    return true;
  }

  const manualEngagements = Array.isArray(lead?.engagements) ? lead.engagements : [];
  return manualEngagements.some((engagement: any) =>
      textIncludesEngagementKeyword(engagement?.eventType) ||
      textIncludesEngagementKeyword(JSON.stringify(engagement?.eventData || {}))
    );
};

const leadMatchesICPFlag = (lead: any): boolean => {
  if (lead?.isICP !== undefined && lead?.isICP !== null) {
    return Number(lead.isICP) === 1;
  }
  return lead?.icpMatch?.isMatch === true;
};

const leadMatchesEngagedFlag = (
  lead: any,
  lookup?: { engagedEmails: Set<string>; engagedLinkedinUrls: Set<string> } | null
): boolean => {
  if (lead?.isEngaged !== undefined && lead?.isEngaged !== null) {
    return Number(lead.isEngaged) === 1;
  }
  if (lookup) {
    return leadMatchesEngagedLookup(lead, lookup);
  }
  return leadHasManualEngagedEvents(lead);
};

const updateLeadFlag = async (listId: string, leadId: string, updates: { isICP?: 0 | 1; isEngaged?: 0 | 1 }) => {
  const expressions: string[] = [];
  const values: Record<string, any> = {
    ':updatedAt': new Date().toISOString(),
  };

  if (updates.isICP !== undefined) {
    expressions.push('isICP = :isICP');
    values[':isICP'] = updates.isICP;
  }
  if (updates.isEngaged !== undefined) {
    expressions.push('isEngaged = :isEngaged');
    values[':isEngaged'] = updates.isEngaged;
  }
  if (expressions.length === 0) {
    return;
  }
  expressions.push('updatedAt = :updatedAt');

  await dynamodb.update({
    TableName: `${TABLE_PREFIX}AW-Leads`,
    Key: { listId, leadId },
    UpdateExpression: `SET ${expressions.join(', ')}`,
    ExpressionAttributeValues: values,
  }).promise();
};

const ensureLeadICPFlags = async (listId: string) => {
  let lastKey: any = undefined;
  do {
    const batch = await crmDb.getLeadsByListId(listId, 200, lastKey);
    const leadsToUpdate = batch.items.filter((lead: any) => {
      const targetValue = lead?.icpMatch?.isMatch === true ? 1 : 0;
      const currentValue = lead?.isICP === undefined || lead?.isICP === null
        ? null
        : Number(lead.isICP);
      return currentValue !== targetValue;
    });
    await Promise.all(
      leadsToUpdate.map((lead: any) =>
        updateLeadFlag(listId, lead.leadId, { isICP: lead?.icpMatch?.isMatch === true ? 1 : 0 })
      )
    );
    lastKey = batch.lastEvaluatedKey;
  } while (lastKey);
};

const ensureLeadEngagedFlags = async (listId: string, userId: string) => {
  const lookup = await buildEngagedLeadLookup(listId, userId);
  let lastKey: any = undefined;
  do {
    const batch = await crmDb.getLeadsByListId(listId, 200, lastKey);
    const leadsToUpdate = batch.items.filter((lead: any) => {
      const targetValue = leadMatchesEngagedLookup(lead, lookup) ? 1 : 0;
      const currentValue = lead?.isEngaged === undefined || lead?.isEngaged === null
        ? null
        : Number(lead.isEngaged);
      return currentValue !== targetValue;
    });
    await Promise.all(
      leadsToUpdate.map((lead: any) =>
        updateLeadFlag(listId, lead.leadId, {
          isEngaged: leadMatchesEngagedLookup(lead, lookup) ? 1 : 0,
        })
      )
    );
    lastKey = batch.lastEvaluatedKey;
  } while (lastKey);
};

const fetchAllLeadsByList = async (listId: string, pageSize: number): Promise<any[]> => {
  let lastKey: any = undefined;
  const items: any[] = [];
  do {
    const result = await crmDb.getLeadsByListId(listId, pageSize, lastKey);
    items.push(...result.items);
    lastKey = result.lastEvaluatedKey;
  } while (lastKey);
  return items;
};

const fetchAllLeadsByFlagIndex = async (
  listId: string,
  flagType: 'icp' | 'engaged',
  pageSize: number
): Promise<any[]> => {
  let lastKey: any = undefined;
  const items: any[] = [];
  try {
    do {
      const result = flagType === 'icp'
        ? await crmDb.getLeadsByICPFlag(listId, 1, pageSize, lastKey)
        : await crmDb.getLeadsByEngagedFlag(listId, 1, pageSize, lastKey);
      items.push(...result.items);
      lastKey = result.lastEvaluatedKey;
    } while (lastKey);
    return items;
  } catch (error: any) {
    console.warn(`Falling back from ${flagType} index for list ${listId}:`, error?.message || error);
    return fetchAllLeadsByList(listId, pageSize);
  }
};

const fetchAllLeadsByStatusIndex = async (
  listId: string,
  status: string,
  pageSize: number
): Promise<any[]> => {
  let lastKey: any = undefined;
  const items: any[] = [];
  try {
    do {
      const result = await crmDb.getLeadsByStatus(listId, status, pageSize, lastKey);
      items.push(...result.items);
      lastKey = result.lastEvaluatedKey;
    } while (lastKey);
    return items;
  } catch (error: any) {
    console.warn(`Falling back from status index for list ${listId}:`, error?.message || error);
    return fetchAllLeadsByList(listId, pageSize);
  }
};

// ──────────────────────────────────────────────────────────────────────────────

// Lead List Routes

/**
 * @route POST /api/crm/sync
 * @desc Unified sync endpoint — the single entry point for all inbound CRM
 *       signals (signup, Stripe, lead_form, emma_session, fathom, manual).
 *       Enforces idempotency, identity resolution, event logging, and score
 *       recompute. See `contactSyncService.ts` for details.
 * @access Private (JWT)
 */
router.post('/sync', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user?.userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const body = req.body as Partial<SyncInput>;

    if (!body || !body.source || !body.sourceRecordId || !body.eventType || !body.identity) {
      return res.status(400).json({
        message:
          'Invalid body. Required: source, sourceRecordId, eventType, identity.',
      });
    }

    // IDOR guard: tenantId is the partition for downstream contact storage.
    // If a client supplies a tenantId that doesn't match their auth identity,
    // they're attempting to write into another tenant's timeline. Reject.
    // If absent, stamp it from the authenticated user (or the delegation
    // target — req.user.userId is already the customer in delegated sessions).
    if (body.tenantId && body.tenantId !== authReq.user.userId) {
      return res.status(403).json({ message: 'tenantId mismatch' });
    }
    body.tenantId = authReq.user.userId;

    const result = await syncContact(body as SyncInput);
    return res.json(result);
  } catch (error: any) {
    console.error('Error in POST /api/crm/sync:', error);
    const msg = typeof error?.message === 'string' ? error.message : 'Sync failed';
    const status = /required|no email|no sourceRecordId/i.test(msg) ? 400 : 500;
    return res.status(status).json({ message: msg });
  }
});

/**
 * @route POST /api/crm/registration-status
 * @desc  Join a batch of emails against AW-Users to learn which ones registered
 *        for an AgentWeb account and which became premium (active/trialing)
 *        users. Powers the internal funnel report's signup/premium attribution
 *        without duplicating user data onto lead records. Read-only.
 * @access Admin only — this queries the platform-wide AW-Users table for
 *         arbitrary emails (an account-enumeration surface). It is an
 *         admin/founder funnel concern, not a per-tenant capability.
 * @body  { emails: string[] }  (1..1000 emails)
 * @returns { statuses: RegistrationStatus[], summary: { total, registered, premium } }
 */
const REGISTRATION_STATUS_MAX_EMAILS = 1000;
router.post('/registration-status', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    if (!authReq.user?.userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    if (!authReq.user?.isAdmin) {
      return res.status(403).json({ message: 'Admin access required' });
    }

    const body = (req.body as { emails?: unknown; includeChatSessionCount?: unknown }) ?? {};
    const emails = body.emails;
    if (!Array.isArray(emails) || emails.length === 0) {
      return res.status(400).json({ message: 'Invalid body. Required: emails (non-empty array of strings).' });
    }
    if (emails.length > REGISTRATION_STATUS_MAX_EMAILS) {
      return res.status(400).json({
        message: `Too many emails. Max ${REGISTRATION_STATUS_MAX_EMAILS} per request.`,
      });
    }

    const includeChatSessionCount = body.includeChatSessionCount === true;
    const statuses = await userDb.getRegistrationStatusByEmails(emails as string[], {
      includeChatSessionCount,
    });
    const summary = {
      total: statuses.length,
      registered: statuses.filter((s) => s.registered).length,
      premium: statuses.filter((s) => s.isPremium).length,
    };

    return res.json({ statuses, summary });
  } catch (error: any) {
    console.error('Error in POST /api/crm/registration-status:', error);
    return res.status(500).json({ message: error?.message || 'Failed to resolve registration status' });
  }
});

// --------------------------------------------------------------------------
// Saved Views (H1) — user-customized filter/sort combos over /crm tabs.
// Built-in presets are returned from code (can't be edited/deleted); user
// views are persisted on the User record via db.ts User.savedViews.
// Pure logic (validation, preset shapes, id gen) lives in utils/savedViews.ts
// and is unit-tested there.
// --------------------------------------------------------------------------

/**
 * @route GET /api/crm/saved-views
 * @desc Return built-in presets + user's saved views.
 * @access Private
 */
router.get('/saved-views', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const user = await userDb.getUserById(userId);
    const userViews: SavedViewUtil[] = Array.isArray(user?.savedViews)
      ? user!.savedViews!.map((v) => ({
          viewId: v.viewId,
          name: v.name,
          scope: v.scope,
          filters: v.filters,
          sort: v.sort,
          isPreset: false,
          createdAt: v.createdAt,
        }))
      : [];
    const presets = buildBuiltInPresets(userId);
    return res.json({ views: [...presets, ...userViews] });
  } catch (error: any) {
    console.error('Error in GET /api/crm/saved-views:', error);
    return res.status(500).json({ message: error?.message || 'Failed to fetch saved views' });
  }
});

/**
 * @route POST /api/crm/saved-views
 * @desc Create a new user-saved view.
 * @access Private
 */
router.post('/saved-views', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const parsed = validateCreateInput(req.body || {});
    if (!parsed.ok) {
      return res.status(400).json({ message: parsed.error });
    }

    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const newView = {
      viewId: generateViewId(),
      name: parsed.value.name,
      scope: parsed.value.scope as SavedViewScopeUtil,
      filters: parsed.value.filters,
      sort: parsed.value.sort,
      isPreset: false as const,
      createdAt: new Date().toISOString(),
    };

    const existingViews = Array.isArray(user.savedViews) ? user.savedViews : [];
    const nextViews = [...existingViews, newView];
    await userDb.updateUser(userId, { savedViews: nextViews } as any);
    return res.status(201).json(newView);
  } catch (error: any) {
    console.error('Error in POST /api/crm/saved-views:', error);
    return res.status(500).json({ message: error?.message || 'Failed to create saved view' });
  }
});

/**
 * @route PUT /api/crm/saved-views/:viewId
 * @desc Update a user-saved view. Presets are immutable (returns 400).
 * @access Private
 */
router.put('/saved-views/:viewId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const { viewId } = req.params;
    if (isPresetViewId(viewId)) {
      return res.status(400).json({ message: 'Built-in presets cannot be modified' });
    }

    const { name, scope, filters, sort } = req.body || {};
    if (scope !== undefined && !VALID_SCOPES.includes(scope)) {
      return res.status(400).json({ message: `scope must be one of ${VALID_SCOPES.join(', ')}` });
    }

    const user = await userDb.getUserById(userId);
    const existingViews = Array.isArray(user?.savedViews) ? user!.savedViews! : [];
    const idx = existingViews.findIndex((v) => v.viewId === viewId);
    if (idx === -1) {
      return res.status(404).json({ message: 'View not found' });
    }
    const updated = {
      ...existingViews[idx],
      ...(name !== undefined ? { name: String(name).trim() } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(filters !== undefined ? { filters } : {}),
      ...(sort !== undefined ? { sort } : {}),
    };
    const nextViews = [...existingViews];
    nextViews[idx] = updated;
    await userDb.updateUser(userId, { savedViews: nextViews } as any);
    return res.json(updated);
  } catch (error: any) {
    console.error('Error in PUT /api/crm/saved-views/:viewId:', error);
    return res.status(500).json({ message: error?.message || 'Failed to update saved view' });
  }
});

/**
 * @route DELETE /api/crm/saved-views/:viewId
 * @desc Delete a user-saved view. Presets are immutable (returns 400).
 * @access Private
 */
router.delete('/saved-views/:viewId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    const { viewId } = req.params;
    if (isPresetViewId(viewId)) {
      return res.status(400).json({ message: 'Built-in presets cannot be deleted' });
    }
    const user = await userDb.getUserById(userId);
    const existingViews = Array.isArray(user?.savedViews) ? user!.savedViews! : [];
    const idx = existingViews.findIndex((v) => v.viewId === viewId);
    if (idx === -1) {
      return res.status(404).json({ message: 'View not found' });
    }
    const nextViews = existingViews.filter((v) => v.viewId !== viewId);
    await userDb.updateUser(userId, { savedViews: nextViews } as any);
    return res.json({ success: true, viewId });
  } catch (error: any) {
    console.error('Error in DELETE /api/crm/saved-views/:viewId:', error);
    return res.status(500).json({ message: error?.message || 'Failed to delete saved view' });
  }
});

const CROSS_LIST_LEAD_STATUSES = new Set(['pending_review']);
const CROSS_LIST_LEADS_CAP = 500;
const CROSS_LIST_CONCURRENCY = 5;

/**
 * @route GET /api/crm/leads
 * @desc Leads with a given status across every list the caller can access
 *       (own + org-shared). Powers the CRM Inbox "Pending Review" quick
 *       filter (ENG-2361). Each lead is annotated with listId + listName.
 * @access Private
 * @query status — required; v1 accepts only "pending_review"
 */
router.get('/leads', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const status = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    if (!CROSS_LIST_LEAD_STATUSES.has(status)) {
      return res.status(400).json({ message: 'status must be "pending_review"' });
    }

    // Same enumeration as GET /lists: own lists + org-shared members' lists.
    const ownLists = (await crmDb.getLeadListsByUserId(userId)) || [];
    const memberIds = await getReadableOrgMemberIds(userId);
    const memberLists = memberIds.length > 0
      ? (await Promise.all(memberIds.map((id) => crmDb.getLeadListsByUserId(id)))).flat()
      : [];
    const candidateLists = [...ownLists, ...memberLists].filter(Boolean);
    const accessible = await Promise.all(candidateLists.map((list: any) => canAccessCrmList(userId, list)));
    const lists = candidateLists.filter((_list: any, i: number) => accessible[i]);

    const collected: any[] = [];
    let truncated = false;
    for (let i = 0; i < lists.length; i += CROSS_LIST_CONCURRENCY) {
      if (collected.length >= CROSS_LIST_LEADS_CAP) {
        truncated = true;
        break;
      }
      const batch = lists.slice(i, i + CROSS_LIST_CONCURRENCY);
      const results = await Promise.all(
        batch.map((list: any) => fetchAllLeadsByStatusIndex(list.listId, status, 200))
      );
      results.forEach((leads, j) => {
        const list: any = batch[j];
        for (const lead of leads) {
          // The index fallback returns the whole list — re-check the status.
          if (lead?.status !== status) continue;
          collected.push({ ...sanitizeLeadForResponse(lead, userId), listId: list.listId, listName: list.name });
        }
      });
    }

    collected.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    if (collected.length > CROSS_LIST_LEADS_CAP) truncated = true;
    const leads = collected.slice(0, CROSS_LIST_LEADS_CAP);

    res.json({ leads, total: leads.length, truncated });
  } catch (error: any) {
    console.error('Error in GET /api/crm/leads:', error);
    res.status(500).json({ message: error?.message || 'Failed to fetch leads' });
  }
});

/**
 * @route GET /api/crm/leads/:leadId/enrichment
 * @desc Internal enrichment endpoint (D1) — joins AW-Users + Stripe for a
 *       single Contact at read time. Caches per-email for 1h.
 *       Requires ?listId=<id> because AW-Leads composite key is (listId, leadId).
 * @access Private (owner only)
 */
router.get('/leads/:leadId/enrichment', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { leadId } = req.params;
    const listId = typeof req.query.listId === 'string' ? req.query.listId : '';
    if (!listId) {
      return res.status(400).json({ message: 'listId query parameter is required' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    const email = lead.email ? String(lead.email).toLowerCase().trim() : '';
    if (!email) {
      return res.json({
        isUser: false,
        signupDate: null,
        subscriptionType: null,
        stripeStatus: null,
        mrr: 0,
        currentPeriodEnd: null,
        stripeCustomerId: null,
      });
    }

    const deps: EnrichmentDeps = {
      getUserByEmail: async (e: string) => {
        const u = await userDb.getUserByEmail(e);
        return u ? (u as any) : null;
      },
      getStripeSubscriptionForCustomer: async (customerId: string) => {
        try {
          if (!d1StripeClient) return null;
          const subs = await d1StripeClient.subscriptions.list({
            customer: customerId,
            status: 'all',
            limit: 10,
          });
          if (!subs.data || subs.data.length === 0) return null;
          const statusPriority: Record<string, number> = {
            active: 0, trialing: 1, past_due: 2, canceled: 3,
          };
          const sorted = [...subs.data].sort(
            (a: any, b: any) =>
              (statusPriority[a.status] ?? 99) - (statusPriority[b.status] ?? 99)
          );
          const sub: any = sorted[0];
          // Uses `findBasePlanItem` rather than `items.data[0]` — a
          // subscription can carry a seat-billing extra-seat line item
          // (ENG-2243..2246) alongside the plan item, and `items.data`
          // order is not guaranteed. `items.data[0]` could price this
          // lead's MRR enrichment off the seat item instead of the plan
          // (ENG-2257). See `findBasePlanItem`'s doc comment in
          // stripeService.ts. Imported dynamically (like routes/stripe.ts)
          // so this route doesn't eagerly pull in stripeService's heavier
          // transitive import graph (e.g. waitlistDb's AWS.config.update at
          // module load) for requests that never hit this branch.
          const { findBasePlanItem, getSubscriptionPeriodEndIso } = await import('../services/stripeService');
          const basePlanItem = sub?.items?.data ? findBasePlanItem(sub) : undefined;
          const priceId = basePlanItem?.price?.id;
          const price = basePlanItem?.price;
          const mrrCents = price?.unit_amount
            ? (price.recurring?.interval === 'year'
                ? Math.round(price.unit_amount / 12)
                : price.unit_amount)
            : 0;
          // Basil moved current_period_end onto subscription items (ENG-405).
          const currentPeriodEnd = getSubscriptionPeriodEndIso(basePlanItem ? { items: { data: [basePlanItem] }, current_period_end: (sub as any).current_period_end } : sub) ?? null;
          return {
            id: sub.id,
            status: sub.status,
            currentPeriodEnd,
            mrrCents,
            priceId,
          };
        } catch (err) {
          console.warn('[enrichment] Stripe list failed:', (err as any)?.message);
          return null;
        }
      },
    };

    const result = await enrichContact(email, deps, defaultEnrichmentCache);
    return res.json(result);
  } catch (error: any) {
    console.error('Error in GET /api/crm/leads/:leadId/enrichment:', error);
    return res.status(500).json({ message: error.message || 'Enrichment failed' });
  }
});

/**
 * @route GET /api/crm/org-members
 * @desc Return org members for the current user's org (for account owner dropdown)
 * @access Private
 */
router.get('/org-members', async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const user = await userDb.getUserById(userId);
    if (!user) return res.status(401).json({ message: 'Unauthorized' });

    if (!user.orgId) {
      // No org — return just the current user as the only member
      return res.json({
        success: true,
        members: [{ userId: user.userId, email: user.email, displayName: user.displayName ?? null }],
      });
    }

    const members = await orgDb.getOrgMembers(user.orgId);
    const safeMembers = members.map((m) => ({
      userId: m.userId,
      email: m.email,
      displayName: m.displayName ?? null,
    }));

    return res.json({ success: true, members: safeMembers });
  } catch (err) {
    console.error('[CRM] GET /org-members error:', err);
    return res.status(500).json({ message: 'Internal server error' });
  }
});

/**
 * @route GET /api/crm/lists
 * @desc Get all lead lists for the authenticated user
 * @access Private
 */
router.get('/lists', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // ENG-1611: with `limit` or `cursor` the answer is one page; without them it stays the plain array.
    const page = parseListPage(req.query);
    if (page && 'error' in page) {
      return res.status(400).json({ message: page.error });
    }

    const ownLists = await crmDb.getLeadListsByUserId(userId);
    const newest = newestFirst('listId');

    // Also include org members' lists — gated on shareSettings.crm.enabled
    // (ENG-686 follow-up: this route pre-dated the org-share model and
    // unconditionally merged in every member's lists regardless of the
    // toggle; found via live QA).
    const memberIds = await getReadableOrgMemberIds(userId);
    if (memberIds.length > 0) {
      const memberListArrays = await Promise.all(
        memberIds.map((id) => crmDb.getLeadListsByUserId(id))
      );
      const memberLists = memberListArrays.flat().filter(Boolean).map((l) => ({ ...l, fromOrgMember: true }));
      if (page) return res.json(pageOf([...(ownLists || []).sort(newest), ...memberLists.sort(newest)], page));
      return res.json([...(ownLists || []), ...memberLists]);
    }

    res.json(page ? pageOf((ownLists || []).sort(newest), page) : ownLists);
  } catch (error: any) {
    console.error('Error fetching lead lists:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch lead lists' });
  }
});

/**
 * @route GET /api/crm/contacts
 * @desc Return all of the user's leads deduped by lowercased email.
 *       Powers the /crm Inbox tab — replaces client-side per-list fetch+dedup
 *       which was 30-90s on 5000+ lead accounts.
 * @access Private
 * @query listType? "sales" | "customers" | "session" — restrict to a list type (default: all EXCEPT
 *        session lists, whose per-visit rows are telemetry, not contacts — ask for them explicitly)
 * @query listIds? comma-separated listIds to restrict to a subset
 * @query limit? max deduped rows to return (default: all)
 * @query sort? "heat" | "recent" (default: heat)
 */
router.get('/contacts', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { listType, listIds, limit, sort, cursor } = req.query as Record<string, string | undefined>;

    if (listType !== undefined && !isLeadListType(listType)) {
      return res.status(400).json({ message: 'listType must be "sales", "customers" or "session"' });
    }

    if (sort !== undefined && sort !== 'heat' && sort !== 'recent') {
      return res.status(400).json({ message: 'sort must be "heat" or "recent"' });
    }

    let parsedLimit: number | undefined;
    if (limit !== undefined) {
      const n = Number(limit);
      if (!Number.isFinite(n) || n < 1 || n > 10000) {
        return res.status(400).json({ message: 'limit must be a number between 1 and 10000' });
      }
      parsedLimit = Math.floor(n);
    }

    if (cursor !== undefined) {
      try {
        const parsed = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'));
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      } catch {
        return res.status(400).json({ message: 'Invalid cursor' });
      }
    }

    const parsedListIds = listIds
      ? listIds.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;

    // Collect userIds to dedup across: own + readable org members — gated on
    // shareSettings.crm.enabled (ENG-686 follow-up: this route pre-dated the
    // org-share model and unconditionally merged in every member's contacts
    // regardless of the toggle; found via live QA).
    const userIdsToDedup: string[] = [userId];
    {
      const memberIds = await getReadableOrgMemberIds(userId);
      userIdsToDedup.push(...memberIds);
    }

    const started = Date.now();
    const perUserResults = await Promise.all(
      userIdsToDedup.map((uid) =>
        dedupContactsForUser({
          userId: uid,
          listType: listType as LeadListType | undefined,
          listIds: uid === userId ? parsedListIds : undefined,
          limit: parsedLimit,
          sort: sort as 'heat' | 'recent' | undefined,
          cursor: uid === userId ? cursor : undefined,
          rawFetchLimit: 5000,
        })
      )
    );

    // Merge deduped contacts across users, re-dedup by email
    const contactMap = new Map<string, any>();
    let rawCount = 0;
    let noEmailCount = 0;
    let listsCount = 0;
    for (const r of perUserResults) {
      rawCount += r.rawCount;
      noEmailCount += r.noEmailCount ?? 0;
      listsCount += r.listsCount;
      for (const c of r.contacts) {
        // dedupKey, never email: an email-less contact carries `email: ''`, so keying on
        // the address here would merge every phone-only contact across every user into one.
        const key = c.dedupKey || c.email?.toLowerCase() || '';
        if (!contactMap.has(key)) contactMap.set(key, c);
      }
    }

    let contacts = Array.from(contactMap.values());
    // Re-sort
    if (!sort || sort === 'heat') {
      contacts.sort((a, b) => (b.heatScore ?? 0) - (a.heatScore ?? 0) || new Date(b.lastContactAt ?? 0).getTime() - new Date(a.lastContactAt ?? 0).getTime());
    } else {
      contacts.sort((a, b) => new Date(b.lastContactAt ?? 0).getTime() - new Date(a.lastContactAt ?? 0).getTime());
    }
    const total = contacts.length;
    if (parsedLimit !== undefined) contacts = contacts.slice(0, parsedLimit);

    // noEmailCount travels with the rest. Live-testing the phone-only work showed the
    // service computing it and this route quietly dropping it, so the UI still had no way
    // to explain a total that is smaller than rawCount.
    const result = { contacts, total, rawCount, listsCount, noEmailCount };
    const durationMs = Date.now() - started;
    const primaryResult = perUserResults[0];

    return res.json({
      contacts: result.contacts,
      total: result.total,
      rawCount: result.rawCount,
      // How many of rawCount have no email. They are INCLUDED in contacts (ENG-2082), so
      // without this the caller sees total < rawCount and cannot explain the difference.
      // Adding it to `result` alone was not enough — this response enumerates its fields.
      noEmailCount: result.noEmailCount,
      listsCount: result.listsCount,
      durationMs,
      ...(primaryResult?.nextCursor !== undefined && { nextCursor: primaryResult.nextCursor }),
      ...(primaryResult?.hasMore !== undefined && { hasMore: primaryResult.hasMore }),
    });
  } catch (error: any) {
    console.error('Error in /api/crm/contacts:', error?.message || error);
    return res.status(500).json({ message: error?.message || 'Failed to load contacts' });
  }
});

/**
 * @route POST /api/crm/lists
 * @desc Create a new lead list
 * @access Private
 */
router.post('/lists', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { name, description, alertEvents, alertCcEmails, listSenderId, autoDraftEnabled, statusConfig, listType } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ message: 'List name is required' });
    }

    if (listType !== undefined && !isLeadListType(listType)) {
      return res.status(400).json({ message: 'listType must be "sales", "customers" or "session"' });
    }

    let normalizedAlertEvents: string[] | undefined;
    try {
      normalizedAlertEvents = normalizeAlertEvents(alertEvents);
    } catch (error: any) {
      return res.status(400).json({ message: error.message || 'Invalid alertEvents' });
    }

    const normalizedListSenderId = normalizeSenderId(listSenderId);
    if (normalizedListSenderId !== null && typeof normalizedListSenderId !== 'string') {
      return res.status(400).json({ message: 'listSenderId must be a string or null' });
    }
    if (normalizedListSenderId) {
      const senderIds = await getCrmSenderIds(userId);
      if (!senderIds.includes(normalizedListSenderId)) {
        return res.status(400).json({ message: 'listSenderId must reference a configured sender' });
      }
    }

    if (autoDraftEnabled !== undefined && typeof autoDraftEnabled !== 'boolean') {
      return res.status(400).json({ message: 'autoDraftEnabled must be a boolean' });
    }

    let normalizedCcEmails: string[] | undefined;
    if (alertCcEmails !== undefined) {
      if (!Array.isArray(alertCcEmails)) {
        return res.status(400).json({ message: 'alertCcEmails must be an array' });
      }
      if (alertCcEmails.length > 10) {
        return res.status(400).json({ message: 'alertCcEmails cannot have more than 10 entries' });
      }
      for (const email of alertCcEmails) {
        if (typeof email !== 'string' || !validateEmail(email.trim())) {
          return res.status(400).json({ message: `Invalid email in alertCcEmails: ${email}` });
        }
      }
      normalizedCcEmails = alertCcEmails.map((e: string) => e.trim().toLowerCase());
    }

    const list = await crmDb.createLeadList(
      userId,
      name.trim(),
      description?.trim(),
      normalizedAlertEvents,
      normalizedListSenderId,
      autoDraftEnabled === true,
      undefined, // autoDraftInstruction
      undefined, // autoSendEnabled
      statusConfig,
      listType
    );

    if (normalizedCcEmails && normalizedCcEmails.length > 0) {
      await crmDb.updateLeadList(list.listId, { alertCcEmails: normalizedCcEmails });
      (list as any).alertCcEmails = normalizedCcEmails;
    }

    res.status(201).json(list);
  } catch (error: any) {
    console.error('Error creating lead list:', error);
    res.status(500).json({ message: error.message || 'Failed to create lead list' });
  }
});

/**
 * @route GET /api/crm/lists/:listId
 * @desc Get a specific lead list
 * @access Private
 */
router.get('/lists/:listId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);

    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    // Verify ownership
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    res.json(list);
  } catch (error: any) {
    console.error('Error fetching lead list:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch lead list' });
  }
});

/**
 * @route GET /api/crm/lists/:listId/metrics
 * @desc Get aggregate email metrics (sent, delivered, opened, clicked, bounced, unsubscribed + rates)
 *       for all leads in the list. Computed on demand by joining lead emails with AW-EmailEvents.
 * @access Private
 */
router.get('/lists/:listId/metrics', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    // Resolve the owner userId (org member lists use list.userId, not authReq.user.userId)
    const ownerId = list.userId ?? userId;
    const owner = await userDb.getUserById(ownerId);
    const emailDomain = owner?.emailDomain;

    if (!emailDomain) {
      return res.json({ sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0, openRate: null, clickRate: null, bounceRate: null });
    }

    // Collect all lead emails in this list (paginate through all pages)
    const leadEmails = new Set<string>();
    let lastKey: any = undefined;
    do {
      const batch = await crmDb.getLeadsByListId(listId, 200, lastKey);
      for (const lead of batch.items as any[]) {
        if (lead.email) leadEmails.add(lead.email.toLowerCase());
      }
      lastKey = batch.lastEvaluatedKey;
    } while (lastKey);

    if (leadEmails.size === 0) {
      return res.json({ sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0, openRate: null, clickRate: null, bounceRate: null });
    }

    // Fetch all email events for this domain, then filter to leads in this list
    const allEvents = await emailEventsDb.getEventsByEmailDomain(emailDomain);
    const listEvents = allEvents.filter(e => e.leadEmail && leadEmails.has(e.leadEmail.toLowerCase()));

    // Unique-recipient sets per event type (avoid double-counting multiple opens/clicks)
    const deliveredRecipients = new Set<string>();
    const openedRecipients = new Set<string>();
    const clickedRecipients = new Set<string>();
    let bounced = 0;
    let unsubscribed = 0;

    // Count sent emails per emailId→recipient (each unique emailId+leadEmail pair = 1 sent)
    const sentPairs = new Set<string>();

    // Per-subject breakdown (subject from event.data.subject)
    type SubjectStats = {
      sentPairs: Set<string>;
      deliveredRecipients: Set<string>;
      openedRecipients: Set<string>;
      clickedRecipients: Set<string>;
      bounced: number;
      unsubscribed: number;
    };
    const bySubject = new Map<string, SubjectStats>();

    const getSubjectStats = (subject: string): SubjectStats => {
      if (!bySubject.has(subject)) {
        bySubject.set(subject, {
          sentPairs: new Set(),
          deliveredRecipients: new Set(),
          openedRecipients: new Set(),
          clickedRecipients: new Set(),
          bounced: 0,
          unsubscribed: 0,
        });
      }
      return bySubject.get(subject)!;
    };

    for (const event of listEvents) {
      const recipient = event.leadEmail!.toLowerCase();
      const subject = (event.data as any)?.subject || 'Unknown';
      const ss = getSubjectStats(subject);

      switch (event.eventType) {
        case 'email.delivered':
          deliveredRecipients.add(recipient);
          sentPairs.add(`${event.emailId}|${recipient}`);
          ss.deliveredRecipients.add(recipient);
          ss.sentPairs.add(`${event.emailId}|${recipient}`);
          break;
        case 'email.opened':
          openedRecipients.add(recipient);
          ss.openedRecipients.add(recipient);
          break;
        case 'email.clicked':
          clickedRecipients.add(recipient);
          ss.clickedRecipients.add(recipient);
          break;
        case 'email.bounced':
          bounced++;
          sentPairs.add(`${event.emailId}|${recipient}`);
          ss.bounced++;
          ss.sentPairs.add(`${event.emailId}|${recipient}`);
          break;
        case 'email.unsubscribed':
          unsubscribed++;
          ss.unsubscribed++;
          break;
      }
    }

    const sent = sentPairs.size;
    const delivered = deliveredRecipients.size;
    const opened = openedRecipients.size;
    const clicked = clickedRecipients.size;

    const openRate = delivered > 0 ? Math.round((opened / delivered) * 1000) / 10 : null;
    const clickRate = delivered > 0 ? Math.round((clicked / delivered) * 1000) / 10 : null;
    const bounceRate = sent > 0 ? Math.round((bounced / sent) * 1000) / 10 : null;

    // Build per-subject metrics array sorted by sent desc
    const subjects = Array.from(bySubject.entries()).map(([subject, ss]) => {
      const sSent = ss.sentPairs.size;
      const sDelivered = ss.deliveredRecipients.size;
      const sOpened = ss.openedRecipients.size;
      const sClicked = ss.clickedRecipients.size;
      return {
        subject,
        sent: sSent,
        delivered: sDelivered,
        opened: sOpened,
        clicked: sClicked,
        bounced: ss.bounced,
        unsubscribed: ss.unsubscribed,
        openRate: sDelivered > 0 ? Math.round((sOpened / sDelivered) * 1000) / 10 : null,
        clickRate: sDelivered > 0 ? Math.round((sClicked / sDelivered) * 1000) / 10 : null,
        bounceRate: sSent > 0 ? Math.round((ss.bounced / sSent) * 1000) / 10 : null,
      };
    }).sort((a, b) => b.sent - a.sent);

    return res.json({ sent, delivered, opened, clicked, bounced, unsubscribed, openRate, clickRate, bounceRate, subjects });
  } catch (error: any) {
    console.error('Error fetching list email metrics:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch list metrics' });
  }
});

/**
 * @route PUT /api/crm/lists/:listId
 * @desc Update a lead list
 * @access Private
 */
router.put('/lists/:listId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { name, description, displayFields, sortConfig, alertEvents, alertCcEmails, listSenderId, linkedInAccountId, icpsOnly, engagedOnly, autoDraftEnabled, statusConfig, conversionMapping, listType } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const updates: {
      name?: string;
      description?: string;
      displayFields?: string[];
      sortConfig?: { column: string; direction: 'asc' | 'desc' } | null;
      alertEvents?: string[];
      alertCcEmails?: string[];
      listSenderId?: string | null;
      linkedInAccountId?: string | null;
      autoDraftEnabled?: boolean;
      icpsOnly?: boolean;
      engagedOnly?: boolean;
      statusConfig?: Array<{ value: string; label: string; color: string; type: 'active' | 'won' | 'lost' | 'churned' }>;
      conversionMapping?: { qualifiedStatus?: string | null } | null;
      listType?: LeadListType;
    } = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        return res.status(400).json({ message: 'List name cannot be empty' });
      }
      updates.name = name.trim();
    }

    if (description !== undefined) {
      updates.description = typeof description === 'string' ? description.trim() : '';
    }

    if (displayFields !== undefined) {
      if (Array.isArray(displayFields)) {
        updates.displayFields = displayFields;
      } else {
        return res.status(400).json({ message: 'displayFields must be an array' });
      }
    }

    if (sortConfig !== undefined) {
      if (sortConfig === null) {
        updates.sortConfig = null;
      } else if (typeof sortConfig === 'object' && !Array.isArray(sortConfig)) {
        const column = typeof sortConfig.column === 'string' ? sortConfig.column.trim() : '';
        const direction = typeof sortConfig.direction === 'string' ? sortConfig.direction.toLowerCase() : '';
        if (!column) {
          return res.status(400).json({ message: 'sortConfig.column is required' });
        }
        if (direction !== 'asc' && direction !== 'desc') {
          return res.status(400).json({ message: 'sortConfig.direction must be "asc" or "desc"' });
        }
        updates.sortConfig = { column, direction: direction as 'asc' | 'desc' };
      } else {
        return res.status(400).json({ message: 'sortConfig must be an object or null' });
      }
    }

    if (alertEvents !== undefined) {
      try {
        updates.alertEvents = normalizeAlertEvents(alertEvents) || [];
      } catch (error: any) {
        return res.status(400).json({ message: error.message || 'Invalid alertEvents' });
      }
    }

    if (alertCcEmails !== undefined) {
      if (!Array.isArray(alertCcEmails)) {
        return res.status(400).json({ message: 'alertCcEmails must be an array' });
      }
      if (alertCcEmails.length > 10) {
        return res.status(400).json({ message: 'alertCcEmails cannot have more than 10 entries' });
      }
      for (const email of alertCcEmails) {
        if (typeof email !== 'string' || !validateEmail(email.trim())) {
          return res.status(400).json({ message: `Invalid email in alertCcEmails: ${email}` });
        }
      }
      updates.alertCcEmails = alertCcEmails.map((e: string) => e.trim().toLowerCase());
    }

    if (listSenderId !== undefined) {
      const normalizedListSenderId = normalizeSenderId(listSenderId);
      if (normalizedListSenderId !== null && typeof normalizedListSenderId !== 'string') {
        return res.status(400).json({ message: 'listSenderId must be a string or null' });
      }
      if (normalizedListSenderId) {
        const senderIds = await getCrmSenderIds(userId);
        if (!senderIds.includes(normalizedListSenderId)) {
          return res.status(400).json({ message: 'listSenderId must reference a configured sender' });
        }
      }
      updates.listSenderId = normalizedListSenderId;
    }

    if (linkedInAccountId !== undefined) {
      if (linkedInAccountId !== null && typeof linkedInAccountId !== 'string') {
        return res.status(400).json({ message: 'linkedInAccountId must be a string or null' });
      }
      if (linkedInAccountId) {
        const own = await findOwnUnipileAccount(userId, linkedInAccountId);
        if (!own) {
          return res.status(400).json({ message: 'linkedInAccountId must reference one of your connected LinkedIn accounts' });
        }
        // ENG-2840: the portal names a legacy row by its stored id; sends need the provider's.
        updates.linkedInAccountId = probeIdForAccount(own as any);
      } else {
        updates.linkedInAccountId = linkedInAccountId;
      }
    }

    if (icpsOnly !== undefined) {
      if (typeof icpsOnly !== 'boolean') {
        return res.status(400).json({ message: 'icpsOnly must be a boolean' });
      }
      if (icpsOnly === true && list.icpsOnly !== true) {
        await ensureLeadICPFlags(listId);
      }
      updates.icpsOnly = icpsOnly;
    }

    if (engagedOnly !== undefined) {
      if (typeof engagedOnly !== 'boolean') {
        return res.status(400).json({ message: 'engagedOnly must be a boolean' });
      }
      if (engagedOnly === true && list.engagedOnly !== true) {
        await ensureLeadEngagedFlags(listId, userId);
      }
      updates.engagedOnly = engagedOnly;
    }

    if (autoDraftEnabled !== undefined) {
      if (typeof autoDraftEnabled !== 'boolean') {
        return res.status(400).json({ message: 'autoDraftEnabled must be a boolean' });
      }
      updates.autoDraftEnabled = autoDraftEnabled;
    }

    if (statusConfig !== undefined) {
      if (!Array.isArray(statusConfig)) {
        return res.status(400).json({ message: 'statusConfig must be an array' });
      }
      for (const entry of statusConfig) {
        if (!entry.value || !entry.label || !entry.color || !entry.type) {
          return res.status(400).json({ message: 'Each statusConfig entry must have value, label, color, and type' });
        }
        if (!['active', 'won', 'lost', 'churned'].includes(entry.type)) {
          return res.status(400).json({ message: 'statusConfig type must be one of: active, won, lost, churned' });
        }
      }
      updates.statusConfig = statusConfig;
    }

    // ENG-926 §F — which status means "qualified" for the Meta conversion relay.
    // Three accepted shapes, and the difference between them is the whole point:
    //   null                          → clear the override; relay matches by name again
    //   { qualifiedStatus: null }     → QualifiedLead off for this list
    //   { qualifiedStatus: 'sql' }    → that status, and only that one, is qualified
    if (conversionMapping !== undefined) {
      if (conversionMapping !== null) {
        if (typeof conversionMapping !== 'object' || Array.isArray(conversionMapping)) {
          return res.status(400).json({ message: 'conversionMapping must be an object or null' });
        }
        const qualified = (conversionMapping as any).qualifiedStatus;
        if (qualified !== undefined && qualified !== null && typeof qualified !== 'string') {
          return res.status(400).json({ message: 'conversionMapping.qualifiedStatus must be a string or null' });
        }
        if (typeof qualified === 'string' && qualified.trim()) {
          // Reject a status this list does not have, rather than accepting a mapping that
          // silently matches nothing. A relay that quietly stops emitting is the failure
          // this whole card is about.
          const known = Array.isArray(updates.statusConfig) ? updates.statusConfig : list.statusConfig;
          const normalize = (v: any) =>
            typeof v === 'string' ? v.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
          const target = normalize(qualified);
          const exists =
            !Array.isArray(known) ||
            known.length === 0 ||
            known.some((e: any) => normalize(e?.value) === target || normalize(e?.label) === target);
          if (!exists) {
            return res.status(400).json({
              message: `conversionMapping.qualifiedStatus "${qualified}" is not a status on this list`,
            });
          }
        }
      }
      updates.conversionMapping = conversionMapping;
    }

    if (listType !== undefined) {
      if (!isLeadListType(listType)) {
        return res.status(400).json({ message: 'listType must be "sales", "customers" or "session"' });
      }
      if (list.listType) {
        return res.status(400).json({ message: 'listType is already set and cannot be changed' });
      }
      updates.listType = listType;
    }

    const updatedList = await crmDb.updateLeadList(listId, updates);
    res.json(updatedList);
  } catch (error: any) {
    console.error('Error updating lead list:', error);
    res.status(500).json({ message: error.message || 'Failed to update lead list' });
  }
});

/**
 * @route GET /api/crm/lists/:listId/enrichment-config
 * @desc Read the v3.1 enrichment config for a list. Returns the stored config
 *       or a default built from the list's field schema (with isDefault: true).
 * @access Private
 */
router.get('/lists/:listId/enrichment-config', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { listId } = req.params;
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const result = await svcGetEnrichmentConfig({ listId, userId }, enrichmentConfigDeps);
    return res.json(result);
  } catch (error) {
    console.error('[crm] GET enrichment-config failed:', error);
    return res.status(500).json({ message: 'Failed to read enrichment config' });
  }
});

/**
 * @route PUT /api/crm/lists/:listId/enrichment-config
 * @desc Save the v3.1 enrichment config for a list. Server stamps
 *       updatedAt / updatedBy regardless of client-provided values.
 * @access Private
 */
router.put('/lists/:listId/enrichment-config', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { listId } = req.params;
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const config = req.body;
    try {
      const { config: saved, warnings } = await svcSetEnrichmentConfig(
        { listId, userId, config },
        enrichmentConfigDeps,
      );
      return res.json({ config: saved, isDefault: false, warnings });
    } catch (validationError: any) {
      if (validationError?.name === 'ConfigValidationError') {
        return res.status(400).json({ message: validationError.message });
      }
      throw validationError;
    }
  } catch (error) {
    console.error('[crm] PUT enrichment-config failed:', error);
    return res.status(500).json({ message: 'Failed to save enrichment config' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/enrichment-config/suggest-types
 * @desc Suggest a field type for each newly-added field. Phase 1 uses a
 *       name-based heuristic; LLM upgrade in Phase 1.5.
 * @access Private
 */
router.post('/lists/:listId/enrichment-config/suggest-types', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { listId } = req.params;
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const fields = Array.isArray(req.body?.fields) ? req.body.fields : [];
    const types = await svcSuggestFieldTypes({ fields }, enrichmentConfigDeps);
    return res.json({ types });
  } catch (error) {
    console.error('[crm] POST suggest-types failed:', error);
    return res.status(500).json({ message: 'Failed to suggest field types' });
  }
});

/**
 * ENG-2716/2720: dependencies for the pre-run quote (services/enrichmentQuote.ts). The quote itself, which
 * keeps dollars server-side and returns a percent of the allowance, lives there so it is testable.
 */
const getQuoteDeps = async (): Promise<QuoteDeps> => {
  // Dynamic import, like the other CrmEnrichmentService uses in this file.
  const { CrmEnrichmentService } = await import('../services/crmEnrichmentService');
  return {
    getLeadsPage: (listId, limit, lastKey) => crmDb.getLeadsByListId(listId, limit, lastKey as any),
    // A list with no saved config is quoted on the reference config (as before). A saved config that cannot be
    // READ must not be: the run would fail on it, so issuing a price and a confirmation token for it would be
    // misleading. The error goes through; the route answers with a generic 500 and no token.
    getSavedConfig: async (listId, userId) => {
      const stored = await svcGetEnrichmentConfig({ listId, userId }, enrichmentConfigDeps);
      return stored.isDefault ? undefined : stored.config;
    },
    // Mirrors the resolver (enrichmentIdentityResolver.ts): a blank or placeholder-domain email is not an identity signal.
    hasUsableEmail: (email) =>
      typeof email === 'string' && email.trim().length > 0 && !CrmEnrichmentService.isPlaceholderDomain(email.split('@')[1] || ''),
  };
};

const parseLeadIds = (body: any): string[] | undefined => normalizeLeadSelection(body?.leadIds);

/**
 * @route POST /api/crm/lists/:listId/leads/enrich-v3/estimate
 * @desc ENG-2716: pre-run cost estimate + confirmation token. Read-only: no
 *       vendor calls and nothing is written, but it pages the list's leads and
 *       reads the usage ledger to express the cost as a percent of the allowance. Client echoes `confirmationToken` as
 *       `confirmEstimateToken` on the enrich-v3 POST.
 * @access Private
 */
router.post('/lists/:listId/leads/enrich-v3/estimate', async (req: Request, res: Response) => {
  try {
    const userId = (req as AuthenticatedRequest).user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    const { listId } = req.params;
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }
    const quote = await quoteEnrichment(await getQuoteDeps(), { userId, listId, leadIds: parseLeadIds(req.body) });
    return res.json(quote.customerView);
  } catch (error) {
    console.error('[v3][route] enrich-v3 estimate failed:', error);
    return res.status(500).json({ message: 'Enrichment estimate failed' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/enrich-v3?mode=preview|enrich
 * @desc Run the v3.1 enrichment waterfall on all leads in the list using the
 *       saved per-list config. Synchronous in Phase 1a — returns the final
 *       run report directly. Phase 1b will switch this to async + Socket.IO
 *       progress for larger lists.
 *
 *       Phase 1a scope: identity resolution + Apollo direct-map + writes work
 *       with real services. Web tier and LLM extraction are stubbed (fields
 *       not covered by Apollo will appear as `missing` in the report).
 * @access Private
 */
router.post('/lists/:listId/leads/enrich-v3', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { listId } = req.params;
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    if (req.query.mode !== undefined && typeof req.query.mode !== 'string') {
      return res.status(400).json({ message: 'mode must be a single value' });
    }

    if (req.query.mode === 'estimate') {
      // ENG-2715: cost estimate before the user confirms a run. Read-only.
      const stored = await svcGetEnrichmentConfig({ listId, userId }, enrichmentConfigDeps);
      if (stored.isDefault) {
        return res.status(400).json({
          message: 'No enrichment config saved for this list. Open Enrichment Config and save one first.',
        });
      }
      const quote = await quoteEnrichment(await getQuoteDeps(), { userId, listId, leadIds: parseLeadIds(req.body) });
      return res.json(quote.customerView);
    }

    const mode = (req.query.mode === 'preview' ? 'preview' : 'enrich') as 'preview' | 'enrich';

    // Preview accepts a full inline config in body.inlineConfig; enrich uses
    // the persisted per-list config.
    let config: any;
    if (mode === 'preview') {
      if (!req.body?.inlineConfig) {
        return res.status(400).json({ message: 'preview mode requires inlineConfig in request body' });
      }
      // A preview run buys real Enigma values, so the client's inline config
      // gets the same card-revenue sanitising a saved config gets (ENG-1388).
      config = stripImplicitCardRevenueRouting(req.body.inlineConfig);
    } else {
      const stored = await svcGetEnrichmentConfig({ listId, userId }, enrichmentConfigDeps);
      if (stored.isDefault) {
        return res.status(400).json({
          message: 'No enrichment config saved for this list. Open Enrichment Config and save one first.',
        });
      }
      config = stored.config;
    }

    const refreshFields = Array.isArray(req.body?.refreshFields) ? req.body.refreshFields : undefined;
    const leadIds = parseLeadIds(req.body);
    if (mode === 'enrich') {
      // ENG-2716: a supplied estimate token must match the current estimate;
      // a missing one is rejected only once the portal confirm dialog ships.
      const supplied = req.body?.confirmEstimateToken;
      const required = process.env.ENRICH_V3_REQUIRE_COST_CONFIRMATION === 'true';
      if (supplied !== undefined || required) {
        // Only the internal price is needed to compare tokens; the customer view (usage reads) is built for the 409 body alone.
        const priced = await priceEnrichment(await getQuoteDeps(), { userId, listId, leadIds });
        const check = checkEstimateConfirmation(supplied, priced.estimate, required);
        if (!check.ok) {
          return res.status(409).json({
            message: check.reason === 'missing'
              ? 'Confirm the enrichment cost estimate before starting.'
              : 'The enrichment cost estimate changed. Review and confirm the new estimate.',
            code: 'ENRICH_ESTIMATE_CONFIRMATION_REQUIRED',
            estimate: (await quoteFromPriced(userId, priced)).customerView,
          });
        }
      }
    }
    // ENG-1388: user-initiated runs may use Enigma card revenue (flag/allowlist-gated).
    const deps = buildV3OrchestratorDeps(userId, { enigma: true });
    const socketId = typeof req.body?.socketId === 'string' ? req.body.socketId : undefined;
    console.log(`[v3][route] enrich-v3 POST listId=${listId} userId=${userId} mode=${mode} socketId=${socketId ?? '∅'} leadIds=${leadIds?.length ?? 'all'}`);
    const { buildListContext } = await import('../emma/enrichmentToolRunner');
    const listContext = buildListContext(list);
    const result = await svcRunEnrichmentV3(
      { listId, userId, config, mode, refreshFields, leadIds, listContext },
      deps,
      {
        userId,
        socketId,
        socketEmit: (room, event, payload) => io.to(room).emit(event, payload),
      },
    );
    console.log(`[v3][route] enrich-v3 response listId=${listId} processed=${result.processed} durationMs=${result.durationMs}`);
    if (result.budgetStop) {
      return res.status(result.processed === 0 ? 402 : 200).json({ ...result, message: result.budgetStop.message });
    }
    return res.json(result);
  } catch (error) {
    console.error('[v3][route] enrich-v3 failed:', error);
    return res.status(500).json({ message: 'Enrichment run failed' });
  }
});

/**
 * @route DELETE /api/crm/lists/:listId
 * @desc Delete a lead list and all its leads
 * @access Private
 */
router.delete('/lists/:listId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    await crmDb.deleteLeadList(listId);
    res.json({ success: true, message: 'Lead list deleted successfully' });
  } catch (error: any) {
    console.error('Error deleting lead list:', error);
    res.status(500).json({ message: error.message || 'Failed to delete lead list' });
  }
});

// Lead Routes

/**
 * @route GET /api/crm/lists/:listId/leads
 * @desc Get leads in a list with pagination
 * @access Private
 * @query page - Page number (default: 1, 1-indexed)
 * @query limit - Number of items per page (default: 50, max: 100)
 * @query search - Search leads by standard/custom fields (server-side)
 */
router.get('/lists/:listId/leads', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const page = req.query.page ? parseInt(req.query.page as string, 10) : 1;
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const engagedOnlyQuery = req.query.engagedOnly;
    const statusQuery = typeof req.query.status === 'string' ? req.query.status.trim() : '';
    const linkedInConnectedQuery = req.query.linkedInConnected;
    const syncStatusQuery = typeof req.query.syncStatus === 'string' ? req.query.syncStatus.trim() : '';

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    // The connected CRM (HubSpot or Attio — a list is only ever connected to
    // one) drives the sync-status filter + per-lead resolution. The
    // syncStatus param is only honored when the list is actually connected.
    const crmConn = getExternalCrmConnection(list);
    const syncStatusFilter = crmConn.connected ? syncStatusQuery : '';

    // Validate inputs
    const validPage = Math.max(1, page);
    const validLimit = Math.min(Math.max(1, limit), 500); // Between 1 and 500

    let filteredLeads: any[] = [];
    let hasMoreLeads = true;
    let totalFilteredCount: number | null = null;
    let knownTotalPages: number | null = null;

    let effectiveEngagedOnly = list.engagedOnly === true;
    if (engagedOnlyQuery !== undefined) {
      if (engagedOnlyQuery === 'true') {
        effectiveEngagedOnly = true;
      } else if (engagedOnlyQuery === 'false') {
        effectiveEngagedOnly = false;
      } else {
        return res.status(400).json({ message: 'engagedOnly must be "true" or "false"' });
      }
    }

    const linkedInConnectedFilter = linkedInConnectedQuery === 'true';

    if (list.icpsOnly || search || effectiveEngagedOnly || statusQuery || linkedInConnectedFilter || syncStatusFilter) {
      // Filtered mode: use flag indexes when possible, then apply remaining filters in-memory.
      const fetchLimit = Math.max(validLimit, 200);

      let candidateLeads: any[] = [];
      if (list.icpsOnly && effectiveEngagedOnly) {
        candidateLeads = await fetchAllLeadsByFlagIndex(listId, 'engaged', fetchLimit);
      } else if (list.icpsOnly) {
        candidateLeads = await fetchAllLeadsByFlagIndex(listId, 'icp', fetchLimit);
      } else if (effectiveEngagedOnly) {
        candidateLeads = await fetchAllLeadsByFlagIndex(listId, 'engaged', fetchLimit);
      } else if (statusQuery) {
        candidateLeads = await fetchAllLeadsByStatusIndex(listId, statusQuery, fetchLimit);
      } else {
        candidateLeads = await fetchAllLeadsByList(listId, fetchLimit);
      }

      const needsEngagedLookupFallback = effectiveEngagedOnly &&
        candidateLeads.some((lead: any) => lead?.isEngaged === undefined || lead?.isEngaged === null);
      const engagedLookup = needsEngagedLookupFallback
        ? await buildEngagedLeadLookup(listId, userId)
        : null;

      // Build a set of connected LinkedIn URLs if the filter is active
      let connectedLinkedInUrlSet: Set<string> | null = null;
      if (linkedInConnectedFilter) {
        const accountId = await resolveListLinkedInAccountId(list as any);
        if (!accountId) {
          // No account assigned — filter returns nothing
          return res.json({ leads: [], page: validPage, limit: validLimit, totalPages: 0, hasMore: false, totalFilteredCount: 0 });
        }
        const { getAllConnectionsByAccount } = await import('../services/unipileConnectionsDb');
        const connections = await getAllConnectionsByAccount(accountId);
        connectedLinkedInUrlSet = new Set(
          connections.map((c: any) => (c.publicProfileUrl as string || '').trim().toLowerCase().replace(/\/?$/, '/'))
        );
      }

      const allMatchingLeads = candidateLeads.filter((lead: any) => {
        if (list.icpsOnly && !leadMatchesICPFlag(lead)) {
          return false;
        }
        if (effectiveEngagedOnly && !leadMatchesEngagedFlag(lead, engagedLookup)) {
          return false;
        }
        if (search && !leadMatchesSearch(lead, search)) {
          return false;
        }
        if (statusQuery && (lead.status || null) !== statusQuery) {
          return false;
        }
        if (connectedLinkedInUrlSet !== null) {
          if (!lead.linkedin) return false;
          const normalized = (lead.linkedin as string).trim().toLowerCase().replace(/\/?$/, '/');
          if (!connectedLinkedInUrlSet.has(normalized)) return false;
        }
        if (syncStatusFilter && resolveSyncStatus(lead, crmConn.connected) !== syncStatusFilter) {
          return false;
        }
        return true;
      });

      totalFilteredCount = allMatchingLeads.length;
      const targetLeadsToSkip = (validPage - 1) * validLimit;
      const targetLeadsToReturn = validLimit;
      filteredLeads = allMatchingLeads.slice(targetLeadsToSkip, targetLeadsToSkip + targetLeadsToReturn);
      hasMoreLeads = allMatchingLeads.length > targetLeadsToSkip + targetLeadsToReturn;
      knownTotalPages = Math.max(1, Math.ceil(totalFilteredCount / validLimit));

      if (filteredLeads.length === 0 && validPage > 1) {
        return res.json({
          leads: [],
          page: validPage,
          limit: validLimit,
          totalPages: validPage - 1,
          hasMore: false,
          totalFilteredCount,
        });
      }
    } else {
      // No filter, use normal pagination
      let lastEvaluatedKey = undefined;

      // For page > 1, fetch previous pages to get the cursor
      if (validPage > 1) {
        for (let p = 1; p < validPage; p++) {
          const prevResult = await crmDb.getLeadsByListId(listId, validLimit, lastEvaluatedKey);
          lastEvaluatedKey = prevResult.lastEvaluatedKey;
          if (!lastEvaluatedKey) {
            // We've reached the end, return empty results
            return res.json({
              leads: [],
              page: validPage,
              limit: validLimit,
              totalPages: p,
              hasMore: false,
            });
          }
        }
      }

      // Fetch the current page
      const result = await crmDb.getLeadsByListId(listId, validLimit, lastEvaluatedKey);
      filteredLeads = result.items;
      hasMoreLeads = !!result.lastEvaluatedKey;
    }

    // Add engagement counts to each lead, then strip internal CRM-history
    // audit fields (siblingLeadId/ListId/UserId, remap source) before sending
    // to the customer-portal.
    const leadsWithCounts = await Promise.all(
      filteredLeads.map(async (lead: any) => {
        const engagementCounts = await crmDb.getLeadEngagementCount(listId, lead.leadId, userId);
        return {
          ...sanitizeLeadForResponse({
            ...lead,
            engagementCount: engagementCounts.total,
            engagementCountLast7Days: engagementCounts.last7Days,
            totalAllMessages: engagementCounts.totalAllMessages,
          }, userId),
          syncStatus: resolveSyncStatus(lead, crmConn.connected),
        };
      })
    );

    // Calculate total pages (approximate - we don't know the exact total without scanning all)
    // For now, we'll indicate if there are more pages
    const totalPages = hasMoreLeads ? validPage + 1 : validPage;

    res.json({
      leads: leadsWithCounts,
      page: validPage,
      limit: validLimit,
      totalPages: knownTotalPages ?? (hasMoreLeads ? null : validPage), // null means unknown total
      hasMore: hasMoreLeads,
      totalFilteredCount, // Total ICP count when icpsOnly is enabled, null otherwise
      crmConnected: crmConn.connected,
    });
  } catch (error: any) {
    console.error('Error fetching leads:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch leads' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads
 * @desc Create a new lead in a list
 * @access Private
 */
router.post('/lists/:listId/leads', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    // ENG-3401: whose lead it is, its key and createLead's internal flags are the server's (utils/leadWriteGuard SERVER_OWNED_CREATE_KEYS).
    const leadData = stripServerOwnedCreateKeys(req.body);

    // ENG-2966: a lead cannot be created straight into review without a draft (also MCP add).
    const createDraftError = missingReviewDraftError(leadData?.status, leadData);
    if (createDraftError) {
      return res.status(400).json({ message: createDraftError });
    }

    // Attribution — accept the same `attribution` / legacy `utm` shape as the
    // public forward-lead endpoint so the CRM "quick add" flow preserves source
    // data when a rep pastes in a lead they got from a tracked link.
    const attributionTouch =
      normalizeAttribution(leadData?.attribution) ?? normalizeAttribution(leadData?.utm);
    if (attributionTouch) {
      leadData.firstTouch = attributionTouch;
      leadData.lastTouch = attributionTouch;
    }
    // Strip the top-level `attribution` / `utm` envelopes — createLead doesn't
    // know those keys and DynamoDB rejects extra attributes silently.
    delete leadData.attribution;
    delete leadData.utm;

    if (leadData?.selectedSenderId !== undefined) {
      const normalizedSenderId = normalizeSenderId(leadData.selectedSenderId);
      if (normalizedSenderId !== null && typeof normalizedSenderId !== 'string') {
        return res.status(400).json({ message: 'selectedSenderId must be a string or null' });
      }
      if (normalizedSenderId) {
        const senderIds = await getCrmSenderIds(userId);
        if (!senderIds.includes(normalizedSenderId)) {
          return res.status(400).json({ message: 'selectedSenderId must reference a configured sender' });
        }
      }
      leadData.selectedSenderId = normalizedSenderId;
    }

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // ENG-3401: a new lead carries no validation result of its own making (it is the validator's alone).
    if (leadData?.customFields) leadData.customFields = withStoredEmailValidation(leadData.customFields, undefined);

    // Stamp an initial per-lead sync status when this list is connected to a
    // CRM (HubSpot or Attio). If auto-sync is on, the subsequent autoSyncLead
    // push overwrites this with 'synced'/'sync_failed' via the adapter.
    const crmConn = getExternalCrmConnection(list);
    if (crmConn.connected) {
      leadData.syncMetadata = { ...(leadData.syncMetadata || {}), syncStatus: 'sync_pending' };
    }

    // ENG-2311: session lists are telemetry — no CRM push, sequence enrolment or paid
    // email validation for their rows. Flag only added when true (other lists unchanged).
    const suppressSideEffects = suppressLeadSideEffects(list);
    const lead = await crmDb.createLead(listId, suppressSideEffects ? { ...leadData, suppressSideEffects: true } : leadData, 'manual');

    if (!suppressSideEffects) void Promise.allSettled([
      externalCrmSyncService.autoSyncLead(userId, listId, lead, 'hubspot', 'created'),
      externalCrmSyncService.autoSyncLead(userId, listId, lead, 'attio', 'created'),
      autoEnrollLeadInSequences(userId, listId, (lead as any).leadId, {
        email: leadData.email ?? '', linkedin: (leadData as any).linkedin ?? '',
      }),
      // Single-lead create always validates the email in background (locked design).
      // Failures are swallowed so a transient enrich.so outage doesn't block creation.
      validateLeadEmailInBackground(listId, (lead as any).leadId, leadData.email ?? '', userId),
    ]);

    res.status(201).json(lead);
  } catch (error: any) {
    // A same-email lead already in this list is a conflict the user caused, not a server fault:
    // createLead's pre-check throws a typed error (message unchanged, so the portal toast still
    // reads the same). 409 + the existing leadId lets a client open/merge the row instead of
    // treating it as a failure; 5xx would also trip retries and error alerting.
    if (error?.duplicateEmail) {
      return res.status(409).json({
        message: error.message,
        duplicate: true,
        ...(error.existingLead?.leadId ? { leadId: error.existingLead.leadId } : {}),
      });
    }
    console.error('Error creating lead:', error);
    res.status(500).json({ message: error.message || 'Failed to create lead' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/bulk-import
 * @desc Bulk-import leads from an array (e.g. LinkedIn search results via platform-wide outreach accounts).
 *       Maps linkedin_url → linkedin field. Deduplicates against existing list leads via batchCreateLeads.
 * @access Private
 */
router.post('/lists/:listId/leads/bulk-import', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { listId } = req.params;
    const { leads } = req.body;

    if (!Array.isArray(leads) || leads.length === 0) {
      return res.status(400).json({ message: 'leads must be a non-empty array' });
    }

    // ENG-2966: reject the import when any row would land in review without a draft.
    const draftlessRows = leads
      .map((lead: any, index: number) => (missingReviewDraftError(lead?.status, lead) ? index : -1))
      .filter((index: number) => index >= 0);
    if (draftlessRows.length > 0) {
      return res.status(400).json({
        message: `Rows ${draftlessRows.join(', ')} set status "${REVIEW_DRAFT_STATUS}" without a saved draft. Import them with another status, or include the draft.`,
        rows: draftlessRows,
      });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list))) return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });

    // Normalize Unipile search result shape → CRM lead shape
    const normalizedLeads = leads.map((lead: any) => {
      const { name, linkedin_url, public_profile_url, profile_url, public_identifier, current_role, headline, ...rest } = stripServerOwnedCreateKeys(lead, 'lead bulk import'); // ENG-3401
      const normalized: any = { ...rest };

      // Split Unipile full `name` field into firstName/lastName if not already split
      if (name && !normalized.firstName && !normalized.lastName) {
        const parts = (name as string).trim().split(/\s+/);
        normalized.firstName = parts[0] || '';
        normalized.lastName = parts.slice(1).join(' ') || '';
      }

      // Build clean LinkedIn URL — prefer slug over messy profile_url with query params
      if (!normalized.linkedin) {
        if (public_identifier) {
          normalized.linkedin = `https://www.linkedin.com/in/${public_identifier}`;
        } else {
          const rawUrl = linkedin_url || public_profile_url || profile_url;
          if (rawUrl) normalized.linkedin = (rawUrl as string).split('?')[0];
        }
      }

      // Map headline → title
      if (headline && !normalized.title) normalized.title = headline;
      // Flatten current_role
      if (current_role) {
        if (current_role.position && !normalized.title) normalized.title = current_role.position;
        if (current_role.company && !normalized.company) normalized.company = current_role.company;
      }
      return normalized;
    });

    const result = await crmDb.batchCreateLeads(listId, normalizedLeads, { origin: 'enrichment_import' });

    // ENG-2996: inherit the owner's do-not-contact flags (awaited, before any
    // sequence enrolment) and validate the new emails in the background.
    const followups = await applyLeadImportFollowups(listId, list.userId, result.created ?? [], {
      actingUserId: userId, validate: !suppressLeadSideEffects(list),
    });

    // Auto-enroll new leads into any sequences watching this list (fire-and-forget)
    if (result.newCount > 0 && !suppressLeadSideEffects(list)) {
      void autoEnrollListIntoSequences(userId, listId);
    }

    res.status(201).json({
      imported: result.newCount,
      skipped: result.mergedCount,
      // ENG-1002: rows refused as LinkedIn placeholders are neither imported
      // nor merged, so without this the caller sees an unexplained gap between
      // `total` and what it can account for.
      anonymizedSkipped: result.anonymizedSkipped || 0,
      inheritedDoNotContact: followups.inheritedDoNotContact.length,
      doNotContactCheckFailed: followups.doNotContactCheckFailed,
      errors: result.errors,
      total: leads.length,
    });
  } catch (error: any) {
    console.error('Error bulk importing leads:', error);
    res.status(500).json({ message: error.message || 'Failed to bulk import leads' });
  }
});

/**
 * Normalize the `limit` query/body parameter for the find-leads routes.
 * Guards against NaN, non-finite, non-positive, or non-numeric inputs and
 * caps to 500. Floors fractional values. Returns the default (20) when the
 * input is missing or invalid.
 */
function normalizeFindLeadsLimit(raw: any): number {
  if (raw === undefined || raw === null) return 20;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 20;
  return Math.min(Math.floor(n), 500);
}

/**
 * @route POST /api/crm/lists/:listId/leads/find
 * @desc Search LinkedIn for people using platform-wide outreach accounts and import results into the list.
 * @access Private
 */
router.post('/lists/:listId/leads/find', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { listId } = req.params;
    const {
      keywords,
      title,
      company,
      search_url,
      location,
      location_id,
      industry,
      industry_id,
      school,
      school_id,
      cursor,
      auto_enrich,
      limit,
    } = req.body;

    // Cursor alone is a valid filter for pagination through a prior search.
    // Same gate as importLeadsFromSearch — see agentModeService.ts.
    if (!keywords && !title && !company && !search_url
      && !location && !industry && !school && !cursor) {
      return res.status(400).json({ message: 'At least one search filter is required: keywords, title, company, search_url, location, industry, school, or cursor' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list))) return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });

    const { agentModeService } = await import('../services/agentModeService');
    const result = await agentModeService.importLeadsFromSearch(userId, {
      listId,
      keywords,
      title,
      company,
      search_url,
      location,
      location_id,
      industry,
      industry_id,
      school,
      school_id,
      cursor,
      auto_enrich,
      // Cap at 500 (was 100) to support larger ICP-sourcing runs.
      limit: normalizeFindLeadsLimit(limit),
    });

    if (!result.success) {
      return res.status(400).json({ message: result.error });
    }

    res.status(201).json(result);
  } catch (error: any) {
    console.error('Error finding leads:', error);
    res.status(500).json({ message: error.message || 'Failed to find leads' });
  }
});

/**
 * @route GET /api/crm/icp/filters
 * @desc Preview LLM-extracted LinkedIn search filter VARIANTS for one of
 *       the user's ICP personas (icpResult[]). Returns 1–3 candidate
 *       filter sets — does NOT run a search or import. The frontend uses
 *       this to pre-fill the Find Leads modal; when multiple variants
 *       come back, the modal renders a chip picker so the user chooses
 *       an angle (broad vs. region-focused, etc.) before clicking Find
 *       & Import.
 *
 *       Results are cached per persona, keyed by a hash of the persona
 *       content + a code-bumped version, on whichever store the persona
 *       came from: `user.icpResult[i].extractedFilters` for onboarding
 *       personas, or `marketStrategy.icp[i].extractedFilters` (on the org
 *       record for org members, the user record for solo users) for
 *       Market-Strategy-sourced ones — except the org-owner-fallback case,
 *       which is never cached (see the write-back comment below). Cache
 *       hits skip the LLM entirely; cache misses regenerate and persist.
 * @access Private
 */
router.get('/icp/filters', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const raw = req.query?.icpIndex;
    const icpIndex = typeof raw === 'string' ? Number(raw) : NaN;
    if (!Number.isFinite(icpIndex) || !Number.isInteger(icpIndex) || icpIndex < 0) {
      return res.status(400).json({ message: 'icpIndex (non-negative integer) is required' });
    }

    const { userDb, orgDb } = await import('../services/db');
    const user: any = await userDb.getUserById(userId);

    // Resolve the persona list. Three stores hold ICP data and a user may
    // have ICPs in only one of them:
    //   1. user.icpResult — personas generated during onboarding / mirrored
    //      from Emma's brand build. Carries an extractedFilters cache.
    //   2. marketStrategy.icp — personas authored on the /market-strategy
    //      page or by Emma's update_market_strategy tool. For org members
    //      this lives on the ORG (see routes/marketStrategy.ts: "If user is
    //      in an org, always read market strategy from the org"), so an org
    //      owner can have 5 ICPs the user record never sees. Also carries
    //      its own per-entry extractedFilters cache (see the write-back
    //      comment below) — except the org-owner-fallback case, which is
    //      never cached.
    // Prefer icpResult (it has the cache); otherwise fall back to the
    // marketStrategy.icp store, converting to the icpResult shape with the
    // same mapping Emma's brand-build mirror uses.
    //
    // marketStrategy.icp edits are never mirrored back onto icpResult (see
    // the write-back comment below), so if the user corrects their ICPs on
    // the Market Strategy page after onboarding, a plain "icpResult wins
    // when non-empty" rule would serve the stale onboarding personas
    // forever (ENG-1955). Resolve marketStrategy once up front and use it
    // whenever it was saved more recently than icpResult was last
    // generated.
    let marketStrategy: any = user?.marketStrategy;
    // True when resolveOrgProfileField had to fall back to the org OWNER's
    // user record (org has no marketStrategy of its own and the caller isn't
    // the owner). That fallback's updatedAt belongs to the owner's timeline,
    // not the calling member's — comparing it against the caller's own
    // icpCompletedAt would pit two unrelated users' clocks against each
    // other, so the staleness override below must not apply (ENG-1955).
    let marketStrategyFromOwnerFallback = false;
    if (user?.orgId) {
      const org: any = await orgDb.getOrgById(user.orgId, ['orgId', 'ownerUserId', 'marketStrategy']);
      if (org) {
        marketStrategy = await resolveOrgProfileField(user, org, 'marketStrategy');
        marketStrategyFromOwnerFallback =
          !org.marketStrategy && !!org.ownerUserId && org.ownerUserId !== user.userId;
      }
    }
    const marketIcp = Array.isArray(marketStrategy?.icp) ? marketStrategy.icp : [];
    // Prefer icpUpdatedAt — bumped only by a write that actually touches
    // `icp` — over the whole-object updatedAt, which every marketStrategy
    // write bumps regardless of which field changed (businessOverview- or
    // competitors-only saves included). Falling back to updatedAt when
    // icpUpdatedAt is absent keeps existing records (saved before this field
    // existed) working exactly as before; it only stops applying once a
    // write path that sets icpUpdatedAt touches the record (ENG-1955
    // follow-up — a competitors edit or an Emma "update the competitors"
    // tool call was otherwise silently and permanently switching the org
    // off its cached, richer icpResult-derived ICP filters).
    const marketStrategyIcpTimestamp = marketStrategy?.icpUpdatedAt || marketStrategy?.updatedAt;
    const marketStrategyIsNewer =
      !marketStrategyFromOwnerFallback &&
      marketIcp.length > 0 &&
      !!marketStrategyIcpTimestamp &&
      !!user?.icpCompletedAt &&
      new Date(marketStrategyIcpTimestamp).getTime() > new Date(user.icpCompletedAt).getTime();

    let personas: any[] = Array.isArray(user?.icpResult) ? user.icpResult : [];
    let fromMarketStrategy = false;
    if (personas.length === 0 || marketStrategyIsNewer) {
      if (marketIcp.length > 0) {
        const { mapMarketIcpToResult } = await import('../services/onboardingBrandBuildService');
        personas = mapMarketIcpToResult(marketIcp);
        fromMarketStrategy = personas.length > 0;
      }
    }

    if (personas.length === 0) {
      return res.status(404).json({ message: 'No ICP personas found. Define your Ideal Customer Profiles in Market Strategy first.' });
    }
    if (icpIndex >= personas.length) {
      return res.status(404).json({ message: `icpIndex ${icpIndex} out of range (have ${personas.length} personas)` });
    }

    const persona = personas[icpIndex];
    const {
      extractIcpFiltersWithLlm,
      personaCacheKey,
      ICP_FILTER_CACHE_VERSION,
    } = await import('../services/icpFilterLlmExtractor');

    const currentKey = personaCacheKey(persona);
    const cached = persona.extractedFilters;
    const cacheHit =
      cached &&
      cached.cacheKey === currentKey &&
      cached.cacheVersion === ICP_FILTER_CACHE_VERSION &&
      Array.isArray(cached.variants) &&
      cached.variants.length > 0;

    if (cacheHit) {
      return res.status(200).json({
        persona: { name: persona.name, index: icpIndex },
        variants: cached.variants,
        cached: true,
      });
    }

    let variants;
    try {
      // userId is passed for shadow usage-metering attribution only.
      variants = await extractIcpFiltersWithLlm(persona, { userId });
    } catch (llmError: any) {
      console.error('Error extracting ICP filters via LLM:', llmError);
      return res.status(503).json({
        message: 'Failed to extract filters with the LLM, please try again.',
      });
    }

    // Persist the extracted filters as a cache. Which store gets the write
    // mirrors where `persona` actually came from:
    //   - icpResult (fromMarketStrategy === false): write onto the user's
    //     own icpResult, as before.
    //   - marketStrategy.icp, solo user: write onto the user's own
    //     marketStrategy so the next click for this user is instant.
    //   - marketStrategy.icp, org member reading the ORG's own
    //     marketStrategy: write onto the ORG record so every member
    //     benefits, not just the one who clicked.
    //   - marketStrategy.icp via the org-owner-fallback (org has no
    //     marketStrategy of its own, so we're reading the OWNER's personal
    //     record instead): never write. The write target would be a
    //     different user's record than the caller's, driven solely by the
    //     caller's click — not a call this route should make on someone
    //     else's behalf. This narrow case just keeps re-running the LLM on
    //     every click, as it did before this caching existed.
    // All paths re-read before persisting and re-check the content hash, so
    // a concurrent edit during the ~3s LLM window is never clobbered. The
    // marketStrategy paths additionally preserve `marketStrategy.updatedAt`
    // untouched (via spread — never set explicitly): a cache write must
    // never look like a fresh user edit, which is exactly the failure mode
    // mirrorIcpsToMarketStrategy's backdating above fixes for the mirror
    // write (ENG-1955).
    const extractedFilters = {
      cacheKey: currentKey,
      cacheVersion: ICP_FILTER_CACHE_VERSION,
      variants,
      generatedAt: new Date().toISOString(),
    };

    if (!fromMarketStrategy) {
      // Re-read user before persisting so we don't clobber concurrent edits
      // made during the ~3s LLM window (e.g., onboarding regenerating
      // personas). Mirrors the pattern in onboardingIcpService.ts: read →
      // long-running work → re-read → write.
      //
      // If the persona at icpIndex is gone, or its content changed (hash
      // mismatch), the LLM result we just produced no longer matches what
      // the user has now — skip the write so the next click can regenerate
      // against the current content. We still return the variants to the
      // caller for the current request.
      const freshUser: any = await userDb.getUserById(userId);
      const freshPersonas: any[] = Array.isArray(freshUser?.icpResult) ? freshUser.icpResult : [];
      const freshPersona = freshPersonas[icpIndex];
      const cacheStillApplies =
        freshPersona && personaCacheKey(freshPersona) === currentKey;

      if (cacheStillApplies) {
        const nextIcpResult = freshPersonas.map((p: any, i: number) =>
          i === icpIndex ? { ...p, extractedFilters } : p,
        );
        await userDb.updateUser(userId, { icpResult: nextIcpResult } as any);
      }
    } else if (!marketStrategyFromOwnerFallback) {
      const { mapMarketIcpToResult } = await import('../services/onboardingBrandBuildService');

      // mapMarketIcpToResult filters out non-object entries BEFORE mapping,
      // so `icpIndex` (an index into that filtered+mapped array, same as
      // the read path above) does NOT necessarily equal the matching
      // entry's index in the raw `icp` array whenever a malformed entry
      // (e.g. `null`) precedes it — POST /market-strategy stores `icp`
      // verbatim with no shape validation. Match by object identity against
      // the same filter instead of by raw index, so the write always lands
      // on the entry the cache was actually computed for.
      const rawIcpEntryFor = (freshIcp: any[]) => {
        const filtered = freshIcp.filter((p: any) => p && typeof p === 'object');
        return filtered[icpIndex];
      };

      // The hash check above only guards the ONE persona's content — it says
      // nothing about competitors, businessOverview, or any OTHER icp entry.
      // Those can still change between this fresh re-read and the write
      // below (another org member's edit, the Market Strategy route, Emma),
      // and a blind `{ ...freshSnapshot, icp: nextIcp }` replace would
      // silently clobber that concurrent change with the now-stale snapshot.
      // Condition the write on marketStrategy.updatedAt still matching what
      // we just read: if anything else wrote in between, updatedAt moved and
      // the condition fails, so we skip this cache write rather than lose
      // someone else's edit. Self-healing — the next click regenerates and
      // retries against whatever is current.
      const conditionOnUnchangedSnapshot = (snapshotUpdatedAt: string | undefined) =>
        snapshotUpdatedAt === undefined
          ? undefined
          : {
              condition: {
                expression: '#marketStrategy.#msUpdatedAt = :expectedMsUpdatedAt',
                names: { '#marketStrategy': 'marketStrategy', '#msUpdatedAt': 'updatedAt' },
                values: { ':expectedMsUpdatedAt': snapshotUpdatedAt },
              },
            };

      if (user.orgId) {
        const freshOrg: any = await orgDb.getOrgById(user.orgId, ['orgId', 'ownerUserId', 'marketStrategy']);
        const freshIcp: any[] = Array.isArray(freshOrg?.marketStrategy?.icp) ? freshOrg.marketStrategy.icp : [];
        const freshMapped = mapMarketIcpToResult(freshIcp);
        const cacheStillApplies =
          freshMapped[icpIndex] && personaCacheKey(freshMapped[icpIndex]) === currentKey;

        if (cacheStillApplies) {
          const targetRaw = rawIcpEntryFor(freshIcp);
          const nextIcp = freshIcp.map((p: any) =>
            p === targetRaw ? { ...p, extractedFilters } : p,
          );
          try {
            await orgDb.updateOrg(
              user.orgId,
              { marketStrategy: { ...freshOrg.marketStrategy, icp: nextIcp } } as any,
              conditionOnUnchangedSnapshot(freshOrg?.marketStrategy?.updatedAt),
            );
          } catch (err: any) {
            if (err?.code !== 'ConditionalCheckFailedException') throw err;
          }
        }
      } else {
        const freshUser: any = await userDb.getUserById(userId);
        const freshIcp: any[] = Array.isArray(freshUser?.marketStrategy?.icp) ? freshUser.marketStrategy.icp : [];
        const freshMapped = mapMarketIcpToResult(freshIcp);
        const cacheStillApplies =
          freshMapped[icpIndex] && personaCacheKey(freshMapped[icpIndex]) === currentKey;

        if (cacheStillApplies) {
          const targetRaw = rawIcpEntryFor(freshIcp);
          const nextIcp = freshIcp.map((p: any) =>
            p === targetRaw ? { ...p, extractedFilters } : p,
          );
          try {
            await userDb.updateUser(
              userId,
              { marketStrategy: { ...freshUser.marketStrategy, icp: nextIcp } } as any,
              conditionOnUnchangedSnapshot(freshUser?.marketStrategy?.updatedAt),
            );
          } catch (err: any) {
            if (err?.code !== 'ConditionalCheckFailedException') throw err;
          }
        }
      }
    }

    return res.status(200).json({
      persona: { name: persona.name, index: icpIndex },
      variants,
      cached: false,
    });
  } catch (error: any) {
    console.error('Error previewing ICP filters:', error);
    res.status(500).json({ message: error.message || 'Failed to preview ICP filters' });
  }
});

/**
 * @route GET /api/crm/lists/:listId/leads/:leadId
 * @desc Get a specific lead
 * @access Private
 */
router.get('/lists/:listId/leads/:leadId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    // ENG-3401: why this person gets no automated outreach, in words (from the address's stop; only while the setting stops anybody). B1-S: whether that
    // could be read, and every stop row of the address with its history, in any mode (each field only when there is something to say).
    const stop = await outreachStopView([userId, list.userId], lead);
    res.json({
      ...sanitizeLeadForResponse(lead, userId),
      ...(stop.notice ? { outreachStopNotice: stop.notice } : {}),
      ...(stop.unverified ? { outreachStopUnverified: true } : {}),
      ...(stop.records.length ? { outreachStopRecords: stop.records } : {}),
    });
  } catch (error: any) {
    console.error('Error fetching lead:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch lead' });
  }
});

/** Most lead ids one bulk contact-status request may name (ENG-2840; the portal sends at most one page of 200). */
const BULK_CONTACT_STATUS_MAX_LEADS = 500;

/**
 * @route PUT /api/crm/lists/:listId/leads/bulk-contact-status
 * @desc Bulk update contact status for multiple leads
 * @access Private
 * NOTE: Must be registered BEFORE the :leadId route to avoid Express treating
 * "bulk-contact-status" as a leadId parameter.
 */
router.put('/lists/:listId/leads/bulk-contact-status', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { leadIds, contactStatus, contactStatusReason, contactStatusNote } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      return res.status(400).json({ message: 'leadIds array is required and must not be empty' });
    }
    // ENG-2840: bounded (the portal sends at most one page, 200 leads), and every id must be a plain string.
    if (leadIds.length > BULK_CONTACT_STATUS_MAX_LEADS) {
      return res.status(400).json({ message: `At most ${BULK_CONTACT_STATUS_MAX_LEADS} leads per request` });
    }
    if (!leadIds.every((id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 128)) {
      return res.status(400).json({ message: 'leadIds must be lead ids' });
    }

    const validStatuses = ['active', 'do-not-contact', 'unsubscribed'];
    if (!contactStatus || !validStatuses.includes(contactStatus)) {
      return res.status(400).json({ message: `contactStatus must be one of: ${validStatuses.join(', ')}` });
    }

    const validReasons = ['opted-out', 'bounced', 'requested-removal', 'admin-flagged', 'compliance', 'other'];
    if (contactStatusReason && !validReasons.includes(contactStatusReason)) {
      return res.status(400).json({ message: `contactStatusReason must be one of: ${validReasons.join(', ')}` });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    let updated = 0;
    let failed = 0;
    const now = new Date().toISOString();

    for (const leadId of leadIds) {
      try {
        // ENG-2840: `updateLead` is an upsert, so an id that is not in this list would CREATE a stub lead holding only these fields. A
        // missing lead is counted as failed, never created (Emma's own bulk status tool already does this).
        const existing = await crmDb.getLeadById(listId, leadId, { consistentRead: true });
        if (!existing) {
          failed++;
          continue;
        }
        const updates: any = {
          contactStatus,
          contactStatusUpdatedAt: now,
          contactStatusUpdatedBy: userId,
        };
        if (contactStatusReason) {
          updates.contactStatusReason = contactStatusReason;
        }
        if (contactStatusNote) {
          updates.contactStatusNote = contactStatusNote;
        }
        // A person marking do not contact / unsubscribed with no reason: an earlier "bounced" reason must not survive (it would read as a bounce).
        Object.assign(updates, staleBounceReasonUpdate(existing, contactStatus, contactStatusReason, contactStatusNote));
        // When setting to active, also clear legacy unsubscribe flag
        if (contactStatus === 'active') {
          updates.unsubscribedFromGroupEmail = false;
          updates.contactStatusReason = null;
          updates.contactStatusNote = null;
        }
        // When setting to unsubscribed/dnc, also set legacy flag for backward compat
        if (contactStatus === 'do-not-contact' || contactStatus === 'unsubscribed') {
          updates.unsubscribedFromGroupEmail = true;
          updates.unsubscribedFromGroupEmailAt = now;
        }
        await crmDb.updateLead(listId, leadId, updates);
        updated++;
      } catch (err) {
        console.error(`Failed to update contact status for lead ${leadId}:`, err);
        failed++;
      }
    }

    return res.json({ updated, failed, total: leadIds.length });
  } catch (error: any) {
    console.error('Error bulk updating contact status:', error);
    return res.status(500).json({ message: error.message || 'Failed to bulk update contact status' });
  }
});

/**
 * @route DELETE /api/crm/lists/:listId/leads/bulk-delete
 * @desc Bulk delete multiple leads from a list
 * @access Private
 * NOTE: Must be registered BEFORE the :leadId route to avoid Express treating
 * "bulk-delete" as a leadId parameter.
 */
router.delete('/lists/:listId/leads/bulk-delete', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { leadIds } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      return res.status(400).json({ message: 'leadIds array is required and must not be empty' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    let deleted = 0;
    let failed = 0;

    for (const leadId of leadIds) {
      try {
        await crmDb.deleteLead(listId, leadId);
        deleted++;
      } catch (err) {
        console.error(`Failed to delete lead ${leadId}:`, err);
        failed++;
      }
    }

    return res.json({ deleted, failed, total: leadIds.length });
  } catch (error: any) {
    console.error('Error bulk deleting leads:', error);
    return res.status(500).json({ message: error.message || 'Failed to bulk delete leads' });
  }
});

/**
 * @route PUT /api/crm/lists/:listId/leads/:leadId
 * @desc Update a lead
 * @access Private
 */
// ENG-2157: registered for PATCH as well - the customer portal's deal editor (DealSection) has always sent PATCH here, which 404'd, so deal edits were lost on reload.
/**
 * ENG-2840 (W2-7): an optional note for the `status.changed` event this route writes when the status really changes (the MCP tool
 * `manage_leads update` sends it as `status_note`). It is taken out of the body before anything else reads it, so it is never stored on
 * the lead itself (the lead's own `notes` field is a different thing). Text, 1 to 500 characters after trimming, no control characters
 * other than line breaks and tabs.
 */
function takeStatusNote(body: any): { note?: string; error?: string } {
  if (!body || typeof body !== 'object' || !('statusNote' in body)) return {};
  const raw = body.statusNote;
  delete body.statusNote;
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'string') return { error: 'statusNote must be text' };
  const note = raw.trim();
  // Checked on the text as sent: trim() would remove some control characters from the ends and hide them.
  if (note === '' || note.length > STATUS_NOTE_MAX_CHARS || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(raw)) {
    return { error: `statusNote must be 1 to ${STATUS_NOTE_MAX_CHARS} characters with no control characters` };
  }
  if (body.status === undefined) return { error: 'statusNote goes with a status change: send status too' };
  return { note };
}

const updateLeadHandler = async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;
    let updates = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const statusNote = takeStatusNote(req.body);
    if (statusNote.error) return res.status(400).json({ message: statusNote.error });
    let statusNoteRecorded = false;

    // ENG-2157: server-owned keys (sync ids, attribution, auto-send marker, write flags). Default mode only reports them.
    updates = guardLeadPutBody(req.body, { channel: leadWriteChannel(req), userId }).body;

    // ENG-3401: the email validation result is the validator's alone. The UI sends the whole customFields map back, so the stored result is kept rather than refused.
    if (updates?.customFields && typeof updates.customFields === 'object' && 'email_validation' in updates.customFields) {
      const storedForValidation = await crmDb.getLeadById(listId, leadId);
      updates.customFields = withStoredEmailValidation(updates.customFields, storedForValidation?.customFields);
    }

    // `lifecycle` became a writable attribute on this route when updateLead grew an
    // explicit handler for it; before that the key was silently dropped. It outranks the
    // live computation in askCrmService permanently, so it is validated at the edge as a
    // 400 rather than reaching updateLead's throw and surfacing as a 500.
    if (updates?.lifecycle !== undefined && updates.lifecycle !== null) {
      // Trimmed for the check because updateLead trims before storing — validating the
      // raw value would 400 on "  paying  " while the layer below would have accepted it.
      // An empty value is the explicit CLEAR, not an invalid stage.
      const proposedLifecycle = String(updates.lifecycle).trim();
      if (proposedLifecycle && !isValidLeadLifecycle(proposedLifecycle)) {
        return res.status(400).json({
          message: `Invalid lifecycle "${String(updates.lifecycle)}". Expected one of: ${LEAD_LIFECYCLES.join(', ')}.`,
        });
      }
    }

    if (updates?.selectedSenderId !== undefined) {
      const normalizedSenderId = normalizeSenderId(updates.selectedSenderId);
      if (normalizedSenderId !== null && typeof normalizedSenderId !== 'string') {
        return res.status(400).json({ message: 'selectedSenderId must be a string or null' });
      }
      if (normalizedSenderId) {
        const senderIds = await getCrmSenderIds(userId);
        if (!senderIds.includes(normalizedSenderId)) {
          return res.status(400).json({ message: 'selectedSenderId must reference a configured sender' });
        }
      }
      updates.selectedSenderId = normalizedSenderId;
    }

    // When this list is connected to a CRM with auto-sync OFF, a change to a
    // CRM-mapped field on an already-synced lead means it needs re-pushing —
    // surface that as update_pending so it shows in the sync filter. With
    // auto-sync ON the adapter sets synced/sync_failed instead, so we skip.
    const crmConnUpd = getExternalCrmConnection(list);
    if (crmConnUpd.connected && !crmConnUpd.autoSyncEnabled) {
      const existingForSync = await crmDb.getLeadById(listId, leadId);
      if (existingForSync && resolveSyncStatus(existingForSync, true) === 'synced'
          && mappedFieldChanged(existingForSync, updates, getMappedAgentwebFields(crmConnUpd.config))) {
        updates.syncMetadata = { ...(existingForSync.syncMetadata || {}), syncStatus: 'update_pending' };
      }
    }

    const updateData = updates;

    // ENG-2966: moving a lead INTO review requires a draft on it after this write.
    // Also re-checked when a lead already in review has its draft edited/cleared, so the
    // write cannot leave an empty queue row; untouched legacy review rows stay editable.
    const touchesDraft = !!updates && ('emailDraft' in updates || 'messageDraft' in updates);
    if (updates?.status === REVIEW_DRAFT_STATUS || touchesDraft) {
      const before = await crmDb.getLeadById(listId, leadId);
      const after = before ? { ...before, ...updates } : null;
      const entering = !!before && before.status !== REVIEW_DRAFT_STATUS && updates?.status === REVIEW_DRAFT_STATUS;
      const draftError = after && (entering || touchesDraft)
        ? missingReviewDraftError(after.status, after)
        : null;
      if (draftError) {
        return res.status(400).json({ message: draftError });
      }
    }

    // ENG-2157: who changed a lead's do-not-contact / unsubscribe state is recorded as an engagement event (never blocks the write).
    const auditSuppression = contactSuppressionAuditEnabled() && touchesContactSuppression(updates);
    const suppressionBefore = auditSuppression
      ? await crmDb.getLeadById(listId, leadId).catch((err: any) => { console.error('[contact-status-audit] could not read lead before update:', err?.message || err); return null; })
      : null;

    // Auto-create status change engagement if status changed
    if (updates.status !== undefined) {
      const existingLead = await crmDb.getLeadById(listId, leadId);
      if (existingLead && existingLead.status !== updates.status) {
        await crmDb.addLeadEngagement(listId, leadId, {
          eventType: 'status.changed',
          eventData: {
            from: existingLead.status || null,
            to: updates.status,
            dealValue: updates.dealValue ?? existingLead.dealValue ?? null,
            dealCurrency: updates.dealCurrency ?? existingLead.dealCurrency ?? 'USD',
            ...(statusNote.note !== undefined ? { notes: statusNote.note } : {}),
          },
          createdAt: new Date().toISOString(),
        });
        statusNoteRecorded = statusNote.note !== undefined;
      }
    }

    const updatedLead = await crmDb.updateLead(listId, leadId, updateData);

    if (suppressionBefore) {
      const delegatedBy = (authReq as any).delegateInfo?.isDelegated ? (authReq as any).delegateInfo?.adminUserId : undefined;
      const event = contactSuppressionAuditEvent({ before: suppressionBefore, updates, actorUserId: userId, delegatedByUserId: delegatedBy, channel: leadWriteChannel(req) });
      if (event) {
        await crmDb.addLeadEngagement(listId, leadId, event)
          .catch((err: any) => console.error('[contact-status-audit] could not record the change:', err?.message || err));
      }
    }

    // ENG-2311: no CRM push for a session-list row (see utils/sessionList.ts).
    if (!suppressLeadSideEffects(list)) void Promise.allSettled([
      externalCrmSyncService.autoSyncLead(userId, listId, updatedLead, 'hubspot', 'updated'),
      externalCrmSyncService.autoSyncLead(userId, listId, updatedLead, 'attio', 'updated'),
    ]);

    if (updates.email) {
      void validateLeadEmailInBackground(listId, leadId, updates.email, userId);
    }

    const answer = sanitizeLeadForResponse(updatedLead, userId);
    res.json(statusNote.note !== undefined ? { ...answer, statusNoteRecorded } : answer);
  } catch (error: any) {
    console.error('Error updating lead:', error);
    res.status(500).json({ message: error.message || 'Failed to update lead' });
  }
};
/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/resume-outreach
 * @desc ENG-3401: a person brings back somebody who replied to our outreach, in every list. Never an agent or an API key: those must not decide that a reply does not count.
 *       Do-not-contact is separate and stays as it is. A sequence that already ended for them does not start again.
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/resume-outreach', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (authReq.isSelfCall === true) return res.status(403).json({ code: 'person_only', message: 'Only a person can bring this contact back, on the contact page in the CRM.' });
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list))) return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    const lead = await crmDb.getLeadById(listId, leadId, { consistentRead: true });
    if (!lead) return res.status(404).json({ message: 'Lead not found' });
    const { resumed, failed } = await resumeOutreach([userId, list.userId], { ...lead, listId, leadId }, authReq.delegateInfo?.adminUserId ?? userId);
    if (failed > 0) return res.status(503).json({ code: 'not_resumed', resumed, failed, message: 'This person is still kept out: not every copy of the contact could be updated, or a new reply just arrived. Look at the contact and try again.' });
    return res.json({ resumed });
  } catch (error: any) {
    console.error('Error resuming outreach:', error?.name);
    return res.status(500).json({ message: 'Could not bring this person back, so they are still kept out. Try again.' });
  }
});

router.put('/lists/:listId/leads/:leadId', updateLeadHandler);
router.patch('/lists/:listId/leads/:leadId', updateLeadHandler);

/**
 * @route DELETE /api/crm/lists/:listId/leads/:leadId
 * @desc Delete a lead
 * @access Private
 */
router.delete('/lists/:listId/leads/:leadId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    await crmDb.deleteLead(listId, leadId);
    res.json({ success: true, message: 'Lead deleted successfully' });
  } catch (error: any) {
    console.error('Error deleting lead:', error);
    res.status(500).json({ message: error.message || 'Failed to delete lead' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/import/preview
 * @desc Parse a CSV file and return its headers, the first few sample rows,
 *   and a suggested column→field mapping the wizard renders for the user
 *   to review/override.
 * @access Private
 */
router.post(
  '/lists/:listId/leads/import/preview',
  upload.single('file'),
  async (req: Request, res: Response) => {
    try {
      const authReq = req as AuthenticatedRequest;
      const userId = authReq.user?.userId;
      const { listId } = req.params;

      if (!userId) return res.status(401).json({ message: 'Unauthorized' });

      const list = await crmDb.getLeadListById(listId);
      if (!list) return res.status(404).json({ message: 'Lead list not found' });
      if (!(await canAccessCrmList(userId, list))) {
        return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
      }

      if (!req.file) {
        return res.status(400).json({ message: 'CSV file is required' });
      }

      const fileContent = req.file.buffer.toString('utf-8');
      let records: any[];
      try {
        records = parse(fileContent, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
          relax_column_count: true,
        });
      } catch (parseError: any) {
        return res.status(400).json({ message: `Failed to parse CSV: ${parseError.message}` });
      }

      if (records.length === 0) {
        return res.status(400).json({ message: 'CSV file is empty or has no valid rows' });
      }

      const headers = Object.keys(records[0]);
      const { suggestColumnMapping } = await import('../services/csvColumnMatcher');
      const standardLeadFields = ['email', 'firstName', 'lastName', 'phone', 'company', 'title', 'linkedin', 'companyLinkedin', 'notes'];
      const existingCustomFields = ((list as any).fieldNames as string[] || []).filter(
        (f: string) => !standardLeadFields.includes(f),
      );
      const suggestedMapping = suggestColumnMapping(headers, existingCustomFields);

      // A required field is satisfied if any column maps to email or linkedin
      // (we'll re-validate at import time with the user's final choices).
      const mappedFields = new Set(
        Object.values(suggestedMapping).map((s) => s.field),
      );
      const requiredFieldsSatisfied = mappedFields.has('email') || mappedFields.has('linkedin');

      return res.json({
        headers,
        sampleRows: records.slice(0, 5),
        totalRows: records.length,
        suggestedMapping,
        requiredFieldsSatisfied,
        savedMapping: (list as any).lastImportMapping,
      });
    } catch (error: any) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ message: 'File too large. Maximum CSV size is 50 MB.' });
      }
      console.error('Error previewing CSV:', error);
      return res.status(500).json({ message: error.message || 'Failed to preview CSV' });
    }
  },
);

type ColumnMappingTarget =
  | 'email'
  | 'firstName'
  | 'lastName'
  | 'phone'
  | 'company'
  | 'title'
  | 'linkedin'
  | 'companyLinkedin'
  | 'notes'
  | 'skip'
  | { customField: string }
  | { splitFullName: true | 'first' | 'last' };

const STANDARD_LEAD_FIELDS: ReadonlyArray<string> = [
  'email', 'firstName', 'lastName', 'phone', 'company', 'title', 'linkedin', 'companyLinkedin', 'notes',
];

/**
 * Cap on the user-supplied column mapping before persisting it on the list.
 * The list row already carries csvExportHistory/lastImportMapping/etc., so
 * we leave plenty of headroom under the 400KB DDB item limit. Returns an
 * error message string when the mapping is too large, null when it's fine.
 */
const MAX_MAPPING_KEYS = 500;
const MAX_MAPPING_JSON_BYTES = 64 * 1024;
function validateColumnMappingSize(mapping: Record<string, any>): string | null {
  const keyCount = Object.keys(mapping).length;
  if (keyCount > MAX_MAPPING_KEYS) {
    return `columnMapping has too many entries (${keyCount}); maximum is ${MAX_MAPPING_KEYS}.`;
  }
  const serializedBytes = Buffer.byteLength(JSON.stringify(mapping), 'utf8');
  if (serializedBytes > MAX_MAPPING_JSON_BYTES) {
    return `columnMapping exceeds ${MAX_MAPPING_JSON_BYTES} bytes (got ${serializedBytes}).`;
  }
  return null;
}

/**
 * Project a CSV record through a user-supplied column mapping into a lead
 * shape ready for batchCreateLeads. Falls back to header-name auto-detect
 * when no mapping is provided (legacy behavior, preserved so old clients keep
 * working).
 */
/**
 * S11: per-value/per-key caps for CSV import. Adversarial CSVs with multi-MB
 * cells or hundreds of columns shouldn't push the lead row past the DDB
 * 400KB item limit. Truncation is silent — users importing a 10KB blob into
 * a single field weren't going to render it sensibly anyway.
 */
const MAX_CUSTOM_FIELD_VALUE_BYTES = 8 * 1024;
const MAX_CUSTOM_FIELDS_PER_LEAD = 100;
function truncateForLead(value: string): string {
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes <= MAX_CUSTOM_FIELD_VALUE_BYTES) return value;
  // Slice by JS char index — close enough; we'd rather under-truncate by a
  // few multibyte chars than introduce a fast utf8 byte-walker for this.
  const approxCharCap = Math.floor(MAX_CUSTOM_FIELD_VALUE_BYTES / 2);
  return value.slice(0, approxCharCap);
}

function projectRecordWithMapping(
  record: Record<string, any>,
  mapping: Record<string, ColumnMappingTarget> | null,
): Record<string, any> {
  const lead: Record<string, any> = {
    email: '',
    firstName: '',
    lastName: '',
    phone: '',
    company: '',
    title: '',
    notes: '',
    linkedin: '',
    companyLinkedin: '',
  };
  const customFields: Record<string, any> = {};

  if (mapping) {
    for (const [csvHeader, target] of Object.entries(mapping)) {
      const raw = record[csvHeader];
      const value = typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw);
      if (!value) continue;

      if (target === 'skip') continue;

      if (typeof target === 'string' && STANDARD_LEAD_FIELDS.includes(target)) {
        lead[target] = target === 'email' ? value.toLowerCase() : value;
        continue;
      }

      if (typeof target === 'object' && target !== null) {
        if ('customField' in target && target.customField) {
          if (Object.keys(customFields).length >= MAX_CUSTOM_FIELDS_PER_LEAD) continue;
          customFields[target.customField] = truncateForLead(value);
          continue;
        }
        if ('splitFullName' in target) {
          // "Jane Marie Doe" → first="Jane", last="Marie Doe". For the
          // "first" / "last" sub-directives we only emit one half, used when
          // the wizard maps two columns ("Full Name" + something else) — but
          // typically both halves come from one column with the boolean form.
          const parts = value.split(/\s+/);
          const first = parts[0] || '';
          const rest = parts.slice(1).join(' ');
          if (target.splitFullName === 'last') {
            lead.lastName = lead.lastName || rest;
          } else if (target.splitFullName === 'first') {
            lead.firstName = lead.firstName || first;
          } else {
            lead.firstName = lead.firstName || first;
            lead.lastName = lead.lastName || rest;
          }
          continue;
        }
      }
    }
  } else {
    // Legacy auto-detect — match column name case-insensitively to standard field.
    Object.keys(record).forEach((key) => {
      const lower = key.toLowerCase().trim();
      const raw = record[key];
      const value = typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw);
      if (!value) return;

      if (['email', 'e-mail', 'e_mail'].includes(lower)) {
        lead.email = value.toLowerCase();
        return;
      }
      const matching = STANDARD_LEAD_FIELDS.find((sf) => sf.toLowerCase() === lower);
      if (matching) {
        lead[matching] = value;
      } else {
        if (Object.keys(customFields).length >= MAX_CUSTOM_FIELDS_PER_LEAD) return;
        customFields[key] = truncateForLead(value);
      }
    });
  }

  if (Object.keys(customFields).length > 0) {
    lead.customFields = customFields;
  }
  return lead;
}

/**
 * @route POST /api/crm/lists/:listId/leads/import
 * @desc Import leads from CSV file. Optionally accepts a `columnMapping`
 *   field (multipart string, JSON-encoded) that controls how each CSV
 *   column maps to a Lead field. When omitted, falls back to header-name
 *   auto-detect for backwards compatibility.
 * @access Private
 */
router.post('/lists/:listId/leads/import', upload.single('file'), async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'CSV file is required' });
    }

    // Parse columnMapping if provided. Multipart bodies arrive as strings.
    let columnMapping: Record<string, ColumnMappingTarget> | null = null;
    if (req.body?.columnMapping) {
      try {
        columnMapping =
          typeof req.body.columnMapping === 'string'
            ? JSON.parse(req.body.columnMapping)
            : req.body.columnMapping;
      } catch (err: any) {
        return res
          .status(400)
          .json({ message: `Invalid columnMapping JSON: ${err.message}` });
      }
    }

    if (columnMapping) {
      // C7: cap mapping size before doing anything with it. The mapping is
      // persisted on the list row via lastImportMapping; without bounds, a
      // pathological CSV (5000 columns) could push the lead-list DDB item
      // past the 400KB limit and cause silent updateLeadList failures.
      const mappingValidationError = validateColumnMappingSize(columnMapping);
      if (mappingValidationError) {
        return res.status(400).json({ message: mappingValidationError });
      }

      // Required fields: at least one of email or linkedin must be mapped, or
      // we have no way to dedup or message the lead.
      const mappedFields = Object.values(columnMapping)
        .map((t) => (typeof t === 'string' ? t : ''))
        .filter(Boolean);
      const hasEmailOrLinkedIn =
        mappedFields.includes('email') || mappedFields.includes('linkedin');
      if (!hasEmailOrLinkedIn) {
        return res.status(400).json({
          message:
            'At least one column must be mapped to Email or LinkedIn — these are required for deduplication.',
        });
      }
    }

    // Parse CSV file
    const fileContent = req.file.buffer.toString('utf-8');
    let records: any[];

    try {
      records = parse(fileContent, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        relax_column_count: true,
      });
    } catch (parseError: any) {
      return res.status(400).json({ message: `Failed to parse CSV: ${parseError.message}` });
    }

    if (records.length === 0) {
      return res.status(400).json({ message: 'CSV file is empty or has no valid rows' });
    }

    const leads = records.map((record) => projectRecordWithMapping(record, columnMapping));

    // Batch create leads
    const results = await crmDb.batchCreateLeads(listId, leads, { origin: 'enrichment_import' });

    // ENG-2996: same import follow-ups as bulk-import (DNC inheritance + validation).
    const followups = await applyLeadImportFollowups(listId, list.userId, results.created ?? [], {
      actingUserId: userId, validate: !suppressLeadSideEffects(list),
    });

    if (results.newCount > 0 && !suppressLeadSideEffects(list)) {
      void autoEnrollListIntoSequences(userId, listId);
    }

    // Persist the successful mapping so the next import of the same template
    // is one-click. Best-effort — failing to save the mapping shouldn't fail
    // the import the user already paid for.
    if (columnMapping) {
      try {
        await crmDb.updateLeadList(listId, { lastImportMapping: columnMapping });
      } catch (err) {
        console.warn('Failed to persist lastImportMapping for list', listId, err);
      }
    }

    const csvAnonymizedSkipped = results.anonymizedSkipped || 0;
    // ENG-1133: a row already in the list, unchanged, increments neither
    // successCount nor mergedCount. Re-uploading a file that is already
    // imported therefore reported "Imported 0 leads" — the CSV wizard's version
    // of the "No leads were processed" this ticket fixed for Emma. It is a
    // completed row and has to be named as one.
    const csvAlreadyPresent = results.alreadyPresentCount || 0;
    res.json({
      success: true,
      successCount: results.successCount,
      mergedCount: results.mergedCount,
      alreadyPresentCount: csvAlreadyPresent,
      errorCount: results.errorCount,
      // ENG-1002: placeholder rows are refused before the write, so say so —
      // otherwise the row count the user uploaded silently exceeds every
      // number reported back.
      anonymizedSkipped: csvAnonymizedSkipped,
      inheritedDoNotContact: followups.inheritedDoNotContact.length,
      doNotContactCheckFailed: followups.doNotContactCheckFailed,
      errors: results.errors,
      message: `Imported ${results.successCount} leads`
        + (csvAlreadyPresent > 0 ? `, ${csvAlreadyPresent} already present and up to date` : '')
        + (results.errorCount > 0 ? `, ${results.errorCount} errors` : '')
        + (csvAnonymizedSkipped > 0 ? `, ${csvAnonymizedSkipped} anonymized LinkedIn placeholder(s) skipped` : ''),
    });
  } catch (error: any) {
    if (error.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ message: 'File too large. Maximum CSV size is 50 MB.' });
    }
    console.error('Error importing leads:', error);
    res.status(500).json({ message: error.message || 'Failed to import leads' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/export
 * @desc Export leads to CSV and upload to S3
 * @access Private
 */
router.post('/lists/:listId/leads/export', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // Fetch all leads by paginating
    const allLeads: any[] = [];
    let lastKey: any = undefined;
    do {
      const result = await crmDb.getLeadsByListId(listId, 200, lastKey);
      allLeads.push(...result.items);
      lastKey = result.lastEvaluatedKey;
    } while (lastKey);

    if (allLeads.length === 0) {
      return res.status(400).json({ message: 'No leads to export' });
    }

    // Build columns: standard fields + custom fields from fieldNames and lead data
    const standardFields = ['email', 'firstName', 'lastName', 'phone', 'company', 'title', 'linkedin', 'companyLinkedin', 'notes'];
    const customFieldSet = new Set<string>();

    if (list.fieldNames && Array.isArray(list.fieldNames)) {
      for (const f of list.fieldNames) {
        if (!standardFields.includes(f)) {
          customFieldSet.add(f);
        }
      }
    }

    for (const lead of allLeads) {
      if (lead.customFields && typeof lead.customFields === 'object') {
        for (const key of Object.keys(lead.customFields)) {
          customFieldSet.add(key);
        }
      }
    }

    // ENG-1388: card revenue is Enigma-licensed internal-use-only data. A CSV
    // is a file that leaves the system entirely, so a list editor who isn't
    // Enigma-allowlisted must never get it as a column, regardless of who
    // originally enriched the lead or how the list is shared.
    if (shouldHideCardRevenueForViewer(userId)) {
      for (const key of Array.from(customFieldSet)) {
        if (isCardRevenueField(key)) customFieldSet.delete(key);
      }
    }

    const customFields = Array.from(customFieldSet).sort();
    const allColumns = [...standardFields, ...customFields];

    // Helper to escape a CSV cell value
    const escapeCell = (value: any): string => {
      if (value === null || value === undefined) return '';
      const str = String(value);
      if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
        return '"' + str.replace(/"/g, '""') + '"';
      }
      return str;
    };

    // Build CSV
    const headerRow = allColumns.map(escapeCell).join(',');
    const dataRows = allLeads.map(lead => {
      return allColumns.map(col => {
        if (standardFields.includes(col)) {
          return escapeCell(lead[col]);
        }
        return escapeCell(lead.customFields?.[col]);
      }).join(',');
    });
    const csvContent = [headerRow, ...dataRows].join('\n');

    // Upload to S3
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const safeListName = (list.name || 'leads').replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 50);
    const filename = `${safeListName}_export_${timestamp}.csv`;

    const { uploadFileToS3 } = await import('../utils/s3Utils');
    const uploadResult = await uploadFileToS3(Buffer.from(csvContent, 'utf-8'), filename, userId, 'text/csv');

    if (!uploadResult.success || !uploadResult.url) {
      return res.status(500).json({ message: 'Failed to upload CSV to storage' });
    }

    // Create export entry
    const exportEntry = {
      exportId: `exp_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
      recordCount: allLeads.length,
      exportedAt: new Date().toISOString(),
      fileUrl: uploadResult.url,
      filename,
    };

    // Prepend to history, cap at 50
    const existingHistory = list.csvExportHistory || [];
    const updatedHistory = [exportEntry, ...existingHistory].slice(0, 50);
    await crmDb.updateLeadList(listId, { csvExportHistory: updatedHistory });

    res.json({ success: true, export: exportEntry });
  } catch (error: any) {
    console.error('Error exporting leads:', error);
    res.status(500).json({ message: error.message || 'Failed to export leads' });
  }
});

/**
 * @route GET /api/crm/lists/:listId/export-history
 * @desc Get CSV export history for a lead list
 * @access Private
 */
router.get('/lists/:listId/export-history', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const history = list.csvExportHistory || [];
    // ENG-1388 (CodeRabbit on agentweb#3108): a past export's fileUrl is a
    // public S3 link, and export history has no per-entry record of whether
    // that export included card revenue — the export route only started
    // excluding it going forward. A non-allowlisted viewer must not be able
    // to fetch an old export's link through this endpoint just because they
    // can read the list; fail closed on every entry rather than guess which
    // ones are safe.
    const sanitizedHistory = shouldHideCardRevenueForViewer(userId)
      ? history.map(({ fileUrl, ...rest }: any) => ({ ...rest, fileUrl: null, restricted: true }))
      : history;

    res.json({ history: sanitizedHistory });
  } catch (error: any) {
    console.error('Error fetching export history:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch export history' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/import-linkedin
 * @desc Import or preview LinkedIn data export
 * @access Private
 * @query mode - "preview" (default) or "import"
 */
router.post('/lists/:listId/leads/import-linkedin', upload.single('file'), async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const mode = (req.query.mode as string || 'preview').toLowerCase(); // Default to preview

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'ZIP file is required' });
    }

    const userLinkedInUrl = normalizeLinkedInUrl(req.body.userLinkedInUrl || '');
    if (!userLinkedInUrl) {
      return res.status(400).json({ message: 'Your LinkedIn profile URL is required' });
    }

    // Validate that it's a proper LinkedIn /in/ profile URL
    if (!userLinkedInUrl.includes('linkedin.com/in/')) {
      return res.status(400).json({ message: 'Please provide a valid LinkedIn profile URL (https://www.linkedin.com/in/your-profile)' });
    }

    const socketId = req.body.socketId; // Optional socket ID for progress updates

    // Helper function to emit progress
    const emitProgress = (message: string, progress?: number) => {
      if (socketId && mode === 'import') {
        io.to(socketId).emit('import-progress', { message, progress });
      }
    };

    // Parse ZIP file
    let zip: AdmZip;
    try {
      zip = new AdmZip(req.file.buffer);
    } catch (error: any) {
      return res.status(400).json({ message: 'Invalid ZIP file' });
    }

    const zipEntries = zip.getEntries();

    // Find Connections.csv
    const connectionsEntry = zipEntries.find(e => e.entryName === 'Connections.csv');
    if (!connectionsEntry) {
      return res.status(400).json({ message: 'Connections.csv not found in ZIP file' });
    }

    // Parse Connections.csv
    let connectionsRecords: any[];
    try {
      const connectionsContent = connectionsEntry.getData().toString('utf-8');
      connectionsRecords = parse(connectionsContent, {
        columns: true,
        skip_empty_lines: true,
        trim: true,
        from_line: 4,
        relax_column_count: true,
      });
    } catch (parseError: any) {
      return res.status(400).json({ message: `Failed to parse Connections.csv: ${parseError.message}` });
    }

    // Filter connections with URLs and normalize them
    const validConnections = connectionsRecords
      .filter(c => c.URL)
      .map(c => ({
        ...c,
        URL: normalizeLinkedInUrl(c.URL),
      }))
      .filter(c => c.URL); // Remove any that failed normalization

    // Get existing leads to check for duplicates (paginate through all results)
    const existingLeads: any[] = [];
    let leadsLastKey: any = undefined;

    do {
      const existingLeadsResult = await crmDb.getLeadsByListId(listId, undefined, leadsLastKey);
      existingLeads.push(...(existingLeadsResult.items || []));
      leadsLastKey = existingLeadsResult.lastEvaluatedKey;
    } while (leadsLastKey);

    const existingEmails = new Set(existingLeads.map((l: any) => l.email?.toLowerCase()).filter(Boolean));
    const existingLinkedIns = new Set(existingLeads.map((l: any) => normalizeLinkedInUrl(l.linkedin || '')).filter(Boolean));

    // Debug logging


    // Count duplicates
    let duplicateCount = 0;
    const newConnections: any[] = [];
    const sampleConnections: any[] = [];

    for (const connection of validConnections) {
      const email = connection['Email Address']?.trim().toLowerCase();
      const linkedin = connection.URL; // Already normalized

      const emailMatch = email && existingEmails.has(email);
      const linkedinMatch = linkedin && existingLinkedIns.has(linkedin);
      const isDuplicate = emailMatch || linkedinMatch;

      if (isDuplicate) {
        duplicateCount++;
      } else {
        newConnections.push(connection);
        if (sampleConnections.length < 10) {
          sampleConnections.push({
            firstName: connection['First Name'] || '',
            lastName: connection['Last Name'] || '',
            company: connection.Company || '',
            position: connection.Position || '',
            email: connection['Email Address'] || '',
            linkedin: connection.URL || '',
            connectedOn: connection['Connected On'] || '',
          });
        }
      }
    }

    // Debug summary for connections
  

    // Parse messages if available
    const messagesEntry = zipEntries.find(e => e.entryName === 'messages.csv');
    let totalMessagesInFile = 0;
    let newMessagesCount = 0;
    let duplicateMessagesCount = 0;
    let messagesSuccessCount = 0;
    let messagesFailedCount = 0;

    // Declare connections import tracking variables
    let connectionsSuccessCount = 0;
    let connectionsErrorCount = 0;
    let connectionsErrors: string[] = [];

    if (messagesEntry) {
      try {
        const messagesContent = messagesEntry.getData().toString('utf-8');
        const messagesRecords = parse(messagesContent, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
          relax_column_count: true,
        });

        // Filter valid messages (exclude drafts that haven't been sent)
        const validMessages = messagesRecords.filter((m: any) => {
          // Must have conversation ID and date
          if (!m['CONVERSATION ID'] || !m.DATE) return false;

          // Skip messages marked as drafts (IS MESSAGE DRAFT = "Yes")
          const isDraft = m['IS MESSAGE DRAFT']?.trim().toLowerCase() === 'yes';
          if (isDraft) return false;

          return true;
        });
        totalMessagesInFile = validMessages.length;

        // Get existing email events to check for duplicates
        // Use EmailDomainIndex to get all events for this domain
        const existingEventKeys = new Set<string>();
        let lastEvaluatedKey: any = undefined;

        do {
          const existingEventsParams: any = {
            TableName: `${TABLE_PREFIX}AW-EmailEvents`,
            IndexName: 'EmailDomainIndex',
            KeyConditionExpression: 'emailDomain = :domain',
            ExpressionAttributeValues: {
              ':domain': `linkedin-${listId}`,
            },
          };

          if (lastEvaluatedKey) {
            existingEventsParams.ExclusiveStartKey = lastEvaluatedKey;
          }

          const existingEventsResult = await dynamodb.query(existingEventsParams).promise();

          (existingEventsResult.Items || []).forEach((item: any) => {
            const conversationId = item.data?.conversationId || item.emailId || '';
            const date = item.data?.date || item.createdAt || '';
            existingEventKeys.add(`${conversationId}-${date}`);
          });

          lastEvaluatedKey = existingEventsResult.LastEvaluatedKey;
        } while (lastEvaluatedKey);

        // Debug logging


        // Count new vs duplicate messages, and filter for messages involving the user
        const newMessages: any[] = [];
        for (const message of validMessages) {
          const conversationId = message['CONVERSATION ID'];
          const date = message.DATE;
          const senderProfileUrl = normalizeLinkedInUrl(message['SENDER PROFILE URL'] || '');
          const recipientProfileUrls = message['RECIPIENT PROFILE URLS'] || '';

          // Normalize recipient URLs (comma-separated list)
          const normalizedRecipientUrls = recipientProfileUrls
            .split(',')
            .map((url: string) => normalizeLinkedInUrl(url.trim()))
            .filter(Boolean);

          // Determine if this message involves the user
          const senderIsUser = senderProfileUrl === userLinkedInUrl;
          const recipientIsUser = normalizedRecipientUrls.some((url: string) => url === userLinkedInUrl);

          // Only process messages where one party is the user
          if (!senderIsUser && !recipientIsUser) {
            continue; // Skip messages that don't involve the user
          }

          // Determine the lead LinkedIn URL (whoever is NOT the user)
          let leadLinkedInUrl: string;
          let messageDirection: 'sent' | 'received';

          if (senderIsUser) {
            // User sent this message to lead(s)
            messageDirection = 'sent';
            // Filter out the user from recipients and pick first lead
            // (handles group chats where user might be in recipient list)
            const leadRecipients = normalizedRecipientUrls.filter((url: string) => url !== userLinkedInUrl);
            leadLinkedInUrl = leadRecipients[0]; // Use first non-user recipient
          } else {
            // Lead sent this message to user (sender is the lead)
            messageDirection = 'received';
            leadLinkedInUrl = senderProfileUrl;
          }

          if (!leadLinkedInUrl) {
            continue; // Skip if we can't identify the lead
          }

          const eventKey = `${conversationId}-${date}`;

          if (existingEventKeys.has(eventKey)) {
            duplicateMessagesCount++;
          } else {
            newMessagesCount++;
            newMessages.push({
              ...message,
              leadLinkedInUrl,
              messageDirection,
            });
          }
        }

        // If mode is import, actually import the messages using batch
        if (mode === 'import') {
          emitProgress(`Importing ${newMessages.length} messages...`, 20);

          // Prepare all events for batch import
          const eventsToImport = newMessages.map((message, index) => {
            const conversationId = message['CONVERSATION ID'];
            const date = message.DATE;
            const from = message.FROM;
            const senderProfileUrl = normalizeLinkedInUrl(message['SENDER PROFILE URL'] || '');
            const content = message.CONTENT;
            const subject = message.SUBJECT;
            const leadLinkedInUrl = message.leadLinkedInUrl;
            const messageDirection = message.messageDirection;

            return {
              event: {
                type: messageDirection === 'sent' ? 'linkedin.message.sent' : 'linkedin.message.received',
                created_at: date,
                data: {
                  email_id: conversationId,
                  conversationId,
                  from,
                  senderProfileUrl,
                  content,
                  subject,
                  date,
                  to: message.TO || '',
                  recipientProfileUrls: message['RECIPIENT PROFILE URLS'] || '',
                  folder: message.FOLDER || 'INBOX',
                  direction: messageDirection,
                } as any,
              },
              emailDomain: `linkedin-${listId}`,
              eventId: `linkedin-${listId}-${conversationId}-${index}-${Date.now()}`,
              overrideLeadEmail: leadLinkedInUrl,
            };
          });

          // Batch import messages in chunks of 100 for progress updates
          const batchSize = 100;

          for (let i = 0; i < eventsToImport.length; i += batchSize) {
            const batch = eventsToImport.slice(i, i + batchSize);
            const batchResult = await emailEventsDb.addEmailEvents(batch);

            messagesSuccessCount += batchResult.successCount;
            messagesFailedCount += batchResult.failedCount;

            // Calculate progress: 20% to 60% of overall progress
            const messagesProgress = Math.round(20 + ((i + batch.length) / eventsToImport.length) * 40);
            emitProgress(`Imported ${messagesSuccessCount} of ${eventsToImport.length} messages`, messagesProgress);
          }

          if (messagesFailedCount > 0) {
            console.warn(`Failed to import ${messagesFailedCount} messages`);
          }
        }
      } catch (error) {
        console.error('Error processing messages:', error);
        // Continue with 0 message counts if there's an error
      }
    }

    // Return response based on mode
    if (mode === 'preview') {
      res.json({
        success: true,
        preview: {
          totalConnectionsInFile: validConnections.length,
          newConnectionsCount: newConnections.length,
          duplicateConnectionsCount: duplicateCount,
          totalMessagesInFile,
          newMessagesCount,
          duplicateMessagesCount,
          sampleConnections,
        },
      });
    } else if (mode === 'import') {
      emitProgress('Starting import...', 0);

      // Import the connections in chunks of 100 for progress updates
      emitProgress(`Importing ${newConnections.length} connections...`, 65);
      const leads = newConnections.map(connection => ({
        email: connection['Email Address']?.trim() || '',
        firstName: connection['First Name']?.trim() || '',
        lastName: connection['Last Name']?.trim() || '',
        phone: '',
        company: connection.Company?.trim() || '',
        title: connection.Position?.trim() || '',
        notes: `Connected on: ${connection['Connected On'] || 'Unknown'}`,
        linkedin: connection.URL || '', // Already normalized
        customFields: {
          'Connected On': connection['Connected On']?.trim() || '',
          'LinkedIn URL': connection.URL || '', // Already normalized
        },
      }));

      const leadBatchSize = 100;
      let connectionsAnonymizedSkipped = 0;
      const connectionsCreated: Array<{ leadId: string; email?: string }> = [];

      for (let i = 0; i < leads.length; i += leadBatchSize) {
        const batch = leads.slice(i, i + leadBatchSize);
        const results = await crmDb.batchCreateLeads(listId, batch, { origin: 'enrichment_import' });

        connectionsSuccessCount += results.successCount;
        connectionsErrorCount += results.errorCount;
        // ENG-1002: refused placeholder rows are neither a success nor an
        // error, so they must be carried separately or the connection count
        // the user sees silently under-reports what was submitted.
        connectionsAnonymizedSkipped += results.anonymizedSkipped || 0;
        connectionsCreated.push(...(results.created ?? []));
        if (results.errors.length > 0) {
          connectionsErrors.push(...results.errors);
        }

        // Calculate progress: 65% to 90% of overall progress
        const connectionsProgress = Math.round(65 + ((i + batch.length) / leads.length) * 25);
        emitProgress(`Imported ${connectionsSuccessCount} of ${leads.length} connections`, connectionsProgress);
      }

      // Emit final progress
      emitProgress('Import complete!', 100);

      // ENG-2996: same import follow-ups as bulk/CSV import (DNC inheritance + validation).
      const followups = await applyLeadImportFollowups(listId, list.userId, connectionsCreated, {
        actingUserId: userId, validate: !suppressLeadSideEffects(list),
      });

      if (connectionsSuccessCount > 0) {
        void autoEnrollListIntoSequences(userId, listId);
      }

      res.json({
        success: true,
        successCount: connectionsSuccessCount,
        errorCount: connectionsErrorCount,
        anonymizedSkipped: connectionsAnonymizedSkipped,
        inheritedDoNotContact: followups.inheritedDoNotContact.length,
        doNotContactCheckFailed: followups.doNotContactCheckFailed,
        errors: connectionsErrors,
        messagesImported: messagesSuccessCount,
        message: `Imported ${connectionsSuccessCount} connections${messagesSuccessCount > 0 ? ` and ${messagesSuccessCount} message events` : ''}${connectionsErrorCount > 0 ? `, ${connectionsErrorCount} errors` : ''}`
          + (connectionsAnonymizedSkipped > 0 ? `, ${connectionsAnonymizedSkipped} anonymized LinkedIn placeholder(s) skipped` : ''),
      });
    } else {
      res.status(400).json({ message: 'Invalid mode parameter. Use "preview" or "import"' });
    }
  } catch (error: any) {
    console.error('Error processing LinkedIn import:', error);
    res.status(500).json({ message: error.message || 'Failed to process LinkedIn import' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/match-icps
 * @desc Match leads against ICPs using AI
 * @access Private
 * @query mode - "preview" (default) or "match"
 */
router.post('/lists/:listId/leads/match-icps', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const mode = (req.query.mode as string || 'preview').toLowerCase();
    const socketId = req.body.socketId;
    const forceRematch = req.body.forceRematch === true;
    const leadIds: string[] | undefined = Array.isArray(req.body.leadIds) ? req.body.leadIds : undefined;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // Helper function to emit progress
    const emitProgress = (message: string, progress: number) => {
      if (socketId) {
        io.to(socketId).emit('icp-match-progress', {
          message,
          progress: Math.round(progress),
        });
      }
    };

    // Get user settings to fetch market strategy
    const user = await userDb.getUserById(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    const marketStrategyData = user.marketStrategy;
    if (!marketStrategyData) {
      return res.status(400).json({ message: 'Market strategy not found. Please set up your market strategy in /market-strategy first.' });
    }

    // Check if ICPs are defined
    if (!marketStrategyData.icp || marketStrategyData.icp.length === 0) {
      return res.status(400).json({ message: 'ICPs not defined. Please define your Ideal Customer Profiles in /market-strategy before proceeding.' });
    }

    // Format market strategy into readable text
    const marketStrategy = JSON.stringify(marketStrategyData, null, 2);

    // Get all leads in the list (paginate through all)
    const allLeads: any[] = [];
    let lastKey: any = undefined;

    do {
      const result = await crmDb.getLeadsByListId(listId, undefined, lastKey);
      allLeads.push(...(result.items || []));
      lastKey = result.lastEvaluatedKey;
    } while (lastKey);

    // Filter by specific leadIds if provided
    const leadPool = leadIds && leadIds.length > 0
      ? allLeads.filter(lead => leadIds.includes(lead.leadId))
      : allLeads;

    // Filter leads based on forceRematch flag
    const leadsToProcess = forceRematch
      ? leadPool // Process all leads if force rematch
      : leadPool.filter(lead => !lead.icpMatch); // Only unmatched leads by default

    const unmatchedLeads = leadPool.filter(lead => !lead.icpMatch);


    if (mode === 'preview') {
      return res.json({
        success: true,
        totalLeads: leadPool.length,
        unmatchedLeads: unmatchedLeads.length,
        matchedLeads: leadPool.length - unmatchedLeads.length,
        leadsToProcess: leadsToProcess.length,
        forceRematch,
      });
    } else if (mode === 'match') {
      if (leadsToProcess.length === 0) {
        return res.json({
          success: true,
          message: 'No leads to process',
          processedCount: 0,
        });
      }

      // Import LLMService
      const { createLLMService } = await import('../utils/llmService');

      emitProgress('Starting ICP matching...', 0);

      // Split leads into 5 chunks for parallel processing
      const parallelism = 20;
      const chunkSize = Math.ceil(leadsToProcess.length / parallelism);
      const chunks: any[][] = [];

      for (let i = 0; i < leadsToProcess.length; i += chunkSize) {
        chunks.push(leadsToProcess.slice(i, i + chunkSize));
      }


      // Shared progress tracking
      let totalProcessedCount = 0;
      const progressLock = { value: 0 }; // Simple object to share progress state

      // Process each chunk in parallel
      const chunkProcessors = chunks.map(async (chunk, chunkIndex) => {
        // Create separate LLM service instance for each parallel task
        // gpt-5.2-chat's Azure inference cutoff was 2026-06-29 (fully deprecated,
        // no working version deployable) — this call has been failing silently
        // since then. Swapped to gpt-5.4, the current non-deprecated model in
        // the same "balanced general-purpose" line.
        const llmService = createLLMService('gpt-5.4', 1);

        const batchSize = 10;
        let chunkProcessedCount = 0;

        for (let i = 0; i < chunk.length; i += batchSize) {
          const batch = chunk.slice(i, i + batchSize);

          // Prepare batch data for LLM
          const leadsData = batch.map((lead, index) => {
            const data: any = {
              index: i + index + 1,
              name: `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || 'N/A',
              email: lead.email || 'N/A',
              company: lead.company || 'N/A',
              title: lead.title || 'N/A',
              phone: lead.phone || 'N/A',
              linkedin: lead.linkedin || 'N/A',
              notes: lead.notes || 'N/A',
            };

            // Include previous match result if this is a rematch
            if (lead.icpMatch) {
              data.previousMatch = {
                isMatch: lead.icpMatch.isMatch,
                score: lead.icpMatch.score,
                reason: lead.icpMatch.reason,
                matchedAt: lead.icpMatch.matchedAt,
              };
            }

            return data;
          });

          const systemPrompt = `You are an expert business analyst helping to identify Ideal Customer Profile (ICP) matches.

Your task is to analyze each lead and determine if they match the provided market strategy and ICP criteria.

For each lead, provide:
1. "isMatch": boolean (true if the lead matches the ICP, false otherwise)
2. "reason": string (concise explanation of why they match or don't match, 1-2 sentences)
3. "score": number (0-100, confidence score of the match)

Consider factors like:
- Job title and seniority level
- Company size and industry
- Geographic location (if relevant)
- Technology stack or interests (from LinkedIn/notes)
- Budget indicators
- Pain points alignment

IMPORTANT: Some leads may include a "previousMatch" field with a prior analysis. If present, consider this previous assessment but make your own independent judgment. You may agree or disagree with the previous analysis based on the current ICP criteria.

Return your analysis as a JSON array with the exact structure:
[
  {
    "index": 1,
    "isMatch": true,
    "score": 85,
    "reason": "Senior decision-maker in target industry with clear pain points"
  },
  ...
]`;

          const userPrompt = `Market Strategy and ICP Criteria:
${marketStrategy}

Leads to Analyze:
${JSON.stringify(leadsData, null, 2)}

Please analyze each lead and return a JSON array with your assessment.`;

          try {
            // Escape curly braces for LangChain template parser
            const escapeBraces = (str: string) => str.replace(/{/g, '{{').replace(/}/g, '}}');
            const escapedSystemPrompt = escapeBraces(systemPrompt);
            const escapedUserPrompt = escapeBraces(userPrompt);

            // Call LLM
            const response = await llmService.generateJSONContent<Array<{
              index: number;
              isMatch: boolean;
              score: number;
              reason: string;
            }>>(escapedSystemPrompt, escapedUserPrompt, 'json', undefined, {
              userId,
              feature: 'enrichment',
            });

            // Update each lead with ICP match result
            for (const result of response) {
              const leadIndex = result.index - 1;
              if (leadIndex >= 0 && leadIndex < chunk.length) {
                const lead = chunk[leadIndex];

                // Update lead in DynamoDB
                await crmDb.updateLead(listId, lead.leadId, {
                  icpMatch: {
                    isMatch: result.isMatch,
                    score: result.score,
                    reason: result.reason,
                    matchedAt: new Date().toISOString(),
                  },
                });

                chunkProcessedCount++;
                totalProcessedCount++;
              }
            }
          } catch (error) {
            console.error(`[ICP Match] Error processing chunk ${chunkIndex + 1}, batch ${i / batchSize + 1}:`, error);
            // Continue with next batch even if one fails
          }

          // Update progress (thread-safe-ish for Node.js single-threaded event loop)
          const progress = Math.min((totalProcessedCount / leadsToProcess.length) * 100, 100);
          emitProgress(`Processed ${totalProcessedCount} of ${leadsToProcess.length} leads`, progress);
        }

        return chunkProcessedCount;
      });

      // Wait for all parallel chunks to complete
      const chunkResults = await Promise.all(chunkProcessors);
      const processedCount = chunkResults.reduce((sum, count) => sum + count, 0);

      emitProgress('ICP matching complete!', 100);

      res.json({
        success: true,
        message: `Successfully matched ${processedCount} leads`,
        processedCount,
        totalLeadsProcessed: leadsToProcess.length,
      });
    } else {
      res.status(400).json({ message: 'Invalid mode parameter. Use "preview" or "match"' });
    }
  } catch (error: any) {
    console.error('Error matching ICPs:', error);
    res.status(500).json({ message: error.message || 'Failed to match ICPs' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/enrich-web
 * @desc Enrich leads with web company info using web search + AI
 * @access Private
 * @query mode - "preview" (default) or "enrich"
 */
router.post('/lists/:listId/leads/enrich-web', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const mode = (req.query.mode as string || 'preview').toLowerCase();
    const socketId = req.body.socketId;
    const forceEnrich = req.body.forceEnrich === true;
    const leadIds: string[] | undefined = Array.isArray(req.body.leadIds) ? req.body.leadIds : undefined;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    if (mode === 'suggest') {
      let goal: string;
      try {
        goal = validateGoal(req.body.goal);
      } catch (err: any) {
        if (err instanceof EnrichmentInputError) {
          return res.status(400).json({ message: err.message });
        }
        throw err;
      }
      try {
        const { CrmEnrichmentService } = await import('../services/crmEnrichmentService');
        // Sample up to 20 leads to find commonly empty standard fields
        const STANDARD_FIELDS = ['email', 'firstName', 'lastName', 'company', 'phone', 'title', 'linkedin', 'notes'];
        let commonlyEmptyFields: string[] = [];
        try {
          const samplePage = await crmDb.getLeadsByListId(listId, undefined, undefined);
          const sampleLeads = (samplePage.items || []).slice(0, 20);
          if (sampleLeads.length > 0) {
            commonlyEmptyFields = STANDARD_FIELDS.filter(field => {
              const populated = sampleLeads.filter((l: any) => l[field] && String(l[field]).trim()).length;
              return (populated / sampleLeads.length) < 0.5;
            });
          }
        } catch {
          // Non-fatal — proceed without stats
        }

        const result = await CrmEnrichmentService.suggestEnrichment(goal, {
          listId,
          existingStandardFields: STANDARD_FIELDS,
          existingCustomFields: Array.isArray(list.fieldNames) ? list.fieldNames as string[] : [],
          commonlyEmptyFields,
        }, userId);
        return res.json({
          success: true,
          instruction: result.instruction,
          outputFields: result.outputFields,
          fieldDescriptions: result.fieldDescriptions,
          linkedinSearchTemplate: result.linkedinSearchTemplate,
          sourcesPerField: result.sourcesPerField,
          sources: result.sources,
        });
      } catch (err: any) {
        console.error('[CRM] suggestEnrichment failed:', err.message);
        return res.status(502).json({ message: 'AI suggestion failed. Please try again.' });
      }
    }

    const defaultInstruction = 'Write a 3-6 sentence company profile covering what they do, their industry, products, and notable context. If no good company information is available, return "Company information not found".';
    let instruction: string;
    let outputFields: string[];
    let sources: ('web_search' | 'linkedin' | 'existing_data')[];
    let webSearchTemplate: string | undefined;
    let linkedinSearchTemplate: string | undefined;
    let sourcesPerField: Record<string, ('web_search' | 'linkedin' | 'existing_data')[]> | undefined;
    let fieldDescriptions: Record<string, string> | undefined;
    try {
      instruction = validateInstruction(req.body.instruction, defaultInstruction);
      outputFields = req.body.outputFields !== undefined
        ? validateOutputFields(req.body.outputFields)
        : ['web_company_info'];
      sources = validateSources(req.body.sources, ['web_search']) as typeof sources;
      webSearchTemplate = validateOptionalTemplate(req.body.webSearchTemplate, 'webSearchTemplate');
      linkedinSearchTemplate = validateOptionalTemplate(req.body.linkedinSearchTemplate, 'linkedinSearchTemplate');
      sourcesPerField = validateSourcesPerField(req.body.sourcesPerField) as typeof sourcesPerField;
      fieldDescriptions = validateFieldDescriptions(req.body.fieldDescriptions);
    } catch (err: any) {
      if (err instanceof EnrichmentInputError) {
        return res.status(400).json({ message: err.message });
      }
      throw err;
    }

    const { CrmEnrichmentService } = await import('../services/crmEnrichmentService');

    let responseBody: object;

    if (mode === 'preview') {
      const service = new CrmEnrichmentService();
      const result = await service.preview({
        listId,
        userId,
        instruction,
        outputFields,
        sources,
        forceOverwrite: forceEnrich,
        leadIds,
        webSearchTemplate,
        linkedinSearchTemplate,
        sourcesPerField,
        fieldDescriptions,
      });
      responseBody = {
        success: true,
        totalLeads: result.totalLeads,
        leadsToProcess: result.leadsToProcess,
        alreadyEnrichedCount: result.alreadyEnriched,
        sampleResults: result.samples.map(s => ({
          leadId: s.leadId,
          leadName: [s.lead.firstName, s.lead.lastName].filter(Boolean).join(' ') || s.lead.email || s.leadId,
          fieldResults: s.enrichedFields,
        })),
      };
    } else if (mode === 'enrich') {
      const service = new CrmEnrichmentService();
      const result = await service.execute({
        listId,
        userId,
        instruction,
        outputFields,
        sources,
        forceOverwrite: forceEnrich,
        leadIds,
        webSearchTemplate,
        linkedinSearchTemplate,
        sourcesPerField,
        fieldDescriptions,
      }, socketId);
      responseBody = {
        success: true,
        message: result.failedCount > 0
          ? `Enrichment completed with ${result.processedCount} enriched and ${result.failedCount} failed`
          : result.processedCount === 0
            ? 'No leads to process'
            : `Successfully enriched ${result.processedCount} leads`,
        processedCount: result.processedCount,
        failedCount: result.failedCount,
        skippedCount: result.skippedCount,
        totalLeadsProcessed: result.totalToProcess,
        failureBreakdown: result.failureBreakdown,
      };
    } else {
      return res.status(400).json({ message: 'Invalid mode parameter. Use "preview" or "enrich"' });
    }

    // Persist config (fire-and-forget) so settings are restored when the dialog reopens.
    // `searchQueryTemplates` (per-field map) is deprecated in favour of the top-level
    // webSearchTemplate / linkedinSearchTemplate fields; {} intentionally clears it.
    crmDb.updateSearchQueryTemplates(
      listId,
      {},
      sourcesPerField,
      instruction,
      outputFields,
      webSearchTemplate,
      linkedinSearchTemplate,
      sources,
      fieldDescriptions,
    ).catch((err: unknown) => console.warn(`[CRM] enrich-web ${mode}: failed to save config:`, err));

    return res.json(responseBody);
  } catch (error: any) {
    console.error('Error enriching leads with web company info:', error);
    return res.status(500).json({ message: error.message || 'Failed to enrich leads with web company info' });
  }
});

const TECH_STACK_INSTRUCTION = `Research what software tools, platforms, and services this company uses across their tech stack. Search for: (1) their job postings mentioning required tools/technologies, (2) their website's integrations, apps, or plugins page, (3) any public case studies, partner badges, or technology partnership listings.
For each category, list the specific tool names found (comma-separated), for example "Google Analytics, Mixpanel". If nothing is found for a category, return "Unknown".
- tech_stack_analytics: Analytics and visitor-tracking tools (e.g. Google Analytics, Mixpanel, Heap, Segment)
- tech_stack_cms: CMS or e-commerce platform (e.g. WordPress, Shopify, Webflow, Magento)
- tech_stack_marketing: Marketing automation, email, and CRM tools (e.g. HubSpot, Klaviyo, Mailchimp, Marketo)
- tech_stack_infrastructure: Hosting, CDN, and cloud infrastructure (e.g. AWS, Cloudflare, Netlify, Azure)
- tech_stack_integrations: Other notable integrations and tools (e.g. Stripe, Zendesk, Intercom, Zapier)`;

const TECH_STACK_OUTPUT_FIELDS = [
  'tech_stack_analytics',
  'tech_stack_cms',
  'tech_stack_marketing',
  'tech_stack_infrastructure',
  'tech_stack_integrations',
];

/**
 * @route POST /api/crm/lists/:listId/leads/enrich-tech-stack
 * @desc Discover tech stack for leads via LLM + web search (job postings, integration pages)
 * @access Private
 * @query mode - "preview" (default) or "enrich"
 */
router.post('/lists/:listId/leads/enrich-tech-stack', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const mode = (req.query.mode as string || 'preview').toLowerCase();
    const forceEnrich = req.body.forceEnrich === true;
    const socketId = typeof req.body.socketId === 'string' ? req.body.socketId : undefined;
    const leadIds: string[] | undefined = Array.isArray(req.body.leadIds) ? req.body.leadIds : undefined;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const { CrmEnrichmentService } = await import('../services/crmEnrichmentService');
    const service = new CrmEnrichmentService();
    const spec = {
      listId,
      userId,
      instruction: TECH_STACK_INSTRUCTION,
      outputFields: TECH_STACK_OUTPUT_FIELDS,
      sources: ['web_search' as const],
      forceOverwrite: forceEnrich,
      leadIds,
      apolloTechStack: true,
    };

    if (mode === 'preview') {
      const result = await service.preview(spec);
      const sampleResults = result.samples.map(s => ({
        leadId: s.leadId,
        leadName: [s.lead.firstName, s.lead.lastName].filter(Boolean).join(' ') || s.lead.company || s.lead.email || s.leadId,
        fieldResults: s.enrichedFields,
      }));
      return res.json({
        success: true,
        totalLeads: result.totalLeads,
        leadsToProcess: result.leadsToProcess,
        alreadyEnrichedCount: result.alreadyEnriched,
        sampleResults,
      });
    }

    if (mode === 'enrich') {
      const result = await service.execute(spec, socketId, {
        progressEvent: 'crm-tech-stack-progress',
        completeEvent: 'crm-tech-stack-complete',
      });
      return res.json({
        success: true,
        message: result.failedCount > 0
          ? `Completed: ${result.processedCount} enriched, ${result.failedCount} failed`
          : `Successfully enriched ${result.processedCount} leads`,
        processedCount: result.processedCount,
        failedCount: result.failedCount,
        nodomainCount: 0,
      });
    }

    return res.status(400).json({ message: 'Invalid mode. Use "preview" or "enrich"' });
  } catch (error: any) {
    console.error('[CRM] enrich-tech-stack error:', error);
    return res.status(500).json({ message: error.message || 'Failed to enrich tech stack' });
  }
});

/**
 * @route GET /api/crm/lists/:listId/leads/:leadId/engagements
 * @desc Get engagements for a lead
 * @access Private
 */
router.get('/lists/:listId/leads/:leadId/engagements', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const result = await crmDb.getLeadEngagements(listId, leadId, userId);
    res.json(result);
  } catch (error: any) {
    console.error('Error fetching lead engagements:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch lead engagements' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/sync-linkedin-messages
 * @desc Sync LinkedIn messages from Unipile for a lead into CRM engagement history
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/sync-linkedin-messages', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list as any))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    const leadLinkedIn = (lead.linkedin as string | undefined)?.toLowerCase();
    if (!leadLinkedIn) {
      return res.status(400).json({ message: 'Lead has no LinkedIn URL — add a LinkedIn profile URL to this lead first' });
    }

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    // Prefer the account explicitly assigned to this list (its LinkedIn relationships
    // live there); fall back to the user's OWN connected account. Do NOT fall back to
    // the site-wide shared pool — syncing must run from a LinkedIn sender the user
    // actually configured, otherwise it would read messages from an unrelated account.
    const accountId = (await resolveListLinkedInAccountId(list as any)) || await linkedInOutreachService.resolveUserOwnedAccountId(userId);
    if (!accountId) {
      return res.status(400).json({ message: 'No LinkedIn account connected. Connect a LinkedIn account in Settings first.' });
    }

    // Only sync message history for leads who are genuine 1st-degree connections of this
    // account. For non-connected attendees Unipile resolves to an unrelated chat, which
    // would otherwise dump hundreds of messages from other conversations onto this lead
    // (observed: a non-connected lead showing the user's entire multi-year sent history).
    // The connection cache is refreshed every ~10 min by linkedInConnectionSyncCron, which
    // matches the panel's 10-min auto-sync throttle.
    const { getConnectionByProfileUrlAndAccount } = await import('../services/unipileConnectionsDb');
    const connection = await getConnectionByProfileUrlAndAccount(leadLinkedIn, accountId);
    if (!connection) {
      // Stamp syncAt so the panel's auto-sync does not re-hit Unipile on every open.
      const skippedAt = new Date().toISOString();
      await crmDb.updateLeadLinkedInSyncAt(listId, leadId, skippedAt);
      return res.json({ synced: 0, connected: false, syncedAt: skippedAt });
    }

    const providerId = await linkedInOutreachService.resolveProviderId(leadLinkedIn, true, accountId);
    // Pass accountId so Unipile can identify which side is is_sender=1 (outbound vs inbound).
    // Key eventId on msg.provider_id (stable) not msg.id (ephemeral) to prevent duplicate rows on re-sync.
    const messages = await linkedInOutreachService.getMessagesWithContact(providerId, accountId);

    const { emailEventsDb } = await import('../services/emailEventsDb');
    const emailDomain = `linkedin-${listId}`;
    const syncAt = new Date().toISOString();

    await Promise.all([
      ...messages.map((msg: any) => emailEventsDb.addLinkedInMessageEvent({
        eventId: `linkedin_msg_${msg.provider_id}`,
        emailDomain,
        leadEmail: leadLinkedIn,
        eventType: msg.is_sender === 1 ? 'linkedin.message.sent' : 'linkedin.message.received',
        text: msg.text ?? null,
        timestamp: msg.timestamp,
        senderId: msg.sender_id,
        messageProviderId: msg.provider_id,
      })),
      crmDb.updateLeadLinkedInSyncAt(listId, leadId, syncAt),
    ]);

    return res.json({ synced: messages.length, connected: true, syncedAt: syncAt });
  } catch (error: any) {
    console.error('Error syncing LinkedIn messages:', error);
    return res.status(500).json({ message: error.message || 'Failed to sync LinkedIn messages' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/sync-linkedin-connection
 * @desc Check whether this lead has accepted our LinkedIn connection request and activate
 *       any awaiting_connection enrollment for this lead.
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/sync-linkedin-connection', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canDestructiveCrmList(userId, list as any))) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) return res.status(404).json({ message: 'Lead not found' });

    const leadLinkedIn = (lead.linkedin as string | undefined)?.trim().toLowerCase();
    if (!leadLinkedIn) {
      return res.status(400).json({ message: 'Lead has no LinkedIn URL' });
    }

    const accountId = await resolveListLinkedInAccountId(list as any);
    if (!accountId) {
      return res.status(400).json({
        message: (list as any).linkedInAccountId
          ? 'The LinkedIn account assigned to this list is no longer available. Assign another one in the list settings.'
          : 'No LinkedIn account assigned to this list',
      });
    }

    const { syncConnectionsForAccount } = await import('../cron/linkedInConnectionSyncCron');
    const { getConnectionByProfileUrlAndAccount } = await import('../services/unipileConnectionsDb');

    // Refresh the cache for this account (quick, not full sync)
    await syncConnectionsForAccount(accountId);

    // Check if this specific lead is now connected — scoped to the list's assigned account only
    const connection = await getConnectionByProfileUrlAndAccount(leadLinkedIn, accountId);
    const isConnected = !!connection;

    return res.json({ isConnected, syncedAt: new Date().toISOString() });
  } catch (error: any) {
    console.error('Error syncing LinkedIn connection:', error);
    return res.status(500).json({ message: error.message || 'Failed to sync LinkedIn connection' });
  }
});

/**
 * @route POST /api/crm/check-linkedin-connections
 * @desc User-level variant — no listId required. Returns which LinkedIn profile URLs
 *       are 1st-degree connections. Used by the Inbox view which spans all lists.
 * @body { urls: string[] }
 * @access Private
 */
router.post('/check-linkedin-connections', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { urls, listId: inboxListId } = req.body;

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!Array.isArray(urls) || urls.length === 0) return res.json({ connected: [], invited: [] });

    // InboxView spans multiple lists — use the linkedInAccountId from the first list
    // that has one configured. If none of the user's lists have one, return empty.
    let accountId: string | null = null;
    if (inboxListId) {
      const inboxList = await crmDb.getLeadListById(inboxListId);
      // ENG-2840: only a list the caller can read may choose whose connections are reported.
      if (inboxList && (await canAccessCrmList(userId, inboxList as any))) {
        accountId = await resolveListLinkedInAccountId(inboxList as any);
      }
    }
    if (!accountId) {
      const userLists = await crmDb.getLeadListsByUserId(userId);
      // All of them are the caller's, so one answer per assigned account is enough.
      const judged = new Set<string>();
      for (const l of userLists as any[]) {
        if (!l.linkedInAccountId || judged.has(l.linkedInAccountId)) continue;
        judged.add(l.linkedInAccountId);
        accountId = await resolveListLinkedInAccountId(l);
        if (accountId) break;
      }
    }
    if (!accountId) return res.json({ connected: [], invited: [] });

    const { getConnectionByProfileUrlAndAccount } = await import('../services/unipileConnectionsDb');
    const { getSentInvitationByProfileUrlAndAccount } = await import('../services/unipileSentInvitationsDb');

    const connected: Array<{ url: string; connectedAt: number | null }> = [];
    const invited: Array<{ url: string; sentAt: string | null }> = [];
    await Promise.all(urls.map(async (url: string) => {
      const normalizedUrl = url.trim().toLowerCase().replace(/\/?$/, '/');
      const conn = await getConnectionByProfileUrlAndAccount(url, accountId!).catch(() => null);
      if (conn) {
        connected.push({ url: normalizedUrl, connectedAt: conn.connectedAt ?? null });
        return;
      }
      const inv = await getSentInvitationByProfileUrlAndAccount(url, accountId!).catch(() => null);
      if (inv) invited.push({ url: normalizedUrl, sentAt: inv.sentAt ?? null });
    }));

    return res.json({ connected, invited });
  } catch (error: any) {
    console.error('Error checking LinkedIn connections:', error);
    return res.status(500).json({ message: error.message || 'Failed to check LinkedIn connections' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/check-linkedin-connections
 * @desc Given a list of LinkedIn profile URLs, returns which ones are already 1st-degree
 *       connections in the AW-UnipileConnections cache. Used to render connection status
 *       indicators on leads in the CRM table.
 * @body { urls: string[] }
 * @access Private
 */
router.post('/lists/:listId/check-linkedin-connections', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { urls } = req.body;

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });
    if (!Array.isArray(urls) || urls.length === 0) return res.json({ connected: [] });

    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canAccessCrmList(userId, list as any))) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    // ENG-1612 gap #6/#4: don't require a list-level linkedInAccountId — fall back to
    // the caller's own connected account (same fallback POST /check-linkedin-connections
    // already uses for the cross-list Inbox view) so a list without one still shows real
    // connection/invite state instead of silently rendering as "not invited".
    let accountId = await resolveListLinkedInAccountId(list as any);
    let accountSource: 'list' | 'user' | null = accountId ? 'list' : null;
    if (!accountId) {
      const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
      accountId = await linkedInOutreachService.resolveUserOwnedAccountId(userId);
      if (accountId) accountSource = 'user';
    }
    if (!accountId) {
      // Explicit empty-state: distinguishable from "checked, nothing found" so the UI can
      // render "connect a LinkedIn account" instead of reading this as zero connections.
      return res.json({ connected: [], invited: [], accountId: null, noLinkedInAccountConnected: true });
    }

    const { getConnectionByProfileUrlAndAccount } = await import('../services/unipileConnectionsDb');
    const { getSentInvitationByProfileUrlAndAccount } = await import('../services/unipileSentInvitationsDb');

    const connected: Array<{ url: string; connectedAt: number | null }> = [];
    const invited: Array<{ url: string; sentAt: string | null }> = [];
    await Promise.all(urls.map(async (url: string) => {
      const normalizedUrl = url.trim().toLowerCase().replace(/\/?$/, '/');
      const conn = await getConnectionByProfileUrlAndAccount(url, accountId!).catch(() => null);
      if (conn) {
        connected.push({ url: normalizedUrl, connectedAt: conn.connectedAt ?? null });
        return; // already connected — pending-invite state is irrelevant
      }
      const inv = await getSentInvitationByProfileUrlAndAccount(url, accountId!).catch(() => null);
      if (inv) invited.push({ url: normalizedUrl, sentAt: inv.sentAt ?? null });
    }));

    return res.json({ connected, invited, accountId, accountSource });
  } catch (error: any) {
    console.error('Error checking LinkedIn connections:', error);
    return res.status(500).json({ message: error.message || 'Failed to check LinkedIn connections' });
  }
});

/**
 * @route GET /api/crm/linkedin/sent-invitations
 * @desc List this user's pending (sent, not-yet-accepted) LinkedIn connection invitations
 *       for a given account, from the AW-UnipileSentInvitations cache (synced ~10 min by
 *       linkedInConnectionSyncCron). Exposes ENG-1612 gap #1: the backend already
 *       materializes the full pending set per account, but there was no list endpoint.
 * @query { accountId?: string } — defaults to the caller's own connected Unipile account.
 * @access Private
 */
router.get('/linkedin/sent-invitations', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    const requestedAccountId = typeof req.query.accountId === 'string' ? req.query.accountId : null;

    // Only ever list invitations for an account on this user's own record — never an
    // arbitrary accountId string.
    const ownedAccountIds = await linkedInOutreachService.listUserOwnedUnipileAccountIds(userId);
    let accountId: string | null = requestedAccountId;
    if (accountId && !ownedAccountIds.includes(accountId)) {
      return res.status(403).json({ message: 'That LinkedIn account is not connected to your user.' });
    }
    if (!accountId) accountId = ownedAccountIds[0] ?? null;
    if (!accountId) {
      return res.status(400).json({ message: 'No LinkedIn account connected. Connect a LinkedIn account in Settings first.' });
    }

    const { getAllSentInvitationsByAccount } = await import('../services/unipileSentInvitationsDb');
    const invitations = await getAllSentInvitationsByAccount(accountId);
    // Newest first — that's the useful reading order for a "manage my pending invites" view.
    invitations.sort((a, b) => new Date(b.sentAt).getTime() - new Date(a.sentAt).getTime());

    return res.json({ accountId, invitations });
  } catch (error: any) {
    console.error('Error listing LinkedIn sent invitations:', error);
    return res.status(500).json({ message: error.message || 'Failed to list LinkedIn sent invitations' });
  }
});

/**
 * @route POST /api/crm/linkedin/sent-invitations/:invitationId/withdraw
 * @desc Withdraw (cancel) a pending LinkedIn connection invitation. Wires the existing
 *       linkedInOutreachService.cancelInvitation to the UI (ENG-1612 gap #2) and cleans
 *       up the pending-invite cache write-through so the amber dot/chip clear immediately
 *       rather than waiting for the next cron prune (mirrors the Emma tool-call cleanup
 *       in agentModeService.ts's 'cancel-invitation' case).
 *
 *       Routes through the same pace/cooldown gate as Emma's cancel-invitation action
 *       (linkedInDailyVolumeGate.ts) — a UI-initiated withdraw must not bypass the
 *       account-health pacer that the manual crm.ts send paths currently do (ENG-1612 #5).
 * @body { accountId: string }
 * @access Private
 */
router.post('/linkedin/sent-invitations/:invitationId/withdraw', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { invitationId } = req.params;
    const { accountId } = req.body;
    if (!invitationId) return res.status(400).json({ message: 'invitationId is required' });
    if (!accountId || typeof accountId !== 'string') {
      return res.status(400).json({ message: 'accountId is required' });
    }

    const { resolveLinkedInAccountForWrite, paceLinkedInWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
    const resolvedAccount = await resolveLinkedInAccountForWrite(userId, accountId);
    if (!resolvedAccount) {
      return res.status(403).json({ message: 'That LinkedIn account is not connected to your user.' });
    }

    const paced = await paceLinkedInWrite('cancel-invitation', resolvedAccount, accountId);
    if (paced.refusal) {
      return res.status(429).json(paced.refusal);
    }

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    const cancelResult = await linkedInOutreachService.cancelInvitation(invitationId, accountId);

    // Best-effort cache write-through, same as the Emma tool path — a failed cleanup
    // must not turn a successful withdrawal into a reported failure (the 10-min cron
    // prune is the backstop either way).
    const { deleteSentInvitationByInvitationId } = await import('../services/unipileSentInvitationsDb');
    await deleteSentInvitationByInvitationId(accountId, invitationId).catch((err) =>
      console.error(`[crm] Failed to drop withdrawn invitation ${invitationId} from cache:`, err),
    );

    return res.json({ success: true, invitationId, accountId, result: cancelResult });
  } catch (error: any) {
    console.error('Error withdrawing LinkedIn invitation:', error);
    return res.status(500).json({ message: error.message || 'Failed to withdraw LinkedIn invitation' });
  }
});

/**
 * @route GET /api/crm/linkedin/received-invitations
 * @desc List LinkedIn connection invitations received FROM others, so they're visible
 *       and acceptable from the UI (ENG-1612 gap #3/AC #3) — previously Emma-chat-only
 *       via linkedInOutreachService.listReceivedInvitations.
 * @query { accountId?: string, cursor?: string }
 * @access Private
 */
router.get('/linkedin/received-invitations', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    const requestedAccountId = typeof req.query.accountId === 'string' ? req.query.accountId : null;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;

    const ownedAccountIds = await linkedInOutreachService.listUserOwnedUnipileAccountIds(userId);
    let accountId: string | null = requestedAccountId;
    if (accountId && !ownedAccountIds.includes(accountId)) {
      return res.status(403).json({ message: 'That LinkedIn account is not connected to your user.' });
    }
    if (!accountId) accountId = ownedAccountIds[0] ?? null;
    if (!accountId) {
      return res.status(400).json({ message: 'No LinkedIn account connected. Connect a LinkedIn account in Settings first.' });
    }

    const result = await linkedInOutreachService.listReceivedInvitations(accountId, cursor);
    return res.json({ accountId, ...result });
  } catch (error: any) {
    console.error('Error listing LinkedIn received invitations:', error);
    return res.status(500).json({ message: error.message || 'Failed to list LinkedIn received invitations' });
  }
});

/**
 * @route POST /api/crm/linkedin/received-invitations/:invitationId/accept
 * @desc Accept a received LinkedIn connection invitation (ENG-1612 gap #3/AC #3).
 * @body { accountId: string, sharedSecret: string }
 * @access Private
 */
router.post('/linkedin/received-invitations/:invitationId/accept', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { invitationId } = req.params;
    const { accountId, sharedSecret } = req.body;
    if (!invitationId) return res.status(400).json({ message: 'invitationId is required' });
    if (!accountId || typeof accountId !== 'string') {
      return res.status(400).json({ message: 'accountId is required' });
    }
    if (!sharedSecret || typeof sharedSecret !== 'string') {
      return res.status(400).json({ message: 'sharedSecret is required (returned by GET /linkedin/received-invitations)' });
    }

    const { resolveLinkedInAccountForWrite, paceLinkedInWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
    const resolvedAccount = await resolveLinkedInAccountForWrite(userId, accountId);
    if (!resolvedAccount) {
      return res.status(403).json({ message: 'That LinkedIn account is not connected to your user.' });
    }

    const paced = await paceLinkedInWrite('accept-invitation', resolvedAccount, accountId);
    if (paced.refusal) {
      return res.status(429).json(paced.refusal);
    }

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    const acceptResult = await linkedInOutreachService.acceptInvitation(invitationId, accountId, sharedSecret);

    return res.json({ success: true, invitationId, accountId, result: acceptResult });
  } catch (error: any) {
    console.error('Error accepting LinkedIn invitation:', error);
    return res.status(500).json({ message: error.message || 'Failed to accept LinkedIn invitation' });
  }
});

/**
 * @route GET /api/crm/linkedin/daily-quota
 * @desc Remaining daily invite/message quota + any active hourly/burst cooldown for an
 *       account, from linkedInDailyVolumeGate / linkedInWritePacer state (ENG-1612 gap #6/
 *       AC #5) — so a Send button can show "7 of 10 invites left today" or "cooling down
 *       until 14:32" before the user attempts a send that the pacer would refuse anyway.
 *       Read-only: does not reserve a slot.
 * @query { accountId?: string }
 * @access Private
 */
router.get('/linkedin/daily-quota', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    const requestedAccountId = typeof req.query.accountId === 'string' ? req.query.accountId : null;
    const ownedAccountIds = await linkedInOutreachService.listUserOwnedUnipileAccountIds(userId);
    let accountId: string | null = requestedAccountId;
    if (accountId && !ownedAccountIds.includes(accountId)) {
      return res.status(403).json({ message: 'That LinkedIn account is not connected to your user.' });
    }
    if (!accountId) accountId = ownedAccountIds[0] ?? null;
    if (!accountId) {
      return res.status(400).json({ message: 'No LinkedIn account connected. Connect a LinkedIn account in Settings first.' });
    }

    const { resolveLinkedInAccountForWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
    const { resolveDailyInviteCap, dailyMessageCap, peekWriteCooldown } = await import('../services/linkedInWritePacer');
    const resolvedAccount = await resolveLinkedInAccountForWrite(userId, accountId);
    if (!resolvedAccount) {
      return res.status(403).json({ message: 'That LinkedIn account is not connected to your user.' });
    }

    const now = Date.now();
    const DAY_MS = 24 * 60 * 60 * 1000;
    const inviteCap = resolveDailyInviteCap(resolvedAccount.configuredDailyInviteCap);
    const inviteWindow = resolvedAccount.dailyVolumeState?.invite;
    const inviteWindowExpired = !inviteWindow || now - inviteWindow.windowStartedAt >= DAY_MS;
    const inviteUsed = inviteWindowExpired ? 0 : inviteWindow!.count;

    const messageCap = dailyMessageCap();
    const messageWindow = resolvedAccount.dailyVolumeState?.message;
    const messageWindowExpired = !messageWindow || now - messageWindow.windowStartedAt >= DAY_MS;
    const messageUsed = messageWindowExpired ? 0 : messageWindow!.count;

    return res.json({
      accountId,
      invites: {
        used: inviteUsed,
        cap: Number.isFinite(inviteCap) ? inviteCap : null, // null = uncapped (operator disabled)
        remaining: Number.isFinite(inviteCap) ? Math.max(0, inviteCap - inviteUsed) : null,
        windowResetsAt: inviteWindowExpired ? null : new Date(inviteWindow!.windowStartedAt + DAY_MS).toISOString(),
      },
      messages: {
        used: messageUsed,
        cap: messageCap > 0 ? messageCap : null, // null = uncapped (operator disabled or Jest)
        remaining: messageCap > 0 ? Math.max(0, messageCap - messageUsed) : null,
        windowResetsAt: messageWindowExpired ? null : new Date(messageWindow!.windowStartedAt + DAY_MS).toISOString(),
      },
      // Sends are paced under the stored id, which a legacy row's provider id differs from.
      cooldown: peekWriteCooldown(resolvedAccount.storedAccountId || accountId, now),
    });
  } catch (error: any) {
    console.error('Error fetching LinkedIn daily quota:', error);
    return res.status(500).json({ message: error.message || 'Failed to fetch LinkedIn daily quota' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/sync-linkedin-connections
 * @desc Full resync of LinkedIn connections for this list — checks all awaiting_connection
 *       enrollments in the list and activates any whose lead has connected.
 * @access Private
 */
router.post('/lists/:listId/sync-linkedin-connections', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;

    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canDestructiveCrmList(userId, list as any))) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    const accountId = await linkedInOutreachService.resolveAccountId(userId);
    if (!accountId) {
      return res.status(400).json({ message: 'No LinkedIn account connected' });
    }

    const { syncConnectionsForAccount } = await import('../cron/linkedInConnectionSyncCron');

    // Full sync — paginate through all connections for this account
    const synced = await syncConnectionsForAccount(accountId, { fullSync: true });

    return res.json({ synced: synced.length, syncedAt: new Date().toISOString() });
  } catch (error: any) {
    console.error('Error syncing LinkedIn connections for list:', error);
    if (isLinkedInInfraError(error)) {
      return res.status(503).json({ message: LINKEDIN_UNAVAILABLE_MESSAGE, code: 'linkedin_unavailable' });
    }
    return res.status(500).json({ message: error.message || 'Failed to sync LinkedIn connections' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/send-linkedin-message
 * @desc Send a LinkedIn direct message to a lead via Unipile
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/send-linkedin-message', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;
    const { message, accountId: requestedAccountId } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ message: 'message is required' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canDestructiveCrmList(userId, list as any))) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    const leadLinkedIn = (lead.linkedin as string | undefined)?.trim();
    if (!leadLinkedIn) {
      return res.status(400).json({ message: 'Lead has no LinkedIn URL — add a LinkedIn profile URL first' });
    }

    // ENG-3401: the account-level outreach pause covers LinkedIn messages to leads too (the caller's account and the list owner's).
    {
      const paused = await outreachPauseRefusal([userId, (list as any).userId]);
      if (paused) return res.status(paused.status).json({ message: paused.message, code: paused.code });
    }

    // ENG-2840: a message that names the list's lapsed account took it from the list.
    if (await isSendRefusedOnLapsedList(list as any, { kind: 'message', accountId: requestedAccountId })) {
      return res.status(400).json(LIST_ACCOUNT_UNAVAILABLE);
    }

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    // Use the caller-specified account (user's configured default) if provided, otherwise the user's OWN
    // account. As for invitations, a message somebody types never borrows the site-wide shared pool.
    const accountId = (requestedAccountId && typeof requestedAccountId === 'string')
      ? requestedAccountId
      : await linkedInOutreachService.resolveUserOwnedAccountId(userId);
    if (!accountId) {
      return res.status(400).json({ message: 'No LinkedIn account connected. Connect LinkedIn outreach in Settings first.' });
    }
    // A client-supplied accountId is untrusted: it must be the caller's own account or one
    // shared with their org — the same check withdraw/accept-invitation already apply.
    if (requestedAccountId && typeof requestedAccountId === 'string') {
      const { resolveLinkedInAccountForWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
      if (!(await resolveLinkedInAccountForWrite(userId, accountId))) {
        return res.status(403).json({ message: LINKEDIN_ACCOUNT_NOT_YOURS_MESSAGE, code: 'linkedin_account_not_connected' });
      }
    }

    // ENG-1026: cross-check the live profile's identity against the lead before
    // sending. Positive mismatch (wrong person behind the stored URL) → 409.
    const { verifyLinkedInIdentityForSend } = await import('../services/linkedInIdentityCheck');
    const identity = await verifyLinkedInIdentityForSend({
      lead: lead as any,
      listId,
      leadId,
      profileUrl: leadLinkedIn,
      accountId,
    });
    if (!identity.allowed) {
      return res.status(409).json(identity.refusal);
    }

    // ENG-2529: hand CRM sends go through the same daily + hourly pacer as the agent tool and
    // drip worker. Paced after the identity check so a 409 never burns a daily slot.
    {
      const { resolveLinkedInAccountForWrite, paceLinkedInWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
      // Same split as paceDripLinkedInWrite: an owned/org-shared account gets the full gate; a
      // list-assigned/pool account with no owner record is still held to the hourly pacer.
      const pacedAccount = await resolveLinkedInAccountForWrite(userId, accountId);
      if (pacedAccount) {
        const paced = await paceLinkedInWrite('send-message', pacedAccount, accountId);
        if (paced.refusal) {
          return res.status(429).json(paced.refusal);
        }
      } else {
        const { reserveWriteSlot } = await import('../services/linkedInWritePacer');
        const slot = await reserveWriteSlot(accountId);
        if (!slot.allowed) {
          return res.status(429).json({ success: false, message: 'LinkedIn write actions are being paced', error: String(slot.reason ?? ''), gate: 'write_pacer' });
        }
      }
    }

    await linkedInOutreachService.sendMessage(accountId, leadLinkedIn, true, message.trim());

    // Record the engagement. The message is ALREADY sent at this point, so a failure here must not be
    // reported as a failed send: the user would retry and message the lead twice.
    try {
      const { emailEventsDb } = await import('../services/emailEventsDb');
      const emailDomain = `linkedin-${listId}`;
      const leadLinkedInKey = leadLinkedIn.toLowerCase();
      // eventId and timestamp are fixed BEFORE the retries: the write is a keyed put, so a retry overwrites the
      // same item instead of creating a second engagement.
      const engagementEvent = {
        eventId: `linkedin_sent_${Date.now()}_${leadId}`,
        emailDomain,
        leadEmail: leadLinkedInKey,
        eventType: 'linkedin.message.sent' as const,
        text: message.trim(),
        timestamp: new Date().toISOString(),
        senderId: accountId,
        messageProviderId: '',
      };
      const RETRY_DELAYS_MS = [150, 400];
      for (let attempt = 0; ; attempt++) {
        try {
          await emailEventsDb.addLinkedInMessageEvent(engagementEvent);
          break;
        } catch (writeErr) {
          if (attempt >= RETRY_DELAYS_MS.length) throw writeErr;
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
        }
      }
    } catch (recordErr) {
      console.error('LinkedIn message was sent but its engagement could not be recorded after retries (non-fatal):', recordErr);
      return res.json({ success: true, engagementRecorded: false });
    }

    return res.json({ success: true });
  } catch (error: any) {
    console.error('Error sending LinkedIn message:', error);
    if (error.message?.startsWith('Cannot send message:')) {
      return res.status(400).json({ message: error.message });
    }
    if (isLinkedInInfraError(error)) {
      return res.status(503).json({ message: LINKEDIN_UNAVAILABLE_MESSAGE, code: 'linkedin_unavailable' });
    }
    return res.status(500).json({ message: error.message || 'Failed to send LinkedIn message' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/send-linkedin-invite
 * @desc Send a LinkedIn connection invitation to a lead via Unipile, with an optional personalised note.
 *       Records linkedInInviteSentAt on the lead so the UI can show "invite sent" state.
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/send-linkedin-invite', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;
    const { message, accountId: requestedAccountId, on_note_quota: onNoteQuotaDecision } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canDestructiveCrmList(userId, list as any))) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    const leadLinkedIn = (lead.linkedin as string | undefined)?.trim();
    if (!leadLinkedIn) {
      return res.status(400).json({ message: 'Lead has no LinkedIn URL — add a LinkedIn profile URL first' });
    }

    // ENG-3401: the account-level outreach pause covers LinkedIn invitations to leads too (the caller's account and the list owner's).
    {
      const paused = await outreachPauseRefusal([userId, (list as any).userId]);
      if (paused) return res.status(paused.status).json({ message: paused.message, code: paused.code });
    }

    // ENG-2840: once the list's assigned account has lapsed, nothing quietly sends in its place.
    if (await isSendRefusedOnLapsedList(list as any, { kind: 'invite', accountId: requestedAccountId })) {
      return res.status(400).json(LIST_ACCOUNT_UNAVAILABLE);
    }

    const { linkedInOutreachService } = await import('../services/linkedInOutreachService');
    // Use the caller-specified account if provided, then the list-assigned account,
    // then the user's OWN connected account. Do NOT fall back to the site-wide shared
    // pool — an invite must be sent from a LinkedIn sender the user actually configured,
    // never silently from a shared account they never connected.
    const accountId = (requestedAccountId && typeof requestedAccountId === 'string')
      ? requestedAccountId
      : ((await resolveListLinkedInAccountId(list as any)) || await linkedInOutreachService.resolveUserOwnedAccountId(userId));
    if (!accountId) {
      return res.status(400).json({ message: 'No LinkedIn account connected. Connect LinkedIn outreach in Settings first.' });
    }
    // A client-supplied accountId is untrusted: it must be the caller's own account or one
    // shared with their org — the same check withdraw/accept-invitation already apply.
    if (requestedAccountId && typeof requestedAccountId === 'string') {
      const { resolveLinkedInAccountForWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
      if (!(await resolveLinkedInAccountForWrite(userId, accountId))) {
        return res.status(403).json({ message: LINKEDIN_ACCOUNT_NOT_YOURS_MESSAGE, code: 'linkedin_account_not_connected' });
      }
    }

    // ENG-1026: cross-check the live profile's identity against the lead before
    // sending the invite. Positive mismatch → 409, nothing sent.
    const { verifyLinkedInIdentityForSend } = await import('../services/linkedInIdentityCheck');
    const identity = await verifyLinkedInIdentityForSend({
      lead: lead as any,
      listId,
      leadId,
      profileUrl: leadLinkedIn,
      accountId,
    });
    if (!identity.allowed) {
      return res.status(409).json(identity.refusal);
    }

    // ENG-2529: hand CRM sends go through the same daily + hourly pacer as the agent tool and
    // drip worker. Paced after the identity check so a 409 never burns a daily slot.
    {
      const { resolveLinkedInAccountForWrite, paceLinkedInWrite } = await import('../services/agentMode/linkedInDailyVolumeGate');
      // Same split as paceDripLinkedInWrite: an owned/org-shared account gets the full gate; a
      // list-assigned/pool account with no owner record is still held to the hourly pacer.
      let pacedAccount = await resolveLinkedInAccountForWrite(userId, accountId);
      // The list-assigned account may belong to the list owner (an editor sending from a
      // shared list); resolve it under the owner so its daily invite cap still applies.
      const listOwnerId = (list as any).userId;
      if (!pacedAccount && accountId === (list as any).linkedInAccountId && listOwnerId && listOwnerId !== userId) {
        pacedAccount = await resolveLinkedInAccountForWrite(listOwnerId, accountId);
      }
      if (pacedAccount) {
        const paced = await paceLinkedInWrite('send-invite', pacedAccount, accountId);
        if (paced.refusal) {
          return res.status(429).json(paced.refusal);
        }
      } else {
        const { reserveWriteSlot } = await import('../services/linkedInWritePacer');
        const slot = await reserveWriteSlot(accountId);
        if (!slot.allowed) {
          return res.status(429).json({ success: false, message: 'LinkedIn write actions are being paced', error: String(slot.reason ?? ''), gate: 'write_pacer' });
        }
      }
    }

    const note = message && typeof message === 'string' && message.trim() ? message.trim() : undefined;
    // Premium accounts allow 300-char invites; free accounts 200. Resolve per-account.
    const inviteCharLimit = await linkedInOutreachService.getInviteCharLimitForAccount(userId, accountId);

    // Note-quota policy (ENG-213). By default we HOLD rather than silently drop a note
    // the customer deliberately wrote: if the monthly note quota is spent, the service
    // throws `noteQuotaExceeded` and we return a decision gate so the UI can ask
    // "send without note / cancel". The customer's answer comes back as
    // `on_note_quota: 'send_without_note'`, which authorizes the note-less send.
    const onNoteQuota: 'send_without_note' | 'skip' =
      onNoteQuotaDecision === 'send_without_note' ? 'send_without_note' : 'skip';

    let inviteResult: any;
    try {
      inviteResult = await linkedInOutreachService.sendInvitation(
        accountId, leadLinkedIn, true, note, inviteCharLimit, { onNoteQuota },
      );
    } catch (inviteErr: any) {
      if (inviteErr?.noteQuotaExceeded) {
        // Held — nothing was sent and the lead is NOT marked invited. Ask the customer.
        return res.json({
          success: false,
          noteQuotaExceeded: true,
          message: inviteErr.message || 'LinkedIn note quota reached — the personalized note could not be attached.',
        });
      }
      throw inviteErr;
    }
    // When the customer authorized a note-less send, the note was NOT delivered — don't
    // record it as sent, or the cache/UI would falsely imply the personalization went out.
    const noteDropped = !!(inviteResult && (inviteResult as any).note_dropped);

    const sentAt = new Date().toISOString();
    // Unipile's own id for this invitation — the stable identity the CRM mirror and
    // the pending-invite cache both key on, so a later re-mirror of the same still
    // pending invite is recognised rather than logged again.
    const sentInvitationId = (inviteResult && (inviteResult.invitation_id || inviteResult.id)) || '';
    // ENG-787: mirror the invite back into the CRM as a lead-level record — mark the
    // lead 'contacted', stamp linkedInInviteSentAt, and log a linkedin.invite.sent
    // engagement so contact volume is attributed and follow-up cadence can fire.
    // Best-effort: a CRM write must never fail an invite Unipile already accepted.
    try {
      const { mirrorLinkedInInviteToCrm } = await import('../services/linkedInInviteCrmMirror');
      await mirrorLinkedInInviteToCrm({
        userId,
        listId,
        leadId,
        linkedinUrl: leadLinkedIn,
        firstName: lead.firstName as string | undefined,
        lastName: lead.lastName as string | undefined,
        company: lead.company as string | undefined,
        title: lead.title as string | undefined,
        note: noteDropped ? undefined : note,
        accountId,
        invitationId: sentInvitationId,
        sentAt,
      });
    } catch (mirrorErr) {
      console.warn('Failed to mirror LinkedIn invite to CRM (non-fatal):', mirrorErr);
      // Fall back to at least stamping the timestamp so the UI still shows "invite sent".
      await crmDb.updateLead(listId, leadId, { linkedInInviteSentAt: sentAt }).catch(() => {});
    }

    // Record the pending invitation in the cache immediately so the UI shows
    // "Invitation pending" and suppresses re-inviting without waiting for the
    // ~10-min cron. The cron later reconciles (prunes once accepted/withdrawn).
    try {
      const { upsertSentInvitation } = await import('../services/unipileSentInvitationsDb');
      const { normalizeLinkedInUrl } = await import('../services/unipileConnectionsDb');
      const normalized = normalizeLinkedInUrl(leadLinkedIn);
      const publicId = normalized.replace(/\/$/, '').split('/in/')[1] || normalized;
      await upsertSentInvitation({
        accountId,
        invitedUserPublicId: publicId,
        publicProfileUrl: normalized,
        invitationId: sentInvitationId,
        invitedUserName: [lead.firstName, lead.lastName].filter(Boolean).join(' ') || '',
        invitationText: noteDropped ? '' : (note ?? ''),
        sentAt,
        syncedAt: sentAt,
      });
    } catch (cacheErr) {
      console.warn('Failed to cache sent invitation (non-fatal):', cacheErr);
    }

    return res.json({ success: true, linkedInInviteSentAt: sentAt, noteDropped });
  } catch (error: any) {
    console.error('Error sending LinkedIn invite:', error);
    // Same infrastructure handling as send-linkedin-message: an unreachable Unipile (credential
    // fetch, gateway/5xx, timeout) is a handled 503, never a 500 echoing an internal message.
    if (isLinkedInInfraError(error)) {
      return res.status(503).json({ message: LINKEDIN_UNAVAILABLE_MESSAGE, code: 'linkedin_unavailable' });
    }
    return res.status(500).json({ message: error.message || 'Failed to send LinkedIn invite' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/draft-invite-note
 * @desc Generate a LinkedIn connection invite note (≤300 chars) using Gemini.
 *       Does NOT require an email draft — drafts directly from lead profile + brand guidelines.
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/draft-invite-note', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canAccessCrmList(userId, list as any))) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    // Resolve the LinkedIn account that will send this invite (same precedence as
    // send-linkedin-invite) so the note is drafted to the right char limit: 300 for
    // Premium accounts, 200 for free. Falls back to 200 when no account resolves.
    const { linkedInOutreachService, LinkedInOutreachService } = await import('../services/linkedInOutreachService');
    const { accountId: requestedAccountId } = req.body || {};
    const inviteAccountId = (requestedAccountId && typeof requestedAccountId === 'string')
      ? requestedAccountId
      : ((await resolveListLinkedInAccountId(list as any).catch(() => null)) || await linkedInOutreachService.resolveUserOwnedAccountId(userId));
    const inviteCharLimit = inviteAccountId
      ? await linkedInOutreachService.getInviteCharLimitForAccount(userId, inviteAccountId)
      : 200;

    const { agentModeService } = await import('../services/agentModeService');

    // Sender brand context. readBrandGuidelines returns { exists, brandData,
    // formattedContent } — the old `.content` read was always undefined, so the
    // note never saw the sender's brand (ENG-2967).
    const senderBrand = brandMessagingContextFromGuidelines(await agentModeService.readBrandGuidelines(userId));

    const firstName = (lead as any).firstName || '';
    const lastName = (lead as any).lastName || '';
    const title = (lead as any).title || '';
    const company = (lead as any).company || '';
    const notes = (lead as any).notes || '';
    const leadName = [firstName, lastName].filter(Boolean).join(' ') || 'this person';

    const leadDesc = [leadName !== 'this person' ? leadName : null, title, company ? `at ${company}` : null].filter(Boolean).join(', ');
    const notesLine = notes ? `\nWhat we know about them: ${notes.slice(0, 300)}` : '';
    const senderContext = senderBrand ? `\nSender context (who is writing — do not pitch):\n${senderBrand}` : '';

    const prompt = `You are writing a LinkedIn connection request note. The goal is to get the recipient to accept.

Recipient: ${leadDesc}${notesLine}${senderContext}

Write a note that:
- Leads with something specific and genuine about THEIR work, role, or company — show you actually looked them up
- Explains briefly WHY you want to connect in a way that's relevant to them (shared space, complementary work, genuine curiosity)
- Sounds like one human writing to another — warm, direct, no corporate speak
- Is under ${inviteCharLimit} characters total (hard LinkedIn limit for this account)
- Opens with their first name naturally (e.g. "John, saw your work on..." or "Sarah —")
- Does NOT start with Hi or Hello
- Does NOT have a call to action or ask ("would love to chat", "let's connect")
- Does NOT use: synergy, opportunity, exciting, leverage, passionate, innovative, value-add
- No emojis

Bad example: "Your work in enterprise security is impressive. Would love to connect and explore potential synergies."
Good example: "Sarah, Island's browser-isolation approach is one of the smarter takes on shadow IT I've seen — solves the problem without blocking employees."

Reply with ONLY valid JSON, nothing else: {"content": "the note text"}`;

    const completion = await agentModeService.callLLM('gemini-3.5-flash', [
      { role: 'user', content: prompt },
    ], {
      temperature: 0.8,
      max_completion_tokens: 2048,
      usageContext: { userId, feature: 'invite_note_generate' },
      taskClass: 'content_generation',
    });

    const raw = completion.choices[0].message.content || '';
    let rawNote = '';
    // Strip markdown fences
    let cleaned = raw.replace(/```json\s*/g, '').replace(/\s*```/g, '').trim();
    // If truncated mid-JSON (ends with a quote but no closing brace), complete it
    if (cleaned.includes('"content"') && !cleaned.endsWith('}')) {
      if (!cleaned.endsWith('"')) cleaned += '"';
      cleaned += '}';
    }
    const braceStart = cleaned.indexOf('{');
    const braceEnd = cleaned.lastIndexOf('}');
    if (braceStart !== -1 && braceEnd > braceStart) {
      try {
        const parsed = JSON.parse(cleaned.slice(braceStart, braceEnd + 1));
        let val = String(parsed.content || '');
        // Gemini sometimes double-encodes: the value is itself JSON like {"content":"..."}
        if (val.startsWith('{') && val.includes('"content"')) {
          try { val = String(JSON.parse(val).content || val); } catch { /* keep val */ }
        }
        rawNote = val;
      } catch {
        // Still can't parse — extract the text between the first " and last "
        const firstQ = cleaned.indexOf('"', cleaned.indexOf('"content"') + 10);
        const lastQ = cleaned.lastIndexOf('"');
        if (firstQ !== -1 && lastQ > firstQ) {
          rawNote = cleaned.slice(firstQ + 1, lastQ).replace(/\\"/g, '"');
        }
      }
    }

    if (!rawNote) {
      return res.status(500).json({ message: 'Failed to generate invite note' });
    }

    // Layer 2: if the draft is over the limit, ask the model to rewrite it shorter (capped),
    // then Layer 3: hard-trim on a sentence/word boundary (surrogate-safe) as the guarantee —
    // the same trimInviteMessage() sendInvitation uses, so every invite-note path is consistent.
    if (rawNote.length > inviteCharLimit) {
      const { shortenInviteNoteToLimit } = await import('../services/inviteNoteShortener');
      rawNote = await shortenInviteNoteToLimit(undefined, rawNote, inviteCharLimit, 2, userId);
    }
    const content = LinkedInOutreachService.trimInviteMessage(rawNote, inviteCharLimit);

    if (!content) {
      return res.status(500).json({ message: 'Failed to generate invite note' });
    }

    return res.json({ success: true, content });
  } catch (error: any) {
    console.error('Error drafting invite note:', error);
    return res.status(500).json({ message: error.message || 'Failed to draft invite note' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/engagements
 * @desc Add a custom engagement event to a lead
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/engagements', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;
    const { eventType, eventData, createdAt } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!eventType || !createdAt) {
      return res.status(400).json({ message: 'eventType and createdAt are required' });
    }

    // Verify eventType starts with "custom."
    if (!eventType.startsWith('custom.')) {
      return res.status(400).json({ message: 'Event type must start with "custom."' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const engagement = {
      eventType,
      eventData: eventData || {},
      createdAt,
    };

    const updatedLead = await crmDb.addLeadEngagement(listId, leadId, engagement);
    try {
      await leadListAlertService.notifyLeadListOwnerIfConfigured(
        list,
        updatedLead,
        eventType,
        eventData,
        createdAt
      );
    } catch (alertError) {
      console.error('Failed to send lead list alert email:', alertError);
    }
    res.json({ success: true, lead: sanitizeLeadForResponse(updatedLead, userId) });
  } catch (error: any) {
    console.error('Error adding lead engagement:', error);
    res.status(500).json({ message: error.message || 'Failed to add lead engagement' });
  }
});

/**
 * @route PUT /api/crm/lists/:listId/leads/:leadId/engagements/:eventId
 * @desc Update a custom engagement event for a lead
 * @access Private
 */
router.put('/lists/:listId/leads/:leadId/engagements/:eventId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId, eventId } = req.params;
    const { eventType, eventData, createdAt } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!eventType || !createdAt) {
      return res.status(400).json({ message: 'eventType and createdAt are required' });
    }

    // Verify eventType starts with "custom."
    if (!eventType.startsWith('custom.')) {
      return res.status(400).json({ message: 'Event type must start with "custom."' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const engagement = {
      eventType,
      eventData: eventData || {},
      createdAt,
    };

    const updatedLead = await crmDb.updateLeadEngagement(listId, leadId, eventId, engagement);
    res.json({ success: true, lead: sanitizeLeadForResponse(updatedLead, userId) });
  } catch (error: any) {
    console.error('Error updating lead engagement:', error);
    res.status(500).json({ message: error.message || 'Failed to update lead engagement' });
  }
});

/**
 * @route DELETE /api/crm/lists/:listId/leads/:leadId/engagements/:eventId
 * @desc Delete a custom engagement event from a lead
 * @access Private
 */
router.delete('/lists/:listId/leads/:leadId/engagements/:eventId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId, eventId } = req.params;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const updatedLead = await crmDb.deleteLeadEngagement(listId, leadId, eventId);
    res.json({ success: true, lead: sanitizeLeadForResponse(updatedLead, userId) });
  } catch (error: any) {
    console.error('Error deleting lead engagement:', error);
    res.status(500).json({ message: error.message || 'Failed to delete lead engagement' });
  }
});

// The company mailing address (CAN-SPAM; services/mailingAddress.ts has the rules). Changes per user and session kind, as the outreach pause counts them.
const mailingAddressChangeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: true, legacyHeaders: false, validate: { keyGeneratorIpFallback: false },
  keyGenerator: (req: any) => `${String(req.user?.userId ?? 'anonymous')}:${req.isSelfCall === true ? 'agent' : req.delegateInfo?.isDelegated === true ? 'delegate' : 'ui'}`,
  message: { error: 'Too many changes. Try again in a few minutes.', code: 'rate_limited' },
});

const mailingAddressCaller = (req: AuthenticatedRequest) => ({
  userId: req.user!.userId,
  isSelfCall: req.isSelfCall === true,
  isDelegated: req.delegateInfo?.isDelegated === true,
  delegateViaStaffPortal: req.delegateInfo?.viaStaffPortal === true,
  delegateIsContractor: req.delegateInfo?.isContractor === true,
  restrictionProfile: req.restrictionProfile,
  isOutsideAgentCall: req.isOutsideAgentCall === true,
});

/** Who saved the address: the account's own user id, or the staff member's email when saved from the admin delegate session. */
const mailingAddressUpdatedBy = (req: AuthenticatedRequest): string =>
  req.delegateInfo?.isDelegated === true ? `staff:${req.delegateInfo.adminEmail} (${req.delegateInfo.adminUserId}) for ${req.user!.userId}` : req.user!.userId;

/**
 * @route GET /api/crm/mailing-address
 * @desc The account's company mailing address (org-wide in an org), where it is kept, and whether this caller may change it
 */
router.get('/mailing-address', async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  if (authReq.restrictionProfile) return res.status(403).json({ error: 'Not available in a shared session.', code: 'restricted' });
  try {
    const userId = authReq.user!.userId;
    const [address, scope] = await Promise.all([getMailingAddress(userId), mailingAddressScopeOf(userId)]);
    // Whether this caller may change it is a second question: when only that cannot be read, the address is still shown, not editable.
    let canEdit = false;
    let readOnlyReason: string | undefined;
    try {
      const allowance = await mailingAddressEditAllowance(mailingAddressCaller(authReq));
      canEdit = allowance.ok;
      if (!allowance.ok) readOnlyReason = allowance.message; // one line for the portal: why this session sees it read-only (delegate, org member)
    } catch (error) {
      console.warn('[mailing-address] could not tell whether the caller may edit:', (error as Error)?.name ?? 'Error');
      readOnlyReason = 'Could not check whether you can change it just now. Reload to try again.';
    }
    res.json({ address, scope: scope.kind, canEdit, ...(readOnlyReason ? { readOnlyReason } : {}) });
  } catch (error) {
    console.error('[mailing-address] read failed:', (error as Error)?.name ?? 'Error');
    res.status(503).json({ error: 'Could not read the company mailing address. Try again.', code: 'mailing_address_unavailable' });
  }
});

/**
 * @route PUT /api/crm/mailing-address
 * @desc Set ({ address: string }) or clear ({ address: null }) the company mailing address. A person in their own session only: a solo user, or an org
 *       owner or admin; or AgentWeb staff in the admin delegate session (marked staff_portal) for such an account. Never an agent (MCP, API key, Emma), a
 *       share-link visitor, a contractor or any other delegate session.
 */
router.put('/mailing-address', mailingAddressChangeLimiter, async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  if (authReq.restrictionProfile) return res.status(403).json({ error: 'Not available in a shared session.', code: 'restricted' });
  try {
    if (!req.body || typeof req.body !== 'object' || !('address' in req.body)) {
      return res.status(400).json({ error: 'Send { "address": "..." } to set the company mailing address, or { "address": null } to clear it.', code: 'invalid_mailing_address' });
    }
    const allowance = await mailingAddressEditAllowance(mailingAddressCaller(authReq));
    if (!allowance.ok) {
      console.warn('[mailing-address] change refused', JSON.stringify({ account: authReq.user!.userId, selfCall: authReq.isSelfCall === true, delegated: authReq.delegateInfo?.isDelegated === true, staffPortal: authReq.delegateInfo?.viaStaffPortal === true }));
      return res.status(allowance.status).json({ error: allowance.message, code: 'mailing_address_not_allowed' });
    }
    const checked = normalizeMailingAddress(req.body.address);
    if (!checked.ok) return res.status(400).json({ error: checked.error, code: 'invalid_mailing_address' });
    await setMailingAddress(allowance.scope, checked.value, mailingAddressUpdatedBy(authReq));
    if (authReq.delegateInfo?.isDelegated === true) {
      // A legally required field set by staff: keep a record that outlives the next save (updatedBy is overwritten then).
      recordAdminAudit({ actorUserId: authReq.delegateInfo.adminUserId, actorEmail: authReq.delegateInfo.adminEmail, action: checked.value === null ? 'mailing_address_clear' : 'mailing_address_set', targetUserId: authReq.user!.userId, scope: allowance.scope });
    }
    res.json({ address: checked.value, scope: allowance.scope.kind, canEdit: true });
  } catch (error) {
    console.error('[mailing-address] change failed:', (error as Error)?.name ?? 'Error');
    res.status(503).json({ error: 'Could not save the company mailing address. Try again.', code: 'mailing_address_unavailable' });
  }
});

/**
 * @route GET /api/crm/sender-emails
 * @desc Get CRM sender emails configuration for the authenticated user
 * @access Private
 */
router.get('/sender-emails', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Connected mailboxes the frontend can offer as sender options.
    // `connectedEmailAccounts` covers every mailbox provider; `connectedGmailAccounts`
    // is kept so the existing portal build keeps working until it migrates.
    let connectedEmailAccounts: Array<{ account_id: string; account_name: string; email: string; platform: string }> = [];
    try {
      const user = await userDb.getUserById(userId);
      connectedEmailAccounts = (user?.connected_accounts || [])
        .filter((a: any) => MAILBOX_PROVIDERS.includes(a.platform))
        .map((a: any) => ({
          account_id: a.account_id,
          account_name: a.account_name,
          email: a.config?.email || a.account_id,
          platform: a.platform,
        }));
    } catch (_) {
      // Non-fatal — proceed without connected accounts
    }
    const connectedGmailAccounts = connectedEmailAccounts
      .filter((a) => a.platform === 'gmail')
      .map(({ platform, ...rest }) => rest);

    const config = await loadSenderConfig(userId);

    // Emit both shapes: the legacy keys (senderType / gmailAccountId) so the
    // current portal keeps rendering, and the neutral ones the new UI reads.
    // Also attach today's send usage against each sender's effective cap
    // (ENG-265) so the settings UI can show "warming up" / "N/limit today"
    // without a second round trip.
    // ENG-3401: two entries for one mailbox share one counter, so both show the mailbox's real count.
    const { sendersForMailbox, mailboxCounterId } = await import('../services/directSendCap');
    const counterIdOf = (s: CrmSender): string => {
      const entries = isMailboxSender(s) ? sendersForMailbox(config.senders, s.connectedAccountId ?? s.email) : [];
      return entries.length > 0 ? mailboxCounterId(entries) : s.id;
    };
    const senders = await Promise.all(config.senders.map(async (s) => {
      const limit = effectiveDailyLimit(s);
      // A rejected usage read must not blank the whole sender list — none of the rest of this
      // response (senders, default sender, connected accounts) depends on usage counts. Same
      // defensive-fallback pattern already used for connected_accounts above and
      // resendService.getDomain in GET /email-domains.
      const usage = limit !== null
        ? await senderUsageTracker.getUsage(userId, counterIdOf(s)).catch((err: any) => {
            console.warn(`[crm] getUsage failed for sender ${s.id}:`, err?.message || err);
            return null;
          })
        : null;
      return {
        ...serializeSender(s),
        senderProvider: s.senderProvider,
        connectedAccountId: s.connectedAccountId,
        effectiveDailyLimit: limit,
        sentToday: usage?.sentCount ?? 0,
        // ENG-2868: false when usage is untracked (uncapped) or the read failed, so
        // callers can tell "unknown" from a real zero without changing sentToday's type.
        sentTodayKnown: usage != null,
      };
    }));

    res.json({
      senders,
      defaultSenderId: config.defaultSenderId,
      defaultLinkedInAccountId: config.defaultLinkedInAccountId,
      connectedEmailAccounts,
      connectedGmailAccounts,
    });
  } catch (error: any) {
    console.error('Error fetching CRM sender emails:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch CRM sender emails' });
  }
});

/**
 * @route POST /api/crm/sender-emails
 * @desc Save CRM sender emails configuration for the authenticated user
 * @access Private
 */
router.post('/sender-emails', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { senders, defaultSenderId, defaultLinkedInAccountId } = req.body;

    // Validate senders array
    if (!Array.isArray(senders)) {
      return res.status(400).json({ message: 'Senders must be an array' });
    }

    // Mailbox senders are validated against the user's connected accounts: the
    // provider sends as the authenticated mailbox, so a mismatched From would be
    // silently ignored on the wire. Reject it here, where we can say so.
    let userConnectedAccounts: any[] = [];
    try {
      const user = await userDb.getUserById(userId);
      userConnectedAccounts = user?.connected_accounts || [];
    } catch (_) {
      // Non-fatal — validateSender will reject mailbox senders if we can't confirm the account
    }

    // Grandfather in senders that are unchanged from what's already persisted.
    // The frontend always posts the FULL sender list on every save (not a diff),
    // so without this, one stale sender (e.g. a disconnected account left over
    // from before) would permanently block adding or editing ANY other sender —
    // a real dead end with no recovery path (ENG-266 friction, found in live
    // testing). Only senders that are new or genuinely modified get re-validated.
    const existingConfig = await loadSenderConfig(userId);
    const existingById = new Map(existingConfig.senders.map((s) => [s.id, s]));

    // Validate each sender
    for (const sender of senders) {
      if (!sender.email || !sender.fromName) {
        return res.status(400).json({ message: 'Each sender must have email and fromName' });
      }
      // Remove description if present (no longer supported)
      delete sender.description;
      if (!/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(sender.email)) {
        return res.status(400).json({ message: `Invalid email format: ${sender.email}` });
      }
      // Notes is optional, but if provided, it should be a string
      if (sender.notes !== undefined && typeof sender.notes !== 'string') {
        return res.status(400).json({ message: 'Notes must be a string if provided' });
      }

      const existing = sender.id ? existingById.get(sender.id) : undefined;
      const unchanged = existing && JSON.stringify(normalizeSender(sender)) === JSON.stringify(existing);
      if (unchanged) {
        continue;
      }

      const validation = validateSender(sender, userConnectedAccounts);
      if (!validation.ok) {
        return res.status(400).json({ message: validation.error });
      }
    }

    // Validate defaultSenderId if provided
    if (defaultSenderId !== null && defaultSenderId !== undefined) {
      const defaultSenderExists = senders.some((s: any, index: number) =>
        s.id === defaultSenderId || index.toString() === defaultSenderId
      );
      if (!defaultSenderExists && senders.length > 0) {
        return res.status(400).json({ message: 'defaultSenderId must reference an existing sender' });
      }
    }

    // Validate defaultLinkedInAccountId if provided
    if (defaultLinkedInAccountId !== null && defaultLinkedInAccountId !== undefined) {
      if (typeof defaultLinkedInAccountId !== 'string') {
        return res.status(400).json({ message: 'defaultLinkedInAccountId must be a string' });
      }
    }

    const settingName = senderSettingName(userId);
    const config: any = {
      senders: senders.map((s: any, index: number) =>
        serializeSender({
          id: s.id || index.toString(),
          email: s.email.trim(),
          fromName: s.fromName.trim(),
          notes: s.notes ? s.notes.trim() : undefined,
          senderProvider: s.senderProvider ?? s.senderType ?? 'resend',
          connectedAccountId: s.connectedAccountId ?? s.gmailAccountId,
          dailyLimit: typeof s.dailyLimit === 'number' ? s.dailyLimit : undefined,
          warmupStartedAt: typeof s.warmupStartedAt === 'string' ? s.warmupStartedAt : undefined,
        }),
      ),
      defaultSenderId: defaultSenderId || (senders.length > 0 ? senders[0].id || '0' : null),
      defaultLinkedInAccountId: defaultLinkedInAccountId || null
    };

    await settingsService.setSetting(
      settingName,
      JSON.stringify(config),
      'CRM sender emails configuration',
      authReq.user?.email || 'system'
    );

    res.json({ message: 'CRM sender emails saved successfully', ...config });
  } catch (error: any) {
    console.error('Error saving CRM sender emails:', error);
    res.status(500).json({ message: error.message || 'Failed to save CRM sender emails' });
  }
});

/**
 * @route POST /api/crm/email-domain
 * @desc Create (register) an email domain in Resend for the authenticated user
 * @access Private
 */
router.post('/email-domain', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { domain } = req.body;

    if (!domain || typeof domain !== 'string') {
      return res.status(400).json({ message: 'Domain is required' });
    }

    const normalizedDomain = domain.trim().toLowerCase();

    // Validate domain format
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(normalizedDomain)) {
      return res.status(400).json({ message: 'Invalid domain format' });
    }

    assertRegistrableDomain(normalizedDomain);

    const user = await userDb.getUserById(userId);
    const account = { userId, orgId: user?.orgId };
    // ENG-3401: the same "already registered" answer as POST /email-domains, whatever the case it was stored in.
    const alreadyOwned = getEffectiveDomains(user).find((d: SenderDomainEntry) => d.domain?.trim().toLowerCase() === normalizedDomain);
    if (alreadyOwned) {
      return res.status(409).json({ message: 'You have already registered this domain', domain: alreadyOwned });
    }

    // Check if another user already has this domain — fast-fail UX check only (eventually
    // consistent scan, TOCTOU-prone on its own); claimForRegistration() below is the actual
    // cross-user correctness guarantee (ENG-265: this legacy singular route previously bypassed
    // that protocol entirely, letting it race the plural route's own protection).
    // ENG-3401: when the holder row lets this account register it, the row decides, not other records.
    const usersWithDomain = await userDb.getUsersByEmailDomainAnyCase(normalizedDomain);
    const otherUserWithDomain = usersWithDomain.find(u => u.userId !== userId);
    if (otherUserWithDomain && !(await holderRowLetsRegister(normalizedDomain, account))) {
      return res.status(409).json({ message: 'This domain is already in use by another account' });
    }

    // ENG-3401: whether this account may register it is decided before the claim, so a refused request never blocks the rightful one.
    const plan = await planEmailDomainRegistration(normalizedDomain, account, ownedSendingDomains(user).has(normalizedDomain));
    plan.claimKept = await claimForRegistration(normalizedDomain, userId, account, plan);

    try {
      const domainDetails = await carryOutEmailDomainPlan(plan, normalizedDomain, account);
      if (!domainDetails) {
        await abandonEmailDomainRegistration(plan, normalizedDomain, userId);
        return res.status(500).json({ message: 'Failed to create domain in Resend' }); // ENG-3401: a write to the provider failed (a failed read answers 503 resend_unavailable)
      }

      // Save the resend domain ID and domain to the user record
      await userDb.updateUser(userId, {
        emailDomain: normalizedDomain,
        resendDomainId: domainDetails.id,
      });
      // ENG-3401: the domain it replaces is given up only once the account no longer names it.
      if (user) await letGoOfReplacedDomain(user as User, normalizedDomain);
      await confirmEmailDomainClaim(normalizedDomain, userId).catch((e) =>
        console.error(`CRITICAL: failed to confirm email domain claim for "${normalizedDomain}" (user ${userId}) after retries — claim may expire and be taken over:`, e));

      res.json(plan.kind === 'take'
        ? { message: 'Domain already registered in Resend', domain: domainDetails, alreadyExists: true }
        : { message: 'Domain created successfully. Add the DNS records below to verify.', domain: domainDetails });
    } catch (innerError) {
      // The claim succeeded but a later step didn't — release it so the domain isn't
      // permanently stuck unclaimable by anyone.
      await abandonEmailDomainRegistration(plan, normalizedDomain, userId);
      throw innerError;
    }
  } catch (error: any) {
    if (error instanceof EmailDomainRefusedError) return res.status(error.status).json({ code: error.code, message: error.message });
    console.error('Error creating email domain:', error instanceof Error ? error.message : error);
    res.status(500).json({ message: 'Failed to create email domain' }); // ENG-3401: a fixed message, never the error's own text
  }
});

/**
 * @route DELETE /api/crm/email-domain
 * @desc Reset (clear) the user's email domain so they can register a different one
 * @access Private
 */
router.delete('/email-domain', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const user = await userDb.getUserById(userId);
    if (!user?.resendDomainId && !user?.emailDomain) {
      return res.status(400).json({ message: 'No domain configured to reset' });
    }

    // Release the claim before clearing the user record (same reasoning and ordering as
    // DELETE /email-domains/:domainId) — this is a confirmed claim that never expires on its
    // own, so a domain deleted only through this legacy route would otherwise remain
    // permanently claimed, unregistrable through either endpoint, by no one. Idempotent (a
    // no-op if this domain predates the claim protocol and was never actually claimed) via the
    // conditional delete already inside releaseEmailDomainClaim.
    // ENG-3401: gives up the holder record when this account may, unless the domain stays on the account (also in emailDomains[]).
    if (user.emailDomain && !domainStaysOnAccount(user as User, user.emailDomain, { scalar: true })) {
      await letGoOfEmailDomain(user.emailDomain, user as User, { byPerson: true });
    }

    // Clear domain fields from user record (don't delete from Resend — may be shared or reused)
    await userDb.updateUser(userId, {
      emailDomain: '',
      resendDomainId: '',
    });

    res.json({ message: 'Email domain reset. You can now register a different domain.' });
  } catch (error: any) {
    console.error('Error resetting email domain:', error instanceof Error ? error.message : error);
    res.status(500).json({ message: 'Failed to reset email domain' });
  }
});

/**
 * @route POST /api/crm/email-domain/verify
 * @desc Trigger domain verification in Resend
 * @access Private
 */
router.post('/email-domain/verify', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const user = await userDb.getUserById(userId);
    if (!user?.resendDomainId) {
      return res.status(400).json({ message: 'No domain configured. Please add a domain first.' });
    }

    // Trigger verification
    await resendService.verifyDomain(user.resendDomainId);

    // Fetch updated domain status
    const domainDetails = await resendService.getDomain(user.resendDomainId);
    if (!domainDetails) {
      return res.status(500).json({ message: 'Failed to retrieve domain status after verification' });
    }

    res.json({
      message: domainDetails.status === 'verified'
        ? 'Domain verified successfully!'
        : 'Verification triggered. DNS records may take a few minutes to propagate.',
      domain: domainDetails,
    });
  } catch (error: any) {
    console.error('Error verifying email domain:', error);
    res.status(500).json({ message: error.message || 'Failed to verify email domain' });
  }
});

/**
 * @route GET /api/crm/email-domain/status
 * @desc Get email domain status and DNS records for the authenticated user
 * @access Private
 */
router.get('/email-domain/status', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const user = await userDb.getUserById(userId);

    if (!user?.resendDomainId) {
      return res.json({
        hasEmailDomain: !!user?.emailDomain,
        emailDomain: user?.emailDomain || null,
        resendDomainId: null,
        domainStatus: null,
        records: [],
      });
    }

    const domainDetails = await resendService.getDomain(user.resendDomainId);

    res.json({
      hasEmailDomain: true,
      emailDomain: user.emailDomain,
      resendDomainId: user.resendDomainId,
      domainStatus: domainDetails?.status || null,
      records: domainDetails?.records || [],
    });
  } catch (error: any) {
    console.error('Error fetching email domain status:', error);
    res.status(500).json({ message: error.message || 'Failed to fetch email domain status' });
  }
});

// ── Multi-domain endpoints (ENG-265) ──────────────────────────────────────
// The singular /email-domain* routes above stay as-is for backward
// compatibility during rollout. These plural routes operate on User.emailDomains[]
// instead of the single emailDomain/resendDomainId scalar fields.

type SenderDomainEntry = { id: string; domain: string; status: string; addedAt: string };

/**
 * A domain registered before ENG-265's multi-domain support only ever set the legacy scalar
 * fields (emailDomain/resendDomainId), never emailDomains[]. Surface that legacy domain in the
 * new plural endpoints too, via a synthesized entry — not a data migration — so an account that
 * registered before this PR shipped doesn't lose visibility into (and the ability to manage)
 * its existing domain just because it predates the array.
 */
function getEffectiveDomains(
  user: { emailDomain?: string; resendDomainId?: string; emailDomains?: SenderDomainEntry[] } | null | undefined,
): SenderDomainEntry[] {
  const domains = user?.emailDomains || [];
  if (
    user?.emailDomain &&
    user?.resendDomainId &&
    !domains.some((d) => d.id === user.resendDomainId || d.domain === user.emailDomain)
  ) {
    return [...domains, {
      id: user.resendDomainId,
      domain: user.emailDomain,
      status: 'unknown', // re-fetched live from Resend on every GET regardless of this placeholder
      addedAt: new Date(0).toISOString(), // registration predates this field — no real timestamp to recover
    }];
  }
  return domains;
}

/**
 * @route GET /api/crm/email-domains
 * @desc List every sending domain registered by the authenticated user, each enriched with live Resend status/records
 * @access Private
 */
router.get('/email-domains', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const user = await userDb.getUserById(userId);
    const domains: SenderDomainEntry[] = getEffectiveDomains(user);

    const enriched = await Promise.all(domains.map(async (d: SenderDomainEntry) => {
      // A transient failure on ONE domain's live-status lookup must not blank the whole list —
      // Promise.all rejects on the first rejection, and with up to MAX_EMAIL_DOMAINS_PER_ACCOUNT
      // (20) outbound Resend calls per page load, some transient failure is not unlikely. Fall
      // back to the last-known stored status for that one entry instead of failing the request.
      const details = await resendService.getDomain(d.id).catch((err: any) => {
        console.warn(`[crm] getDomain failed for ${d.domain}:`, err?.message || err);
        return null;
      });
      return {
        id: d.id,
        domain: d.domain,
        addedAt: d.addedAt,
        status: details?.status || d.status,
        records: details?.records || [],
      };
    }));

    res.json({ domains: enriched });
  } catch (error: any) {
    console.error('Error listing email domains:', error);
    res.status(500).json({ message: error.message || 'Failed to list email domains' });
  }
});

/**
 * @route POST /api/crm/email-domains
 * @desc Register an additional sending domain in Resend for the authenticated user
 * @access Private
 */
router.post('/email-domains', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { domain } = req.body;
    if (!domain || typeof domain !== 'string') {
      return res.status(400).json({ message: 'Domain is required' });
    }

    const normalizedDomain = domain.trim().toLowerCase();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(normalizedDomain)) {
      return res.status(400).json({ message: 'Invalid domain format' });
    }

    assertRegistrableDomain(normalizedDomain);

    const user = await userDb.getUserById(userId);
    // Real, stored array — this (not the effective one below) is what the CAS write further
    // down is based on and conditioned against; the synthesized legacy entry was never actually
    // persisted in emailDomains[], so including it in the expected-size check would make the
    // conditional write fail against the real (smaller) stored array on every attempt.
    const existingDomains: SenderDomainEntry[] = user?.emailDomains || [];
    // Includes a legacy scalar-field domain (if any) — cap/duplicate detection only, so it
    // counts toward the cap and can't be "re-registered" as a spurious duplicate.
    const effectiveDomains: SenderDomainEntry[] = getEffectiveDomains(user);

    const alreadyOwned = effectiveDomains.find((d: SenderDomainEntry) => d.domain?.trim().toLowerCase() === normalizedDomain);
    if (alreadyOwned) {
      return res.status(409).json({ message: 'You have already registered this domain', domain: alreadyOwned });
    }

    // GET /email-domains fans out one resendService.getDomain() call per entry — bound the
    // array so that stays a handful of requests, not an unbounded fan-out.
    const MAX_EMAIL_DOMAINS_PER_ACCOUNT = 20;
    if (effectiveDomains.length >= MAX_EMAIL_DOMAINS_PER_ACCOUNT) {
      return res.status(400).json({
        message: `You've reached the limit of ${MAX_EMAIL_DOMAINS_PER_ACCOUNT} sending domains per account. Remove one before adding another.`,
        code: 'EMAIL_DOMAIN_CAP_EXCEEDED',
      });
    }

    // Check if another user already has this domain (legacy scalar or emailDomains[]).
    // This is a fast-fail UX check only (eventually-consistent scan, TOCTOU-prone on its
    // own) — claimForRegistration() below is the actual cross-user correctness guarantee.
    // ENG-3401: when the holder row lets this account register it, the row decides, not other records.
    const account = { userId, orgId: user?.orgId };
    const usersWithDomain = await userDb.getUsersByEmailDomainAnyCase(normalizedDomain);
    const otherUserWithDomain = usersWithDomain.find(u => u.userId !== userId);
    if (otherUserWithDomain && !(await holderRowLetsRegister(normalizedDomain, account))) {
      return res.status(409).json({ message: 'This domain is already in use by another account' });
    }

    // ENG-3401: whether this account may register it is decided before the claim, so a refused request never blocks the rightful one.
    const plan = await planEmailDomainRegistration(normalizedDomain, account, ownedSendingDomains(user).has(normalizedDomain));

    // ENG-265: atomic global claim — makes cross-user "first writer wins" actually hold even
    // when two different users' requests race past the scan check above at the same time.
    plan.claimKept = await claimForRegistration(normalizedDomain, userId, account, plan);

    try {
      const alreadyExists = plan.kind === 'take';
      const domainResult = await carryOutEmailDomainPlan(plan, normalizedDomain, account);
      if (!domainResult) {
        await abandonEmailDomainRegistration(plan, normalizedDomain, userId);
        return res.status(500).json({ message: 'Failed to register domain in Resend' });
      }

      const newEntry = {
        id: domainResult.id,
        domain: normalizedDomain,
        status: domainResult.status,
        addedAt: new Date().toISOString(),
      };

      // emailDomains[] is read-modify-write. Guard against a lost update from a concurrent
      // request for the same user (double-click, two tabs) by conditioning the write on the
      // array being unchanged since we read it; on a race, re-read once and retry rather
      // than surfacing a spurious 500/409 for what's usually a double-click.
      let domainsToWrite: SenderDomainEntry[] = [...existingDomains, newEntry];
      let expectedSize = existingDomains.length;
      for (let attempt = 0; ; attempt++) {
        try {
          await userDb.updateUser(userId, {
            emailDomains: domainsToWrite,
            emailDomainList: domainsToWrite.map(d => d.domain),
          }, {
            condition: {
              expression: expectedSize === 0
                ? 'attribute_not_exists(#emailDomains) OR size(#emailDomains) = :expectedSize'
                : 'size(#emailDomains) = :expectedSize',
              names: { '#emailDomains': 'emailDomains' },
              values: { ':expectedSize': expectedSize },
            },
          });
          break;
        } catch (writeError: any) {
          if (writeError?.code !== 'ConditionalCheckFailedException' || attempt >= 1) {
            throw writeError;
          }
          const freshUser = await userDb.getUserById(userId);
          const freshDomains: SenderDomainEntry[] = freshUser?.emailDomains || [];
          if (freshDomains.some((d: SenderDomainEntry) => d.domain === normalizedDomain)) {
            // We already hold the claim, so this can only be our own retry/duplicate
            // submission, not another user — nothing to release, the entry is already there.
            await confirmEmailDomainClaim(normalizedDomain, userId).catch((e) => console.error(`Failed to confirm email domain claim for "${normalizedDomain}":`, e));
            return res.status(409).json({ message: 'You have already registered this domain' });
          }
          // Re-check the cap against the fresh count, not just the value read at the top of the
          // request — two requests can each start under the cap, race the write, and both retry
          // against a fresh array that's now one bigger, pushing the account over the limit.
          // Effective (not just stored) count, so a legacy scalar-field domain is still counted.
          if (getEffectiveDomains(freshUser).length >= MAX_EMAIL_DOMAINS_PER_ACCOUNT) {
            await abandonEmailDomainRegistration(plan, normalizedDomain, userId);
            return res.status(400).json({
              message: `You've reached the limit of ${MAX_EMAIL_DOMAINS_PER_ACCOUNT} sending domains per account. Remove one before adding another.`,
              code: 'EMAIL_DOMAIN_CAP_EXCEEDED',
            });
          }
          domainsToWrite = [...freshDomains, newEntry];
          expectedSize = freshDomains.length;
        }
      }

      // The emailDomains[] write landed — promote the claim to confirmed so the abandoned-claim
      // staleness window in claimEmailDomain no longer applies to it (a completed registration
      // must never expire and become takeable by another account). confirmEmailDomainClaim
      // retries transient failures itself; if it still throws here, the domain IS registered
      // and functional, so we log loudly (real signal for on-call, not routine noise) and still
      // return success rather than fail an otherwise-successful registration — the residual risk
      // is a claim that can be taken over by someone else 10 minutes from now despite this user
      // legitimately owning the domain, which needs a lease/fencing mechanism to close fully
      // and wasn't worth the added complexity for what the retry already makes a rare case.
      await confirmEmailDomainClaim(normalizedDomain, userId).catch((e) =>
        console.error(`CRITICAL: failed to confirm email domain claim for "${normalizedDomain}" (user ${userId}) after retries — claim may expire and be taken over:`, e));

      res.json({
        message: alreadyExists
          ? 'Domain already registered in Resend'
          : 'Domain created successfully. Add the DNS records below to verify.',
        domain: domainResult,
        alreadyExists,
      });
    } catch (innerError) {
      // The claim succeeded but a later step didn't — release it so the domain isn't
      // permanently stuck unclaimable by anyone. releaseEmailDomainClaim already treats a
      // superseded-claim conflict as a silent no-op internally, so anything that still throws
      // here is a genuine unexpected failure (not routine) and worth surfacing: an unreleased
      // claim after a failed registration leaves the domain unclaimable by anyone, including
      // the user who just failed to register it, until the 10-minute staleness window passes.
      await abandonEmailDomainRegistration(plan, normalizedDomain, userId);
      throw innerError;
    }
  } catch (error: any) {
    if (error instanceof EmailDomainRefusedError) return res.status(error.status).json({ code: error.code, message: error.message });
    console.error('Error creating email domain:', error instanceof Error ? error.message : error);
    res.status(500).json({ message: 'Failed to create email domain' }); // ENG-3401: a fixed message, never the error's own text
  }
});

/**
 * @route POST /api/crm/email-domains/:domainId/verify
 * @desc Trigger Resend verification for one of the user's registered domains
 * @access Private
 */
router.post('/email-domains/:domainId/verify', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { domainId } = req.params;
    const user = await userDb.getUserById(userId);
    const entry = getEffectiveDomains(user).find((d: SenderDomainEntry) => d.id === domainId);
    if (!entry) {
      return res.status(404).json({ message: 'Domain not found' });
    }

    await resendService.verifyDomain(entry.id);
    const domainDetails = await resendService.getDomain(entry.id);
    if (!domainDetails) {
      return res.status(500).json({ message: 'Failed to retrieve domain status after verification' });
    }

    res.json({
      message: domainDetails.status === 'verified'
        ? 'Domain verified successfully!'
        : 'Verification triggered. DNS records may take a few minutes to propagate.',
      domain: domainDetails,
    });
  } catch (error: any) {
    console.error('Error verifying email domain:', error);
    res.status(500).json({ message: error.message || 'Failed to verify email domain' });
  }
});

/**
 * @route DELETE /api/crm/email-domains/:domainId
 * @desc Remove one of the user's registered sending domains (does not delete from Resend — may be shared or reused)
 * @access Private
 */
router.delete('/email-domains/:domainId', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const { domainId } = req.params;
    const user = await userDb.getUserById(userId);
    const existingDomains: SenderDomainEntry[] = user?.emailDomains || [];
    const removedEntry = getEffectiveDomains(user).find((d: SenderDomainEntry) => d.id === domainId);
    if (!removedEntry) {
      return res.status(404).json({ message: 'Domain not found' });
    }

    // Release the claim BEFORE touching the user record, and let a genuine failure here
    // propagate as the normal 500 instead of being swallowed. This claim is confirmed, so it
    // never expires via claimEmailDomain's staleness window — a release failure silently
    // eaten after the user record already shows "removed" would leave the domain permanently
    // unclaimable by anyone, including this owner on retry. Releasing first is the safer
    // direction to fail in: the delete is conditioned on still owning the claim (idempotent —
    // ConditionalCheckFailedException is already treated as a no-op inside the service), so a
    // retry after a real failure here is always safe, whereas the reverse order risks a
    // permanent lockout with nothing to retry against.
    // ENG-3401: gives up the holder record when this account may, unless the domain stays on the account under another entry.
    const removesScalar = !existingDomains.some((d: SenderDomainEntry) => d.id === domainId);
    if (!domainStaysOnAccount(user as User, removedEntry.domain, removesScalar ? { scalar: true } : { entryId: domainId })) {
      await letGoOfEmailDomain(removedEntry.domain, { userId, orgId: user?.orgId, orgRole: user?.orgRole }, { byPerson: true });
    }

    // The removed entry can be a legacy scalar-field domain that was never actually persisted
    // in emailDomains[] — there's no array element to filter out. Clear the scalar fields
    // directly instead (same as the singular DELETE /email-domain route).
    if (!existingDomains.some((d: SenderDomainEntry) => d.id === domainId)) {
      await userDb.updateUser(userId, { emailDomain: '', resendDomainId: '' });
      return res.json({ message: 'Domain removed.' });
    }

    // ENG-265: same lost-update guard as POST /email-domains — condition the write on the
    // array being unchanged since we read it, and retry once on a race.
    let domainsToWrite = existingDomains.filter((d: SenderDomainEntry) => d.id !== domainId);
    let expectedSize = existingDomains.length;
    for (let attempt = 0; ; attempt++) {
      try {
        await userDb.updateUser(userId, {
          emailDomains: domainsToWrite,
          emailDomainList: domainsToWrite.map((d: SenderDomainEntry) => d.domain),
        }, {
          condition: {
            expression: 'size(#emailDomains) = :expectedSize',
            names: { '#emailDomains': 'emailDomains' },
            values: { ':expectedSize': expectedSize },
          },
        });
        break;
      } catch (writeError: any) {
        if (writeError?.code !== 'ConditionalCheckFailedException' || attempt >= 1) {
          throw writeError;
        }
        const freshUser = await userDb.getUserById(userId);
        const freshDomains: SenderDomainEntry[] = freshUser?.emailDomains || [];
        if (!freshDomains.some((d: SenderDomainEntry) => d.id === domainId)) {
          // Already removed by the racing request — nothing left to do.
          return res.json({ message: 'Domain removed.' });
        }
        domainsToWrite = freshDomains.filter((d: SenderDomainEntry) => d.id !== domainId);
        expectedSize = freshDomains.length;
      }
    }

    res.json({ message: 'Domain removed.' });
  } catch (error: any) {
    console.error('Error removing email domain:', error instanceof Error ? error.message : error);
    res.status(500).json({ message: 'Failed to remove email domain' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/send-email
 * @desc Send email draft to a lead using Resend
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/send-email', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;
    const { senderId, senderEmail, senderName, subject, htmlContent, textContent } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Validate required fields - need either htmlContent or textContent
    if (!senderEmail || !senderName || !subject || (!htmlContent && !textContent)) {
      return res.status(400).json({ message: 'Missing required fields: senderEmail, senderName, subject, and either htmlContent or textContent' });
    }

    // Get the lead to get the recipient email
    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    if (!lead.email) {
      return res.status(400).json({ message: 'Lead does not have an email address' });
    }

    // Verify the lead belongs to the user's list
    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // ENG-673: a contact marked do-not-contact (unsubscribed, bounced, opted out, or reported by Smartlead) is never emailed from AgentWeb. No override.
    if (isDoNotContact(lead)) {
      return res.status(409).json({ code: 'do_not_contact', message: `Not sent: this contact is marked do-not-contact (${getDoNotContactReason(lead) ?? 'do-not-contact'}). Change their status first if that is wrong.` });
    }

    // ENG-673: this contact is being emailed through the customer's Smartlead campaign. A person sending ONE email by hand may still want to, so
    // this is a confirmation (the portal asks), not a block; bulk and automated sends skip such leads outright.
    if (isPushedToSmartlead(lead) && req.body?.confirmPushedToSmartlead !== true) {
      return res.status(409).json({
        code: 'pushed_to_smartlead',
        message: "This contact is being emailed through your Smartlead campaign, so nothing was sent from AgentWeb (they would get email from two places). To send anyway, confirm it in the lead panel.",
      });
    }
    // The same for a contact in a Lemlist campaign, with its own confirmation.
    if (isPushedToLemlist(lead) && req.body?.confirmPushedToLemlist !== true) {
      return res.status(409).json({
        code: 'pushed_to_lemlist',
        message: "This contact is in a Lemlist campaign, so nothing was sent from AgentWeb (they would get email from two places). To send anyway, confirm it in the lead panel.",
      });
    }

    // ENG-3401: nor to an address that is do-not-contact on another lead of ours, or that email validation found undeliverable. (This is a person pressing
    // Send on one lead, so an address nobody has validated yet is left to them: see crmSendGuard.)
    const recipientRefusal = (await doNotContactRefusal([userId, list.userId], lead.email)) ?? (await undeliverableRefusal([userId, list.userId], lead.email, lead));
    if (recipientRefusal) return res.status(recipientRefusal.status).json({ code: recipientRefusal.code, message: recipientRefusal.message });

    // ENG-266 Part 3: route through the sender's real provider. If senderId/senderEmail
    // don't resolve to a configured sender (an older client, or an ad-hoc address), the
    // raw fields are used as a resend sender. ENG-3401: an ad-hoc sender address must
    // belong to the account; resolveSenderForRouteSend refuses it otherwise.
    const senderChoice = await resolveSenderForRouteSend(userId, senderId, senderEmail, senderName);
    if (!senderChoice.sender) return sendSenderRefusal(res, senderChoice.refusal);
    const sender: CrmSender = senderChoice.sender;

    // CAN-SPAM: this lead's signed unsubscribe link (with List-Unsubscribe headers) and the company mailing address, on both parts. A person pressing Send
    // on one lead is never refused for lack of an address (the answer says it is missing); a link that cannot be prepared sends nothing.
    let footer: { html?: string; text?: string; headers?: Record<string, string> };
    let mailingAddress: string | null = null;
    try {
      mailingAddress = await getMailingAddressOrNull(userId);
      footer = await outreachFooterForLead({ userIds: [userId, list.userId], to: lead.email, lead: { listId, leadId, email: lead.email }, html: htmlContent || undefined, text: textContent || undefined, mailingAddress });
    } catch (e) {
      console.error('[send-email] unsubscribe link could not be prepared, not sending:', e instanceof Error ? e.name : 'UnknownError');
      return res.status(503).json({ code: 'unsubscribe_unavailable', message: 'The unsubscribe link for this lead could not be prepared, so nothing was sent. Try again shortly.' });
    }

    let sendResult;
    try {
      sendResult = await sendAsSender(userId, sender, {
        to: lead.email,
        subject,
        html: footer.html,
        text: footer.text,
        ...(footer.headers ? { headers: footer.headers } : {}),
      });
    } catch (error: any) {
      if (error instanceof OutreachPausedError) return res.status(error.unverified ? 503 : 423).json({ message: error.message, code: error.unverified ? 'outreach_pause_unverified' : 'outreach_paused' });
      console.error('Error sending email:', error);
      return res.status(500).json({ message: error.message || 'Failed to send email' });
    }

    // Remove the email draft after successfully sending. A lead that was waiting in
    // Pending Review has now been contacted, so move it out of the review queue —
    // otherwise a manual send from the lead panel leaves it stuck there.
    const postSendUpdates: Record<string, unknown> = { emailDraft: null };
    const nextStatus = statusAfterReviewedSend(lead.status, list.statusConfig, list.listType);
    if (nextStatus) postSendUpdates.status = nextStatus;
    await crmDb.updateLead(listId, leadId, postSendUpdates);

    res.json({
      message: 'Email sent successfully',
      emailId: sendResult.messageId,
      ...(mailingAddress ? {} : { mailingAddressMissing: true, note: MAILING_ADDRESS_MISSING_NOTE }),
    });
  } catch (error: any) {
    console.error('Error sending email:', error);
    res.status(500).json({ message: error.message || 'Failed to send email' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/leads/:leadId/reply-email
 * @desc Reply to an email.received event using Resend
 * @access Private
 */
router.post('/lists/:listId/leads/:leadId/reply-email', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId, leadId } = req.params;
    const { senderId, senderEmail, senderName, subject, htmlContent, messageId } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    // Validate required fields
    if (!senderEmail || !senderName || !subject || !htmlContent || !messageId) {
      return res.status(400).json({ message: 'Missing required fields: senderEmail, senderName, subject, htmlContent, messageId' });
    }

    // Get the lead to get the recipient email
    const lead = await crmDb.getLeadById(listId, leadId);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    if (!lead.email) {
      return res.status(400).json({ message: 'Lead does not have an email address' });
    }

    // Verify the lead belongs to the user's list
    const list = await crmDb.getLeadListById(listId);
    if (!list || !(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // ENG-673: a contact marked do-not-contact (unsubscribed, bounced, opted out, or reported by Smartlead) is never emailed from AgentWeb. No override.
    if (isDoNotContact(lead)) {
      return res.status(409).json({ code: 'do_not_contact', message: `Not sent: this contact is marked do-not-contact (${getDoNotContactReason(lead) ?? 'do-not-contact'}). Change their status first if that is wrong.` });
    }

    // ENG-3401: the same address checks as send-email. A validation result saying "undeliverable" does not stop an answer to an email this address really sent us.
    let recipientRefusal = await doNotContactRefusal([userId, list.userId], lead.email);
    if (!recipientRefusal) {
      recipientRefusal = await undeliverableRefusal([userId, list.userId], lead.email, lead);
      if (recipientRefusal?.code === 'undeliverable' && (await isReplyToReceivedEmail([userId, list.userId], lead.email, messageId, senderEmail))) recipientRefusal = null;
    }
    if (recipientRefusal) return res.status(recipientRefusal.status).json({ code: recipientRefusal.code, message: recipientRefusal.message });

    // ENG-266 Part 3: route through the sender's real provider, same fallback (and ENG-3401 check) as send-email.
    // messageId here is best-effort (see sendAsSender's replyToMessageId docs) — it only
    // "worked" as an RFC In-Reply-To before because every send was hardcoded to Resend.
    const senderChoice = await resolveSenderForRouteSend(userId, senderId, senderEmail, senderName);
    if (!senderChoice.sender) return sendSenderRefusal(res, senderChoice.refusal);
    const sender: CrmSender = senderChoice.sender;

    let sendResult;
    try {
      sendResult = await sendAsSender(userId, sender, {
        to: lead.email,
        subject,
        html: htmlContent,
        replyToMessageId: messageId,
      });
    } catch (error: any) {
      if (error instanceof OutreachPausedError) return res.status(error.unverified ? 503 : 423).json({ message: error.message, code: error.unverified ? 'outreach_pause_unverified' : 'outreach_paused' });
      console.error('Error sending reply email:', error);
      return res.status(500).json({ message: error.message || 'Failed to send reply email' });
    }

    res.json({
      message: 'Reply email sent successfully',
      emailId: sendResult.messageId
    });
  } catch (error: any) {
    console.error('Error sending reply email:', error);
    res.status(500).json({ message: error.message || 'Failed to send reply email' });
  }
});

/**
 * @route PUT /api/crm/lists/:listId/public-access
 * @desc Enable or disable public access for a lead list
 * @access Private
 */
router.put('/lists/:listId/public-access', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { enabled } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ message: 'enabled must be a boolean' });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const updatedList = await crmDb.updateLeadList(listId, {
      publicAccessEnabled: enabled
    });

    if (!updatedList) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    res.json({
      success: true,
      publicAccessEnabled: updatedList.publicAccessEnabled,
      message: `Public access ${enabled ? 'enabled' : 'disabled'} successfully`
    });
  } catch (error: any) {
    console.error('Error updating public access:', error);
    res.status(500).json({ message: error.message || 'Failed to update public access' });
  }
});

/**
 * @route PUT /api/crm/lists/:listId/auto-draft
 * @desc Enable or disable auto draft for API-forwarded leads on a lead list
 * @access Private
 */
router.put('/lists/:listId/auto-draft', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { enabled, instruction, autoSendEnabled } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ message: 'enabled must be a boolean' });
    }

    if (instruction !== undefined && typeof instruction !== 'string') {
      return res.status(400).json({ message: 'instruction must be a string' });
    }

    if (autoSendEnabled !== undefined && typeof autoSendEnabled !== 'boolean') {
      return res.status(400).json({ message: 'autoSendEnabled must be a boolean' });
    }

    const normalizedInstruction = typeof instruction === 'string' ? instruction.trim() : undefined;
    if (normalizedInstruction !== undefined && normalizedInstruction.length > 2000) {
      return res.status(400).json({ message: 'instruction must be 2000 characters or fewer' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const updatedList = await crmDb.updateLeadList(listId, {
      autoDraftEnabled: enabled,
      ...(normalizedInstruction !== undefined ? { autoDraftInstruction: normalizedInstruction } : {}),
      ...(autoSendEnabled !== undefined ? { autoSendEnabled } : {})
    });

    if (!updatedList) {
      return res.status(404).json({ message: 'Lead list not found' });
    }

    res.json({
      success: true,
      autoDraftEnabled: updatedList.autoDraftEnabled === true,
      autoDraftInstruction: typeof updatedList.autoDraftInstruction === 'string' ? updatedList.autoDraftInstruction : '',
      autoSendEnabled: updatedList.autoSendEnabled === true,
      message: `Auto draft ${enabled ? 'enabled' : 'disabled'} successfully`
    });
  } catch (error: any) {
    console.error('Error updating auto draft:', error);
    res.status(500).json({ message: error.message || 'Failed to update auto draft' });
  }
});

/**
 * @route POST /api/crm/sync-subscribers
 * @desc Sync task subscribers to a CRM lead list
 * @access Private
 */
router.post('/sync-subscribers', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { taskId } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!taskId) {
      return res.status(400).json({ message: 'taskId is required' });
    }

    // Get the task to get the task name
    const task = await taskDb.getTaskById(taskId);
    if (!task) {
      return res.status(404).json({ message: 'Task not found' });
    }

    // Verify task ownership
    if (task.userId !== userId) {
      return res.status(403).json({ message: 'Access denied' });
    }

    // Get all subscribers for the task (including unsubscribed) so we can update the subscribed field
    const subscribers = await subscriberDb.getAllTaskSubscribers(taskId);
    
    if (!subscribers || subscribers.length === 0) {
      return res.status(400).json({ message: 'No subscribers to sync' });
    }

    // Find or create lead list named "<task_name> Subscribers"
    const listName = `${task.name} Subscribers`;
    let leadList = null;

    // Get all lead lists for the user
    const allLists = await crmDb.getLeadListsByUserId(userId);
    leadList = allLists.find((list: any) => list.name === listName);

    // Create the list if it doesn't exist
    if (!leadList) {
      leadList = await crmDb.createLeadList(
        userId,
        listName,
        `Subscribers synced from task: ${task.name}`
      );
    }

    // Convert subscribers to leads format (subscribers is guaranteed to be defined and non-empty here)
    const leads = (subscribers || []).map((subscriber: any) => {
      const lead: any = {
        email: subscriber.email || '',
        firstName: subscriber.firstName || '',
        lastName: subscriber.lastName || '',
        phone: subscriber.phone || '',
        company: subscriber.company || '',
        title: subscriber.title || '',
        notes: subscriber.notes || '',
        linkedin: subscriber.linkedin || '',
      };

      // Add custom fields - treat all customFields as custom fields
      const customFields: Record<string, any> = {};
      
      // Add subscribed field (yes/no) based on unsubscribed status
      customFields.subscribed = subscriber.unsubscribed ? 'no' : 'yes';
      
      if (subscriber.customFields && typeof subscriber.customFields === 'object') {
        Object.assign(customFields, subscriber.customFields);
      }
      if (Object.keys(customFields).length > 0) {
        lead.customFields = customFields;
      }

      return lead;
    });

    // Batch create/merge leads (always force update)
    const results = await crmDb.batchCreateLeads(leadList.listId, leads, { origin: 'integration' });

    const syncAnonymizedSkipped = results.anonymizedSkipped || 0;
    res.json({
      success: true,
      listId: leadList.listId,
      listName: leadList.name,
      successCount: results.successCount,
      newCount: results.newCount,
      mergedCount: results.mergedCount,
      errorCount: results.errorCount,
      anonymizedSkipped: syncAnonymizedSkipped,
      errors: results.errors,
      message: `Synced ${results.successCount} subscriber(s) to lead list "${listName}"${results.errorCount > 0 ? `, ${results.errorCount} error(s)` : ''}`
        + (syncAnonymizedSkipped > 0 ? `, ${syncAnonymizedSkipped} anonymized LinkedIn placeholder(s) skipped` : ''),
    });
  } catch (error: any) {
    console.error('Error syncing subscribers to CRM:', error);
    res.status(500).json({ message: error.message || 'Failed to sync subscribers to CRM' });
  }
});

// ============================================================
// Group Email Endpoints
// ============================================================

/**
 * Helper: fetch all leads in a list (paginated)
 */
const fetchAllLeadsForGroupEmail = async (listId: string): Promise<any[]> => {
  let lastKey: any = undefined;
  const items: any[] = [];
  do {
    const result = await crmDb.getLeadsByListId(listId, 200, lastKey);
    items.push(...result.items);
    lastKey = result.lastEvaluatedKey;
  } while (lastKey);
  return items;
};

/** The address a group email counts as one person (ENG-3551): two leads with it get one email. */
const groupEmailAddress = (lead: any): string => String(lead.email ?? '').trim().toLowerCase();

/** One lead per address: the first that passes `prefer`, else the first. */
const oneLeadPerAddress = (leads: any[], prefer: (lead: any) => boolean = () => true): any[] => {
  const chosen = new Map<string, any>();
  for (const lead of leads) {
    const have = chosen.get(groupEmailAddress(lead));
    if (!have || (!prefer(have) && prefer(lead))) chosen.set(groupEmailAddress(lead), lead);
  }
  return [...chosen.values()];
};

/**
 * An unfinished email from before ENG-3551 says who is still owed, not who got it. It can have reached everyone else who was on the list then and has
 * what the email needs.
 */
const addOldRecipients = (open: PendingGroupEmail[], listId: string, listLeads: any[], contentHash: string): void => {
  for (const p of open) {
    if (p.kind !== 'legacy' || p.batch.totalOriginal === p.batch.skippedLeadIds.length) continue; // the same number: nobody was emailed yet
    const owed = new Set(p.batch.skippedLeadIds);
    const variables = extractVariables((p.batch.subject || '') + (p.batch.htmlContent || ''));
    const others = listLeads.filter((l: any) => l.email && !owed.has(l.leadId) && !(l.createdAt > p.batch.createdAt) && variables.every((v) => leadHasVariable(l, v)));
    rememberOldRecipients(p, contentHash, others.map((l: any) => groupEmailAddressKey(listId, l.email)));
  }
};

/**
 * @route POST /api/crm/lists/:listId/group-email/preview
 * @desc Get recipient counts before sending a group email
 */
router.post('/lists/:listId/group-email/preview', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { leadIds, excludeUnvalidated } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    let leads = await fetchAllLeadsForGroupEmail(listId);

    // Filter by leadIds if provided
    if (Array.isArray(leadIds) && leadIds.length > 0) {
      const idSet = new Set(leadIds);
      leads = leads.filter((l: any) => idSet.has(l.leadId));
    }

    const totalLeads = leads.length;
    const doNotContactCount = leads.filter((l: any) => isDoNotContact(l)).length;
    const noEmailCount = leads.filter((l: any) => !l.email).length;
    // Email-deliverability buckets — surfaces risky/undeliverable in the UI so
    // the user can decide before sending. Undeliverable is blocked by default
    // in the send endpoint; user can override per-address.
    const validationStatus = (l: any): string | undefined => emailTrust(l); // a result for another address (the lead was edited) is not this one's
    const undeliverableLeadsList = leads.filter((l: any) => l.email && validationStatus(l) === 'undeliverable');
    const riskyLeadsList = leads.filter((l: any) => l.email && validationStatus(l) === 'risky');
    const undeliverableCount = undeliverableLeadsList.length;
    const riskyCount = riskyLeadsList.length;
    // ENG-1194: catches malformed addresses and provider-disallowed test domains
    // (e.g. example.com) that the async email_validation enrichment never covers
    // — leads it hasn't run against still had a blank status, so they slipped
    // through as "eligible" and failed with a 422 at send time.
    const invalidLeadsList = leads.filter((l: any) => l.email && !isEligibleGroupEmailRecipient(l.email));
    const invalidCount = invalidLeadsList.length;
    // Eligibility = has email && not DNC && not undeliverable && not
    // malformed/test-domain. Single boolean filter (not arithmetic
    // subtraction) so overlapping categories don't produce negative counts.
    // ENG-673: a lead pushed to a customer's Smartlead campaign is emailed from there, so AgentWeb's own group email leaves it out (send, preview
    // and prepare all apply the same rule, or the preview would promise recipients the send does not make).
    const smartlead = leads.filter((l: any) => l.email && !isDoNotContact(l) && isPushedToSmartlead(l)).length;
    // Lemlist the same way; a lead in both is counted under Smartlead only, as the send does.
    const lemlist = leads.filter((l: any) => l.email && !isDoNotContact(l) && !isPushedToSmartlead(l) && isPushedToLemlist(l)).length;
    // ENG-3401: people who replied to the customer's outreach are left out like do-not-contact (the send does the same), and counted.
    let stopped: Awaited<ReturnType<typeof stoppedAmong>>;
    try {
      stopped = await stoppedAmong([userId, list.userId], leads.filter((l: any) => l.email && !isDoNotContact(l)).map((l: any) => l.email));
    } catch (err) {
      console.error('[crm] group email preview: could not check who replied to earlier outreach:', (err as Error)?.name);
      return res.status(503).json({ code: 'replied_unverified', message: REPLIED_UNVERIFIED_PREVIEW });
    }
    const repliedCount = leads.filter((l: any) => l.email && !isDoNotContact(l) && isStoppedLead(stopped, l)).length;
    const sendable = leads.filter((l: any) =>
      l.email && !isDoNotContact(l) && !isStoppedLead(stopped, l) && !isPushedToSmartlead(l) && !isPushedToLemlist(l) && validationStatus(l) !== 'undeliverable' && isEligibleGroupEmailRecipient(l.email),
    );
    // ENG-2996: mirrors the send's opt-in excludeUnvalidated filter.
    const recipients = excludeUnvalidated === true ? sendable.filter(isValidatedDeliverable) : sendable;
    const unvalidatedCount = sendable.length - recipients.length;
    const eligibleLeads = oneLeadPerAddress(recipients).length;

    // Return small samples (first 50) of email lists so the UI modals can show
    // exactly which addresses fall in each bucket. Cap at 50 to keep payload tight.
    const undeliverableEmails = undeliverableLeadsList.slice(0, 50).map((l: any) => l.email);
    const riskyEmails = riskyLeadsList.slice(0, 50).map((l: any) => l.email);
    const invalidEmails = invalidLeadsList.slice(0, 50).map((l: any) => l.email);

    return res.json({
      totalLeads,
      eligibleLeads,
      unsubscribedCount: doNotContactCount,
      doNotContactCount,
      /** Left out because they are being emailed through the customer's Smartlead campaign (ENG-673). */
      smartleadCount: smartlead,
      /** Left out because they are in one of the customer's Lemlist campaigns. */
      lemlistCount: lemlist,
      /** Left out because they replied to one of the customer's outreach emails (ENG-3401). */
      repliedCount,
      /** Left out because another lead with the same address gets the email. */
      duplicateCount: recipients.length - eligibleLeads,
      noEmailCount,
      undeliverableCount,
      riskyCount,
      invalidCount,
      ...(excludeUnvalidated === true ? { unvalidatedCount } : {}),
      undeliverableEmails,
      riskyEmails,
      invalidEmails,
    });
  } catch (error) {
    console.error('Error previewing group email:', error);
    return res.status(500).json({ message: 'Failed to preview group email' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/group-email/prepare
 * @desc Check readiness of leads for sending — validates variable coverage
 */
router.post('/lists/:listId/group-email/prepare', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { subject, htmlContent, leadIds } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!subject && !htmlContent) {
      return res.status(400).json({ message: 'subject or htmlContent is required' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // Extract all variables from subject + htmlContent
    const allTemplate = (subject || '') + (htmlContent || '');
    const variables = extractVariables(allTemplate);

    let leads = await fetchAllLeadsForGroupEmail(listId);

    // Filter by leadIds if provided, as preview and send do
    if (Array.isArray(leadIds) && leadIds.length > 0) {
      const idSet = new Set(leadIds);
      leads = leads.filter((l: any) => idSet.has(l.leadId));
    }

    // Only consider eligible leads (have email, not do-not-contact/unsubscribed, valid syntax/domain)
    let stopped: Awaited<ReturnType<typeof stoppedAmong>>; // ENG-3401, as the send
    try {
      stopped = await stoppedAmong([userId, list.userId], leads.filter((l: any) => l.email && !isDoNotContact(l)).map((l: any) => l.email));
    } catch (err) {
      console.error('[crm] group email prepare: could not check who replied to earlier outreach:', (err as Error)?.name);
      return res.status(503).json({ code: 'replied_unverified', message: REPLIED_UNVERIFIED_PREVIEW });
    }
    const mayBeEmailed = leads.filter(
      (l: any) => l.email && !isDoNotContact(l) && !isStoppedLead(stopped, l) && !isPushedToSmartlead(l) && !isPushedToLemlist(l) && isEligibleGroupEmailRecipient(l.email),
    );
    // As the send: one lead per address, one that has every variable when there is one.
    const eligibleLeads = oneLeadPerAddress(mayBeEmailed, (l) => variables.every((v) => leadHasVariable(l, v)));
    const eligibleCount = eligibleLeads.length;
    const duplicateCount = mayBeEmailed.length - eligibleCount;

    // Auto-fix dark mode: inject color-scheme opt-out before format check so
    // the warning doesn't fire for issues we've already resolved.
    const processedHtml = injectColorSchemeMeta(htmlContent || '');
    const formatWarnings = checkEmailFormat(processedHtml);

    if (variables.length === 0) {
      // No variables used — all eligible leads are ready
      return res.json({
        eligibleCount,
        readyCount: eligibleCount,
        notReadyCount: 0,
        duplicateCount,
        variables: [],
        variableCoverage: {},
        formatWarnings,
      });
    }

    // Check each eligible lead for variable coverage
    const variableCoverage: Record<string, { present: number; missing: number }> = {};
    for (const v of variables) {
      variableCoverage[v] = { present: 0, missing: 0 };
    }

    let readyCount = 0;
    for (const lead of eligibleLeads) {
      let allPresent = true;
      for (const v of variables) {
        if (leadHasVariable(lead, v)) {
          variableCoverage[v].present++;
        } else {
          variableCoverage[v].missing++;
          allPresent = false;
        }
      }
      if (allPresent) readyCount++;
    }

    return res.json({
      eligibleCount,
      readyCount,
      notReadyCount: eligibleCount - readyCount,
      duplicateCount,
      variables,
      variableCoverage,
      formatWarnings,
    });
  } catch (error) {
    console.error('Error preparing group email:', error);
    return res.status(500).json({ message: 'Failed to prepare group email' });
  }
});

// ENG-3076: builds one recipient's group email (variables, signed unsubscribe link + footer,
// RFC 8058 one-click headers). Both send paths in group-email/send call this.
// Signed URL — see backend/src/utils/unsubscribeUrl.ts. Verifier in routes/crmPublic.ts
// accepts the legacy unsigned form as a fallback for emails sent before signing.
export function buildGroupEmailRecipientMessage(
  lead: any,
  opts: {
    listId: string;
    subject: string;
    html: string;
    textContent?: string;
    unsubscribeFooterHtml?: string;
    customerFrontendUrl: string;
    backendPublicUrl: string;
    /** The account's company mailing address (CAN-SPAM), in the footer of the HTML part and as the last lines of the text part. None: as before. */
    mailingAddress?: string | null;
  },
): { to: string; subject: string; html: string; text?: string; headers: Record<string, string> } {
  const ids = { listId: opts.listId, leadId: lead.leadId, email: lead.email };
  const unsubscribeUrl = signUnsubscribeUrl({ baseUrl: opts.customerFrontendUrl, ...ids });
  const html = injectUnsubscribeUrl(substituteVariables(opts.html, lead), unsubscribeUrl, opts.unsubscribeFooterHtml, opts.mailingAddress);
  const oneClickUrl = signOneClickUnsubscribeUrl({ baseUrl: opts.backendPublicUrl, ...ids });
  return {
    to: lead.email,
    subject: substituteVariables(opts.subject, lead),
    html,
    text: opts.textContent ? appendMailingAddressText(substituteVariables(opts.textContent, lead), opts.mailingAddress) : undefined,
    headers: listUnsubscribeHeaders(oneClickUrl),
  };
}

// ENG-2929: mailbox sends above this many leads run in the background (see group-email/send).
const MAILBOX_SYNC_LEAD_LIMIT = 50;
const GROUP_EMAIL_ALREADY_SENDING = {
  message: 'A group email to this list is already sending. Wait for it to finish.',
  code: 'GROUP_EMAIL_ALREADY_SENDING',
};
/** After this many sends in a row that failed for a reason the next one most likely shares (see failureKind), a group email pauses or stops. */
const MAX_FAILURES_IN_A_ROW = 3;
/** In the background: how long it pauses before it tries the next lead, and the one after, and the one after that. Well under BACKGROUND_RUN_STALE_MS. */
const OUTAGE_PAUSES_MS = [5_000, 30_000, 60_000];
/** In a request: one pause of the first length, if the whole request is then still expected to be answered within this (the gateway gives up at 60 s). */
const REQUEST_BUDGET_MS = 50_000;
/** GET .../group-email/pending gives at most this many addresses of people who may or may not have got an email. */
const MAX_UNCERTAIN_EMAILS = 50;
const REPEAT_UNVERIFIED = { code: 'repeat_unverified', message: 'Nothing was sent: could not check who already got this email. Try again in a minute.' };

interface GroupEmailRunInput {
  userId: string;
  listId: string;
  sender: CrmSender;
  socketId?: string;
  /** When the request began that waits for this send. Absent in the background. */
  requestStartedAt?: number;
  /** The leads of the claim, in its order. */
  leads: any[];
  buildMessage: (lead: any) => { to: string; subject: string; html: string; text?: string; headers: Record<string, string> };
}

interface GroupEmailRunResult {
  sent: number;
  failed: number;
  timedOut: number;
  failedEmails: string[];
  failureReasons: Array<{ email: string; reason: string }>;
  stoppedEarlyReason: string | null;
  stopReason?: string;
  /** Neither sent nor failed: the provider may have taken these (a timeout, a dropped connection, a server error). Never sent again by itself. */
  uncertainEmails: string[];
  /** Everyone this email still owes, the same leads GET .../pending names: not attempted, or failed and still owed (those are in `failed` too). */
  skippedLeadIds: string[];
  /** How many were not emailed and still wait: `skippedLeadIds`, or, when the email was dismissed while it was sending, those it did not get to. */
  notReached: number;
  /** Another run took the list over, or the record was dismissed. */
  aborted: boolean;
  /** Progress could not be saved, which stopped the send. */
  storageError?: unknown;
}

/**
 * ENG-3401: the stopReason saved on a pending group-email record for the error that stopped the batch. The pause is told apart from a full
 * mailbox, and a check that could not be made from the thing it checks; any other stop keeps its own code (or name).
 */
export function groupEmailStopReason(err: unknown): string {
  if (err instanceof OutreachPausedError) return err.unverified ? 'outreach_pause_unverified' : 'outreach_paused';
  if (err instanceof SenderLimitUnverifiedError) return 'daily_cap_unverified';
  if (err instanceof SenderDailyLimitExceededError) return 'daily_cap';
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && code) return code;
  const name = (err as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name ? name : 'unknown';
}

/**
 * Sends one claimed group email, in the request or in the background. At most once per lead: each lead is saved as attempted BEFORE its send, so a
 * crash leaves at most that one lead unsent and never emails anybody twice.
 *
 * After any failure, everyone who certainly did not get the email can still get it: they stay owed, for a resume. One exception, in a request: an address
 * the provider refused is in the answer instead, as it always was; sending the email again offers it.
 *
 * An outage must neither use up the list nor stop a long send for a moment's trouble. After 3 failures in a row that are not about the address:
 *   - certainly not sent (no connection, too many requests): it pauses, tries the next lead, and stops when the leads after all pauses fail too. Trying
 *     costs nobody the email.
 *   - may have been sent (no answer, a server error): it stops at once. Each try would leave one more person of whom nobody knows.
 *   - the sender may not send: it stops at once. Waiting does not change that.
 * An email that such an outage stopped stops again at its first failure, until one send has worked: resuming it again and again costs nobody either.
 */
async function sendClaimedGroupEmail(input: GroupEmailRunInput, claim: GroupEmailClaim): Promise<GroupEmailRunResult> {
  const { userId, listId, leads, socketId, requestStartedAt } = input;
  const total = leads.length;
  const failedAt = new Set<number>();
  const uncertainAt = new Set<number>();
  const progressNow = (nextIndex: number) => ({ nextIndex, sentCount: result.sent, failed: failedAt, uncertain: uncertainAt });
  const result: GroupEmailRunResult = { sent: 0, failed: 0, timedOut: 0, failedEmails: [], failureReasons: [], uncertainEmails: [], stoppedEarlyReason: null, skippedLeadIds: [], notReached: 0, aborted: false };
  let stopReason: string | undefined;
  let attempted = total;
  let failuresInARow = 0;
  let providerWorks = !claim.afterOutage;
  let pausedInRequest = false;
  const loopStartedAt = Date.now();
  const refusedAt = new Set<number>();

  /** Saves that the leads before `nextIndex` were attempted. False: the send is over, and it got to `reached`. */
  const saveProgress = async (nextIndex: number, reached: number, pausedUntil?: string): Promise<boolean> => {
    let owned: boolean;
    try {
      owned = await markGroupEmailAttempted(claim, { ...progressNow(nextIndex), pausedUntil });
    } catch (err) {
      console.error('[group-email] could not save progress, stopping the send:', { listId, runId: claim.runId, error: (err as Error)?.message });
      result.storageError = err;
      result.stoppedEarlyReason = 'Sending stopped because its progress could not be saved. Nobody after that point was emailed.';
      stopReason = 'progress_not_saved';
      attempted = reached;
      return false;
    }
    if (!owned) {
      console.error(`[ENG-2929] group email ${listId} run ${claim.runId} stopped: pending record no longer owned`);
      result.aborted = true;
      result.stoppedEarlyReason = 'Send stopped: its saved progress was replaced or dismissed.';
      attempted = reached;
    }
    return owned;
  };
  /** How long to pause after the provider did not take lead `i`; null when it is time to stop. */
  const pauseAfter = (i: number, err: unknown): number | null => {
    const step = failuresInARow - MAX_FAILURES_IN_A_ROW;
    if (step >= OUTAGE_PAUSES_MS.length) return null;
    const longest = OUTAGE_PAUSES_MS[OUTAGE_PAUSES_MS.length - 1];
    if (requestStartedAt === undefined) return Math.min(Math.max(OUTAGE_PAUSES_MS[step], retryAfterMs(err)), longest);
    const ms = Math.max(OUTAGE_PAUSES_MS[0], retryAfterMs(err));
    const now = Date.now();
    const restMs = ((now - loopStartedAt) / (i + 1)) * (total - i - 1);
    if (pausedInRequest || now - requestStartedAt + ms + restMs > REQUEST_BUDGET_MS) return null;
    pausedInRequest = true;
    return ms;
  };

  for (let i = 0; i < total; i++) {
    const lead = leads[i];
    let pauseMs: number | null = null;
    if (!(await saveProgress(i + 1, i))) break;
    let message: ReturnType<typeof input.buildMessage> | undefined;
    try {
      try {
        message = input.buildMessage(lead);
      } catch (err) {
        throw markNotSent(err);
      }
      await sendAsSender(userId, input.sender, message);
      result.sent++;
      failuresInARow = 0;
      providerWorks = true;
    } catch (err: any) {
      // ENG-265: once the sender hits its daily cap (or outreach is paused), every remaining send would fail the same way. This lead was not sent.
      if (err instanceof SenderDailyLimitExceededError) {
        result.stoppedEarlyReason = err.message;
        stopReason = groupEmailStopReason(err);
        attempted = i;
        break;
      }
      const reason = err?.message || String(err);
      console.error(`Failed to send group email to lead ${lead.leadId}:`, withoutAddresses(reason));
      if (err instanceof SenderSendTimeoutError) result.timedOut++;
      if (certainlyNotSent(err)) {
        result.failed++;
        failedAt.add(i);
        result.failedEmails.push(lead.email);
        result.failureReasons.push({ email: lead.email, reason });
      } else {
        uncertainAt.add(i);
        result.uncertainEmails.push(lead.email);
      }
      const kind = message ? failureKind(err) : 'address';
      if (kind === 'address') refusedAt.add(i);
      failuresInARow = kind === 'address' ? 0 : failuresInARow + 1;
      const stillDown = kind === 'provider' && !providerWorks;
      const inARow = failuresInARow >= MAX_FAILURES_IN_A_ROW && i + 1 < total;
      if (inARow && !stillDown && kind === 'provider' && certainlyNotSent(err)) pauseMs = pauseAfter(i, err);
      if (stillDown || (inARow && pauseMs === null)) {
        stopReason = kind === 'sender' ? 'sender_refused' : 'provider_unreachable';
        result.stoppedEarlyReason = kind === 'sender'
          ? `Sending stopped: this sender is not allowed to send at the moment (${withoutAddresses(reason)}). Nobody after that point was emailed.`
          : 'Sending stopped because the email service could not be reached or did not answer. Nobody after that point was emailed.';
        attempted = i + 1;
      }
    }
    if (socketId) io.to(socketId).emit('group-email-progress', { sent: result.sent, failed: result.failed, uncertain: uncertainAt.size, total });
    if (stopReason) break;
    if (pauseMs !== null) {
      // Saved first: it keeps the claim alive, and lets the email be dismissed meanwhile. The next write finds out.
      if (!(await saveProgress(i + 1, i + 1, new Date(Date.now() + pauseMs).toISOString()))) break;
      await new Promise((resolve) => setTimeout(resolve, pauseMs!));
    }
  }

  result.stopReason = stopReason;
  const notAttempted = leads.slice(attempted).map((l: any) => l.leadId);
  if (result.aborted) {
    // Whoever took the list over, or dismissed the email, decided who is owed now.
    result.skippedLeadIds = await stillOwed(listId, claim.item.createdAt).catch(() => notAttempted);
    result.notReached = result.skippedLeadIds.length || notAttempted.length;
    return result;
  }
  const failedIds = [...failedAt].filter((i) => requestStartedAt === undefined || !refusedAt.has(i)).map((i) => leads[i].leadId);
  result.skippedLeadIds = [...failedIds, ...notAttempted, ...claim.heldLeadIds];
  result.notReached = result.skippedLeadIds.length;
  await finishGroupEmail(claim, { ...progressNow(attempted), owedLeadIds: result.skippedLeadIds, stopReason });
  return result;
}

/** A claimed mailbox send that outlives its request (ENG-2929). Exported for tests. */
export async function runMailboxGroupEmailBackground(input: GroupEmailRunInput, claim: GroupEmailClaim): Promise<GroupEmailRunResult> {
  const total = input.leads.length;
  const result = await sendClaimedGroupEmail(input, claim);
  const { sent, failed, timedOut, failedEmails, uncertainEmails, stoppedEarlyReason, stopReason, aborted, storageError } = result;
  const uncertain = uncertainEmails.length;
  // ENG-3236: every exit of a background run is logged with its reason, so a run can never end without a trace.
  const log = { listId: input.listId, runId: claim.runId, sent, failed, uncertain, timedOut, total };
  if (storageError) {
    console.error('[ENG-3236] background group email stopped', { ...log, reason: 'error', error: (storageError as Error)?.message || String(storageError) });
  } else {
    const reason = aborted ? 'cancelled' : stopReason === 'provider_unreachable' || stopReason === 'sender_refused' ? stopReason : stoppedEarlyReason ? 'daily_limit' : failed + uncertain > 0 ? 'completed_with_failures' : 'completed';
    console.log('[ENG-3236] background group email stopped', { ...log, reason });
  }
  if (input.socketId) io.to(input.socketId).emit('group-email-complete', { sent, failed, total, stoppedEarlyReason, ...(aborted ? { aborted } : {}), failedEmails, uncertain, uncertainEmails });
  return result;
}

/**
 * @route POST /api/crm/lists/:listId/group-email/send
 * @desc Send a group email to leads in a list
 */
router.post('/lists/:listId/group-email/send', async (req: Request, res: Response) => {
  const requestStartedAt = Date.now();
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { socketId, senderId, senderEmail, senderName, subject, htmlContent, textContent, leadIds, unsubscribeFooterHtml, includeUndeliverable, includeUndeliverableEmails, excludeUnvalidated, resumeOf, repeat } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!senderEmail || !senderName || !subject || !htmlContent) {
      return res.status(400).json({ message: 'senderEmail, senderName, subject, and htmlContent are required' });
    }

    // ENG-266 Part 3: route through the sender's real provider. senderId is preferred and
    // unambiguous; senderEmail is the legacy fallback for older clients — falls back to a
    // resend sender from the raw fields if nothing configured matches, and only when that
    // address belongs to the account (ENG-3401).
    const senderChoice = await resolveSenderForRouteSend(userId, senderId, senderEmail, senderName);
    if (!senderChoice.sender) return sendSenderRefusal(res, senderChoice.refusal);
    const sender: CrmSender = senderChoice.sender;

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // CAN-SPAM: a group email goes out only with the account's company mailing address in its footer. Checked before anything is sent or queued (a resume
    // is a new request and is checked again); the address read here is the one every recipient's message is built with.
    let mailingAddress: string | null;
    try {
      mailingAddress = await getMailingAddress(userId);
    } catch (e) {
      console.warn('[group-email] could not read the company mailing address, not sending:', (e as Error)?.name ?? 'Error');
      return res.status(503).json({ code: 'mailing_address_unverified', message: MAILING_ADDRESS_UNVERIFIED_MESSAGE });
    }
    if (!mailingAddress) return res.status(422).json({ code: 'mailing_address_required', message: mailingAddressRequiredMessage('send this group email') });

    const listLeads = await fetchAllLeadsForGroupEmail(listId);
    let leads = listLeads;

    // Filter by leadIds if provided
    if (Array.isArray(leadIds) && leadIds.length > 0) {
      const idSet = new Set(leadIds);
      leads = leads.filter((l: any) => idSet.has(l.leadId));
    }

    // Separate eligible leads from skipped ones (do-not-contact includes unsubscribed + DNC)
    let skippedDoNotContact = leads.filter((l: any) => isDoNotContact(l)).length;
    // Counted and reported, not silently dropped. The `l.email &&` below has always
    // excluded address-less leads, but no bucket accounted for them — so total, sent,
    // failed and the three skipped* counts did not sum to the list size, and the gap was
    // invisible. The PREVIEW endpoint already reports noEmailCount; this is the send
    // endpoint catching up. ENG-2082 turns the gap from a rarity into a routine one.
    const skippedNoEmail = leads.filter((l: any) => !l.email && !isDoNotContact(l)).length;
    let eligibleLeads = leads.filter((l: any) => l.email && !isDoNotContact(l));

    // ENG-673: leads being emailed through the customer's Smartlead campaign are left to it. Counted and reported, never silently dropped.
    const beforeSmartleadCount = eligibleLeads.length;
    eligibleLeads = eligibleLeads.filter((l: any) => !isPushedToSmartlead(l));
    const skippedSmartlead = beforeSmartleadCount - eligibleLeads.length;

    // The same for leads in the customer's Lemlist campaigns.
    const beforeLemlistCount = eligibleLeads.length;
    eligibleLeads = eligibleLeads.filter((l: any) => !isPushedToLemlist(l));
    const skippedLemlist = beforeLemlistCount - eligibleLeads.length;

    // ENG-3401: people who replied to the customer's outreach are left out like do-not-contact, and counted. A person writing to one of them uses the one-off send.
    let stopped: Awaited<ReturnType<typeof stoppedAmong>>;
    try {
      stopped = await stoppedAmong([userId, list.userId], eligibleLeads.map((l: any) => l.email));
    } catch (e) {
      console.error('[crm] group email: could not check who replied, nothing sent:', (e as Error).name);
      return res.status(503).json({ code: 'replied_unverified', message: 'Nothing was sent: could not check who has replied to your earlier outreach. Try again in a minute.' });
    }
    const beforeRepliedCount = eligibleLeads.length;
    eligibleLeads = eligibleLeads.filter((l: any) => !isStoppedLead(stopped, l));
    const skippedReplied = beforeRepliedCount - eligibleLeads.length;

    // ENG-1194: malformed addresses and provider-disallowed test domains (e.g.
    // example.com) always fail at the provider — same validator preview uses,
    // so preview's eligible count matches what's actually attempted here.
    // Unlike undeliverable, there's no override: these can never be sent.
    const beforeInvalidCount = eligibleLeads.length;
    eligibleLeads = eligibleLeads.filter((l: any) => isEligibleGroupEmailRecipient(l.email));
    const skippedInvalid = beforeInvalidCount - eligibleLeads.length;

    // ENG-3401: an opt-out or a validation result on ANOTHER lead with the same address (another list, a teammate's) counts too, as it does for Emma's sends.
    let verdicts: Awaited<ReturnType<typeof leadAddressVerdicts>>;
    try {
      verdicts = await leadAddressVerdicts([userId, list.userId], eligibleLeads.map((l: any) => String(l.email)));
    } catch (e) {
      console.error('[group-email] do-not-contact check failed, not sending:', e instanceof Error ? e.message : e);
      return res.status(503).json({ code: 'do_not_contact_unverified', message: 'Could not check whether these contacts are marked do-not-contact, so nothing was sent. Try again.' });
    }
    const verdictOf = (l: any) => verdicts.get(groupEmailAddress(l));
    const beforeVerdicts = eligibleLeads.length;
    eligibleLeads = eligibleLeads.filter((l: any) => !verdictOf(l)?.blocked && !verdictOf(l)?.unsure); // unsure: an opt-out of ours could be hidden, so it is left out
    skippedDoNotContact += beforeVerdicts - eligibleLeads.length;

    // Filter undeliverable emails. Two override modes:
    //   - includeUndeliverableEmails: string[]  → per-address whitelist (Proposal B)
    //   - includeUndeliverable: true            → blanket override (legacy/Emma)
    // Default: block all undeliverable.
    let skippedUndeliverable = 0;
    if (!includeUndeliverable) {
      const whitelist = new Set<string>(
        Array.isArray(includeUndeliverableEmails)
          ? includeUndeliverableEmails.map((e: string) => String(e).trim().toLowerCase()).filter(Boolean)
          : [],
      );
      const beforeCount = eligibleLeads.length;
      eligibleLeads = eligibleLeads.filter((l: any) => {
        if (emailTrust(l) !== 'undeliverable' && verdictOf(l)?.trust !== 'undeliverable') return true;
        return whitelist.has(groupEmailAddress(l));
      });
      skippedUndeliverable = beforeCount - eligibleLeads.length;
    }

    // ENG-2996: opt-in — send only to addresses enrich.so validated as
    // deliverable (never-validated, unknown and risky are left out and counted).
    // Default (flag absent) is unchanged.
    let skippedUnvalidated = 0;
    if (excludeUnvalidated === true) {
      const beforeCount = eligibleLeads.length;
      eligibleLeads = eligibleLeads.filter(isValidatedDeliverable);
      skippedUnvalidated = beforeCount - eligibleLeads.length;
    }

    // Apply dark-mode fix once before per-lead substitution.
    const sendHtml = injectColorSchemeMeta(htmlContent || '');

    // Filter out leads missing required variable values
    const allTemplate = (subject || '') + (sendHtml || '');
    const variables = extractVariables(allTemplate);
    const hasEveryVariable = (lead: any) => variables.every((v) => leadHasVariable(lead, v));
    let skippedMissingVars = 0;
    if (variables.length > 0) {
      const beforeCount = eligibleLeads.length;
      eligibleLeads = eligibleLeads.filter(hasEveryVariable);
      skippedMissingVars = beforeCount - eligibleLeads.length;
    }

    const CUSTOMER_FRONTEND_URL = process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro';
    const BACKEND_PUBLIC_URL = process.env.BACKEND_URL || 'https://api.agentweb.pro';
    // ENG-3076: one builder for both the background mailbox run and the in-request loop,
    // so a recipient's unsubscribe link and headers never depend on list size or sender type.
    const buildRecipientMessage = (lead: any) =>
      buildGroupEmailRecipientMessage(lead, {
        listId,
        subject,
        html: sendHtml,
        textContent,
        unsubscribeFooterHtml,
        customerFrontendUrl: CUSTOMER_FRONTEND_URL,
        backendPublicUrl: BACKEND_PUBLIC_URL,
        mailingAddress,
      });

    let skipped = { duplicate: 0, alreadySent: 0, maybeSent: 0, noLongerOnList: 0 };
    const skippedCounts = () => ({
      skippedUnsubscribed: skippedDoNotContact,
      skippedDoNotContact,
      skippedSmartlead,
      skippedLemlist,
      skippedReplied,
      skippedMissingVars,
      skippedUndeliverable,
      ...(excludeUnvalidated === true ? { skippedUnvalidated } : {}),
      skippedInvalid,
      skippedNoEmail,
      /** Left out because the person gets this email, or got it earlier, as another lead with the same address. */
      skippedDuplicate: skipped.duplicate,
      /** Left out because the person got this exact email from another send. */
      skippedAlreadySent: skipped.alreadySent,
      /** Left out because the person may have got this exact email: we cannot tell. */
      skippedMaybeSent: skipped.maybeSent,
      /** Still owed this email, but not on the list any more. */
      skippedNoLongerOnList: skipped.noLongerOnList,
    });

    // ENG-3551: who still gets it, and the claim on the list. Two sends to one list never overlap (also a teammate's), a resume only reaches leads still
    // owed, and a repeat of the same email is asked about first. Whatever cannot be read means nothing is sent.
    const contentHash = groupEmailContentHash(subject, htmlContent);
    const resumeOfBatch = resumeOf === undefined || resumeOf === null ? null : String(resumeOf);
    const repeatChoice = repeat === 'skip' || repeat === 'send' ? repeat : null;
    const eligibleIds: string[] = eligibleLeads.map((l: any) => l.leadId);
    const namedIds = Array.isArray(leadIds) && leadIds.length > 0 ? new Set<string>(leadIds) : null;
    const addressKeys = new Map<string, string>(listLeads.filter((l: any) => l.email).map((l: any) => [l.leadId, groupEmailAddressKey(listId, l.email)]));
    const onList = new Set<string>(listLeads.map((l: any) => l.leadId));
    let claim: GroupEmailClaim | null = null;
    for (let attempt = 0; !claim; attempt++) {
      // Lost to another request three times over: that one is sending.
      if (attempt === 3) return res.status(409).json(GROUP_EMAIL_ALREADY_SENDING);
      let opened: Awaited<ReturnType<typeof loadOpenGroupEmails>>;
      let recall: Awaited<ReturnType<typeof recallGroupEmails>>;
      try {
        opened = await loadOpenGroupEmails(listId, [userId, list.userId]);
        if (opened.open.some((p) => p.live)) return res.status(409).json(GROUP_EMAIL_ALREADY_SENDING);
        addOldRecipients(opened.open, listId, listLeads, contentHash);
        recall = await recallGroupEmails(listId, contentHash, opened.open, resumeOfBatch);
      } catch (e) {
        console.error('[group-email] could not read what was already sent, not sending:', { listId, error: (e as Error)?.message });
        return res.status(503).json(REPEAT_UNVERIFIED);
      }
      const plan = planGroupEmail({ eligibleIds, namedIds, addressKeys, onList, contentHash, repeat: repeatChoice, open: opened.open, recall });
      const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;
      if (plan.kind === 'already_sent') {
        const { why, alreadySentCount, uncertainCount } = plan;
        const unsure = uncertainCount ? `${people(uncertainCount)} may or may not have got it: we cannot tell.` : '';
        const message = {
          ended: 'Nothing was sent. This group email has already finished or was dismissed, so nobody is waiting for it any more.',
          not_waiting: 'Nothing was sent. Nobody in this request is still waiting for this group email.',
          everyone: alreadySentCount > 0 ? `Nothing was sent. ${people(alreadySentCount)} in this send already got this exact email.` : 'Nothing was sent.',
        }[why];
        return res.json({ alreadySent: true, sent: 0, total: 0, ...(uncertainCount === undefined ? {} : { uncertainCount }), message: `${message}${unsure ? ` ${unsure}` : ''}` });
      }
      if (plan.kind === 'repeat') {
        const { alreadySentCount, uncertainCount, notYetSentCount } = plan;
        const got = [
          ...(alreadySentCount > 0 ? [`${people(alreadySentCount)} in this send already got this exact email`] : []),
          ...(uncertainCount > 0 ? [`${people(uncertainCount)} may have got it (we cannot tell)`] : []),
        ];
        return res.status(409).json({ code: 'GROUP_EMAIL_REPEAT', alreadySentCount, uncertainCount, notYetSentCount, message: `Nothing was sent: ${got.join(', and ')}.` });
      }
      skipped = plan.skipped;
      if (plan.leadIds.length === 0 && plan.continues.length === 0) break; // nobody to email and nothing to close

      try {
        claim = await claimGroupEmail({ listId, sender, subject, htmlContent, textContent, unsubscribeFooterHtml, contentHash, addressKeys, plan, opened });
      } catch (e) {
        if (e instanceof PendingBatchConflictError) continue;
        if (e instanceof GroupEmailTooLargeError) {
          return res.status(422).json({ code: 'group_email_too_large', message: `Nothing was sent: ${e.recipients} people are too many for one group email. Send it to fewer people at a time (about 8,000 at most).` });
        }
        console.error('[group-email] could not start, nothing sent:', { listId, error: (e as Error)?.message });
        return res.status(503).json({ code: 'group_email_not_started', message: 'Nothing was sent: could not start the group email. Try again in a minute.' });
      }
    }

    const leadById = new Map(eligibleLeads.map((l: any) => [l.leadId, l]));
    const run: GroupEmailRunInput = {
      userId,
      listId,
      sender,
      socketId,
      leads: (claim?.leadIds ?? []).map((id) => leadById.get(id)),
      buildMessage: buildRecipientMessage,
    };

    // ENG-266 Part 3 / ENG-2929: a mailbox send (Gmail/Graph) budgets ~600ms/send, so more
    // than MAILBOX_SYNC_LEAD_LIMIT leads would outlive the 60s ALB timeout inside one request.
    // Instead of refusing, run it in the background: respond 202 now, report progress through
    // the durable pending record (GET .../group-email/pending) and the socket. The
    // sender's dailyLimit/warmup is still enforced per send by sendAsSender.
    if (claim && run.leads.length > 0 && isMailboxSender(sender) && eligibleLeads.length > MAILBOX_SYNC_LEAD_LIMIT) {
      void runMailboxGroupEmailBackground(run, claim).catch((err) => console.error(`[ENG-2929] background group email ${listId} crashed:`, err));
      return res.status(202).json({
        background: true,
        total: run.leads.length,
        sent: 0,
        failed: 0,
        failedEmails: [],
        failureReasons: [],
        uncertain: 0,
        uncertainEmails: [],
        ...skippedCounts(),
        skippedDueToLimit: 0,
        skippedLeadIds: [],
        stoppedEarlyReason: null,
        message: `Sending to ${run.leads.length} leads in the background from ${sender.email}. Progress is saved; you can close this window.`,
      });
    }

    const result = claim ? await sendClaimedGroupEmail({ ...run, requestStartedAt }, claim) : null;
    return res.json({
      total: run.leads.length,
      sent: result?.sent ?? 0,
      failed: result?.failed ?? 0,
      failedEmails: result?.failedEmails ?? [],
      failureReasons: result?.failureReasons ?? [],
      /** May have been delivered: a timeout, a dropped connection or a server error. Not in sent or failed, and not sent again by itself. */
      uncertain: result?.uncertainEmails.length ?? 0,
      uncertainEmails: result?.uncertainEmails ?? [],
      ...skippedCounts(),
      skippedDueToLimit: result?.notReached ?? 0,
      skippedLeadIds: result?.skippedLeadIds ?? [],
      stoppedEarlyReason: result?.stoppedEarlyReason ?? null,
    });
  } catch (error) {
    console.error('Error sending group email:', error);
    return res.status(500).json({ message: 'Failed to send group email' });
  }
});

/**
 * @route GET /api/crm/lists/:listId/group-email/pending
 * @desc Get the durable record of an incomplete group-email campaign for this list, if any
 *       (ENG-265 — survives closing the tab; see groupEmailPendingBatchService.ts)
 */
router.get('/lists/:listId/group-email/pending', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const shown = shownPendingGroupEmail((await loadOpenGroupEmails(listId, [userId, list.userId], { consistent: false })).open);
    // The last email that ended is only reported when it left something to tell: people who may or may not have got it.
    let lastFinished: Partial<EndedGroupEmail> & { uncertainSoFar?: number; uncertainEmails?: string[] } | undefined;
    const ended = await lastEndedGroupEmail(listId).catch(() => null);
    if (ended && ended.uncertainLeadIds.length > 0) {
      const { createdAt, endedAt, subject, sentSoFar, totalOriginal, uncertainLeadIds } = ended;
      lastFinished = { createdAt, endedAt, subject, sentSoFar, totalOriginal, uncertainSoFar: uncertainLeadIds.length, uncertainLeadIds };
    }
    let batch: (Partial<GroupEmailPendingBatch> & { uncertainEmails?: string[] }) | null = shown?.batch ?? null;
    // Everybody who can see the list sees how far it got. The email itself and its sender are for people who may send to the list: it can be a teammate's.
    const maySend = !(batch || lastFinished) || (await canDestructiveCrmList(userId, list));
    if (maySend) {
      // The addresses as they are on the list now, so the page need not read every lead. Left out when they cannot be read, and while a send is running (the
      // page then asks every 10 seconds): the ids are still there.
      const addressesOf = async (leadIds: string[] = []): Promise<{ uncertainEmails?: string[] }> => {
        if (leadIds.length === 0 || shown?.live) return {};
        const found = await Promise.all(leadIds.slice(0, MAX_UNCERTAIN_EMAILS).map((leadId) => crmDb.getLeadById(listId, leadId))).catch(() => null);
        return found ? { uncertainEmails: found.map((l: any) => l?.email).filter(Boolean) } : {};
      };
      if (batch) batch = { ...batch, ...(await addressesOf(batch.uncertainLeadIds)) };
      if (lastFinished) lastFinished = { ...lastFinished, ...(await addressesOf(lastFinished.uncertainLeadIds)) };
    } else {
      if (batch) {
        const { listId: id, skippedLeadIds, sentSoFar, totalOriginal, uncertainSoFar, createdAt, updatedAt, stopReason, backgroundRunId, backgroundHeartbeatAt, pausedUntil } = batch;
        batch = { listId: id, skippedLeadIds, sentSoFar, totalOriginal, uncertainSoFar, createdAt, updatedAt, stopReason, backgroundRunId, backgroundHeartbeatAt, pausedUntil };
      }
      if (lastFinished) lastFinished = { ...lastFinished, subject: undefined, uncertainLeadIds: undefined };
    }
    const alsoFinished = lastFinished ? { lastFinished } : {};
    if (!batch?.backgroundRunId) return res.json({ batch, ...alsoFinished });
    // ENG-3236: 'stalled' = the run still holds the record but stopped writing progress (crashed or hung instance); a send or resume may take it over.
    const backgroundStatus = shown!.live ? 'running' : 'stalled';
    if (backgroundStatus === 'stalled') {
      console.warn('[ENG-3236] background group email run is stalled', { userId, listId, runId: batch.backgroundRunId, lastHeartbeatAt: batch.backgroundHeartbeatAt });
    }
    res.json({ batch, backgroundStatus, ...alsoFinished });
  } catch (error: any) {
    console.error('Error getting pending group email batch:', error);
    res.status(500).json({ message: error.message || 'Failed to get pending group email batch' });
  }
});

/**
 * @route DELETE /api/crm/lists/:listId/group-email/pending
 * @desc Dismiss the pending-batch record without sending the rest
 */
router.delete('/lists/:listId/group-email/pending', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    // ENG-2929: dismissing must not silently kill a live send mid-list.
    const stillSending = {
      message: 'This group email is still sending. Wait for it to finish before dismissing.',
      code: 'GROUP_EMAIL_ALREADY_SENDING',
    };
    const shown = shownPendingGroupEmail((await loadOpenGroupEmails(listId, [userId, list.userId])).open);
    if (shown?.live && !shown.batch.pausedUntil) return res.status(409).json(stillSending); // a paused one sends nothing, and finds out when it goes on
    if (shown?.kind === 'legacy') addOldRecipients([shown], listId, await fetchAllLeadsForGroupEmail(listId), groupEmailContentHash(shown.batch.subject, shown.batch.htmlContent));
    try {
      if (shown) await dismissPendingGroupEmail(listId, shown);
    } catch (err) {
      if (err instanceof PendingBatchConflictError) return res.status(409).json(stillSending); // resumed in between
      throw err;
    }
    res.json({ message: 'Pending group email dismissed.' });
  } catch (error: any) {
    console.error('Error dismissing pending group email batch:', error);
    res.status(500).json({ message: error.message || 'Failed to dismiss pending group email batch' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/group-email/test
 * @desc Send a test group email to specific addresses
 */
router.post('/lists/:listId/group-email/test', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { senderId, senderEmail, senderName, subject, htmlContent, textContent, recipients, unsubscribeFooterHtml } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    if (!senderEmail || !senderName || !subject || !htmlContent) {
      return res.status(400).json({ message: 'senderEmail, senderName, subject, and htmlContent are required' });
    }

    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ message: 'At least one recipient email is required' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const validEmails = recipients.filter((e: string) => validateEmail(e.trim()));

    if (validEmails.length === 0) {
      return res.status(400).json({ message: 'No valid email addresses provided' });
    }

    const CUSTOMER_FRONTEND_URL_TEST = process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro';
    const testUnsubscribeUrl = signUnsubscribeUrl({
      baseUrl: CUSTOMER_FRONTEND_URL_TEST,
      listId,
      leadId: 'TEST',
      email: recipients[0]?.trim() || 'test@example.com',
    });

    const testBanner = `<div style="background-color: #ff9800; color: white; padding: 10px; text-align: center; font-weight: bold; margin-bottom: 20px;">TEST EMAIL - This is a test group email</div>`;

    const testBaseHtml = injectColorSchemeMeta(htmlContent);
    // Inject banner: inside <body> for full HTML documents, or prepend for fragments
    const withBanner = /<body\b/i.test(testBaseHtml)
      ? testBaseHtml.replace(/<body([^>]*)>/i, `<body$1>${testBanner}`)
      : testBanner + testBaseHtml;
    // Wire up unsubscribe URL with the real portal domain
    // The company mailing address goes in when it is set, so the test shows what leads get. A test is never refused for lack of one.
    const testMailingAddress = await getMailingAddressOrNull(userId);
    const testHtml = injectUnsubscribeUrl(withBanner, testUnsubscribeUrl, unsubscribeFooterHtml, testMailingAddress);

    // ENG-266 Part 3: route through the sender's real provider (same fallback as the
    // other send sites). No lead cap here — test sends are inherently small.
    const senderChoice = await resolveSenderForRouteSend(userId, senderId, senderEmail, senderName);
    if (!senderChoice.sender) return sendSenderRefusal(res, senderChoice.refusal);
    const sender: CrmSender = senderChoice.sender;

    let sent = 0;
    let failedCount = 0;
    const failedEmails: string[] = [];
    const failureReasons: Array<{ email: string; reason: string }> = [];
    let stoppedEarlyReason: string | null = null;

    // ENG-3401: a test goes to the user's own addresses freely; any other address is checked like a real send.
    const refusals = await testRecipientRefusals([userId, list.userId], authReq.user?.email, validEmails);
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
          text: textContent ? appendMailingAddressText(textContent, testMailingAddress) : textContent,
        });
        sent++;
      } catch (err: any) {
        if (err instanceof SenderDailyLimitExceededError) {
          stoppedEarlyReason = err.message;
          break;
        }
        const reason = err.message || String(err);
        console.error(`Failed to send test group email to ${email}:`, reason);
        failedCount++;
        failedEmails.push(email);
        failureReasons.push({ email, reason });
      }
    }

    return res.json({
      total: validEmails.length,
      failureReasons,
      sent,
      failed: failedCount,
      failedEmails,
      skippedDueToLimit: stoppedEarlyReason ? validEmails.length - sent - failedCount : 0,
      stoppedEarlyReason,
    });
  } catch (error) {
    console.error('Error sending test group email:', error);
    return res.status(500).json({ message: 'Failed to send test group email' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/group-email/load-from-url
 * @desc Load HTML content from a URL for group email
 */
router.post('/lists/:listId/group-email/load-from-url', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { url } = req.body;

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canDestructiveCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    if (!url || typeof url !== 'string') {
      return res.status(400).json({ message: 'URL is required and must be a string' });
    }

    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return res.status(400).json({ message: 'Invalid URL format. Must be HTTP or HTTPS.' });
    }

    // SSRF guard: refuse hostnames that resolve to private/internal IPs
    // (RFC1918, loopback, cloud metadata, link-local, broadcast, multicast).
    try {
      await assertPublicHostname(url);
    } catch (ssrfErr) {
      if (ssrfErr instanceof SsrfBlockedError) {
        return res.status(400).json({ message: 'URL resolves to a private/internal address' });
      }
      return res.status(400).json({ message: 'URL is not safe to fetch' });
    }

    // SSRF defence-in-depth: refuse to follow redirects. assertPublicHostname
    // only validates the user-supplied URL; if axios follows a 302 to e.g.
    // http://169.254.169.254/, the guard is bypassed. maxRedirects:0 makes
    // axios surface the redirect as an error instead. validateStatus accepts
    // only 2xx so 3xx becomes an error. The `as any` cast routes around the
    // legacy @types/axios shim installed in this repo that doesn't carry
    // maxRedirects/validateStatus on its config interface.
    const response = await axios.get(url, {
      timeout: 15000,
      responseType: 'text',
      headers: { 'User-Agent': 'AgentWeb-Backend/1.0' },
      maxRedirects: 0,
      validateStatus: (s: number) => s >= 200 && s < 300,
    } as any);

    const html = response.data as string;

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

    return res.json({
      success: true,
      title: extractedTitle,
      message: bodyContent,
    });
  } catch (error: any) {
    console.error('Error loading HTML from URL:', error.message || error);
    return res.status(500).json({ message: 'Failed to load content from URL' });
  }
});

/**
 * ENG-2840 (W2-11a): the monthly usage admission of the metered /api/emma routes (`requireEmmaTokenBudget`), run before the analyze route
 * reads anything: the analysis spends on the platform's model key, and this route used to run under authenticateToken alone. Loaded on
 * first use so this router's import graph is unchanged. Its own answers (401, 429 with the usage-block copy) pass through as they are; a
 * meter that cannot be read is a failure here (500, fixed text), not an open door.
 */
async function requireAnalyzeAdmission(req: Request, res: Response, next: express.NextFunction) {
  try {
    const { requireEmmaTokenBudget } = await import('../middleware/emmaTokenBudget');
    await requireEmmaTokenBudget(req, res, (err?: unknown) => {
      if (err) {
        console.error('Error in CRM analyze admission:', (err as any)?.message || err);
        res.status(500).json({ message: 'Failed to analyze CRM data' });
        return;
      }
      next();
    });
  } catch (error: any) {
    console.error('Error in CRM analyze admission:', error?.message || error);
    if (!res.headersSent) res.status(500).json({ message: 'Failed to analyze CRM data' });
  }
}

/**
 * @route POST /api/crm/lists/:listId/analyze
 * @desc Analyze CRM lead data and email events using Gemini code execution.
 *       Fetches the list's leads + the caller's email events, serializes to CSV, uploads to S3 (cached
 *       for 30 min per user+list), then delegates to performDataAnalysis (services/crmAnalysis.ts, shared
 *       with POST /api/emma/crm-analysis). ENG-2840 (W2-11a): the usage admission runs first, and a
 *       time_range_days that is not a positive number is a 400 (it was an invalid date and a 500).
 *       Everything else is as before (Emma's own analyze_crm_data calls this route): every lead,
 *       every event, no single flight; the MCP route's limits do not apply here.
 */
router.post('/lists/:listId/analyze', requireAnalyzeAdmission, async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    const { listId } = req.params;
    const { instruction, time_range_days } = req.body || {};

    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }
    if (!instruction || typeof instruction !== 'string') {
      return res.status(400).json({ message: 'instruction is required' });
    }
    const crmAnalysis = await import('../services/crmAnalysis');
    const timeRange = crmAnalysis.checkPortalTimeRangeDays(time_range_days);
    if (!timeRange.ok) {
      return res.status(400).json({ message: timeRange.error });
    }

    // Verify list ownership
    const list = await crmDb.getLeadListById(listId);
    if (!list) {
      return res.status(404).json({ message: 'Lead list not found' });
    }
    if (!(await canAccessCrmList(userId, list))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const outcome = await crmAnalysis.runCrmAnalysis({
      userId,
      list: { listId, name: list.name },
      instruction,
      timeRangeDays: timeRange.days,
    });
    switch (outcome.kind) {
      case 'analysed':
        return res.json(outcome.result);
      case 'upload_failed':
        return res.status(500).json({ message: 'Failed to upload CRM data files for analysis' });
      default:
        // No limits are set here, so no other outcome is expected; answer it as a failure rather than an empty 200.
        return res.status(500).json({ message: 'Failed to analyze CRM data' });
    }
  } catch (error: any) {
    console.error('Error in CRM analyze endpoint:', error.message || error);
    return res.status(500).json({ message: 'Failed to analyze CRM data' });
  }
});

// ============================================================================
// Deals Routes (CRM Unification v1 — A2)
// ============================================================================

/**
 * Helper: translate dealDb errors to HTTP responses. Keeps route bodies tight.
 */
function handleDealError(res: Response, err: any): Response {
  if (err instanceof DealNotFoundError) {
    return res.status(404).json({ message: err.message });
  }
  if (err instanceof DealAuthError) {
    return res.status(403).json({ message: err.message });
  }
  if (err instanceof Error && /Invalid|required|must be|cannot be empty/i.test(err.message)) {
    return res.status(400).json({ message: err.message });
  }
  console.error('Deals route error:', err);
  return res.status(500).json({ message: 'Internal error' });
}

// GET /api/crm/deals — list deals owned by the current user, optional filters
router.get('/deals', async (req: Request, res: Response) => {
  const authReq = req as unknown as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    const { companyDomain, stage, limit } = req.query as Record<string, string | undefined>;
    const lim = limit ? Math.min(parseInt(limit, 10) || 100, 500) : 100;

    if (companyDomain) {
      if (stage && !DEAL_STAGES.includes(stage as DealStage)) {
        return res.status(400).json({ message: `Invalid stage: ${stage}` });
      }
      const deals = await dealDb.getDealsByDomain(companyDomain, {
        stage: stage as DealStage | undefined,
        limit: lim,
      });
      // Scope to the caller's own deals — domain lookups cross tenants otherwise.
      const mine = deals.filter(
        d => d.ownerUserId === userId || d.accountOwnerUserId === userId
      );
      return res.json({ deals: mine });
    }

    const deals = await dealDb.getDealsByOwner(userId, { limit: lim });
    const filtered = stage ? deals.filter(d => d.stage === stage) : deals;
    return res.json({ deals: filtered });
  } catch (err) {
    return handleDealError(res, err);
  }
});

// POST /api/crm/deals — create a new deal
router.post('/deals', async (req: Request, res: Response) => {
  const authReq = req as unknown as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    const {
      primaryContactId,
      contactIds,
      accountOwnerUserId,
      companyDomain,
      stage,
      dealValue,
      dealCurrency,
      expectedClose,
      heatScore,
      source,
      notes,
      tenantId,
    } = req.body || {};

    if (!primaryContactId) {
      return res.status(400).json({ message: 'primaryContactId required' });
    }

    const deal = await dealDb.createDeal({
      ownerUserId: userId,
      primaryContactId,
      contactIds,
      accountOwnerUserId,
      companyDomain,
      stage,
      dealValue,
      dealCurrency,
      expectedClose,
      heatScore,
      source,
      notes,
      tenantId,
    });
    return res.status(201).json({ deal });
  } catch (err) {
    return handleDealError(res, err);
  }
});

// GET /api/crm/deals/:dealId
router.get('/deals/:dealId', async (req: Request, res: Response) => {
  const authReq = req as unknown as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    const deal = await dealDb.getDeal(req.params.dealId);
    if (!deal) return res.status(404).json({ message: 'Deal not found' });
    if (deal.ownerUserId !== userId && deal.accountOwnerUserId !== userId) {
      return res.status(403).json({ message: 'Not authorized to view this deal' });
    }
    return res.json({ deal });
  } catch (err) {
    return handleDealError(res, err);
  }
});

// PUT /api/crm/deals/:dealId
router.put('/deals/:dealId', async (req: Request, res: Response) => {
  const authReq = req as unknown as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    const deal = await dealDb.updateDeal(req.params.dealId, userId, req.body || {});
    return res.json({ deal });
  } catch (err) {
    return handleDealError(res, err);
  }
});

// DELETE /api/crm/deals/:dealId
router.delete('/deals/:dealId', async (req: Request, res: Response) => {
  const authReq = req as unknown as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    await dealDb.deleteDeal(req.params.dealId, userId);
    return res.json({ success: true });
  } catch (err) {
    return handleDealError(res, err);
  }
});

// POST /api/crm/deals/:dealId/rotate-primary  { newPrimaryContactId, oldPrimaryRef?, newPrimaryRef? }
router.post('/deals/:dealId/rotate-primary', async (req: Request, res: Response) => {
  const authReq = req as unknown as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    const { newPrimaryContactId, oldPrimaryRef, newPrimaryRef } = req.body || {};
    if (!newPrimaryContactId) {
      return res.status(400).json({ message: 'newPrimaryContactId required' });
    }
    const refs: { oldPrimary?: ContactRef; newPrimary?: ContactRef } = {};
    if (oldPrimaryRef?.listId && oldPrimaryRef?.leadId) refs.oldPrimary = oldPrimaryRef;
    if (newPrimaryRef?.listId && newPrimaryRef?.leadId) refs.newPrimary = newPrimaryRef;

    const deal = await dealDb.rotatePrimary(
      req.params.dealId,
      userId,
      newPrimaryContactId,
      Object.keys(refs).length > 0 ? refs : undefined
    );
    return res.json({ deal });
  } catch (err) {
    return handleDealError(res, err);
  }
});

/**
 * @route GET /api/crm/lists/:listId/enrichment-history
 * @desc List enrichment jobs for a list (newest first, up to 10)
 */
router.get('/lists/:listId/enrichment-history', async (req: Request, res: Response) => {
  const { listId } = req.params;
  const userId = (req as AuthenticatedRequest).user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canAccessCrmList(userId, list as any))) {
      return res.status(403).json({ message: CRM_SHARING_DISABLED_MESSAGE });
    }

    const { jobs } = await crmDb.getEnrichmentJobsByListId(listId, undefined, undefined, 10);
    return res.json({ jobs });
  } catch (error: any) {
    console.error('[CRM] enrichment-history error:', error);
    return res.status(500).json({ message: error.message || 'Failed to fetch enrichment history' });
  }
});

/**
 * @route POST /api/crm/lists/:listId/enrichment-jobs/:jobId/revert
 * @desc Revert an enrichment job, restoring pre-enrichment field values while preserving newer columns
 */
router.post('/lists/:listId/enrichment-jobs/:jobId/revert', async (req: Request, res: Response) => {
  const { listId, jobId } = req.params;
  const userId = (req as AuthenticatedRequest).user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  try {
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list as any))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }

    const { CrmEnrichmentService } = await import('../services/crmEnrichmentService');
    const service = new CrmEnrichmentService();
    const result = await service.revertJob(jobId, listId);

    return res.json({ success: true, ...result });
  } catch (error: any) {
    console.error('[CRM] enrichment revert error:', error);
    const status = error.message?.includes('No snapshot data') ? 400 : 500;
    return res.status(status).json({ message: error.message || 'Failed to revert enrichment job' });
  }
});

// ── Per-field enrichment actions (item #10) ─────────────────────────────────
//
// verify  → mark a field as user-verified (sets verifiedBy on enrichmentMetadata)
// reject  → null out the field's value (records rejectedReason on metadata)
// refresh → re-run enrichment for a single field (force-refresh that field's cache group)

router.post('/lists/:listId/leads/:leadId/fields/:field/verify', async (req: Request, res: Response) => {
  const { listId, leadId, field } = req.params;
  const userId = (req as AuthenticatedRequest).user?.userId;
  const userEmail = (req as AuthenticatedRequest).user?.email;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  let validatedField: string;
  try {
    validatedField = validateFieldName(field, 'field');
  } catch (err: any) {
    if (err instanceof EnrichmentInputError) {
      return res.status(400).json({ message: err.message });
    }
    throw err;
  }

  try {
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list as any))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }
    const lead: any = await crmDb.getLeadById(listId, leadId);
    if (!lead) return res.status(404).json({ message: 'Lead not found' });

    const now = new Date().toISOString();
    const priorMeta = (lead.enrichmentMetadata || {})[validatedField] || {};
    // Strip a prior reject stamp so flipping wrong → verify leaves a clean
    // current state on disk. Reporting queries that ask "is this field
    // currently rejected?" can then check rejectedAt directly without also
    // having to compare timestamps against verifiedBy.at.
    const { rejectedReason: _r, rejectedAt: _ra, ...restPrior } = priorMeta as any;
    const updatedMeta = {
      ...lead.enrichmentMetadata,
      [validatedField]: { ...restPrior, verifiedBy: { userId, at: now } },
    };
    await crmDb.updateLead(listId, leadId, { enrichmentMetadata: updatedMeta });

    return res.json({ success: true, verifiedBy: { userId, email: userEmail, at: now } });
  } catch (error: any) {
    console.error('[CRM] verify field error:', error);
    return res.status(500).json({ message: error.message || 'Failed to verify field' });
  }
});

router.post('/lists/:listId/leads/:leadId/fields/:field/reject', async (req: Request, res: Response) => {
  const { listId, leadId, field } = req.params;
  const reason: string | undefined = (req.body || {}).reason;
  const userId = (req as AuthenticatedRequest).user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  let validatedField: string;
  try {
    validatedField = validateFieldName(field, 'field');
  } catch (err: any) {
    if (err instanceof EnrichmentInputError) {
      return res.status(400).json({ message: err.message });
    }
    throw err;
  }

  try {
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list as any))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }
    const lead: any = await crmDb.getLeadById(listId, leadId);
    if (!lead) return res.status(404).json({ message: 'Lead not found' });

    const now = new Date().toISOString();

    // Mark the field as rejected in metadata but preserve the value itself, so
    // the data remains visible in the UI and we can still report on it later.
    // Strip a prior verifiedBy stamp so flipping verify → wrong leaves a clean
    // current state on disk (mirror of the verify endpoint's stamp cleanup).
    const priorMeta = (lead.enrichmentMetadata || {})[validatedField] || {};
    const { verifiedBy: _v, ...restPrior } = priorMeta as any;
    const updates: any = {
      enrichmentMetadata: {
        ...lead.enrichmentMetadata,
        [validatedField]: { ...restPrior, rejectedReason: reason || 'user-rejected', rejectedAt: now },
      },
    };
    await crmDb.updateLead(listId, leadId, updates);

    return res.json({ success: true });
  } catch (error: any) {
    console.error('[CRM] reject field error:', error);
    return res.status(500).json({ message: error.message || 'Failed to reject field' });
  }
});

router.post('/lists/:listId/leads/:leadId/fields/:field/refresh', async (req: Request, res: Response) => {
  const { listId, leadId, field } = req.params;
  const userId = (req as AuthenticatedRequest).user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });

  let validatedField: string;
  try {
    validatedField = validateFieldName(field, 'field');
  } catch (err: any) {
    if (err instanceof EnrichmentInputError) {
      return res.status(400).json({ message: err.message });
    }
    throw err;
  }

  try {
    const list = await crmDb.getLeadListById(listId);
    if (!list) return res.status(404).json({ message: 'Lead list not found' });
    if (!(await canDestructiveCrmList(userId, list as any))) {
      return res.status(403).json({ message: CRM_EDITOR_REQUIRED_MESSAGE });
    }
    const lead: any = await crmDb.getLeadById(listId, leadId);
    if (!lead) return res.status(404).json({ message: 'Lead not found' });

    // ENG-1388: card revenue comes from Enigma, never from the web/LLM path
    // this endpoint runs. Refreshing one here would overwrite a measured value
    // with a guess (and forceOverwrite is on), so refuse it outright.
    if (isCardRevenueField(validatedField)) {
      return res.status(400).json({
        message: 'Card revenue is measured by Enigma and cannot be refreshed here. Re-run enrichment for this list to fetch it again.',
      });
    }

    const { CrmEnrichmentService } = await import('../services/crmEnrichmentService');
    const service = new CrmEnrichmentService();
    const result = await service.execute({
      listId,
      userId,
      instruction: (list as any).enrichmentInstruction || `Re-enrich field ${validatedField} for {{firstName}} {{lastName}} at {{company}}`,
      outputFields: [validatedField],
      sources: ['web_search', 'linkedin'],
      leadIds: [leadId],
      forceOverwrite: true,
      forceRefreshCache: true,
    });
    return res.json({ success: true, ...result });
  } catch (error: any) {
    console.error('[CRM] refresh field error:', error);
    return res.status(500).json({ message: error.message || 'Failed to refresh field' });
  }
});

// ── TEMPORARY DEBUG: raw SERP probe ──────────────────────────────────────────
// POST /api/crm/debug/serp { query: string, n?: number }
// Returns the raw Google CSE results so we can iterate on specialist queries
// without redeploying. Remove once enrichment specialists stabilize.
router.post('/debug/serp', async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });
  if (!authReq.user?.isAdmin) {
    return res.status(403).json({ message: 'Admin access required' });
  }
  const query = (req.body?.query || '').toString().trim();
  const n = Math.max(1, Math.min(10, Number(req.body?.n) || 5));
  if (!query) return res.status(400).json({ message: 'query required' });

  const { agentModeService } = await import('../services/agentModeService');
  const result = await agentModeService.youSearchWeb(query, n);
  return res.json({
    query,
    success: result?.success,
    count: Array.isArray(result?.results) ? result.results.length : 0,
    results: result?.results || [],
  });
});

// ── TEMPORARY DEBUG: EnrichmentRawCache table inspection ─────────────────────
// Remove this endpoint once cache behaviour is confirmed working in the test env.
router.get('/debug/enrichment-raw-cache', async (req: Request, res: Response) => {
  const authReq = req as AuthenticatedRequest;
  const userId = authReq.user?.userId;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });
  if (!authReq.user?.isAdmin) {
    return res.status(403).json({ message: 'Admin access required' });
  }

  const AWS = require('aws-sdk');
  const TABLE_PREFIX = process.env.NODE_ENV === 'development' ? 'Dev-' : '';
  const tableName = `${TABLE_PREFIX}AW-EnrichmentRawCache`;
  const region = process.env.AWS_REGION || 'us-west-2';
  const dynamo = new AWS.DynamoDB.DocumentClient({ region });
  const ddl = new AWS.DynamoDB({ region });

  // Try scanning first
  try {
    const result = await dynamo.scan({
      TableName: tableName,
      Limit: 10,
      ProjectionExpression: 'canonicalId, fieldGroup, canonicalKey, entityKey, entityType, queryUsed, resultCount, schemaVersion, fetchedAt, expiresAt',
    }).promise();
    return res.json({
      tableName, region,
      count: result.Count,
      scannedCount: result.ScannedCount,
      hasMore: !!result.LastEvaluatedKey,
      items: result.Items,
    });
  } catch (scanErr: any) {
    if (scanErr.code !== 'ResourceNotFoundException') {
      return res.status(500).json({ error: scanErr.code, message: scanErr.message });
    }
  }

  // Table missing — attempt to create it
  try {
    await ddl.createTable({
      TableName: tableName,
      AttributeDefinitions: [
        { AttributeName: 'canonicalId', AttributeType: 'S' },
        { AttributeName: 'fieldGroup',  AttributeType: 'S' },
        { AttributeName: 'entityKey',   AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'canonicalId', KeyType: 'HASH' },
        { AttributeName: 'fieldGroup',  KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [{
        IndexName: 'entityKey-fieldGroup-index',
        KeySchema: [
          { AttributeName: 'entityKey',  KeyType: 'HASH' },
          { AttributeName: 'fieldGroup', KeyType: 'RANGE' },
        ],
        Projection: { ProjectionType: 'ALL' },
      }],
      BillingMode: 'PAY_PER_REQUEST',
    }).promise();

    // Wait for table to become ACTIVE
    await ddl.waitFor('tableExists', { TableName: tableName }).promise();
    return res.json({ tableName, region, created: true, message: 'Table created successfully' });
  } catch (createErr: any) {
    if (createErr.code === 'ResourceInUseException') {
      return res.json({ tableName, region, created: false, message: 'Table already exists (race condition)' });
    }
    return res.status(500).json({ createError: createErr.code, message: createErr.message });
  }
});

/**
 * ENG-926 §F / AC5 — click-ID coverage, per customer and per lead list.
 *
 * The acceptance criterion is that this percentage is "queryable per account and trending,
 * not discovered during a post-mortem". RankAI's was zero of four leads for weeks; the
 * number existed the whole time and nobody could ask for it.
 *
 * Scoped to the caller's own lists. Admins reach a customer's number through delegation,
 * which already rewrites `req.user` to the target — so no separate admin route is needed
 * and no cross-tenant read exists here.
 */
router.get('/attribution/click-id-coverage', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const rawDays = req.query.days;
    // Matched strictly rather than parsed leniently: `parseInt('7.5.1')` is 7, so a
    // lenient parse silently answers a question the caller did not ask.
    const isWellFormed = rawDays === undefined || /^\d+$/.test(String(rawDays));
    const days = rawDays === undefined ? 30 : Number(rawDays);
    // Bounded on purpose: this walks every lead in every list of the caller's, so an
    // unbounded window is a request to page through the customer's entire CRM.
    if (!isWellFormed || !Number.isFinite(days) || days < 1 || days > 365) {
      return res.status(400).json({ message: 'days must be an integer between 1 and 365' });
    }

    const { computeClickIdCoverageForUser } = await import('../services/metaAttributionCoverage');
    const coverage = await computeClickIdCoverageForUser(userId, days);
    return res.json(coverage);
  } catch (error: any) {
    console.error('[CRM] click-id coverage failed:', error?.message);
    return res.status(500).json({ message: 'Failed to compute click ID coverage' });
  }
});

// ---------------------------------------------------------------------------
// GET /api/crm/attribution/capi-key-coverage
//
// ENG-926 §F — of the conversions we actually SENT to Meta, what fraction carried each
// identity key, per day and per event type.
//
// ⚠ This is NOT Meta's Event Match Quality, and must not be presented as it. Meta sells no
// EMQ API: `event_match_quality` is not a valid `/stats` aggregation, and the only EMQ
// surface that exists (`GET /{dataset}?fields=event_stats`) returns `"{}"` on live pixels.
// This measures the half we own — what left our process. What Meta then MATCHED is invisible
// to us, and `/stats?aggregation=match_keys` reports arrival rather than match, and never
// reports `fbc`/`fbp` at all.
// ---------------------------------------------------------------------------
router.get('/attribution/capi-key-coverage', async (req: Request, res: Response) => {
  try {
    const authReq = req as AuthenticatedRequest;
    const userId = authReq.user?.userId;
    if (!userId) {
      return res.status(401).json({ message: 'Unauthorized' });
    }

    const rawDays = req.query.days;
    // Matched strictly rather than parsed leniently, for the same reason as click-ID
    // coverage: `parseInt('7.5.1')` is 7, so a lenient parse silently answers a question
    // the caller did not ask.
    const isWellFormed = rawDays === undefined || /^\d+$/.test(String(rawDays));
    const days = rawDays === undefined ? 30 : Number(rawDays);
    if (!isWellFormed || !Number.isFinite(days) || days < 1 || days > 365) {
      return res.status(400).json({ message: 'days must be an integer between 1 and 365' });
    }

    const { computeCapiKeyCoverageForUser } = await import('../services/metaCapiKeyCoverage');
    const coverage = await computeCapiKeyCoverageForUser(userId, days);
    return res.json(coverage);
  } catch (error: any) {
    console.error('[CRM] CAPI key coverage failed:', error?.message);
    return res.status(500).json({ message: 'Failed to compute CAPI key coverage' });
  }
});

export default router;
