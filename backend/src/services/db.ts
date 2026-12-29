import type { LeadNotificationsConfig, LeadOrigin } from './leadNotificationConfig';
import { writeWithEvaluationGuard } from './evaluationPersistence';
import AWS from "aws-sdk";
import { buildAwsHttpOptions } from "../utils/awsHttpOptions";
import { assertMemoryContentWithinLimit } from '../utils/memoryContentLimit';
import { MEMORY_CATEGORIES, type MemoryCategory } from '../utils/memoryCategories';
import { MEMORY_READ_MAX_ROWS_PROMPT } from '../utils/memoryReadLimits';
import dotenv from "dotenv";
import path from "path";
import { S3 } from "aws-sdk";
import { Task } from "../types/task";
import { paginatedQuery, paginatedScan, paginatedCount } from "../utils/dynamoPagination";
import { parsePendingKinds } from '../utils/metaConversionPending';
import { buildLeadCrmFields, buildLeadAttributionFields, computeNameCompanyKey, extractDomainFromEmail, defaultStatusConfigFor, isValidLeadLifecycle, LeadImportRowOutcome, type LeadListType } from "../utils/leadSchema";
import type { TrackingConfig } from "../utils/trackingConfig";
import { ingestListCache } from "../utils/ingestListCache";
import { mergeCustomFields, sanitizeCustomFields } from "../utils/customFieldsGuard";
import { withStoredEmailValidation, validationBoundToOldAddress } from "./emailTrust";
import { encryptPassword, decryptPassword } from "../utils/crypto";
import { randomUUID } from "crypto";
import type { AttributionTouch } from "../types/attribution";
import type { OrgRole } from "./orgAuthz";
import type { MonthlyLlmUsageCredits } from "./llmUsageCreditService";
import type { PaygOverageSettings } from "./paygOverage";
import type { PaygSettlements } from "./paygSettlement";
import { contactEventsDb, normalizeContactId } from "./contactEventsDb";
import { onUserSignup } from "./crmSignalHooks";
import { isEvaluationUser } from "./evaluationPolicy";
import { emailLeadIds, phoneLeadIds, isEmailUniqueCreateEnabled, emailTxAllowed, tripEmailTxBreaker, type EmailLeadIds } from '../utils/emailLeadId';
import { phoneDedupeKey, PHONE_FANOUT_CAP } from '../utils/phoneLeadDedupe';
import { isSmokeTestPhone } from '../utils/smokeTestLead';
import { normalizeLinkedInUrl } from "./enrichmentGroups";
import { isLinkedInPlaceholderName } from "../utils/anonymizedLinkedInLead";
import { isConditionalFailure } from "./voice/setupWrites";
import { LEAD_SUBMISSION_CLAIM_PARTITION } from "./leadSubmissionIdempotency";
import { deleteGroupEmailRecords, GROUP_EMAIL_PARTITION_PREFIX } from "./groupEmailPendingBatchService";
import { MAX_ATOMIC_RUN_RESULT_REMOVALS, isDynamoItemSizeError, trimListToItemBudget } from "../utils/dynamoItemBudget";
import { readScheduleProvenance } from "../utils/scheduleProvenance";

// Load environment variables from .env file
dotenv.config({ path: path.resolve(__dirname, "../../.env") });

// Get table prefix based on NODE_ENV (defaults to empty string for production)
const TABLE_PREFIX = process.env.NODE_ENV === "development" ? "Dev-" : "";
/** ENG-3401: tries for lead list keys a BatchGet leaves unprocessed (getLeadListOwners). */
const LIST_OWNER_TRIES = 6;

/**
 * ENG-2840 (W2-5a): the provider fetches of a CAPPED lead-history read (the MCP lead tools) go through ONE chain for the whole process: one at
 * a time, `gapMs` apart (the gap the platform's own sends keep, 2 a second). At most `backlog` fetches may be in the chain (one running, the rest
 * waiting) and at most `perUser` of them one account's, so one account crawling its leads cannot fill it; a fetch that would not fit is skipped and
 * its event comes back without a body. A fetch that has not answered after `timeoutMs` (10 s: the ten fetches of one call, if the provider hangs, then take about 100 s, inside the 5-minute self-call timeout) is given up on (the event comes back without a body and
 * the chain moves on): the provider reads have no timeout of their own, and one request that never answers must not block every later read in the
 * process. The provider's request limit is shared with the platform's sends, and an API key can repeat a read 60 times a minute (up to 600), so a
 * per-call limit alone would still let several calls fetch at once. An uncapped read (Emma, the portal) does not use the chain.
 * `cappedFetchTuning` is exported so a test can shorten the gap and the deadline.
 */
export const cappedFetchTuning = { gapMs: 500, backlog: 20, perUser: 10, timeoutMs: 10_000 };
let cappedFetchChain: Promise<unknown> = Promise.resolve();
let cappedFetchWaiting = 0;
const cappedFetchByUser = new Map<string, number>();
/** `fetch` with a deadline: an answer in time, or null (an error is passed on). The abandoned request, if any, is not cancelled. */
function withDeadline<T>(fetch: () => Promise<T>): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const timer = setTimeout(() => resolve(null), cappedFetchTuning.timeoutMs);
    (timer as any).unref?.();
    let started: Promise<T>;
    try {
      started = fetch();
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    started.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}
function runCappedFetch<T>(userId: string, fetch: () => Promise<T>): Promise<T | null> {
  const mine = cappedFetchByUser.get(userId) ?? 0;
  if (cappedFetchWaiting >= cappedFetchTuning.backlog || mine >= cappedFetchTuning.perUser) return Promise.resolve(null);
  cappedFetchWaiting++;
  cappedFetchByUser.set(userId, mine + 1);
  const run = cappedFetchChain.then(() => withDeadline(fetch));
  const done = () => {
    cappedFetchWaiting--;
    const left = (cappedFetchByUser.get(userId) ?? 1) - 1;
    if (left > 0) cappedFetchByUser.set(userId, left); else cappedFetchByUser.delete(userId);
  };
  run.then(done, done);
  cappedFetchChain = run.then(() => undefined, () => undefined).then(() => {
    if (!(cappedFetchTuning.gapMs > 0)) return undefined;
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, cappedFetchTuning.gapMs);
      (timer as any).unref?.();
    });
  });
  return run;
}

/** ENG-2123: until when getLeadIdsByPhoneKey should not try PhoneKeyIndex again (missing index / denied). */
let phoneIndexUnavailableUntil = 0;

/** One counter-guarded group of customFields for crmDb.mergeSessionLeadEvent. */
type MonotonicPlan = { counterKey: string; counter: number; fields: Record<string, any> };

// An 'in_progress' claimLeadStepOnce claim older than this is treated as
// abandoned (its release write never landed) and becomes reclaimable — see
// claimLeadStepOnce for the full reasoning (Greptile P1 on #2291, round 17).
const CLAIM_STALE_MS = 5 * 60 * 1000;

// For debugging

// Configure AWS SDK
AWS.config.update({
  region: process.env.AWS_REGION || "us-west-2",
  // ENG-749 #3: reuse TLS connections — aws-sdk v2 opens a fresh socket per call by default.
  httpOptions: buildAwsHttpOptions(),
  // Leave the SDK's normal credential-provider chain intact when explicit
  // credentials are not configured. Supplying empty strings here masks valid
  // shared-profile / instance-role credentials used by migration scripts.
  ...(process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
    ? {
        credentials: {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
          ...(process.env.AWS_SESSION_TOKEN
            ? { sessionToken: process.env.AWS_SESSION_TOKEN }
            : {}),
        },
      }
    : {}),
});

const dynamodb = new AWS.DynamoDB.DocumentClient();
const CHAT_SESSIONS_TABLE = `${TABLE_PREFIX}AW-ChatSessions`;

// Initialize S3 client
const s3 = new S3();

// Helper function to handle DynamoDB errors
/** True when a resubscribe call asked for any condition (so a refused condition is an answer, not an error). */
const hasResubscribeConditions = (options?: { onlyIfOptOutNonce?: string; onlyIfUnsubscribedAt?: string }) => Boolean(options?.onlyIfOptOutNonce || options?.onlyIfUnsubscribedAt);

const handleDynamoDbError = (error: any, operation: string) => {
  console.error(`DynamoDB ${operation} error:`, error);
  if (error.code === "CredentialsError") {
    throw new Error(
      "AWS credentials are invalid or missing. Please check your .env file"
    );
  }
  throw error;
};

/**
 * A plain UpdateItem on a user/org row can lose a race against a
 * TransactWriteItems call touching the SAME item — e.g. onboarding's
 * marketStrategy mirror (updateUser) landing at the exact moment the LLM
 * usage-credit ledger (transactWrite) meters the ICP generation call that
 * just completed on that same user row. DynamoDB throws
 * TransactionConflictException in that case; AWS documents this as an
 * expected, transient condition to retry, not a permanent failure. Without
 * this, a caller like mirrorIcpsToMarketStrategy — which treats the write
 * as best-effort and only logs on failure — silently loses the write
 * outright (observed live: a fresh onboarding's marketStrategy.icp ended up
 * empty because of exactly this race) (ENG-1955 follow-up).
 *
 * Bounded retries with a short backoff: these conflicts clear in
 * milliseconds once the competing transaction commits, so there's no
 * reason to wait long — and no reason to retry anything else, since every
 * other error here is either permanent or the caller's own guard
 * (e.g. ConditionalCheckFailedException) firing correctly.
 */
/** Thrown when updating a memory that does not exist (ENG-2404). */
export class MemoryNotFoundError extends Error {
  readonly code = 'MEMORY_NOT_FOUND';
  constructor(memoryId: string) {
    super(`Memory not found: ${memoryId}`);
    this.name = 'MemoryNotFoundError';
  }
}

const withTransactionConflictRetry = async <T>(
  fn: () => Promise<T>,
  maxAttempts = 4,
): Promise<T> => {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      if (error?.code !== "TransactionConflictException" || attempt === maxAttempts) {
        throw error;
      }
      const delayMs = 50 * Math.pow(2, attempt - 1); // 50ms, 100ms, 200ms
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  // Unreachable — the loop above always returns or throws.
  throw new Error("withTransactionConflictRetry: exhausted attempts without a result");
};

/**
 * De-duplicate LinkedIn message events.
 *
 * When a user sends a LinkedIn message from the CRM, the send endpoint writes a
 * synthetic event (eventId `linkedin_sent_<ts>_<leadId>`, senderId = accountId)
 * for instant UI feedback. The periodic message sync later re-imports the SAME
 * message from Unipile keyed on the message's stable provider_id (eventId
 * `linkedin_msg_<provider_id>`). The two have different eventIds, so without
 * this the same outbound message appears (and counts) twice.
 *
 * Strategy: prefer the synced `linkedin_msg_*` event (it has the real provider
 * id and timestamp). Drop a synthetic `linkedin_sent_*` SENT event when a synced
 * SENT event with the same normalized text exists for the lead. Matching on text
 * (not timestamp) is robust because send-time and sync-time timestamps differ.
 */
const dedupeLinkedInMessageEvents = <T extends { eventId?: string; eventType?: string; data?: any; eventData?: any }>(
  events: T[],
): T[] => {
  const norm = (e: any): string => {
    const data = e?.data ?? e?.eventData ?? {};
    return String(data?.text ?? '').trim().toLowerCase();
  };
  const isSent = (e: any) => String(e?.eventType || '').toLowerCase().includes('sent');
  const isSynced = (e: any) => String(e?.eventId || '').startsWith('linkedin_msg_');
  const isSynthetic = (e: any) => String(e?.eventId || '').startsWith('linkedin_sent_');

  // Texts that already have a synced SENT event.
  const syncedSentText = new Set<string>();
  for (const e of events) {
    if (isSynced(e) && isSent(e)) {
      const t = norm(e);
      if (t) syncedSentText.add(t);
    }
  }
  if (syncedSentText.size === 0) return events;

  return events.filter((e) => {
    if (isSynthetic(e) && isSent(e)) {
      const t = norm(e);
      if (t && syncedSentText.has(t)) return false; // drop the synthetic duplicate
    }
    return true;
  });
};

/** Exported so callers that write engagement events can keep their payloads from raising isEngaged. */
export const ENGAGED_EVENT_KEYWORDS = ["clicked", "replied", "received"];

/**
 * Engagement count at which a lead is logged as approaching the 400 KB DynamoDB
 * item ceiling. The array is unbounded by design; this makes the growth visible
 * before writes start failing.
 */
const ENGAGEMENT_COUNT_WARN_THRESHOLD = 500;

const engagementMatchesKeyword = (engagement: any): boolean => {
  const eventType = String(engagement?.eventType || "").toLowerCase();
  const eventData = String(JSON.stringify(engagement?.eventData || {})).toLowerCase();
  return ENGAGED_EVENT_KEYWORDS.some(
    (keyword) => eventType.includes(keyword) || eventData.includes(keyword)
  );
};

/**
 * Makes sure `lead.system` exists so a document-path SET under it cannot throw. Returns false when the
 * lead itself does not exist (the condition keeps a deleted row from being resurrected as a bare item).
 */
async function ensureLeadSystemMap(listId: string, leadId: string, caller: string): Promise<boolean> {
  try {
    await dynamodb.update({
      TableName: `${TABLE_PREFIX}AW-Leads`,
      Key: { listId, leadId },
      // `system` is a DynamoDB reserved keyword — confirmed live against a real table:
      // unescaped, this throws ValidationException, invisible to unit tests since they mock
      // dynamodb.update() and never validate expression syntax against the reserved-word list.
      UpdateExpression: 'SET #system = if_not_exists(#system, :emptyMap)',
      ExpressionAttributeNames: { '#system': 'system' },
      ExpressionAttributeValues: { ':emptyMap': {} },
      ConditionExpression: 'attribute_exists(leadId)',
    }).promise();
    return true;
  } catch (err) {
    if (isConditionalFailure(err)) return false;
    handleDynamoDbError(err, `${caller}:bootstrap`);
    throw err;
  }
}

// Ensure the User interface is exported
export interface User {
  /** Attribution receipt for a newly created Zoma account; not a tracking token. */
  zomaSignupReceipt?: { path: 'web' | 'mcp'; codeId: string | null };
  /** How many of this account's API keys were reported to the measurement service (capped, so a loop of mints cannot inflate the count). */
  zomaLiveKeysReported?: number;
  /** Set once, when a new Zoma account's first OAuth or device connection is reported. */
  zomaFirstConnectionReportedAt?: string | null;
  /** Set once, when an account's first device setup is reported. */
  zomaDeviceConnectionReportedAt?: string | null;
  userId: string;
  email: string;
  password: string;
  isOAuthUser: boolean;
  isAdmin: boolean;
  isActive: boolean;
  createdAt: string;
  lastLoginTime?: string;
  lastActiveAt?: string; // Updated when user creates a chat session (non-delegated); more accurate than lastLoginTime for DAU/WAU/MAU
  /** ENG-3128: answer to the Zoma "How familiar are you with ads?" question (see mcp/zomaAdsExperience.ts). */
  zomaAdsExperience?: string;
  zomaAdsExperienceAt?: string;
  /** The last Zoma browser connect that ended on a failure page; cleared by the next successful connect (see mcp/zomaConnectFailure.ts). */
  zomaLastConnectFailure?: { platform: string; title: string; message: string; at: string } | null;
  signupSource?: "password" | "oauth" | "waitlist" | "admin" | string; // How the account was created. Set at signup; do not mutate.
  funnelStatus?: string | null; // Admin-owned business funnel status for triage/prioritization.
  supportNote?: string;
  // ENG-720: set when a hard (5.x.x) bounce hits this account's own address.
  // Flag only — never gates login or deactivates the account.
  emailUndeliverable?: boolean;
  emailUndeliverableReason?: string;
  emailUndeliverableSource?: string;
  emailUndeliverableAt?: string;
  roles?: ("partner" | "customer" | "free" | "contractor")[];
  displayName?: string;
  emailNotificationsEnabled?: boolean; // Portal Settings > Preferences toggle (ENG-1316). Absent = enabled (default).
  emmaTipsEnabled?: boolean; // Portal Settings > Preferences toggle + tip-card "don't show again" (ENG-188). Absent = enabled (default).
  showModelCompare?: boolean; // Portal Settings > Preferences "Compare models" toggle (ENG-113). Display choice only — shows/hides the chat Compare button; entitlement and /compare enforcement are unaffected. Absent = shown (default).
  showIntegrationAccess?: boolean; // Portal Settings > Preferences "Integration access panel" toggle (ENG-2118). Display choice only — shows/hides the Connected Accounts card; /api/oauth/*/access-inventory still enforces org:accounts:read. Absent = shown (default).
  stripe_customer_id?: string;
  adAccount?: string; // Meta ad account ID
  emailDomain?: string; // @deprecated legacy single sending domain — kept for the task/subscriber-notification fallback sender (emailService.ts, dripSequenceWorker.ts legacyDefaultSender); CRM sending domains live in emailDomains[] (ENG-265)
  resendDomainId?: string; // @deprecated Resend domain ID paired with the legacy emailDomain above
  emailDomains?: Array<{ id: string; domain: string; status: string; addedAt: string }>; // Multiple verified Resend sending domains (ENG-265). id = Resend domain id.
  emailDomainList?: string[]; // Denormalized domain names from emailDomains[], kept in sync on every write — lets getUsersByEmailDomain's Scan filter with contains() instead of pulling every row into app memory.
  defaultSenderUsername?: string; // Default sender username (e.g., noreply)
  fromName?: string; // From name for emails
  slackChannel?: string; // @deprecated — use slackChannels. Kept for backward-compat reads.
  slackChannels?: string[]; // Slack channels configured for this user (agent tools are restricted to these)
  slackShipNotifyDisabled?: boolean; // When true, suppress the Slack ping when an item this user reported ships (shipNotifyService). Absent/false = enabled (default).
  // Channel-neutral messaging configuration (ENG-273). ADDITIVE — the slack* fields
  // above stay authoritative for users who have never configured a second channel,
  // and messagingChannelService.normalizeUserChannels() folds them in at READ time.
  // There is deliberately no migration or backfill: see that function's doc comment.
  messagingChannels?: Array<{
    channel: 'slack' | 'whatsapp';
    destination: string; // Slack channel id, or E.164 phone for WhatsApp
    enabled: boolean;
    optIn?: { at: string; source: string; verifiedAt?: string }; // Required before first send where the channel demands it; verifiedAt = proved control of the number
  }>;
  /**
   * Why this account has no WhatsApp number any more (ENG-273). Written when a number is
   * removed — by the customer's STOP, the customer in Settings, or an admin — and cleared
   * when a number is verified. Lets support see "Not connected, because STOP on <date>"
   * instead of a bare "Not connected". Display only: nothing decides delivery from it.
   */
  whatsappDisconnect?: { reason: 'stop' | 'customer' | 'admin'; at: string; last4?: string } | null;
  secrets?: Record<string, string>; // Encrypted per-user secrets (key → encrypted value)
  landerUtmDefault?: import("../utils/landerUtm").UtmConfig; // Customer-level UTM default for generated landers (ENG-724); read/write only via landerUtmStore
  seoDomains?: string[]; // SEO domains to track (e.g., ["example.com", "subdomain.example.com"])
  googleAnalyticsPropertyId?: string; // DEPRECATED: Google Analytics Property ID (numeric, e.g., 123456789) - use googleAnalyticsProperties instead
  googleAnalyticsProperties?: Array<{ propertyId: string; label: string }>; // Array of GA4 properties with labels
  gaFilteredDomains?: string[]; // Domains to exclude from Google Analytics (e.g., ["app.example.com", "admin.example.com"])
  clarityProjectId?: string; // DEPRECATED: Microsoft Clarity Project ID (e.g., ul13e4f7fe) - use clarityProjects instead
  clarityProjects?: Array<{ projectId: string; label: string }>; // Array of Clarity projects with labels
  productDomain?: string; // Product site domain for feature usage tracking (e.g., "app.example.com")
  funnelConfig?: {
    stages: Array<{
      name: string;
      eventName: string; // GA4 event name (e.g., "page_view", "button_click", "purchase")
      filterExpression?: string; // GA4 filter (e.g., "pagePath=~/pricing")
      color: string;
    }>;
  }; // User journey funnel configuration for SEO analytics
  googleDriveFolders?: Array<{ folderId: string; name: string }>; // Google Drive shared folder IDs
  cmsType?: "Basehub" | "Webflow" | "WordPress"; // CMS Type for blog publishing
  companyName?: string;
  slackConnectStatus?: "disabled" | "skipped" | "created" | "failed";
  slackConnectChannelId?: string;
  slackConnectInvitedAt?: string;
  slackConnectAttemptedAt?: string;
  slackConnectInviteEmail?: string;
  slackConnectInviteId?: string;
  slackConnectError?: string | null;
  memoryEnabled?: boolean; // Whether Emma's long-term memory is enabled (default: true)
  useCaseCategories?: string[];
  emmaHelpInterests?: string[]; // Onboarding multi-select: what user wants Emma to help with (e.g., "brand", "paid_ads", "founder_led_sales")
  emmaHelpInterestsSetAt?: string; // ISO timestamp when the user first saved their interests
  fathomOnboardingIngestions?: Array<Record<string, unknown>>; // Review-first Fathom sales/prospect-call onboarding context ledger
  fathomDraftAccount?: boolean; // System-created disabled account from Harsha-owned Fathom onboarding automation.
  fathomDraftStatus?: "needs_review" | "approved" | "discarded" | string;
  fathomReviewOwnerUserId?: string;
  fathomSourceRecordingId?: string;
  fathomSourceRecordingUrl?: string;
  fathomSourceContactEmail?: string;
  fathomSourceContactName?: string;
  fathomSourceWebsite?: string;
  /**
   * Onboarding event log — appended to by POST /api/onboarding/events. Used
   * by the Lifecycle Drip Phase 1 feature to derive `onboardingStage`. Each
   * entry is the event name, server-side timestamp, and optional payload.
   * Capped to the last 50 events to keep the User record bounded; older
   * events are dropped FIFO.
   */
  onboardingEvents?: Array<{
    event: string;
    ts: string;
    data?: Record<string, unknown>;
  }>;
  /**
   * Derived onboarding stage, recomputed from `onboardingEvents` every time
   * a new event is recorded. Not stored as source-of-truth — rebuildable
   * from the event log via `deriveOnboardingStage` (utils/onboardingStage).
   * Persisted so Dynamo queries can filter by stage without replaying the log.
   */
  onboardingStage?: string;
  /**
   * Lifecycle Drip — Phase 4. When `true`, the drip executor MUST NOT send
   * this user any drip campaign email, regardless of segment match. Set by
   * the per-user unsubscribe flow (future: `POST /api/drip/unsubscribe`).
   */
  dripUnsubscribed?: boolean;
  /**
   * ENG-3133. ISO time the user unsubscribed from the weekly Zoma ad-performance email. When set, the weekly
   * report job MUST NOT email this user. Scoped to that one email: it changes nothing else (no other mail, no
   * Zoma access). Absent = subscribed.
   */
  zomaWeeklyReportOptOutAt?: string;
  onboardingProgress?: Record<string, boolean>; // Checklist step completion state (stepId → true)
  onboardingDismissed?: boolean; // Whether the user has dismissed the onboarding checklist
  /**
   * Onboarding v2 Phase 1 — brand build async status.
   * Set to 'building' when the onboarding flow kicks off brand extraction,
   * flipped to 'ready' when `brandGuidelines` is next written, or 'failed'
   * on timeout/error. The UI renders a status pill based on this value so
   * latency-hiding question screens (Phase 2) can proceed in parallel.
   */
  brandBuildStatus?: "building" | "ready" | "failed";
  /** ISO timestamp when the async brand build was kicked off. */
  brandBuildStartedAt?: string;
  /** ISO timestamp when the build terminated (ready or failed). */
  brandBuildCompletedAt?: string;
  /** Wall-clock duration in ms from start to completion. Used for p50/p99 metrics. */
  brandBuildDurationMs?: number;
  /** Error message if `brandBuildStatus === 'failed'`. Surfaced to the graceful-fallback UI. */
  brandBuildError?: string;
  /**
   * Onboarding v2 Phase 4 — ad creative generation async status.
   * Separate state machine from brandBuildStatus because the two runs are
   * concurrent during Phase 3→4 transition and have different timeout
   * budgets. See `backend/src/services/adGenStatusService.ts`.
   */
  adGenStatus?: "generating" | "ready" | "failed";
  /** ISO timestamp when ad-gen was kicked off. */
  adGenStartedAt?: string;
  /** ISO timestamp when ad-gen terminated (ready or failed). */
  adGenCompletedAt?: string;
  /** Wall-clock duration in ms. Used for p50/p99 metrics. */
  adGenDurationMs?: number;
  /** Error message if `adGenStatus === 'failed'`. */
  adGenError?: string;
  /**
   * Persisted ad variants from the last successful generation. Rendered by
   * the Phase 4 reveal UI. Array is capped at MAX_AD_VARIANTS (3) and each
   * field is length-bounded — see `sanitizeAdVariants` for the contract.
   */
  adGenVariants?: Array<{
    id: string;
    headline: string;
    primaryText: string;
    cta: string;
    imageUrl?: string;
  }>;
  /**
   * Onboarding Epic — per-step state machines.
   *
   * Five concurrent state machines that each track one async step the
   * onboarding flow can fire (ICP, competitor, creative direction, ad
   * image, ad copy). The legacy single-axis `adGenStatus` mixed image +
   * copy in one machine; this Epic splits each axis so a single failure
   * doesn't block the others, and each screen can drive the step it hides
   * without guessing what's already in flight.
   *
   * Each axis has the same shape (status / startedAt / completedAt /
   * durationMs / error / result), tracked in its own pure state-machine
   * module under `services/{axis}StatusService.ts` and exposed via
   * `routes/onboardingSteps.ts`. Result types are loose `unknown[]`-ish
   * structures so the LLM-output boundary can tighten them without
   * churning persistence types every prompt iteration.
   *
   * State values: idle | running | ready | failed.
   *   idle      — never started OR explicit reset
   *   running   — async work in flight
   *   ready     — terminal: result populated
   *   failed    — terminal: error populated
   *
   * See:
   *   - icpStatusService.ts        (5 personas)
   *   - competitorStatusService.ts (per-icp targeting briefs)
   *   - creativeDirStatusService.ts (concepts + copy angles + archetypes)
   *   - adImageStatusService.ts    (3 image variants)
   *   - adCopyStatusService.ts     (3 copy variants with variety tags)
   */
  // ── ICP axis ──
  icpStatus?: "idle" | "running" | "ready" | "failed";
  icpStartedAt?: string;
  icpCompletedAt?: string;
  icpDurationMs?: number;
  icpError?: string;
  icpResult?: Array<{
    name: string;
    pain: string;
    desire: string;
    objection: string;
    meta_targeting_brief: string;
  }>;
  // ── Competitor axis ──
  competitorStatus?: "idle" | "running" | "ready" | "failed";
  competitorStartedAt?: string;
  competitorCompletedAt?: string;
  competitorDurationMs?: number;
  competitorError?: string;
  competitorResult?: {
    per_icp: Array<{
      icp_id: string;
      competitor_names: string[];
      offer_angles: string[];
      meta_targeting_brief: string;
    }>;
  };
  // ── Creative direction axis ──
  creativeDirStatus?: "idle" | "running" | "ready" | "failed";
  creativeDirStartedAt?: string;
  creativeDirCompletedAt?: string;
  creativeDirDurationMs?: number;
  creativeDirError?: string;
  creativeDirResult?: {
    concepts: string[];
    copy_angles: string[];
    format_archetypes: string[];
  };
  // ── Ad image axis ──
  adImageStatus?: "idle" | "running" | "ready" | "failed";
  adImageStartedAt?: string;
  /** Per-run nonce identifying the run that owns the axis — see AdImageStatusFields. */
  adImageRunId?: string;
  adImageCompletedAt?: string;
  adImageDurationMs?: number;
  adImageError?: string;
  adImageResult?: {
    variants: Array<{
      id: string;
      imageUrl: string;
      prompt: string;
    }>;
  };
  // ── Ad copy axis ──
  adCopyStatus?: "idle" | "running" | "ready" | "failed";
  adCopyStartedAt?: string;
  adCopyCompletedAt?: string;
  adCopyDurationMs?: number;
  adCopyError?: string;
  adCopyResult?: {
    variants: Array<{
      id: string;
      headline: string;
      primaryText: string;
      cta: string;
      variety: string;
    }>;
  };
  // ── Ad variant ratings (Phase 4 "Ads Tinder" swipe UI) ──
  // Append-only log of like/reject decisions per variant. Capped at 50.
  // Used by the LLM regen prompts to bias future variants away from
  // rejected directions. See `adVariantRatingService.ts`.
  adVariantsRated?: Array<{
    variantId: string;
    rating: "like" | "reject";
    ratedAt: string;
  }>;
  /**
   * How new landing pages are organized when the agent doesn't target a specific
   * site. `unified` (default): add the page to the user's existing site as a route
   * — cheap (no new repo/project, shares the subdomain). `separate`: each new
   * campaign gets its OWN site/subdomain — more costly (a fresh v0 generation +
   * repo + project). Cost-safe default is `unified`; users who want distinct
   * campaign URLs (e.g. Empathia) opt into `separate`. The agent can still override
   * per request. Only consulted when DURABLE_LANDING_GENERATION is on.
   */
  landingSiteMode?: "unified" | "separate";
  /**
   * ENG-328 — mandatory onboarding design-system scrape, async status.
   * Same idle|running|ready|failed shape as the Onboarding Epic axes above,
   * but — like brandGuidelines below — resolved org-first via
   * resolveOrgProfileField, since a design system is an ORG/account-level
   * artifact (one website per account) and a second org member joining an
   * already-onboarded account must never re-trigger it (ProtectedRoute
   * already skips onboarding entirely for any user with orgId set; this axis
   * follows the same convention rather than introducing a new one).
   */
  designSystem?: {
    status: "idle" | "running" | "ready" | "failed";
    startedAt?: string;
    completedAt?: string;
    durationMs?: number;
    error?: string;
    /**
     * Whether design.md came from a real scrape or the manual-fallback path
     * (built from brandGuidelines when the scrape genuinely couldn't
     * succeed — no website, site down, bot-walled). Both terminal states set
     * status: 'ready', matching how brandGuidelines makes no distinction
     * between a scraped and a manually-typed brand.
     */
    source?: "scrape" | "manual_fallback";
    /** KB task holding design.md — set on first successful write so re-runs
     * upsert in place instead of creating a duplicate-named entry. */
    kbTaskId?: string;
  };
  brandGuidelines?: {
    brandData: {
      brandName: string;
      tagline: string;
      valueProposition?: string;
      domain?: string;
      primaryColor: string;
      primaryColorEnd: string;
      secondaryColor: string;
      fontFamily: string;
      toneOfVoice: string;
      keyMessages: string[];
      brandValues: string[];
      targetAudience: string;
      brandPersonality: string;
      isGradient: boolean;
      founders: Array<{
        name: string;
        jobTitle: string;
        styleTone: string;
        signaturePosts: string;
      }>;
    };
    attachments: Array<{
      type: string;
      url: string;
      key: string;
      filename: string;
    }>;
    createdAt: string;
    updatedAt: string;
    /**
     * Opaque identity of the write that produced this value, stamped by
     * the asset-delete, brand-route and fill-only population writes. `updatedAt` is millisecond
     * granular and every other brand writer mints its own, so two writes can
     * share a stamp; pairing it with a revision lets a conditional write
     * identify the exact value it read. Absent on anything written by another
     * path, which those conditions match explicitly.
     */
    rev?: string;
  };
  marketStrategy?: {
    businessOverview: string;
    competitors: Array<{
      name: string;
      description: string;
    }>;
    icp: Array<{
      title: string;
      description: string;
      valueProposition: string;
      buyerPersonas: string[];
      // Per-persona LLM-extracted lead-search filter cache (ENG-1955
      // follow-up) — see routes/crm.ts's GET /icp/filters.
      extractedFilters?: {
        cacheKey: string;
        cacheVersion: number;
        variants: unknown[];
        generatedAt: string;
      };
    }>;
    createdAt: string;
    updatedAt: string;
    // Bumped only by a write that actually changes `icp` (ENG-1955 follow-up)
    // — kept distinct from `updatedAt`, which every marketStrategy write
    // bumps regardless of which field changed. routes/crm.ts's staleness
    // check relies on this to avoid treating an unrelated competitors/
    // businessOverview edit (or a system copy/mirror of icpResult) as a
    // genuine ICP correction. Optional because records written before this
    // field existed won't have it — callers must fall back to `updatedAt`.
    icpUpdatedAt?: string;
  };
  startupProfiles?: Array<{
    id: string;
    companyName: string;
    industry: string;
    companySize: string;
    targetMarket: string;
    currentChallenges: string;
    goals: string;
    createdAt: string;
    updatedAt: string;
  }>;
  /**
   * Onboarding v2 — value proposition the user committed to on the
   * BrandReview gate screen (between dataGathering and adReveal).
   * Stored separately from `marketStrategy.icp[].valueProposition` because
   * it represents the brand-level value prop, not a per-ICP one.
   */
  valueProp?: string;
  introductionEmailSent?: string; // ISO date when the team introduction email was sent
  resetPasswordToken?: string;
  resetPasswordExpires?: string;
  /**
   * Monotonic session generation counter. Embedded as `sv` in every issued JWT.
   * Incremented on any successful password change (authenticated change-password
   * or reset-via-token) so that all previously-issued tokens — i.e. sessions on
   * other devices — are rejected by the auth middleware. Absent = 0.
   */
  sessionVersion?: number;
  /**
   * Monotonic revocation counter for DELEGATE tokens minted against this user
   * (admin/contractor "access as customer"). Embedded as `dte` in every delegate
   * token. Bumping it rejects every outstanding delegate token for this user
   * without touching their own sessions — which `sessionVersion` cannot do, since
   * that would log the customer out of their own devices as a side effect of a
   * support-access cleanup. Absent = 0. See ENG-1506.
   */
  delegateTokenEpoch?: number;
  /**
   * Set when the account is created with a system-generated initial password
   * (e.g. admin creating a user from the waitlist). The user MUST set their own
   * password before this timestamp; the initial secret cannot become a
   * long-term password. Login is rejected once `Date.now()` passes this value
   * (see the login controller). Set to `null` to clear it when the user sets
   * their own password (updateUser only persists `null`, it skips `undefined`).
   */
  tempPasswordExpires?: string | null;
  /**
   * True while the account still holds its system-generated initial password.
   * Surfaced to the frontend (via /login and /me) so it can force an immediate
   * password change. Cleared when the user sets their own password.
   */
  mustChangePassword?: boolean;
  subscriptionType?: string | null; // Subscription type for customer-portal users (defaults to "Free")
  tokenUsage?: {
    month: string;        // "YYYY-MM" format for current tracking month
    totalTokens: number;  // cumulative tokens used this month
    totalCost: number;    // cumulative cost in USD this month
    resetDate: string;    // ISO date of next monthly reset
  };
  tokenUsageHistory?: Array<{
    month: string;       // "YYYY-MM" format
    totalTokens: number;
    totalCost: number;
  }>;                    // Up to 24 past months of usage, oldest first
  tokenAllowanceBonus?: number; // One-time bonus tokens granted by admin (resets on monthly reset)
  /** Monthly purchase/migration credits. Raw provider spend remains in tokenUsage. */
  llmUsageCredits?: MonthlyLlmUsageCredits;
  /**
   * ENG-668: the previous month's credit ledger, kept when a new month's first write replaces
   * `llmUsageCredits` — month-end PAYG settlement measures the closed month against it. One month only.
   */
  llmUsageCreditsClosed?: MonthlyLlmUsageCredits;
  /** ENG-668: pay-as-you-go overage opt-in. Billing owners only; absent = never opted in. */
  paygOverage?: PaygOverageSettings;
  /** ENG-668 PR-2: month-end PAYG settlement records by UTC `YYYY-MM` (last 12 months). Never sent to customers. */
  paygSettlements?: PaygSettlements;
  stripe_subscription_id?: string; // Stripe subscription ID
  subscription_status?: string; // Stripe subscription status: active, trialing, past_due, canceled, canceling
  current_period_end?: string; // ISO date of current billing period end
  has_payment_method?: boolean; // Whether customer has a payment method on file in Stripe
  subscription_amount?: number; // Most recent invoice amount paid, in cents (e.g. 4900 = $49.00)
  /**
   * Active Stripe coupon/discount applied to the subscription (e.g., 90% off for 6 months).
   * Synced from the subscription's first listed `discounts` entry (Basil; the
   * legacy subscription.discount is a fallback) on all webhook and reconcile paths.
   * Set to null when the discount is removed from the subscription.
   */
  activeOffer?: {
    couponId: string;
    couponName: string | null;
    percentOff: number | null;
    amountOff: number | null; // in cents
    duration: 'forever' | 'once' | 'repeating';
    durationInMonths: number | null; // only set when duration = 'repeating'
    endsAt: string | null; // ISO date when the discount expires (from the discount's `end`)
  } | null;
  /**
   * A scheduled subscription change queued in Stripe (e.g., scheduled downgrade
   * from Pro to Starter that takes effect at period_end). Cached here from
   * subscription_schedules so the UI can surface it without hitting Stripe on
   * every /auth/me. Cleared when: (a) the schedule fires (webhook → schedule.completed),
   * (b) the user explicitly cancels it via /api/stripe/cancel-scheduled-downgrade,
   * or (c) the schedule is released/canceled for any other reason (webhook).
   */
  scheduledChange?: {
    stripeScheduleId: string;
    toPriceId: string;
    toTier: string; // e.g., "Starter"
    effectiveAt: string; // ISO 8601
  } | null;
  /**
   * Stripe Connect OAuth — customer-authorized read-only access to their own
   * Stripe account. Used to enrich CRM contacts with the customer's live
   * billing data (not AgentWeb's platform billing).
   *
   * Tokens are encrypted at rest via utils/stripeConnectCrypto.encryptConnectToken.
   * Never log or return the encrypted values to the client.
   */
  stripeConnectedAccountId?: string; // acct_xxx of the connected Stripe account
  stripeConnectedAt?: string; // ISO datetime when OAuth was completed
  stripeConnectAccessToken?: string; // AES-256-GCM encrypted
  stripeConnectRefreshToken?: string; // AES-256-GCM encrypted
  stripeConnectScope?: string; // Granted scope, expected: "read_only"
  stripeConnectMode?: 'live' | 'test'; // Which Stripe mode the connection was made in
  connected_accounts?: Array<{
    platform: 'linkedin' | 'facebook'
    | 'meta' | 'twitter' | 'instagram' | 'hubspot' | 'attio' | 'fathom' | 'gmail' | 'outlook' | 'youtube' | 'clickup' | 'slack';
    account_id: string;
    account_name: string;
    config: {
      account_type: 'personal' | 'company_page' | 'bot';
      team_id?: string;
      profile_id?: string;
      page_id?: string;
      organization_id?: string;
      access_token: string;
      refresh_token?: string;
      token_expires_at: number;
      scopes: string[];
    };
    /** Per-account automated engagement settings (inline on the account) */
    engagementSettings?: {
      // POST ENGAGEMENT — OWNER ROLE
      /** Allow others to engage on my posts */
      enablePostDiscovery: boolean;
      /** Which actions this account's posts can receive from other engagers */
      preferredActions: ('like' | 'comment')[];
      /** Incoming cap: max likes this account's posts can receive per post */
      maxLikesPerPost: number;
      /** Incoming cap: max comments this account's posts can receive per post */
      maxCommentsPerPost: number;
      /** Spread engagements randomly within this window (minutes) */
      engagementWindowMinutes: number;

      // POST ENGAGEMENT — ENGAGER ROLE
      /** Allow this account to engage on others' posts */
      enableAsPostEngager: boolean;

      // COMMENT ENGAGEMENT — OWNER ROLE
      /** Allow others to engage on comments on my posts */
      enableCommentDiscovery: boolean;
      /** Which actions others can take on comments on my posts */
      commentPreferredActions: ('like' | 'reply')[];
      /** Max likes each comment on my posts can receive */
      maxCommentLikesPerPost: number;
      /** Max replies each comment on my posts can receive */
      maxCommentRepliesPerPost: number;
      /** Spread comment engagements randomly within this window (minutes) */
      commentEngagementWindowMinutes: number;

      /** Personality/tone for auto-generated comments and replies */
      personality?: {
        /** Selected preset tones (e.g. "funny", "visionary") */
        presets: string[];
        /** Free-text custom personality description */
        custom?: string;
      };
    };
    /** When true, org members can see and use this account. Default: false (private). */
    sharedWithOrg?: boolean;
    created_at: string;
    updated_at: string;
  }>;
  allowedPages?: string[];
  allowedSkills?: string[];
  orgId?: string;
  /**
   * Authority within `orgId`. Every role is plural — an org may have N owners and
   * N admins — so that no single departure can strand an org. Authorization
   * decisions go through `services/orgAuthz.ts`, never through a direct comparison
   * here.
   *
   * This is NOT the billing signal. Which member the subscription and pooled quota
   * resolve to is `Organization.ownerUserId` (the primary owner); use
   * `orgAuthz.isBillingRoot` / `inheritsOrgBilling`. Testing this field for
   * "member" as a stand-in for "not the owner" breaks silently as soon as a third
   * role exists — an admin is neither, and would fall through to their own empty
   * subscription.
   */
  orgRole?: OrgRole;
  // Set when an org owner invites this email; cleared when invite is accepted or cancelled.
  // Used to redirect users straight to accept-invite instead of onboarding.
  // null is used by updateUser to explicitly remove the field from DynamoDB.
  pendingOrgInvite?: { orgId: string; inviteToken: string } | null;
  /**
   * Attribution — forward-compatible with a future UserTouches timeline table.
   * firstTouch is set once at signup and never mutated; lastTouch refreshes on
   * each login where the client sends new attribution data.
   * Top-level utmSource / utmMedium are denormalized from firstTouch for cheap
   * channel-attribution queries without scanning the blob.
   */
  firstTouch?: import("../types/attribution").AttributionTouch;
  lastTouch?: import("../types/attribution").AttributionTouch;
  /** The measured zomamcp.com visit this ZOMA account came from (zomaAdEvents.ts); null removes it. */
  zomaAdVisit?: { vid: string; utm: Record<string, string> } | null;
  utmSource?: string;
  utmMedium?: string;
  /** Denormalized from firstTouch.clickIds — see utils/leadSchema.ts (ENG-1176). */
  clickIds?: Record<string, string>;
  /**
   * Saved CRM views — user's customized filter+sort combinations applied
   * to the /crm dashboard tabs. Built-in presets are injected by the
   * savedViews route and NOT persisted here (isPreset views are returned
   * from code, never written). Only user-saved views are stored.
   * See `backend/src/routes/crm.ts` saved-views endpoints.
   */
  savedViews?: Array<{
    viewId: string;
    name: string;
    scope: 'inbox' | 'working' | 'paying' | 'all';
    filters?: Record<string, any>;
    sort?: string;
    isPreset?: false; // user-saved views are never preset
    createdAt: string;
  }>;
  /**
   * Eager DAG onboarding pipeline — Phase 2.
   *
   * Replaces the per-axis status fields (icpStatus / competitorStatus /
   * creativeDirStatus / adImageStatus / adCopyStatus) with a unified
   * record per pipeline step. Each step carries an `inputsHash` for
   * dedup, a `generation` counter for cancel-and-replace concurrency,
   * and a `provenance` field so user-authored data is never overwritten
   * by anticipated runs.
   *
   * Read by `OnboardingPipelineOrchestrator.reconcile()` (services/
   * onboardingPipelineOrchestrator.ts). Writes are gated on the
   * `useEagerPipeline` field below + the env-level
   * `EAGER_ONBOARDING_PIPELINE_ENABLED` flag — when both are off, this
   * field is never read or written and the legacy per-axis status
   * machinery owns onboarding state.
   *
   * Sub-task 2 of the Eager DAG epic refactors the existing
   * `onboardingXService` files to delegate to the orchestrator rather
   * than cross-call each other. Sub-task 3 wires the FE polling hooks
   * to read `steps` instead of the per-axis status fields. This
   * sub-task (1) only adds the schema + the orchestrator service.
   */
  steps?: {
    brandDna?: import("./onboardingPipelineOrchestrator").StepRecord<unknown>;
    icp?: import("./onboardingPipelineOrchestrator").StepRecord<unknown>;
    competitor?: import("./onboardingPipelineOrchestrator").StepRecord<unknown>;
    creativeDir?: import("./onboardingPipelineOrchestrator").StepRecord<unknown>;
    adImage?: import("./onboardingPipelineOrchestrator").StepRecord<unknown>;
    adCopy?: import("./onboardingPipelineOrchestrator").StepRecord<unknown>;
  };
  /**
   * Per-user opt-in for the eager DAG onboarding pipeline. When `true`,
   * `OnboardingPipelineOrchestrator.reconcile()` runs even if the
   * env-level `EAGER_ONBOARDING_PIPELINE_ENABLED` flag is off. Lets us
   * roll the orchestrator out per-user before flipping it globally.
   * Default `undefined` / falsy = legacy per-axis status flow.
   */
  useEagerPipeline?: boolean;
  /** Admin-written retention note for this client. Written via POST /api/client-health/:clientId/notes. */
  clientHealthNote?: string;
}

export interface Organization {
  /** ENG-3414: dark by default; no setter or migration. */
  paidAdsDashboardEnabled?: boolean;
  modelRoles?: import('./modelRoles').ModelRoles;
  leadNotifications?: LeadNotificationsConfig;
  hotLeadCall?: import('./hotLeadCallConfig').HotLeadCallConfig;
  /** System-managed pending team-member phone verification (hash only); see services/voice/memberVerification.ts. */
  hotLeadCallVerification?: import('./voice/memberVerification').HotLeadCallVerification;
  /** System-managed purchase/release history (cost caps); same family as hotLeadCallVerification, see services/voice/numberProvisioning.ts. */
  hotLeadCallProvisioning?: import('./voice/numberProvisioning').HotLeadCallProvisioning;
  /**
   * Optimistic-concurrency counter for owner-losing operations. Absent until
   * the first one; see orgDb.claimOwnerChange.
   */
  ownerEpoch?: number;
  /**
   * ENG-3394: opt-in for automatic continuation of a portal /generate turn that hit its time cap
   * mid-request. Absent/false (the default) = today's behaviour. There is no setter route yet.
   */
  portalTimeoutResumeEnabled?: boolean;
  orgId: string;
  name: string;
  ownerUserId: string;
  brandGuidelines?: User["brandGuidelines"];
  designSystem?: User["designSystem"];
  marketStrategy?: User["marketStrategy"];
  startupProfiles?: User["startupProfiles"];
  connected_accounts?: User["connected_accounts"];
  seoDomains?: string[];
  cmsType?: "Basehub" | "Webflow" | "WordPress";
  emailDomain?: string;
  fromName?: string;
  slackChannel?: string;
  googleAnalyticsProperties?: Array<{ propertyId: string; label: string }>;
  primaryAnalyticsPropertyId?: string; // Explicit primary GA4 property (must be one of googleAnalyticsProperties)
  gaFilteredDomains?: string[]; // Domains to exclude from Google Analytics
  clarityProjects?: Array<{ projectId: string; label: string }>; // Microsoft Clarity projects
  productDomain?: string; // Product site domain for feature usage tracking
  /**
   * Migration marker. Absent → analytics config has never been written to this
   * Organization record; resolveAnalyticsConfig() falls back to the owner's user
   * record. "migrated" → set by the migration script. "self" → set by a
   * self-service or admin save. When present, the Org record is authoritative
   * (including empty arrays).
   */
  analyticsConfigSource?: "migrated" | "self";
  googleDriveFolders?: Array<{ folderId: string; name: string }>;
  pendingInvites?: Array<{
    email: string;
    inviteToken: string;
    invitedAt: string;
    invitedBy: string;
  }>;
  /**
   * Owner opt-in: when true, new signups whose email domain matches
   * autoJoinDomain create a pendingDomainJoinRequest and email the owner for
   * approval, instead of requiring an explicit invite. autoJoinDomain is
   * always derived server-side from the owner's own email domain — never
   * client-supplied — so an owner can't claim a domain they don't belong to.
   */
  autoJoinEnabled?: boolean;
  autoJoinDomain?: string;
  pendingDomainJoinRequests?: Array<{
    userId: string;
    email: string;
    requestedAt: string;
    requestToken: string;
  }>;
  createdAt: string;
  updatedAt: string;
  shareSettings?: OrgShareSettings;
  /**
   * Admin-controlled: when true, org members inherit the org owner's analytics
   * configuration (GA4 properties, gaFilteredDomains, productDomain, seoDomains,
   * clarityProjects). Set only by the platform admin via
   * PATCH /api/admin/orgs/:orgId/analytics-sharing. Default: undefined/false.
   */
  shareAnalyticsWithOrg?: boolean;
  secrets?: Record<string, string>; // Encrypted per-org secrets (key → encrypted value)
  orgMemoryEnabled?: boolean; // Whether org-wide Emma memory is enabled (default: true)
  /**
   * Seat-based billing (ENG-TBD). Number of paid extra seats beyond the
   * owner's tier's free base (see orgSeatService.baseSeatsForTier). This is a
   * mirror of the Stripe subscription's seat line-item quantity, kept in sync
   * by the billing webhook — never incremented/decremented directly on
   * member join/leave. Absent/0 = no extra seats purchased.
   */
  purchasedExtraSeats?: number;
  /**
   * Hot lead calls add-on (ENG-2783): mirror of the flat $70/month subscription item on the org owner's Stripe
   * subscription, written only by the billing webhook (hotLeadCallBillingService.mirrorHotLeadCallBilling).
   * Absent = never subscribed. Read by hotLeadCallEntitlement when HOT_LEAD_CALL_BILLING_REQUIRED=true.
   */
  hotLeadCallBilling?: HotLeadCallBilling;
}

export interface HotLeadCallBilling {
  itemId: string;
  status: 'active' | 'past_due' | 'canceled';
  updatedAt: string;
}

export interface OrgShareSettings {
  knowledgeBase: { enabled: boolean; editors: string[] };
  htmlTemplates: { enabled: boolean; editors: string[] };
  landingPages: { enabled: boolean; editors: string[] };
  workPlans: { enabled: boolean; editors: string[] };
  skills: { enabled: boolean; editors: string[] };
  analytics: { enabled: boolean; editors: string[] };
  crm?: { enabled: boolean; editors: string[] };
  // Always shared with org—only editors are configurable, enabled is implicit
  brandGuidelines: { editors: string[] };
  marketingStrategy: { editors: string[] };
}

interface UserInteraction {
  id: string;
  question: string;
  response?: string;
  status: "pending" | "answered";
  timestamp: number;
}

interface TaskAttachment {
  url: string;
  key: string;
  filename: string;
  uploadedAt: string;
}

interface TaskTemplate {
  templateId: string;
  userId: string;
  name: string;
  description: string;
  prompt: string;
  parameters: string[];
  nameParameter: string | null;
  isInteractive: boolean;
  isDeepResearch: boolean;
  isComplexTask?: boolean;
  extractPageContent?: boolean;
  outputAsJson?: boolean;
  outputAsHtml?: boolean;
  emailFriendlyHtml?: boolean;
  repairImageEmbedding?: boolean;
  published: boolean;
  createdAt: string;
  updatedAt: string;
  category?: string;
  selectedLLMs?: string[];
  useSharedBrowser?: boolean;
  turnOffHeadless?: boolean;
  useKnowledgeBase?: boolean;
  updateKnowledgeBase?: boolean;
  updateLeadList?: boolean;
  createVideo?: boolean;
  requireApproval?: boolean;
  slackChannel?: string;
  isAgenticDevMode?: boolean;
}

interface UserWithCounts extends User {
  taskCount: number;
  workflowCount: number;
  chatSessionCount?: number;
}

/**
 * Registration/premium status for a single email, as returned by
 * userDb.getRegistrationStatusByEmails. One entry per input email (registered
 * or not) so callers (the funnel report, the get_registration_status agent
 * tool) can join the result back onto a list of CRM lead emails.
 */
export interface RegistrationStatus {
  email: string;
  /** True iff a (non-deleted) AW-Users record exists for this email. */
  registered: boolean;
  /** True iff the user's subscription is active or trialing. */
  isPremium: boolean;
  userId?: string;
  createdAt?: string;
  subscriptionType?: string | null;
  subscriptionStatus?: string;
  /**
   * Live count of the user's (non-archived) chat sessions. Only populated when
   * the caller passes { includeChatSessionCount: true } — it costs one COUNT
   * query per registered user, so it's opt-in. Lets the funnel report compute
   * the "Usage/Active" stage from this single join instead of scraping the admin
   * page or reading a customFields copy. Absent for unregistered emails.
   */
  chatSessionCount?: number;
}

/**
 * ENG-3401: the domains written on an account's record, from the raw fields: also a Fathom draft account's (whose record grants nothing, but whose claims and
 * holder rows must still be freed when it is deleted).
 */
async function sendingDomainsOfAccount(user: User): Promise<string[]> {
  if (!user.emailDomain && !user.emailDomains?.length) return [];
  const { ownedSendingDomains } = await import('./senderAddressPolicy');
  return [...ownedSendingDomains({ emailDomain: user.emailDomain, emailDomains: user.emailDomains })];
}

export class UserDB {
  private docClient: AWS.DynamoDB.DocumentClient;
  private tableName: string;

  constructor() {
    this.docClient = dynamodb;
    this.tableName = `${TABLE_PREFIX}AW-Users`;
  }

  private handleError(error: any, operation: string) {
    console.error(`DynamoDB ${operation} error:`, error);
    if (error.code === "ValidationException") {
      throw new Error(`Validation error during ${operation}: ${error.message}`);
    } else if (error.code === "ResourceNotFoundException") {
      throw new Error(`Table not found during ${operation}: ${error.message}`);
    } else if (error.code === "AccessDeniedException") {
      throw new Error(`Access denied during ${operation}: ${error.message}`);
    } else {
      throw new Error(`Error during ${operation}: ${error.message}`);
    }
  }

  private async getChatSessionCount(userId: string): Promise<number> {
    let totalCount = 0;
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined =
      undefined;

    do {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: CHAT_SESSIONS_TABLE,
        IndexName: "UserIdIndex",
        KeyConditionExpression: "userId = :userId",
        Select: "COUNT",
        ExpressionAttributeValues: {
          ":userId": userId,
          ":archivedFalse": false,
        },
        FilterExpression:
          "(attribute_not_exists(archived) OR archived = :archivedFalse)",
      };

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await this.docClient.query(params).promise();
      totalCount += result.Count || 0;
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    return totalCount;
  }

  async getUserChatSessions(userId: string, days: number = 30): Promise<Array<{
    sessionId: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    portalType?: string;
    sessionType?: string;
    delegateInfo?: { adminUserId: string; adminEmail: string; isDelegated: boolean };
  }>> {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    const results: Array<{
      sessionId: string;
      title: string;
      createdAt: string;
      updatedAt: string;
      portalType?: string;
      sessionType?: string;
      delegateInfo?: { adminUserId: string; adminEmail: string; isDelegated: boolean };
    }> = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined = undefined;

    do {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: CHAT_SESSIONS_TABLE,
        IndexName: "UserIdIndex",
        KeyConditionExpression: "userId = :userId AND updatedAt >= :since",
        ProjectionExpression: "sessionId, title, createdAt, updatedAt, portalType, sessionType, delegateInfo",
        ExpressionAttributeValues: {
          ":userId": userId,
          ":since": since,
          ":archivedFalse": false,
        },
        FilterExpression: "(attribute_not_exists(archived) OR archived = :archivedFalse)",
        ScanIndexForward: false,
      };

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await this.docClient.query(params).promise();
      for (const item of result.Items || []) {
        results.push({
          sessionId: item.sessionId,
          title: item.title || "Untitled Session",
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
          portalType: item.portalType,
          sessionType: item.sessionType,
          delegateInfo: item.delegateInfo,
        });
      }
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    // Sort by updatedAt descending (most recent first)
    results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    return results;
  }

  async createUser(
    email: string,
    userId: string,
    password: string,
    isOAuthUser: boolean = false,
    isAdmin: boolean = false,
    roles: ("partner" | "customer" | "free")[] = ["partner"],
    displayName?: string,
    googleId?: string,
    stripe_customer_id?: string,
    companyName?: string,
    useCaseCategories?: string[],
    attribution?: import("../types/attribution").AttributionTouch
  ): Promise<User | undefined> {
    const itemToCreate: any = {
      userId,
      email: email.toLowerCase(),
      password,
      isOAuthUser,
      isAdmin,
      isActive: true,
      createdAt: new Date().toISOString(),
      roles,
    };

    if (displayName) {
      itemToCreate.displayName = displayName;
    }
    if (googleId) {
      itemToCreate.googleId = googleId;
    }
    if (stripe_customer_id) {
      itemToCreate.stripe_customer_id = stripe_customer_id;
    }
    if (companyName) {
      itemToCreate.companyName = companyName;
    }
    if (useCaseCategories && useCaseCategories.length > 0) {
      itemToCreate.useCaseCategories = useCaseCategories;
    }

    const params = {
      TableName: this.tableName,
      Item: itemToCreate,
      ConditionExpression: "attribute_not_exists(email)",
    };

    try {
      await this.docClient.put(params).promise();
      void import('./zomaActivationEvents').then(m => m.emitActivationSignup(userId, itemToCreate.email, itemToCreate.createdAt)).catch(() => undefined);
      // Fire-and-forget CRM signal (B2). Never awaited — signup latency must not
      // depend on AW-ContactEvents. Errors are swallowed inside onUserSignup.
      void onUserSignup({
        userId,
        email: itemToCreate.email,
        displayName,
        companyName,
        isOAuthUser,
        createdAt: itemToCreate.createdAt,
        ...(attribution && { attribution }),
      });
      return params.Item as User;
    } catch (error) {
      handleDynamoDbError(error, "createUser");
      return undefined;
    }
  }

  async createFathomDraftUser(input: {
    email: string;
    userId: string;
    displayName?: string;
    companyName?: string;
    reviewOwnerUserId: string;
    sourceRecordingId: string;
    sourceRecordingUrl?: string;
    sourceContactEmail?: string;
    sourceContactName?: string;
    sourceWebsite?: string;
  }): Promise<User | undefined> {
    const now = new Date().toISOString();
    const normalizedEmail = input.email.toLowerCase();
    const itemToCreate: any = {
      userId: input.userId,
      email: normalizedEmail,
      password: "!disabled-fathom-draft-account!",
      isOAuthUser: false,
      isAdmin: false,
      isActive: false,
      createdAt: now,
      roles: ["customer"],
      signupSource: "fathom_auto_onboarding_draft",
      fathomDraftAccount: true,
      fathomDraftStatus: "needs_review",
      fathomReviewOwnerUserId: input.reviewOwnerUserId,
      fathomSourceRecordingId: input.sourceRecordingId,
      emailDomain: normalizedEmail.split("@")[1] || "agentweb.internal",
      memoryEnabled: true,
    };

    if (input.displayName) itemToCreate.displayName = input.displayName;
    if (input.companyName) itemToCreate.companyName = input.companyName;
    if (input.sourceRecordingUrl) itemToCreate.fathomSourceRecordingUrl = input.sourceRecordingUrl;
    if (input.sourceContactEmail) itemToCreate.fathomSourceContactEmail = input.sourceContactEmail.toLowerCase();
    if (input.sourceContactName) itemToCreate.fathomSourceContactName = input.sourceContactName;
    if (input.sourceWebsite) itemToCreate.fathomSourceWebsite = input.sourceWebsite;

    const params = {
      TableName: this.tableName,
      Item: itemToCreate,
      ConditionExpression: "attribute_not_exists(email)",
    };

    try {
      await this.docClient.put(params).promise();
      return params.Item as User;
    } catch (error) {
      handleDynamoDbError(error, "createFathomDraftUser");
      return undefined;
    }
  }

  async getUserByEmail(email: string) {
    const params = {
      TableName: this.tableName,
      IndexName: "EmailIndex",
      KeyConditionExpression: "email = :email",
      ExpressionAttributeValues: {
        ":email": email.toLowerCase(),
      },
    };

    const result = await this.docClient.query(params).promise();
    const item = result.Items?.[0];
    if (item?.userId?.startsWith("deleted_")) return undefined;
    return item;
  }

  /**
   * Strong-consistent read of the User record by email. Email is the base
   * table's primary key, so a GetItem with ConsistentRead bypasses GSI
   * propagation lag entirely.
   *
   * Use this on the hot path of any route that reads user state IMMEDIATELY
   * after an updateUser elsewhere in the same request flow (or the
   * fire-and-forget background trigger that follows it). The legacy
   * `getUserById` reads via UserIdIndex GSI, which is eventually consistent
   * and can return pre-update rows for ~100-1000ms after a write — long
   * enough to break onboarding status polling (see the 2026-04-27 Maya
   * regen-spinner-stuck investigation).
   */
  async getUserByEmailConsistent(email: string) {
    const result = await this.docClient
      .get({
        TableName: this.tableName,
        Key: { email: email.toLowerCase() },
        ConsistentRead: true,
      })
      .promise();
    const item = result.Item;
    if (item?.userId?.startsWith("deleted_")) return undefined;
    return item;
  }

  /**
   * ENG-3111: stamp a login on a user row the caller has ALREADY read, in one
   * write and no read. `updateUser` looks the user up by id first to recover the
   * email and asks DynamoDB for the whole updated row back; login holds the
   * email and discards the row, so both were wasted round trips on every login.
   *
   * The condition is not optional. An UpdateItem on a missing key creates the
   * item, so without it a login racing an account deletion would leave a stub
   * row holding only these fields. `userId = :userId` also proves the row is
   * still the user that was read. A failed condition throws
   * ConditionalCheckFailedException; the caller decides what that means.
   */
  async recordLogin(
    email: string,
    userId: string,
    fields: { lastLoginTime: string; lastTouch?: unknown }
  ): Promise<void> {
    const names: { [key: string]: string } = { "#userId": "userId", "#lastLoginTime": "lastLoginTime" };
    const values: { [key: string]: any } = { ":userId": userId, ":lastLoginTime": fields.lastLoginTime };
    let expression = "SET #lastLoginTime = :lastLoginTime";
    if (fields.lastTouch !== undefined && fields.lastTouch !== null) {
      names["#lastTouch"] = "lastTouch";
      values[":lastTouch"] = fields.lastTouch;
      expression += ", #lastTouch = :lastTouch";
    }
    await withTransactionConflictRetry(() =>
      this.docClient
        .update({
          TableName: this.tableName,
          Key: { email: email.toLowerCase() },
          UpdateExpression: expression,
          ConditionExpression: "#userId = :userId",
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        })
        .promise()
    );
  }

  /**
   * Remove ONE key from the user's `secrets` map in a single atomic update. Unlike
   * read-modify-write through updateUser, a concurrent write to a DIFFERENT secret
   * is never overwritten. Absent key / absent map is a no-op.
   */
  async removeUserSecret(userId: string, key: string): Promise<void> {
    const user = await this.getUserById(userId);
    if (!user?.email) throw new Error(`User with ID '${userId}' not found or has no email.`);
    try {
      await this.docClient
        .update({
          TableName: this.tableName,
          Key: { email: user.email },
          UpdateExpression: "REMOVE #secrets.#key SET #updatedAt = :updatedAt",
          ExpressionAttributeNames: { "#secrets": "secrets", "#key": key, "#updatedAt": "updatedAt" },
          ExpressionAttributeValues: { ":updatedAt": new Date().toISOString() },
        })
        .promise();
    } catch (error: any) {
      if (error?.code === "ValidationException" && /document path/i.test(error?.message ?? "")) return;
      handleDynamoDbError(error, "removeUserSecret");
      throw error;
    }
  }

  /**
   * Returns a strongly current User record after resolving its stable primary
   * key from the UserIdIndex. DynamoDB does not support strongly consistent
   * reads on GSIs, so callers that must not act on recently removed OAuth
   * credentials need this two-step lookup instead of getUserById alone.
   */
  async getUserByIdConsistent(userId: string) {
    const indexed = await this.getUserById(userId);
    if (!indexed?.email) return undefined;

    const current = await this.getUserByEmailConsistent(indexed.email);
    return current?.userId === userId ? current : undefined;
  }

  async getUserById(userId: string) {
    try {
      const params = {
        TableName: this.tableName,
        IndexName: "UserIdIndex",
        KeyConditionExpression: "userId = :userId",
        ExpressionAttributeValues: {
          ":userId": userId,
        },
      };

      const result = await this.docClient.query(params).promise();
      const item = result.Items?.[0];
      if (item?.userId?.startsWith("deleted_")) return undefined;
      return item;
    } catch (error) {
      console.error("Error in getUserById:", error);
      throw error;
    }
  }

  async getUserByStripeCustomerId(stripeCustomerId: string): Promise<User | null> {
    try {
      const params = {
        TableName: this.tableName,
        FilterExpression: "stripe_customer_id = :scid AND NOT begins_with(userId, :tombstone)",
        ExpressionAttributeValues: {
          ":scid": stripeCustomerId,
          ":tombstone": "deleted_",
        },
      };

      // Note: This is a full table scan — consider adding a GSI on stripe_customer_id at scale
      const result = await this.docClient.scan(params).promise();
      if (result.Items && result.Items.length > 1) {
        console.warn(`getUserByStripeCustomerId: found ${result.Items.length} users with stripe_customer_id=${stripeCustomerId} — expected 1. Using first match.`);
      }
      return (result.Items?.[0] as User) || null;
    } catch (error) {
      console.error("Error in getUserByStripeCustomerId:", error);
      throw error;
    }
  }

  async getUserByStripeConnectedAccountId(connectedAccountId: string): Promise<User | null> {
    try {
      const params = {
        TableName: this.tableName,
        FilterExpression: "stripeConnectedAccountId = :cid AND NOT begins_with(userId, :tombstone)",
        ExpressionAttributeValues: {
          ":cid": connectedAccountId,
          ":tombstone": "deleted_",
        },
      };
      // Full table scan — small user base today, add a GSI if this becomes hot.
      const result = await this.docClient.scan(params).promise();
      if (result.Items && result.Items.length > 1) {
        console.warn(
          `getUserByStripeConnectedAccountId: found ${result.Items.length} users with stripeConnectedAccountId=${connectedAccountId} — expected 1. Using first match.`
        );
      }
      return (result.Items?.[0] as User) || null;
    } catch (error) {
      console.error("Error in getUserByStripeConnectedAccountId:", error);
      throw error;
    }
  }

  async getUsersByEmailDomain(emailDomain: string): Promise<User[]> {
    try {
      const normalizedDomain = emailDomain.trim().toLowerCase();
      const results: User[] = [];
      let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;

      do {
        const params: AWS.DynamoDB.DocumentClient.ScanInput = {
          TableName: this.tableName,
          // ENG-265: also matches a domain registered as one of several entries in emailDomains[]
          // via the denormalized emailDomainList — see the field comment on User.emailDomainList.
          FilterExpression: '(emailDomain = :emailDomain OR contains(emailDomainList, :emailDomain)) AND NOT begins_with(userId, :tombstone)',
          ExpressionAttributeValues: {
            ':emailDomain': normalizedDomain,
            ':tombstone': 'deleted_',
          },
          ExclusiveStartKey: lastEvaluatedKey,
        };

        const result = await this.docClient.scan(params).promise();
        results.push(...((result.Items || []) as User[]));
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return results;
    } catch (error) {
      console.error("Error in getUsersByEmailDomain:", error);
      throw error;
    }
  }
  /**
   * ENG-3401: the accounts that have this domain on their record, whatever the case it was stored in ("Corp.com" is corp.com). For deciding who may register
   * a domain; getUsersByEmailDomain matches the lowercased value only. Reads every account that has any domain.
   */
  async getUsersByEmailDomainAnyCase(emailDomain: string): Promise<User[]> {
    const normalizedDomain = emailDomain.trim().toLowerCase();
    const same = (d: unknown) => typeof d === 'string' && d.trim().toLowerCase() === normalizedDomain;
    const results: User[] = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await this.docClient.scan({
        TableName: this.tableName,
        FilterExpression: '(attribute_exists(emailDomain) OR attribute_exists(emailDomainList) OR attribute_exists(emailDomains)) AND NOT begins_with(userId, :tombstone)',
        ExpressionAttributeValues: { ':tombstone': 'deleted_' },
        ExclusiveStartKey: lastEvaluatedKey,
      }).promise();
      results.push(...((result.Items || []) as User[]).filter((u: any) =>
        same(u.emailDomain) || (Array.isArray(u.emailDomainList) && u.emailDomainList.some(same)) || (Array.isArray(u.emailDomains) && u.emailDomains.some((e: any) => same(e?.domain)))));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return results;
  }


  // Throwaway / disposable email provider domains. Bot signups use these
  // because they don't require real inbox access. List sourced from the
  // common disposable-domain blocklists (mailinator, guerrillamail, etc.).
  // Keep alphabetised. Add to the list as new providers surface in the data.
  private static THROWAWAY_DOMAINS = new Set([
    "10minutemail.com",
    "dispostable.com",
    "fakeinbox.com",
    "guerrillamail.com",
    "guerrillamail.info",
    "guerrillamail.net",
    "guerrillamail.org",
    "mailinator.com",
    "mailnesia.com",
    "maildrop.cc",
    "mintemail.com",
    "mohmal.com",
    "sharklasers.com",
    "spambox.us",
    "tempmail.com",
    "temp-mail.org",
    "throwawaymail.com",
    "trashmail.com",
    "yopmail.com",
  ]);

  static isBotLikeEmail(email: string): boolean {
    if (!email) return false;
    const [local, domain] = email.split("@");
    if (!domain) return false;
    const lcLocal = local.toLowerCase();
    const lcDomain = domain.toLowerCase();
    // Disposable / throwaway provider domains
    if (UserDB.THROWAWAY_DOMAINS.has(lcDomain)) return true;
    // Gmail dot-trick bots: 3+ dots in the local part
    if (lcDomain === "gmail.com" && (lcLocal.match(/\./g) || []).length >= 3) return true;
    // Gmail plus-addressing bots: typical pattern is 2+ plus segments,
    // e.g., real.name+spam+bot@gmail.com. Single plus tags are legit
    // (Gmail filtering), so only flag when there's more than one.
    if (lcDomain === "gmail.com" && (lcLocal.match(/\+/g) || []).length >= 2) return true;
    // Internal test/smoke accounts
    const testDomains = ["test.com", "onb.com", "example.com", "example.org"];
    if (testDomains.includes(lcDomain)) return true;
    const ownDomain = "agentweb.pro";
    if (lcDomain === ownDomain && /^(test|smoketest|attrtest|qa|bot)/.test(lcLocal)) return true;
    if (lcDomain === `updates.${ownDomain}`) return true;
    // Heuristic: random-looking local part. ≥16 chars AND no vowel = almost
    // certainly script-generated. Real people pick pronounceable handles.
    if (lcLocal.length >= 16 && !/[aeiouy]/.test(lcLocal)) return true;
    return false;
  }

  /** One paginated index traversal; retain only counts, not full task/session rows. */
  private async countUsersByIndex(
    params: AWS.DynamoDB.DocumentClient.ScanInput,
    userIds: Set<string>,
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await this.docClient.scan({
        ...params,
        ProjectionExpression: "userId",
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      }).promise();
      if (result.Items !== undefined && !Array.isArray(result.Items)) {
        throw new Error(`Invalid items returned from ${params.TableName}`);
      }
      for (const item of result.Items ?? []) {
        if (typeof item?.userId === "string" && userIds.has(item.userId)) {
          counts.set(item.userId, (counts.get(item.userId) ?? 0) + 1);
        }
      }
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return counts;
  }

  /** ENG-2880: first observation is conditional in DynamoDB, not a process-local cache. */
  async recordZomaActivationEvent(
    user: { email: string; userId: string },
    stage: import('./zomaActivationEvents').ActivationStage,
    event: import('./zomaActivationEvents').ActivationEvent,
  ): Promise<boolean> {
    const base = { TableName: this.tableName, Key: { email: user.email } };
    // Initialize only if absent; concurrent emitters cannot replace an existing map.
    await this.docClient.update({
      ...base, UpdateExpression: 'SET #events = if_not_exists(#events, :empty)',
      ConditionExpression: 'userId = :userId',
      ExpressionAttributeNames: { '#events': 'zomaActivationEvents' },
      ExpressionAttributeValues: { ':empty': {}, ':userId': user.userId },
    }).promise();
    try {
      await this.docClient.update({
        ...base, UpdateExpression: 'SET #events.#stage = :event',
        ConditionExpression: 'userId = :userId AND attribute_not_exists(#events.#stage)',
        ExpressionAttributeNames: { '#events': 'zomaActivationEvents', '#stage': stage },
        ExpressionAttributeValues: { ':event': event, ':userId': user.userId },
      }).promise();
      return true;
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') return false;
      throw error;
    }
  }

  /** Admin-only bounded progress scan: no password/token fields, no count-table fan-out. */
  async listZomaActivationUsers(cursor?: { email: string }) {
    const result = await this.docClient.scan({
      TableName: this.tableName, Limit: 250,
      ProjectionExpression: 'userId, email, createdAt, zomaActivationEvents',
      ...(cursor ? { ExclusiveStartKey: cursor } : {}),
    }).promise();
    return {
      users: (result.Items ?? []).filter(u => typeof u.userId === 'string' && !u.userId.startsWith('deleted_') && !isEvaluationUser(u.userId)) as import('./zomaActivationEvents').ActivationUser[],
      cursor: result.LastEvaluatedKey,
    };
  }

  /**
   * ENG-1907: sandbox (eval_) principals are excluded by default. Every fleet sweep,
   * cron, and admin listing enumerates through here, so this one filter is what keeps
   * a take-home or pilot account out of CRM sync, onboarding nudges, Meta crons, and
   * revenue listings. Only the sandbox lifecycle itself passes `includeSandbox`.
   */
  async getAllUsers(hideBotLike = false, options?: { includeSandbox?: boolean }): Promise<UserWithCounts[]> {
    try {
      const allItems: User[] = [];
      let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
      do {
        const params: AWS.DynamoDB.DocumentClient.ScanInput = {
          TableName: this.tableName,
          ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
        };
        const result = await this.docClient.scan(params).promise();
        if (result.Items !== undefined && !Array.isArray(result.Items)) {
          throw new Error("Invalid user items returned from DynamoDB");
        }
        for (const item of result.Items ?? []) {
          // Reject malformed identities at the shared boundary, before any caller
          // can use them for user lookups or bot filtering. Preserve all raw fields.
          if (!item || typeof item.userId !== "string" || !item.userId ||
              (item.email != null && typeof item.email !== "string")) {
            throw new Error("Invalid user record returned from DynamoDB");
          }
          allItems.push(item as User);
        }
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      const users = allItems.filter(
        (u) =>
          !u.userId.startsWith("deleted_") &&
          (options?.includeSandbox === true || !isEvaluationUser(u.userId)) &&
          (!hideBotLike || !UserDB.isBotLikeEmail(u.email))
      );
      if (users.length === 0) return [];
      const userIds = new Set(users.map(user => user.userId));
      // Scan the same indexes as the single-user queries to preserve sparse
      // index membership. Task/workflow failures retain their zero fallback;
      // chat failures still propagate instead of returning partial counts.
      const [taskCounts, workflowCounts, chatSessionCounts] = await Promise.all([
        this.countUsersByIndex({
          TableName: `${TABLE_PREFIX}AW-Tasks`, IndexName: "UserTasksIndex",
        }, userIds).catch(error => {
          console.error("Error getting task counts:", error);
          return new Map<string, number>();
        }),
        this.countUsersByIndex({
          TableName: `${TABLE_PREFIX}AW-Workflows`, IndexName: "UserWorkflowsIndex",
        }, userIds).catch(error => {
          console.error("Error getting workflow counts:", error);
          return new Map<string, number>();
        }),
        this.countUsersByIndex({
          TableName: CHAT_SESSIONS_TABLE, IndexName: "UserIdIndex",
          FilterExpression: "(attribute_not_exists(archived) OR archived = :archivedFalse)",
          ExpressionAttributeValues: { ":archivedFalse": false },
        }, userIds),
      ]);
      return users.map(user => ({
        ...user,
        taskCount: taskCounts.get(user.userId) ?? 0,
        workflowCount: workflowCounts.get(user.userId) ?? 0,
        chatSessionCount: chatSessionCounts.get(user.userId) ?? 0,
      }));
    } catch (error) {
      console.error("Error in getAllUsers:", error);
      throw error;
    }
  }

  /**
   * Scan with a server-side filter expression. Returns raw items (no counts).
   */
  async scanWithFilter(
    filterExpression: string,
    expressionAttributeValues: Record<string, any>,
  ): Promise<any[]> {
    const combinedFilter = `NOT begins_with(userId, :_tombstone_prefix) AND (${filterExpression})`;
    const combinedValues = { ...expressionAttributeValues, ':_tombstone_prefix': 'deleted_' };
    const items: any[] = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const params: AWS.DynamoDB.DocumentClient.ScanInput = {
        TableName: this.tableName,
        FilterExpression: combinedFilter,
        ExpressionAttributeValues: combinedValues,
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      };
      const result = await this.docClient.scan(params).promise();
      items.push(...(result.Items || []));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return items;
  }

  async getUserAnalytics(startDate: string, endDate: string) {
    try {
      const params = {
        TableName: this.tableName,
      };

      const result = await this.docClient.scan(params).promise();
      const users = result.Items || [];

      // Convert dates to ISO strings for proper comparison
      const startDateISO = new Date(startDate).toISOString();
      const endDateISO = new Date(endDate).toISOString();

      const newUsers = users.filter((u) => {
        if (!u.createdAt) return false;
        const userCreatedAt = new Date(u.createdAt).toISOString();
        return userCreatedAt >= startDateISO && userCreatedAt <= endDateISO;
      });

      const oauthUsers = users.filter((u) => u.isOAuthUser === true);
      const newOauthUsers = oauthUsers.filter((u) => {
        if (!u.createdAt) return false;
        const userCreatedAt = new Date(u.createdAt).toISOString();
        return userCreatedAt >= startDateISO && userCreatedAt <= endDateISO;
      });

      const adminUsers = users.filter((u) => u.isAdmin === true);

      const analytics = {
        totalUsers: users.length,
        newUsers: newUsers.length,
        oauthUsers: oauthUsers.length,
        newOauthUsers: newOauthUsers.length,
        adminUsers: adminUsers.length,
      };

      return analytics;
    } catch (error) {
      console.error("Error in getUserAnalytics:", error);
      throw error;
    }
  }

  // Helper function to scan all items with pagination
  async scanAllItems(tableName: string) {
    const items: any[] = [];
    let lastEvaluatedKey: any = undefined;

    do {
      const params: any = {
        TableName: tableName,
      };

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await this.docClient.scan(params).promise();
      items.push(...(result.Items || []));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    return items;
  }

  async reactivateUser(userId: string) {
    return this.setUserActiveStatus(userId, true);
  }

  async deactivateUser(userId: string) {
    return this.setUserActiveStatus(userId, false);
  }

  private async setUserActiveStatus(userId: string, isActive: boolean) {
    try {
      const user = await this.getUserById(userId);
      if (!user) {
        throw new Error("User not found");
      }

      const params = {
        TableName: this.tableName,
        Key: { email: user.email },
        UpdateExpression: "set isActive = :isActive",
        ExpressionAttributeValues: { ":isActive": isActive },
        ReturnValues: "ALL_NEW",
      };

      const result = await this.docClient.update(params).promise();
      return result.Attributes;
    } catch (error) {
      this.handleError(error, isActive ? "reactivateUser" : "deactivateUser");
    }
  }

  /**
   * Set the user's landing-site mode WRITE-ONCE. "single page" = unified, "multi
   * page" = separate. Once chosen it cannot be switched — switching would require
   * physically re-homing deployed pages across repos/projects/domains (broken
   * URLs + SEO loss), so it's a deliberate migration, not a toggle. Returns the
   * effective (locked) mode: the existing one if already set, else the new one.
   */
  async setLandingSiteMode(
    userId: string,
    mode: "unified" | "separate"
  ): Promise<"unified" | "separate"> {
    const user = await this.getUserById(userId);
    if (!user || !user.email) throw new Error(`User with ID '${userId}' not found.`);
    if (user.landingSiteMode === "unified" || user.landingSiteMode === "separate") {
      return user.landingSiteMode; // already locked — immutable
    }
    try {
      await this.docClient
        .update({
          TableName: this.tableName,
          Key: { email: user.email },
          UpdateExpression: "SET landingSiteMode = :m",
          ConditionExpression: "attribute_not_exists(landingSiteMode)",
          ExpressionAttributeValues: { ":m": mode },
        })
        .promise();
      return mode;
    } catch (err: any) {
      if (err?.code === "ConditionalCheckFailedException") {
        // A concurrent request locked it first — return whatever is now stored.
        const fresh = await this.getUserById(userId);
        return (fresh?.landingSiteMode as "unified" | "separate") || mode;
      }
      throw err;
    }
  }

  /**
   * @param options.condition Optional DynamoDB ConditionExpression applied to
   *   the write. Callers that decide *whether* to write from a prior read
   *   (e.g. the onboarding ad-image axis, which only lets the owning run
   *   publish a terminal state) must restate that decision here: without it
   *   the read and the write are two separate operations and a concurrent
   *   writer can slip between them (ENG-792). A failed condition surfaces as
   *   a `ConditionalCheckFailedException` — an expected outcome for those
   *   callers, so it is re-thrown untouched rather than logged as an error.
   */
  async updateUser(
    userId: string,
    updates: Partial<User>,
    options?: {
      condition?: {
        expression: string;
        names?: { [key: string]: string };
        values?: { [key: string]: any };
      };
      /**
       * Replace single elements of a list attribute in place
       * (`SET #a.#b[3] = :v`) instead of rewriting the whole list. Two writers
       * touching DIFFERENT elements then never overwrite each other, which a
       * read-modify-write of the full list cannot guarantee. `path` is the
       * attribute (and optional nested key) holding the list. Pair it with a
       * `condition` on the element: DynamoDB appends when the index is past the
       * end of the list, so an index that was valid at read time must be
       * re-asserted at write time.
       */
      elementSets?: Array<{ path: [string] | [string, string]; index: number; value: any }>;
      /**
       * Set / remove a value at an arbitrary document path, e.g.
       * `["icpResult", 2, "pain"]` -> `SET #icpResult[2].#pain = :v`. A string
       * segment is an attribute name, a number is a list index. Unlike
       * rewriting the parent, this touches only that one value, so writers
       * working on different values never overwrite each other, and the
       * `condition` only has to assert what THIS write depends on (for a list
       * element, that it is still the element that was read). Removing a list
       * element shifts every later element down, so pair a remove with a
       * condition on the element's identity.
       */
      pathSets?: Array<{ path: Array<string | number>; value: any }>;
      pathRemoves?: Array<{ path: Array<string | number> }>;
    }
  ) {
    // First, get the user by userId to ensure they exist and to get their email
    const user = await this.getUserById(userId);
    if (!user || !user.email) {
      // This will be caught by the generic error handler, but good to be explicit
      throw new Error(`User with ID '${userId}' not found or has no email.`);
    }

    // Filter out keys that are part of the key or should not be updated directly
    const {
      userId: _,
      email: __,
      createdAt: ____,
      ...updatableFields
    } = updates;

    if (
      Object.keys(updatableFields).length === 0 &&
      !options?.elementSets?.length &&
      !options?.pathSets?.length &&
      !options?.pathRemoves?.length
    ) {
      return user; // Return the fetched user object if no updates are needed
    }

    const setExpressions: string[] = [];
    const removeExpressions: string[] = [];
    const expressionAttributeNames: { [key: string]: string } = {};
    const expressionAttributeValues: { [key: string]: any } = {};

    Object.entries(updatableFields).forEach(([key, value]) => {
      if (value === undefined) return;
      expressionAttributeNames[`#${key}`] = key;
      if (value === null) {
        // DynamoDB rejects SET-ing a GSI key attribute (e.g. orgId on
        // OrgIdIndex) to NULL — it must be REMOVEd instead. Applying this to
        // every null (not just GSI keys) keeps the semantics consistent and
        // matches the REMOVE-on-null pattern already used in updateLead.
        removeExpressions.push(`#${key}`);
      } else {
        setExpressions.push(`#${key} = :${key}`);
        expressionAttributeValues[`:${key}`] = value;
      }
    });

    (options?.elementSets ?? []).forEach((el, n) => {
      if (!Number.isInteger(el.index) || el.index < 0) {
        throw new Error(`updateUser elementSets[${n}]: index must be a non-negative integer`);
      }
      const pathNames = el.path.map((segment, k) => {
        const placeholder = `#el${n}p${k}`;
        expressionAttributeNames[placeholder] = segment;
        return placeholder;
      });
      expressionAttributeValues[`:el${n}`] = el.value;
      setExpressions.push(`${pathNames.join(".")}[${el.index}] = :el${n}`);
    });

    const compilePath = (kind: string, n: number, path: Array<string | number>): string => {
      if (!Array.isArray(path) || path.length === 0 || typeof path[0] !== "string") {
        throw new Error(`updateUser ${kind}[${n}]: path must start with an attribute name`);
      }
      let out = "";
      path.forEach((segment, k) => {
        if (typeof segment === "number") {
          if (!Number.isInteger(segment) || segment < 0) {
            throw new Error(`updateUser ${kind}[${n}]: list index must be a non-negative integer`);
          }
          out += `[${segment}]`;
        } else if (typeof segment === "string" && segment.length > 0) {
          const placeholder = `#${kind}${n}p${k}`;
          expressionAttributeNames[placeholder] = segment;
          out += (out ? "." : "") + placeholder;
        } else {
          throw new Error(`updateUser ${kind}[${n}]: invalid path segment`);
        }
      });
      return out;
    };
    (options?.pathSets ?? []).forEach((ps, n) => {
      const target = compilePath("ps", n, ps.path);
      expressionAttributeValues[`:ps${n}`] = ps.value;
      setExpressions.push(`${target} = :ps${n}`);
    });
    (options?.pathRemoves ?? []).forEach((pr, n) => {
      removeExpressions.push(compilePath("pr", n, pr.path));
    });

    if (setExpressions.length === 0 && removeExpressions.length === 0) {
      return user;
    }

    const updateExpressionParts: string[] = [];
    if (setExpressions.length > 0) updateExpressionParts.push(`SET ${setExpressions.join(", ")}`);
    if (removeExpressions.length > 0) updateExpressionParts.push(`REMOVE ${removeExpressions.join(", ")}`);

    const params: any = {
      TableName: this.tableName,
      Key: { email: user.email }, // Use email as the primary key
      UpdateExpression: updateExpressionParts.join(" "),
      ExpressionAttributeNames: expressionAttributeNames,
      ReturnValues: "ALL_NEW",
    };
    if (options?.condition) {
      params.ConditionExpression = options.condition.expression;
      Object.assign(expressionAttributeNames, options.condition.names || {});
      Object.assign(expressionAttributeValues, options.condition.values || {});
    }
    // DynamoDB rejects an empty ExpressionAttributeValues map (e.g. when every
    // update is a REMOVE-on-null with no SET clauses at all).
    if (Object.keys(expressionAttributeValues).length > 0) {
      params.ExpressionAttributeValues = expressionAttributeValues;
    }

    try {
      const result = await withTransactionConflictRetry(() =>
        this.docClient.update(params).promise()
      );
      return result.Attributes as User;
    } catch (error: any) {
      // An unmet condition is the caller's own guard firing, not a fault —
      // hand it back verbatim instead of logging it as a DynamoDB error.
      if (options?.condition && error?.code === "ConditionalCheckFailedException") {
        throw error;
      }
      handleDynamoDbError(error, "updateUser");
      throw error; // Re-throw after logging
    }
  }

  /**
   * Assigns a user to an org, atomically rejecting a user who already belongs to
   * one. The `attribute_not_exists(orgId)` condition is the whole point: a plain
   * read-then-write lets two concurrent approvals for the SAME user from
   * different orgs both pass the "not already in an org" check before either
   * write lands, and `orgId` is a scalar on the user row, so a double-write
   * silently reassigns them.
   *
   * This used to be a two-item TransactWriteItems that also incremented an
   * org-side `memberCount` under a `memberCount < maxMembers` condition. The seat
   * cap is gone (tiers are usage-based, not seat-based), and `memberCount`
   * existed solely to serve that gate — never for display, which always used the
   * GSI-backed live member list. With the cap removed the counter has no reader,
   * so the transaction collapses to a single conditional Update, taking with it
   * the fail-closed not-migrated branch, the disambiguating extra GetItem, the
   * departure-side decrement, and the accepted backfill/departure race those
   * required.
   */
  async joinOrg(
    userId: string,
    orgId: string,
    orgRole: OrgRole
  ): Promise<"joined" | "already_in_org"> {
    const user = await this.getUserById(userId);
    if (!user || !user.email) {
      throw new Error(`User with ID '${userId}' not found or has no email.`);
    }

    try {
      await this.docClient
        .update({
          TableName: this.tableName,
          Key: { email: user.email },
          UpdateExpression: "SET orgId = :orgId, orgRole = :orgRole REMOVE pendingOrgInvite",
          ConditionExpression: "attribute_not_exists(orgId)",
          ExpressionAttributeValues: { ":orgId": orgId, ":orgRole": orgRole },
        })
        .promise();
      return "joined";
    } catch (error: any) {
      if (error.code === "ConditionalCheckFailedException") return "already_in_org";
      handleDynamoDbError(error, "joinOrg");
      throw error;
    }
  }

  /**
   * Atomically increment a user's sessionVersion, invalidating all tokens issued
   * with the prior value. Used after a password change so that every other active
   * session (other devices) is logged out. Returns the new sessionVersion.
   *
   * Uses a DynamoDB SET ... if_not_exists expression so records that predate the
   * field (sessionVersion absent) are treated as 0 and bumped to 1.
   */
  async incrementSessionVersion(userId: string): Promise<number> {
    const user = await this.getUserById(userId);
    if (!user || !user.email) {
      throw new Error(`User with ID '${userId}' not found or has no email.`);
    }

    const params = {
      TableName: this.tableName,
      Key: { email: user.email },
      UpdateExpression: "SET #sv = if_not_exists(#sv, :zero) + :one",
      ExpressionAttributeNames: { "#sv": "sessionVersion" },
      ExpressionAttributeValues: { ":zero": 0, ":one": 1 },
      ReturnValues: "UPDATED_NEW",
    };

    try {
      const result = await this.docClient.update(params).promise();
      return (result.Attributes as { sessionVersion: number }).sessionVersion;
    } catch (error) {
      handleDynamoDbError(error, "incrementSessionVersion");
      throw error;
    }
  }

  /**
   * Atomically increment a user's delegateTokenEpoch, rejecting every delegate
   * token minted against them with a prior value. Returns the new epoch.
   *
   * Deliberately separate from `sessionVersion`: revoking support access must not
   * log the customer out of their own devices, and a customer changing their
   * password should not be the only way to cut off a delegate token. Both signals
   * are checked independently in the auth middleware.
   *
   * Same `if_not_exists` shape as incrementSessionVersion, so records predating
   * the field are treated as 0 and bumped to 1.
   */
  async incrementDelegateTokenEpoch(userId: string): Promise<number> {
    const user = await this.getUserById(userId);
    if (!user || !user.email) {
      throw new Error(`User with ID '${userId}' not found or has no email.`);
    }

    const params = {
      TableName: this.tableName,
      Key: { email: user.email },
      UpdateExpression: "SET #dte = if_not_exists(#dte, :zero) + :one",
      ExpressionAttributeNames: { "#dte": "delegateTokenEpoch" },
      ExpressionAttributeValues: { ":zero": 0, ":one": 1 },
      ReturnValues: "UPDATED_NEW",
    };

    try {
      const result = await this.docClient.update(params).promise();
      return (result.Attributes as { delegateTokenEpoch: number }).delegateTokenEpoch;
    } catch (error) {
      handleDynamoDbError(error, "incrementDelegateTokenEpoch");
      throw error;
    }
  }

  /**
   * Roll the monthly usage counter over to a new month, archiving the previous
   * month into history — but ONLY if nobody has rolled it over already.
   *
   * The caller reads the stored month, sees it is stale, and decides to reset.
   * Between that read and this write, another charge for the same user can do
   * exactly the same thing. Without the condition below both writes land and the
   * second discards the first call's tokens and cost entirely — a whole charge
   * lost, on the one day of the month when every active user rolls over at once.
   *
   * Returns false when the condition fails, i.e. somebody else already rolled the
   * month. The caller then applies its charge as a normal increment onto the
   * counter the winner created, so no spend is dropped either way.
   */
  async resetTokenUsageForMonth(args: {
    userId: string;
    month: string;
    tokens: number;
    cost: number;
    resetDate: string;
    history: Array<{ month: string; totalTokens: number; totalCost: number }>;
  }): Promise<boolean> {
    const user = await this.getUserById(args.userId);
    if (!user || !user.email) {
      throw new Error(`User with ID '${args.userId}' not found or has no email.`);
    }

    const params: AWS.DynamoDB.DocumentClient.UpdateItemInput = {
      TableName: this.tableName,
      Key: { email: user.email },
      UpdateExpression:
        "SET #tokenUsage = :usage, #history = :history, #bonus = :zero",
      // Succeed only while the stored month is still NOT the new one. A row with
      // no tokenUsage at all is a first-ever charge and also qualifies.
      ConditionExpression:
        "#userId = :userId AND (attribute_not_exists(#tokenUsage) OR #tokenUsage.#month <> :month)",
      ExpressionAttributeNames: {
        "#userId": "userId",
        "#tokenUsage": "tokenUsage",
        "#month": "month",
        "#history": "tokenUsageHistory",
        "#bonus": "tokenAllowanceBonus",
      },
      ExpressionAttributeValues: {
        ":userId": args.userId,
        ":month": args.month,
        ":usage": {
          month: args.month,
          totalTokens: args.tokens,
          totalCost: args.cost,
          resetDate: args.resetDate,
        },
        ":history": args.history,
        ":zero": 0,
      },
    };

    try {
      await this.docClient.update(params).promise();
      return true;
    } catch (error: any) {
      if (error?.code === "ConditionalCheckFailedException") {
        return false;
      }
      handleDynamoDbError(error, "resetTokenUsageForMonth");
      throw error;
    }
  }

  async incrementTokenUsageForMonth(
    userId: string,
    month: string,
    tokens: number,
    cost: number,
    resetDate: string
  ): Promise<User | null> {
    const user = await this.getUserById(userId);
    if (!user || !user.email) {
      throw new Error(`User with ID '${userId}' not found or has no email.`);
    }

    const params: AWS.DynamoDB.DocumentClient.UpdateItemInput = {
      TableName: this.tableName,
      Key: { email: user.email },
      UpdateExpression:
        "SET #tokenUsage.#month = :month, " +
        "#tokenUsage.#totalTokens = if_not_exists(#tokenUsage.#totalTokens, :zero) + :tokens, " +
        "#tokenUsage.#totalCost = if_not_exists(#tokenUsage.#totalCost, :zero) + :cost, " +
        "#tokenUsage.#resetDate = if_not_exists(#tokenUsage.#resetDate, :resetDate)",
      ConditionExpression: "#userId = :userId AND #tokenUsage.#month = :month",
      ExpressionAttributeNames: {
        "#userId": "userId",
        "#tokenUsage": "tokenUsage",
        "#month": "month",
        "#totalTokens": "totalTokens",
        "#totalCost": "totalCost",
        "#resetDate": "resetDate",
      },
      ExpressionAttributeValues: {
        ":userId": userId,
        ":month": month,
        ":tokens": tokens,
        ":cost": cost,
        ":zero": 0,
        ":resetDate": resetDate,
      },
      ReturnValues: "ALL_NEW",
    };

    try {
      const result = await this.docClient.update(params).promise();
      return (result.Attributes as User) || null;
    } catch (error: any) {
      if (error?.code === "ConditionalCheckFailedException") {
        return null;
      }
      handleDynamoDbError(error, "incrementTokenUsageForMonth");
      throw error;
    }
  }

  /**
   * Apply a monthly LLM charge to the user's counter AND mark the matching
   * `AW-LlmChargeEvents` row `counterAppliedAt` in ONE DynamoDB transaction.
   *
   * Root-cause fix for ENG-1251 Greptile P1s: the previous two-call sequence
   * (update the counter, then separately call markLlmChargeApplied) let the
   * two diverge — a counter update could succeed while the audit marker
   * write failed (charge applied but invisible to itemization), or the
   * marker could be set even when the counter update lost a concurrency
   * race (itemization shows a charge that was never actually counted).
   * TransactWriteItems makes both writes succeed or fail together.
   *
   * Returns:
   *  - "applied": both writes landed this call.
   *  - "already_applied": the audit event already had counterAppliedAt set
   *    (a prior attempt's transaction already completed) — safe no-op.
   *  - "lost_race": the users-table condition failed (someone else rolled
   *    the month, or this increment's assumed prior month no longer
   *    matches) — caller should re-read the user and retry with fresh state.
   */
  async applyMonthlyChargeAtomic(args: {
    userId: string;
    userEmail: string;
    month: string;
    tokens: number;
    cost: number;
    resetDate: string;
    isNewMonth: boolean;
    history?: Array<{ month: string; totalTokens: number; totalCost: number }>;
    auditTableName: string;
    billingUserId: string;
    eventId: string;
  }): Promise<"applied" | "already_applied" | "lost_race"> {
    const userItem: AWS.DynamoDB.DocumentClient.TransactWriteItem = args.isNewMonth
      ? {
          Update: {
            TableName: this.tableName,
            Key: { email: args.userEmail },
            UpdateExpression:
              "SET #tokenUsage = :usage, #history = :history, #bonus = :zero",
            // Same guard as resetTokenUsageForMonth: succeeds only while the
            // stored month is still NOT the new one.
            ConditionExpression:
              "#userId = :userId AND (attribute_not_exists(#tokenUsage) OR #tokenUsage.#month <> :month)",
            ExpressionAttributeNames: {
              "#userId": "userId",
              "#tokenUsage": "tokenUsage",
              "#month": "month",
              "#history": "tokenUsageHistory",
              "#bonus": "tokenAllowanceBonus",
            },
            ExpressionAttributeValues: {
              ":userId": args.userId,
              ":month": args.month,
              ":usage": {
                month: args.month,
                totalTokens: args.tokens,
                totalCost: args.cost,
                resetDate: args.resetDate,
              },
              ":history": args.history || [],
              ":zero": 0,
            },
          },
        }
      : {
          Update: {
            TableName: this.tableName,
            Key: { email: args.userEmail },
            UpdateExpression:
              "SET #tokenUsage.#month = :month, " +
              "#tokenUsage.#totalTokens = if_not_exists(#tokenUsage.#totalTokens, :zero) + :tokens, " +
              "#tokenUsage.#totalCost = if_not_exists(#tokenUsage.#totalCost, :zero) + :cost, " +
              "#tokenUsage.#resetDate = if_not_exists(#tokenUsage.#resetDate, :resetDate)",
            ConditionExpression: "#userId = :userId AND #tokenUsage.#month = :month",
            ExpressionAttributeNames: {
              "#userId": "userId",
              "#tokenUsage": "tokenUsage",
              "#month": "month",
              "#totalTokens": "totalTokens",
              "#totalCost": "totalCost",
              "#resetDate": "resetDate",
            },
            ExpressionAttributeValues: {
              ":userId": args.userId,
              ":month": args.month,
              ":tokens": args.tokens,
              ":cost": args.cost,
              ":zero": 0,
              ":resetDate": args.resetDate,
            },
          },
        };

    const auditItem: AWS.DynamoDB.DocumentClient.TransactWriteItem = {
      Update: {
        TableName: args.auditTableName,
        Key: { billingUserId: args.billingUserId, eventId: args.eventId },
        UpdateExpression: "SET counterAppliedAt = :now",
        // Idempotency: a retried transaction that already landed must not
        // re-apply — this condition is what turns a duplicate transaction
        // attempt into a clean "already_applied" instead of a second charge.
        ConditionExpression: "attribute_not_exists(counterAppliedAt)",
        ExpressionAttributeValues: { ":now": new Date().toISOString() },
      },
    };

    try {
      await this.docClient
        .transactWrite({ TransactItems: [userItem, auditItem] })
        .promise();
      return "applied";
    } catch (error: any) {
      const reasons = error?.CancellationReasons as Array<{ Code?: string }> | undefined;
      // Greptile P1: concurrent charge transactions on the same billing user
      // (e.g. an org-pooled account, or several task executions charging in
      // parallel) can fail with a transaction CONFLICT rather than a
      // condition failure -- either the whole transaction rejected outright
      // with TransactionConflictException, or TransactionCanceledException
      // cancelled every item for "TransactionConflict" (DynamoDB's code for
      // "another transaction is touching this item right now", distinct
      // from ConditionalCheckFailed). Neither is a real "already applied" or
      // a genuine business-condition failure -- both are transient and must
      // map to "lost_race" so the caller's bounded retry loop re-reads and
      // retries, the same as it already does for a lost condition race.
      // Previously these fell through to the generic handler and were
      // rethrown, which the fire-and-forget caller only logs -- silently
      // dropping a real charge under contention.
      if (error?.code === "TransactionConflictException") return "lost_race";
      if (error?.code === "TransactionCanceledException" && reasons) {
        // Index order matches TransactItems above: 0 = users table, 1 = audit table.
        if (reasons[1]?.Code === "ConditionalCheckFailed") return "already_applied";
        if (reasons[0]?.Code === "ConditionalCheckFailed") return "lost_race";
        const isPureConflict =
          reasons.some((reason) => reason?.Code === "TransactionConflict") &&
          reasons.every((reason) => reason?.Code === "TransactionConflict" || reason?.Code === "None");
        if (isPureConflict) return "lost_race";
      }
      handleDynamoDbError(error, "applyMonthlyChargeAtomic");
      throw error;
    }
  }

  async deleteUserById(
    userId: string
  ): Promise<{ success: boolean; message?: string }> {
    try {
      // First, get the user by userId to retrieve their email (the primary key)
      const user = await this.getUserById(userId);
      if (!user || !user.email) {
        // This case should ideally not happen if userId is valid and user has an email
        return { success: false, message: "User not found or email missing." };
      }

      // Prevent deletion of admin users as a safeguard, mirroring route logic
      if (user.isAdmin) {
        return {
          success: false,
          message: "Admin users cannot be deleted through this method.",
        };
      }

      const domains = await sendingDomainsOfAccount(user as User);

      const params = {
        TableName: this.tableName,
        Key: {
          email: user.email, // Use email as the primary key for deletion
        },
      };

      await this.docClient.delete(params).promise();

      // ENG-3401: once the account is gone, a sending domain it held alone is given up, one its organization holds stays with the organization, and its
      // claims are freed. A failure here is logged and does not undo the deletion: a row naming an account that no longer exists lets nobody send, and staff
      // can assign the domain without a transfer.
      if (domains.length > 0) {
        const { letGoOfEmailDomain } = await import('./emailDomainRegistration');
        for (const domain of domains) {
          await letGoOfEmailDomain(domain, user as User).catch((e) =>
            console.error(`CRITICAL: account ${userId} was deleted but its sending domain could not be given up:`, e instanceof Error ? e.message : e));
        }
      }
      return { success: true };
    } catch (error: any) {
      console.error(`Error deleting user ${userId}:`, error);
      // It might be better to use this.handleError if it's adapted to return or set a structured error
      return {
        success: false,
        message: error.message || `Failed to delete user ${userId}.`,
      };
    }
  }

  async updateUserEmail(
    userId: string,
    newEmail: string
  ): Promise<{ success: boolean; user?: User; message?: string }> {
    const normalizedNew = newEmail.toLowerCase().trim();

    // Get current user
    const user = await this.getUserById(userId);
    if (!user || !user.email) {
      return { success: false, message: "User not found." };
    }

    // Check new email not already taken
    const existing = await this.getUserByEmail(normalizedNew);
    if (existing) {
      return { success: false, message: "Email is already in use by another account." };
    }

    // Write new item with updated email (same userId and all other fields)
    const newItem = { ...user, email: normalizedNew };
    await this.docClient
      .put({ TableName: this.tableName, Item: newItem })
      .promise();

    // Tombstone the old item: update its userId to "deleted_<userId>" and clear org membership
    // so the stale record doesn't appear in org member listings.
    await this.docClient
      .update({
        TableName: this.tableName,
        Key: { email: user.email },
        UpdateExpression: "SET userId = :tombstone REMOVE orgId, orgRole",
        ExpressionAttributeValues: { ":tombstone": `deleted_${userId}` },
      })
      .promise();

    return { success: true, user: newItem as User };
  }

  async getUserByResetToken(resetToken: string): Promise<User | null> {
    try {
      // The users table exceeds one 1MB scan page, so a single scan only sees
      // the first page. Paginate via LastEvaluatedKey until the token is found
      // or every page is exhausted — otherwise valid resets for users beyond
      // page 1 falsely report "Invalid or expired reset token".
      let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
      do {
        const result = await this.docClient
          .scan({
            TableName: this.tableName,
            FilterExpression: "resetPasswordToken = :token AND NOT begins_with(userId, :tombstone)",
            ExpressionAttributeValues: {
              ":token": resetToken,
              ":tombstone": "deleted_",
            },
            ExclusiveStartKey: lastEvaluatedKey,
          })
          .promise();

        if (result.Items && result.Items.length > 0) {
          return result.Items[0] as User;
        }
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return null;
    } catch (error) {
      this.handleError(error, "getUserByResetToken");
      return null;
    }
  }

  /**
   * Batch-resolve registration + premium status for a list of emails.
   *
   * Email is the AW-Users table's HASH primary key, so a BatchGetItem keyed on
   * { email } is an exact, strongly-targeted lookup (no GSI propagation lag,
   * no scan). Used to join CRM lead emails against real user accounts for the
   * funnel report and the get_registration_status agent tool — without
   * duplicating user data onto lead records.
   *
   * Returns one entry per UNIQUE input email (lowercased/trimmed). Emails with
   * no matching user — or matching only a soft-deleted (deleted_*) tombstone —
   * come back as { registered: false, isPremium: false }. Premium = the user's
   * subscription_status is "active" or "trialing".
   */
  async getRegistrationStatusByEmails(
    emails: string[],
    options?: { includeChatSessionCount?: boolean },
  ): Promise<RegistrationStatus[]> {
    // Normalize, drop blanks, de-duplicate (preserve first-seen order).
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const raw of emails ?? []) {
      const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (!email || seen.has(email)) continue;
      seen.add(email);
      normalized.push(email);
    }
    if (normalized.length === 0) return [];

    // DynamoDB BatchGetItem caps at 100 keys per call; match batchGetLeads's
    // conservative 25 for small payloads and retry headroom.
    const BATCH_SIZE = 25;
    const foundByEmail = new Map<string, any>();

    for (let i = 0; i < normalized.length; i += BATCH_SIZE) {
      const batch = normalized.slice(i, i + BATCH_SIZE);
      const params = {
        RequestItems: {
          [this.tableName]: {
            Keys: batch.map((email) => ({ email })),
          },
        },
      };
      const result = await this.docClient.batchGet(params).promise();
      const items = (result.Responses?.[this.tableName] as any[]) || [];
      for (const item of items) {
        if (item?.email) foundByEmail.set(String(item.email).toLowerCase(), item);
      }
    }

    const results: RegistrationStatus[] = normalized.map((email) => {
      const user = foundByEmail.get(email);
      // A tombstoned account (userId begins with "deleted_") is treated as
      // unregistered — it's a former user, not an active signup.
      if (!user || (typeof user.userId === "string" && user.userId.startsWith("deleted_"))) {
        return { email, registered: false, isPremium: false };
      }
      const subscriptionStatus: string | undefined = user.subscription_status;
      const isPremium =
        subscriptionStatus === "active" || subscriptionStatus === "trialing";
      return {
        email,
        registered: true,
        userId: user.userId,
        createdAt: user.createdAt,
        subscriptionType: user.subscriptionType ?? undefined,
        subscriptionStatus,
        isPremium,
      };
    });

    // Opt-in: attach a live chat-session count for each registered user so the
    // funnel report can compute its Usage/Active stage from this one join. One
    // COUNT query per registered user, so it's gated behind the flag and run in
    // small concurrent chunks to avoid a burst on large cohorts.
    if (options?.includeChatSessionCount) {
      const registered = results.filter((r) => r.registered && r.userId);
      const CHUNK = 10;
      for (let i = 0; i < registered.length; i += CHUNK) {
        const chunk = registered.slice(i, i + CHUNK);
        await Promise.all(
          chunk.map(async (r) => {
            try {
              r.chatSessionCount = await this.getChatSessionCount(r.userId as string);
            } catch (err: any) {
              // A single user's COUNT query failing must not sink the whole
              // batch — leave this user's chatSessionCount undefined (unknown)
              // and let every other lead's status through.
              console.error(
                `getRegistrationStatusByEmails: chatSessionCount failed for ${r.userId}: ${err?.message}`,
              );
            }
          }),
        );
      }
    }

    return results;
  }

  /**
   * Remove orgId and orgRole from a user record (used when removing a member
   * from an org, or a member leaving on their own).
   *
   * The clear is conditioned on orgId still matching what was just read, so two
   * concurrent calls targeting the same membership (e.g. an owner-initiated
   * remove racing a self-initiated leave) resolve to exactly one real departure —
   * the loser's condition fails because orgId is already gone.
   *
   * This used to also best-effort decrement an org-side `memberCount` to keep the
   * join-time capacity check accurate. The seat cap is gone, so there is no
   * counter to maintain and no second write to reconcile.
   */
  async clearOrgMembership(userId: string): Promise<void> {
    const user = await this.getUserById(userId);
    if (!user || !user.email) {
      throw new Error(`User with ID '${userId}' not found or has no email.`);
    }
    const orgId = user.orgId;
    if (!orgId) return; // Already cleared, e.g. by a concurrent call — nothing to do.

    try {
      await this.docClient
        .update({
          TableName: this.tableName,
          Key: { email: user.email },
          UpdateExpression: "REMOVE orgId, orgRole",
          ConditionExpression: "orgId = :orgId",
          ExpressionAttributeValues: { ":orgId": orgId },
        })
        .promise();
    } catch (error: any) {
      if (error.code === "ConditionalCheckFailedException") {
        // A concurrent call already cleared (or changed) this membership —
        // it already performed the decrement, so skip ours to avoid double-
        // counting one real departure as two.
        return;
      }
      throw error;
    }

  }
}

// Initialize and export userDb instance
export const userDb = new UserDB();

export const taskDb = {
  async createTask(task: {
    taskId: string;
    userId: string;
    name: string;
    prompt: string;
    status: string;
    createdAt: string;
    isInteractive?: boolean;
    isDeepResearch?: boolean;
    isComplexTask?: boolean;
    extractPageContent?: boolean;
    validateOutput?: boolean;
    outputAsJson?: boolean;
    outputAsHtml?: boolean;
    isAgenticDevMode?: boolean;
    emailNotification?: boolean;
    attachments?: TaskAttachment[];
    category?: string;
    description?: string;
    llmName?: string | null;
    templateId?: string;
    selectedLLMs?: string[];
    useSharedBrowser?: boolean;
    turnOffHeadless?: boolean;
    createVideo?: boolean;
    videoModel?: string;
    imageModel?: string;
    requireApproval?: boolean;
    slackChannel?: string;
    emailSender?: string;
    fromName?: string;
    useKnowledgeBase?: boolean;
    updateKnowledgeBase?: boolean;
    knowledgeBaseType?: 'public' | 'private';
  }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        Item: task,
      };

      await dynamodb.put(params).promise();
      return task;
    } catch (error) {
      handleDynamoDbError(error, "createTask");
    }
  },

  async getAllTasks() {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        ProjectionExpression:
          "taskId, userId, #n, prompt, #s, createdAt, updatedAt, #e, #sum, #en, #i, #dr, attachments, #llm, #ct, #epc, #vo, #oaj, #oah, #adm, category, description, templateId, selectedLLMs, useSharedBrowser, turnOffHeadless, useKnowledgeBase, updateKnowledgeBase, knowledgeBase, knowledgeBaseSize, knowledgeBaseType, knowledgeBaseFiles, knowledgeBaseUpdatedAt, createVideo, videoModel, imageModel, requireApproval, slackChannel, emailSender, fromName",
        ExpressionAttributeNames: {
          "#n": "name",
          "#s": "status",
          "#e": "error",
          "#sum": "summary",
          "#en": "emailNotification",
          "#i": "isInteractive",
          "#dr": "isDeepResearch",
          "#llm": "llmName",
          "#ct": "isComplexTask",
          "#epc": "extractPageContent",
          "#vo": "validateOutput",
          "#oaj": "outputAsJson",
          "#oah": "outputAsHtml",
          "#adm": "isAgenticDevMode",
        },
      };

      let allItems: any[] = [];
      let lastEvaluatedKey: any = undefined;

      do {
        const result = await dynamodb
          .scan({
            ...params,
            ExclusiveStartKey: lastEvaluatedKey,
          })
          .promise();

        if (result.Items) {
          allItems = allItems.concat(result.Items);
        }

        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return allItems;
    } catch (error) {
      handleDynamoDbError(error, "getAllTasks");
    }
  },

  async getTaskSchedules(taskId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        IndexName: "TaskIdIndex",
        KeyConditionExpression: "taskId = :taskId",
        ExpressionAttributeValues: {
          ":taskId": taskId,
        },
      };

      return await paginatedQuery(dynamodb, params);
    } catch (error) {
      handleDynamoDbError(error, "getTaskSchedules");
    }
  },

  async getUserTaskCount(userId: string): Promise<number> {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        IndexName: "UserTasksIndex",
        KeyConditionExpression: "userId = :userId",
        ExpressionAttributeValues: {
          ":userId": userId,
        },
        Select: "COUNT",
      };

      return await paginatedCount(dynamodb, params);
    } catch (error) {
      console.error("Error getting task count:", error);
      return 0;
    }
  },

  /** Every task row of the user, without the per-task reads of addTaskDetails. */
  async getTaskRowsByUserId(userId: string): Promise<any[]> {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        IndexName: "UserTasksIndex",
        KeyConditionExpression: "userId = :userId",
        ExpressionAttributeValues: {
          ":userId": userId,
        },
        ProjectionExpression:
          "taskId, userId, #n, prompt, #s, createdAt, updatedAt, #e, #sum, #epc, #vo, #oaj, #oah, emailFriendlyHtml, repairImageEmbedding, #adm, category, description, templateId, knowledgeBase, knowledgeBaseSize, knowledgeBaseType, knowledgeBaseUpdatedAt, knowledgeBaseFiles, createVideo, videoModel, imageModel, requireApproval, slackChannel, sendHtmlReportOnly",
        ExpressionAttributeNames: {
          "#n": "name",
          "#s": "status",
          "#e": "error",
          "#sum": "summary",
          "#epc": "extractPageContent",
          "#vo": "validateOutput",
          "#oaj": "outputAsJson",
          "#oah": "outputAsHtml",
          "#adm": "isAgenticDevMode",
        },
      };

      // Paginate through all results (DynamoDB returns max 1MB per query)
      let tasks: any[] = [];
      let lastEvaluatedKey: any = undefined;
      do {
        const result = await dynamodb.query({
          ...params,
          ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
        }).promise();
        tasks.push(...(result.Items || []));
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return tasks;
    } catch (error) {
      return handleDynamoDbError(error, "getTaskRowsByUserId");
    }
  },

  /** Adds the latest execution and the schedule and subscriber counts: three reads per task, so page the rows first (ENG-1611). */
  async addTaskDetails(tasks: any[]): Promise<any[]> {
    try {
      return await Promise.all(
        tasks.map(async (task) => {
          const [executions, schedules, subscribers] = await Promise.all([
            this.getTaskExecutions(task.taskId),
            this.getTaskSchedules(task.taskId),
            subscriberDb.getTaskSubscribers(task.taskId),
          ]);

          // Filter out archived executions and get the latest one
          const nonArchivedExecutions =
            executions?.filter((exec) => !exec.archived) || [];
          const latestExecution =
            nonArchivedExecutions.length > 0 ? nonArchivedExecutions[0] : null;

          return {
            ...task,
            latestExecution,
            scheduleCount: schedules ? schedules.length : 0,
            subscriberCount: subscribers ? subscribers.length : 0,
          };
        })
      );
    } catch (error) {
      return handleDynamoDbError(error, "addTaskDetails");
    }
  },

  async getTasksByUserId(userId: string) {
    return this.addTaskDetails(await this.getTaskRowsByUserId(userId));
  },

  async getTaskById(taskId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        Key: {
          taskId,
        },
        ProjectionExpression:
          "taskId, userId, #n, prompt, #s, createdAt, updatedAt, #e, #sum, #en, #i, #dr, attachments, #llm, #ct, #epc, #vo, #oaj, #oah, emailFriendlyHtml, repairImageEmbedding, htmlFormatInstructions, #adm, category, description, templateId, selectedLLMs, useSharedBrowser, turnOffHeadless, useKnowledgeBase, updateKnowledgeBase, updateLeadList, createVideo, videoModel, imageModel, leadListIdentifier, knowledgeBase, knowledgeBaseSize, knowledgeBaseType, knowledgeBaseFiles, knowledgeBaseUpdatedAt, requireApproval, slackChannel, sendHtmlReportOnly, emailSender, fromName",
        ExpressionAttributeNames: {
          "#n": "name",
          "#s": "status",
          "#e": "error",
          "#sum": "summary",
          "#en": "emailNotification",
          "#i": "isInteractive",
          "#dr": "isDeepResearch",
          "#llm": "llmName",
          "#ct": "isComplexTask",
          "#epc": "extractPageContent",
          "#vo": "validateOutput",
          "#oaj": "outputAsJson",
          "#oah": "outputAsHtml",
          "#adm": "isAgenticDevMode",
        },
      };

      const result = await dynamodb.get(params).promise();
      return result.Item;
    } catch (error) {
      handleDynamoDbError(error, "getTaskById");
    }
  },

  async updateTask(
    taskId: string,
    updates: Partial<{
      name: string;
      prompt: string;
      status: string;
      error: string;
      summary: string;
      emailNotification: boolean;
      isInteractive: boolean;
      isDeepResearch: boolean;
      isComplexTask: boolean;
      extractPageContent: boolean;
      validateOutput: boolean;
      outputAsJson: boolean;
      outputAsHtml: boolean;
      isAgenticDevMode: boolean;
      llmName: string | null;
      attachments: TaskAttachment[];
      selectedLLMs?: string[];
      useSharedBrowser?: boolean;
      turnOffHeadless?: boolean;
      knowledgeBase?: string;
      knowledgeBaseSize?: number;
      knowledgeBaseType?: "public" | "private";
      knowledgeBaseFiles?: Array<{
        filename: string;
        size: number;
        url: string;
        key: string;
        uploadedAt: string;
      }>;
      useKnowledgeBase?: boolean;
      updateKnowledgeBase?: boolean;
      updateLeadList?: boolean;
      createVideo?: boolean;
      videoModel?: string;
      imageModel?: string;
      leadListIdentifier?: string | null;
      knowledgeBaseUpdatedAt?: string;
      requireApproval?: boolean;
      slackChannel?: string;
      sendHtmlReportOnly?: boolean;
      emailSender?: string;
      fromName?: string;
      htmlTemplateFilename?: string | null;
    }>
  ) {
    try {
      const setClauses: string[] = [];
      const removeClauses: string[] = [];
      const expressionAttributeNames: { [key: string]: string } = {};
      const expressionAttributeValues: { [key: string]: any } = {};

      Object.entries(updates).forEach(([key, value]) => {
        if (value === null) {
          // Attribute to be removed
          removeClauses.push(`#${key}`);
          expressionAttributeNames[`#${key}`] = key;
        } else if (value !== undefined) {
          // Attribute to be set/updated
          setClauses.push(`#${key} = :${key}`);
          expressionAttributeNames[`#${key}`] = key;
          // DynamoDB handles arrays and objects automatically, but ensure proper serialization
          expressionAttributeValues[`:${key}`] = value;

          // Log knowledgeBaseFiles updates for debugging
          if (key === 'knowledgeBaseFiles') {
          }
        }
      });

      if (setClauses.length === 0 && removeClauses.length === 0) {
        console.warn(
          `[db.ts] updateTask called for taskId ${taskId} with no effective update operations. Returning current task attributes.`
        );
        // Optionally, you might want to fetch and return the current task if no updates are made.
        const currentTaskAttributes = await this.getTaskById(taskId);
        return currentTaskAttributes;
      }

      let updateExpression = "";
      if (setClauses.length > 0) {
        updateExpression += `SET ${setClauses.join(", ")}`;
      }
      if (removeClauses.length > 0) {
        if (updateExpression.length > 0) {
          updateExpression += " "; // Add space if SET clauses exist
        }
        updateExpression += `REMOVE ${removeClauses.join(", ")}`;
      }

      const params: AWS.DynamoDB.DocumentClient.UpdateItemInput = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        Key: { taskId },
        UpdateExpression: updateExpression,
        ReturnValues: "ALL_NEW",
      };

      if (Object.keys(expressionAttributeNames).length > 0) {
        params.ExpressionAttributeNames = expressionAttributeNames;
      }

      // ExpressionAttributeValues should only be added if there are value placeholders (i.e., if setClauses is not empty)
      // This also means expressionAttributeValues will not be empty if setClauses is not empty.
      if (Object.keys(expressionAttributeValues).length > 0) {
        params.ExpressionAttributeValues = expressionAttributeValues;
      }

      const result = await dynamodb.update(params).promise();

      return result.Attributes;
    } catch (error) {
      console.error(`[db.ts] Error in updateTask for taskId ${taskId}:`, error);
      handleDynamoDbError(error, "updateTask");
    }
  },

  async deleteTask(taskId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        Key: {
          taskId,
        },
      };

      await dynamodb.delete(params).promise();
    } catch (error) {
      handleDynamoDbError(error, "deleteTask");
    }
  },

  async createTaskExecution(execution: {
    executionId: string;
    taskId: string;
    userId: string;
    run_user_id?: string;
    status: string;
    startTime: string;
    workflowExecutionId?: string;
    prompt?: string;
    feedback?: string;
    revision_prompt?: string;
    original_image_url?: string;
    original_execution_id?: string;
  }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        Item: execution,
      };

      await dynamodb.put(params).promise();
      return execution;
    } catch (error) {
      handleDynamoDbError(error, "createTaskExecution");
    }
  },

  async getTaskExecutionById(executionId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        Key: {
          executionId,
        },
      };

      const result = await dynamodb.get(params).promise();
      return result.Item;
    } catch (error) {
      handleDynamoDbError(error, "getTaskExecutionById");
    }
  },

  /**
   * Who owns an execution and which task it belongs to, without reading the (large) execution row. Used by the file access policy
   * (ENG-2988), which asks this for every file under an execution.
   */
  async getTaskExecutionOwnerById(executionId: string): Promise<{ executionId: string; userId?: string; taskId?: string } | undefined> {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        Key: {
          executionId,
        },
        ProjectionExpression: "executionId, userId, taskId",
      };

      const result = await dynamodb.get(params).promise();
      return result.Item as any;
    } catch (error) {
      handleDynamoDbError(error, "getTaskExecutionOwnerById");
    }
  },

  async updateTaskExecution(
    executionId: string,
    updates: Partial<{
      status: string;
      error: string;
      result: string;
      completedAt: string;
      feedback: "accepted" | "rejected" | null;
      userInteractions: UserInteraction[];
      shareToken: string;
      knowledge_base_updated_at: string;
      result_files: Array<{
        url: string;
        filename: string;
        token: string;
        is_html?: boolean;
        is_favorited?: boolean;
      }>;
    }>
  ) {
    try {
      const updateExpressions: string[] = [];
      const expressionAttributeNames: { [key: string]: string } = {};
      const expressionAttributeValues: { [key: string]: any } = {};

      Object.entries(updates).forEach(([key, value]) => {
        if (value === null) {
          updateExpressions.push(`REMOVE #${key}`);
          expressionAttributeNames[`#${key}`] = key;
        } else {
          updateExpressions.push(`SET #${key} = :${key}`);
          expressionAttributeNames[`#${key}`] = key;
          expressionAttributeValues[`:${key}`] = value;
        }
      });

      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        Key: {
          executionId,
        },
        UpdateExpression: updateExpressions.join(", "),
        ExpressionAttributeNames: expressionAttributeNames,
        ...(Object.keys(expressionAttributeValues).length > 0 && {
          ExpressionAttributeValues: expressionAttributeValues,
        }),
        ReturnValues: "ALL_NEW",
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateTaskExecution");
    }
  },

  async updateTaskExecutionResultFiles(
    executionId: string,
    resultFiles: Array<{ url: string; filename: string; token: string; is_html?: boolean; searchableText?: string; [key: string]: any }>
  ) {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        Key: { executionId },
        UpdateExpression: 'SET result_files = :files',
        ExpressionAttributeValues: { ':files': resultFiles },
      }).promise();
    } catch (error) {
      console.error(`Error updating result_files for execution ${executionId}:`, error);
    }
  },

  async getPendingTaskExecutions() {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        IndexName: "StatusCreatedAtIndex",
        KeyConditionExpression: "#status = :status",
        ExpressionAttributeNames: {
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":status": "pending",
        },
      };

      return await paginatedQuery(dynamodb, params);
    } catch (error) {
      handleDynamoDbError(error, "getPendingTaskExecutions");
    }
  },

  async getTaskExecutions(taskId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        IndexName: "TaskIdIndex",
        KeyConditionExpression: "taskId = :taskId",
        ExpressionAttributeValues: {
          ":taskId": taskId,
        },
        ScanIndexForward: false, // Get latest executions first
      };

      return await paginatedQuery(dynamodb, params);
    } catch (error) {
      handleDynamoDbError(error, "getTaskExecutions");
    }
  },

  async getAllTaskExecutionsByUserId(userId: string) {
    try {
      const allItems: any[] = [];
      let lastEvaluatedKey: any = undefined;

      do {
        const params: any = {
          TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
          IndexName: "UserIdIndex",
          KeyConditionExpression: "userId = :userId",
          ExpressionAttributeValues: {
            ":userId": userId,
          },
          ScanIndexForward: false, // Get latest executions first
          ...(lastEvaluatedKey && { ExclusiveStartKey: lastEvaluatedKey }),
        };

        const result = await dynamodb.query(params).promise();
        allItems.push(...(result.Items || []));
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return allItems;
    } catch (error) {
      handleDynamoDbError(error, "getAllTaskExecutionsByUserId");
    }
  },

  async getTaskAnalytics(startDate: string, endDate: string) {
    try {
      // Convert dates to ISO strings for proper comparison
      const startDateISO = new Date(startDate).toISOString();
      const endDateISO = new Date(endDate).toISOString();

      // Get all data with pagination (parallel)
      const [tasks, executions, schedules, templates, configs, workflows, workflowExecutions] = await Promise.all([
        this.scanAllItems(`${TABLE_PREFIX}AW-Tasks`),
        this.scanAllItems(`${TABLE_PREFIX}AW-TaskExecutions`),
        this.scanAllItems(`${TABLE_PREFIX}AW-TaskSchedules`),
        this.scanAllItems(`${TABLE_PREFIX}AW-TaskTemplates`),
        // ENG-2837: exclude the lead-submission claim partition server-side — claims are not
        // configs, and an unbounded set of them must not be loaded into analytics memory.
        this.scanAllItems(`${TABLE_PREFIX}AW-Configs`, {
          // ENG-3551: nor the group email records, for the same reason.
          FilterExpression: "userId <> :leadSubmissionClaimPartition AND NOT begins_with(userId, :groupEmailPartitions)",
          ExpressionAttributeValues: { ":leadSubmissionClaimPartition": LEAD_SUBMISSION_CLAIM_PARTITION, ":groupEmailPartitions": GROUP_EMAIL_PARTITION_PREFIX },
        }),
        this.scanAllItems(`${TABLE_PREFIX}AW-Workflows`),
        this.scanAllItems(`${TABLE_PREFIX}AW-WorkflowExecutions`),
      ]);

      // Helper function to check if date is within range
      const isDateInRange = (dateStr: string) => {
        if (!dateStr) return false;
        const date = new Date(dateStr).toISOString();
        return date >= startDateISO && date <= endDateISO;
      };

      const newTasks = tasks.filter((t) => isDateInRange(t.createdAt));
      const newExecutions = executions.filter((e) => isDateInRange(e.startTime));
      const newScheduledTasks = schedules.filter((s) => isDateInRange(s.createdAt));
      const newTemplates = templates.filter((t) => isDateInRange(t.createdAt));
      const newWebsiteConfigs = configs.filter(
        (c) => !c.isApiConfig && isDateInRange(c.createdAt)
      );
      const newApiConfigs = configs.filter(
        (c) => c.isApiConfig === true && isDateInRange(c.createdAt)
      );
      const newWorkflows = workflows.filter((w) => isDateInRange(w.createdAt));
      const newWorkflowExecutions = workflowExecutions.filter((e) => isDateInRange(e.startTime));

      const analytics = {
        totalTasks: tasks.length,
        newTasks: newTasks.length,
        totalExecutions: executions.length,
        successfulExecutions: executions.filter((e) => e.status === "completed").length,
        failedExecutions: executions.filter((e) => e.status === "failed").length,
        newExecutions: newExecutions.length,
        scheduledTasks: schedules.length,
        newScheduledTasks: newScheduledTasks.length,
        templates: templates.length,
        newTemplates: newTemplates.length,
        websiteConfigs: configs.filter((c) => !c.isApiConfig).length,
        newWebsiteConfigs: newWebsiteConfigs.length,
        apiConfigs: configs.filter((c) => c.isApiConfig === true).length,
        newApiConfigs: newApiConfigs.length,
        sharedConfigs: configs.filter((c) => c.sharedBy || c.sharedConfigIds).length,
        totalWorkflows: workflows.length,
        newWorkflows: newWorkflows.length,
        workflowExecutions: workflowExecutions.length,
        newWorkflowExecutions: newWorkflowExecutions.length,
        successfulWorkflowExecutions: workflowExecutions.filter(
          (e) => e.status === "success" || e.status === "completed"
        ).length,
        failedWorkflowExecutions: workflowExecutions.filter((e) => e.status === "failed").length,
        pendingWorkflowExecutions: workflowExecutions.filter(
          (e) => e.status === "pending" || e.status === "running"
        ).length,
        workflowExecutionStatusBreakdown: Object.entries(
          workflowExecutions.reduce<Record<string, number>>((acc, exec) => {
            acc[exec.status || "unknown"] = (acc[exec.status || "unknown"] || 0) + 1;
            return acc;
          }, {})
        ),
        averageExecutionTime: (() => {
          const completedExecutions = executions.filter((e) => e.status === "completed" && e.completedAt);
          if (completedExecutions.length === 0) return null;

          const totalTime = completedExecutions.reduce((acc, e) => {
            return acc + (new Date(e.completedAt!).getTime() - new Date(e.startTime).getTime());
          }, 0);

          return totalTime / completedExecutions.length;
        })(),
      };

      return analytics;
    } catch (error) {
      console.error("Error in getTaskAnalytics:", error);
      throw error;
    }
  },

  // Helper function to scan all items with pagination. `filter` is applied server-side
  // (Scan FilterExpression) so excluded items never reach this process.
  async scanAllItems(
    tableName: string,
    filter?: { FilterExpression: string; ExpressionAttributeValues: Record<string, unknown> },
  ) {
    const items: any[] = [];
    let lastEvaluatedKey: any = undefined;

    do {
      const params: any = {
        TableName: tableName,
        ...filter,
      };

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.scan(params).promise();
      items.push(...(result.Items || []));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);

    return items;
  },

  async addAttachment(
    taskId: string,
    file: {
      originalname: string;
      buffer: Buffer;
      mimetype: string;
    }
  ) {
    try {
      // Get current task to check attachment count
      const task = await this.getTaskById(taskId);
      if (!task) throw new Error("Task not found");

      // Check attachment limit
      const currentAttachments = task.attachments || [];
      if (currentAttachments.length >= 10) {
        throw new Error("Maximum number of attachments (10) reached");
      }

      // Generate a random token (32 characters)
      const randomToken = Array.from(crypto.getRandomValues(new Uint8Array(16)))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");

      const key = `tasks/${taskId}/attachments/${Date.now()}-${randomToken}-${file.originalname
        }`;

      // Upload to S3 without ACL setting
      await s3
        .putObject({
          Bucket: process.env.AWS_S3_BUCKET || "agentweb-user-files",
          Key: key,
          Body: file.buffer,
          ContentType: file.mimetype,
        })
        .promise();

      // Generate regular S3 URL
      const url = `https://${process.env.AWS_S3_BUCKET || "agentweb-user-files"
        }.s3.${process.env.AWS_REGION || "us-west-2"}.amazonaws.com/${key}`;

      // Update task with attachment URL
      const attachments = [
        ...currentAttachments,
        {
          url,
          key,
          filename: file.originalname,
          uploadedAt: new Date().toISOString(),
        },
      ];

      await this.updateTask(taskId, { attachments });

      return { url, key, filename: file.originalname };
    } catch (error) {
      if (error instanceof Error) {
        throw error; // Re-throw the attachment limit error
      }
      handleDynamoDbError(error, "addAttachment");
    }
  },

  async deleteAttachment(taskId: string, key: string) {
    try {
      // Delete from S3
      await s3
        .deleteObject({
          Bucket: process.env.AWS_S3_BUCKET || "agentweb-user-files",
          Key: key,
        })
        .promise();

      // Update task to remove attachment
      const task = await this.getTaskById(taskId);
      if (!task) throw new Error("Task not found");

      const attachments = (task.attachments || []).filter(
        (a: TaskAttachment) => a.key !== key
      );
      await this.updateTask(taskId, { attachments });
    } catch (error) {
      handleDynamoDbError(error, "deleteAttachment");
    }
  },

  async updateTaskOwner(taskId: string, newOwnerId: string) {
    const params = {
      TableName: `${TABLE_PREFIX}AW-Tasks`,
      Key: {
        taskId,
      },
      UpdateExpression: "set userId = :userId",
      ExpressionAttributeValues: {
        ":userId": newOwnerId,
      },
      ReturnValues: "ALL_NEW",
    };

    const result = await dynamodb.update(params).promise();
    return result.Attributes;
  },

  async updateTaskExecutionOwnership(taskId: string, newOwnerId: string) {
    try {
      // Get all executions for this task
      const executions = await this.getTaskExecutions(taskId);

      if (!executions || executions.length === 0) {
        return;
      }

      // Update each execution's userId
      const updatePromises = executions.map(async (execution) => {
        const params = {
          TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
          Key: {
            executionId: execution.executionId,
          },
          UpdateExpression: "set userId = :userId",
          ExpressionAttributeValues: {
            ":userId": newOwnerId,
          },
        };

        return dynamodb.update(params).promise();
      });

      await Promise.all(updatePromises);
    } catch (error) {
      console.error('Error updating task execution ownership:', error);
      throw error;
    }
  },

  async archiveExecution(taskId: string, executionId: string) {
    const params = {
      TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
      Key: {
        executionId,
      },
      UpdateExpression: "SET archived = :archived, archivedAt = :archivedAt",
      ExpressionAttributeValues: {
        ":archived": true,
        ":archivedAt": new Date().toISOString(),
      },
      ReturnValues: "ALL_NEW",
    };

    const result = await dynamodb.update(params).promise();
    return result.Attributes;
  },

  async unarchiveExecution(taskId: string, executionId: string) {
    const params = {
      TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
      Key: {
        executionId,
      },
      UpdateExpression: "REMOVE archived, archivedAt",
      ReturnValues: "ALL_NEW",
    };

    const result = await dynamodb.update(params).promise();
    return result.Attributes;
  },

  async killTaskExecution(executionId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskExecutions`,
        Key: {
          executionId,
        },
        UpdateExpression: "SET killRequested = :killRequested",
        ExpressionAttributeValues: {
          ":killRequested": new Date().toISOString(),
        },
        ReturnValues: "UPDATED_NEW",
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "killTaskExecution");
    }
  },

  async getAvailableTasks(userId: string) {
    try {
      const tasks = await this.getTasksByUserId(userId);
      if (!tasks) return [];
      return tasks.filter((task: any) => task.status === "active");
    } catch (error) {
      handleDynamoDbError(error, "getAvailableTasks");
      return [];
    }
  },

  async getTasksWithKnowledgeBase(userId: string) {
    try {
      // Get all tasks for the user
      const tasks = await this.getTasksByUserId(userId);

      if (!tasks || tasks.length === 0) {
        return [];
      }

      // Filter tasks with non-empty knowledge base (either main content OR files)
      // Also include tasks that have a knowledgeBase URL set even if size=0
      // (size can be incorrectly 0 due to a race condition or update failure)
      const tasksWithKnowledgeBase = tasks.filter((task: any) => {
        const size = typeof task.knowledgeBaseSize === 'string'
          ? parseInt(task.knowledgeBaseSize)
          : task.knowledgeBaseSize || 0;
        const hasKnowledgeBaseUrl = !!task.knowledgeBase;
        const hasFiles = task.knowledgeBaseFiles && task.knowledgeBaseFiles.length > 0;
        return size > 0 || hasKnowledgeBaseUrl || hasFiles;
      });

      // Map to return standardized fields
      const knowledgeBaseTasks = tasksWithKnowledgeBase.map((task: any) => {
        const size = typeof task.knowledgeBaseSize === 'string'
          ? parseInt(task.knowledgeBaseSize)
          : task.knowledgeBaseSize || 0;

        return {
          taskId: task.taskId,
          name: task.name,
          knowledgeBaseSize: size,
          knowledgeBaseType: task.knowledgeBaseType || 'private',
          // ENG-427: keep the signed URL so list_knowledge_base_files can link private KBs
          knowledgeBase: task.knowledgeBase || null,
          knowledgeBaseFiles: task.knowledgeBaseFiles || [],
          knowledgeBaseUpdatedAt: task.knowledgeBaseUpdatedAt || task.updatedAt || task.createdAt,
          // Include additional fields that might be useful
          updatedAt: task.updatedAt || task.createdAt,
          createdAt: task.createdAt
        };
      });

      // Sort by last updated (most recent first)
      knowledgeBaseTasks.sort((a, b) => {
        const dateA = a.knowledgeBaseUpdatedAt
          ? new Date(a.knowledgeBaseUpdatedAt).getTime()
          : 0;
        const dateB = b.knowledgeBaseUpdatedAt
          ? new Date(b.knowledgeBaseUpdatedAt).getTime()
          : 0;
        return dateB - dateA;
      });

      return knowledgeBaseTasks;
    } catch (error) {
      handleDynamoDbError(error, "getTasksWithKnowledgeBase");
      return [];
    }
  },

  async getAllPublicKnowledgeBaseTasks() {
    try {
      // Query using the KnowledgeBaseTypeIndex GSI for efficient retrieval
      const params = {
        TableName: `${TABLE_PREFIX}AW-Tasks`,
        IndexName: 'KnowledgeBaseTypeIndex',
        KeyConditionExpression: 'knowledgeBaseType = :publicType',
        FilterExpression: 'knowledgeBaseSize > :zero',
        ExpressionAttributeValues: {
          ':publicType': 'public',
          ':zero': 0
        },
        ScanIndexForward: false // Sort by knowledgeBaseUpdatedAt descending (most recent first)
      };

      const items = await paginatedQuery(dynamodb, params);

      if (items.length === 0) {
        return [];
      }

      // Map to return standardized fields
      const knowledgeBaseTasks = items.map((task: any) => {
        const size = typeof task.knowledgeBaseSize === 'string'
          ? parseInt(task.knowledgeBaseSize)
          : task.knowledgeBaseSize || 0;

        return {
          taskId: task.taskId,
          userId: task.userId,
          name: task.name,
          knowledgeBaseSize: size,
          knowledgeBaseType: 'public',
          knowledgeBaseFiles: task.knowledgeBaseFiles || [],
          knowledgeBaseUpdatedAt: task.knowledgeBaseUpdatedAt || task.updatedAt || task.createdAt,
          knowledgeBase: task.knowledgeBase,
          updatedAt: task.updatedAt || task.createdAt,
          createdAt: task.createdAt
        };
      });

      // Results are already sorted by knowledgeBaseUpdatedAt descending due to ScanIndexForward: false
      return knowledgeBaseTasks;
    } catch (error) {
      handleDynamoDbError(error, "getAllPublicKnowledgeBaseTasks");
      return [];
    }
  },
};

export const waitlistDb = {
  async add(entry: { email: string; joinedAt: string }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Waitlist`,
        Item: entry,
      };

      await dynamodb.put(params).promise();
      return entry;
    } catch (error) {
      handleDynamoDbError(error, "addToWaitlist");
    }
  },

  async getByEmail(email: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Waitlist`,
        Key: {
          email,
        },
      };

      const result = await dynamodb.get(params).promise();
      return result.Item;
    } catch (error) {
      handleDynamoDbError(error, "getWaitlistByEmail");
    }
  },

  async list(lastEvaluatedKey?: any) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Waitlist`,
        Limit: 50,
        ...(lastEvaluatedKey && { ExclusiveStartKey: lastEvaluatedKey }),
      };

      const result = await dynamodb.scan(params).promise();
      return {
        items: result.Items || [],
        lastEvaluatedKey: result.LastEvaluatedKey,
      };
    } catch (error) {
      console.error("Error listing waitlist:", error);
      throw error;
    }
  },
};

// Legacy recurring task schedules predate the `type: scheduled_chat` discriminator.
// Direct polling for those rows was removed from agent-engine in fb83fc151, but old
// active rows can remain indefinitely overdue. Keep a per-process record so the
// scheduled-chat poll makes each newly observed orphan visible without emitting the
// same warning every five seconds.
const reportedUnsupportedLegacyScheduleIds = new Set<string>();

// A write that loses its race is recomputed, not replayed — replaying a list built
// against different history would clobber whatever landed in between.
const MAX_RUN_RESULT_SHED_ATTEMPTS = 3;

// ENG-1552: an entry is ~200 bytes plus its recipient lists. 30 keeps the log to a few
// KB of the row's 400KB budget (the ENG-1048 shed logic counts it but never trims it)
// while still covering two weeks of a daily schedule at two entries per run.
const MAX_DELIVERY_LOG_ENTRIES = 30;

/**
 * ENG-1048: the run history this row can hold WITH one more result on the end, and
 * the history that was derived from. Returns null when even the incoming result
 * cannot fit, so the caller surfaces the original error rather than writing a lie.
 */
const planRunResultShed = async (scheduleId: string, runResult: any) => {
  const tableName = `${TABLE_PREFIX}AW-TaskSchedules`;
  const existing = (await dynamodb.get({ TableName: tableName, Key: { scheduleId } }).promise()).Item;
  if (!existing) return null;

  const history = Array.isArray(existing.runResults) ? existing.runResults : [];
  const appended = [...history, runResult];
  const { kept, dropped } = trimListToItemBudget(
    { ...existing, runResults: appended },
    'runResults',
    appended,
  );
  if (kept.length === 0) return null;
  if (dropped > 0) {
    console.warn(
      `DynamoDB addRunResult: schedule ${scheduleId} hit the 400KB item limit — dropping the ${dropped} oldest of ${appended.length} run results to record this run`
    );
  }
  return { kept, observed: history };
};

/**
 * ENG-1048: shed the oldest runs AND record the incoming one in a single write, bound
 * to the exact history the new list was built from.
 *
 * The two halves cannot be separated. Trim in one write and append in another, and a
 * failure in between deletes history without recording the run it made room for. So:
 * one `SET`, conditioned on the stored history still being what was read — length AND
 * tail entry, because a concurrent recovery that drops one and appends one leaves the
 * length untouched. On mismatch the caller recomputes; nothing is written from a read
 * that has been overtaken.
 */
const writeShedRunResults = async (
  scheduleId: string,
  kept: any[],
  observed: any[]
): Promise<{ raced: true } | { raced: false; attributes: any }> => {
  const values: Record<string, any> = {
    ':runResults': kept,
    ':updatedAt': new Date().toISOString(),
    ':expectedLength': observed.length,
  };
  let condition = 'size(#runResults) = :expectedLength';
  if (observed.length === 0) {
    condition = `(attribute_not_exists(#runResults) OR ${condition})`;
  } else {
    condition += ` AND #runResults[${observed.length - 1}] = :expectedLast`;
    values[':expectedLast'] = observed[observed.length - 1];
  }

  try {
    const result = await dynamodb.update({
      TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
      Key: { scheduleId },
      UpdateExpression: 'SET #runResults = :runResults, #updatedAt = :updatedAt',
      ExpressionAttributeNames: { '#runResults': 'runResults', '#updatedAt': 'updatedAt' },
      ExpressionAttributeValues: values,
      ConditionExpression: condition,
      ReturnValues: 'ALL_NEW',
    }).promise();
    return { raced: false, attributes: result.Attributes };
  } catch (error: any) {
    if (error?.code === 'ConditionalCheckFailedException' || error?.name === 'ConditionalCheckFailedException') {
      console.warn(
        `DynamoDB addRunResult: schedule ${scheduleId} run history moved under the shed — recomputing.`
      );
      return { raced: true };
    }
    throw error;
  }
};

/**
 * ENG-1363: in `expect`, "the attribute is still UNSET" — matching BOTH spellings
 * production uses for an unset schedule model.
 *
 * `undefined` already means "still absent" and keeps that strict meaning, because
 * consent attributes (ENG-827 `autopublishAuthorized`) depend on absence being
 * absence. But a schedule that inherits the platform default is stored two ways:
 * the attribute is missing on 12 active schedules and holds `""` on 48. Asserting
 * `attribute_not_exists` against the second group is false the moment it is
 * written, so every model switch on the majority of active schedules failed its
 * condition and surfaced as a permanent 409.
 *
 * This is deliberately NOT a relaxation of the guard. It still binds the write to
 * the state the caller decided from — it just spells that state the way the data
 * actually spells it. A row holding a real model still fails the condition, which
 * is what stops a stale "unset" decision overwriting somebody else's pin.
 */
export const EXPECT_UNSET = Symbol.for("agentweb.schedule.expectUnset");

/**
 * ENG-2816 (step 3): the one tolerant reader of a schedule's `provenance` (the String Set naming the content fields a share-link
 * visitor wrote). Lives in utils/scheduleProvenance.ts so the pure publish resolver can use it without importing this module;
 * exported here because the db layer is where the attribute's three shapes (a DynamoDBSet off the wire, an array in memory and in
 * API responses, absent) meet.
 */
export { readScheduleProvenance };

/**
 * A schedule item as the rest of the app should see it: `provenance`, when present, is a sorted array, never the DocumentClient's
 * `DynamoDBSet` wrapper (which would otherwise leak into API responses and be spread, compared and cloned as an object). An item
 * with no `provenance` attribute (every schedule that predates this change) comes back as the SAME object, untouched.
 */
const withReadableProvenance = <T>(item: T): T => {
  if (!item || typeof item !== "object") return item;
  const raw = (item as any).provenance;
  if (raw === undefined) return item;
  return { ...(item as any), provenance: readScheduleProvenance(raw) };
};

/** `withReadableProvenance` over a list; the same array comes back when no item carries the attribute. */
const withReadableProvenanceAll = <T>(items: T[]): T[] =>
  Array.isArray(items) && items.some((item) => item && typeof item === "object" && (item as any).provenance !== undefined)
    ? items.map(withReadableProvenance)
    : items;

export const scheduleDb = {
  async createSchedule(schedule: {
    scheduleId: string;
    taskId: string;
    userId: string;
    frequency: string; // 'daily', 'weekly', 'monthly', 'every_n_days', or cron expression
    frequencyIntervalDays?: number; // Required when frequency is 'every_n_days' (>= 1)
    nextRunTime: string;
    status: string; // 'active' or 'inactive'
    createdAt: string;
    lastRunTime?: string;
    timezone?: string;
    // Additional fields for scheduled chats
    scheduleName?: string;
    description?: string;
    startingMessage?: string;
    keywords?: string[];
    requiredFunctionCalls?: string[];
    functionCallMinCalls?: { [functionName: string]: number };
    emailNotifications?: string[];
    dailyDigest?: boolean;
    // ENG-1131 follow-up: owner opt-out for the proactive sourcing-block
    // transition email specifically (does not affect the schedule-card badge,
    // per-run emails, or run history).
    disableSourcingBlockAlerts?: boolean;
    // ENG-2493: the owner explicitly declined email (MCP `email_notifications: []`).
    // Absent = false. Alert senders skip their owner-address fallback when true.
    emailOptOut?: boolean;
    updatedAt?: string;
    sessionId?: string | null;
    type?: string;
    emailCampaignTaskId?: string;
    llmModel?: string;
    // ENG-669: who chose `llmModel`: 'system' = inherited from an admin-authored schedule template (AgentWeb's
    // choice, exempt from the tier model allowlist); 'user' or absent = the owner's pin. Additive, optional.
    llmModelSource?: 'user' | 'system';
    llmBackupModel?: string;
    llmBackupSource?: 'user' | 'system';
    llmBackupNeedsConfirmation?: boolean;
    runCount?: number; // -1 for unlimited, positive integer for limited runs
    variables?: Array<{ name: string; description?: string }>;
    variableValues?: { [variableName: string]: string };
    variableRequestStatus?: 'idle' | 'pending' | 'provided';
    variableRequestSentAt?: string;
    variableValuesUpdatedAt?: string;
    variableRequestAccessTokenHash?: string;
    variableRequestAccessTokenExpiresAt?: string;
    variableRequestAccessTokenConsumedAt?: string;
    // ENG-2816 (step 3): the content fields a share-link visitor wrote (see utils/scheduleProvenance.ts). Stored as a DynamoDB
    // String Set; an empty or absent list writes NO attribute (a Set cannot be empty, and an unmarked schedule carries nothing).
    provenance?: string[];
  }) {
    try {
      const { provenance, ...rest } = schedule;
      const marks = readScheduleProvenance(provenance);
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        // A schedule that never carried the key is written exactly as before (the same object).
        Item: marks.length > 0 ? { ...rest, provenance: dynamodb.createSet(marks) } : ('provenance' in schedule ? rest : schedule),
      };

      await writeWithEvaluationGuard(dynamodb, schedule.userId, TABLE_PREFIX, { Put: params });
      return schedule;
    } catch (error) {
      handleDynamoDbError(error, "createSchedule");
    }
  },

  async getSchedulesByTaskId(taskId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        IndexName: "TaskIdIndex",
        KeyConditionExpression: "taskId = :taskId",
        ExpressionAttributeValues: {
          ":taskId": taskId,
        },
      };

      return withReadableProvenanceAll(await paginatedQuery(dynamodb, params));
    } catch (error) {
      handleDynamoDbError(error, "getSchedulesByTaskId");
    }
  },

  /**
   * `consistent` asks for a strongly consistent read. Only a security decision needs it (ENG-2816: is this schedule marked as
   * visitor-written, right now); every other caller keeps the default eventually consistent read and its cost.
   */
  async getScheduleById(scheduleId: string, options?: { consistent?: boolean }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: {
          scheduleId,
        },
        ...(options?.consistent ? { ConsistentRead: true } : {}),
      };

      const result = await dynamodb.get(params).promise();
      return withReadableProvenance(result.Item);
    } catch (error) {
      handleDynamoDbError(error, "getScheduleById");
    }
  },

  /**
   * Every schedule in the table, paginated. A full scan, so this is for one-off
   * operator work (the ENG-827 consent migration) — never a request path. The
   * prefixed table name stays inside this module, which is the only reason a
   * script can enumerate schedules without knowing about TABLE_PREFIX.
   */
  async getAllSchedules(): Promise<any[]> {
    try {
      return withReadableProvenanceAll(await taskDb.scanAllItems(`${TABLE_PREFIX}AW-TaskSchedules`));
    } catch (error) {
      // Rethrows. A scan that dies halfway must not read as "no schedules" — that
      // would turn a transient failure into a migration that silently grants nothing.
      handleDynamoDbError(error, "getAllSchedules");
      return [];
    }
  },

  async updateSchedule(
    scheduleId: string,
    updates: Partial<{
      frequency: string;
      frequencyIntervalDays: number;
      nextRunTime: string;
      status: string;
      lastRunTime: string;
      timezone: string;
      scheduleName: string;
      description: string;
      startingMessage: string;
      keywords: string[];
      requiredFunctionCalls: string[];
      functionCallMinCalls: { [functionName: string]: number };
      emailNotifications: string[];
      dailyDigest: boolean;
      selfImprove: boolean;
      // ENG-396: opt-in full autonomy — headless runs auto-take Emma's recommended
      // option on a blocking question instead of parking (waives the human gate on
      // irreversible decisions). Default off.
      fullAutonomy?: boolean;
      // ENG-803: owner opt-OUT holding this schedule's unattended runs at the publish
      // step. Distinct from fullAutonomy on purpose: that waives "pause and ask me"
      // on mid-run decisions, which is not the same consent as "post to the world on
      // my behalf". Settable ONLY by the owner — deliberately absent from the
      // manage_scheduled_chat MCP allowlist so the model can neither grant itself
      // publishing authority nor silence its own publishing. Default off (= publish).
      // ENG-803: owner's explicit hold. Outranks any grant below — an owner who asked
      // to review stays reviewing.
      requirePublishApproval?: boolean;
      // ENG-827: AFFIRMATIVE consent to publish unattended to a live connected account
      // without the owner seeing the content first. Absence is NOT consent. Settable
      // only by the owner (portal checkbox / owner-only endpoint); the MCP surface can
      // REVOKE it but never grant it.
      autopublishAuthorized?: boolean;
      // ENG-827: the publish tools the owner approved when consenting. Consent is bound
      // to THIS list, so a later edit to requiredFunctionCalls cannot re-scope it onto a
      // tool they never saw. An empty list authorizes nothing.
      autopublishAuthorizedTools?: string[];
      autopublishAuthorizedAt?: string | null;
      autopublishAuthorizedBy?: string | null;
      promptRevisions: Array<{ startingMessage: string; updatedAt: string }>;
      updatedAt: string;
      emailCampaignTaskId: string;
      runCount: number;
      llmModel: string;
      llmBackupModel: string;
      llmBackupSource: 'user' | 'system';
      llmBackupNeedsConfirmation: boolean;
      variables: Array<{ name: string; description?: string }>;
      variableValues: { [variableName: string]: string };
      variableRequestStatus: 'idle' | 'pending' | 'provided';
      variableRequestSentAt: string;
      variableValuesUpdatedAt: string;
      variableRequestAccessTokenHash: string;
      variableRequestAccessTokenExpiresAt: string;
      variableRequestAccessTokenConsumedAt: string;
      zeroAssistantRetryCount: number;
      // ENG-971: marks the requeued zero-output run to CONTINUE the abandoned
      // session rather than restart it, so work that already published is not
      // repeated. Consumed (at most once) by the next dispatch.
      pendingResumeSessionId: string;
      lastZeroAssistantOutputAt: string;
      lastZeroAssistantOutputSessionId: string;
      // ENG-2816 (step 3): NOT a stored attribute. Members to ADD to the schedule's `provenance` String Set (see
      // utils/scheduleProvenance.ts), carried in the SAME UpdateExpression as the content change they describe, so a visitor's content
      // and its mark land together or not at all. Marks are only ever added here; the whole attribute comes off through
      // `removeAttributes: ['provenance']` (the adopt route), which works on whatever shape the stored value has.
      provenanceAdd: string[];
    }>,
    /**
     * ENG-827: attributes that must STILL hold for this write to land, as read a
     * moment ago. `undefined` means the attribute must still be absent.
     */
    expect?: Record<string, any>,
    /**
     * ENG-1048: shed `count` of the OLDEST run results as part of THIS write. The trim
     * exists to make room for the edit, so the two have to land together — shedding
     * first and then failing the edit would delete history for a save that never
     * happened. `expectedLength` binds the removal to the history the count was
     * measured against, so a run recording at the same moment cannot leave this write
     * taking a second prefix off an already-shortened list. `expectedLast` pins the
     * tail with it: an overflow recovery that drops one entry and appends its own
     * leaves the length unchanged, and length alone would wave the stale count
     * through. Capped at MAX_ATOMIC_RUN_RESULT_REMOVALS by the caller.
     */
    shedRunResults?: { count: number; expectedLength: number; expectedLast?: any },
    /**
     * Attributes to REMOVE outright, restoring "never set" rather than writing a
     * blank. Explicit rather than inferred from an undefined value: an absent
     * attribute is a meaningful state -- a schedule with no `llmModel` INHERITS
     * the platform default and follows it as it moves, where any stored value
     * would not -- and deleting configuration is too consequential to happen
     * because an optional field came through undefined.
     */
    removeAttributes?: string[]
  ) {
    // ENG-2816 (step 3): split the non-stored provenance key off BEFORE the SET loop below, which would otherwise turn it into
    // `SET #provenanceAdd = ...` on an attribute that does not exist.
    const { provenanceAdd, ...storedUpdates } = updates as Record<string, any>;
    const provenanceToAdd = readScheduleProvenance(provenanceAdd);
    if (storedUpdates.provenance !== undefined) {
      // A direct SET would store a List, and the next ADD on it would fail. The set is only ever touched through ADD, and removed
      // whole through removeAttributes.
      throw new Error('updateSchedule: set provenance through provenanceAdd, not as an attribute.');
    }
    if (provenanceToAdd.length > 0 && (removeAttributes || []).includes('provenance')) {
      throw new Error('updateSchedule: provenance cannot be added to and removed in one write.');
    }
    try {
      const updateExpressions: string[] = [];
      const expressionAttributeNames: { [key: string]: string } = {};
      const expressionAttributeValues: { [key: string]: any } = {};

      // An `undefined` value is NEVER emitted as a SET. `Object.entries` still
      // yields the key, so doing so produced `SET #k = :k` while the
      // DocumentClient marshaller DROPPED `:k` -- an expression referencing a
      // value that never reached DynamoDB, which fails the entire write with a
      // ValidationException. Skipping makes a stray undefined a no-op rather than
      // a crash. Deliberate removal goes through `removeAttributes` instead, so
      // it can never be triggered by an accidentally-undefined field.
      Object.entries(storedUpdates).forEach(([key, value]) => {
        if (value === undefined) return;
        updateExpressions.push(`#${key} = :${key}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:${key}`] = value;
      });

      const attributeRemovals: string[] = [];
      for (const key of removeAttributes || []) {
        // One key cannot be both SET and REMOVEd in a single expression, and the
        // explicit removal wins because the caller named it outright.
        const setIndex = updateExpressions.indexOf(`#${key} = :${key}`);
        if (setIndex >= 0) {
          updateExpressions.splice(setIndex, 1);
          delete expressionAttributeValues[`:${key}`];
        }
        expressionAttributeNames[`#${key}`] = key;
        attributeRemovals.push(`#${key}`);
      }

      // ENG-827: an optional "only if this is still true" clause. A caller that
      // DERIVES what it writes from what it read cannot write unconditionally — a
      // concurrent edit between the two turns the write into a decision nobody made.
      // Expressed as expected attribute values so the check and the write are one
      // operation; on mismatch DynamoDB throws ConditionalCheckFailedException and
      // the caller decides what to tell the user.
      const conditionExpressions: string[] = [];
      Object.entries(expect || {}).forEach(([key, value], index) => {
        const alias = `expected${index}`;
        expressionAttributeNames[`#${alias}`] = key;
        if (value === undefined) {
          conditionExpressions.push(`attribute_not_exists(#${alias})`);
          return;
        }
        // ENG-1363: "still unset" is absent OR empty. One clause, so the whole
        // condition stays a single conjunction and the write stays atomic.
        if (value === EXPECT_UNSET) {
          conditionExpressions.push(
            `(attribute_not_exists(#${alias}) OR #${alias} = :${alias})`,
          );
          expressionAttributeValues[`:${alias}`] = '';
          return;
        }
        conditionExpressions.push(`#${alias} = :${alias}`);
        expressionAttributeValues[`:${alias}`] = value;
      });

      // ENG-1048: removing by index (rather than SETting a list built from a read)
      // is what makes this safe against a run finishing mid-edit: appends land at the
      // tail, so index 0 still names the oldest entry. `runResults` is never also SET
      // here — overlapping document paths in one expression are rejected.
      // Both kinds of removal share ONE clause: DynamoDB allows a single REMOVE
      // per expression, so these are collected rather than assigned, or whichever
      // ran second would silently discard the other.
      const removeTargets: string[] = [...attributeRemovals];
      if (shedRunResults && shedRunResults.count > 0) {
        expressionAttributeNames['#runResults'] = 'runResults';
        removeTargets.push(
          ...Array.from(
            { length: Math.min(shedRunResults.count, MAX_ATOMIC_RUN_RESULT_REMOVALS) },
            (_, index) => `#runResults[${index}]`
          )
        );
        conditionExpressions.push('size(#runResults) = :expectedRunResultsLength');
        expressionAttributeValues[':expectedRunResultsLength'] = shedRunResults.expectedLength;
        if (shedRunResults.expectedLast !== undefined && shedRunResults.expectedLength > 0) {
          conditionExpressions.push(
            `#runResults[${shedRunResults.expectedLength - 1}] = :expectedRunResultsLast`
          );
          expressionAttributeValues[':expectedRunResultsLast'] = shedRunResults.expectedLast;
        }
      }

      // A removal-only update has nothing to SET, and a bare `SET ` is a syntax
      // error -- so each clause is emitted only when it has targets.
      const clauses: string[] = [];
      if (updateExpressions.length > 0) clauses.push(`SET ${updateExpressions.join(", ")}`);
      if (removeTargets.length > 0) clauses.push(`REMOVE ${removeTargets.join(", ")}`);
      // ENG-2816 (step 3): the provenance mark rides the SAME expression as the content change it describes. A write that carries
      // only a mark is a real write and must not fall into the "nothing to do" return below.
      if (provenanceToAdd.length > 0) {
        expressionAttributeNames['#provenance'] = 'provenance';
        expressionAttributeValues[':provenanceAdd'] = dynamodb.createSet(provenanceToAdd);
        clauses.push('ADD #provenance :provenanceAdd');
      }
      if (clauses.length === 0) {
        // Nothing to do. Returning beats sending an empty expression, which
        // DynamoDB rejects, and beats pretending a write happened.
        return undefined;
      }

      const params: any = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: {
          scheduleId,
        },
        UpdateExpression: clauses.join(" "),
        ExpressionAttributeNames: expressionAttributeNames,
        ReturnValues: "ALL_NEW",
      };
      // An empty value map is itself a validation error, so it is only attached
      // when the expression actually references values.
      if (Object.keys(expressionAttributeValues).length > 0) {
        params.ExpressionAttributeValues = expressionAttributeValues;
      }
      if (conditionExpressions.length > 0) {
        params.ConditionExpression = conditionExpressions.join(" AND ");
      }

      const result = await dynamodb.update(params).promise();
      return withReadableProvenance(result.Attributes);
    } catch (error) {
      handleDynamoDbError(error, "updateSchedule");
    }
  },

  async addRunResult(scheduleId: string, runResult: any) {
    const params = {
      TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
      Key: {
        scheduleId,
      },
      UpdateExpression: 'SET #runResults = list_append(if_not_exists(#runResults, :emptyList), :runResult), #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#runResults': 'runResults',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':runResult': [runResult],
        ':emptyList': [],
        ':updatedAt': new Date().toISOString(),
      },
      ReturnValues: 'ALL_NEW',
    };

    try {
      const result = await dynamodb.update(params).promise();
      return withReadableProvenance(result.Attributes);
    } catch (error) {
      // ENG-1048: the row is at DynamoDB's 400KB ceiling — make room and retry.
      if (isDynamoItemSizeError(error)) {
        try {
          for (let attempt = 1; attempt <= MAX_RUN_RESULT_SHED_ATTEMPTS; attempt++) {
            const plan = await planRunResultShed(scheduleId, runResult);
            if (plan === null) break;
            const written = await writeShedRunResults(scheduleId, plan.kept, plan.observed);
            if (written.raced) continue;
            return withReadableProvenance(written.attributes);
          }
        } catch (recoveryError) {
          // Recovery failed too — report the condition that actually stopped the write.
          console.error(`DynamoDB addRunResult: could not make room on schedule ${scheduleId}:`, recoveryError);
        }
      }
      handleDynamoDbError(error, "addRunResult");
      throw error;
    }
  },


  /**
   * ENG-1552: append one delivery-state transition to the schedule's `deliveryLog`,
   * optionally refreshing the `lastKnownSensitive` breadcrumb in the same write.
   *
   * Conditioned on the row still existing: an unconditional UpdateItem on a schedule
   * deleted mid-run would recreate it as an orphan holding nothing but this log.
   * The log is capped at MAX_DELIVERY_LOG_ENTRIES by removing the oldest entries
   * after the append; that trim is bound to the length it measured, so a concurrent
   * append can at worst leave the log briefly over the cap, never drop a fresh entry.
   */
  async appendDeliveryLogEntry(
    scheduleId: string,
    entry: Record<string, any>,
    extra?: { lastKnownSensitive?: boolean }
  ) {
    const tableName = `${TABLE_PREFIX}AW-TaskSchedules`;
    const names: Record<string, string> = { '#deliveryLog': 'deliveryLog', '#scheduleId': 'scheduleId' };
    const values: Record<string, any> = { ':entry': [entry], ':emptyList': [] };
    const sets = ['#deliveryLog = list_append(if_not_exists(#deliveryLog, :emptyList), :entry)'];
    if (typeof extra?.lastKnownSensitive === 'boolean') {
      names['#lastKnownSensitive'] = 'lastKnownSensitive';
      names['#lastKnownSensitiveAt'] = 'lastKnownSensitiveAt';
      values[':lastKnownSensitive'] = extra.lastKnownSensitive;
      values[':lastKnownSensitiveAt'] = entry.at || new Date().toISOString();
      sets.push('#lastKnownSensitive = :lastKnownSensitive', '#lastKnownSensitiveAt = :lastKnownSensitiveAt');
    }
    let length = 0;
    try {
      const result = await dynamodb.update({
        TableName: tableName,
        Key: { scheduleId },
        UpdateExpression: `SET ${sets.join(', ')}`,
        ConditionExpression: 'attribute_exists(#scheduleId)',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'UPDATED_NEW',
      }).promise();
      length = Array.isArray(result.Attributes?.deliveryLog) ? result.Attributes!.deliveryLog.length : 0;
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException' || error?.name === 'ConditionalCheckFailedException') {
        return; // schedule deleted — nothing to record against
      }
      handleDynamoDbError(error, 'appendDeliveryLogEntry');
      throw error;
    }

    const excess = length - MAX_DELIVERY_LOG_ENTRIES;
    if (excess <= 0) return;
    try {
      await dynamodb.update({
        TableName: tableName,
        Key: { scheduleId },
        UpdateExpression: `REMOVE ${Array.from({ length: excess }, (_, i) => `#deliveryLog[${i}]`).join(', ')}`,
        ConditionExpression: 'size(#deliveryLog) = :measured',
        ExpressionAttributeNames: { '#deliveryLog': 'deliveryLog' },
        ExpressionAttributeValues: { ':measured': length },
      }).promise();
    } catch (error: any) {
      // Raced by another append — that writer's own trim takes over. Anything else
      // is logged only: an over-long log is harmless, a thrown error is not.
      if (!(error?.code === 'ConditionalCheckFailedException' || error?.name === 'ConditionalCheckFailedException')) {
        console.error(`DynamoDB appendDeliveryLogEntry: could not trim delivery log on schedule ${scheduleId}:`, error);
      }
    }
  },

  async getRunResults(scheduleId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: {
          scheduleId,
        },
      };

      const result = await dynamodb.get(params).promise();
      return result.Item?.runResults || [];
    } catch (error) {
      handleDynamoDbError(error, "getRunResults");
      return [];
    }
  },

  async getSchedulesReadyToRun() {
    try {
      const now = new Date().toISOString();
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        IndexName: 'StatusStartTimeIndex',
        KeyConditionExpression: '#status = :status AND #nextRunTime <= :now',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#nextRunTime': 'nextRunTime',
        },
        ExpressionAttributeValues: {
          ':status': 'active',
          ':now': now,
        },
      };

      const dueSchedules = await paginatedQuery(dynamodb, params);
      const newlyDetectedLegacyIds: string[] = [];

      for (const schedule of dueSchedules) {
        const isLegacyTaskSchedule = !schedule.type && Boolean(schedule.taskId);
        if (
          isLegacyTaskSchedule &&
          typeof schedule.scheduleId === 'string' &&
          !reportedUnsupportedLegacyScheduleIds.has(schedule.scheduleId)
        ) {
          reportedUnsupportedLegacyScheduleIds.add(schedule.scheduleId);
          newlyDetectedLegacyIds.push(schedule.scheduleId);
        }
      }

      if (newlyDetectedLegacyIds.length > 0) {
        console.warn(JSON.stringify({
          event: 'scheduled_chat_schedule_skipped',
          reason: 'legacy_task_schedule_unsupported',
          count: newlyDetectedLegacyIds.length,
          scheduleIds: newlyDetectedLegacyIds.sort(),
        }));
      }

      return withReadableProvenanceAll(dueSchedules.filter((schedule: any) => schedule.type === 'scheduled_chat'));
    } catch (error) {
      handleDynamoDbError(error, "getSchedulesReadyToRun");
      return [];
    }
  },

  // ENG-324: durable in-flight lease for scheduled-chat runs. A run that is
  // killed mid-flight (deploy SIGTERM past the drain ceiling, SIGKILL, OOM) can
  // never persist its own failure/requeue from the in-process catch, leaving the
  // session at messageCount=2 with no run result. These helpers stamp a lease on
  // dispatch, heartbeat it while the run is alive, and let a surviving instance
  // reconcile (requeue) any lease whose heartbeat has gone stale.
  // ENG-657 (Greptile): conditional on no existing lease, so two dispatchers that
  // both pick up the same due schedule (a genuine cross-instance race, not
  // hypothetical — the whole reconciler exists because instances come and go
  // under deploy) can't blindly clobber each other's runInFlight. The old
  // unconditional SET let a second caller overwrite the first's lease, and later
  // clear it out from under the still-running first attempt via its own
  // conditional-on-runId clearRunInFlight — leaving the real run invisible to
  // reconciliation. Returns which happened so the caller can bail out entirely
  // (not touch anything) rather than proceed alongside an already-running attempt.
  async setRunInFlight(
    scheduleId: string,
    lease: { runId: string; sessionId: string; startedAt: string; instanceId: string }
  ): Promise<'acquired' | 'already_in_flight' | 'unknown'> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: 'SET runInFlight = :lease',
        ConditionExpression: 'attribute_not_exists(runInFlight)',
        ExpressionAttributeValues: {
          ':lease': { ...lease, heartbeatAt: lease.startedAt },
        },
      }).promise();
      return 'acquired';
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') return 'already_in_flight';
      handleDynamoDbError(error, 'setRunInFlight');
      return 'unknown';
    }
  },

  // Attach the run's session id to an existing in-flight lease. ENG-479: the lease
  // is now stamped BEFORE the session exists (so a hard-kill in the session-creation
  // window is still reconciler-visible), which means it initially carries no
  // sessionId; this fills it in once createChatSession returns, so the reconciler's
  // recovery can annotate the right session. Conditional on runId (like the
  // heartbeat) so it can never resurrect a lease a reconciler already reaped or a
  // newer run replaced. Returns whether the write actually landed — ENG-657's resume
  // path needs to know this (a failed attach must abort the resume rather than
  // proceed on an unconfirmed lease), while the fresh-session path can still treat
  // it as best-effort (a fresh session has nothing to duplicate if attach fails).
  async attachSessionToRunInFlight(scheduleId: string, runId: string, sessionId: string): Promise<boolean> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: 'SET runInFlight.sessionId = :sid',
        ConditionExpression: 'runInFlight.runId = :runId',
        ExpressionAttributeValues: { ':sid': sessionId, ':runId': runId },
      }).promise();
      return true;
    } catch (error: any) {
      if (error?.code !== 'ConditionalCheckFailedException') {
        console.error('DynamoDB attachSessionToRunInFlight error:', error);
      }
      return false;
    }
  },

  // Refresh the lease's heartbeat. Conditional on the runId so a heartbeat can
  // never resurrect a lease that a reconciler already reaped (or a newer run
  // replaced). A failed condition means "someone else owns this now" — swallow.
  async heartbeatRunInFlight(scheduleId: string, runId: string): Promise<void> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: 'SET runInFlight.heartbeatAt = :now',
        ConditionExpression: 'runInFlight.runId = :runId',
        ExpressionAttributeValues: { ':now': new Date().toISOString(), ':runId': runId },
      }).promise();
    } catch (error: any) {
      // Best-effort, fired from a timer via `void` — never rethrow (that would be
      // an unhandled rejection). A stale condition just means the lease moved on.
      if (error?.code !== 'ConditionalCheckFailedException') {
        console.error('DynamoDB heartbeatRunInFlight error:', error);
      }
    }
  },

  // Clear the lease when the run settles normally. Conditional on runId so a
  // run that finishes right after being reaped doesn't wipe the reconciler's
  // requeue. Returns true when this call cleared the lease.
  async clearRunInFlight(scheduleId: string, runId: string): Promise<boolean> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: 'REMOVE runInFlight',
        ConditionExpression: 'runInFlight.runId = :runId',
        ExpressionAttributeValues: { ':runId': runId },
      }).promise();
      return true;
    } catch (error: any) {
      if (error.code === 'ConditionalCheckFailedException') return false;
      handleDynamoDbError(error, 'clearRunInFlight');
      return false;
    }
  },

  // ENG-657: atomically CLAIM the resume marker so a session is resumed by at most
  // one dispatcher. The conditional REMOVE succeeds for exactly one caller whose read
  // matches the stored sessionId; any concurrent dispatcher (or a marker that changed
  // underneath) gets ConditionalCheckFailed and returns false, and must NOT resume —
  // preventing two workers from continuing the same session in parallel. Returns true
  // only when THIS caller won the claim.
  async claimPendingResume(scheduleId: string, sessionId: string): Promise<boolean> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: 'REMOVE pendingResumeSessionId',
        ConditionExpression: 'pendingResumeSessionId = :sid',
        ExpressionAttributeValues: { ':sid': sessionId },
      }).promise();
      return true;
    } catch (error: any) {
      if (error.code === 'ConditionalCheckFailedException') return false;
      handleDynamoDbError(error, 'claimPendingResume');
      return false;
    }
  },

  // ENG-657 (Greptile): claim the resume marker AND pause the schedule in ONE
  // atomic conditional write, not two sequential steps. Two sequential steps
  // (claim, then a separately-retried pause) can split: the claim succeeds,
  // consuming the marker, but every pause-write attempt then fails — leaving an
  // ACTIVE schedule with no resume identity, so its next natural fire restarts
  // from scratch and duplicates the abandoned session's side effects. A single
  // atomic write can't partially apply: it either pauses AND consumes the marker
  // together, or (on any failure, transient or lost-race) touches nothing at
  // all — the marker survives intact for a safe retry either way.
  async claimAndPauseUnresumable(scheduleId: string, sessionId: string): Promise<'paused' | 'lost_claim' | 'error'> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: 'SET #status = :paused, updatedAt = :now REMOVE pendingResumeSessionId',
        ConditionExpression: 'pendingResumeSessionId = :sid',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':paused': 'paused',
          ':now': new Date().toISOString(),
          ':sid': sessionId,
        },
      }).promise();
      return 'paused';
    } catch (error: any) {
      if (error.code === 'ConditionalCheckFailedException') return 'lost_claim';
      console.error('DynamoDB claimAndPauseUnresumable error:', error);
      return 'error';
    }
  },

  // Scheduled-chat schedules that currently hold an in-flight lease. Sparse by
  // nature — most schedules have no runInFlight. We sweep BOTH 'active' and
  // 'paused' partitions of StatusStartTimeIndex: a runCount-limited schedule
  // auto-pauses at dispatch (before its final run sets a lease), so an abandoned
  // run on a paused schedule would otherwise never be reaped. Volume is low;
  // promote to a dedicated sparse GSI if the schedule count ever grows large.
  async getInFlightSchedules(): Promise<any[]> {
    try {
      const statuses = ['active', 'paused'];
      const results = await Promise.all(statuses.map(status =>
        paginatedQuery(dynamodb, {
          TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
          IndexName: 'StatusStartTimeIndex',
          KeyConditionExpression: '#status = :status',
          FilterExpression: '#type = :type AND attribute_exists(runInFlight)',
          ExpressionAttributeNames: { '#status': 'status', '#type': 'type' },
          ExpressionAttributeValues: { ':status': status, ':type': 'scheduled_chat' },
        })
      ));
      return withReadableProvenanceAll(results.flat());
    } catch (error) {
      // Best-effort reconciler input: a transient list failure just skips this
      // sweep (the next one retries), so log and return empty rather than throw.
      console.error('DynamoDB getInFlightSchedules error:', error);
      return [];
    }
  },

  // Single-winner claim of an abandoned run: atomically REMOVE the stale lease
  // and (optionally) requeue the schedule, conditional on the runId still
  // matching. Exactly one reconciler across all instances wins; the rest get
  // ConditionalCheckFailed and return false (no-op). When `requeue` is null the
  // run has exceeded the requeue cap — the lease is cleared but not rescheduled.
  async claimAbandonedRun(
    scheduleId: string,
    runId: string,
    // ENG-657: `resumeSessionId`, when set, marks the requeued run to CONTINUE the
    // named session from its last persisted step (the reconciler decided it ended
    // on a safe boundary) instead of restarting the task in a fresh session. The
    // next dispatch reads `pendingResumeSessionId`; when absent we REMOVE any stale
    // marker so a prior resume can never leak into an unrelated later run.
    requeue: { nextRunTime: string; retryCount: number; sessionId: string; lastAt: string; resumeSessionId?: string } | null
  ): Promise<boolean> {
    const nowIso = new Date().toISOString();
    try {
      if (requeue) {
        const setParts = [
          '#status = :active', 'nextRunTime = :nextRunTime', 'zeroAssistantRetryCount = :n',
          'lastZeroAssistantOutputAt = :lastAt', 'lastZeroAssistantOutputSessionId = :sid', 'updatedAt = :now',
        ];
        const removeParts = ['runInFlight'];
        const values: Record<string, any> = {
          ':active': 'active',
          ':nextRunTime': requeue.nextRunTime,
          ':n': requeue.retryCount,
          ':lastAt': requeue.lastAt,
          ':sid': requeue.sessionId,
          ':now': nowIso,
          ':runId': runId,
        };
        if (requeue.resumeSessionId) {
          setParts.push('pendingResumeSessionId = :resumeSid');
          values[':resumeSid'] = requeue.resumeSessionId;
        } else {
          removeParts.push('pendingResumeSessionId');
        }
        await dynamodb.update({
          TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
          Key: { scheduleId },
          UpdateExpression: `SET ${setParts.join(', ')} REMOVE ${removeParts.join(', ')}`,
          ConditionExpression: 'runInFlight.runId = :runId',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: values,
        }).promise();
      } else {
        await dynamodb.update({
          TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
          Key: { scheduleId },
          UpdateExpression: 'SET updatedAt = :now REMOVE runInFlight',
          ConditionExpression: 'runInFlight.runId = :runId',
          ExpressionAttributeValues: { ':now': nowIso, ':runId': runId },
        }).promise();
      }
      return true;
    } catch (error: any) {
      if (error.code === 'ConditionalCheckFailedException') return false;
      handleDynamoDbError(error, 'claimAbandonedRun');
      return false;
    }
  },

  async getSocialEngagementActionsUpTo(windowEnd: string): Promise<any[]> {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        IndexName: 'StatusStartTimeIndex',
        KeyConditionExpression: '#status = :status AND #nextRunTime <= :windowEnd',
        FilterExpression: '#type = :type',
        ExpressionAttributeNames: {
          '#status': 'status',
          '#nextRunTime': 'nextRunTime',
          '#type': 'type',
        },
        ExpressionAttributeValues: {
          ':status': 'active',
          ':windowEnd': windowEnd,
          ':type': 'social_engagement_action',
        },
      };
      const result = await dynamodb.query(params).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, 'getSocialEngagementActionsUpTo');
      return [];
    }
  },

  async claimAction(scheduleId: string, instanceId: string): Promise<boolean> {
    const staleThreshold = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: 'SET claimedAt = :now, claimedBy = :instanceId',
        ConditionExpression: 'attribute_not_exists(claimedAt) OR claimedAt <= :staleThreshold',
        ExpressionAttributeValues: {
          ':now': new Date().toISOString(),
          ':instanceId': instanceId,
          ':staleThreshold': staleThreshold,
        },
      }).promise();
      return true;
    } catch (error: any) {
      if (error.code === 'ConditionalCheckFailedException') return false;
      handleDynamoDbError(error, 'claimAction');
      return false;
    }
  },

  /**
   * ENG-3047: pass `expected` (the due time and last run time the caller read) to make
   * the advance land only if the row still carries both. Of two callers that read the
   * same due row, one advances and decrements `runCount`; the other gets an error
   * marked `preconditionFailed` and has changed nothing. `lastRunTime` is checked as
   * well because it moves on every fire: an edit that puts the old due time back
   * cannot let a caller holding the older row through. A `lastRunTime` that was read
   * as anything but a non-empty string or absent is not checked. Without `expected`
   * the write is unconditional.
   */
  async updateScheduleAfterRun(scheduleId: string, lastRunTime: string, nextRunTime: string, decrementRunCount: boolean = true, expected?: { nextRunTime: string; lastRunTime?: unknown }) {
    try {
      // First, get the current schedule to check runCount
      const getParams = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
      };
      const currentSchedule = await dynamodb.get(getParams).promise();
      const runCount = currentSchedule.Item?.runCount;

      // Determine if we should pause the schedule
      // When runCount is 1, after decrementing it will be 0, so we should pause
      const shouldPause = decrementRunCount && runCount !== undefined && runCount !== -1 && runCount === 1;

      // Build update expression dynamically
      const updateParts: string[] = [
        '#lastRunTime = :lastRunTime',
        '#nextRunTime = :nextRunTime',
        '#updatedAt = :updatedAt',
      ];
      const attributeNames: { [key: string]: string } = {
        '#lastRunTime': 'lastRunTime',
        '#nextRunTime': 'nextRunTime',
        '#updatedAt': 'updatedAt',
      };
      const attributeValues: { [key: string]: any } = {
        ':lastRunTime': lastRunTime,
        ':nextRunTime': nextRunTime,
        ':updatedAt': new Date().toISOString(),
      };

      // Handle runCount decrement
      if (decrementRunCount && runCount !== undefined && runCount !== -1) {
        updateParts.push('#runCount = #runCount - :one');
        attributeNames['#runCount'] = 'runCount';
        attributeValues[':one'] = 1;
      }

      // Auto-pause if runCount reaches 0
      if (shouldPause) {
        updateParts.push('#status = :paused');
        attributeNames['#status'] = 'status';
        attributeValues[':paused'] = 'paused';
      }

      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: { scheduleId },
        UpdateExpression: `SET ${updateParts.join(', ')} REMOVE claimedAt, claimedBy`,
        ExpressionAttributeNames: attributeNames,
        ExpressionAttributeValues: attributeValues,
        ReturnValues: 'ALL_NEW',
      };

      if (expected === undefined) {
        const result = await dynamodb.update(params).promise();
        return withReadableProvenance(result.Attributes);
      }

      const conditions = ['#nextRunTime = :expectedNextRunTime'];
      attributeValues[':expectedNextRunTime'] = expected.nextRunTime;
      if (typeof expected.lastRunTime === 'string' && expected.lastRunTime.length > 0) {
        conditions.push('#lastRunTime = :expectedLastRunTime');
        attributeValues[':expectedLastRunTime'] = expected.lastRunTime;
      } else if (expected.lastRunTime === undefined) {
        conditions.push('attribute_not_exists(#lastRunTime)');
      }
      try {
        const result = await dynamodb.update({ ...params, ConditionExpression: conditions.join(' AND ') }).promise();
        return withReadableProvenance(result.Attributes);
      } catch (updateError: any) {
        if (updateError?.code !== 'ConditionalCheckFailedException') throw updateError;
        const lost: any = new Error('Schedule advance precondition failed');
        lost.preconditionFailed = true;
        throw lost;
      }
    } catch (error: any) {
      if (error?.preconditionFailed === true) throw error;
      handleDynamoDbError(error, "updateScheduleAfterRun");
      throw error;
    }
  },

  async getScheduledChatByVariableAccessTokenHash(variableRequestAccessTokenHash: string) {
    try {
      let lastEvaluatedKey: any | undefined;

      do {
        const params: any = {
          TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
          FilterExpression: '#type = :type AND #tokenHash = :tokenHash',
          ExpressionAttributeNames: {
            '#type': 'type',
            '#tokenHash': 'variableRequestAccessTokenHash',
          },
          ExpressionAttributeValues: {
            ':type': 'scheduled_chat',
            ':tokenHash': variableRequestAccessTokenHash,
          },
          ...(lastEvaluatedKey && { ExclusiveStartKey: lastEvaluatedKey }),
        };

        const result = await dynamodb.scan(params).promise();
        if (result.Items && result.Items.length > 0) {
          return withReadableProvenance(result.Items[0]);
        }
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return null;
    } catch (error) {
      handleDynamoDbError(error, "getScheduledChatByVariableAccessTokenHash");
      return null;
    }
  },

  async deleteSchedule(scheduleId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        Key: {
          scheduleId,
        },
      };

      await dynamodb.delete(params).promise();
    } catch (error) {
      handleDynamoDbError(error, "deleteSchedule");
    }
  },

  async getPendingSchedules() {
    try {
      const now = new Date().toISOString();
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        IndexName: "StatusNextRunTimeIndex",
        KeyConditionExpression: "#status = :status AND #nextRunTime <= :now",
        ExpressionAttributeNames: {
          "#status": "status",
          "#nextRunTime": "nextRunTime",
        },
        ExpressionAttributeValues: {
          ":status": "active",
          ":now": now,
        },
      };

      return withReadableProvenanceAll(await paginatedQuery(dynamodb, params));
    } catch (error) {
      handleDynamoDbError(error, "getPendingSchedules");
    }
  },

  async getSchedulesByUserId(userId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-TaskSchedules`,
        IndexName: "UserIdIndex",
        KeyConditionExpression: "userId = :userId",
        ExpressionAttributeValues: {
          ":userId": userId,
        },
      };

      return withReadableProvenanceAll(await paginatedQuery(dynamodb, params));
    } catch (error) {
      handleDynamoDbError(error, "getSchedulesByUserId");
    }
  },
};

export const subscriberDb = {
  async addSubscriber(taskId: string, email: string) {
    try {
      // Check if subscriber already exists
      const existingSubscriber = await this.getTaskSubscriberByEmail(taskId, email);

      if (existingSubscriber) {
        // Email already exists - throw error regardless of subscription status
        throw new Error(`Email ${email} is already in the subscriber list for this task`);
      }

      // Add new subscriber only if they don't exist at all
      const subscribedAt = new Date().toISOString();
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Item: {
          taskId,
          email,
          subscribedAt,
          unsubscribed: false,
        },
        // Two requests can both pass the check above (a person's click and a mail scanner's, for example): only one may create the row.
        ConditionExpression: "attribute_not_exists(email)",
      };

      try {
        await dynamodb.put(params).promise();
      } catch (putError: any) {
        if (putError?.code === "ConditionalCheckFailedException") {
          throw new Error(`Email ${email} is already in the subscriber list for this task`);
        }
        throw putError;
      }
      return { taskId, email, subscribedAt, unsubscribed: false };
    } catch (error: any) {
      handleDynamoDbError(error, "addSubscriber");
    }
  },

  async removeSubscriber(taskId: string, email: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId,
          email,
        },
      };

      await dynamodb.delete(params).promise();
    } catch (error) {
      handleDynamoDbError(error, "removeSubscriber");
    }
  },

  /**
   * Mark an address unsubscribed. With `onlyIfActive` the update happens only if the row exists and is not already unsubscribed, in one
   * atomic step, and returns null when it did not (ENG-2991: only the caller that really flips the row is handed an undo token).
   */
  async softUnsubscribe(taskId: string, email: string, feedback?: string, options?: { onlyIfActive?: boolean }) {
    try {
      // optOutNonce names this particular opt-out (ENG-2991): the undo token is bound to it, and a repeat unsubscribe of an address that is already
      // opted out rotates it (refreshOptOut), without touching unsubscribedAt, which stays the record of when the person opted out.
      const updateExpression = feedback
        ? "SET unsubscribed = :unsubscribed, unsubscribedAt = :unsubscribedAt, optOutNonce = :optOutNonce, feedback = :feedback"
        : "SET unsubscribed = :unsubscribed, unsubscribedAt = :unsubscribedAt, optOutNonce = :optOutNonce";

      const expressionAttributeValues: any = {
        ":unsubscribed": true,
        ":unsubscribedAt": new Date().toISOString(),
        ":optOutNonce": randomUUID(),
      };

      if (feedback) {
        expressionAttributeValues[":feedback"] = feedback;
      }

      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId,
          email,
        },
        UpdateExpression: updateExpression,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: "ALL_NEW",
        ...(options?.onlyIfActive
          ? { ConditionExpression: "attribute_exists(email) AND (attribute_not_exists(unsubscribed) OR unsubscribed = :stillActive)" }
          : {}),
      };
      if (options?.onlyIfActive) (params.ExpressionAttributeValues as any)[":stillActive"] = false;

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error: any) {
      if (options?.onlyIfActive && error?.code === "ConditionalCheckFailedException") return null;
      handleDynamoDbError(error, "softUnsubscribe");
    }
  },

  /**
   * Put an unsubscribed address back. With `onlyIfOptOutNonce` and/or `onlyIfUnsubscribedAt` the update applies only while the row is still
   * unsubscribed by exactly that opt-out, in one atomic step, and returns null when it did not (ENG-2991: an undo token or a confirmation link
   * must not undo a newer opt-out).
   */
  async resubscribe(taskId: string, email: string, options?: { onlyIfOptOutNonce?: string; onlyIfUnsubscribedAt?: string }) {
    try {
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId,
          email,
        },
        UpdateExpression: "SET unsubscribed = :unsubscribed, resubscribedAt = :resubscribedAt, feedback = :feedback",
        ExpressionAttributeValues: {
          ":unsubscribed": false,
          ":resubscribedAt": new Date().toISOString(),
          ":feedback": null,
        },
        ReturnValues: "ALL_NEW",
      };
      const conditions: string[] = [];
      if (options?.onlyIfOptOutNonce) {
        conditions.push("optOutNonce = :claimedNonce");
        params.ExpressionAttributeValues[":claimedNonce"] = options.onlyIfOptOutNonce;
      }
      if (options?.onlyIfUnsubscribedAt) {
        conditions.push("unsubscribedAt = :claimedOptOut");
        params.ExpressionAttributeValues[":claimedOptOut"] = options.onlyIfUnsubscribedAt;
      }
      if (conditions.length) {
        params.ConditionExpression = ["unsubscribed = :wasOptedOut", ...conditions].join(" AND ");
        params.ExpressionAttributeValues[":wasOptedOut"] = true;
      }

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error: any) {
      if (hasResubscribeConditions(options) && error?.code === "ConditionalCheckFailedException") return null;
      handleDynamoDbError(error, "resubscribe");
    }
  },

  /**
   * Give an already unsubscribed address a new opt-out nonce, which voids every undo token issued for the earlier one (ENG-2991). It does not
   * touch `unsubscribedAt`: that stays the record of when the person opted out, and the rule that refuses a confirmation link sent before the
   * opt-out depends on it. Returns true when it applied; false if the address is not unsubscribed or does not exist (no row is created).
   */
  async refreshOptOut(taskId: string, email: string): Promise<boolean> {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId,
          email,
        },
        UpdateExpression: "SET optOutNonce = :nonce",
        ConditionExpression: "unsubscribed = :isOptedOut",
        ExpressionAttributeValues: {
          ":nonce": randomUUID(),
          ":isOptedOut": true,
        },
      };

      await dynamodb.update(params).promise();
      return true;
    } catch (error: any) {
      if (error?.code === "ConditionalCheckFailedException") return false;
      handleDynamoDbError(error, "refreshOptOut");
      return false;
    }
  },

  /** Every address of a task with only the three fields needed to match and judge it (not the history and imported fields). */
  async getTaskSubscriberStates(taskId: string): Promise<Array<{ email: string; unsubscribed?: boolean; unsubscribedAt?: string }> | undefined> {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        KeyConditionExpression: "taskId = :taskId",
        ProjectionExpression: "email, unsubscribed, unsubscribedAt",
        ExpressionAttributeValues: {
          ":taskId": taskId,
        },
      };

      return (await paginatedQuery(dynamodb, params)) as any;
    } catch (error) {
      handleDynamoDbError(error, "getTaskSubscriberStates");
    }
  },

  async getTaskSubscribers(taskId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        KeyConditionExpression: "taskId = :taskId",
        FilterExpression: "attribute_not_exists(unsubscribed) OR unsubscribed = :unsubscribed",
        ExpressionAttributeValues: {
          ":taskId": taskId,
          ":unsubscribed": false,
        },
      };

      return await paginatedQuery(dynamodb, params);
    } catch (error) {
      handleDynamoDbError(error, "getTaskSubscribers");
    }
  },

  async getAllTaskSubscribers(taskId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        KeyConditionExpression: "taskId = :taskId",
        ExpressionAttributeValues: {
          ":taskId": taskId,
        },
      };

      return await paginatedQuery(dynamodb, params);
    } catch (error) {
      handleDynamoDbError(error, "getAllTaskSubscribers");
    }
  },

  async getTaskSubscriberByEmail(taskId: string, email: string, consistentRead = false) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId: taskId,
          email: email,
        },
        ...(consistentRead ? { ConsistentRead: true } : {}),
      };

      const result = await dynamodb.get(params).promise();
      return result.Item || null;
    } catch (error) {
      handleDynamoDbError(error, "getTaskSubscriberByEmail");
    }
  },

  async updateSubscriberDetails(taskId: string, email: string, feedback: string, customFields: { [key: string]: string }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId: taskId,
          email: email,
        },
        UpdateExpression: "SET feedback = :feedback, customFields = :customFields",
        ExpressionAttributeValues: {
          ":feedback": feedback,
          ":customFields": customFields,
        },
        ReturnValues: "ALL_NEW",
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateSubscriberDetails");
    }
  },

  async updateSubscriberCustomFields(taskId: string, email: string, customFields: { [key: string]: string }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId: taskId,
          email: email,
        },
        UpdateExpression: "SET customFields = :customFields",
        ExpressionAttributeValues: {
          ":customFields": customFields,
        },
        ReturnValues: "ALL_NEW",
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateSubscriberCustomFields");
    }
  },

  async addEmailHistory(taskId: string, email: string, emailHistory: {
    sentAt: string;
    subject: string;
    status: 'sent' | 'delivered' | 'opened' | 'clicked' | 'bounced' | 'failed';
    taskExecutionId?: string;
    htmlContentUrl?: string;
    senderType: 'SMTP' | 'resend';
    emailId?: string;
  }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId: taskId,
          email: email,
        },
        UpdateExpression: "SET emailHistory = list_append(if_not_exists(emailHistory, :empty_list), :newEmail)",
        ExpressionAttributeValues: {
          ":empty_list": [],
          ":newEmail": [emailHistory],
        },
        ReturnValues: "ALL_NEW",
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "addEmailHistory");
    }
  },

  async updateEmailStatus(taskId: string, email: string, emailId: string, status: 'delivered' | 'opened' | 'clicked' | 'bounced' | 'failed') {
    try {
      // First get the current subscriber record
      const subscribers = await this.getTaskSubscribers(taskId);
      const subscriber = subscribers?.find(sub => sub.email === email);
      if (!subscriber || !subscriber.emailHistory) {
        return null;
      }

      // Update the specific email history entry
      const updatedHistory = subscriber.emailHistory.map((emailHistory: any) =>
        emailHistory.id === emailId ? { ...emailHistory, status } : emailHistory
      );

      const params = {
        TableName: `${TABLE_PREFIX}AW-Subscribers`,
        Key: {
          taskId: taskId,
          email: email,
        },
        UpdateExpression: "SET emailHistory = :updatedHistory",
        ExpressionAttributeValues: {
          ":updatedHistory": updatedHistory,
        },
        ReturnValues: "ALL_NEW",
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateEmailStatus");
    }
  },

  async batchAddSubscribers(taskId: string, subscribers: Array<{ email: string; customFields: { [key: string]: string } }>) {
    try {
      const results = {
        successCount: 0,
        errorCount: 0,
        errors: [] as string[]
      };

      // Deduplicate subscribers by email (case-insensitive)
      const uniqueSubscribers = new Map<string, { email: string; customFields: { [key: string]: string } }>();
      subscribers.forEach((subscriber, index) => {
        const emailLower = subscriber.email.toLowerCase();
        if (uniqueSubscribers.has(emailLower)) {
          results.errorCount++;
          results.errors.push(`Row ${index + 1}: Duplicate email "${subscriber.email}" found in upload data`);
        } else {
          uniqueSubscribers.set(emailLower, subscriber);
        }
      });

      // Get existing subscribers to check for duplicates
      const existingSubscribers = await this.getAllTaskSubscribers(taskId);
      const existingEmails = new Set((existingSubscribers || []).map(sub => sub.email.toLowerCase()));

      // Filter out existing subscribers
      const newSubscribers: Array<{ email: string; customFields: { [key: string]: string } }> = [];
      uniqueSubscribers.forEach((subscriber, emailLower) => {
        if (existingEmails.has(emailLower)) {
          results.errorCount++;
          results.errors.push(`Email "${subscriber.email}" already exists in subscriber list`);
        } else {
          newSubscribers.push(subscriber);
        }
      });

      // Process new subscribers in batches of 25 (DynamoDB batch write limit)
      const batchSize = 25;
      for (let i = 0; i < newSubscribers.length; i += batchSize) {
        const batch = newSubscribers.slice(i, i + batchSize);

        const writeRequests = batch.map(subscriber => ({
          PutRequest: {
            Item: {
              taskId: taskId,
              email: subscriber.email,
              subscribedAt: new Date().toISOString(),
              customFields: subscriber.customFields || {}
            }
          }
        }));

        try {
          const params = {
            RequestItems: {
              [`${TABLE_PREFIX}AW-Subscribers`]: writeRequests
            }
          };

          await dynamodb.batchWrite(params).promise();
          results.successCount += batch.length;
        } catch (batchError: any) {
          // Handle individual item errors
          if (batchError.code === 'ValidationException' || batchError.code === 'ConditionalCheckFailedException') {
            batch.forEach((subscriber, index) => {
              results.errorCount++;
              results.errors.push(`Row ${i + index + 1}: ${subscriber.email} - ${batchError.message}`);
            });
          } else {
            // If it's a different error, mark all items in this batch as failed
            batch.forEach((subscriber, index) => {
              results.errorCount++;
              results.errors.push(`Row ${i + index + 1}: ${subscriber.email} - Batch write failed`);
            });
          }
        }
      }

      return results;
    } catch (error: any) {
      handleDynamoDbError(error, "batchAddSubscribers");
      return {
        successCount: 0,
        errorCount: subscribers.length,
        errors: [`Batch upload failed: ${error.message}`]
      };
    }
  },
};

// Add minimal workflow methods for counting
export const workflowDb = {
  async getUserWorkflowCount(userId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Workflows`,
        IndexName: "UserWorkflowsIndex",
        KeyConditionExpression: "userId = :userId",
        ExpressionAttributeValues: {
          ":userId": userId,
        },
        Select: "COUNT",
      };

      return await paginatedCount(dynamodb, params);
    } catch (error) {
      console.error("Error getting workflow count:", error);
      return 0;
    }
  },
};

class TaskTemplateDB {
  private docClient: AWS.DynamoDB.DocumentClient;
  private tableName: string;

  constructor() {
    this.docClient = dynamodb;
    this.tableName = `${TABLE_PREFIX}AW-TaskTemplates`;
  }

  async createTemplate(template: TaskTemplate) {
    const params = {
      TableName: this.tableName,
      Item: template,
    };

    try {
      await this.docClient.put(params).promise();
      return template;
    } catch (error) {
      handleDynamoDbError(error, "createTemplate");
      throw error;
    }
  }

  async getTemplatesByUserId(userId: string) {
    const params = {
      TableName: this.tableName,
      IndexName: "UserIdIndex",
      KeyConditionExpression: "userId = :userId",
      ExpressionAttributeValues: {
        ":userId": userId,
      },
    };

    try {
      return await paginatedQuery<TaskTemplate>(this.docClient, params);
    } catch (error) {
      handleDynamoDbError(error, "getTemplatesByUserId");
      throw error;
    }
  }

  async getAllTemplates() {
    const params = {
      TableName: this.tableName,
    };

    try {
      return await paginatedScan<TaskTemplate>(this.docClient, params);
    } catch (error) {
      handleDynamoDbError(error, "getAllTemplates");
      throw error;
    }
  }

  async getPublishedTemplates() {
    const params = {
      TableName: this.tableName,
      FilterExpression: "published = :published",
      ExpressionAttributeValues: {
        ":published": true,
      },
    };

    try {
      return await paginatedScan<TaskTemplate>(this.docClient, params);
    } catch (error) {
      handleDynamoDbError(error, "getPublishedTemplates");
      throw error;
    }
  }

  async getTemplateById(templateId: string) {
    const params = {
      TableName: this.tableName,
      Key: {
        templateId,
      },
    };

    try {
      const result = await this.docClient.get(params).promise();
      return result.Item as TaskTemplate;
    } catch (error) {
      handleDynamoDbError(error, "getTemplateById");
      throw error;
    }
  }

  async updateTemplate(
    templateId: string,
    updates: Partial<Omit<TaskTemplate, "templateId" | "userId" | "createdAt">>
  ) {
    const updateExpressions: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, any> = {};

    Object.entries(updates).forEach(([key, value]) => {
      if (value !== undefined) {
        updateExpressions.push(`#${key} = :${key}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:${key}`] = value;
      }
    });

    // Always update the updatedAt timestamp
    updateExpressions.push("#updatedAt = :updatedAt");
    expressionAttributeNames["#updatedAt"] = "updatedAt";
    expressionAttributeValues[":updatedAt"] = new Date().toISOString();

    const params = {
      TableName: this.tableName,
      Key: {
        templateId,
      },
      UpdateExpression: `SET ${updateExpressions.join(", ")}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: "ALL_NEW",
    };

    try {
      const result = await this.docClient.update(params).promise();
      return result.Attributes as TaskTemplate;
    } catch (error) {
      handleDynamoDbError(error, "updateTemplate");
      throw error;
    }
  }

  async deleteTemplate(templateId: string) {
    const params = {
      TableName: this.tableName,
      Key: {
        templateId,
      },
    };

    try {
      await this.docClient.delete(params).promise();
      return { success: true };
    } catch (error) {
      handleDynamoDbError(error, "deleteTemplate");
      throw error;
    }
  }
}

export const taskTemplateDb = new TaskTemplateDB();

// Benchmark Tests Database
class BenchmarkTestDB {
  private docClient: AWS.DynamoDB.DocumentClient;
  private tableName: string;

  constructor() {
    this.docClient = new AWS.DynamoDB.DocumentClient();
    this.tableName = `${TABLE_PREFIX}AW-BenchmarkTests`;
  }

  async createBenchmarkTest(benchmarkTest: any) {
    const params = {
      TableName: this.tableName,
      Item: {
        ...benchmarkTest,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        runCount: 0,
        successCount: 0,
        failureCount: 0,
      },
    };

    try {
      await this.docClient.put(params).promise();
      return benchmarkTest;
    } catch (error) {
      handleDynamoDbError(error, "createBenchmarkTest");
      throw error;
    }
  }

  async getBenchmarkTest(testId: string) {
    const params = {
      TableName: this.tableName,
      Key: {
        testId,
      },
    };

    try {
      const result = await this.docClient.get(params).promise();
      return result.Item;
    } catch (error) {
      handleDynamoDbError(error, "getBenchmarkTest");
      throw error;
    }
  }

  async getBenchmarkTestsByCreator(createdBy: string, limit: number = 50) {
    const allItems: any[] = [];
    let lastEvaluatedKey: any = undefined;

    try {
      do {
        const params: any = {
          TableName: this.tableName,
          IndexName: "CreatedByIndex",
          KeyConditionExpression: "createdBy = :createdBy",
          ExpressionAttributeValues: {
            ":createdBy": createdBy,
          },
          ScanIndexForward: false, // Sort by createdAt descending
          Limit: limit,
        };

        if (lastEvaluatedKey) {
          params.ExclusiveStartKey = lastEvaluatedKey;
        }

        const result = await this.docClient.query(params).promise();

        if (result.Items && result.Items.length > 0) {
          allItems.push(...result.Items);
        }

        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return allItems;
    } catch (error) {
      handleDynamoDbError(error, "getBenchmarkTestsByCreator");
      throw error;
    }
  }

  async getAllBenchmarkTests(limit: number = 100) {
    const allItems: any[] = [];
    let lastEvaluatedKey: any = undefined;

    try {
      do {
        const params: any = {
          TableName: this.tableName,
          Limit: limit,
        };

        if (lastEvaluatedKey) {
          params.ExclusiveStartKey = lastEvaluatedKey;
        }

        const result = await this.docClient.scan(params).promise();

        if (result.Items && result.Items.length > 0) {
          allItems.push(...result.Items);
        }

        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      return allItems;
    } catch (error) {
      handleDynamoDbError(error, "getAllBenchmarkTests");
      throw error;
    }
  }

  async updateBenchmarkTest(testId: string, updates: any) {
    const updateExpression = [];
    const expressionAttributeNames: any = {};
    const expressionAttributeValues: any = {};

    // Build dynamic update expression
    Object.keys(updates).forEach((key, index) => {
      if (key !== 'testId') { // Don't update the key
        updateExpression.push(`#${key} = :val${index}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:val${index}`] = updates[key];
      }
    });

    updateExpression.push('#updatedAt = :updatedAt');
    expressionAttributeNames['#updatedAt'] = 'updatedAt';
    expressionAttributeValues[':updatedAt'] = new Date().toISOString();

    const params = {
      TableName: this.tableName,
      Key: {
        testId,
      },
      UpdateExpression: `SET ${updateExpression.join(', ')}`,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: 'ALL_NEW',
    };

    try {
      const result = await this.docClient.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateBenchmarkTest");
      throw error;
    }
  }

  async deleteBenchmarkTest(testId: string) {
    const params = {
      TableName: this.tableName,
      Key: {
        testId,
      },
    };

    try {
      await this.docClient.delete(params).promise();
      return { success: true };
    } catch (error) {
      handleDynamoDbError(error, "deleteBenchmarkTest");
      throw error;
    }
  }

  async incrementRunCount(testId: string, success: boolean) {
    const params = {
      TableName: this.tableName,
      Key: {
        testId,
      },
      UpdateExpression: 'ADD runCount :inc, #successCount :successInc, #failureCount :failureInc SET #lastRunAt = :lastRunAt, #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#successCount': 'successCount',
        '#failureCount': 'failureCount',
        '#lastRunAt': 'lastRunAt',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':inc': 1,
        ':successInc': success ? 1 : 0,
        ':failureInc': success ? 0 : 1,
        ':lastRunAt': new Date().toISOString(),
        ':updatedAt': new Date().toISOString(),
      },
      ReturnValues: 'ALL_NEW',
    };

    try {
      const result = await this.docClient.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "incrementRunCount");
      throw error;
    }
  }

  /**
   * Trim large fields from a test result to keep DynamoDB item size manageable.
   * Truncates actualResponse and removes responseMessages (full conversation).
   */
  private trimTestResult(result: any): any {
    const MAX_RESPONSE_LENGTH = 2000;
    const trimmed = { ...result };
    if (typeof trimmed.actualResponse === 'string' && trimmed.actualResponse.length > MAX_RESPONSE_LENGTH) {
      trimmed.actualResponse = trimmed.actualResponse.slice(0, MAX_RESPONSE_LENGTH) + '... [truncated]';
    }
    // responseMessages contains the full LLM conversation and is very large — drop it from stored history
    delete trimmed.responseMessages;
    return trimmed;
  }

  async addTestResult(testId: string, testResult: any) {
    const trimmedResult = this.trimTestResult(testResult);

    const params = {
      TableName: this.tableName,
      Key: {
        testId,
      },
      UpdateExpression: 'SET #testHistory = list_append(if_not_exists(#testHistory, :emptyList), :testResult), #updatedAt = :updatedAt',
      ExpressionAttributeNames: {
        '#testHistory': 'testHistory',
        '#updatedAt': 'updatedAt',
      },
      ExpressionAttributeValues: {
        ':testResult': [trimmedResult],
        ':emptyList': [],
        ':updatedAt': new Date().toISOString(),
      },
      ReturnValues: 'ALL_NEW',
    };

    try {
      const result = await this.docClient.update(params).promise();
      return result.Attributes;
    } catch (error: any) {
      // Handle DynamoDB item size limit error
      if (error.code === 'ValidationException' && error.message?.includes('exceeded the maximum allowed size')) {

        try {
          // Get the current test to access testHistory
          const currentTest = await this.getBenchmarkTest(testId);
          if (!currentTest) {
            throw new Error('Test not found');
          }

          const testHistory = currentTest.testHistory || [];

          // Check if we have any history to work with
          if (testHistory.length === 0) {
            throw new Error('Item size limit exceeded but no test history to remove');
          }

          // Keep only the last 5 records and trim each one
          const updatedHistory = testHistory.slice(-5).map((r: any) => this.trimTestResult(r));


          // Use a direct update to replace the entire testHistory array with trimmed new result included
          updatedHistory.push(trimmedResult);

          const cleanupParams = {
            TableName: this.tableName,
            Key: {
              testId,
            },
            UpdateExpression: 'SET #testHistory = :updatedHistory, #updatedAt = :updatedAt',
            ExpressionAttributeNames: {
              '#testHistory': 'testHistory',
              '#updatedAt': 'updatedAt',
            },
            ExpressionAttributeValues: {
              ':updatedHistory': updatedHistory,
              ':updatedAt': new Date().toISOString(),
            },
            ReturnValues: 'ALL_NEW',
          };

          const retryResult = await this.docClient.update(cleanupParams).promise();
          return retryResult.Attributes;
        } catch (cleanupError) {
          console.error('Error cleaning up test history:', cleanupError);
          throw new Error(`Failed to add test result and cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : 'Unknown error'}`);
        }
      }

      handleDynamoDbError(error, "addTestResult");
      throw error;
    }
  }
}

export const benchmarkTestDb = new BenchmarkTestDB();

// CRM Database Service
interface LeadRecordUpdateOp {
  stateIn: string[];
  set?: Record<string, unknown>;
  remove?: string[];
  /** Fields that must currently hold exactly these values. */
  whenEquals?: Record<string, string | number>;
  /** Fields that must currently be absent (a write-once marker). */
  whenAbsent?: string[];
  maxIn?: Record<string, Record<string, number>>;
  appendNew?: Record<string, string[]>;
}

// Every name and value of the expression goes through a generated placeholder. A placeholder that is declared but
// not used (or used but not declared) is a ValidationException, which the mocked unit tests cannot see, so each is
// created only where its clause is emitted: one name per field, one per map entry.
interface ExpressionParts {
  names: Record<string, string>;
  values: Record<string, unknown>;
  set: string[];
  remove: string[];
  conditions: string[];
  /** Next placeholder number. */
  n: number;
}

const addSetClauses = (p: ExpressionParts, set: Record<string, unknown>): void => {
  for (const [field, v] of Object.entries(set)) {
    if (v === undefined) continue;
    p.names[`#f${p.n}`] = field;
    p.values[`:v${p.n}`] = v;
    p.set.push(`#system.#k.#f${p.n} = :v${p.n}`);
    p.n++;
  }
};

const addEqualsConditions = (p: ExpressionParts, whenEquals: Record<string, string | number>): void => {
  for (const [field, expected] of Object.entries(whenEquals)) {
    p.names[`#f${p.n}`] = field;
    p.values[`:v${p.n}`] = expected;
    p.conditions.push(`#system.#k.#f${p.n} = :v${p.n}`);
    p.n++;
  }
};

const addAbsentConditions = (p: ExpressionParts, whenAbsent: string[]): void => {
  for (const field of new Set(whenAbsent)) {
    p.names[`#f${p.n}`] = field;
    p.conditions.push(`attribute_not_exists(#system.#k.#f${p.n})`);
    p.n++;
  }
};

const addRemoveClauses = (p: ExpressionParts, remove: string[]): void => {
  for (const field of new Set(remove)) {
    p.names[`#f${p.n}`] = field;
    p.remove.push(`#system.#k.#f${p.n}`);
    p.n++;
  }
};

/** Per-entry maps: an entry is written only if it is higher than the stored one (or absent). */
const addMaxInClauses = (p: ExpressionParts, maxIn: Record<string, Record<string, number>>): void => {
  for (const [field, entries] of Object.entries(maxIn)) {
    const entryList = Object.entries(entries);
    if (entryList.length === 0) continue;
    const fieldName = `#f${p.n}`;
    p.names[fieldName] = field;
    p.n++;
    for (const [entryKey, num] of entryList) {
      p.names[`#e${p.n}`] = entryKey;
      p.values[`:v${p.n}`] = num;
      const path = `#system.#k.${fieldName}.#e${p.n}`;
      p.set.push(`${path} = :v${p.n}`);
      p.conditions.push(`(attribute_not_exists(${path}) OR ${path} < :v${p.n})`);
      p.n++;
    }
  }
};

/** Lists: new values are appended, and any value already present fails the whole write. */
const addAppendClauses = (p: ExpressionParts, appendNew: Record<string, string[]>): void => {
  for (const [field, listed] of Object.entries(appendNew)) {
    const items = [...new Set(listed)];
    if (items.length === 0) continue;
    const path = `#system.#k.#f${p.n}`;
    p.names[`#f${p.n}`] = field;
    p.values[`:v${p.n}`] = items;
    p.set.push(`${path} = list_append(${path}, :v${p.n})`);
    items.forEach((item, i) => {
      p.values[`:v${p.n}_${i}`] = item;
      p.conditions.push(`NOT contains(${path}, :v${p.n}_${i})`);
    });
    p.n++;
  }
};

function leadRecordUpdateExpression(key: string, op: LeadRecordUpdateOp) {
  // DynamoDB rejects an expression that touches one path twice; say so before the round trip.
  const overlap = (op.remove ?? []).find((f) => op.set?.[f] !== undefined);
  if (overlap) throw new Error(`updateLeadSystemRecordIf: ${overlap} is both set and removed`);
  const p: ExpressionParts = {
    names: { '#system': 'system', '#k': key, '#state': 'state' },
    values: { ':ts': new Date().toISOString() },
    set: ['updatedAt = :ts'],
    remove: [],
    conditions: [`#system.#k.#state IN (${op.stateIn.map((_, i) => `:from${i}`).join(', ')})`],
    n: 0,
  };
  op.stateIn.forEach((s, i) => { p.values[`:from${i}`] = s; });
  addSetClauses(p, op.set ?? {});
  addRemoveClauses(p, op.remove ?? []);
  addEqualsConditions(p, op.whenEquals ?? {});
  addAbsentConditions(p, op.whenAbsent ?? []);
  addMaxInClauses(p, op.maxIn ?? {});
  addAppendClauses(p, op.appendNew ?? {});
  return {
    UpdateExpression: `SET ${p.set.join(', ')}${p.remove.length ? ` REMOVE ${p.remove.join(', ')}` : ''}`,
    ConditionExpression: p.conditions.join(' AND '),
    ExpressionAttributeNames: p.names,
    ExpressionAttributeValues: p.values,
  };
}

export const crmDb = {
  // Lead List operations
  async createLeadList(
    userId: string,
    name: string,
    description?: string,
    alertEvents?: string[],
    listSenderId?: string | null,
    autoDraftEnabled?: boolean,
    autoDraftInstruction?: string,
    autoSendEnabled?: boolean,
    statusConfig?: Array<{ value: string; label: string; color: string; type: 'active' | 'won' | 'lost' | 'churned' }>,
    listType?: LeadListType,
    isSystemManaged?: boolean,
    // Idempotent-create support (ENG-524): pass a caller-chosen deterministic ID
    // (instead of the usual random one) to get a race-safe "create if absent" —
    // the write is conditioned on the ID not already existing, so concurrent
    // callers (e.g. two backend instances resolving the same customer's
    // auto-created default list at once) can't create duplicates. A caller
    // that loses the race gets a ConditionalCheckFailedException and should
    // fetch the winner's record via getLeadListById instead.
    explicitListId?: string,
    // ENG-2315: attributes that must be present from the FIRST write (a tracker list that exists
    // without its config would be momentarily public-but-unconfigured, or configured-but-private,
    // and a second write can fail between the two). Narrow on purpose: not a generic spread.
    initialAttributes?: { publicAccessEnabled?: boolean; displayFields?: string[]; trackingConfig?: TrackingConfig }
  ) {
    try {
      const listId = explicitListId ?? `list_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
      const normalizedAlertEvents = Array.isArray(alertEvents)
        ? alertEvents
        : ['email.received'];

      const params: AWS.DynamoDB.DocumentClient.PutItemInput = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        ...(explicitListId ? { ConditionExpression: 'attribute_not_exists(listId)' } : {}),
        Item: {
          listId,
          userId,
          name,
          description: description || '',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          leadCount: 0,
          fieldNames: [], // Initialize with empty array
          displayFields: ['email', 'firstName', 'lastName', 'company', 'phone', 'title', 'linkedin', 'companyLinkedin', 'notes'], // Default visible fields
          sortConfig: null,
          alertEvents: normalizedAlertEvents,
          listSenderId: listSenderId ?? null,
          publicAccessEnabled: false, // Default: public access disabled
          autoDraftEnabled: autoDraftEnabled === true, // Default: auto draft disabled
          autoDraftInstruction: typeof autoDraftInstruction === 'string' ? autoDraftInstruction.trim() : '',
          autoSendEnabled: autoSendEnabled === true, // Default: auto send disabled
          engagedOnly: false,
          statusConfig: statusConfig || defaultStatusConfigFor(listType),
          ...(listType ? { listType } : {}),
          ...(isSystemManaged ? { isSystemManaged: true } : {}),
          ...(initialAttributes?.publicAccessEnabled !== undefined ? { publicAccessEnabled: initialAttributes.publicAccessEnabled } : {}),
          ...(initialAttributes?.displayFields ? { displayFields: initialAttributes.displayFields } : {}),
          ...(initialAttributes?.trackingConfig ? { trackingConfig: initialAttributes.trackingConfig } : {}),
        },
      };

      await dynamodb.put(params).promise();
      ingestListCache.invalidate(listId);
      return params.Item;
    } catch (error) {
      handleDynamoDbError(error, "createLeadList");
      throw error;
    }
  },

  async getLeadListsByUserId(userId: string) {
    try {
      const items: any[] = [];
      let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;

      do {
        const params: AWS.DynamoDB.DocumentClient.QueryInput = {
          TableName: `${TABLE_PREFIX}AW-LeadLists`,
          IndexName: 'userId-index', // Assuming GSI on userId
          KeyConditionExpression: 'userId = :userId',
          ExpressionAttributeValues: {
            ':userId': userId,
          },
          ExclusiveStartKey: lastEvaluatedKey,
        };

        const result = await dynamodb.query(params).promise();
        items.push(...(result.Items || []));
        lastEvaluatedKey = result.LastEvaluatedKey;
      } while (lastEvaluatedKey);

      // mergeFieldNames uses list_append (atomic, non-idempotent), which
      // can leave duplicate entries when concurrent appenders race or when
      // the same key is written across many leads. Dedupe + sort on read
      // so /api/crm/lists (and the Configure Display Fields dialog it
      // powers) never surfaces duplicates. Mirrors getLeadListById's
      // behavior for the multi-list query path.
      for (const item of items) {
        if (Array.isArray(item.fieldNames)) {
          item.fieldNames = Array.from(new Set(item.fieldNames as string[])).sort();
        }
      }
      return items;
    } catch (error: any) {
      // If index doesn't exist, use scan with filter
      if (error.code === 'ResourceNotFoundException' || error.message?.includes('index')) {
        const items: any[] = [];
        let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;

        do {
          const params: AWS.DynamoDB.DocumentClient.ScanInput = {
            TableName: `${TABLE_PREFIX}AW-LeadLists`,
            FilterExpression: 'userId = :userId',
            ExpressionAttributeValues: {
              ':userId': userId,
            },
            ExclusiveStartKey: lastEvaluatedKey,
          };
          const result = await dynamodb.scan(params).promise();
          items.push(...(result.Items || []));
          lastEvaluatedKey = result.LastEvaluatedKey;
        } while (lastEvaluatedKey);

        for (const item of items) {
          if (Array.isArray(item.fieldNames)) {
            item.fieldNames = Array.from(new Set(item.fieldNames as string[])).sort();
          }
        }
        return items;
      }
      handleDynamoDbError(error, "getLeadListsByUserId");
      throw error;
    }
  },

  async getAllLeadLists() {
    const items: any[] = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await dynamodb.scan({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        ProjectionExpression: 'listId, #n, userId',
        ExpressionAttributeNames: { '#n': 'name' },
        ExclusiveStartKey: lastEvaluatedKey,
      }).promise();
      items.push(...(result.Items || []));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return items;
  },

  /**
   * Lists opted into the CRM auto-enrichment cron (ENG-88):
   * `enrichmentConfig.autoEnrich === true`. Scoped scan, not a rename/reuse
   * of getAllLeadLists — that function's minimal projection is depended on
   * elsewhere, and this needs the enrichmentConfig attribute plus a filter.
   * Cheap by design: `autoEnrich` is opt-in and expected to stay rare.
   */
  async getAutoEnrichEnabledLists(): Promise<Array<{ listId: string; userId: string }>> {
    const items: any[] = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await dynamodb.scan({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        ProjectionExpression: 'listId, userId',
        FilterExpression: 'enrichmentConfig.autoEnrich = :true',
        ExpressionAttributeValues: { ':true': true },
        ExclusiveStartKey: lastEvaluatedKey,
      }).promise();
      items.push(...(result.Items || []));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return items;
  },

  // Returns true if userId owns the list OR has CRM read access to the owner's org lists.
  // Respects shareSettings.crm.enabled: when false, only the list owner, the org owner,
  // and listed crm.editors retain cross-member read access.
  async canOrgMemberAccessList(userId: string, list: { userId?: string } | Record<string, any>): Promise<boolean> {
    if (list.userId === userId) return true;
    const [user, owner] = await Promise.all([
      userDb.getUserById(userId),
      userDb.getUserById(list.userId),
    ]);
    if (!user?.orgId || !owner?.orgId || user.orgId !== owner.orgId) return false;
    const org = await orgDb.getOrgById(user.orgId);
    const crmCfg = org?.shareSettings?.crm;
    const crmEnabled = typeof crmCfg?.enabled === "boolean" ? crmCfg.enabled : true;
    if (crmEnabled) return true;
    if (org?.ownerUserId === userId) return true;
    return !!(crmCfg?.editors && crmCfg.editors.includes(userId));
  },

  // Org-aware version: returns the user's own lists plus all org members' lists.
  // When shareSettings.crm.enabled is false the fan-out is suppressed for plain
  // members; org owners and crm.editors still receive the full org list.
  async getLeadListsForUser(userId: string) {
    const ownLists = await this.getLeadListsByUserId(userId);
    const user = await userDb.getUserById(userId);
    if (!user?.orgId) return ownLists;
    const org = await orgDb.getOrgById(user.orgId);
    const crmCfg = org?.shareSettings?.crm;
    const crmEnabled = typeof crmCfg?.enabled === "boolean" ? crmCfg.enabled : true;
    const isPrivileged =
      org?.ownerUserId === userId || !!(crmCfg?.editors && crmCfg.editors.includes(userId));
    if (!crmEnabled && !isPrivileged) return ownLists;
    const members = await orgDb.getOrgMembers(user.orgId);
    const memberListArrays = await Promise.all(
      members
        .filter((m) => m.userId !== userId)
        .map((m) => this.getLeadListsByUserId(m.userId))
    );
    return [...(ownLists || []), ...memberListArrays.flat().filter(Boolean)];
  },

  async getLeadListById(listId: string, opts?: { consistentRead?: boolean }) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: {
          listId,
        },
        // ENG-2325: the tracker-ingest cache loads with a consistent read so that a read issued right
        // after this process wrote the list (and invalidated the cache) cannot re-cache the old row.
        ...(opts?.consistentRead ? { ConsistentRead: true } : {}),
      };

      const result = await dynamodb.get(params).promise();
      const item = result.Item || null;
      // mergeFieldNames now writes via atomic list_append, which can leave
      // duplicates in storage when concurrent appenders race. Dedupe + sort
      // on read so all consumers see a clean unique set.
      if (item && Array.isArray(item.fieldNames)) {
        item.fieldNames = Array.from(new Set(item.fieldNames as string[])).sort();
      }
      return item;
    } catch (error) {
      handleDynamoDbError(error, "getLeadListById");
      throw error;
    }
  },

  async updateLeadList(
    listId: string,
    updates: {
      name?: string;
      description?: string;
      displayFields?: string[];
      sortConfig?: { column: string; direction: 'asc' | 'desc' } | null;
      alertEvents?: string[];
      alertCcEmails?: string[];
      listSenderId?: string | null;
      linkedInAccountId?: string | null;
      publicAccessEnabled?: boolean;
      autoDraftEnabled?: boolean;
      autoDraftInstruction?: string;
      autoSendEnabled?: boolean;
      icpsOnly?: boolean;
      engagedOnly?: boolean;
      csvExportHistory?: any[];
      statusConfig?: Array<{ value: string; label: string; color: string; type: 'active' | 'won' | 'lost' | 'churned' }>;
      /** ENG-926 §F — which status means "qualified" for the Meta conversion relay.
       *  `{ qualifiedStatus: null }` turns QualifiedLead off for this list; omitting the
       *  field entirely leaves the relay matching by name, as it did before. */
      conversionMapping?: { qualifiedStatus?: string | null } | null;
      listType?: LeadListType;
      /** ENG-2315: tracker config of a session list (allowed origins, page label, ENG-2316 routing). */
      trackingConfig?: TrackingConfig;
      syncConfig?: {
        platform: 'hubspot' | 'attio';
        accountId: string;
        direction: 'push' | 'pull' | 'bidirectional';
        lastSyncedAt?: string;
        syncCursor?: string;
        externalListId?: string;      // ID of the list in HubSpot/Attio
        externalPeopleListId?: string; // Attio people list ID
        externalCompaniesListId?: string; // Attio companies list ID
      } | null;
      /** Persisted user-field-name → canonical FIELD_GROUPS field-name map.
       * Populated lazily by the enrichment alias resolver — once we map
       * 'funding_round' → 'funding_stage' for a list, never re-prompt the LLM. */
      fieldCanonicalMap?: Record<string, string>;
      /** LLM-curated clusters of ungrouped fields with their per-cluster search
       * template. Each cluster behaves like an ad-hoc canonical group: one
       * search query covers multiple related ungrouped fields. Populated by
       * enrichmentClusterService at suggest/execute time. */
      ungroupedClusters?: Array<{ fields: string[]; searchTemplate: string }>;
      /** Per-list enrich.so field config — gates which fields the reverse-lookup
       * specialists write to a lead. See enrichmentFieldConfig.ts. */
      enrichmentFieldConfig?: Record<string, boolean>;
      /** Last successful CSV-import column-mapping for this list. Restored as
       * the default mapping in the import wizard so repeat imports of the same
       * template are one-click. Shape: csvHeader → standard field, "skip", or
       * { customField } / { splitFullName }. */
      lastImportMapping?: Record<string, any>;
    }
  ) {
    try {
      const updateExpressions: string[] = [];
      const expressionAttributeValues: any = {};
      const expressionAttributeNames: Record<string, string> = {};

      if (updates.name !== undefined) {
        expressionAttributeNames['#name'] = 'name';
        updateExpressions.push('#name = :name');
        expressionAttributeValues[':name'] = updates.name;
      }

      if (updates.description !== undefined) {
        expressionAttributeNames['#description'] = 'description';
        updateExpressions.push('#description = :description');
        expressionAttributeValues[':description'] = updates.description;
      }

      if (updates.displayFields !== undefined) {
        expressionAttributeNames['#displayFields'] = 'displayFields';
        updateExpressions.push('#displayFields = :displayFields');
        expressionAttributeValues[':displayFields'] = updates.displayFields;
      }

      if (updates.sortConfig !== undefined) {
        expressionAttributeNames['#sortConfig'] = 'sortConfig';
        updateExpressions.push('#sortConfig = :sortConfig');
        expressionAttributeValues[':sortConfig'] = updates.sortConfig;
      }

      if (updates.alertEvents !== undefined) {
        expressionAttributeNames['#alertEvents'] = 'alertEvents';
        updateExpressions.push('#alertEvents = :alertEvents');
        expressionAttributeValues[':alertEvents'] = updates.alertEvents;
      }

      if (updates.alertCcEmails !== undefined) {
        expressionAttributeNames['#alertCcEmails'] = 'alertCcEmails';
        updateExpressions.push('#alertCcEmails = :alertCcEmails');
        expressionAttributeValues[':alertCcEmails'] = updates.alertCcEmails;
      }

      if (updates.listSenderId !== undefined) {
        expressionAttributeNames['#listSenderId'] = 'listSenderId';
        updateExpressions.push('#listSenderId = :listSenderId');
        expressionAttributeValues[':listSenderId'] = updates.listSenderId;
      }

      if (updates.linkedInAccountId !== undefined) {
        expressionAttributeNames['#linkedInAccountId'] = 'linkedInAccountId';
        updateExpressions.push('#linkedInAccountId = :linkedInAccountId');
        expressionAttributeValues[':linkedInAccountId'] = updates.linkedInAccountId;
      }

      if (updates.publicAccessEnabled !== undefined) {
        expressionAttributeNames['#publicAccessEnabled'] = 'publicAccessEnabled';
        updateExpressions.push('#publicAccessEnabled = :publicAccessEnabled');
        expressionAttributeValues[':publicAccessEnabled'] = updates.publicAccessEnabled;
      }

      if (updates.autoDraftEnabled !== undefined) {
        expressionAttributeNames['#autoDraftEnabled'] = 'autoDraftEnabled';
        updateExpressions.push('#autoDraftEnabled = :autoDraftEnabled');
        expressionAttributeValues[':autoDraftEnabled'] = updates.autoDraftEnabled;
      }

      if (updates.autoDraftInstruction !== undefined) {
        expressionAttributeNames['#autoDraftInstruction'] = 'autoDraftInstruction';
        updateExpressions.push('#autoDraftInstruction = :autoDraftInstruction');
        expressionAttributeValues[':autoDraftInstruction'] = updates.autoDraftInstruction;
      }

      if (updates.autoSendEnabled !== undefined) {
        expressionAttributeNames['#autoSendEnabled'] = 'autoSendEnabled';
        updateExpressions.push('#autoSendEnabled = :autoSendEnabled');
        expressionAttributeValues[':autoSendEnabled'] = updates.autoSendEnabled;
      }

      if (updates.icpsOnly !== undefined) {
        expressionAttributeNames['#icpsOnly'] = 'icpsOnly';
        updateExpressions.push('#icpsOnly = :icpsOnly');
        expressionAttributeValues[':icpsOnly'] = updates.icpsOnly;
      }

      if (updates.engagedOnly !== undefined) {
        expressionAttributeNames['#engagedOnly'] = 'engagedOnly';
        updateExpressions.push('#engagedOnly = :engagedOnly');
        expressionAttributeValues[':engagedOnly'] = updates.engagedOnly;
      }

      if (updates.csvExportHistory !== undefined) {
        expressionAttributeNames['#csvExportHistory'] = 'csvExportHistory';
        updateExpressions.push('#csvExportHistory = :csvExportHistory');
        expressionAttributeValues[':csvExportHistory'] = updates.csvExportHistory;
      }

      if (updates.lastImportMapping !== undefined) {
        expressionAttributeNames['#lastImportMapping'] = 'lastImportMapping';
        updateExpressions.push('#lastImportMapping = :lastImportMapping');
        expressionAttributeValues[':lastImportMapping'] = updates.lastImportMapping;
      }

      // Field-by-field, like every other key here — a field absent from this function is
      // silently dropped with every test still passing, which is exactly how §C's metaFbp
      // shipped doing nothing.
      if (updates.conversionMapping !== undefined) {
        // A stored `null` returns the list to matching by name, which is a different
        // statement from `{ qualifiedStatus: null }` — that turns the conversion off.
        // Both round-trip correctly, so the write needs no special case for either.
        expressionAttributeNames['#conversionMapping'] = 'conversionMapping';
        updateExpressions.push('#conversionMapping = :conversionMapping');
        expressionAttributeValues[':conversionMapping'] = updates.conversionMapping;
      }

      if (updates.statusConfig !== undefined) {
        expressionAttributeNames['#statusConfig'] = 'statusConfig';
        updateExpressions.push('#statusConfig = :statusConfig');
        expressionAttributeValues[':statusConfig'] = updates.statusConfig;
      }

      if (updates.listType !== undefined) {
        expressionAttributeNames['#listType'] = 'listType';
        updateExpressions.push('#listType = :listType');
        expressionAttributeValues[':listType'] = updates.listType;
      }

      if (updates.trackingConfig !== undefined) {
        expressionAttributeNames['#trackingConfig'] = 'trackingConfig';
        updateExpressions.push('#trackingConfig = :trackingConfig');
        expressionAttributeValues[':trackingConfig'] = updates.trackingConfig;
      }

      if (updates.syncConfig !== undefined) {
        expressionAttributeNames['#syncConfig'] = 'syncConfig';
        updateExpressions.push('#syncConfig = :syncConfig');
        expressionAttributeValues[':syncConfig'] = updates.syncConfig;
      }

      if (updates.fieldCanonicalMap !== undefined) {
        expressionAttributeNames['#fieldCanonicalMap'] = 'fieldCanonicalMap';
        updateExpressions.push('#fieldCanonicalMap = :fieldCanonicalMap');
        expressionAttributeValues[':fieldCanonicalMap'] = updates.fieldCanonicalMap;
      }

      if (updates.ungroupedClusters !== undefined) {
        expressionAttributeNames['#ungroupedClusters'] = 'ungroupedClusters';
        updateExpressions.push('#ungroupedClusters = :ungroupedClusters');
        expressionAttributeValues[':ungroupedClusters'] = updates.ungroupedClusters;
      }

      if (updates.enrichmentFieldConfig !== undefined) {
        expressionAttributeNames['#enrichmentFieldConfig'] = 'enrichmentFieldConfig';
        updateExpressions.push('#enrichmentFieldConfig = :enrichmentFieldConfig');
        expressionAttributeValues[':enrichmentFieldConfig'] = updates.enrichmentFieldConfig;
      }

      if (updateExpressions.length === 0) {
        return await this.getLeadListById(listId);
      }

      expressionAttributeNames['#updatedAt'] = 'updatedAt';
      updateExpressions.push('#updatedAt = :updatedAt');
      expressionAttributeValues[':updatedAt'] = new Date().toISOString();

      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: {
          listId,
        },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      // ENG-2325: the tracker ingest caches these rows (publicAccessEnabled, listType, trackingConfig, owner).
      ingestListCache.invalidate(listId);
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateLeadList");
      throw error;
    }
  },


  /**
   * Writes or removes a single provider's CRM sync config on the lead list item.
   *
   * Stored as: externalCrmSyncConfigs: { hubspot: {...}, attio: {...} }
   *
   * Pass config=null to REMOVE the provider key without touching the other provider.
   *
   * CodeRabbit findings (ENG-1380), all now fixed:
   *
   * 1. This used to replace externalCrmSyncConfigs.<provider> — or, for a
   *    provider's first-ever save, the WHOLE externalCrmSyncConfigs map,
   *    including every other already-connected provider — wholesale (read,
   *    merge in JS, write the whole thing back). A concurrent
   *    updateLeadListCrmSyncStatus nested-path write for ANY provider
   *    landing between the read and the write here would be silently
   *    clobbered by this call's stale snapshot. Fixed by writing via
   *    targeted paths whenever possible, scoped as narrowly as each case
   *    allows (see the three cases below), instead of ever doing an
   *    unconditional wholesale replace of externalCrmSyncConfigs.
   *
   * 2. The targeted per-field write used the field's own name as its
   *    ExpressionAttributeNames alias (`#${field}`). Every real
   *    ExternalCrmSyncConfig carries a `provider` field — iterating over it
   *    silently overwrote the OTHER `#provider` alias already bound above to
   *    the provider VALUE ('attio'/'hubspot'), corrupting every
   *    #ecs.#provider.* path in the same expression. Fixed by using
   *    collision-proof indexed aliases (#f0/:v0, #f1/:v1, ...) for the
   *    per-field loop instead of the field's own name.
   *
   * 3. The per-field write was reached whenever externalCrmSyncConfigs
   *    existed as an attribute at all — even when THIS provider's own key
   *    didn't exist within it yet (e.g. Attio connecting for the first time
   *    on a list that already has HubSpot). DynamoDB can only create the
   *    LAST segment of a path in one SET: `#ecs.#provider.#f0` requires
   *    `#ecs.#provider` to already exist as a map, or DynamoDB rejects the
   *    whole write with ValidationException — it won't create both the
   *    provider map AND a field inside it in one operation. Fixed by
   *    splitting into three cases: (a) externalCrmSyncConfigs doesn't exist
   *    at all — bootstrap it with a conditional write; (b) it exists but
   *    this provider's key doesn't — a single one-level-deep
   *    `SET #ecs.#provider = :configObj` (safe unconditionally: nothing can
   *    legitimately be racing a provider key that doesn't exist yet, since
   *    updateLeadListCrmSyncStatus itself requires the key to already
   *    exist); (c) this provider's key already exists — the targeted
   *    per-field write, unchanged.
   */
  async setLeadListCrmSyncConfig(
    listId: string,
    provider: string,
    config: Record<string, any> | null
  ): Promise<void> {
    try {
      if (config === null) {
        await dynamodb.update({
          TableName: `${TABLE_PREFIX}AW-LeadLists`,
          Key: { listId },
          UpdateExpression: 'REMOVE #ecs.#provider SET #updatedAt = :now',
          ExpressionAttributeNames: {
            '#ecs': 'externalCrmSyncConfigs',
            '#provider': provider,
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: {
            ':now': new Date().toISOString(),
          },
        }).promise();
        return;
      }

      const readEcs = async (): Promise<Record<string, any> | undefined> => {
        const current = await dynamodb.get({
          TableName: `${TABLE_PREFIX}AW-LeadLists`,
          Key: { listId },
          ProjectionExpression: '#ecs',
          ExpressionAttributeNames: { '#ecs': 'externalCrmSyncConfigs' },
        }).promise();
        return current.Item?.externalCrmSyncConfigs;
      };

      let existingMap = await readEcs();

      if (existingMap === undefined) {
        try {
          await dynamodb.update({
            TableName: `${TABLE_PREFIX}AW-LeadLists`,
            Key: { listId },
            UpdateExpression: 'SET #ecs = :singleProviderMap, #updatedAt = :now',
            ConditionExpression: 'attribute_not_exists(#ecs)',
            ExpressionAttributeNames: { '#ecs': 'externalCrmSyncConfigs', '#updatedAt': 'updatedAt' },
            ExpressionAttributeValues: {
              ':singleProviderMap': { [provider]: config },
              ':now': new Date().toISOString(),
            },
          }).promise();
          return;
        } catch (condError: any) {
          if (condError?.code !== 'ConditionalCheckFailedException') throw condError;
          // Someone else's concurrent first-ever-connection save for this
          // list won the race — re-read rather than assume, since we don't
          // know whether they created THIS provider or a different one.
          existingMap = (await readEcs()) ?? {};
        }
      }

      if (existingMap[provider] === undefined) {
        // externalCrmSyncConfigs exists (has at least one other provider, or
        // is an empty {} left behind by removing the last one), but this
        // provider's own key doesn't. A single one-level-deep SET creates
        // the whole provider map in one operation — valid because #ecs
        // already exists — rather than the per-field write below, which
        // would need DynamoDB to create #ecs.#provider AND a field inside it
        // simultaneously (not supported; see finding 3 above).
        await dynamodb.update({
          TableName: `${TABLE_PREFIX}AW-LeadLists`,
          Key: { listId },
          UpdateExpression: 'SET #ecs.#provider = :configObj, #updatedAt = :now',
          ExpressionAttributeNames: { '#ecs': 'externalCrmSyncConfigs', '#provider': provider, '#updatedAt': 'updatedAt' },
          ExpressionAttributeValues: { ':configObj': config, ':now': new Date().toISOString() },
        }).promise();
        return;
      }

      const setExpressions: string[] = [];
      const removeExpressions: string[] = [];
      const names: Record<string, string> = { '#ecs': 'externalCrmSyncConfigs', '#provider': provider, '#updatedAt': 'updatedAt' };
      const values: Record<string, any> = { ':now': new Date().toISOString() };

      Object.entries(config).forEach(([field, value], i) => {
        const nameAlias = `#f${i}`;
        names[nameAlias] = field;
        if (value === undefined) {
          // Matches the old wholesale-replace semantics: a field absent
          // (or explicitly undefined) from `config` never persisted, since
          // the whole provider sub-object used to be replaced by `config`
          // as marshalled — undefined-valued keys are dropped on write.
          removeExpressions.push(`#ecs.#provider.${nameAlias}`);
        } else {
          const valueAlias = `:v${i}`;
          values[valueAlias] = value;
          setExpressions.push(`#ecs.#provider.${nameAlias} = ${valueAlias}`);
        }
      });
      setExpressions.push('#updatedAt = :now');

      const updateExpressionParts: string[] = [];
      if (setExpressions.length > 0) updateExpressionParts.push(`SET ${setExpressions.join(', ')}`);
      if (removeExpressions.length > 0) updateExpressionParts.push(`REMOVE ${removeExpressions.join(', ')}`);

      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        UpdateExpression: updateExpressionParts.join(' '),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }).promise();
    } catch (error: any) {
      // If removing a nested key from a map that doesn't exist yet, DynamoDB throws
      // ValidationException. Treat it as a no-op — the config is already absent.
      if (config === null && error?.code === 'ValidationException') return;
      handleDynamoDbError(error, 'setLeadListCrmSyncConfig');
      throw error;
    }
  },

  /**
   * Surgically updates only the sync-status fields of a CRM sync config,
   * without reading and rewriting the rest of that provider's config entry
   * (unlike setLeadListCrmSyncConfig's read-modify-write). Used by
   * ExternalCrmSyncService.updateSyncTimestamp — a genuinely atomic
   * DynamoDB nested-attribute UpdateExpression, so a concurrent PUT /config
   * save (field mapping changes, webhookEnabled toggle, etc.) can never be
   * clobbered by a status update racing it, regardless of timing. Safe to
   * call as a targeted nested SET/REMOVE here specifically because the
   * parent `externalCrmSyncConfigs.<provider>` map is guaranteed to already
   * exist (this is only ever called after a successful getConfig lookup) —
   * setLeadListCrmSyncConfig's read-modify-write exists to handle the
   * different case of that parent map not yet existing.
   */
  async updateLeadListCrmSyncStatus(
    listId: string,
    provider: string,
    fields: {
      lastPushSyncAt?: string;
      lastPullSyncAt?: string;
      lastSyncStatus: 'success' | 'error';
      // undefined = leave whatever's already stored untouched; null = remove
      lastSyncError?: string | null;
      lastSyncErrorCategory?: string | null;
      lastSyncErrorCount?: number | null;
    }
  ): Promise<void> {
    const now = new Date().toISOString();
    const setExpressions: string[] = [];
    const removeExpressions: string[] = [];
    const names: Record<string, string> = { '#ecs': 'externalCrmSyncConfigs', '#provider': provider, '#updatedAt': 'updatedAt' };
    const values: Record<string, any> = { ':now': now };

    const addSet = (field: string, value: any) => {
      names[`#${field}`] = field;
      values[`:${field}`] = value;
      setExpressions.push(`#ecs.#provider.#${field} = :${field}`);
    };
    const addRemove = (field: string) => {
      names[`#${field}`] = field;
      removeExpressions.push(`#ecs.#provider.#${field}`);
    };

    if (fields.lastPushSyncAt !== undefined) addSet('lastPushSyncAt', fields.lastPushSyncAt);
    if (fields.lastPullSyncAt !== undefined) addSet('lastPullSyncAt', fields.lastPullSyncAt);
    addSet('lastSyncStatus', fields.lastSyncStatus);
    addSet('updatedAt', now); // nested per-provider updatedAt, mirrors setLeadListCrmSyncConfig
    setExpressions.push('#updatedAt = :now'); // top-level list updatedAt, same as setLeadListCrmSyncConfig

    for (const key of ['lastSyncError', 'lastSyncErrorCategory', 'lastSyncErrorCount'] as const) {
      const value = fields[key];
      if (value === null) addRemove(key);
      else if (value !== undefined) addSet(key, value);
    }

    const updateExpressionParts: string[] = [];
    if (setExpressions.length > 0) updateExpressionParts.push(`SET ${setExpressions.join(', ')}`);
    if (removeExpressions.length > 0) updateExpressionParts.push(`REMOVE ${removeExpressions.join(', ')}`);

    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        UpdateExpression: updateExpressionParts.join(' '),
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }).promise();
    } catch (error: any) {
      handleDynamoDbError(error, 'updateLeadListCrmSyncStatus');
      throw error;
    }
  },

  /**
   * v3.1 enrichment config — `enrichmentConfig` attribute on AW-LeadLists.
   * Per-list scoped. Returns null when no config has ever been saved (callers
   * should fall back to a default built from the list's field schema).
   */
  async getEnrichmentConfig(listId: string): Promise<any | null> {
    try {
      const result = await dynamodb.get({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        ProjectionExpression: 'enrichmentConfig',
      }).promise();
      return result.Item?.enrichmentConfig ?? null;
    } catch (error) {
      handleDynamoDbError(error, 'getEnrichmentConfig');
      throw error;
    }
  },

  async setEnrichmentConfig(listId: string, config: any): Promise<void> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        UpdateExpression: 'SET enrichmentConfig = :c, #updatedAt = :now',
        ExpressionAttributeNames: { '#updatedAt': 'updatedAt' },
        ExpressionAttributeValues: {
          ':c': config,
          ':now': new Date().toISOString(),
        },
        ConditionExpression: 'attribute_exists(listId)',
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'setEnrichmentConfig');
      throw error;
    }
  },

  /**
   * Persists the Unipile search cursor for a given (listId, criteriaHash) so
   * the next find-leads top-up loop with the same filters resumes where the
   * previous one stopped instead of re-paginating from page 1.
   *
   * Stored as: searchCursors: { [criteriaHash]: { cursor, lastUsedAt } }.
   * Pass cursor=null to clear an entry (e.g. after exhausting results).
   * LRU-evicts to MAX_SEARCH_CURSORS entries by lastUsedAt to keep the list
   * item from growing unbounded across many distinct search-criteria sets.
   */
  async setLeadListSearchCursor(
    listId: string,
    criteriaHash: string,
    cursor: string | null
  ): Promise<void> {
    const MAX_SEARCH_CURSORS = 10;
    try {
      const current = await dynamodb.get({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        ProjectionExpression: '#sc',
        ExpressionAttributeNames: { '#sc': 'searchCursors' },
      }).promise();
      const existingMap = (current.Item?.searchCursors as Record<string, { cursor: string; lastUsedAt: string }>) ?? {};

      const nextMap: Record<string, { cursor: string; lastUsedAt: string }> = { ...existingMap };
      if (cursor === null) {
        delete nextMap[criteriaHash];
      } else {
        nextMap[criteriaHash] = { cursor, lastUsedAt: new Date().toISOString() };
      }

      const entries = Object.entries(nextMap);
      if (entries.length > MAX_SEARCH_CURSORS) {
        // LRU eviction: drop oldest by lastUsedAt until at cap.
        entries.sort((a, b) => (a[1].lastUsedAt || '').localeCompare(b[1].lastUsedAt || ''));
        const trimmed = entries.slice(entries.length - MAX_SEARCH_CURSORS);
        for (const key of Object.keys(nextMap)) delete nextMap[key];
        for (const [k, v] of trimmed) nextMap[k] = v;
      }

      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        UpdateExpression: 'SET #sc = :map, #updatedAt = :now',
        ExpressionAttributeNames: {
          '#sc': 'searchCursors',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: {
          ':map': nextMap,
          ':now': new Date().toISOString(),
        },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'setLeadListSearchCursor');
      throw error;
    }
  },

  async transferLeadListOwner(listId: string, newUserId: string): Promise<void> {
    const TABLE_PREFIX = process.env.NODE_ENV === "production" ? "" : "Dev-";
    await dynamodb.update({
      TableName: `${TABLE_PREFIX}AW-LeadLists`,
      Key: { listId },
      UpdateExpression: "SET userId = :uid, updatedAt = :ts",
      ExpressionAttributeValues: {
        ":uid": newUserId,
        ":ts": new Date().toISOString(),
      },
    }).promise();
    ingestListCache.invalidate(listId); // ENG-2325: the ingest compares child.userId to the parent's
  },

  async deleteLeadList(listId: string) {
    try {
      // First, delete all leads in this list
      // Fetch all leads to delete (paginate through them)
      const allLeads: any[] = [];
      let lastKey = undefined;
      do {
        const result = await this.getLeadsByListId(listId, 100, lastKey);
        allLeads.push(...result.items);
        lastKey = result.lastEvaluatedKey;
      } while (lastKey);

      if (allLeads.length > 0) {
        const batchSize = 25;
        for (let i = 0; i < allLeads.length; i += batchSize) {
          const batch = allLeads.slice(i, i + batchSize);
          const deleteRequests = batch.map(lead => ({
            DeleteRequest: {
              Key: {
                listId: lead.listId,
                leadId: lead.leadId,
              },
            },
          }));

          const params = {
            RequestItems: {
              [`${TABLE_PREFIX}AW-Leads`]: deleteRequests,
            },
          };

          await dynamodb.batchWrite(params).promise();
        }
      }

      // Then delete the list
      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: {
          listId,
        },
      };

      await dynamodb.delete(params).promise();
      ingestListCache.invalidate(listId);
      // ENG-3551: the list's group email records. The list is gone either way: a failure here only leaves items nobody reads.
      await deleteGroupEmailRecords(listId).catch((err) => console.error("[deleteLeadList] could not delete the group email records:", { listId, error: err?.message }));
      return { success: true };
    } catch (error) {
      handleDynamoDbError(error, "deleteLeadList");
      throw error;
    }
  },

  async incrementLeadCount(listId: string, increment: number = 1) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: {
          listId,
        },
        UpdateExpression: 'ADD leadCount :inc SET updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':inc': increment,
          ':updatedAt': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "incrementLeadCount");
      throw error;
    }
  },

  async updateFieldNames(listId: string, fieldNames: string[]) {
    try {
      // Get unique field names and sort them
      const uniqueFieldNames = Array.from(new Set(fieldNames)).sort();

      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: {
          listId,
        },
        UpdateExpression: 'SET fieldNames = :fieldNames, updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':fieldNames': uniqueFieldNames,
          ':updatedAt': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateFieldNames");
      throw error;
    }
  },

  async mergeFieldNames(listId: string, newFields: Set<string> | string[]): Promise<void> {
    // Atomic append via DDB list_append — no read-modify-write. Two concurrent
    // post-job calls on the same list can no longer lose updates. Storage may
    // contain transient duplicates under high concurrency; getLeadListById
    // dedupes + sorts on read so consumers see a clean unique set.
    const incoming = Array.from(newFields instanceof Set ? newFields : new Set(newFields));
    if (incoming.length === 0) return;
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        UpdateExpression:
          'SET fieldNames = list_append(if_not_exists(fieldNames, :empty), :incoming), updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':empty': [],
          ':incoming': incoming,
          ':updatedAt': new Date().toISOString(),
        },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'mergeFieldNames');
      throw error;
    }
  },

  async updateSearchQueryTemplates(
    listId: string,
    templates: Record<string, string>,
    sourcesPerField?: Record<string, string[]>,
    enrichmentInstruction?: string,
    enrichmentOutputFields?: string[],
    webSearchTemplate?: string,
    linkedinSearchTemplate?: string,
    enrichSources?: string[],
    fieldDescriptions?: Record<string, string>,
  ) {
    try {
      const expressionParts = ['searchQueryTemplates = :templates', 'updatedAt = :updatedAt'];
      const expressionAttributeValues: any = {
        ':templates': templates,
        ':updatedAt': new Date().toISOString(),
      };

      if (sourcesPerField !== undefined) {
        expressionParts.push('sourcesPerField = :sourcesPerField');
        expressionAttributeValues[':sourcesPerField'] = sourcesPerField;
      }

      if (enrichmentInstruction !== undefined) {
        expressionParts.push('enrichmentInstruction = :instruction');
        expressionAttributeValues[':instruction'] = enrichmentInstruction;
      }

      if (enrichmentOutputFields !== undefined) {
        expressionParts.push('enrichmentOutputFields = :outputFields');
        expressionAttributeValues[':outputFields'] = enrichmentOutputFields;
      }

      if (webSearchTemplate !== undefined) {
        expressionParts.push('webSearchTemplate = :webSearchTemplate');
        expressionAttributeValues[':webSearchTemplate'] = webSearchTemplate;
      }

      if (linkedinSearchTemplate !== undefined) {
        expressionParts.push('linkedinSearchTemplate = :linkedinSearchTemplate');
        expressionAttributeValues[':linkedinSearchTemplate'] = linkedinSearchTemplate;
      }

      if (enrichSources !== undefined) {
        expressionParts.push('enrichSources = :enrichSources');
        expressionAttributeValues[':enrichSources'] = enrichSources;
      }

      if (fieldDescriptions !== undefined) {
        expressionParts.push('fieldDescriptions = :fieldDescriptions');
        expressionAttributeValues[':fieldDescriptions'] = fieldDescriptions;
      }

      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: { listId },
        UpdateExpression: `SET ${expressionParts.join(', ')}`,
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateSearchQueryTemplates");
      throw error;
    }
  },

  // Lead operations
  async createLead(listId: string, leadData: {
    email?: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
    company?: string;
    /** Top-level AW-Leads attribute (LeadRecord.website), read directly by
     *  domain resolution for enrichment (resolveApolloMatchDomain). Was
     *  accepted nowhere on write, so a caller-supplied website was always
     *  silently dropped — only the Tier 0.5 enrichment resolver could ever
     *  populate it. */
    website?: string;
    title?: string;
    notes?: string;
    linkedin?: string;
    companyLinkedin?: string;
    customFields?: Record<string, any>;
    selectedSenderId?: string | null;
    status?: string | null;
    dealValue?: number | null;
    dealCurrency?: string;
    /** ENG-926 §C: Meta's `_fbp` browser id, captured at form submission. Persisted so a
     *  conversion relayed weeks later (a deal closing in the CRM) can still be matched —
     *  the cookie itself is long gone by then. Deliberately NOT stored inside
     *  firstTouch.clickIds: every visitor has an fbp, including organic ones, so filing it
     *  under click IDs would make an organic lead read as paid-attributed. */
    metaFbp?: string;
    /** ENG-926 §B: client IP at capture (Meta `client_ip_address`). Read off the request in
     *  routes/webhooks.ts, where it was previously used for the immediate Lead event and then
     *  discarded — so a conversion relayed weeks later reached Meta with weaker identity than
     *  we held at capture. Persisted for the same reason as metaFbp. */
    clientIp?: string;
    /** ENG-926 §B: client user-agent at capture (Meta `client_user_agent`). Paired with
     *  clientIp; Meta treats the two together as a match signal. */
    clientUserAgent?: string;
    /** ENG-2783: CRM-internal sidecar written in the creation put (so it exists before any post-create hook reads the
     *  row). Used for `system.callConsent`, which the hot-lead call gate must see on the very first pass. */
    system?: Record<string, unknown>;
    contactStatus?: 'active' | 'do-not-contact' | 'unsubscribed';
    contactStatusReason?: 'opted-out' | 'bounced' | 'complained' | 'requested-removal' | 'admin-flagged' | 'compliance' | 'other';
    contactStatusNote?: string;
    contactStatusUpdatedBy?: string;
    // CRM Unification v1 extensions (A1)
    domain?: string;
    accountOwnerUserId?: string;
    pocEmails?: string[];
    priority?: 'Low' | 'Medium' | 'High';
    expectedClose?: string;
    closedDate?: string;
    heatScore?: number;
    healthScore?: number;
    lifecycle?: 'unknown' | 'inbox' | 'signed_up' | 'in_deal' | 'trialing' | 'paying' | 'at_risk' | 'churned';
    role?: 'KDM' | 'Champion' | 'Blocker' | 'Influencer' | 'Other';
    isPrimary?: boolean;
    dealIds?: string[];
    tenantId?: string;
    syncMetadata?: Record<string, any>;
    // Attribution fields (mirror User schema — see types/attribution.ts)
    firstTouch?: AttributionTouch;
    lastTouch?: AttributionTouch;
    utmSource?: string;
    utmMedium?: string;
    /** Explicit override for the denormalized click IDs; derived from firstTouch when omitted. */
    clickIds?: Record<string, string>;
    // CRM-history Tier 0: list-owner denormalized onto the lead for audit
    // metadata. Lookup GSIs partition on email/linkedin/nameCompanyKey, not
    // userId, so userId is not load-bearing for retrieval — only audit.
    userId?: string;
    // ENG-787: caller-supplied deterministic leadId + fail-if-exists conditional
    // create. Lets a caller that keys a lead on a stable identity (the invite
    // mirror keys on the normalized LinkedIn URL) dedup two concurrent creates:
    // both target the SAME (listId, leadId) item, so the second's conditional put
    // fails with `leadAlreadyExists` instead of spawning a duplicate lead.
    leadId?: string;
    failIfExists?: boolean;
    /** ENG-2311: set by a caller that has ALREADY loaded the list and found it to be a session
     *  list (utils/sessionList.ts). Skips the attribution.first_touch event-log write — one
     *  synthetic-contact timeline entry per visit. Never derive it from request input.
     *  (Slack lead notifications are gated separately, in orgLeadNotificationService.) */
    suppressSideEffects?: boolean;
    /** ENG-2312: skip the email-index duplicate pre-check below. For a caller that keys the
     *  lead on a deterministic leadId + failIfExists, so the conditional put is the dedupe.
     *  The pre-check reads an eventually-consistent GSI (and throws a plain Error), so for
     *  such a caller it can only add a false "already exists" or a missed one — never safety.
     *  Default (omitted) behaviour is unchanged. */
    skipEmailDuplicateCheck?: boolean;
    /** ENG-2837: do not dispatch the new-lead notification at the write. For a caller that must
     *  make its own idempotency record durable first and then dispatches it itself. */
    deferCreatedNotification?: boolean;
    /** ENG-2321: opt in to the exactly-once email-keyed create (utils/emailLeadId.ts): a time-bucketed
     *  deterministic leadId written in a transaction that also condition-checks the adjacent buckets,
     *  so concurrent same-email submissions resolve to ONE row. A loser throws the same typed
     *  `duplicateEmail` error the pre-check does. Ignored when the caller supplies a leadId, when
     *  there is no email, or when LEAD_EMAIL_UNIQUE_CREATE=false (random-id path, unchanged). */
    emailUniqueCreate?: boolean;
    /** ENG-2123: the phone twin of emailUniqueCreate, for an EMAIL-LESS form capture whose number passes
     *  phoneDedupeKey. Same bucketed deterministic id + adjacent-bucket transaction; a loser throws the
     *  typed `duplicatePhone` (carrying the winner) so the caller can adopt it or, when the two submissions
     *  name different people, create a separate row. Ignored when the caller supplies a leadId, when there is
     *  an email, or for any origin other than form_fill. */
    phoneUniqueCreate?: boolean;
    /** ENG-2123: with phoneUniqueCreate, narrows the bucketed id to this seed (the normalized names of a row that
     *  conflicts with the number's first row), so same-named racers collapse onto ONE separate row. */
    phoneUniqueIdSeed?: string;
  }, origin?: LeadOrigin) {
    try {
      const emailKeyIds: EmailLeadIds | null =
        leadData.emailUniqueCreate && !leadData.leadId?.trim() && leadData.email?.trim() && isEmailUniqueCreateEnabled()
          ? emailLeadIds(listId, leadData.email.trim().toLowerCase())
          : null;
      // ENG-2123. phoneKey: the sparse identity of an email-less FORM capture (never '' - DynamoDB rejects an
      // empty index key). Written whenever it applies, independent of any rollout mode, so the key exists
      // before the lookup index does. Other origins (LinkedIn mirror, manual, imports) never write one.
      const phoneKey = origin === 'form_fill' && !leadData.email?.trim() && !leadData.linkedin?.trim()
        && !(leadData.syncMetadata && Object.keys(leadData.syncMetadata).length > 0)
        ? (isSmokeTestPhone(leadData.phone) ? '' : phoneDedupeKey(leadData.phone))
        : '';
      const phoneKeyIds: EmailLeadIds | null =
        leadData.phoneUniqueCreate && phoneKey && !leadData.leadId?.trim() && !emailKeyIds
          ? phoneLeadIds(listId, leadData.phoneUniqueIdSeed ? `${phoneKey}|${leadData.phoneUniqueIdSeed}` : phoneKey)
          : null;
      let leadId = leadData.leadId?.trim() || emailKeyIds?.leadId || phoneKeyIds?.leadId || `lead_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

      // Check for duplicate email if email is provided
      if (!leadData.skipEmailDuplicateCheck && leadData.email && leadData.email.trim()) {
        const existingLead = await this.getLeadByEmail(listId, leadData.email.trim().toLowerCase());
        if (existingLead) {
          // Typed so a caller that races a concurrent submission of the same email can ADOPT the
          // row it lost to instead of surfacing a failure. The message is unchanged on purpose:
          // callers and tests that match the text keep working. Carries the row the pre-check
          // already read, so an adopting caller needs no second (eventually-consistent) lookup.
          const duplicateErr: any = new Error(`Lead with email "${leadData.email}" already exists in this list`);
          duplicateErr.duplicateEmail = true;
          duplicateErr.existingLead = existingLead;
          throw duplicateErr;
        }
      }

      const emailValue = leadData.email?.trim().toLowerCase();
      // Store LinkedIn URL in canonical form (matching batchCreateLeads) so the
      // LinkedinLookupIndex GSI stays canonical and future dedup reads match
      // regardless of the source's formatting (ENG-787).
      //
      // normalizeLinkedInUrl returns '' for anything that is not a personal /in/
      // profile (company page, school, free text). Falling back to the trimmed raw
      // value keeps that content — canonicalization must never silently discard
      // what the caller supplied, which is what dropping to '' would do.
      // Only an actual personal /in/ profile is canonicalized. normalizeLinkedInUrl
      // returns '' for company/school URLs and lowercases free text, so guarding on
      // '/in/' keeps everything else byte-identical to what the caller sent.
      const rawLinkedin = leadData.linkedin?.trim();
      const canonicalLinkedin = normalizeLinkedInUrl(leadData.linkedin);
      const linkedinValue = canonicalLinkedin.includes('/in/') ? canonicalLinkedin : rawLinkedin;
      const item: any = {
        listId,
        leadId,
        firstName: leadData.firstName || '',
        lastName: leadData.lastName || '',
        phone: leadData.phone || '',
        company: leadData.company || '',
        website: leadData.website || '',
        title: leadData.title || '',
        notes: leadData.notes || '',
        companyLinkedin: leadData.companyLinkedin?.trim() || '',
        // ENG-3401: the email validation result is the validator's alone (setLeadEmailValidation): a lead created through any route (public form, webhook, import) carries none it wrote itself.
        customFields: withStoredEmailValidation(sanitizeCustomFields(leadData.customFields, { source: 'db.createLead', listId }), undefined) as Record<string, any>,
        engagements: [],
        isICP: 0,
        isEngaged: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      if (emailValue) {
        item.email = emailValue;
      }
      if (phoneKey) {
        item.phoneKey = phoneKey;
      }
      // Keep linkedin sparse so LinkedinLookupIndex GSI only indexes leads
      // with a real value (empty-string HASH keys are wasteful in the GSI).
      if (linkedinValue) {
        item.linkedin = linkedinValue;
      }
      // Derive the list-owner's userId for CRM-history Tier 0 audit metadata.
      // Caller may override (e.g., backfill / admin tooling); otherwise it
      // matches the parent list's userId, guaranteeing lead.userId never
      // desyncs from list.userId.
      let ownerUserId: string | undefined = leadData.userId;
      if (!ownerUserId) {
        try {
          const list = await this.getLeadListById(listId) as any;
          if (list?.userId) ownerUserId = String(list.userId);
        } catch {
          // List-fetch failures here are non-fatal — userId stays undefined
          // and the backfill script can repair it later.
        }
      }
      if (ownerUserId) {
        item.userId = ownerUserId;
      }
      const nameCompanyKey = computeNameCompanyKey(
        leadData.firstName, leadData.lastName, leadData.company,
      );
      if (nameCompanyKey) {
        item.nameCompanyKey = nameCompanyKey;
      }
      if (leadData.selectedSenderId) {
        item.selectedSenderId = leadData.selectedSenderId;
      }
      if (leadData.status) {
        item.status = leadData.status;
      }
      if (leadData.dealValue != null) {
        item.dealValue = leadData.dealValue;
      }
      if (leadData.dealCurrency) {
        item.dealCurrency = leadData.dealCurrency;
      }
      if (leadData.metaFbp) {
        item.metaFbp = leadData.metaFbp;
      }
      if (leadData.clientIp) {
        item.clientIp = leadData.clientIp;
      }
      if (leadData.clientUserAgent) {
        item.clientUserAgent = leadData.clientUserAgent;
      }
      if (leadData.system && Object.keys(leadData.system).length > 0) {
        item.system = leadData.system;
      }
      if (leadData.contactStatus) {
        item.contactStatus = leadData.contactStatus;
        if (leadData.contactStatusReason) {
          item.contactStatusReason = leadData.contactStatusReason;
        }
        if (leadData.contactStatusNote) {
          item.contactStatusNote = leadData.contactStatusNote;
        }
        item.contactStatusUpdatedAt = new Date().toISOString();
        item.contactStatusUpdatedBy = leadData.contactStatusUpdatedBy || 'system';
      }
      if (leadData.syncMetadata && Object.keys(leadData.syncMetadata).length > 0) {
        item.syncMetadata = leadData.syncMetadata;
      }

      // CRM Unification v1 extensions (A1): domain (derived), lifecycle (defaulted
      // to 'inbox' when email present), heatScore/healthScore, priority, role,
      // isPrimary, dealIds[], accountOwnerUserId, expectedClose, closedDate.
      const crmFields = buildLeadCrmFields(emailValue, {
        domain: leadData.domain,
        phone: leadData.phone,
        accountOwnerUserId: leadData.accountOwnerUserId,
        pocEmails: leadData.pocEmails,
        priority: leadData.priority,
        expectedClose: leadData.expectedClose,
        closedDate: leadData.closedDate,
        heatScore: leadData.heatScore,
        healthScore: leadData.healthScore,
        lifecycle: leadData.lifecycle,
        role: leadData.role,
        isPrimary: leadData.isPrimary,
        dealIds: leadData.dealIds,
        tenantId: leadData.tenantId,
      });
      Object.assign(item, crmFields);

      // Attribution fields (Lead UTM — mirrors User schema). firstTouch is
      // stamped on creation and never mutated; lastTouch is refreshed on each
      // touch. utmSource / utmMedium are denormalized from firstTouch for
      // cheap channel-attribution filter queries.
      const attributionFields = buildLeadAttributionFields({
        firstTouch: leadData.firstTouch,
        // On a brand-new Lead, if only firstTouch is supplied, treat it as
        // lastTouch too — same contract as the User registration path in
        // controllers/auth.ts.
        lastTouch: leadData.lastTouch || leadData.firstTouch,
        utmSource: leadData.utmSource,
        utmMedium: leadData.utmMedium,
        clickIds: leadData.clickIds,
      });
      Object.assign(item, attributionFields);

      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Item: item,
      };
      // ENG-787: when the caller keys the lead on a deterministic id, create it
      // only if that (listId, leadId) item does not already exist, so two
      // concurrent creates of the same identity resolve to one lead.
      if (leadData.failIfExists) {
        params.ConditionExpression = 'attribute_not_exists(leadId)';
      }

      if (emailKeyIds) {
        leadId = await this.putEmailKeyedLead(params, emailKeyIds);
      } else if (phoneKeyIds) {
        leadId = await this.putPhoneKeyedLead(params, phoneKeyIds);
      } else {
        await dynamodb.put(params).promise();
      }
      // Covers landing-page form capture and every single CRM insert. Never await Slack.
      if (!leadData.deferCreatedNotification) {
        void import('./orgLeadNotificationService')
          .then(({ dispatchLeadCreated }) => dispatchLeadCreated(listId, leadId, origin))
          .catch(() => console.warn('[leadNotifications] hook failed', { listId, leadId }));
      }

      // Extract field names from lead data
      const fieldNames: string[] = [];
      const standardFields = ['email', 'firstName', 'lastName', 'phone', 'company', 'title', 'notes', 'linkedin', 'companyLinkedin', 'status', 'dealValue', 'dealCurrency', 'utmSource', 'utmMedium'];
      standardFields.forEach(field => {
        if (leadData[field as keyof typeof leadData] && String(leadData[field as keyof typeof leadData]).trim()) {
          fieldNames.push(field);
        }
      });
      if (leadData.customFields) {
        Object.keys(leadData.customFields).forEach(key => {
          if (leadData.customFields![key] && String(leadData.customFields![key]).trim()) {
            fieldNames.push(key);
          }
        });
      }

      // Update field names in list
      if (fieldNames.length > 0) {
        const list = await this.getLeadListById(listId);
        const existingFieldNames = (list?.fieldNames as string[]) || [];
        const allFieldNames = [...existingFieldNames, ...fieldNames];
        await this.updateFieldNames(listId, allFieldNames);
      }

      // Increment lead count
      await this.incrementLeadCount(listId, 1);

      // Attribution event — fire once per Lead when any attribution signal is
      // captured. Dedupe via sourceRecordId (`attribution:lead:{leadId}`) so
      // retries on the same lead create a single row.
      if (leadData.firstTouch && !leadData.suppressSideEffects) {
        const contactId = emailValue || `nocontact:${leadId}`;
        try {
          await contactEventsDb.logEvent({
            contactId: normalizeContactId(contactId),
            source: 'lead_form',
            eventType: 'attribution.first_touch',
            sourceRecordId: `attribution:lead:${leadId}`,
            payload: {
              leadId,
              listId,
              firstTouch: leadData.firstTouch,
              // Denormalized for cheap dashboard queries — same shape the
              // User signup event emits.
              utmSource: leadData.firstTouch.utm?.source,
              utmMedium: leadData.firstTouch.utm?.medium,
              utmCampaign: leadData.firstTouch.utm?.campaign,
              referrer: leadData.firstTouch.referrer,
              landingUrl: leadData.firstTouch.landingUrl,
            },
            ...(leadData.tenantId ? { tenantId: leadData.tenantId } : {}),
          });
        } catch (eventErr) {
          // Never fail lead creation on an event-log write error — the lead
          // row has already been persisted above. Log and continue.
          console.error('[createLead] attribution.first_touch logEvent failed:', eventErr);
        }
      }

      return params.Item;
    } catch (error: any) {
      // ENG-787: a fail-if-exists create that loses the race is not an error the
      // caller should treat as a DB fault — surface it as a tagged signal so the
      // invite mirror can adopt the winning lead instead of duplicating it.
      if (leadData.failIfExists && error?.code === 'ConditionalCheckFailedException') {
        const raceError: any = new Error('Lead already exists for this deterministic key');
        raceError.leadAlreadyExists = true;
        throw raceError;
      }
      handleDynamoDbError(error, "createLead");
      throw error;
    }
  },

  /**
   * ENG-2321: the write half of the exactly-once email-keyed create. ONE transaction: put the
   * lead under its bucketed id (attribute_not_exists) and condition-check that the previous and
   * next buckets' ids do not exist. Racers in the same bucket collide on the put; racers on either
   * side of a bucket boundary each touch the other's key, so DynamoDB serialises them. A loser
   * throws the typed `duplicateEmail` error carrying the winner's row (consistent GetItem by known
   * key, never the GSI), which both callers already adopt / treat as a repeat.
   *
   * TransactionConflict (an in-flight racer holds one of the keys) is retried a few times: the
   * retry then fails on a real condition and adopts. If retries run out with no row visible, it
   * degrades to the non-transactional path rather than a 500. An AccessDeniedException (role lacks the
   * transaction permissions) does the same and opens a circuit breaker (emailLeadId.ts) so later creates
   * skip the doomed transaction for a while. That path: consistent probe of prev/current/next ids (adopt),
   * conditional put (retrying TransactionConflict, adopting once the winner is visible), and as a LAST
   * RESORT the legacy random-id put. Returns the leadId actually written. TransactionConflict/Canceled
   * never reach the caller: a duplicate row is recoverable, a dropped lead is not.
   */
  async putEmailKeyedLead(params: any, ids: EmailLeadIds): Promise<string> {
    return this.putBucketKeyedLead(params, ids, (existing) => {
      const duplicateErr: any = new Error(`Lead with email "${params.Item.email}" already exists in this list`);
      duplicateErr.duplicateEmail = true;
      duplicateErr.existingLead = existing;
      return duplicateErr;
    });
  },

  /** ENG-2123: the phone twin of putEmailKeyedLead. A loser throws a typed `duplicatePhone`. */
  async putPhoneKeyedLead(params: any, ids: EmailLeadIds): Promise<string> {
    return this.putBucketKeyedLead(params, ids, (existing) => {
      const duplicateErr: any = new Error('Lead with this phone number already exists in this list');
      duplicateErr.duplicatePhone = true;
      duplicateErr.existingLead = existing;
      return duplicateErr;
    });
  },

  async putBucketKeyedLead(params: any, ids: EmailLeadIds, makeDuplicate: (existing: any) => Error): Promise<string> {
    const table = params.TableName;
    const listId = params.Item.listId;
    const nonexistent = (leadId: string) => ({
      TableName: table, Key: { listId, leadId }, ConditionExpression: 'attribute_not_exists(leadId)',
    });
    const adoptOrThrow = async (err: any): Promise<void> => {
      for (const id of [ids.prevLeadId, ids.leadId, ids.nextLeadId]) {
        const existing = await this.getLeadById(listId, id, { consistentRead: true });
        if (existing) throw makeDuplicate(existing);
      }
      if (err) throw err;
    };
    const MAX_ATTEMPTS = emailTxAllowed() ? 5 : 0;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await dynamodb.transactWrite({
          TransactItems: [
            { Put: { TableName: table, Item: params.Item, ConditionExpression: 'attribute_not_exists(leadId)' } },
            { ConditionCheck: nonexistent(ids.prevLeadId) },
            { ConditionCheck: nonexistent(ids.nextLeadId) },
          ],
        }).promise();
        return params.Item.leadId;
      } catch (err: any) {
        if (err?.code === 'AccessDeniedException') {
          // The role may lack TransactWriteItems / ConditionCheck on this table. Never fail the capture for it:
          // trip the breaker and fall through to the conditional put below (exact within one bucket).
          tripEmailTxBreaker(err);
          break;
        }
        if (err?.code !== 'TransactionCanceledException' && err?.code !== 'TransactionConflictException') throw err;
        await adoptOrThrow(null);
        // Nothing visible: an in-flight transaction holds a key (or its row was just deleted). Back off, retry.
        await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt * (0.5 + Math.random())));
      }
    }
    // Non-transactional path: breaker open, AccessDenied, or transaction retries exhausted. Probe the
    // adjacent buckets (and this one) with CONSISTENT reads first and adopt a winner if one is visible, which
    // shrinks the boundary gap the missing ConditionChecks would have closed to the probe-to-put interval.
    await adoptOrThrow(null);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await dynamodb.put({ ...params, ConditionExpression: 'attribute_not_exists(leadId)' }).promise();
        return params.Item.leadId;
      } catch (err: any) {
        if (err?.code === 'ConditionalCheckFailedException') {
          await adoptOrThrow(null);
          break; // the row vanished between the failed put and the read (deleted): create below
        }
        // An in-flight transactWrite from a racer can hold the item: retry, adopting the winner once visible.
        if (err?.code !== 'TransactionConflictException' && err?.code !== 'TransactionCanceledException') throw err;
        await adoptOrThrow(null);
        await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt * (0.5 + Math.random())));
      }
    }
    // Last resort: the legacy random-id create. A duplicate row is recoverable (cleanup/merge); a dropped lead is not.
    params.Item = { ...params.Item, leadId: `lead_${Date.now()}_${Math.random().toString(36).substr(2, 9)}` };
    await dynamodb.put({ TableName: table, Item: params.Item }).promise();
    return params.Item.leadId;
  },

  async getLeadsByListId(listId: string, limit?: number, lastEvaluatedKey?: any) {
    try {
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        KeyConditionExpression: 'listId = :listId',
        ExpressionAttributeValues: {
          ':listId': listId,
        },
        ScanIndexForward: false, // newest leadId (timestamp-prefixed) first
      };

      if (limit !== undefined && limit > 0) {
        params.Limit = limit;
      }

      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      return {
        items: result.Items || [],
        lastEvaluatedKey: result.LastEvaluatedKey || null,
        hasMore: !!result.LastEvaluatedKey,
      };
    } catch (error) {
      handleDynamoDbError(error, "getLeadsByListId");
      throw error;
    }
  },

  // Loads ALL leads for a list, following DynamoDB pagination. Use this anywhere a
  // complete list is required (enrollment, coverage counts) — getLeadsByListId
  // returns only a single ~1MB page.
  async getAllLeadsByListId(listId: string) {
    const all: any[] = [];
    let lastKey: any = undefined;
    do {
      const result = await this.getLeadsByListId(listId, 100, lastKey);
      all.push(...result.items);
      lastKey = result.lastEvaluatedKey;
    } while (lastKey);
    return all;
  },

  async getLeadsByICPFlag(listId: string, isICP: 0 | 1, limit?: number, lastEvaluatedKey?: any) {
    try {
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'listId-isICP-index',
        KeyConditionExpression: 'listId = :listId AND isICP = :isICP',
        ExpressionAttributeValues: {
          ':listId': listId,
          ':isICP': isICP,
        },
      };

      if (limit !== undefined && limit > 0) {
        params.Limit = limit;
      }
      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      return {
        items: result.Items || [],
        lastEvaluatedKey: result.LastEvaluatedKey || null,
        hasMore: !!result.LastEvaluatedKey,
      };
    } catch (error) {
      handleDynamoDbError(error, "getLeadsByICPFlag");
      throw error;
    }
  },

  async getLeadsByEngagedFlag(listId: string, isEngaged: 0 | 1, limit?: number, lastEvaluatedKey?: any) {
    try {
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'listId-isEngaged-index',
        KeyConditionExpression: 'listId = :listId AND isEngaged = :isEngaged',
        ExpressionAttributeValues: {
          ':listId': listId,
          ':isEngaged': isEngaged,
        },
      };

      if (limit !== undefined && limit > 0) {
        params.Limit = limit;
      }
      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      return {
        items: result.Items || [],
        lastEvaluatedKey: result.LastEvaluatedKey || null,
        hasMore: !!result.LastEvaluatedKey,
      };
    } catch (error) {
      handleDynamoDbError(error, "getLeadsByEngagedFlag");
      throw error;
    }
  },

  async getLeadsByStatus(listId: string, status: string, limit?: number, lastEvaluatedKey?: any) {
    try {
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'listId-status-index',
        KeyConditionExpression: 'listId = :listId AND #status = :status',
        ExpressionAttributeNames: {
          '#status': 'status',
        },
        ExpressionAttributeValues: {
          ':listId': listId,
          ':status': status,
        },
      };

      if (limit !== undefined && limit > 0) {
        params.Limit = limit;
      }
      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      return {
        items: result.Items || [],
        lastEvaluatedKey: result.LastEvaluatedKey || null,
        hasMore: !!result.LastEvaluatedKey,
      };
    } catch (error) {
      handleDynamoDbError(error, "getLeadsByStatus");
      throw error;
    }
  },

  async getLeadById(listId: string, leadId: string, opts?: { consistentRead?: boolean }) {
    try {
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: {
          listId,
          leadId,
        },
        // ENG-2082: opt-in, because the default eventually-consistent read is fine for the
        // ordinary "fetch a lead" callers and half the price. It is NOT fine for a read that
        // immediately follows a failed conditional write on the same key — the row is known
        // to exist, and a stale miss there is indistinguishable from "no such lead".
        ...(opts?.consistentRead ? { ConsistentRead: true } : {}),
      };

      const result = await dynamodb.get(params).promise();
      return result.Item || null;
    } catch (error) {
      handleDynamoDbError(error, "getLeadById");
      throw error;
    }
  },

  // ENG-969 follow-up: leadId is minted once, globally (Date.now() + a random
  // suffix — see createLead), never re-derived per list, so it never legitimately
  // collides across two lists. Production session 6082779b-f9f1-4e38-a8eb-34abbc3da419
  // showed an agent pair a valid lead_id with a stale list_id from an earlier step
  // in the same run — a not-found on the requested list is as likely to mean "wrong
  // list_id" as "no such lead". `candidateListIds` should already be access-scoped
  // (e.g. via getLeadListsForUser) since any match here is returned as-is, with no
  // further access check. Capped at 200 lists (8 BatchGetItem round trips) so a
  // pathological org with hundreds of lists can't turn a single not-found into an
  // unbounded scan.
  async getLeadByIdAcrossLists(candidateListIds: string[], leadId: string) {
    if (candidateListIds.length === 0) return null;
    const MAX_CANDIDATE_LISTS = 200;
    const BATCH_SIZE = 25;
    // BatchGetItem can partially succeed and return the requested key in
    // UnprocessedKeys (capacity limits, internal retries) — AWS's own docs
    // require retrying those, with backoff, or a genuinely-existing lead can
    // read as "not found" here. Bounded so contention degrades gracefully
    // instead of retrying forever.
    const MAX_UNPROCESSED_RETRIES = 3;
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    const listIds = candidateListIds.slice(0, MAX_CANDIDATE_LISTS);

    for (let i = 0; i < listIds.length; i += BATCH_SIZE) {
      let keys: Array<{ listId: string; leadId: string }> = listIds
        .slice(i, i + BATCH_SIZE)
        .map(listId => ({ listId, leadId }));
      let unprocessedAttempt = 0;

      while (keys.length > 0) {
        const params = {
          RequestItems: {
            [tableName]: { Keys: keys },
          },
        };
        try {
          const result = await dynamodb.batchGet(params).promise();
          const items = (result.Responses?.[tableName] as any[]) || [];
          if (items.length > 0) return items[0];

          const unprocessed = result.UnprocessedKeys?.[tableName]?.Keys as
            | Array<{ listId: string; leadId: string }>
            | undefined;
          if (!unprocessed || unprocessed.length === 0) break; // batch genuinely done, no match

          unprocessedAttempt += 1;
          if (unprocessedAttempt > MAX_UNPROCESSED_RETRIES) break; // give up on this batch's remainder
          await new Promise(resolve => setTimeout(resolve, 50 * 2 ** (unprocessedAttempt - 1)));
          keys = unprocessed;
        } catch (error) {
          handleDynamoDbError(error, "getLeadByIdAcrossLists");
          throw error;
        }
      }
    }
    return null;
  },

  /**
   * ENG-926 §C: atomically record that one Meta conversion event has been relayed.
   *
   * Deliberately NOT a field on updateLead. Writing the whole array there is a
   * read-modify-write against a snapshot taken when the relay started, so two conversions
   * racing on the same lead (a `qualified` and a `won` landing together) each write
   * `[...their stale list, their event]` and the later write erases the earlier marker —
   * after which a transition back to that status resends the conversion, leaving only
   * Meta's own dedup between us and a double-counted deal (Greptile P1 on #2412).
   *
   * `list_append` on the stored value plus a `contains` guard makes the append atomic and
   * idempotent: concurrent relays for different events both survive, and a repeat of the
   * same event is refused by the condition rather than duplicated into the list.
   */
  /**
   * ENG-926 §C: record that a conversion is owed to Meta but could not be queued.
   *
   * The relay's durable retry lives in the async job table. When THAT table is unreachable,
   * the in-process fallback is all there is, and once it is exhausted the conversion would
   * simply be gone — "no recoverable work left behind" (Greptile on #2412). This writes the
   * owed conversion onto the lead instead, in a table we know is writable because the status
   * update that triggered all of this just succeeded against it.
   *
   * Cleared automatically by appendMetaConversionSent when the conversion eventually lands.
   * Consuming these markers is the reconciliation sweep's job (§F); this side of it just
   * makes sure the fact is not lost.
   */
  async markConversionRelayPending(listId: string, leadId: string, conversionKind: string): Promise<void> {
    // ADD/DELETE are set operations, and DynamoDB rejects the WHOLE update with a
    // ValidationException if the stored attribute is a scalar string — the shape this field
    // had in an earlier commit of this branch. Reads tolerate that shape, so writes must
    // too, or a lead carrying it can never record or clear an owed conversion (Greptile P1
    // on #2412). Recovery is to drop the bad-shaped attribute and redo the write.
    const addKind = () =>
      dynamodb
        .update({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          Key: { listId, leadId },
          // Same reasoning as appendMetaConversionSent: no updatedAt. It is a GSI range key,
          // and this is bookkeeping, not a user edit.
          // ADD onto a string set, not SET on a scalar. A lead can owe more than one
          // conversion — a queue outage spanning a `qualified` and then a `won` — and a
          // scalar silently kept only the last, permanently losing the other (Greptile on
          // #2412). A set also makes the write naturally idempotent.
          UpdateExpression: 'ADD metaConversionPending :kinds',
          ExpressionAttributeValues: { ':kinds': dynamodb.createSet([conversionKind]) },
        })
        .promise();

    try {
      try {
        await addKind();
      } catch (error: any) {
        if (error?.code !== 'ValidationException') throw error;

        // Read before repairing. Dropping the attribute and adding only the new kind would
        // discard whatever the scalar already owed — so a lead owing a `qualified` would
        // lose it the moment a `won` became owed too, which is the marker destroying the
        // very record it exists to keep (Greptile P1 on #2412, the same mistake as
        // appendMetaConversionSent's recovery, one function over). Union, then write.
        const current = await dynamodb
          .get({ TableName: `${TABLE_PREFIX}AW-Leads`, Key: { listId, leadId } })
          .promise();
        const merged = new Set(parsePendingKinds((current.Item as any)?.metaConversionPending));
        merged.add(conversionKind);

        await dynamodb
          .update({
            TableName: `${TABLE_PREFIX}AW-Leads`,
            Key: { listId, leadId },
            UpdateExpression: 'SET metaConversionPending = :kinds',
            ExpressionAttributeValues: { ':kinds': dynamodb.createSet([...merged]) },
          })
          .promise();
      }
      console.warn(
        `[CRM] lead ${leadId} marked as owing a "${conversionKind}" Meta conversion — ` +
        `the queue was unavailable, so this is the durable record of it`,
      );
    } catch (error: any) {
      console.error(
        `[CRM] markConversionRelayPending failed for lead ${leadId}: ${error?.message}`,
      );
    }
  },

  /**
   * ENG-926 §C: release one owed conversion without recording a send.
   *
   * For a marker whose conversion is settled rather than sent — the lead opted out, the
   * event already went, the status was never a conversion. Leaving it would outlive its own
   * reason: reconciliation re-finds that lead on every sweep forever, spending budget on a
   * conversion that will never be sent and starving the leads behind it (Greptile P1 on
   * #2412).
   *
   * Tolerates the scalar shape the field started as, for the same reason its siblings do: a
   * set DELETE against a scalar rejects the whole update.
   */
  async clearConversionRelayPending(listId: string, leadId: string, conversionKind: string): Promise<void> {
    if (!conversionKind) return;
    try {
      await dynamodb
        .update({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          Key: { listId, leadId },
          UpdateExpression: 'DELETE metaConversionPending :kinds',
          ExpressionAttributeValues: { ':kinds': dynamodb.createSet([conversionKind]) },
        })
        .promise();
    } catch (error: any) {
      if (error?.code === 'ValidationException') {
        try {
          const current = await dynamodb
            .get({ TableName: `${TABLE_PREFIX}AW-Leads`, Key: { listId, leadId } })
            .promise();
          const survivors = parsePendingKinds((current.Item as any)?.metaConversionPending)
            .filter((kind) => kind !== conversionKind);
          await dynamodb
            .update({
              TableName: `${TABLE_PREFIX}AW-Leads`,
              Key: { listId, leadId },
              UpdateExpression: survivors.length > 0
                ? 'SET metaConversionPending = :survivors'
                : 'REMOVE metaConversionPending',
              ...(survivors.length > 0
                ? { ExpressionAttributeValues: { ':survivors': dynamodb.createSet(survivors) } }
                : {}),
            })
            .promise();
          return;
        } catch (retryError: any) {
          console.error(
            `[CRM] clearConversionRelayPending recovery failed for lead ${leadId}: ${retryError?.message}`,
          );
          return;
        }
      }
      console.error(
        `[CRM] clearConversionRelayPending failed for lead ${leadId} (${conversionKind}): ${error?.message}`,
      );
    }
  },

  async appendMetaConversionSent(
    listId: string,
    leadId: string,
    eventName: string,
    /** Which Meta pixel this conversion was actually sent to (ENG-926 §F). Without it the
     *  divergence check compares every logged send against whichever pixel resolves today,
     *  so a customer who connects a second ad account has their history compared against a
     *  pixel it never went to. Optional because rows written before this existed have none. */
    pixelId?: string,
  ): Promise<void> {
    // Built once and shared by both write paths below. `pixel` is omitted entirely when
    // unknown — DynamoDB rejects an undefined value inside a map, and absent is also
    // exactly what a pre-existing row looks like.
    const logEntry: Record<string, string> = { kind: eventName, at: new Date().toISOString() };
    if (pixelId) logEntry.pixel = pixelId;
    try {
      await dynamodb
        .update({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          Key: { listId, leadId },
          // Deliberately does NOT touch updatedAt, for two independent reasons.
          //
          // Correctness: updatedAt is the range key on the three sparse cross-tenant lookup
          // GSIs, so writing it forces DynamoDB to re-project the row — and a legacy row
          // carrying email/linkedin/nameCompanyKey as "" then fails with ValidationException
          // (the exact hazard updateLead carries self-heal logic for, which this leaner
          // write does not have).
          //
          // Behaviour: this is internal bookkeeping, not a user edit. Bumping updatedAt
          // would reorder the customer's CRM list under an updatedAt sort and mark leads as
          // recently-touched because a Meta event fired, which is not something they did.
          // Clear ONLY the kind just sent, in the SAME write that records it. Removing the
          // whole marker wiped an unrelated owed conversion — a successful `won` erased an
          // outstanding `qualified` that had never been sent (Greptile on #2412). DELETE on
          // a set removes just that member, and drops the attribute when it empties.
          //
          // The timestamped log (ENG-926 §F) rides the SAME write, so a recorded send and
          // its timestamp can never disagree. `metaConversionsSent` carries no time, which
          // makes "how many conversions did we relay last Tuesday" unanswerable — the
          // exact number §F's divergence check compares against Meta's own count.
          // An append-only list, not a map keyed by kind: DynamoDB rejects overlapping
          // document paths, so `SET #x = if_not_exists(#x, :empty)` cannot be combined
          // with `SET #x.#kind = :ts`, and the alternatives are a read-modify-write (racy —
          // the defect Greptile filed twice on #2412) or a second round trip. Fire-once
          // bounds this at one entry per kind per lead.
          UpdateExpression:
            'SET #m = list_append(if_not_exists(#m, :empty), :new), ' +
            '#log = list_append(if_not_exists(#log, :empty), :logEntry) ' +
            'DELETE metaConversionPending :kinds',
          ConditionExpression: 'attribute_not_exists(#m) OR NOT contains(#m, :event)',
          ExpressionAttributeNames: { '#m': 'metaConversionsSent', '#log': 'metaConversionsSentLog' },
          ExpressionAttributeValues: {
            ':empty': [],
            ':new': [eventName],
            ':event': eventName,
            ':logEntry': [logEntry],
            ':kinds': dynamodb.createSet([eventName]),
          },
        })
        .promise();
    } catch (error: any) {
      // The guard firing means this event is already recorded — the desired end state, not
      // a failure. Anything else is worth surfacing, but never worth throwing into a relay
      // whose Meta send has already succeeded.
      if (error?.code === 'ConditionalCheckFailedException') return;

      // Same set-vs-scalar hazard as markConversionRelayPending: a lead still carrying the
      // scalar shape makes the DELETE clause reject the ENTIRE update, so the send would go
      // unrecorded and reconciliation would dispatch it again and again. Retry recording the
      // send while clearing the bad-shaped marker with REMOVE, which works on any type
      // (Greptile P1 on #2412).
      if (error?.code === 'ValidationException') {
        try {
          // Read first. A blanket REMOVE would drop the WHOLE attribute, so a lead owing a
          // `qualified` would lose it the moment an unrelated `won` succeeded — erasing a
          // conversion that had never been sent (Greptile P1 on #2412). Only the kind just
          // sent may go; anything else owed is rewritten in the correct set shape, which
          // also repairs the row for every future write.
          const current = await dynamodb
            .get({ TableName: `${TABLE_PREFIX}AW-Leads`, Key: { listId, leadId } })
            .promise();
          const survivors = parsePendingKinds((current.Item as any)?.metaConversionPending)
            .filter((kind) => kind !== eventName);

          await dynamodb
            .update({
              TableName: `${TABLE_PREFIX}AW-Leads`,
              Key: { listId, leadId },
              // The §F log is written here too. A row that needed self-healing is exactly
              // the one whose accounting is already suspect, so it is the last place to
              // silently drop its history.
              UpdateExpression: survivors.length > 0
                ? 'SET #m = list_append(if_not_exists(#m, :empty), :new), ' +
                  '#log = list_append(if_not_exists(#log, :empty), :logEntry), ' +
                  'metaConversionPending = :survivors'
                : 'SET #m = list_append(if_not_exists(#m, :empty), :new), ' +
                  '#log = list_append(if_not_exists(#log, :empty), :logEntry) ' +
                  'REMOVE metaConversionPending',
              ConditionExpression: 'attribute_not_exists(#m) OR NOT contains(#m, :event)',
              ExpressionAttributeNames: { '#m': 'metaConversionsSent', '#log': 'metaConversionsSentLog' },
              ExpressionAttributeValues: {
                ':empty': [],
                ':new': [eventName],
                ':event': eventName,
                ':logEntry': [logEntry],
                ...(survivors.length > 0 ? { ':survivors': dynamodb.createSet(survivors) } : {}),
              },
            })
            .promise();
          return;
        } catch (retryError: any) {
          if (retryError?.code === 'ConditionalCheckFailedException') return;
          console.error(
            `[CRM] appendMetaConversionSent recovery failed for lead ${leadId} (${eventName}): ${retryError?.message}`,
          );
          return;
        }
      }

      console.error(
        `[CRM] appendMetaConversionSent failed for lead ${leadId} (${eventName}): ${error?.message}`,
      );
    }
  },

  /**
   * Cross-tenant lookup by email — backs CRM-history Tier 0. Queries the
   * EmailLookupIndex GSI globally (no userId filter) so a sibling lead
   * enriched on ANY user's list is returned. Sort key `updatedAt` means
   * `ScanIndexForward: false` gives the freshest match first.
   */
  async findLeadsByEmail(email: string) {
    const value = (email ?? '').trim().toLowerCase();
    if (!value) return [];
    try {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'EmailLookupIndex',
        KeyConditionExpression: 'email = :email',
        ExpressionAttributeValues: { ':email': value },
        ScanIndexForward: false,
        Limit: 10,
      }).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, 'findLeadsByEmail');
      throw error;
    }
  },

  /**
   * Every lead with this address across all lists (ENG-673, Smartlead events), all pages, newest first. `findLeadsByEmail` stops at 10 rows,
   * which is right for "the freshest match" but would miss a pushed contact who is in more than 10 lists. Capped so one address can never turn
   * into an unbounded read. Same cross-tenant index: the caller must prove ownership of every row it acts on.
   */
  async findAllLeadsByEmail(email: string, maxItems = 200, keep?: (lead: any, page: any[]) => boolean | Promise<boolean>, opts: { quietCap?: boolean } = {}) {
    const value = (email ?? '').trim().toLowerCase();
    if (!value) return [];
    try {
      const items: any[] = [];
      let pages = 0;
      const KEEP_MAX_PAGES = 50; // with `keep`, rows that are left out do not count towards maxItems, so the reading itself is bounded
      let startKey: any = undefined;
      do {
        const result: any = await dynamodb.query({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          IndexName: 'EmailLookupIndex',
          KeyConditionExpression: 'email = :email',
          ExpressionAttributeValues: { ':email': value },
          ScanIndexForward: false,
          ...(startKey ? { ExclusiveStartKey: startKey } : {}),
        }).promise();
        if (keep) { const page = result.Items || []; for (const item of page) if (await keep(item, page)) items.push(item); }
        else items.push(...(result.Items || []));
        startKey = result.LastEvaluatedKey;
        if (keep && startKey && ++pages >= KEEP_MAX_PAGES) throw new Error('too many contacts share this address');
      } while (startKey && items.length < maxItems);
      // quietCap: a caller that asks for the first match only (maxItems 1) reaches the cap on every success; for it the warning is noise.
      if (items.length >= maxItems && !opts.quietCap) console.warn(`[crmDb.findAllLeadsByEmail] hit the ${maxItems}-row cap for one address: a matching lead may be missing from the result`);
      return items.slice(0, maxItems);
    } catch (error) {
      handleDynamoDbError(error, 'findAllLeadsByEmail');
      throw error;
    }
  },

  async findLeadsByLinkedin(linkedin: string) {
    const value = (linkedin ?? '').trim();
    if (!value) return [];
    try {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'LinkedinLookupIndex',
        KeyConditionExpression: 'linkedin = :linkedin',
        ExpressionAttributeValues: { ':linkedin': value },
        ScanIndexForward: false,
        Limit: 10,
      }).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, 'findLeadsByLinkedin');
      throw error;
    }
  },

  /**
   * ENG-3401: lead rows whose stored linkedin is exactly this value, walked through LinkedinLookupIndex in pages of `pageSize` rows with a read budget of
   * `maxRows` rows. `attributes`, when given, trims what each row returns (it does not lower the read cost: a query is charged by the index items it reads).
   * `complete` is false only when more rows exist past the budget: after `maxRows` rows one probe of a single row tells "exactly the budget" from "more".
   */
  async findLeadsByLinkedinPaged(
    linkedin: string,
    opts: { pageSize?: number; maxRows?: number; attributes?: string[] } = {},
  ): Promise<{ items: any[]; complete: boolean }> {
    const value = (linkedin ?? '').trim();
    if (!value) return { items: [], complete: true };
    const pageSize = opts.pageSize ?? 100;
    const maxRows = opts.maxRows ?? 2000;
    const names = opts.attributes?.length ? Object.fromEntries(opts.attributes.map((a, i) => [`#p${i}`, a])) : undefined;
    try {
      const items: any[] = [];
      let startKey: any = undefined;
      do {
        const probe = items.length >= maxRows;
        const result: any = await dynamodb.query({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          IndexName: 'LinkedinLookupIndex',
          KeyConditionExpression: '#lk = :linkedin',
          ExpressionAttributeValues: { ':linkedin': value },
          ExpressionAttributeNames: { '#lk': 'linkedin', ...(names ?? {}) },
          ...(names ? { ProjectionExpression: Object.keys(names).join(', ') } : {}),
          ScanIndexForward: false,
          Limit: probe ? 1 : Math.min(pageSize, maxRows - items.length),
          ...(startKey ? { ExclusiveStartKey: startKey } : {}),
        }).promise();
        const rows: any[] = result.Items || [];
        if (probe) return rows.length > 0 || result.LastEvaluatedKey ? { items, complete: false } : { items, complete: true };
        items.push(...rows);
        startKey = result.LastEvaluatedKey;
      } while (startKey);
      return { items, complete: true };
    } catch (error) {
      handleDynamoDbError(error, 'findLeadsByLinkedinPaged');
      throw error;
    }
  },

  /**
   * ENG-3401: the owner (`userId`) of each of these lead lists, read with BatchGetItem (at most 100 keys a call, only listId and userId), keys left unprocessed
   * retried (LIST_OWNER_TRIES tries in all, with a doubling wait). A list that does not exist maps to undefined. Throws when a read fails or keys stay unprocessed.
   */
  async getLeadListOwners(listIds: string[]): Promise<Map<string, string | undefined>> {
    const ids = [...new Set(listIds.filter((l) => typeof l === 'string' && l !== ''))];
    const owners = new Map<string, string | undefined>(ids.map((l) => [l, undefined]));
    const table = `${TABLE_PREFIX}AW-LeadLists`;
    try {
      for (let i = 0; i < ids.length; i += 100) {
        let keys: Array<{ listId: string }> = ids.slice(i, i + 100).map((listId) => ({ listId }));
        for (let attempt = 0; keys.length > 0; attempt++) {
          // Six tries; waits of 50, 100, 200, 400 and 800 ms between them (about 1.55 s in all), then it throws.
          if (attempt >= LIST_OWNER_TRIES) throw new Error('Some lead list owners could not be read');
          if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** (attempt - 1)));
          const result: any = await dynamodb.batchGet({
            RequestItems: { [table]: { Keys: keys, ProjectionExpression: 'listId, #u', ExpressionAttributeNames: { '#u': 'userId' } } },
          }).promise();
          for (const item of result.Responses?.[table] ?? []) owners.set(item.listId, typeof item.userId === 'string' && item.userId ? item.userId : undefined);
          keys = result.UnprocessedKeys?.[table]?.Keys ?? [];
        }
      }
      return owners;
    } catch (error) {
      handleDynamoDbError(error, 'getLeadListOwners');
      throw error;
    }
  },

  /**
   * Find the lead in ONE list whose linkedin matches, via LinkedinLookupIndex.
   *
   * findLeadsByLinkedin caps at 10 items across ALL tenants, so a profile that
   * exists as a lead in more than 10 lists can page past the caller's list and be
   * reported absent — which makes a caller create a duplicate lead in a list that
   * already has that person (ENG-787). Filtering server-side on listId and paging
   * until the match is found removes that ceiling.
   *
   * Returns the freshest matching lead, or null.
   */
  async findLeadByLinkedinInList(listId: string, linkedin: string) {
    const value = (linkedin ?? '').trim();
    if (!value || !listId) return null;
    // Bounded so a pathological fan-out can never spin: 20 pages of a
    // single-partition GSI query is far beyond any real profile's reuse.
    const MAX_PAGES = 20;
    try {
      let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
      let pages = 0;
      do {
        const result = await dynamodb.query({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          IndexName: 'LinkedinLookupIndex',
          KeyConditionExpression: 'linkedin = :linkedin',
          FilterExpression: 'listId = :listId',
          ExpressionAttributeValues: { ':linkedin': value, ':listId': listId },
          ScanIndexForward: false,
          // Bound the read units consumed per request. The filter is applied AFTER
          // Limit, so this caps work per call without capping the search — the
          // pagination below still walks the whole partition when it has to.
          Limit: 100,
          ExclusiveStartKey: lastEvaluatedKey,
        }).promise();
        const hit = (result.Items || [])[0];
        if (hit) return hit;
        lastEvaluatedKey = result.LastEvaluatedKey;
        pages++;
      } while (lastEvaluatedKey && pages < MAX_PAGES);
      return null;
    } catch (error) {
      handleDynamoDbError(error, 'findLeadByLinkedinInList');
      throw error;
    }
  },

  async findLeadsByNameCompany(firstName: string, lastName: string, company: string) {
    const key = computeNameCompanyKey(firstName, lastName, company);
    if (!key) return [];
    try {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'NameCompanyLookupIndex',
        KeyConditionExpression: 'nameCompanyKey = :nameCompanyKey',
        ExpressionAttributeValues: { ':nameCompanyKey': key },
        ScanIndexForward: false,
        Limit: 10,
      }).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, 'findLeadsByNameCompany');
      throw error;
    }
  },

  async batchGetLeads(listId: string, leadIds: string[]) {
    if (leadIds.length === 0) return [];

    // DynamoDB BatchGetItem caps at 100 keys per call; matching approvalDb's
    // conservative 25 keeps payloads small and leaves headroom for retries.
    const BATCH_SIZE = 25;
    const results: any[] = [];
    const tableName = `${TABLE_PREFIX}AW-Leads`;

    for (let i = 0; i < leadIds.length; i += BATCH_SIZE) {
      const batch = leadIds.slice(i, i + BATCH_SIZE);
      const params = {
        RequestItems: {
          [tableName]: {
            Keys: batch.map(leadId => ({ listId, leadId })),
          },
        },
      };

      try {
        const result = await dynamodb.batchGet(params).promise();
        const batchItems = (result.Responses?.[tableName] as any[]) || [];
        results.push(...batchItems);
      } catch (error) {
        handleDynamoDbError(error, "batchGetLeads");
        throw error;
      }
    }

    return results;
  },

  /**
   * ENG-2123: ids of the email-less form captures in a list that share a phoneKey, via PhoneKeyIndex
   * (HASH listId, RANGE phoneKey, KEYS_ONLY, eventually consistent - callers re-read and VALIDATE each
   * row). Returns `available:false` instead of throwing when the index does not exist yet or the role may
   * not query it, remembered for 10 minutes so a missing index costs one warning, not one per capture.
   * Any other error propagates: a bad expression must not silently disable dedupe forever.
   */
  async getLeadIdsByPhoneKey(listId: string, phoneKey: string): Promise<{ available: boolean; leadIds: string[]; capped: boolean }> {
    if (Date.now() < phoneIndexUnavailableUntil) return { available: false, leadIds: [], capped: false };
    try {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'PhoneKeyIndex',
        KeyConditionExpression: 'listId = :l AND phoneKey = :k',
        ExpressionAttributeValues: { ':l': listId, ':k': phoneKey },
        Limit: PHONE_FANOUT_CAP + 1,
      }).promise();
      const ids = (result.Items || []).map((i: any) => String(i.leadId));
      return { available: true, leadIds: ids, capped: ids.length > PHONE_FANOUT_CAP };
    } catch (error: any) {
      const missingIndex = error?.code === 'ValidationException' && /specified index|backfilling/i.test(String(error?.message));
      if (missingIndex || error?.code === 'AccessDeniedException') {
        phoneIndexUnavailableUntil = Date.now() + 10 * 60 * 1000;
        console.warn(`[phone-dedupe] PhoneKeyIndex unavailable (${error.code}); phone lookup disabled for 10 minutes.`);
        return { available: false, leadIds: [], capped: false };
      }
      throw error;
    }
  },

  async getLeadByEmail(listId: string, email: string) {
    try {
      // Use email-index GSI to query by listId and email
      const params = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        IndexName: 'email-index',
        KeyConditionExpression: 'listId = :listId AND email = :email',
        ExpressionAttributeValues: {
          ':listId': listId,
          ':email': email.toLowerCase().trim(),
        },
      };

      const result = await dynamodb.query(params).promise();
      return result.Items && result.Items.length > 0 ? result.Items[0] : null;
    } catch (error) {
      handleDynamoDbError(error, "getLeadByEmail");
      throw error;
    }
  },

  async getLeadByHubSpotContactId(listId: string, contactId: string) {
    try {
      // PAGINATED, deliberately. There is no index on syncMetadata.hubspot_contact_id, so
      // this is a partition Query with a FilterExpression — DynamoDB applies the filter
      // AFTER reading, and caps each page at 1MB regardless. A single query therefore only
      // searches the first ~1MB of the list: on any list bigger than that the match can sit
      // on a later page and the caller gets null. For the reverse-sync callers that false
      // negative is the whole bug they are trying to avoid — they would create a duplicate
      // lead carrying a hubspot_contact_id that already exists on another row.
      // BOUNDED, mirroring getLeadByAttioRecordId below. Unbounded, a MISS walks the whole
      // list — and this now sits on the `||` fallback of every HubSpot webhook whose email
      // lookup missed, which is the common case, once per linked list. A bulk import into a
      // customer's HubSpot fires thousands of those.
      const MAX_PAGES = 20;
      let lastEvaluatedKey: any = undefined;
      let pages = 0;
      do {
        const params: any = {
          TableName: `${TABLE_PREFIX}AW-Leads`,
          KeyConditionExpression: 'listId = :listId',
          FilterExpression: 'syncMetadata.hubspot_contact_id = :contactId',
          ExpressionAttributeValues: {
            ':listId': listId,
            ':contactId': contactId,
          },
          ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
        };
        const result = await dynamodb.query(params).promise();
        if (result.Items?.length) return result.Items[0];
        lastEvaluatedKey = result.LastEvaluatedKey;
        pages++;
      } while (lastEvaluatedKey && pages < MAX_PAGES);
      if (lastEvaluatedKey) {
        // THROW, do not return null. A caller cannot tell "no such lead" from "I stopped
        // looking" if both are null — and it acts on null by CREATING the lead, which mints
        // the duplicate carrying an already-used hubspot_contact_id that this lookup exists
        // to prevent. On a list big enough to need >20 filtered pages that is the likely
        // outcome, not the unlikely one.
        const err: any = new Error(
          `getLeadByHubSpotContactId exhausted ${MAX_PAGES} pages in list ${listId} looking for ` +
          `contact ${contactId} — cannot prove the lead is absent.`,
        );
        err.lookupExhausted = true;
        console.warn(`[crmDb] ${err.message}`);
        throw err;
      }
      return null;
    } catch (error) {
      handleDynamoDbError(error, "getLeadByHubSpotContactId");
      throw error;
    }
  },

  async getLeadByAttioRecordId(listId: string, recordId: string) {
    // DynamoDB applies FilterExpression after the page read, not before, so a
    // single query only sees the first ~1MB page — a match on a later page
    // would be reported absent. Mirrors findLeadByLinkedinInList's bounded
    // pagination for the same reason.
    const MAX_PAGES = 20;
    try {
      let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
      let pages = 0;
      do {
        const result = await dynamodb.query({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          KeyConditionExpression: 'listId = :listId',
          FilterExpression: 'syncMetadata.attio_record_id = :recordId',
          ExpressionAttributeValues: { ':listId': listId, ':recordId': recordId },
          ExclusiveStartKey: lastEvaluatedKey,
        }).promise();
        const hit = result.Items?.[0];
        if (hit) return hit;
        lastEvaluatedKey = result.LastEvaluatedKey;
        pages++;
      } while (lastEvaluatedKey && pages < MAX_PAGES);
      return null;
    } catch (error) {
      handleDynamoDbError(error, "getLeadByAttioRecordId");
      throw error;
    }
  },

  async getLeadByAttioListEntryId(listId: string, entryId: string) {
    const MAX_PAGES = 20;
    try {
      let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
      let pages = 0;
      do {
        const result = await dynamodb.query({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          KeyConditionExpression: 'listId = :listId',
          FilterExpression: 'syncMetadata.attio_list_entry_id = :entryId',
          ExpressionAttributeValues: { ':listId': listId, ':entryId': entryId },
          ExclusiveStartKey: lastEvaluatedKey,
        }).promise();
        const hit = result.Items?.[0];
        if (hit) return hit;
        lastEvaluatedKey = result.LastEvaluatedKey;
        pages++;
      } while (lastEvaluatedKey && pages < MAX_PAGES);
      return null;
    } catch (error) {
      handleDynamoDbError(error, "getLeadByAttioListEntryId");
      throw error;
    }
  },

  async updateLead(listId: string, leadId: string, updates: {
    email?: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
    company?: string;
    /** Top-level AW-Leads attribute (LeadRecord.website) — see createLead's
     *  matching field for why this was missing. */
    website?: string;
    title?: string;
    notes?: string;
    linkedin?: string;
    companyLinkedin?: string;
    customFields?: Record<string, any>;
    /**
     * ENG-2320, opt-in. Treat `customFields` as a PATCH instead of the whole map: each key is
     * written with its own document-path SET (`customFields.#k = :v`), so keys this call does
     * not carry are never touched and two concurrent writers cannot overwrite each other's keys
     * (the default full-map `SET customFields = :customFields` loses every key but the last
     * writer's). The caller passes only the keys it means to write.
     *
     * Also switches the list `fieldNames` sync from read-modify-write-the-whole-array to an
     * atomic append of the truly-new names (`mergeFieldNames`), for the same reason. Every
     * other updateLead behaviour (GSI self-heal, nameCompanyKey, domain, status relay, ...) is
     * unchanged. Omitted/false => byte-identical to before for every existing caller.
     */
    customFieldsKeyMerge?: boolean;
    selectedSenderId?: string | null;
    emailDraftFormat?: 'text' | 'html';
    emailDraft?: {
      subject: string;
      htmlContent?: string;
      textContent?: string;
      createdAt: string;
      updatedAt: string;
      sessionId?: string;
    } | null;
    messageDraft?: {
      content: string;
      createdAt: string;
      updatedAt: string;
      sessionId?: string;
    } | null;
    icpMatch?: {
      isMatch: boolean;
      score: number;
      reason: string;
      matchedAt: string;
    } | null;
    lastAutoSendAt?: string | null;
    status?: string | null;
    dealValue?: number | null;
    dealCurrency?: string;
    unsubscribedFromGroupEmail?: boolean;
    unsubscribedFromGroupEmailAt?: string;
    contactStatus?: 'active' | 'do-not-contact' | 'unsubscribed' | null;
    contactStatusReason?: 'opted-out' | 'bounced' | 'complained' | 'requested-removal' | 'admin-flagged' | 'compliance' | 'other' | null;
    contactStatusNote?: string | null;
    contactStatusUpdatedAt?: string;
    contactStatusUpdatedBy?: string;
    accountOwnerUserId?: string | null;
    pocEmails?: string[] | null;
    syncMetadata?: Record<string, any>;
    /**
     * Lead UTM attribution (mirrors the User schema, see utils/leadSchema.ts).
     * firstTouch is immutable once stamped; lastTouch is refreshed on any repeat
     * touch (e.g. the public webhook merge path). utmSource / utmMedium are
     * denormalized from firstTouch for cheap channel-attribution filter queries.
     */
    firstTouch?: AttributionTouch;
    lastTouch?: AttributionTouch;
    utmSource?: string;
    utmMedium?: string;
    /** Explicit override for the denormalized click IDs; derived from firstTouch when omitted. */
    clickIds?: Record<string, string>;
    /**
     * ENG-926 §B — Meta Event Match Quality signals, captured once and kept so a conversion
     * relayed weeks later still carries them.
     *
     * `metaFbp` was previously accepted by createLead ONLY. A lead that first arrived without
     * an fbp and later submitted with one never received it — the silent-drop failure this
     * function's own comment describes. Present here so the webhook merge path can backfill it.
     */
    metaFbp?: string;
    /** Client IP at capture. Meta `client_ip_address`; among the strongest match signals. */
    clientIp?: string;
    /** Client user-agent at capture. Meta `client_user_agent`; paired with clientIp. */
    clientUserAgent?: string;
    /** Enrichment metadata sidecar — keyed by field name (custom or standard). See utils/enrichedFieldValue.ts. */
    enrichmentMetadata?: Record<string, any>;
    /** ISO timestamp set when a LinkedIn connection invite is manually sent from the CRM. */
    linkedInInviteSentAt?: string | null;
    /** ISO timestamp set when this account accepted an INBOUND LinkedIn invite from this lead — distinct from linkedInInviteSentAt (an outbound send), since the two are opposite real-world events. */
    linkedInInviteAcceptedAt?: string | null;
    /** ENG-1026: pre-send identity cross-check stamp (ISO date + verified canonical URL). */
    linkedinIdentityVerifiedAt?: string | null;
    linkedinIdentityVerifiedUrl?: string | null;
    /** CRM-internal bookkeeping (findReason, freshUntil, scheduledRunAt,
     *  icpSource). Sidecar map distinct from customFields so it does NOT
     *  leak into CSV exports, email-template variables, or the
     *  lead-filter UI as a user-authored column. Pass `null` to clear. */
    system?: Record<string, any> | null;
    /** Skip the per-call fieldNames update on AW-LeadLists. Use when the caller
     *  will do a single consolidated updateFieldNames after bulk writes (avoids
     *  read-modify-write races under parallel workers). */
    skipFieldNamesUpdate?: boolean;
    /** ENG-926 §C: suppress the CRM → Meta conversion relay for this write. The relay's
     *  own bookkeeping no longer goes through updateLead (see appendMetaConversionSent),
     *  so this exists for bulk/backfill paths that move status across many historical
     *  leads at once — those are not live conversions and must not fan out thousands of
     *  Purchase events. No such path exists today; this is the seam for the first one. */
    suppressConversionRelay?: boolean;
  }) {
    try {
      const setExpressions: string[] = [];
      const removeExpressions: string[] = [];
      const expressionAttributeValues: any = {};
      const expressionAttributeNames: Record<string, string> = {};

      // Read the existing row once up-front. Used for two purposes:
      //   1. Self-heal legacy empty-string GSI key attributes (see below).
      //   2. Merge values for the nameCompanyKey recompute block further down,
      //      so we don't do a second getLeadById call.
      // Empty-string HASH keys are invalid on the three sparse cross-tenant
      // lookup GSIs (EmailLookupIndex, LinkedinLookupIndex,
      // NameCompanyLookupIndex). Any updateLead call SETs updatedAt (the
      // range key on all three), which forces DDB to re-project the GSI
      // entry; if the row carries email/linkedin/nameCompanyKey as "" from
      // before the sparse-index guards landed, the update fails with
      // ValidationException. Queue a REMOVE for each offending attribute
      // here so the same UpdateExpression cleans the row in-place.
      const existingLeadForGuard: any = await this.getLeadById(listId, leadId);

      // ENG-3401: the email validation result is the validator's alone (setLeadEmailValidation), so no caller of updateLead can write it (a public form, a
      // webhook, an import merge, the API), erase it (a full customFields map that leaves it out), or let it outlive the address it checked.
      if (existingLeadForGuard) {
        const storedCf = existingLeadForGuard.customFields;
        const stored = storedCf && typeof storedCf === 'object' ? storedCf.email_validation : undefined;
        if (updates.customFields !== undefined) {
          // A null or non-object map is coerced the way every other write coerces it, so it cannot erase the result either.
          let cf = withStoredEmailValidation(sanitizeCustomFields(updates.customFields, { source: 'db.updateLead', listId, leadId }), storedCf) as Record<string, any>;
          if (stored !== undefined && !updates.customFieldsKeyMerge && !('email_validation' in cf)) cf = { ...cf, email_validation: stored };
          updates = { ...updates, customFields: cf };
        }
        const bound = updates.email !== undefined ? validationBoundToOldAddress(existingLeadForGuard, updates.email) : undefined;
        if (bound) {
          // The address is being changed: the result was for the old one. Say so in the result itself (a result that names an address is not read for another).
          updates = updates.customFields
            ? { ...updates, customFields: { ...updates.customFields, email_validation: bound } }
            : { ...updates, customFields: { email_validation: bound }, customFieldsKeyMerge: true };
        }
      } else if (updates.customFields !== undefined) {
        // updateLead is also an upsert: a row that does not exist yet can not be given a result either.
        updates = { ...updates, customFields: withStoredEmailValidation(sanitizeCustomFields(updates.customFields, { source: 'db.updateLead', listId, leadId }), undefined) as Record<string, any> };
      }

      // CRM extension: accountOwnerUserId. Supports null => REMOVE.
      if (updates.accountOwnerUserId !== undefined) {
        if (updates.accountOwnerUserId === null || updates.accountOwnerUserId === '') {
          removeExpressions.push('accountOwnerUserId');
        } else {
          setExpressions.push('accountOwnerUserId = :accountOwnerUserId');
          expressionAttributeValues[':accountOwnerUserId'] = String(updates.accountOwnerUserId);
        }
      }

      // CRM extension: pocEmails. Supports null/empty => REMOVE.
      if (updates.pocEmails !== undefined) {
        if (updates.pocEmails === null || updates.pocEmails.length === 0) {
          removeExpressions.push('pocEmails');
        } else {
          setExpressions.push('pocEmails = :pocEmails');
          expressionAttributeValues[':pocEmails'] = updates.pocEmails;
        }
      }

      if (updates.email !== undefined) {
        const emailValue = (updates.email ?? '').trim().toLowerCase();
        if (emailValue) {
          // Only set email if it's not empty (GSI key cannot be empty string)
          setExpressions.push('email = :email');
          expressionAttributeValues[':email'] = emailValue;
          // Derived from email, same as createLead does via buildLeadCrmFields and as
          // setLeadFields now does. This path is the ORDINARY one — a person editing the
          // lead, or any caller using updateLead — and it was left out of the first pass at
          // this fix, which only covered the enrichment write. Caught by live-testing: a
          // phone-only lead given an address came back with domain and lifecycle both null.
          // Skipped when the caller states either explicitly.
          // `domain` is a DynamoDB RESERVED KEYWORD and must go through a name
          // placeholder. Unit tests cannot catch this — they mock dynamodb.update and never
          // validate expression syntax — so the first version of this threw
          // ValidationException against a real table and 500'd every lead update that
          // carried an email. Same trap the `system` attribute is commented about above.
          //
          // The explicit-value arms below exist because these guards used to reference
          // fields updateLead had no handler for: passing `domain` suppressed the
          // derivation AND was silently dropped, so the caller got neither.
          if ((updates as any).domain === undefined) {
            const derivedDomain = extractDomainFromEmail(emailValue);
            if (derivedDomain) {
              expressionAttributeNames['#derivedDomainAttr'] = 'domain';
              setExpressions.push('#derivedDomainAttr = :derivedDomain');
              expressionAttributeValues[':derivedDomain'] = derivedDomain;
            }
          }
          // NO lifecycle stamp here, deliberately. An earlier version wrote
          // `lifecycle = if_not_exists(lifecycle, 'inbox')` alongside the domain
          // derivation. That looked harmless and was not: askCrmService only trusts a
          // live recompute over the stored value when a positive signal justifies it
          // (ENG-2155's gate in deriveScores) — nothing in production otherwise advances
          // the stored value on its own (lifecycleService.applyAndUpdate has no
          // production callers). A lead stamped "inbox" here with no live signal the
          // gate recognizes yet (e.g. an open deal not reflected in a live
          // getDealsByOwner read) would keep answering "inbox" where it should answer
          // "in_deal".
          //
          // The justification for stamping it here was that a missing lifecycle made the
          // row invisible to getLeadsByStatus — which is false; that function reads
          // `status`. Creation still derives lifecycle (buildLeadCrmFields), which is
          // pre-existing behaviour and has no prior value to freeze.
        } else {
          // Remove email attribute if it's being set to empty/null
          removeExpressions.push('email');
        }
      }

      // Explicit domain / lifecycle. Without these, the guards in the email block above
      // suppressed the derived value for a field that was then never written at all.
      if ((updates as any).domain !== undefined) {
        const domainValue = String((updates as any).domain ?? '').trim().toLowerCase();
        if (domainValue) {
          expressionAttributeNames['#domainAttr'] = 'domain';
          setExpressions.push('#domainAttr = :domainAttr');
          expressionAttributeValues[':domainAttr'] = domainValue;
        } else {
          expressionAttributeNames['#domainAttr'] = 'domain';
          removeExpressions.push('#domainAttr');
        }
      }
      if ((updates as any).lifecycle !== undefined) {
        const lifecycleValue = String((updates as any).lifecycle ?? '').trim();
        if (lifecycleValue) {
          // Membership is checked HERE, not only at the route. createLead validates via
          // buildLeadCrmFields and throws; before this handler existed a `lifecycle` key
          // on an update was silently dropped, so nothing had to validate it. Now that it
          // is written, an arbitrary string would become permanent for the lead —
          // askCrmService's deriveScores gate (ENG-2155) only overrides the stored
          // value when a positive live signal justifies it, so a stored junk value can
          // still outrank the live computation forever whenever no such signal fires.
          if (!isValidLeadLifecycle(lifecycleValue)) {
            throw new Error(`Invalid lead lifecycle: ${lifecycleValue}`);
          }
          expressionAttributeNames['#lifecycleAttr'] = 'lifecycle';
          setExpressions.push('#lifecycleAttr = :lifecycleAttr');
          expressionAttributeValues[':lifecycleAttr'] = lifecycleValue;
        } else {
          // Symmetry with `domain` directly above, which REMOVEs on empty. Clearing the
          // attribute is the only way back to the computed value, and the previous
          // version hit no branch at all: neither written nor cleared, silently.
          expressionAttributeNames['#lifecycleAttr'] = 'lifecycle';
          removeExpressions.push('#lifecycleAttr');
        }
      }

      if (updates.firstName !== undefined) {
        if (updates.firstName) {
          setExpressions.push('firstName = :firstName');
          expressionAttributeValues[':firstName'] = updates.firstName;
        } else {
          removeExpressions.push('firstName');
        }
      }

      if (updates.lastName !== undefined) {
        if (updates.lastName) {
          setExpressions.push('lastName = :lastName');
          expressionAttributeValues[':lastName'] = updates.lastName;
        } else {
          removeExpressions.push('lastName');
        }
      }

      if (updates.phone !== undefined) {
        if (updates.phone) {
          setExpressions.push('phone = :phone');
          expressionAttributeValues[':phone'] = updates.phone;
        } else {
          removeExpressions.push('phone');
        }
      }

      if (updates.company !== undefined) {
        if (updates.company) {
          setExpressions.push('company = :company');
          expressionAttributeValues[':company'] = updates.company;
        } else {
          removeExpressions.push('company');
        }
      }

      if (updates.website !== undefined) {
        if (updates.website) {
          setExpressions.push('website = :website');
          expressionAttributeValues[':website'] = updates.website;
        } else {
          removeExpressions.push('website');
        }
      }

      if (updates.title !== undefined) {
        if (updates.title) {
          setExpressions.push('title = :title');
          expressionAttributeValues[':title'] = updates.title;
        } else {
          removeExpressions.push('title');
        }
      }

      if (updates.notes !== undefined) {
        if (updates.notes) {
          setExpressions.push('notes = :notes');
          expressionAttributeValues[':notes'] = updates.notes;
        } else {
          removeExpressions.push('notes');
        }
      }

      if (updates.linkedin !== undefined) {
        // Canonicalize (matching batchCreateLeads / createLead) so the
        // LinkedinLookupIndex GSI stays canonical and dedup reads match
        // regardless of the source's formatting (ENG-787).
        //
        // A non-personal URL normalizes to '' — fall back to the trimmed raw value
        // so the field is only REMOVED when the caller actually sent an empty
        // value. Without this, updating a lead whose linkedin holds a company page
        // would silently delete it.
        const trimmedLinkedin = (updates.linkedin ?? '').trim();
        const canonicalLinkedin = normalizeLinkedInUrl(updates.linkedin);
        const normalizedLinkedin = canonicalLinkedin.includes('/in/') ? canonicalLinkedin : trimmedLinkedin;
        if (normalizedLinkedin) {
          setExpressions.push('linkedin = :linkedin');
          expressionAttributeValues[':linkedin'] = normalizedLinkedin;
        } else {
          // Keep LinkedinLookupIndex sparse — empty/null values must not appear.
          removeExpressions.push('linkedin');
        }
      }

      // Recompute nameCompanyKey when any of firstName/lastName/company is in
      // the update payload. Requires a read-before-write to merge the values
      // we DIDN'T touch (so a partial update doesn't blank-out the key just
      // because not every field was provided). Reuses existingLeadForGuard.
      const nameCompanyTouched =
        updates.firstName !== undefined ||
        updates.lastName !== undefined ||
        updates.company !== undefined;
      if (nameCompanyTouched) {
        const current = existingLeadForGuard as any;
        const mergedFirst = updates.firstName !== undefined ? (updates.firstName ?? '') : (current?.firstName || '');
        const mergedLast = updates.lastName !== undefined ? (updates.lastName ?? '') : (current?.lastName || '');
        const mergedCompany = updates.company !== undefined ? (updates.company ?? '') : (current?.company || '');
        const nck = computeNameCompanyKey(mergedFirst, mergedLast, mergedCompany);
        if (nck) {
          setExpressions.push('nameCompanyKey = :nameCompanyKey');
          expressionAttributeValues[':nameCompanyKey'] = nck;
        } else {
          removeExpressions.push('nameCompanyKey');
        }
      }

      if (updates.companyLinkedin !== undefined) {
        const trimmedCompanyLinkedin = (updates.companyLinkedin ?? '').trim();
        if (trimmedCompanyLinkedin) {
          setExpressions.push('companyLinkedin = :companyLinkedin');
          expressionAttributeValues[':companyLinkedin'] = trimmedCompanyLinkedin;
        } else {
          removeExpressions.push('companyLinkedin');
        }
      }

      // ENG-1026: verified-identity stamp fields
      for (const field of ['linkedinIdentityVerifiedAt', 'linkedinIdentityVerifiedUrl'] as const) {
        if (updates[field] !== undefined) {
          if (updates[field] === null) {
            removeExpressions.push(field);
          } else {
            setExpressions.push(`${field} = :${field}`);
            expressionAttributeValues[`:${field}`] = updates[field];
          }
        }
      }

      if (updates.linkedInInviteSentAt !== undefined) {
        if (updates.linkedInInviteSentAt === null) {
          removeExpressions.push('linkedInInviteSentAt');
        } else {
          setExpressions.push('linkedInInviteSentAt = :linkedInInviteSentAt');
          expressionAttributeValues[':linkedInInviteSentAt'] = updates.linkedInInviteSentAt;
        }
      }

      if (updates.linkedInInviteAcceptedAt !== undefined) {
        if (updates.linkedInInviteAcceptedAt === null) {
          removeExpressions.push('linkedInInviteAcceptedAt');
        } else {
          setExpressions.push('linkedInInviteAcceptedAt = :linkedInInviteAcceptedAt');
          expressionAttributeValues[':linkedInInviteAcceptedAt'] = updates.linkedInInviteAcceptedAt;
        }
      }

      // ENG-2320 (customFieldsKeyMerge): keys beyond the first chunk are written by follow-up
      // UpdateItems after the main one (see below). A hostile/oversized body must not become an
      // over-long UpdateExpression (4KB cap) -> ValidationException -> 500, so the keys are
      // chunked, never truncated: the full-map write this replaces stored all of them.
      const CUSTOM_KEY_CHUNK = 50;
      const customKeyChunks: Array<Array<[string, any]>> = [];
      if (updates.customFields !== undefined) {
        const safeCustomFields = sanitizeCustomFields(
          updates.customFields,
          { source: 'db.updateLead', listId, leadId },
        );
        if (updates.customFieldsKeyMerge) {
          // undefined cannot be marshalled and an empty string cannot be an attribute-name
          // placeholder value (the whole-map write 500'd on one: "Empty attribute name"), so
          // both are dropped, as mergeSessionLeadEvent does. `__proto__` is dropped to keep
          // what the whole-map write did by accident: the SDK marshaller assigns map keys, so
          // that key never reached storage. A placeholder WOULD store it, and the SDK then
          // mis-reads the row back (prototype override + a stray `M` key on customFields).
          const entries = Object.entries(safeCustomFields).filter(([k, v]) => k !== '' && k !== '__proto__' && v !== undefined);
          for (let i = 0; i < entries.length; i += CUSTOM_KEY_CHUNK) customKeyChunks.push(entries.slice(i, i + CUSTOM_KEY_CHUNK));
          if (customKeyChunks.length > 0) {
            // Every key AND value through a generated placeholder: a caller-chosen key can be
            // `domain`/`system`/`name` (reserved words) or hold `.`, `-`, a space. Mocked-
            // DocumentClient tests cannot see that ValidationException; see setLeadFields.
            expressionAttributeNames['#cfMap'] = 'customFields';
            customKeyChunks[0].forEach(([k, v], i) => {
              expressionAttributeNames[`#cfk${i}`] = k;
              expressionAttributeValues[`:cfv${i}`] = v;
              setExpressions.push(`#cfMap.#cfk${i} = :cfv${i}`);
            });
          }
        } else {
          setExpressions.push('customFields = :customFields');
          expressionAttributeValues[':customFields'] = safeCustomFields;
        }
      }

      if (updates.enrichmentMetadata !== undefined) {
        setExpressions.push('enrichmentMetadata = :enrichmentMetadata');
        expressionAttributeValues[':enrichmentMetadata'] = updates.enrichmentMetadata;
      }

      if (updates.system !== undefined) {
        if (updates.system === null) {
          removeExpressions.push('#system');
          expressionAttributeNames['#system'] = 'system';
        } else {
          setExpressions.push('#system = :system');
          expressionAttributeNames['#system'] = 'system';
          expressionAttributeValues[':system'] = updates.system;
        }
      }

      if (updates.selectedSenderId !== undefined) {
        if (updates.selectedSenderId === null) {
          // Remove selectedSenderId attribute
          removeExpressions.push('selectedSenderId');
        } else {
          setExpressions.push('selectedSenderId = :selectedSenderId');
          expressionAttributeValues[':selectedSenderId'] = updates.selectedSenderId;
        }
      }

      if (updates.emailDraftFormat !== undefined) {
        setExpressions.push('emailDraftFormat = :emailDraftFormat');
        expressionAttributeValues[':emailDraftFormat'] = updates.emailDraftFormat;
      }

      if (updates.emailDraft !== undefined) {
        if (updates.emailDraft === null) {
          // Remove emailDraft attribute
          removeExpressions.push('emailDraft');
        } else {
          setExpressions.push('emailDraft = :emailDraft');
          expressionAttributeValues[':emailDraft'] = updates.emailDraft;
        }
      }

      if (updates.messageDraft !== undefined) {
        if (updates.messageDraft === null) {
          // Remove messageDraft attribute
          removeExpressions.push('messageDraft');
        } else {
          setExpressions.push('messageDraft = :messageDraft');
          expressionAttributeValues[':messageDraft'] = updates.messageDraft;
        }
      }

      if (updates.icpMatch !== undefined) {
        if (updates.icpMatch === null) {
          // Remove icpMatch attribute
          removeExpressions.push('icpMatch');
          setExpressions.push('isICP = :isICP');
          expressionAttributeValues[':isICP'] = 0;
        } else {
          setExpressions.push('icpMatch = :icpMatch');
          expressionAttributeValues[':icpMatch'] = updates.icpMatch;
          setExpressions.push('isICP = :isICP');
          expressionAttributeValues[':isICP'] = updates.icpMatch.isMatch === true ? 1 : 0;
        }
      }

      if (updates.lastAutoSendAt !== undefined) {
        if (updates.lastAutoSendAt === null) {
          removeExpressions.push('lastAutoSendAt');
        } else {
          setExpressions.push('lastAutoSendAt = :lastAutoSendAt');
          expressionAttributeValues[':lastAutoSendAt'] = updates.lastAutoSendAt;
        }
      }

      if (updates.status !== undefined) {
        if (updates.status === null) {
          removeExpressions.push('#status');
          expressionAttributeNames['#status'] = 'status';
        } else {
          setExpressions.push('#status = :status');
          expressionAttributeNames['#status'] = 'status';
          expressionAttributeValues[':status'] = updates.status;
        }
      }

      if (updates.dealValue !== undefined) {
        if (updates.dealValue === null) {
          removeExpressions.push('#dealValue');
          expressionAttributeNames['#dealValue'] = 'dealValue';
        } else {
          setExpressions.push('#dealValue = :dealValue');
          expressionAttributeNames['#dealValue'] = 'dealValue';
          expressionAttributeValues[':dealValue'] = updates.dealValue;
        }
      }

      if (updates.dealCurrency !== undefined) {
        setExpressions.push('dealCurrency = :dealCurrency');
        expressionAttributeValues[':dealCurrency'] = updates.dealCurrency;
      }

      if (updates.unsubscribedFromGroupEmail !== undefined) {
        setExpressions.push('unsubscribedFromGroupEmail = :unsubGE');
        expressionAttributeValues[':unsubGE'] = updates.unsubscribedFromGroupEmail;
      }

      if (updates.unsubscribedFromGroupEmailAt !== undefined) {
        setExpressions.push('unsubscribedFromGroupEmailAt = :unsubGEAt');
        expressionAttributeValues[':unsubGEAt'] = updates.unsubscribedFromGroupEmailAt;
      }

      if (updates.contactStatus !== undefined) {
        if (updates.contactStatus === null) {
          removeExpressions.push('contactStatus');
          removeExpressions.push('contactStatusReason');
          removeExpressions.push('contactStatusNote');
          removeExpressions.push('contactStatusUpdatedAt');
          removeExpressions.push('contactStatusUpdatedBy');
        } else {
          setExpressions.push('contactStatus = :contactStatus');
          expressionAttributeValues[':contactStatus'] = updates.contactStatus;
          setExpressions.push('contactStatusUpdatedAt = :csUpdatedAt');
          expressionAttributeValues[':csUpdatedAt'] = updates.contactStatusUpdatedAt || new Date().toISOString();
          if (updates.contactStatusUpdatedBy) {
            setExpressions.push('contactStatusUpdatedBy = :csUpdatedBy');
            expressionAttributeValues[':csUpdatedBy'] = updates.contactStatusUpdatedBy;
          }
        }
      }

      if (updates.contactStatusReason !== undefined) {
        if (updates.contactStatusReason === null) {
          removeExpressions.push('contactStatusReason');
        } else {
          setExpressions.push('contactStatusReason = :csReason');
          expressionAttributeValues[':csReason'] = updates.contactStatusReason;
        }
      }

      if (updates.contactStatusNote !== undefined) {
        if (updates.contactStatusNote === null) {
          removeExpressions.push('contactStatusNote');
        } else {
          setExpressions.push('contactStatusNote = :csNote');
          expressionAttributeValues[':csNote'] = updates.contactStatusNote;
        }
      }

      if (updates.syncMetadata !== undefined) {
        setExpressions.push('syncMetadata = :syncMetadata');
        expressionAttributeValues[':syncMetadata'] = updates.syncMetadata;
      }

      // Lead UTM attribution. firstTouch is immutable once stamped, but the
      // public webhook merge path backfills it when a lead predates attribution
      // and refreshes lastTouch on every repeat touch. utmSource / utmMedium
      // are denormalized strings. Callers enforce the immutability contract
      // (only-if-absent backfill for firstTouch/utm denorm); this layer just
      // persists whatever the caller passes.
      if (updates.firstTouch !== undefined) {
        setExpressions.push('firstTouch = :firstTouch');
        expressionAttributeValues[':firstTouch'] = updates.firstTouch;
      }
      if (updates.lastTouch !== undefined) {
        setExpressions.push('lastTouch = :lastTouch');
        expressionAttributeValues[':lastTouch'] = updates.lastTouch;
      }
      if (updates.utmSource !== undefined) {
        setExpressions.push('utmSource = :utmSource');
        expressionAttributeValues[':utmSource'] = updates.utmSource;
      }
      if (updates.utmMedium !== undefined) {
        setExpressions.push('utmMedium = :utmMedium');
        expressionAttributeValues[':utmMedium'] = updates.utmMedium;
      }
      if (updates.clickIds !== undefined) {
        setExpressions.push('clickIds = :clickIds');
        expressionAttributeValues[':clickIds'] = updates.clickIds;
      }

      // ENG-926 §B: Meta Event Match Quality signals, WRITE-ONCE BY CONSTRUCTION.
      //
      // `if_not_exists` rather than a plain SET, and that is the whole point: a caller
      // read-then-write (routes/webhooks.ts checks the lead before deciding to backfill)
      // is TOCTOU. Two repeat submissions racing while the field is absent both observe
      // the absence and both issue a SET, and the later one replaces the acquisition
      // identity Meta will be asked to match on months later. The condition belongs in the
      // write, where it is atomic, not in a check the caller performs beforehand.
      //
      // Deliberately NOT a ConditionExpression: that guards the whole UpdateExpression, so
      // a lost race would reject the caller's legitimate user-visible edits too. Per-
      // attribute if_not_exists lets the rest of the update land and only this value hold.
      //
      // The consequence, stated plainly: these three attributes cannot be overwritten
      // through updateLead by anyone. That is the intended contract — the value that
      // matters is the one from the touch that ACQUIRED the lead. A deliberate correction
      // needs its own path rather than quietly riding on a lead update.
      //
      // metaFbp is here because it was added to createLead alone, which is precisely the
      // silent-drop this function's comment above warns about; a field the merge path
      // cannot write is a field a repeat-touch lead never gets.
      if (updates.metaFbp !== undefined) {
        setExpressions.push('metaFbp = if_not_exists(metaFbp, :metaFbp)');
        expressionAttributeValues[':metaFbp'] = updates.metaFbp;
      }
      if (updates.clientIp !== undefined) {
        setExpressions.push('clientIp = if_not_exists(clientIp, :clientIp)');
        expressionAttributeValues[':clientIp'] = updates.clientIp;
      }
      if (updates.clientUserAgent !== undefined) {
        setExpressions.push('clientUserAgent = if_not_exists(clientUserAgent, :clientUserAgent)');
        expressionAttributeValues[':clientUserAgent'] = updates.clientUserAgent;
      }

      // Always update updatedAt
      setExpressions.push('updatedAt = :updatedAt');
      expressionAttributeValues[':updatedAt'] = new Date().toISOString();

      // Self-heal legacy empty-string GSI key attributes. Must run AFTER all
      // the field-specific SET/REMOVE blocks above so we can tell whether the
      // caller is already touching the attribute (SET wins; never emit both
      // SET and REMOVE for the same name in one UpdateExpression).
      if (existingLeadForGuard) {
        const gsiKeyFields: Array<'email' | 'linkedin' | 'nameCompanyKey'> = [
          'email',
          'linkedin',
          'nameCompanyKey',
        ];
        const placeholderByField: Record<string, string> = {
          email: ':email',
          linkedin: ':linkedin',
          nameCompanyKey: ':nameCompanyKey',
        };
        for (const field of gsiKeyFields) {
          const current = (existingLeadForGuard as any)[field];
          if (typeof current !== 'string' || current !== '') continue;
          const alreadySet = expressionAttributeValues[placeholderByField[field]] !== undefined;
          const alreadyRemoved = removeExpressions.includes(field);
          if (alreadySet || alreadyRemoved) continue;
          removeExpressions.push(field);
        }
      }

      if (setExpressions.length === 0 && removeExpressions.length === 0) {
        return existingLeadForGuard;
      }

      // Build UpdateExpression with proper SET and REMOVE clauses
      const updateExpressionParts: string[] = [];
      if (setExpressions.length > 0) {
        updateExpressionParts.push(`SET ${setExpressions.join(', ')}`);
      }
      if (removeExpressions.length > 0) {
        updateExpressionParts.push(`REMOVE ${removeExpressions.join(', ')}`);
      }

      const params: any = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: {
          listId,
          leadId,
        },
        UpdateExpression: updateExpressionParts.join(' '),
        ExpressionAttributeValues: Object.keys(expressionAttributeValues).length > 0 ? expressionAttributeValues : undefined,
        ReturnValues: 'ALL_NEW' as const,
      };
      if (Object.keys(expressionAttributeNames).length > 0) {
        params.ExpressionAttributeNames = expressionAttributeNames;
      }

      // A document-path SET fails when the parent map is absent (a row imported without
      // customFields): create the map once and retry. if_not_exists never clobbers a map a
      // concurrent writer just created.
      const updateCustomKeyAware = async (p: any) => {
        try {
          return await dynamodb.update(p).promise();
        } catch (err: any) {
          if (!(updates.customFieldsKeyMerge && err?.code === 'ValidationException' && /document path/i.test(String(err.message)))) throw err;
          await dynamodb.update({
            TableName: p.TableName, Key: p.Key,
            UpdateExpression: 'SET #cfMap = if_not_exists(#cfMap, :emptyMap)',
            ExpressionAttributeNames: { '#cfMap': 'customFields', '#lid': 'leadId' },
            ExpressionAttributeValues: { ':emptyMap': {} },
            ConditionExpression: 'attribute_exists(#lid)',
          }).promise();
          return await dynamodb.update(p).promise();
        }
      };
      const result = await updateCustomKeyAware(params);
      for (const chunk of customKeyChunks.slice(1)) {
        const names: Record<string, string> = { '#cfMap': 'customFields' };
        const values: Record<string, any> = {};
        const sets = chunk.map(([k, v], i) => {
          names[`#cfk${i}`] = k;
          values[`:cfv${i}`] = v;
          return `#cfMap.#cfk${i} = :cfv${i}`;
        });
        await updateCustomKeyAware({
          TableName: params.TableName, Key: params.Key,
          UpdateExpression: `SET ${sets.join(', ')}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        });
      }

      // Extract field names from updates
      const fieldNames: string[] = [];
      const internalFields = ['leadId', 'listId', 'createdAt', 'updatedAt', 'lastInteractionAt', 'syncMetadata', 'enrichmentData', 'enrichmentMetadata', 'scores', 'selectedSenderId', 'customFields', 'customFieldsKeyMerge', 'isICP', 'isEngaged', 'engagements', 'system', 'metaConversionsSent', 'suppressConversionRelay'];

      // Top level fields
      Object.keys(updates).forEach(key => {
        if (!internalFields.includes(key) && (updates as any)[key] !== undefined && (updates as any)[key] !== null && String((updates as any)[key]).trim() !== '') {
          fieldNames.push(key);
        }
      });
      // customFields explicitly. In key-merge mode the caller passes only the keys it writes,
      // while the full-map write this replaces contributed EVERY key of the merged map (so a
      // list whose fieldNames had drifted behind its leads was healed by any merge): add the
      // lead's stored keys back in so the set of names offered to the list is identical.
      if (updates.customFields) {
        const storedCf = updates.customFieldsKeyMerge ? existingLeadForGuard?.customFields : undefined;
        const nameSource: Record<string, any> = {
          ...(storedCf && typeof storedCf === 'object' && !Array.isArray(storedCf) ? storedCf : {}),
          ...updates.customFields,
        };
        Object.keys(nameSource).forEach(key => {
          if (key !== 'email_validation' && nameSource[key] && String(nameSource[key]).trim()) { // the validation result is not a column to display
            fieldNames.push(key);
          }
        });
      }

      // Update field names in list (skip when caller handles consolidated write)
      if (fieldNames.length > 0 && !updates.skipFieldNamesUpdate) {
        const list = await this.getLeadListById(listId);
        const existingFieldNames = (list?.fieldNames as string[]) || [];
        if (updates.customFieldsKeyMerge) {
          // ENG-2320: the read-modify-write below overwrites the whole array, so two concurrent
          // merges lose each other's names. Append only the truly-new ones atomically instead
          // (getLeadListById dedupes + sorts on read, so storage order is not observable).
          // Still ONE write to the list per merge, as before, so its updatedAt moves exactly as
          // it did: an unchanged name set just bumps updatedAt.
          const known = new Set(existingFieldNames);
          const trulyNew = Array.from(new Set(fieldNames)).filter((n) => !known.has(n));
          if (trulyNew.length > 0) {
            await this.mergeFieldNames(listId, trulyNew);
          } else {
            await dynamodb.update({
              TableName: `${TABLE_PREFIX}AW-LeadLists`,
              Key: { listId },
              UpdateExpression: 'SET updatedAt = :updatedAt',
              ExpressionAttributeValues: { ':updatedAt': new Date().toISOString() },
            }).promise();
          }
        } else {
          const allFieldNames = [...existingFieldNames, ...fieldNames];
          await this.updateFieldNames(listId, allFieldNames);
        }
      }

      // ENG-926 §C: relay a real status TRANSITION to Meta as a conversion.
      //
      // Hooked here rather than at the ~25 individual updateLead call sites because the
      // case that matters most is a closed-won arriving from an external-CRM sync, not a
      // human clicking a dropdown — a per-route hook would miss exactly that. This is the
      // one chokepoint that already holds both halves of the transition (the pre-read
      // existingLeadForGuard, and ALL_NEW in `result`).
      //
      // Fire-and-forget with a dynamic import: db.ts is a leaf the Meta services import,
      // so a static import would be circular. A relay failure must never affect the lead
      // write that has already succeeded above, so nothing here is awaited or rethrown.
      const previousStatus = existingLeadForGuard?.status ?? null;
      const nextStatus = (result.Attributes as any)?.status ?? null;
      const isRealTransition =
        updates.status !== undefined && !!nextStatus && String(previousStatus ?? '') !== String(nextStatus);
      // A conversion the queue could not accept was recorded on the lead itself
      // (metaConversionPending). Nothing scans for those — a sweep over every lead is §F's
      // job, not something to do on a write path — so they are consumed opportunistically:
      // the next time anything touches this lead, retry it. That costs nothing on the
      // overwhelming majority of updates, where the field is simply absent (Greptile on
      // #2412: a marker nothing consumes is not recovery, it is just a note).
      // Shared with the reconciliation sweep — see utils/metaConversionPending. Two copies
      // of "what shape is this field" is how one reader ends up silently skipping rows the
      // other picks up.
      const owedKinds = parsePendingKinds((result.Attributes as any)?.metaConversionPending);
      if (!updates.suppressConversionRelay && (isRealTransition || owedKinds.length > 0)) {
        void (async () => {
          try {
            const { dispatchLeadStatusConversion } = await import('./metaConversionRelay');
            const list = await this.getLeadListById(listId);
            if (!list?.userId) return;
            // Durable: enqueues before processing, so a Meta failure or a rate-limit pause
            // is retried by the queue poller instead of being lost forever (Greptile P1 on
            // #2412 — the only other trigger is a status CHANGE, and a won deal stays won).
            // Every owed conversion gets its own dispatch, PLUS the transition that just
            // happened. Treating these as alternatives meant a lead that owed a
            // `qualified` and then legitimately won had the owed one silently dropped —
            // the transition won the coin toss and the marker stayed put (Greptile on
            // #2412). Each has its own dedupe key, so they cannot collide.
            const dispatches: Array<string | undefined> = [
              ...owedKinds,
              ...(isRealTransition ? [undefined] : []),
            ];
            for (const kind of dispatches) {
              await dispatchLeadStatusConversion({
                listId,
                userId: list.userId as string,
                lead: result.Attributes as any,
                previousStatus,
                statusConfig: (list as any).statusConfig,
                conversionMapping: (list as any).conversionMapping,
                listType: (list as any).listType,
                // On a retry of an owed conversion the lead's CURRENT status may no longer
                // be the one that earned it, so the recorded kind wins — same reasoning as
                // the queued payload's kind. `undefined` means "use the live transition".
                ...(kind ? { conversionKind: kind as any } : {}),
              });
            }
          } catch (relayError: any) {
            console.error(
              `[CAPI Relay] dispatch failed for lead ${leadId} (list ${listId}): ${relayError?.message}`,
            );
          }
        })();
      }

      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateLead");
      throw error;
    }
  },

  async deleteLead(listId: string, leadId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: {
          listId,
          leadId,
        },
      };

      await dynamodb.delete(params).promise();

      // Decrement lead count
      await this.incrementLeadCount(listId, -1);

      return { success: true };
    } catch (error) {
      handleDynamoDbError(error, "deleteLead");
      throw error;
    }
  },

  /**
   * Guarded hard-delete for the admin session-row cleanup (ENG-2314). Differs from
   * `deleteLead` in the three ways a repair tool needs:
   *  - the delete is conditional (row must exist, and `updatedAt` must still equal
   *    what the plan read), so a row that was modified after the plan is skipped
   *    instead of silently destroyed;
   *  - it returns the row exactly as it was at delete time (ReturnValues ALL_OLD),
   *    which is the restore backup;
   *  - `leadCount` is decremented ONLY when this call actually removed a row. The
   *    unconditional `deleteLead` decrements even when the row was already gone, so
   *    two overlapping cleanups would drive leadCount below the true row count.
   * `deleteLead` itself is unchanged.
   */
  async deleteLeadGuarded(
    listId: string,
    leadId: string,
    expectedUpdatedAt: string | undefined,
  ): Promise<
    | { status: 'deleted'; item: any; leadCountDecremented: boolean; leadCountError?: string }
    | { status: 'not_found' }
    | { status: 'changed' }
  > {
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    // `updatedAt` is not a reserved word but is escaped anyway: every attribute name in
    // an expression goes through a placeholder in this module (see setLeadFields).
    const params: any = {
      TableName: tableName,
      Key: { listId, leadId },
      ReturnValues: 'ALL_OLD',
      ExpressionAttributeNames: { '#u': 'updatedAt' },
      ConditionExpression:
        expectedUpdatedAt === undefined
          ? 'attribute_exists(leadId) AND attribute_not_exists(#u)'
          : 'attribute_exists(leadId) AND #u = :u',
    };
    if (expectedUpdatedAt !== undefined) {
      params.ExpressionAttributeValues = { ':u': expectedUpdatedAt };
    }
    let old: any;
    try {
      const res = await dynamodb.delete(params).promise();
      old = res.Attributes;
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') {
        const current = await this.getLeadById(listId, leadId, { consistentRead: true });
        return current ? { status: 'changed' } : { status: 'not_found' };
      }
      handleDynamoDbError(error, 'deleteLeadGuarded');
      throw error;
    }
    try {
      await this.incrementLeadCount(listId, -1);
      return { status: 'deleted', item: old, leadCountDecremented: true };
    } catch (error: any) {
      // The row is gone and cannot be un-deleted here; surface the drift to the caller
      // (it lands in the per-group result) instead of throwing and losing the backup.
      return {
        status: 'deleted',
        item: old,
        leadCountDecremented: false,
        leadCountError: error?.message ?? String(error),
      };
    }
  },

  async batchCreateLeads(listId: string, leads: Array<{
    email?: string;
    firstName?: string;
    lastName?: string;
    phone?: string;
    company?: string;
    /** Top-level AW-Leads attribute (LeadRecord.website) — see db.createLead's
     *  matching field for why this was missing. */
    website?: string;
    title?: string;
    notes?: string;
    linkedin?: string;
    companyLinkedin?: string;
    customFields?: Record<string, any>;
    status?: string | null;
    dealValue?: number | null;
    dealCurrency?: string;
    syncMetadata?: Record<string, any>;
    /** CRM-internal bookkeeping for the find-leads / scheduled-search /
     *  ICP-sourcing flows (findReason, freshUntil, scheduledRunAt,
     *  icpSource). Sidecar map distinct from customFields so it does NOT
     *  leak into CSV exports, email-template variables, or the
     *  lead-filter UI. */
    system?: Record<string, any>;
  }>, options: {
    origin?: LeadOrigin;
    /**
     * Wall-clock budget for this import (ENG-1133). When it runs out, the
     * importer stops between units of work and leaves the rows it never reached
     * as `unprocessed`, so the caller gets a resumable partial instead of being
     * cut off mid-import by a caller-level timeout with nothing to show for it.
     * Omitted (the default) means no budget — every existing caller is unchanged.
     *
     * At least one unit of work is always attempted, so a resume can never spin
     * without making progress.
     */
    deadlineMs?: number;
    /**
     * Dedupe rows that carry NEITHER an email NOR a LinkedIn URL against the
     * list's existing rows on name+company (ENG-1133).
     *
     * Opt-in, because it is a guess: two genuinely different people with the
     * same name at the same company collapse into one. That trade is right for
     * a file import a user may re-send (the alternative is a duplicate of every
     * email-less row on every retry) and wrong for a sync from a system that
     * has its own stable record ids — HubSpot/Attio contacts must not be merged
     * on a name collision.
     */
    dedupeByNameCompany?: boolean;
  } = {}) {
    // Declared OUTSIDE the try so the catch below can still see what was
    // already classified. Refused placeholders are counted before any write
    // happens, and a later DynamoDB failure must not relabel them as database
    // errors (ENG-1002 follow-up).
    const results = {
      successCount: 0,
      newCount: 0,
      mergedCount: 0,
      errorCount: 0,
      errors: [] as string[],
      // IDs of newly created leads (excludes merged updates). Used by callers
      // that need to act on freshly-imported leads — e.g., the CSV importer
      // queues these for enrich.so email validation when the user opts in.
      // `sourceIndex` is the position in the input `leads` array the record
      // was written from, so callers can join a created leadId back to the
      // row it came from even when the row carries no email (ENG-1002).
      created: [] as Array<{ leadId: string; email?: string; sourceIndex: number }>,
      // Rows refused because they are LinkedIn's anonymized placeholder
      // rather than a person (ENG-1002). Reported, never dropped silently.
      anonymizedSkipped: 0,
      // Rows that matched a lead already in the list and needed no change.
      // They used to fall out of every counter, so an import re-sent after a
      // partial run reported "No leads were processed" even though every row
      // was safely in place (ENG-1133).
      alreadyPresentCount: 0,
      // What happened to each input row, aligned to the input array. Lets a
      // caller resume a truncated import from the rows that never landed
      // rather than replaying the whole file (ENG-1133).
      rowOutcomes: leads.map(() => 'unprocessed' as LeadImportRowOutcome),
      // Set when the existing-lead pre-read ran out of budget before it had
      // read the whole list, so nothing was written (ENG-1133). Distinct from
      // an ordinary partial: those rows are not merely unreached, they are
      // unsafe to attempt until the list can be scanned.
      dedupeIncomplete: false,
    };

    // ENG-1133: the import budget. `unitsDone` keeps the first unit of work
    // unconditional — a budget already spent by the pre-read must still write
    // something, or a resume would come back with the same rows outstanding
    // forever.
    const deadlineAt = options.deadlineMs && options.deadlineMs > 0
      ? Date.now() + options.deadlineMs
      : null;
    let unitsDone = 0;
    const outOfTime = () => deadlineAt !== null && unitsDone > 0 && Date.now() >= deadlineAt;

    try {
      // Get existing leads to check for duplicates by email
      // Note: We need to fetch all existing leads, so we'll paginate through them
      const allExistingLeads: any[] = [];
      let lastKey = undefined;
      // ENG-1133: checking the clock BETWEEN pages is not enough — a single
      // page that stalls holds the await open past the budget and the check
      // below is never reached, so the turn dies with no ledger anyway. Bound
      // each page by whatever budget is left. A rejection still propagates: a
      // query that fails is a real error, and nothing has been written yet.
      const readExistingPage = async (startKey: any) => {
        const read = this.getLeadsByListId(listId, 100, startKey);
        if (deadlineAt === null) return read;
        read.catch(() => undefined); // handled by the race; keeps Node quiet if we bail first
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) return null;
        let timer: NodeJS.Timeout | undefined;
        const expired = new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), remaining);
        });
        try {
          return await Promise.race([read, expired]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      do {
        const result = await readExistingPage(lastKey);
        if (result === null) {
          results.dedupeIncomplete = true;
          break;
        }
        allExistingLeads.push(...result.items);
        lastKey = result.lastEvaluatedKey;
        // ENG-1133: the pre-read is O(list size) and runs before any row is
        // written, so on a very large or throttled list it can burn the whole
        // budget — and then the caller's own timeout kills the turn with no
        // ledger at all, which is the failure this ticket exists to remove.
        // Stop and report instead. Writing on a half-read list is not the
        // alternative: the dedupe maps below would be missing rows and every
        // unmatched row would be inserted a second time.
        if (lastKey && deadlineAt !== null && Date.now() >= deadlineAt) {
          results.dedupeIncomplete = true;
          break;
        }
      } while (lastKey);

      if (results.dedupeIncomplete) {
        results.errors.push(
          `Could not read the existing leads in this list within ${options.deadlineMs}ms, so no rows were imported. `
          + 'Importing without the full list would duplicate rows that are already in it.',
        );
        return results;
      }

      // Build dedup maps keyed by both email AND normalized LinkedIn URL.
      // Same person can appear with no email but a LinkedIn URL (typical for
      // Unipile-sourced leads), or vice versa — both axes must dedup or
      // imports inflate the list with duplicates.
      const existingLeadsByEmail = new Map<string, any>();
      const existingLeadsByLinkedIn = new Map<string, any>();
      // ENG-1133: last-resort identity for rows that carry neither an email nor
      // a LinkedIn URL. Computed from the stored fields rather than read from
      // the persisted `nameCompanyKey` attribute so legacy rows written before
      // that attribute existed still dedupe.
      const existingLeadsByNameCompany = new Map<string, any>();
      allExistingLeads.forEach(lead => {
        if (lead.email && lead.email.trim()) {
          existingLeadsByEmail.set(lead.email.trim().toLowerCase(), lead);
        }
        const liKey = normalizeLinkedInUrl(lead.linkedin);
        if (liKey) existingLeadsByLinkedIn.set(liKey, lead);
        if (options.dedupeByNameCompany) {
          const nameCompanyKey = computeNameCompanyKey(lead.firstName, lead.lastName, lead.company);
          if (nameCompanyKey && !existingLeadsByNameCompany.has(nameCompanyKey)) {
            existingLeadsByNameCompany.set(nameCompanyKey, lead);
          }
        }
      });

      // Separate leads into new leads and leads to update
      const newLeads: typeof leads = [];
      const leadsToUpdate: Array<{ existingLead: any; newData: typeof leads[0]; index: number }> = [];

      // Deduplicate leads within the upload by email AND by normalized LinkedIn URL.
      // The map value carries the row's original index so `results.created` can
      // report which input row each written lead came from (ENG-1002).
      const uniqueLeads = new Map<string, { lead: typeof leads[0]; index: number }>();
      const seenLinkedIn = new Set<string>();
      const seenNameCompany = new Set<string>();
      leads.forEach((lead, index) => {
        // ENG-1002 (follow-up): refuse LinkedIn's anonymized placeholder at the
        // one point every write path converges, so no caller can reintroduce
        // the nameless, un-dedupable rows by routing around the import tool.
        // `return` (not a re-indexed filter) keeps every surviving row's
        // sourceIndex pointing at its ORIGINAL position for callers joining on it.
        if (isLinkedInPlaceholderName(lead)) {
          results.anonymizedSkipped++;
          results.rowOutcomes[index] = 'anonymized_skipped';
          return;
        }
        const emailKey = lead.email?.trim().toLowerCase() || `__no_email_${index + 1}__`;
        const liKey = normalizeLinkedInUrl(lead.linkedin);

        if (lead.email && lead.email.trim()) {
          if (uniqueLeads.has(emailKey)) {
            results.errorCount++;
            results.errors.push(`Row ${index + 1}: Duplicate email "${lead.email}" found in upload data`);
            results.rowOutcomes[index] = 'duplicate_in_request';
            return;
          }

          // Check against existing leads — if exists, mark for update instead of error
          const existingLead = existingLeadsByEmail.get(emailKey);
          if (existingLead) {
            leadsToUpdate.push({ existingLead, newData: lead, index });
            return;
          }
        }

        // LinkedIn URL dedup — covers the case where email is missing or
        // both leads share a URL even if their emails differ.
        if (liKey) {
          // Within-batch dedup: skip if we've already seen this normalized URL.
          if (seenLinkedIn.has(liKey)) {
            results.errorCount++;
            results.errors.push(`Row ${index + 1}: Duplicate LinkedIn URL "${lead.linkedin}" found in upload data`);
            results.rowOutcomes[index] = 'duplicate_in_request';
            return;
          }
          // Existing-list dedup: same URL → merge into existing lead.
          const existingByLi = existingLeadsByLinkedIn.get(liKey);
          if (existingByLi) {
            leadsToUpdate.push({ existingLead: existingByLi, newData: lead, index });
            seenLinkedIn.add(liKey);
            return;
          }
          seenLinkedIn.add(liKey);
        }

        // ENG-1133: a row with neither an email nor a LinkedIn URL has no
        // identity to dedupe on, so re-sending a file after a truncated import
        // wrote it a second time. Fall back to the name+company key — but ONLY
        // for those rows: a row that carries its own identity keeps the
        // behaviour above, or two different people who happen to share a name
        // at one company would be silently merged. Opt-in per caller, see
        // `options.dedupeByNameCompany`.
        const nameCompanyKey =
          options.dedupeByNameCompany && !lead.email?.trim() && !liKey
            ? computeNameCompanyKey(lead.firstName, lead.lastName, lead.company)
            : undefined;
        if (nameCompanyKey) {
          if (seenNameCompany.has(nameCompanyKey)) {
            results.errorCount++;
            results.errors.push(`Row ${index + 1}: Duplicate name/company "${lead.firstName} ${lead.lastName} @ ${lead.company}" found in upload data`);
            results.rowOutcomes[index] = 'duplicate_in_request';
            return;
          }
          const existingByName = existingLeadsByNameCompany.get(nameCompanyKey);
          if (existingByName) {
            leadsToUpdate.push({ existingLead: existingByName, newData: lead, index });
            seenNameCompany.add(nameCompanyKey);
            return;
          }
          seenNameCompany.add(nameCompanyKey);
        }

        uniqueLeads.set(emailKey, { lead, index });
      });

      // Add unique new leads (keeping each one's input-array position aligned).
      const newLeadSourceIndices: number[] = [];
      uniqueLeads.forEach(({ lead, index }) => {
        newLeads.push(lead);
        newLeadSourceIndices.push(index);
      });

      // Process new leads in batches of 25 (DynamoDB batch write limit)
      const batchSize = 25;
      for (let i = 0; i < newLeads.length; i += batchSize) {
        // Out of budget: stop here and leave the rest `unprocessed` (ENG-1133).
        // Their outcomes are already initialised to that, so the caller is told
        // exactly which rows it still owes.
        if (outOfTime()) break;
        unitsDone++;
        const batch = newLeads.slice(i, i + batchSize);

        const batchCreated: Array<{ leadId: string; email?: string; sourceIndex: number }> = [];
        const writeRequests = batch.map((lead, batchIndex) => {
          const leadId = `lead_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
          const emailValue = lead.email?.trim().toLowerCase();
          batchCreated.push({ leadId, email: emailValue, sourceIndex: newLeadSourceIndices[i + batchIndex] });

          const item: any = {
            listId,
            leadId,
            firstName: lead.firstName || '',
            lastName: lead.lastName || '',
            phone: lead.phone || '',
            company: lead.company || '',
            website: lead.website || '',
            title: lead.title || '',
            notes: lead.notes || '',
            companyLinkedin: lead.companyLinkedin?.trim() || '',
            customFields: withStoredEmailValidation(sanitizeCustomFields(lead.customFields, { source: 'db.batchCreateLeads.newLead', listId, leadId }), undefined) as Record<string, any>, // ENG-3401: see createLead
            syncMetadata: lead.syncMetadata || {},
            engagements: [], // Initialize with empty array
            isICP: 0,
            isEngaged: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };

          // Only include email/linkedin if non-empty — GSI key cannot be empty string
          if (emailValue) {
            item.email = emailValue;
          }
          // Store LinkedIn URL in canonical form so future dedup reads match
          // regardless of the source's formatting (Unipile, CSV upload, manual entry).
          const linkedinValue = normalizeLinkedInUrl(lead.linkedin);
          if (linkedinValue) {
            item.linkedin = linkedinValue;
          }
          if (lead.status) {
            item.status = lead.status;
          }
          if (lead.dealValue != null) {
            item.dealValue = lead.dealValue;
          }
          if (lead.dealCurrency) {
            item.dealCurrency = lead.dealCurrency;
          }
          if (lead.system && Object.keys(lead.system).length > 0) {
            item.system = lead.system;
          }
          const nameCompanyKey = computeNameCompanyKey(lead.firstName, lead.lastName, lead.company);
          if (nameCompanyKey) {
            item.nameCompanyKey = nameCompanyKey;
          }

          // ENG-2082 / ENG-2155: this path never derived either field. It never calls
          // buildLeadCrmFields, so every lead created by the HubSpot pull, the Attio pull
          // or a CSV import landed with no `domain` and no `lifecycle` — which is the
          // `lifecycle is_empty` delete-filter footgun that justified deriving them on the
          // single-lead path, left wide open on the path that creates most leads. The two
          // creation paths now agree; the predicates below mirror buildLeadCrmFields
          // exactly (leadSchema.ts) rather than re-deciding the rule here.
          // DERIVED ONLY — a caller-supplied `domain`/`lifecycle` is ignored here, which
          // is a deliberate divergence from createLead (it honours both via
          // buildLeadCrmFields). Neither is in this function's input type, but
          // crm.ts's bulk-import spreads `...rest` from the request body, so both can
          // arrive at runtime. `lifecycle` is still mostly a one-way door — askCrmService's
          // deriveScores gate (ENG-2155) only recomputes it when a positive live signal
          // justifies the override, so a stored value can still outrank the computation
          // for the life of the lead whenever no such signal fires — and accepting an
          // unvalidated one from a bulk import is not a door worth opening. Pinned by test.
          const derivedDomain = emailValue ? extractDomainFromEmail(emailValue) : null;
          if (derivedDomain) {
            item.domain = derivedDomain;
          }
          // NO lifecycle stamp — the same reasoning as updateLead and setLeadFields above,
          // which this originally contradicted. An earlier version of this block wrote
          // `lifecycle = 'inbox'` for any contactable lead, and that is worse here than
          // anywhere else: this is the path the HubSpot pull, the Attio pull and CSV import
          // use, so it creates most leads. askCrmService's deriveScores gate (ENG-2155)
          // only recomputes a stored value when a positive live signal justifies it —
          // nothing in production otherwise advances a stored value on its own
          // (lifecycleService.applyAndUpdate has no production callers), and
          // backfill-crm-scores.ts only writes `if (lead.lifecycle == null)` — so a
          // bulk-imported lead stamped "inbox" here would answer "inbox" for the rest of
          // its life unless/until a live signal the gate recognizes (subscription, open
          // deal, signup, churn) fires. Before this PR those rows stored nothing and were
          // computed correctly every time; stamping them would have been a regression.
          //
          // `domain` above is different and is kept: it is derived once from the email and
          // nothing recomputes it, so storing it cannot disagree with anything.
          //
          // The `lifecycle is_empty` delete-filter footgun that motivated stamping is real
          // but is not solved by freezing the value — it needs the filter to evaluate the
          // computed lifecycle. Tracked on ENG-2155.

          return {
            PutRequest: {
              Item: item,
            },
          };
        });

        try {
          const params = {
            RequestItems: {
              [`${TABLE_PREFIX}AW-Leads`]: writeRequests,
            },
          };

          const written = await dynamodb.batchWrite(params).promise();
          const unprocessed = new Set((written.UnprocessedItems?.[`${TABLE_PREFIX}AW-Leads`] || [])
            .map(request => request.PutRequest?.Item?.leadId));
          const saved = batchCreated.filter(row => !unprocessed.has(row.leadId));
          results.successCount += saved.length;
          results.newCount += saved.length;
          // Promote batch IDs into the global created list only after the write
          // succeeds — keeps results.created in sync with what's actually persisted.
          results.created.push(...saved);
          saved.forEach(({ sourceIndex }) => {
            results.rowOutcomes[sourceIndex] = 'created';
          });
        } catch (batchError: any) {
          batch.forEach((lead, index) => {
            results.errorCount++;
            // Report the row's position in the CALLER's array, not in the
            // filtered new-lead array — otherwise the row a resume is told to
            // retry is not the row that failed (ENG-1133).
            const sourceIndex = newLeadSourceIndices[i + index];
            results.errors.push(`Row ${sourceIndex + 1}: ${lead.email || 'Unknown'} - ${batchError.message}`);
            results.rowOutcomes[sourceIndex] = 'failed';
          });
        }
      }

      // One detached dispatcher for all successful writes, not one per 25-row chunk.
      // Notification delivery must never delay or fail the import save.
      if (results.created.length) {
        void import('./orgLeadNotificationService')
          .then(({ dispatchLeadsCreated }) => dispatchLeadsCreated(listId, results.created.map(row => row.leadId), options.origin))
          .catch(() => console.warn('[leadNotifications] batch hook failed', { listId }));
      }

      // Extract all field names from imported leads (both new and updated)
      const allFieldNames: string[] = [];
      const standardFields = ['email', 'firstName', 'lastName', 'phone', 'company', 'title', 'notes', 'linkedin', 'companyLinkedin', 'status', 'dealValue', 'dealCurrency'];

      const internalFields = ['leadId', 'listId', 'createdAt', 'updatedAt', 'lastInteractionAt', 'syncMetadata', 'enrichmentData', 'enrichmentMetadata', 'scores', 'selectedSenderId', 'customFields', 'isICP', 'isEngaged', 'engagements', 'system'];

      // Extract from new leads
      newLeads.forEach(lead => {
        // Top level fields
        Object.keys(lead).forEach(key => {
          if (!internalFields.includes(key) && (lead as any)[key] !== undefined && (lead as any)[key] !== null && String((lead as any)[key]).trim() !== '') {
            allFieldNames.push(key);
          }
        });
        // customFields explicitly
        if (lead.customFields) {
          Object.keys(lead.customFields).forEach(key => {
            if (lead.customFields![key] && String(lead.customFields![key]).trim()) {
              allFieldNames.push(key);
            }
          });
        }
      });

      // Extract from leads being updated
      leadsToUpdate.forEach(({ newData }) => {
        // Top level fields
        Object.keys(newData).forEach(key => {
          if (!internalFields.includes(key) && (newData as any)[key] !== undefined && (newData as any)[key] !== null && String((newData as any)[key]).trim() !== '') {
            allFieldNames.push(key);
          }
        });
        // customFields explicitly
        if (newData.customFields) {
          Object.keys(newData.customFields).forEach(key => {
            if (newData.customFields![key] && String(newData.customFields![key]).trim()) {
              allFieldNames.push(key);
            }
          });
        }
      });

      // Update field names in list. Best-effort: this is display bookkeeping,
      // and letting it throw would unwind into the catch below and discard the
      // per-row ledger for an import whose rows are already written — the
      // caller would be told the whole import failed and would re-send rows
      // that are in the list (ENG-1133).
      if (allFieldNames.length > 0) {
        try {
          const list = await this.getLeadListById(listId);
          const existingFieldNames = (list?.fieldNames as string[]) || [];
          const combinedFieldNames = [...existingFieldNames, ...allFieldNames];
          await this.updateFieldNames(listId, combinedFieldNames);
        } catch (fieldNameError: any) {
          console.error(`batchCreateLeads: failed to update field names for ${listId}:`, fieldNameError?.message || fieldNameError);
        }
      }

      // Process leads to update (merge existing leads with new data)
      for (const { existingLead, newData, index: sourceIndex } of leadsToUpdate) {
        // Each merge is its own sequential round-trip, so a re-sent file whose
        // rows are all already present is the slowest shape this function has —
        // and the one a resume produces. Stop on the budget rather than run past
        // the caller's timeout (ENG-1133).
        if (outOfTime()) break;
        unitsDone++;
        try {
          // Helper to normalize values for comparison
          const normalize = (value: any): string => {
            if (value === null || value === undefined) return '';
            return String(value).trim();
          };

          // Build update object - only include fields that have values in newData
          const updates: any = {};
          let changed = false;

          // Define standard string fields that should be trimmed and compared
          const standardStringFields: (keyof typeof newData)[] = [
            'firstName', 'lastName', 'phone', 'company', 'title', 'notes', 'linkedin', 'companyLinkedin', 'dealCurrency'
          ];

          for (const field of standardStringFields) {
            const incomingVal = newData[field];
            if (incomingVal !== undefined && typeof incomingVal === 'string' && incomingVal.trim() !== '') {
              const newValue = incomingVal.trim();
              const existingValue = normalize(existingLead[field as string]);
              if (existingValue !== newValue) {
                updates[field as string] = newValue;
                changed = true;
              }
            }
          }

          // Internal sync fields (stored in syncMetadata)
          const internalSyncFields = ['syncMetadata'];
          for (const field of internalSyncFields) {
            const incomingVal = (newData as any)[field];
            if (incomingVal !== undefined && incomingVal !== null) {
              const existingVal = existingLead[field] || {};
              // Merging syncMetadata to avoid overwriting existing provider IDs with new ones
              const mergedMetadata = { ...existingVal, ...incomingVal };
              if (JSON.stringify(existingVal) !== JSON.stringify(mergedMetadata)) {
                updates[field] = mergedMetadata;
                changed = true;
              }
            }
          }

          // Define standard literal fields that don't need trimming (can be numbers, booleans, or specific enums)
          const standardLiteralFields: (keyof typeof newData)[] = ['status', 'dealValue'];

          for (const field of standardLiteralFields) {
            const incomingVal = newData[field];
            if (incomingVal !== undefined && incomingVal !== null) {
              if (existingLead[field as string] !== incomingVal) {
                updates[field as string] = incomingVal;
                changed = true;
              }
            }
          }

          // Check customFields - only if newData has customFields
          if (newData.customFields !== undefined) {
            const existingCustomFields = existingLead.customFields || {};
            const newCustomFields = newData.customFields || {};

            // Normalize function for consistent comparison (sort keys, trim strings, handle null/undefined/empty consistently)
            const normalizeCustomFields = (fields: Record<string, any>): Record<string, any> => {
              if (!fields || typeof fields !== 'object') return {};
              const normalized: Record<string, any> = {};
              Object.keys(fields).sort().forEach(key => {
                const value = fields[key];
                // Only include non-null, non-undefined values
                if (value !== null && value !== undefined) {
                  // Convert to string and trim, or keep as-is if not a string
                  normalized[key] = typeof value === 'string' ? value.trim() : value;
                }
              });
              return normalized;
            };

            // Normalize existing and new separately
            const existingNormalized = normalizeCustomFields(existingCustomFields);
            const newNormalized = normalizeCustomFields(newCustomFields);

            // Merge normalized versions
            const mergedNormalized = {
              ...existingNormalized,
              ...newNormalized,
            };

            // Compare normalized existing with normalized merged result
            const existingStr = JSON.stringify(existingNormalized);
            const mergedStr = JSON.stringify(mergedNormalized);

            // Only update if the merged result is different from existing
            if (existingStr !== mergedStr) {
              // Use the actual merged customFields (not normalized) for the update
              const mergedCustomFields = mergeCustomFields(
                existingCustomFields,
                newCustomFields,
                { source: 'db.batchCreateLeads.merge', listId, leadId: existingLead.leadId },
              );
              updates.customFields = mergedCustomFields;
              changed = true;
            }
          }

          // Only update if there are changes
          if (changed) {
            await this.updateLead(listId, existingLead.leadId, updates);
            results.successCount++;
            results.mergedCount++;
            results.rowOutcomes[sourceIndex] = 'merged';
          } else {
            // No changes needed — the row is already in the list exactly as
            // supplied. Still an accounted-for outcome, not a silent drop
            // (ENG-1133): a resume re-sending completed rows lands here.
            results.alreadyPresentCount++;
            results.rowOutcomes[sourceIndex] = 'already_present';
          }
        } catch (updateError: any) {
          results.errorCount++;
          results.errors.push(`Row ${sourceIndex + 1}: Email "${newData.email}" - Failed to update: ${updateError.message}`);
          results.rowOutcomes[sourceIndex] = 'failed';
        }
      }

      // Update lead count (only for new leads, updates don't change count).
      // Counts rows actually WRITTEN, not rows selected for writing: a batch
      // that failed, or one the budget stopped us reaching, must not inflate the
      // list's count (ENG-1133). Best-effort for the same reason as the field
      // names above — a denormalized counter is recoverable, the ledger is not.
      if (results.created.length > 0) {
        try {
          await this.incrementLeadCount(listId, results.created.length);
        } catch (countError: any) {
          console.error(`batchCreateLeads: failed to increment lead count for ${listId}:`, countError?.message || countError);
        }
      }

      return results;
    } catch (error: any) {
      handleDynamoDbError(error, "batchCreateLeads");
      // NOTE: handleDynamoDbError above always rethrows, so this return is not
      // reached today — callers see the exception, not this object. It is kept
      // consistent anyway: the placeholder refusals happened before the failure
      // and are still true, so they are carried through and the failure is
      // billed only to the rows actually attempted. Zeroing them would report a
      // refused placeholder as a database error — the same misreporting
      // ENG-1002 is about — while still summing to `leads.length` and so
      // slipping past the accounting invariant unnoticed.
      return {
        successCount: 0,
        newCount: 0,
        mergedCount: 0,
        errorCount: leads.length - results.anonymizedSkipped,
        errors: [`Batch upload failed: ${error.message}`],
        created: [] as Array<{ leadId: string; email?: string; sourceIndex: number }>,
        anonymizedSkipped: results.anonymizedSkipped,
        alreadyPresentCount: 0,
        // Nothing survived the failure, so every row that was not refused
        // outright is reported as failed rather than left `unprocessed` —
        // a resume must retry them, not assume they were never reached.
        rowOutcomes: results.rowOutcomes.map((outcome) =>
          outcome === 'anonymized_skipped' ? outcome : ('failed' as LeadImportRowOutcome),
        ),
        // A hard failure, not an unreadable list — the caller should report the
        // error, not the "this list is too large to import into" blocker.
        dedupeIncomplete: false,
      };
    }
  },

  async getLeadEngagementCount(listId: string, leadId: string, userId: string): Promise<{ total: number; last7Days: number; totalAllMessages: number }> {
    try {
      // Get the lead
      const lead = await this.getLeadById(listId, leadId);
      if (!lead) {
        return { total: 0, last7Days: 0, totalAllMessages: 0 };
      }

      const now = new Date();
      const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

      let totalCount = 0; // Total SENT messages by user
      let last7DaysCount = 0;
      let totalAllMessagesCount = 0; // Total ALL messages (sent + received)

      // Count manual engagements
      const manualEngagements = (lead.engagements as Array<{ eventType: string; eventData: any; createdAt: string }>) || [];

      // Filter for only SENT events (eventType contains "sent")
      const sentManualEngagements = manualEngagements.filter((eng) => eng.eventType && eng.eventType.toLowerCase().includes('sent'));
      totalCount += sentManualEngagements.length;
      totalAllMessagesCount += manualEngagements.length;

      // Count manual sent engagements in last 7 days
      sentManualEngagements.forEach((eng) => {
        const createdAt = new Date(eng.createdAt);
        if (createdAt >= sevenDaysAgo) {
          last7DaysCount++;
        }
      });

      // Count email events if user has email domain configured
      const user = await userDb.getUserById(userId);
      if (user && user.emailDomain) {
        const emailEventsDb = require('./emailEventsDb').emailEventsDb;
        const leadEmail = lead.email?.toLowerCase();

        if (leadEmail) {
          // Use optimized query with composite GSI (EmailDomainLeadEmailIndex)
          const filteredEvents = await emailEventsDb.getEventsByEmailDomainAndLeadEmail(user.emailDomain, leadEmail);

          // Filter for only SENT events (eventType contains "sent")
          const sentEvents = filteredEvents.filter((event: any) => event.eventType && event.eventType.toLowerCase().includes('sent'));
          totalCount += sentEvents.length;
          totalAllMessagesCount += filteredEvents.length;

          // Count email sent events in last 7 days
          sentEvents.forEach((event: any) => {
            const createdAt = new Date(event.createdAt);
            if (createdAt >= sevenDaysAgo) {
              last7DaysCount++;
            }
          });
        }
      }

      // Count LinkedIn message events
      const leadLinkedIn = lead.linkedin?.toLowerCase();
      if (leadLinkedIn) {
        const emailEventsDb = require('./emailEventsDb').emailEventsDb;
        const linkedInEventsRaw = await emailEventsDb.getEventsByEmailDomainAndLeadEmail(`linkedin-${listId}`, leadLinkedIn);
        // Drop synthetic send-time events the sync later re-imported so a single
        // sent message isn't double-counted.
        const linkedInEvents = dedupeLinkedInMessageEvents(linkedInEventsRaw);

        // Filter for only SENT messages (eventType contains "sent")
        const sentMessages = linkedInEvents.filter((event: any) => event.eventType && event.eventType.toLowerCase().includes('sent'));
        totalCount += sentMessages.length;

        // Count ALL messages (sent + received) for totalAllMessagesCount
        totalAllMessagesCount += linkedInEvents.length;

        // Count LinkedIn sent messages in last 7 days
        sentMessages.forEach((event: any) => {
          const createdAt = new Date(event.createdAt);
          if (createdAt >= sevenDaysAgo) {
            last7DaysCount++;
          }
        });
      }

      return {
        total: totalCount, // Messages SENT by user
        totalAllMessages: totalAllMessagesCount, // ALL messages (sent + received)
        last7Days: last7DaysCount
      };
    } catch (error) {
      console.error('Error counting lead engagements:', error);
      return { total: 0, last7Days: 0, totalAllMessages: 0 }; // Return 0 on error to avoid breaking the UI
    }
  },

  /**
   * `options.maxContentFetches` (ENG-2840 W2-5a, set only by the MCP lead tools): the most email bodies this call may fetch from the mail
   * provider. Without it (Emma, the portal) every received or delivered event that has no stored body is fetched, all at once. With it, only
   * the NEWEST that many such events are fetched, through one process-wide chain (one at a time, 500 ms apart, at most 20 in it and 10 per
   * account, each given up on after 10 s; one that does not fit is skipped), and stored (so a later call reaches the next ones, as long as these succeed: a body that cannot be
   * fetched is not remembered and uses the allowance again on every call); the others are returned without a body.
   * An event whose body is already stored never uses up the allowance. A value that is not a finite number of at least 0 is no cap.
   */
  async getLeadEngagements(listId: string, leadId: string, userId: string, options?: { maxContentFetches?: number }) {
    try {
      // Get the lead
      const lead = await this.getLeadById(listId, leadId);
      if (!lead) {
        throw new Error('Lead not found');
      }

      // Get user to get emailDomain (optional for LinkedIn events)
      const user = await userDb.getUserById(userId);

      // Get email events from AW-EmailEvents filtered by domain and lead email
      const emailEventsDb = require('./emailEventsDb').emailEventsDb;
      const leadEmail = lead.email?.toLowerCase();
      const leadLinkedIn = lead.linkedin?.toLowerCase();

      // Use optimized query with composite GSI (EmailDomainLeadEmailIndex)
      // Query by email only if user has emailDomain configured
      const emailEvents = (leadEmail && user?.emailDomain)
        ? await emailEventsDb.getEventsByEmailDomainAndLeadEmail(user.emailDomain, leadEmail)
        : [];

      // Always get LinkedIn message events for this lead (stored with LinkedIn URL as leadEmail)
      // This should work even if user doesn't have emailDomain configured for regular emails
      const linkedInEventsRaw = leadLinkedIn
        ? await emailEventsDb.getEventsByEmailDomainAndLeadEmail(`linkedin-${listId}`, leadLinkedIn)
        : [];
      // Drop synthetic send-time events that the sync later re-imported (avoids
      // the same outbound message showing twice in the activity timeline).
      const linkedInEvents = dedupeLinkedInMessageEvents(linkedInEventsRaw);

      const filteredEvents = [...emailEvents, ...linkedInEvents];

      const maxContentFetches = options?.maxContentFetches;
      const capFetches = typeof maxContentFetches === 'number' && Number.isFinite(maxContentFetches) && maxContentFetches >= 0;
      const fetchAllowed = new Set<any>();
      if (capFetches) {
        const needContent = filteredEvents
          .filter((e: any) => (e.eventType === 'email.received' || e.eventType === 'email.delivered') && !e.emailContent && e.data?.email_id)
          .sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        for (const e of needContent.slice(0, Math.floor(maxContentFetches as number))) fetchAllowed.add(e);
      }

      // A capped read (the MCP lead tools) fetches its bodies through the process-wide chain (see runCappedFetch): one at a time, paced, with a
      // backlog limit. An uncapped read (Emma, the portal) runs every fetch at once, as before.
      const runFetch = <T>(fetch: () => Promise<T>): Promise<T | null> => (capFetches ? runCappedFetch(userId, fetch) : fetch());
      // A capped read hands its fetches to the chain newest first, so what a busy chain skips is the oldest, not the newest.
      const eventsToLoad = capFetches
        ? [...filteredEvents].sort((a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
        : filteredEvents;

      // Transform email events to engagement format
      // For email.received events, fetch the email content
      const emailEngagements = await Promise.all(
        eventsToLoad.map(async (event: any) => {
          const baseEngagement = {
            eventType: event.eventType,
            eventData: event.data,
            createdAt: event.createdAt,
            source: 'email' as const, // Mark as email event
          };

          // For all email events, pass through pre-stored emailContent (e.g. sent emails)
          if (event.emailContent && event.eventType !== 'email.received' && event.eventType !== 'email.delivered') {
            return { ...baseEngagement, emailContent: event.emailContent };
          }

          // For email.received and email.delivered events, fetch the email content
          if ((event.eventType === 'email.received' || event.eventType === 'email.delivered') && (event.emailContent || event.data?.email_id)) {
            // If already stored, return immediately
            if (event.emailContent && !event.data?.email_id) {
              return { ...baseEngagement, emailContent: event.emailContent };
            }
            try {
              let emailContent: { html?: string; text?: string; headers?: Record<string, string> } | null = null;

              // Check if email content is already cached in the event record
              if (event.emailContent) {
                return {
                  ...baseEngagement,
                  emailContent: event.emailContent, // Use cached content from event record
                };
              }

              // Over the caller's allowance (see options.maxContentFetches): no fetch, the event is returned without a body
              if (capFetches && !fetchAllowed.has(event)) return baseEngagement;

              // Fetch from Resend if not cached
              const resendService = require('./resendService').resendService;

              if (event.eventType === 'email.received') {
                emailContent = await runFetch(() => resendService.getReceivedEmailContent(event.data.email_id));
              } else if (event.eventType === 'email.delivered') {
                emailContent = await runFetch(() => resendService.getDeliveredEmailContent(event.data.email_id));
              }

              if (emailContent) {
                // Store in event record for caching (truncated to 10k if needed)
                try {
                  const emailEventsDb = require('./emailEventsDb').emailEventsDb;
                  await emailEventsDb.updateEmailEventContent(event.eventId, emailContent);
                } catch (updateError) {
                  console.error(`Failed to update email event content for ${event.data.email_id}:`, updateError);
                  // Continue even if update fails
                }

                // Truncate for response if needed (same logic as in updateEmailEventContent)
                const truncatedContent = {
                  html: emailContent.html && emailContent.html.length > 10000
                    ? emailContent.html.substring(0, 10000) + '... [truncated]'
                    : emailContent.html,
                  text: emailContent.text && emailContent.text.length > 10000
                    ? emailContent.text.substring(0, 10000) + '... [truncated]'
                    : emailContent.text,
                  headers: emailContent.headers
                };

                return {
                  ...baseEngagement,
                  emailContent: truncatedContent, // Add html, text, and headers
                };
              }
            } catch (error) {
              console.error(`Failed to fetch email content for ${event.data.email_id}:`, error);
              // Continue without email content if fetch fails
            }
          }

          return baseEngagement;
        })
      );

      // Get lead engagements
      const leadEngagements = ((lead.engagements as Array<{ eventId?: string; eventType: string; eventData: any; createdAt: string }>) || []).map((eng: any) => ({
        ...eng,
        source: 'manual', // Mark as manual engagement
        // eventId is already included in eng if it exists
      }));

      // Combine and sort by createdAt (newest first)
      const allEngagements = [...emailEngagements, ...leadEngagements].sort((a, b) => {
        const dateA = new Date(a.createdAt).getTime();
        const dateB = new Date(b.createdAt).getTime();
        return dateB - dateA; // Descending order
      });

      return {
        engagements: allEngagements,
      };
    } catch (error) {
      handleDynamoDbError(error, "getLeadEngagements");
      throw error;
    }
  },

  async updateLeadLinkedInSyncAt(listId: string, leadId: string, syncAt: string): Promise<void> {
    const TABLE_NAME = `${TABLE_PREFIX}AW-Leads`;
    await dynamodb.update({
      TableName: TABLE_NAME,
      Key: { listId, leadId },
      UpdateExpression: 'SET linkedinMessageSyncAt = :syncAt, updatedAt = :updatedAt',
      ExpressionAttributeValues: {
        ':syncAt': syncAt,
        ':updatedAt': new Date().toISOString(),
      },
    }).promise();
  },

  /**
   * Onboarding v2 dual-write helper — mirror per-User onboarding analytics
   * onto the matching Lead row. The user-facing route (onboardingEvents.ts)
   * writes to the User record first, then fire-and-forget calls this to
   * keep the Lead in sync so Fangfang / Emma can see the full flow on the
   * Lead detail page.
   *
   * Writes three top-level attributes on the Lead:
   *   - onboardingEvents: OnboardingEvent[] (full log mirror)
   *   - onboardingStage: OnboardingStage (when a lifecycle stage exists)
   *   - onboardingDeviationCount: int
   *
   * Overwrites atomically — this is a pure projection of User state.
   * Task: https://www.notion.so/34c09247c951812cbc90f09aa68fc5d3
   */
  async updateLeadOnboardingAnalytics(
    listId: string,
    leadId: string,
    analytics: {
      onboardingEvents: unknown[];
      onboardingStage?: string;
      onboardingDeviationCount: number;
    },
  ): Promise<void> {
    const TABLE_NAME = `${TABLE_PREFIX}AW-Leads`;
    const stageUpdate = analytics.onboardingStage === undefined
      ? ''
      : ', onboardingStage = :stage';
    await dynamodb.update({
      TableName: TABLE_NAME,
      Key: { listId, leadId },
      UpdateExpression:
        `SET onboardingEvents = :events${stageUpdate}, onboardingDeviationCount = :dc, updatedAt = :updatedAt`,
      ExpressionAttributeValues: {
        ':events': analytics.onboardingEvents,
        ...(analytics.onboardingStage !== undefined && { ':stage': analytics.onboardingStage }),
        ':dc': analytics.onboardingDeviationCount,
        ':updatedAt': new Date().toISOString(),
      },
    }).promise();
  },

  async addLeadEngagement(listId: string, leadId: string, engagement: {
    eventType: string;
    eventData: any;
    createdAt: string;
  }, opts: {
    /**
     * Compare-and-swap guard. When supplied, the append only lands if the lead's
     * `updatedAt` still equals this value — i.e. nothing has written to the lead
     * since the caller read it. Callers that decide whether to append by INSPECTING
     * the current engagements need this: the read and the append are otherwise two
     * separate operations, so two of them can both observe "not present" and both
     * append. On a lost race the thrown error carries `preconditionFailed` so the
     * caller can re-read and re-decide.
     *
     * Omit it for unconditional appends (the common case) — behaviour is unchanged.
     */
    expectedUpdatedAt?: string;
  } = {}) {
    try {
      // Generate a unique eventId for this engagement
      const eventId = `custom_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

      // Add eventId to the engagement
      const engagementWithId = {
        ...engagement,
        eventId,
      };

      // Append atomically. This used to read the lead, concatenate in memory and
      // write the whole array back — two engagements landing concurrently (e.g. an
      // outreach run and the invite reconciliation touching the same lead) would
      // both read the same base array and the second write would silently drop the
      // first. list_append lets DynamoDB do the concatenation server-side, and
      // attribute_exists replaces the pre-read that enforced "lead must exist".
      //
      // isEngaged is only ever raised, never recomputed: it is monotonic (an
      // engagement is never removed by this path), so a matching new event sets it
      // and a non-matching one leaves whatever earlier events established.
      const raisesEngaged = engagementMatchesKeyword(engagementWithId);
      // The CAS token IS updatedAt. new Date() is millisecond-resolution, so an
      // append landing in the same millisecond as the updatedAt it guards against
      // could rewrite the identical value — leaving the token unchanged and
      // letting a second concurrent CAS append satisfy the first writer's
      // precondition too, double-recording the engagement. Force the replacement
      // strictly past the precondition so any successful append MOVES the token,
      // which makes a losing racer's condition fail and re-decide (ENG-787).
      let stampedUpdatedAt = new Date().toISOString();
      if (opts.expectedUpdatedAt !== undefined && stampedUpdatedAt <= opts.expectedUpdatedAt) {
        const bumped = new Date(new Date(opts.expectedUpdatedAt).getTime() + 1);
        if (!Number.isNaN(bumped.getTime())) stampedUpdatedAt = bumped.toISOString();
      }
      const setClauses = [
        'engagements = list_append(if_not_exists(engagements, :empty), :new)',
        'updatedAt = :updatedAt',
      ];
      const expressionAttributeValues: Record<string, any> = {
        ':empty': [],
        ':new': [engagementWithId],
        ':updatedAt': stampedUpdatedAt,
      };
      if (raisesEngaged) {
        setClauses.push('isEngaged = :isEngaged');
        expressionAttributeValues[':isEngaged'] = 1;
      }

      const conditions = ['attribute_exists(leadId)'];
      if (opts.expectedUpdatedAt !== undefined) {
        conditions.push('updatedAt = :expectedUpdatedAt');
        expressionAttributeValues[':expectedUpdatedAt'] = opts.expectedUpdatedAt;
      }

      const params = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: {
          listId,
          leadId,
        },
        UpdateExpression: `SET ${setClauses.join(', ')}`,
        ConditionExpression: conditions.join(' AND '),
        ExpressionAttributeValues: expressionAttributeValues,
        ReturnValues: 'ALL_NEW',
      };

      let result;
      try {
        result = await dynamodb.update(params).promise();
      } catch (updateError: any) {
        if (updateError?.code === 'ConditionalCheckFailedException') {
          // With a CAS guard the failure is ambiguous — the lead may be gone OR it
          // may have changed under the caller. Flag it so the caller can re-read
          // and re-decide instead of treating a lost race as a missing lead.
          if (opts.expectedUpdatedAt !== undefined) {
            const raceError: any = new Error('Lead engagement precondition failed');
            raceError.preconditionFailed = true;
            throw raceError;
          }
          // Preserve the pre-existing contract for a missing lead.
          throw new Error('Lead not found');
        }
        throw updateError;
      }

      // A DynamoDB item is capped at 400 KB and engagements are unbounded, so a
      // very long-lived lead can eventually fail to accept writes. Surface that
      // before it becomes a hard failure rather than discovering it in an outage.
      const engagementCount = (result.Attributes?.engagements as any[] | undefined)?.length ?? 0;
      if (engagementCount >= ENGAGEMENT_COUNT_WARN_THRESHOLD) {
        console.warn(
          `[crmDb.addLeadEngagement] lead ${listId}/${leadId} now holds ${engagementCount} engagements — approaching the DynamoDB item-size ceiling`,
        );
      }

      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "addLeadEngagement");
      throw error;
    }
  },

  /**
   * ENG-3261: puts LinkedIn's invitation id on a connection-request engagement recorded without it (`engagements[index]`, the one with `eventId`), and on
   * nothing else. Compare-and-swap like addLeadEngagement's `expectedUpdatedAt`: it lands only while the lead is unchanged since the caller read it and the
   * engagement at that place is still that one; otherwise the error carries `preconditionFailed` and the caller reads the lead again.
   */
  async setLeadEngagementInvitationId(listId: string, leadId: string, index: number, eventId: string, invitationId: string, expectedUpdatedAt: string) {
    if (!Number.isInteger(index) || index < 0) throw new Error(`Invalid engagement index ${index}`);
    let stampedUpdatedAt = new Date().toISOString();
    if (stampedUpdatedAt <= expectedUpdatedAt) {
      const bumped = new Date(new Date(expectedUpdatedAt).getTime() + 1);
      if (!Number.isNaN(bumped.getTime())) stampedUpdatedAt = bumped.toISOString();
    }
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: { listId, leadId },
        UpdateExpression: `SET engagements[${index}].eventData.invitationId = :invitationId, updatedAt = :updatedAt`,
        ConditionExpression: `updatedAt = :expectedUpdatedAt AND engagements[${index}].eventId = :eventId`,
        ExpressionAttributeValues: { ':invitationId': invitationId, ':updatedAt': stampedUpdatedAt, ':expectedUpdatedAt': expectedUpdatedAt, ':eventId': eventId },
      }).promise();
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') throw Object.assign(new Error('Lead engagement precondition failed'), { preconditionFailed: true });
      handleDynamoDbError(error, "setLeadEngagementInvitationId");
      throw error;
    }
  },

  async updateLeadEngagement(listId: string, leadId: string, eventId: string, engagement: {
    eventType: string;
    eventData: any;
    createdAt: string;
  }) {
    try {
      // Get the lead first to ensure it exists
      const lead = await this.getLeadById(listId, leadId);
      if (!lead) {
        throw new Error('Lead not found');
      }

      // Get existing engagements or initialize empty array
      const existingEngagements = (lead.engagements as Array<{ eventId?: string; eventType: string; eventData: any; createdAt: string }>) || [];

      // Find the engagement by eventId
      const engagementIndex = existingEngagements.findIndex((eng) => eng.eventId === eventId);

      if (engagementIndex === -1) {
        throw new Error('Engagement not found');
      }

      // Update the engagement while preserving the eventId
      const updatedEngagements = [...existingEngagements];
      updatedEngagements[engagementIndex] = {
        ...engagement,
        eventId, // Preserve the original eventId
      };
      const isEngaged = updatedEngagements.some(engagementMatchesKeyword) ? 1 : 0;

      // Update the lead with the updated engagements array
      const params = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: {
          listId,
          leadId,
        },
        UpdateExpression: 'SET engagements = :engagements, isEngaged = :isEngaged, updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':engagements': updatedEngagements,
          ':isEngaged': isEngaged,
          ':updatedAt': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "updateLeadEngagement");
      throw error;
    }
  },

  async deleteLeadEngagement(listId: string, leadId: string, eventId: string) {
    try {
      // Get the lead first to ensure it exists
      const lead = await this.getLeadById(listId, leadId);
      if (!lead) {
        throw new Error('Lead not found');
      }

      // Get existing engagements or initialize empty array
      const existingEngagements = (lead.engagements as Array<{ eventId?: string; eventType: string; eventData: any; createdAt: string }>) || [];

      // Find and remove the matching engagement by eventId
      const updatedEngagements = existingEngagements.filter((eng) => eng.eventId !== eventId);
      const isEngaged = updatedEngagements.some(engagementMatchesKeyword) ? 1 : 0;

      // Check if we actually removed something
      if (updatedEngagements.length === existingEngagements.length) {
        throw new Error('Engagement not found');
      }

      // Update the lead with the updated engagements array
      const params = {
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: {
          listId,
          leadId,
        },
        UpdateExpression: 'SET engagements = :engagements, isEngaged = :isEngaged, updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':engagements': updatedEngagements,
          ':isEngaged': isEngaged,
          ':updatedAt': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "deleteLeadEngagement");
      throw error;
    }
  },

  // API Key operations for lead forwarding
  async generateApiKeyForLeadList(listId: string) {
    try {
      // Generate a secure API key
      const crypto = require('crypto');
      const apiKey = `aw_${crypto.randomBytes(32).toString('hex')}`;

      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: {
          listId,
        },
        UpdateExpression: 'SET apiKey = :apiKey, apiKeyCreatedAt = :createdAt, updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':apiKey': apiKey,
          ':createdAt': new Date().toISOString(),
          ':updatedAt': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "generateApiKeyForLeadList");
      throw error;
    }
  },

  async getLeadListByApiKey(apiKey: string) {
    try {
      // We need to scan the table since apiKey is not a key
      // In production, consider creating a GSI on apiKey for better performance
      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        FilterExpression: 'apiKey = :apiKey',
        ExpressionAttributeValues: {
          ':apiKey': apiKey,
        },
      };

      const result = await dynamodb.scan(params).promise();
      return result.Items && result.Items.length > 0 ? result.Items[0] : null;
    } catch (error) {
      handleDynamoDbError(error, "getLeadListByApiKey");
      throw error;
    }
  },

  async deleteApiKeyForLeadList(listId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-LeadLists`,
        Key: {
          listId,
        },
        UpdateExpression: 'REMOVE apiKey, apiKeyCreatedAt SET updatedAt = :updatedAt',
        ExpressionAttributeValues: {
          ':updatedAt': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW',
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "deleteApiKeyForLeadList");
      throw error;
    }
  },

  // ─── Enrichment History ───────────────────────────────────────────

  async createEnrichmentSnapshotItem(item: {
    jobId: string;
    leadId: string;
    previousStandardFields: Record<string, string | null>;
    previousCustomFields: Record<string, string | null>;
    previousEnrichmentMetadata: Record<string, any>;
    fieldsEnriched: Array<{ field: string; provider: string; fromCache: boolean }>;
    expiresAt: number;
  }): Promise<void> {
    try {
      await dynamodb.put({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        Item: {
          jobId: item.jobId,
          leadId: item.leadId,
          previousStandardFields: item.previousStandardFields,
          previousCustomFields: item.previousCustomFields,
          previousEnrichmentMetadata: item.previousEnrichmentMetadata,
          fieldsEnriched: item.fieldsEnriched,
          expiresAt: item.expiresAt,
        },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'createEnrichmentSnapshotItem');
      throw error;
    }
  },

  async createEnrichmentJobMeta(meta: {
    jobId: string;
    listId: string;
    userId: string;
    outputFields: string[];
    createdAt: string;
    status: 'completed' | 'undone';
    expiresAt: number;
    processedCount: number;
    failedCount?: number;
    skippedCount?: number;
    /** Lead IDs attempted in this run. Used for cross-run unique-lead dedup. Omitted when run exceeds 5000 leads. */
    attemptedLeadIds?: string[];
    /** True when attemptedLeadIds was omitted due to run size — dedup stats unavailable for this job. */
    leadsDeduplicationUnavailable?: boolean;
    /** Lead IDs skipped in this run. Used for cross-run unique skipped dedup. Omitted when skipped count exceeds 5000. */
    skippedLeadIds?: string[];
    /** True when skippedLeadIds was omitted due to size. */
    skippedDeduplicationUnavailable?: boolean;
    /** Aggregate counts per failure step (search/linkedin/llm/update). Item #11. */
    failureBreakdown?: { identityResolutionFailed?: number; searchWebFailed: number; linkedinFailed: number; llmOrParseFailed: number; updateFailed: number };
    /** Per-lead failure records (capped to ~50 to keep row size bounded). Item #11. */
    failures?: Array<{ leadId: string; email?: string; step: string; message: string }>;
    /** Per-provider live vs cached counts across all leads in this run. */
    sourceBreakdown?: {
      apollo:    { live: number; cached: number };
      unipile:   { live: number; cached: number };
      enrichSo:  { live: number; cached: number };
      webSearch: { live: number; cached: number };
      sibling:   { live: number; cached: number };
      llm:       { live: number; cached: number };
      enigma?:   { live: number; cached: number };
    };
  }): Promise<void> {
    try {
      const item: any = {
        jobId: meta.jobId,
        leadId: '_meta',
        jobType: 'meta',
        listId: meta.listId,
        userId: meta.userId,
        outputFields: meta.outputFields,
        createdAt: meta.createdAt,
        status: meta.status,
        expiresAt: meta.expiresAt,
        processedCount: meta.processedCount,
      };
      if (meta.failedCount !== undefined) item.failedCount = meta.failedCount;
      if (meta.skippedCount !== undefined) item.skippedCount = meta.skippedCount;
      if (meta.attemptedLeadIds && meta.attemptedLeadIds.length > 0) item.attemptedLeadIds = meta.attemptedLeadIds;
      if (meta.leadsDeduplicationUnavailable) item.leadsDeduplicationUnavailable = true;
      if (meta.skippedLeadIds && meta.skippedLeadIds.length > 0) item.skippedLeadIds = meta.skippedLeadIds;
      if (meta.skippedDeduplicationUnavailable) item.skippedDeduplicationUnavailable = true;
      if (meta.failureBreakdown) item.failureBreakdown = meta.failureBreakdown;
      if (meta.failures && meta.failures.length > 0) {
        // Cap to 50 entries to stay well under DynamoDB's 400KB row limit
        item.failures = meta.failures.slice(0, 50);
      }
      if (meta.sourceBreakdown) item.sourceBreakdown = meta.sourceBreakdown;
      await dynamodb.put({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        Item: item,
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'createEnrichmentJobMeta');
      throw error;
    }
  },

  async updateEnrichmentJobStatus(jobId: string, status: 'completed' | 'undone'): Promise<void> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        Key: { jobId, leadId: '_meta' },
        UpdateExpression: 'SET #status = :status',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':status': status },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'updateEnrichmentJobStatus');
      throw error;
    }
  },

  async batchGetListNames(listIds: string[]): Promise<Record<string, string>> {
    const unique = [...new Set(listIds)].filter(Boolean);
    if (!unique.length) return {};
    const CHUNK = 100;
    const chunks: string[][] = [];
    for (let i = 0; i < unique.length; i += CHUNK) chunks.push(unique.slice(i, i + CHUNK));
    const results = await Promise.all(chunks.map(chunk =>
      dynamodb.batchGet({
        RequestItems: {
          [`${TABLE_PREFIX}AW-LeadLists`]: {
            Keys: chunk.map(id => ({ listId: id })),
            ProjectionExpression: 'listId, #n',
            ExpressionAttributeNames: { '#n': 'name' },
          },
        },
      }).promise().then(r => r.Responses?.[`${TABLE_PREFIX}AW-LeadLists`] || [])
    ));
    return Object.fromEntries(results.flat().map((item: any) => [item.listId, item.name]));
  },

  parseEnrichmentNextToken(token: string): AWS.DynamoDB.DocumentClient.Key {
    try {
      return JSON.parse(Buffer.from(token, 'base64').toString());
    } catch {
      const err: any = new Error('Invalid pagination token');
      err.statusCode = 400;
      throw err;
    }
  },

  async getEnrichmentJobsByUserId(
    userId: string,
    startDate?: string,
    endDate?: string,
    pageSize = 50,
    nextToken?: string,
  ): Promise<{ jobs: any[]; nextToken?: string }> {
    try {
      const keyExpr = startDate && endDate
        ? 'userId = :userId AND createdAt BETWEEN :start AND :end'
        : 'userId = :userId';
      const exprValues: Record<string, string> = { ':userId': userId };
      if (startDate && endDate) {
        exprValues[':start'] = startDate;
        exprValues[':end'] = endDate;
      }
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        IndexName: 'userId-createdAt-index',
        KeyConditionExpression: keyExpr,
        ExpressionAttributeValues: exprValues,
        ScanIndexForward: false,
        Limit: pageSize,
        ...(nextToken ? { ExclusiveStartKey: this.parseEnrichmentNextToken(nextToken) } : {}),
      }).promise();
      const jobs = (result.Items || []).filter((item: any) => item.leadId === '_meta');
      const listNames = await this.batchGetListNames(jobs.map((j: any) => j.listId));
      const filtered = jobs.filter((j: any) => listNames[j.listId]).map((j: any) => ({ ...j, listName: listNames[j.listId] }));
      const newNextToken = result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
        : undefined;
      return { jobs: filtered, nextToken: newNextToken };
    } catch (error) {
      handleDynamoDbError(error, 'getEnrichmentJobsByUserId');
      throw error;
    }
  },

  // NOTE: forward-only — jobType='meta' is only written on rows created after this
  // attribute was introduced. The jobType-createdAt-index GSI is sparse, so pre-deploy
  // _meta rows are invisible to this query. No backfill was done because old rows lack
  // sourceBreakdown/processedCount aggregates and would show empty stats anyway.
  async getRecentEnrichmentJobs(
    startDate?: string,
    endDate?: string,
    pageSize = 50,
    nextToken?: string,
  ): Promise<{ jobs: any[]; nextToken?: string }> {
    try {
      const keyExpr = startDate && endDate
        ? 'jobType = :jobType AND createdAt BETWEEN :start AND :end'
        : 'jobType = :jobType';
      const exprValues: Record<string, string> = { ':jobType': 'meta' };
      if (startDate && endDate) {
        exprValues[':start'] = startDate;
        exprValues[':end'] = endDate;
      }
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        IndexName: 'jobType-createdAt-index',
        KeyConditionExpression: keyExpr,
        ExpressionAttributeValues: exprValues,
        ScanIndexForward: false,
        Limit: pageSize,
        ...(nextToken ? { ExclusiveStartKey: this.parseEnrichmentNextToken(nextToken) } : {}),
      }).promise();
      const jobs = result.Items || [];
      const listNames = await this.batchGetListNames(jobs.map((j: any) => j.listId));
      const filtered = jobs.filter((j: any) => listNames[j.listId]).map((j: any) => ({ ...j, listName: listNames[j.listId] }));
      const newNextToken = result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
        : undefined;
      return { jobs: filtered, nextToken: newNextToken };
    } catch (error) {
      handleDynamoDbError(error, 'getRecentEnrichmentJobs');
      throw error;
    }
  },

  async getEnrichmentJobsByListId(
    listId: string,
    startDate?: string,
    endDate?: string,
    pageSize = 20,
    nextToken?: string,
  ): Promise<{ jobs: any[]; nextToken?: string }> {
    try {
      const keyExpr = startDate && endDate
        ? 'listId = :listId AND createdAt BETWEEN :start AND :end'
        : 'listId = :listId';
      const exprValues: Record<string, string> = { ':listId': listId };
      if (startDate && endDate) {
        exprValues[':start'] = startDate;
        exprValues[':end'] = endDate;
      }
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        IndexName: 'listId-createdAt-index',
        KeyConditionExpression: keyExpr,
        ExpressionAttributeValues: exprValues,
        ScanIndexForward: false,
        Limit: pageSize,
        ...(nextToken ? { ExclusiveStartKey: this.parseEnrichmentNextToken(nextToken) } : {}),
      }).promise();
      const jobs = (result.Items || []).filter((item: any) => item.leadId === '_meta');
      const newNextToken = result.LastEvaluatedKey
        ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64')
        : undefined;
      return { jobs, nextToken: newNextToken };
    } catch (error) {
      handleDynamoDbError(error, 'getEnrichmentJobsByListId');
      throw error;
    }
  },

  async getEnrichmentJobMeta(jobId: string): Promise<any | null> {
    try {
      const result = await dynamodb.get({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        Key: { jobId, leadId: '_meta' },
      }).promise();
      return result.Item ?? null;
    } catch (error) {
      handleDynamoDbError(error, 'getEnrichmentJobMeta');
      throw error;
    }
  },

  async getEnrichmentSnapshotsByJobId(jobId: string, limit = 200): Promise<any[]> {
    try {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-EnrichmentHistory`,
        KeyConditionExpression: 'jobId = :jobId',
        ExpressionAttributeValues: { ':jobId': jobId },
        Limit: limit + 1, // +1 to account for the _meta row
      }).promise();
      return (result.Items || []).filter((item: any) => item.leadId !== '_meta').slice(0, limit);
    } catch (error) {
      handleDynamoDbError(error, 'getEnrichmentSnapshotsByJobId');
      throw error;
    }
  },

  // ─── Enrichment Raw Cache ─────────────────────────────────────────────

  async getEnrichmentCacheItem(canonicalId: string, fieldGroup: string): Promise<any | null> {
    try {
      const result = await dynamodb.get({
        TableName: `${TABLE_PREFIX}AW-EnrichmentRawCache`,
        Key: { canonicalId, fieldGroup },
      }).promise();
      return result.Item ?? null;
    } catch (error) {
      handleDynamoDbError(error, 'getEnrichmentCacheItem');
      throw error;
    }
  },

  async putEnrichmentCacheItem(item: {
    canonicalId: string;
    fieldGroup: string;
    canonicalKey: string;
    entityKey: string;
    entityType: string;
    rawData: any;
    queryUsed: string;
    sourcesUsed: string[];
    resultCount: number;
    schemaVersion: number;
    fetchedAt: string;
    expiresAt: number;
    // Required discriminator. Forces every caller to declare which producer
    // owns this row, so a future caller cannot silently mislabel an enrich.so
    // row as a field-group row (or vice versa). Note: this used to be optional
    // with a 'field_group' default — review C1 flagged that as fragile.
    cacheType: 'field_group' | 'enrichso' | 'unipile' | 'unipile_company' | 'unipile_search_param' | 'apollo' | 'enigma';
    // Marks a cached payload with no usable signal — written with a short
    // negative TTL so it doesn't lock a lead out of re-enrichment. (WS4)
    negative?: boolean;
  }, opts?: { force?: boolean }): Promise<void> {
    try {
      // `force: true` is set by callers that explicitly asked for a fresh API
      // hit (forceRefresh=true). Without dropping the ConditionExpression,
      // those callers would burn API credits but the existing non-expired
      // row would silently win and stay stale.
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-EnrichmentRawCache`,
        Item: item,
      };
      if (!opts?.force) {
        // Only insert if item doesn't exist OR is already expired.
        // Prevents race when multiple clients simultaneously miss the same cache entry.
        params.ConditionExpression = 'attribute_not_exists(canonicalId) OR expiresAt < :now';
        params.ExpressionAttributeValues = { ':now': Math.floor(Date.now() / 1000) };
      }
      await dynamodb.put(params).promise();
    } catch (error: any) {
      if (error.code === 'ConditionalCheckFailedException') return;  // another worker won the race
      handleDynamoDbError(error, 'putEnrichmentCacheItem');
      throw error;
    }
  },

  /**
   * Targeted write for the email-validation result that avoids clobbering
   * concurrent customFields edits.
   *
   * The standard `updateLead({customFields: {...}})` path does a full SET on
   * `customFields`, so a read-modify-write race against a parallel user edit
   * can lose the user's change. This uses DDB document-path syntax to update
   * only the two leaf keys, which DDB applies atomically without touching
   * sibling keys.
   *
   * Cold-start fallback: if `enrichmentMetadata` doesn't exist on the lead
   * yet (it's lazily created), the path SET fails with ValidationException.
   * We then bootstrap the parent map and retry.
   */
  async setLeadEmailValidation(
    listId: string,
    leadId: string,
    validation: Record<string, any>,
    metadata: Record<string, any>,
  ): Promise<void> {
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    const params: any = {
      TableName: tableName,
      Key: { listId, leadId },
      UpdateExpression:
        'SET customFields.email_validation = :v, ' +
        'enrichmentMetadata.email_validation = :m, ' +
        'updatedAt = :ts',
      ExpressionAttributeValues: {
        ':v': validation,
        ':m': metadata,
        ':ts': new Date().toISOString(),
      },
      // Don't auto-create the lead if it disappeared between create and validation.
      ConditionExpression: 'attribute_exists(leadId)',
    };
    try {
      await dynamodb.update(params).promise();
      return;
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return;  // lead deleted
      // ValidationException fires when `enrichmentMetadata` doesn't exist as a map.
      if (err.code !== 'ValidationException') {
        handleDynamoDbError(err, 'setLeadEmailValidation');
        throw err;
      }
    }
    // Bootstrap missing parent maps, then retry.
    try {
      await dynamodb.update({
        TableName: tableName,
        Key: { listId, leadId },
        UpdateExpression:
          'SET customFields = if_not_exists(customFields, :emptyMap), ' +
          'enrichmentMetadata = if_not_exists(enrichmentMetadata, :emptyMap)',
        ExpressionAttributeValues: { ':emptyMap': {} },
        ConditionExpression: 'attribute_exists(leadId)',
      }).promise();
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return;
      handleDynamoDbError(err, 'setLeadEmailValidation:bootstrap');
      throw err;
    }
    try {
      await dynamodb.update(params).promise();
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return;
      handleDynamoDbError(err, 'setLeadEmailValidation:retry');
      throw err;
    }
  },

  /**
   * Conditional email-fill used by the Apollo waterfall webhook (and any other
   * path where a parallel writer might have filled the email between the read
   * and the write). The condition `attribute_not_exists(email)` ensures we
   * never overwrite an email that landed via Tier 1/2/4 in the meantime.
   *
   * Returns:
   *   { written: true }  — the conditional update applied
   *   { written: false } — the lead already has an email (no overwrite)
   */
  async setLeadEmailIfMissing(
    listId: string,
    leadId: string,
    email: string,
    enrichmentEmailMeta: Record<string, any>,
  ): Promise<{ written: boolean }> {
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    const normalizedEmail = email.trim().toLowerCase();
    if (!normalizedEmail) return { written: false };

    // ENG-2803: derive `domain` from the email like every other email write (createLead, updateLead,
    // setLeadFields), as fill-if-empty: this is a fill-if-missing write, so a domain the lead already has
    // stays. `domain` is a DynamoDB reserved keyword, hence the name placeholder (see updateLead).
    const derivedDomain = extractDomainFromEmail(normalizedEmail);
    const params: any = {
      TableName: tableName,
      Key: { listId, leadId },
      UpdateExpression:
        'SET email = :email, ' +
        'enrichmentMetadata.email = :meta, ' +
        'updatedAt = :ts' +
        (derivedDomain ? ', #derivedDomainAttr = if_not_exists(#derivedDomainAttr, :derivedDomain)' : ''),
      ...(derivedDomain ? { ExpressionAttributeNames: { '#derivedDomainAttr': 'domain' } } : {}),
      ExpressionAttributeValues: {
        ':email': normalizedEmail,
        ':meta': enrichmentEmailMeta,
        ':ts': new Date().toISOString(),
        ...(derivedDomain ? { ':derivedDomain': derivedDomain } : {}),
      },
      // Two guards:
      //   1. attribute_exists(leadId) — don't auto-create a deleted lead
      //   2. attribute_not_exists(email) — TOCTOU protection against parallel fills
      ConditionExpression: 'attribute_exists(leadId) AND attribute_not_exists(email)',
    };
    try {
      await dynamodb.update(params).promise();
      return { written: true };
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return { written: false };
      // ValidationException → enrichmentMetadata map doesn't exist yet.
      if (err.code !== 'ValidationException') {
        handleDynamoDbError(err, 'setLeadEmailIfMissing');
        throw err;
      }
    }
    // Bootstrap missing parent map, then retry.
    try {
      await dynamodb.update({
        TableName: tableName,
        Key: { listId, leadId },
        UpdateExpression: 'SET enrichmentMetadata = if_not_exists(enrichmentMetadata, :emptyMap)',
        ExpressionAttributeValues: { ':emptyMap': {} },
        ConditionExpression: 'attribute_exists(leadId)',
      }).promise();
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return { written: false };
      handleDynamoDbError(err, 'setLeadEmailIfMissing:bootstrap');
      throw err;
    }
    try {
      await dynamodb.update(params).promise();
      return { written: true };
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return { written: false };
      handleDynamoDbError(err, 'setLeadEmailIfMissing:retry');
      throw err;
    }
  },

  /**
   * ENG-2312: atomically merge ONE more event into an existing session-lead row.
   *
   * Used for every event of a session after the first (the first is the conditional create in
   * createLead). Nothing here reads the row before writing, so concurrent events cannot lose
   * each other's keys the way updateLead's full-map `SET customFields = :customFields` does:
   *
   *   1. LAST-WRITE-WINS scalars: one document-path SET per key, `customFields.#k = :v`. Keys
   *      this event does not carry are never touched (key-union across events).
   *   2. GUARDED groups (`monotonic`, one group or several): the cumulative journey / latest
   *      state. An out-of-order OLDER event must not overwrite a newer one. Each group is
   *      applied only if ITS stored counter is absent / not a number / <= the incoming one,
   *      as a ConditionExpression on the SAME UpdateItem that writes the group — the compare
   *      and the write are one atomic operation. A failed guard means "stale", not an error.
   *      Scalars and every group are separate UpdateItems on purpose: a condition fails the
   *      whole item, and a stale group must not discard the event's other (newer) fields —
   *      including another group's (a click event overtaken by a later non-click one is stale
   *      for the progress group but still the newest click data).
   *
   * Why not reuse setLeadFields: it first issues a bootstrap UpdateItem (a row created by
   * createLead always has a customFields map, so that round trip is waste), returns void
   * (this caller needs the pre-image to report updated-vs-unchanged), cannot carry a guard,
   * and syncs list.fieldNames per call — create-time list bookkeeping that ONLY the creating
   * request may do. It does share setLeadFields' rule that every attribute NAME and VALUE
   * goes through a generated placeholder: `domain`/`system`/`name` are reserved words and a
   * caller-chosen key can hold any character, and mocked-DocumentClient unit tests cannot see
   * a syntax ValidationException (this file has shipped that bug before).
   *
   * Returns exists=false when the row is gone (deleted between the caller's conditional
   * create failing and this write); the caller decides whether to re-create.
   */
  async mergeSessionLeadEvent(
    listId: string,
    leadId: string,
    plan: {
      /** Top-level attributes, last-write-wins (non-empty standard fields, lastTouch). */
      topLevel?: Record<string, any>;
      /** Top-level attributes written only if absent (firstTouch backfill, metaFbp, clientIp…). */
      topLevelIfNotExists?: Record<string, any>;
      /** customFields keys, last-write-wins, one document-path SET each. */
      customFields?: Record<string, any>;
      /** Cumulative group(s), each guarded by its own numeric counter that must not go backwards. */
      monotonic?: MonotonicPlan | MonotonicPlan[];
    },
  ): Promise<{ exists: boolean; changed: boolean; guardApplied: boolean | null }> {
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    const key = { listId, leadId };
    // Hard bound on keys per write. This endpoint is public and customFields is caller-shaped;
    // DynamoDB caps an UpdateExpression at 4KB, and an unbounded key count would turn a hostile
    // body into a ValidationException (500) instead of a bounded write. Chunked, not truncated
    // per call: the first CHUNK_SIZE go in one UpdateItem, the rest in follow-ups, up to MAX_KEYS.
    const CHUNK_SIZE = 100;
    const MAX_KEYS = 300;
    // undefined cannot be marshalled; an empty key cannot be an attribute-name placeholder value.
    // `email_validation` is the validator's alone (ENG-3401): this public endpoint can not write it, in a custom field or a cumulative group.
    const clean = (o?: Record<string, any>): Array<[string, any]> =>
      Object.entries(o ?? {}).filter(([k, v]) => k !== '' && k !== 'email_validation' && v !== undefined);

    const topLevel = clean(plan.topLevel);
    const topLevelIfNotExists = clean(plan.topLevelIfNotExists);
    let scalars = clean(plan.customFields);
    if (scalars.length > MAX_KEYS) {
      console.warn(`[mergeSessionLeadEvent] ${listId}/${leadId}: ${scalars.length} customFields keys, merging first ${MAX_KEYS}`);
      scalars = scalars.slice(0, MAX_KEYS);
    }
    const groups = (plan.monotonic ? (Array.isArray(plan.monotonic) ? plan.monotonic : [plan.monotonic]) : [])
      .map((g) => ({ ...g, entries: clean(g.fields).slice(0, CHUNK_SIZE) }))
      .filter((g) => g.entries.length > 0);
    const ts = new Date().toISOString();

    const run = async (params: any, label: string): Promise<any> => {
      try {
        return await dynamodb.update(params).promise();
      } catch (err: any) {
        if (err.code === 'ConditionalCheckFailedException') throw err; // callers interpret it
        // customFields map absent (cannot happen for a row createLead wrote; a repaired or
        // hand-edited row could): bootstrap it and retry exactly once.
        if (err.code === 'ValidationException' && /document path/i.test(String(err.message))) {
          await dynamodb.update({
            TableName: tableName, Key: key,
            UpdateExpression: 'SET #cf = if_not_exists(#cf, :empty)',
            ExpressionAttributeNames: { '#cf': 'customFields', '#lid': 'leadId' },
            ExpressionAttributeValues: { ':empty': {} },
            ConditionExpression: 'attribute_exists(#lid)',
          }).promise();
          return await dynamodb.update(params).promise();
        }
        handleDynamoDbError(err, `mergeSessionLeadEvent:${label}`);
        throw err;
      }
    };

    // ── 1. last-write-wins scalars (+ top-level + updatedAt), first chunk returns the pre-image
    const chunks: Array<Array<[string, any]>> = [];
    for (let i = 0; i < scalars.length; i += CHUNK_SIZE) chunks.push(scalars.slice(i, i + CHUNK_SIZE));
    if (chunks.length === 0) chunks.push([]);

    let before: any;
    for (let c = 0; c < chunks.length; c++) {
      const names: Record<string, string> = { '#lid': 'leadId', '#ua': 'updatedAt' };
      const values: Record<string, any> = { ':ts': ts };
      const sets: string[] = ['#ua = :ts'];
      if (c === 0) {
        topLevel.forEach(([k, v], i) => { names[`#t${i}`] = k; values[`:t${i}`] = v; sets.push(`#t${i} = :t${i}`); });
        topLevelIfNotExists.forEach(([k, v], i) => {
          names[`#n${i}`] = k; values[`:n${i}`] = v;
          sets.push(`#n${i} = if_not_exists(#n${i}, :n${i})`);
        });
      }
      if (chunks[c].length > 0) names['#cf'] = 'customFields';
      chunks[c].forEach(([k, v], i) => { names[`#k${i}`] = k; values[`:v${i}`] = v; sets.push(`#cf.#k${i} = :v${i}`); });
      try {
        const res = await run({
          TableName: tableName, Key: key,
          UpdateExpression: `SET ${sets.join(', ')}`,
          ConditionExpression: 'attribute_exists(#lid)',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ...(c === 0 ? { ReturnValues: 'ALL_OLD' } : {}),
        }, 'scalars');
        if (c === 0) before = res?.Attributes;
      } catch (err: any) {
        if (err.code === 'ConditionalCheckFailedException') return { exists: false, changed: false, guardApplied: null };
        throw err;
      }
    }

    // ── 2. guarded cumulative groups, one conditional UpdateItem each
    let guardApplied: boolean | null = null;
    const appliedGroups: Array<Array<[string, any]>> = [];
    for (const { counterKey, counter, entries } of groups) {
      const names: Record<string, string> = { '#lid': 'leadId', '#ua': 'updatedAt', '#cf': 'customFields', '#ctr': counterKey };
      const values: Record<string, any> = { ':ts': ts, ':ctr': counter, ':numType': 'N' };
      const sets: string[] = ['#ua = :ts'];
      entries.forEach(([k, v], i) => { names[`#g${i}`] = k; values[`:g${i}`] = v; sets.push(`#cf.#g${i} = :g${i}`); });
      let applied: boolean;
      try {
        await run({
          TableName: tableName, Key: key,
          UpdateExpression: `SET ${sets.join(', ')}`,
          // Written as `<= incoming`, not `<`: a retried/duplicated identical event re-applies
          // harmlessly, and equal counters mean "same point in the journey".
          // NOT attribute_type(...,N) keeps a junk (non-numeric) stored counter from freezing
          // the group forever — a string compares false against a number in DynamoDB.
          ConditionExpression:
            'attribute_exists(#lid) AND (attribute_not_exists(#cf.#ctr) OR NOT attribute_type(#cf.#ctr, :numType) OR #cf.#ctr <= :ctr)',
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
        }, 'journey');
        applied = true;
      } catch (err: any) {
        if (err.code !== 'ConditionalCheckFailedException') throw err;
        applied = false; // stale event: a newer value of this group is already stored — correct, not an error
      }
      if (applied) appliedGroups.push(entries);
      // true if ANY group applied; false only if every group was stale.
      guardApplied = (guardApplied ?? false) || applied;
    }

    // ── change detection from the atomic pre-image (no extra read)
    const differs = (a: any, b: any) => JSON.stringify(a) !== JSON.stringify(b);
    const oldCf = (before?.customFields && typeof before.customFields === 'object') ? before.customFields : {};
    let changed = false;
    for (const [k, v] of scalars) if (differs(oldCf[k], v)) { changed = true; break; }
    if (!changed) for (const entries of appliedGroups) for (const [k, v] of entries) if (differs(oldCf[k], v)) { changed = true; break; }
    if (!changed) for (const [k, v] of topLevel) if (differs(before?.[k], v)) { changed = true; break; }
    return { exists: true, changed, guardApplied };
  },

  /**
   * ENG-2326: sets top-level attributes ONLY where the row holds nothing for them: the attribute
   * is absent, '' or NULL. One UpdateItem PER KEY, each with its own ConditionExpression, so a key a
   * concurrent writer has just populated is kept (that key's write is skipped) without blocking the
   * other keys.
   *
   * Why not setLeadFields({ topLevel, ifNotExists: true }): `if_not_exists(#k, :v)` leaves an existing
   * attribute alone even when its value is '' or NULL, so a "fill the blanks" caller could never fill a
   * blank. And why not an unconditional SET: it would overwrite a value written between the caller's read
   * and this write. The condition is evaluated by DynamoDB against the stored item, so there is no
   * read-then-write window.
   *
   * `attribute_exists(leadId)` keeps a row that was deleted in the meantime from being resurrected as a
   * bare item. A skipped write (value present, or row gone) is NOT an error; the caller re-reads to see
   * what the row holds. Every attribute name and value goes through a placeholder. Blank VALUES are never
   * written (this method only fills). The primary-key attributes are refused.
   */
  async setLeadTopLevelIfBlank(
    listId: string,
    leadId: string,
    fields: Record<string, any>,
  ): Promise<{ written: string[]; kept: string[] }> {
    const written: string[] = [];
    const kept: string[] = [];
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null || v === '' || k === 'listId' || k === 'leadId' || !k) continue;
      try {
        await dynamodb.update({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          Key: { listId, leadId },
          UpdateExpression: 'SET #k = :v, #u = :ts',
          ConditionExpression:
            'attribute_exists(#pk) AND (attribute_not_exists(#k) OR #k = :empty OR attribute_type(#k, :nullType))',
          ExpressionAttributeNames: { '#k': k, '#u': 'updatedAt', '#pk': 'leadId' },
          ExpressionAttributeValues: { ':v': v, ':ts': new Date().toISOString(), ':empty': '', ':nullType': 'NULL' },
        }).promise();
        written.push(k);
      } catch (err: any) {
        if (err.code === 'ConditionalCheckFailedException') { kept.push(k); continue; }
        handleDynamoDbError(err, 'setLeadTopLevelIfBlank');
        throw err;
      }
    }
    return { written, kept };
  },

  /**
   * Atomic targeted write for bulk enrichment background jobs.
   *
   * Writes top-level scalar fields, enrichmentMetadata sub-keys, and
   * customFields sub-keys in a single DDB UpdateExpression so concurrent
   * jobs writing different keys never clobber each other (unlike the full-map
   * SET that updateLead uses for enrichmentMetadata/customFields).
   *
   * Step 1 bootstraps missing parent maps with if_not_exists so document-path
   * SETs in step 2 never hit ValidationException on cold leads.
   */
  async setLeadFields(
    listId: string,
    leadId: string,
    options: {
      topLevel?: Record<string, string>;
      enrichmentMetadata?: Record<string, any>;
      customFields?: Record<string, string>;
      /** CRM-internal bookkeeping sidecar (see updateLead's `system` param) — same
       *  atomic per-key document-path SET as customFields/enrichmentMetadata, but
       *  never triggers the customFields fieldNames sync below, since these keys
       *  must NOT show up in CSV exports or the Configure Display Fields UI. */
      system?: Record<string, any>;
      removeEnrichmentMetadataKeys?: string[];
      removeCustomFieldKeys?: string[];
      removeSystemKeys?: string[];
      /** When true, all SET clauses use if_not_exists() — atomically skips any
       *  field already present in the DB. Use for bulk enrichment paths that
       *  must never overwrite user-entered or concurrently-written data. */
      ifNotExists?: boolean;
    },
  ): Promise<void> {
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    const key = { listId, leadId };
    let safeCustomFields: Record<string, any> | undefined = options.customFields === undefined
      ? undefined
      : sanitizeCustomFields(options.customFields, { source: 'db.setLeadFields', listId, leadId });
    // ENG-3401: the email validation result is the validator's alone: an enrichment field of that name can neither replace nor clear it, and changing the
    // address binds a result that names none to the old address (the same rule as updateLead).
    if (safeCustomFields && 'email_validation' in safeCustomFields) {
      const { email_validation: _dropped, ...rest } = safeCustomFields;
      safeCustomFields = rest;
    }
    if (options.removeCustomFieldKeys) options = { ...options, removeCustomFieldKeys: options.removeCustomFieldKeys.filter((k) => k !== 'email_validation') };
    if (options.topLevel && options.topLevel.email !== undefined) {
      const existingForBinding = await this.getLeadById(listId, leadId).catch(() => null);
      const bound = validationBoundToOldAddress(existingForBinding, options.topLevel.email);
      if (bound) safeCustomFields = { ...(safeCustomFields ?? {}), email_validation: bound };
    }
    const hasMetaKeys = Object.keys(options.enrichmentMetadata ?? {}).length > 0;
    const hasCustomKeys = Object.keys(safeCustomFields ?? {}).length > 0;
    const hasSystemKeys = Object.keys(options.system ?? {}).length > 0;
    const hasTopLevel = Object.keys(options.topLevel ?? {}).length > 0;
    const hasRemoveMeta = (options.removeEnrichmentMetadataKeys ?? []).length > 0;
    const hasRemoveCustom = (options.removeCustomFieldKeys ?? []).length > 0;
    const hasRemoveSystem = (options.removeSystemKeys ?? []).length > 0;
    if (!hasTopLevel && !hasMetaKeys && !hasCustomKeys && !hasSystemKeys && !hasRemoveMeta && !hasRemoveCustom && !hasRemoveSystem) return;

    // Step 1: ensure parent maps exist so document-path SETs/REMOVEs don't throw.
    // REMOVE on a nested path (e.g. customFields.key) also requires the parent
    // map to exist — bootstrap whenever we touch either map at all.
    if (hasMetaKeys || hasCustomKeys || hasSystemKeys || hasRemoveMeta || hasRemoveCustom || hasRemoveSystem) {
      try {
        await dynamodb.update({
          TableName: tableName,
          Key: key,
          // `system` is a DynamoDB reserved keyword — confirmed live against a real
          // table (round 15/16 smoke test): using it unescaped throws
          // ValidationException, invisible to unit tests since they mock
          // dynamodb.update() and never validate expression syntax. #system placeholder
          // required wherever it appears as a top-level attribute name in an expression.
          UpdateExpression:
            'SET customFields = if_not_exists(customFields, :emptyMap), ' +
            'enrichmentMetadata = if_not_exists(enrichmentMetadata, :emptyMap), ' +
            '#system = if_not_exists(#system, :emptyMap)',
          ExpressionAttributeNames: { '#system': 'system' },
          ExpressionAttributeValues: { ':emptyMap': {} },
          ConditionExpression: 'attribute_exists(leadId)',
        }).promise();
      } catch (err: any) {
        if (err.code === 'ConditionalCheckFailedException') return;
        handleDynamoDbError(err, 'setLeadFields:bootstrap');
        throw err;
      }
    }

    // Step 2: build one combined expression — top-level, enrichmentMetadata
    // sub-keys, and customFields sub-keys all in a single DDB round-trip.
    const setClauses: string[] = ['updatedAt = :ts'];
    const removeClauses: string[] = [];
    const attrNames: Record<string, string> = {};
    const attrValues: Record<string, any> = { ':ts': new Date().toISOString() };

    const ine = options.ifNotExists ?? false;
    const topLevelChangesNameOrCompany =
      options.topLevel && (
        'firstName' in options.topLevel ||
        'lastName' in options.topLevel ||
        'company' in options.topLevel
      );
    // EVERY key goes through a generated name placeholder. DynamoDB has ~570 reserved
    // words and `domain` is one of them — a bare `SET domain = :x` throws
    // ValidationException, which unit tests cannot see because they mock dynamodb.update
    // and never validate expression syntax. That already shipped once from this file. An
    // allowlist of "the reserved ones we remembered" is the same bug waiting; escaping
    // unconditionally is the only version that cannot rot as callers add fields.
    // The VALUE placeholder is generated too, not just the name. DynamoDB restricts a
    // placeholder to [A-Za-z0-9_] after the colon, so the previous `:tl_${k}` produced a
    // syntax ValidationException for any key carrying a `-`, `.` or space — the same class
    // of failure, out of the same loop, that escaping the name was added to stop. No
    // current caller passes such a key; indexing both halves means none ever can.
    let tlIdx = 0;
    for (const [k, v] of Object.entries(options.topLevel ?? {})) {
      const i = tlIdx++;
      const nameRef = `#tl${i}`;
      const valueRef = `:tl${i}`;
      attrNames[nameRef] = k;
      attrValues[valueRef] = v;
      setClauses.push(
        ine ? `${nameRef} = if_not_exists(${nameRef}, ${valueRef})` : `${nameRef} = ${valueRef}`,
      );
    }

    // Same treatment as nameCompanyKey below: `domain` and `lifecycle` are DERIVED from
    // email, and creation derives them via buildLeadCrmFields — which is called from
    // exactly one place (createLead). Every later write of an email therefore left the row
    // half-built: in email-index but with no domain and, worse, no lifecycle, so it was
    // with neither, so nothing downstream that reads them can see it. ENG-2082 made this
    // routine, because a phone-only lead starts with no email and enrichment is exactly
    // what fills one in later.
    //
    // NB: an earlier version of this comment claimed the row becomes "invisible to
    // getLeadsByStatus(listId, lifecycle)". That is wrong and worth not repeating —
    // getLeadsByStatus queries the `status` attribute on listId-status-index and never
    // reads `lifecycle` at all. sequences.ts:228 does pass a lifecycle value into it, but
    // that is a separate defect (the two vocabularies are disjoint: status is
    // contacted/new/qualified/…, lifecycle is inbox/signed_up), filed on its own.
    if (options.topLevel && 'email' in options.topLevel && String(options.topLevel.email ?? '').trim()) {
      if (!('domain' in options.topLevel)) {
        const derivedDomain = extractDomainFromEmail(String(options.topLevel.email));
        if (derivedDomain) {
          // Name placeholder: `domain` is a DynamoDB reserved keyword. See updateLead.
          attrNames['#derivedDomainAttr'] = 'domain';
          attrValues[':derivedDomain'] = derivedDomain;
          setClauses.push(
            ine
              ? '#derivedDomainAttr = if_not_exists(#derivedDomainAttr, :derivedDomain)'
              : '#derivedDomainAttr = :derivedDomain',
          );
        }
      }
      // lifecycle is only ever BACKFILLED here, never rewritten: a lead already at paying
      // or in_deal must not be knocked back to inbox just because its address changed.
      // No lifecycle stamp — see the matching note in updateLead. A stored value
      // short-circuits askCrmService's live computation and nothing advances it.
    }

    // Recompute nameCompanyKey when firstName/lastName/company is in topLevel.
    // With ifNotExists=true the actual top-level SET is skipped for any field
    // the lead already has — we mirror that here: when the lead has an existing
    // value for a field, the merged key uses the EXISTING value, not the
    // proposed one. This keeps the key in sync with the actual stored values.
    if (topLevelChangesNameOrCompany) {
      const current = await this.getLeadById(listId, leadId) as any;
      const tl = options.topLevel!;
      const pickField = (field: 'firstName' | 'lastName' | 'company'): string => {
        const proposedVal = field in tl ? String(tl[field] ?? '') : '';
        const existingVal = current?.[field] ? String(current[field]) : '';
        if (ine) return existingVal || proposedVal;
        return field in tl ? proposedVal : existingVal;
      };
      const nck = computeNameCompanyKey(pickField('firstName'), pickField('lastName'), pickField('company'));
      if (nck) {
        attrValues[':nck'] = nck;
        setClauses.push(ine ? `nameCompanyKey = if_not_exists(nameCompanyKey, :nck)` : `nameCompanyKey = :nck`);
      } else {
        removeClauses.push('nameCompanyKey');
      }
    }

    let idx = 0;
    for (const [k, v] of Object.entries(options.enrichmentMetadata ?? {})) {
      attrNames[`#em${idx}`] = k;
      attrValues[`:em${idx}`] = v;
      setClauses.push(ine
        ? `enrichmentMetadata.#em${idx} = if_not_exists(enrichmentMetadata.#em${idx}, :em${idx})`
        : `enrichmentMetadata.#em${idx} = :em${idx}`);
      idx++;
    }

    idx = 0;
    for (const [k, v] of Object.entries(safeCustomFields ?? {})) {
      attrNames[`#cf${idx}`] = k;
      attrValues[`:cf${idx}`] = v;
      setClauses.push(ine
        ? `customFields.#cf${idx} = if_not_exists(customFields.#cf${idx}, :cf${idx})`
        : `customFields.#cf${idx} = :cf${idx}`);
      idx++;
    }

    idx = 0;
    for (const [k, v] of Object.entries(options.system ?? {})) {
      attrNames['#system'] = 'system'; // reserved keyword — must be a placeholder, see bootstrap above
      attrNames[`#sys${idx}`] = k;
      attrValues[`:sys${idx}`] = v;
      setClauses.push(ine
        ? `#system.#sys${idx} = if_not_exists(#system.#sys${idx}, :sys${idx})`
        : `#system.#sys${idx} = :sys${idx}`);
      idx++;
    }

    let rmIdx = 0;
    for (const k of options.removeEnrichmentMetadataKeys ?? []) {
      attrNames[`#rmem${rmIdx}`] = k;
      removeClauses.push(`enrichmentMetadata.#rmem${rmIdx}`);
      rmIdx++;
    }

    rmIdx = 0;
    for (const k of options.removeCustomFieldKeys ?? []) {
      attrNames[`#rmcf${rmIdx}`] = k;
      removeClauses.push(`customFields.#rmcf${rmIdx}`);
      rmIdx++;
    }

    rmIdx = 0;
    for (const k of options.removeSystemKeys ?? []) {
      attrNames['#system'] = 'system'; // reserved keyword — must be a placeholder, see bootstrap above
      attrNames[`#rmsys${rmIdx}`] = k;
      removeClauses.push(`#system.#rmsys${rmIdx}`);
      rmIdx++;
    }

    let updateExpr = 'SET ' + setClauses.join(', ');
    if (removeClauses.length > 0) updateExpr += ' REMOVE ' + removeClauses.join(', ');

    const params: any = {
      TableName: tableName,
      Key: key,
      UpdateExpression: updateExpr,
      ExpressionAttributeValues: attrValues,
      ConditionExpression: 'attribute_exists(leadId)',
    };
    if (Object.keys(attrNames).length > 0) params.ExpressionAttributeNames = attrNames;

    try {
      await dynamodb.update(params).promise();
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return;
      handleDynamoDbError(err, 'setLeadFields');
      throw err;
    }

    // Keep the parent list's fieldNames in sync. Without this, enrichment
    // writes customFields.X on the lead, the Configure Display Fields dialog
    // (which reads list.fieldNames) doesn't see X, and the user thinks the
    // enriched field "disappeared."
    //
    // We only call mergeFieldNames for TRULY-NEW keys — appending a key that
    // already exists with DDB's list_append leaves a duplicate behind. Each
    // per-lead enrichment otherwise spam-appends the same shared key (e.g.
    // "website") once per lead, leaving N copies after a list-wide run.
    // Read-then-conditional-write does have a small race window (two
    // concurrent writers seeing the same "missing" key both append once),
    // but getLeadListById dedupes on read so the UI never shows the dup.
    if (hasCustomKeys) {
      try {
        const newKeys = Object.keys(safeCustomFields ?? {}).filter((k) => k !== 'email_validation'); // a bound result is not a column to display
        const list = await this.getLeadListById(listId);
        const existing = new Set((list?.fieldNames as string[] | undefined) ?? []);
        const trulyNew = newKeys.filter(k => !existing.has(k));
        if (trulyNew.length > 0) {
          await this.mergeFieldNames(listId, trulyNew);
        }
      } catch (err) {
        // Field-name sync is best-effort — the lead write already succeeded.
        // Logging keeps the failure visible without failing the caller.
        // eslint-disable-next-line no-console
        console.warn('[setLeadFields] fieldNames sync failed:', (err as Error).message);
      }
    }
  },

  /**
   * Atomic claim-before-act lock on a single `system` sub-key: SETs it ONLY if it
   * doesn't already exist, returning whether THIS caller won the claim.
   *
   * Greptile P1 on #2291 (round 15): a stale-reclamation race in the async job
   * queue (asyncJobQueue.ts — if every heartbeat write for a claimed job fails
   * across the whole staleness window) can, in the worst case, let two instances
   * both start processing the SAME booking concurrently. Per-step completion
   * markers (setLeadFields's `system` writes) already stop a THIRD run from
   * repeating a step once one instance finishes it, but two instances racing
   * to the SAME not-yet-done step would both pass that check and both fire the
   * external side effect (a duplicate HubSpot/Attio sync call, a duplicate
   * customer alert) before either gets to write "done".
   *
   * This closes that specific gap: callers claim the step BEFORE doing the
   * side-effecting work, not after. Only one of two concurrent claimants can
   * ever win (DynamoDB's conditional write is the actual mutex — not a
   * probabilistic reduction like more retries would be), so at most one
   * instance ever performs the real side effect, regardless of how the race
   * that caused two instances to run in the first place happened.
   *
   * Callers MUST release the claim (removeSystemKeys) if the guarded work then
   * fails, or the step is wedged forever — see calendlyWebhook.ts's runStepOnce.
   */
  async claimLeadStepOnce(listId: string, leadId: string, key: string): Promise<boolean> {
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    const dynKey = { listId, leadId };
    if (!(await ensureLeadSystemMap(listId, leadId, 'claimLeadStepOnce'))) return false;

    // Greptile P1 on #2291 (round 17): the release-on-failure write in
    // calendlyWebhook.ts's runStepOnce is itself best-effort (swallows its own
    // errors) — if THAT write also fails, a bare-value claim would stay
    // 'in_progress' forever, and every future retry's claim attempt would keep
    // losing to it indefinitely: not a probability reduction problem, a
    // structural one, the same class already fixed twice this session for the
    // async queue's own staleness model. So the claim carries its own
    // timestamp and the condition below allows reclaiming an 'in_progress'
    // claim that's older than CLAIM_STALE_MS — recoverable within a bounded
    // window even if the release write is never seen again, while still
    // conservative enough (5 minutes, same order of magnitude as the queue's
    // own STALE_PROCESSING_MS) that a genuinely still-running external call
    // is never reclaimed out from under itself.
    const now = new Date().toISOString();
    const staleThreshold = new Date(Date.now() - CLAIM_STALE_MS).toISOString();
    try {
      await dynamodb.update({
        TableName: tableName,
        Key: dynKey,
        UpdateExpression: 'SET #system.#k = :claim, updatedAt = :ts',
        ExpressionAttributeNames: { '#system': 'system', '#k': key, '#status': 'status', '#claimedAt': 'claimedAt' },
        ExpressionAttributeValues: {
          ':claim': { status: 'in_progress', claimedAt: now },
          ':ts': now,
          ':inProgress': 'in_progress',
          ':staleThreshold': staleThreshold,
        },
        ConditionExpression:
          'attribute_not_exists(#system.#k) OR ' +
          '(#system.#k.#status = :inProgress AND #system.#k.#claimedAt < :staleThreshold)',
      }).promise();
      return true;
    } catch (err: any) {
      if (err.code === 'ConditionalCheckFailedException') return false;
      handleDynamoDbError(err, 'claimLeadStepOnce');
      throw err;
    }
  },

  /**
   * Creates the object `record` at `lead.system[key]` ONLY if that key is absent, returning whether THIS
   * caller created it. Unlike claimLeadStepOnce there is no stale-reclaim: an existing record is never
   * overwritten, so the single winner of two racing creators is decided by DynamoDB, not by a read.
   * False also covers a lead that does not exist.
   */
  async createLeadSystemRecordOnce(
    listId: string,
    leadId: string,
    key: string,
    record: Record<string, unknown>,
  ): Promise<boolean> {
    if (!(await ensureLeadSystemMap(listId, leadId, 'createLeadSystemRecordOnce'))) return false;
    const tableName = `${TABLE_PREFIX}AW-Leads`;
    const dynKey = { listId, leadId };
    try {
      await dynamodb.update({
        TableName: tableName,
        Key: dynKey,
        UpdateExpression: 'SET #system.#k = :rec, updatedAt = :ts',
        ExpressionAttributeNames: { '#system': 'system', '#k': key },
        ExpressionAttributeValues: { ':rec': record, ':ts': new Date().toISOString() },
        ConditionExpression: 'attribute_not_exists(#system.#k)',
      }).promise();
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      handleDynamoDbError(err, 'createLeadSystemRecordOnce');
      throw err;
    }
  },

  /**
   * ENG-2984: atomically claims a lead's stored email draft for sending. The draft itself is NOT
   * removed (a crash/deploy mid-send must not lose it); instead a send-claim timestamp is set ONLY
   * while the draft still equals `expectedDraft` and no fresh claim exists. Of two concurrent
   * senders exactly one wins; the loser gets false and must not send. A claim older than
   * `leaseMs` is treated as abandoned (crashed sender) so the user can retry. Touches only
   * `emailDraftSendClaimedAt` (no updatedAt, so no GSI re-projection).
   */
  async claimLeadEmailDraft(
    listId: string,
    leadId: string,
    expectedDraft: Record<string, unknown>,
    leaseMs: number = 5 * 60 * 1000,
  ): Promise<string | null> {
    const now = Date.now();
    // Ownership token: ISO timestamp prefix keeps the lexicographic stale-lease comparison
    // valid; the random suffix lets release() remove only this caller's claim.
    const token = `${new Date(now).toISOString()}#${randomUUID()}`;
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: { listId, leadId },
        UpdateExpression: 'SET emailDraftSendClaimedAt = :now',
        ConditionExpression:
          'emailDraft = :expected AND (attribute_not_exists(emailDraftSendClaimedAt) OR emailDraftSendClaimedAt < :staleBefore)',
        ExpressionAttributeValues: {
          ':expected': expectedDraft,
          ':now': token,
          ':staleBefore': new Date(now - leaseMs).toISOString(),
        },
      }).promise();
      return token;
    } catch (err) {
      if (isConditionalFailure(err)) return null;
      handleDynamoDbError(err, 'claimLeadEmailDraft');
      throw err;
    }
  },

  /**
   * ENG-3401: the display copy of a reply stop on a lead (the stop itself is a row of its own, services/outreachStopStore). Written only while the row exists and still
   * has the address that was read, so a copy never lands on a contact whose address changed; null removes it. False when the row changed. Touches only `outreachStop`
   * (no updatedAt, like claimLeadEmailDraft).
   */
  async setLeadOutreachStop(read: { listId: string; leadId: string; email?: string }, stop: { at: string; kind: string } | null): Promise<boolean> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: { listId: read.listId, leadId: read.leadId },
        UpdateExpression: stop ? 'SET outreachStop = :stop' : 'REMOVE outreachStop',
        ConditionExpression: `attribute_exists(leadId) AND ${read.email !== undefined ? 'email = :email' : 'attribute_not_exists(email)'}`,
        ...(stop || read.email !== undefined ? { ExpressionAttributeValues: { ...(stop ? { ':stop': stop } : {}), ...(read.email !== undefined ? { ':email': read.email } : {}) } } : {}),
      }).promise();
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      handleDynamoDbError(err, 'setLeadOutreachStop');
      throw err;
    }
  },

  /**
   * ENG-2984: after a successful send, clears the draft and the send-claim in ONE conditional
   * write — only while the claim still holds the caller's token AND the stored draft still equals
   * the draft that was sent. Returns false (nothing written) otherwise, so a draft replaced
   * mid-send or a replacement sender's claim is never removed.
   */
  async completeLeadEmailDraftSend(
    listId: string,
    leadId: string,
    token: string,
    sentDraft: Record<string, unknown>,
  ): Promise<boolean> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: { listId, leadId },
        // No updatedAt: changing the GSI range key re-projects the sparse lookup indexes, which
        // fails on legacy rows carrying "" index keys (see updateLead's self-heal). Bookkeeping
        // only, like claimLeadEmailDraft.
        UpdateExpression: 'SET emailDraft = :null REMOVE emailDraftSendClaimedAt',
        ConditionExpression: 'emailDraftSendClaimedAt = :token AND emailDraft = :sent',
        ExpressionAttributeValues: {
          ':null': null,
          ':token': token,
          ':sent': sentDraft,
        },
      }).promise();
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      handleDynamoDbError(err, 'completeLeadEmailDraftSend');
      throw err;
    }
  },

  /**
   * ENG-2984: releases a send-claim (after a failed send, or after a successful send has cleared
   * the draft). Removes the claim only while it still holds the caller's token, so a sender whose
   * lease expired cannot drop a replacement sender's claim. Idempotent; a mismatch is a no-op.
   */
  async releaseLeadEmailDraftClaim(listId: string, leadId: string, token: string): Promise<void> {
    try {
      await dynamodb.update({
        TableName: `${TABLE_PREFIX}AW-Leads`,
        Key: { listId, leadId },
        UpdateExpression: 'REMOVE emailDraftSendClaimedAt',
        ConditionExpression: 'emailDraftSendClaimedAt = :token',
        ExpressionAttributeValues: { ':token': token },
      }).promise();
    } catch (err) {
      if (isConditionalFailure(err)) return;
      handleDynamoDbError(err, 'releaseLeadEmailDraftClaim');
      throw err;
    }
  },

  /**
   * Conditional patch of the object record at `lead.system[key]`, applied in ONE UpdateItem. Returns
   * false (nothing written) when ANY condition fails, so a replayed or out-of-order caller is a clean
   * no-op rather than a partial write:
   *  - `stateIn`: the record's current `state` must be one of these (a missing record fails too);
   *  - `set`: plain field overwrites (undefined values are skipped);
   *  - `whenEquals`: fields that must currently hold exactly these values, else nothing is written;
   *  - `remove`: fields deleted from the record (absent ones are fine); a field that is also in `set` is refused;
   *  - `maxIn`: per-entry numeric maps, e.g. { lastSequence: { [callSid]: 3 } }; an entry is written only
   *    if it is higher than the stored one (or absent), otherwise the whole patch fails;
   *  - `appendNew`: values appended to a list field; if any is already in the list the whole patch fails.
   * A list named in `appendNew` must already exist on the record (the creator initialises it).
   * A `maxIn` map must exist too, but its ENTRIES need not.
   */
  async updateLeadSystemRecordIf(
    listId: string,
    leadId: string,
    key: string,
    op: LeadRecordUpdateOp,
  ): Promise<boolean> {
    if (op.stateIn.length === 0) return false; // an empty IN () is invalid syntax
    const expression = leadRecordUpdateExpression(key, op);

    try {
      await dynamodb.update({ TableName: `${TABLE_PREFIX}AW-Leads`, Key: { listId, leadId }, ...expression }).promise();
      return true;
    } catch (err) {
      if (isConditionalFailure(err)) return false;
      handleDynamoDbError(err, 'updateLeadSystemRecordIf');
      throw err;
    }
  },

  /**
   * The ids of the leads of one list whose `system[key]` record is in one of `states` and was last updated before
   * `updatedBefore` (ISO strings compare correctly as text), newest lead first (leadIds are timestamp-prefixed).
   * No index: it pages through the list's own partition, `Limit` counts the leads READ (the filter runs after the
   * read, so that count is the read cost), and it stops after `maxRead` of them. `truncated` says the list had
   * more (a false positive when the read stops exactly at `maxRead` and nothing follows: DynamoDB cannot tell without
   * another read). Eventually consistent: a caller that acts on a hit re-reads the record. `paginatedQuery` is
   * deliberately not used: it has no cap on the leads read, which is the bound this method exists to enforce.
   */
  async findLeadsBySystemRecord(
    listId: string,
    key: string,
    op: { states: string[]; updatedBefore: string; maxRead: number; has?: string[]; lacks?: string[] },
  ): Promise<{ leadIds: string[]; read: number; truncated: boolean }> {
    if (op.states.length === 0 || op.maxRead <= 0) return { leadIds: [], read: 0, truncated: false };
    // Optional field filters (the retry sweep looks for records with a deferral and no claim): same read cost, fewer hits.
    const fieldNames: Record<string, string> = {};
    const fieldFilters = [
      ...(op.has ?? []).map((f, i) => { fieldNames[`#h${i}`] = f; return `attribute_exists(#system.#k.#h${i})`; }),
      ...(op.lacks ?? []).map((f, i) => { fieldNames[`#l${i}`] = f; return `attribute_not_exists(#system.#k.#l${i})`; }),
    ];
    const leadIds: string[] = [];
    let read = 0;
    let lastKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    try {
      do {
        const result = await dynamodb.query({
          TableName: `${TABLE_PREFIX}AW-Leads`,
          KeyConditionExpression: 'listId = :listId',
          FilterExpression: `#system.#k.#state IN (${op.states.map((_, i) => `:s${i}`).join(', ')}) AND #system.#k.#updatedAt < :before${fieldFilters.map((f) => ` AND ${f}`).join('')}`,
          ProjectionExpression: 'leadId',
          ExpressionAttributeNames: { '#system': 'system', '#k': key, '#state': 'state', '#updatedAt': 'updatedAt', ...fieldNames },
          ExpressionAttributeValues: {
            ':listId': listId,
            ':before': op.updatedBefore,
            ...Object.fromEntries(op.states.map((state, i) => [`:s${i}`, state])),
          },
          ScanIndexForward: false,
          Limit: Math.min(100, op.maxRead - read),
          ...(lastKey ? { ExclusiveStartKey: lastKey } : {}),
        }).promise();
        read += result.ScannedCount ?? 0;
        for (const item of result.Items ?? []) if (typeof item.leadId === 'string') leadIds.push(item.leadId);
        lastKey = result.LastEvaluatedKey;
      } while (lastKey && read < op.maxRead);
    } catch (error) {
      handleDynamoDbError(error, 'findLeadsBySystemRecord');
      throw error;
    }
    return { leadIds, read, truncated: !!lastKey };
  },

  async deleteEnrichmentCacheByEntityKey(entityKey: string): Promise<void> {
    try {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-EnrichmentRawCache`,
        IndexName: 'entityKey-fieldGroup-index',
        KeyConditionExpression: 'entityKey = :ek',
        ExpressionAttributeValues: { ':ek': entityKey },
      }).promise();

      for (const item of result.Items ?? []) {
        await dynamodb.delete({
          TableName: `${TABLE_PREFIX}AW-EnrichmentRawCache`,
          Key: { canonicalId: item.canonicalId, fieldGroup: item.fieldGroup },
        }).promise();
      }
    } catch (error) {
      handleDynamoDbError(error, 'deleteEnrichmentCacheByEntityKey');
      throw error;
    }
  },
};

// ─── Account Memory ───────────────────────────────────────────────

// The category list lives in utils/memoryCategories.ts so emma/impl/memory.ts can check it without loading this file.
const VALID_MEMORY_CATEGORIES = MEMORY_CATEGORIES;

const ACCOUNT_MEMORY_TABLE = `${TABLE_PREFIX}AW-AccountMemory`;
const ORG_MEMORY_TABLE = `${TABLE_PREFIX}AW-OrgMemory`;

// Browser Cookies table
const BROWSER_COOKIES_TABLE = `${TABLE_PREFIX}AW-BrowserCookies`;

export const browserCookieDb = {
  async saveCookies(userId: string, cookies: any[]): Promise<void> {
    const now = new Date().toISOString();
    try {
      await dynamodb.put({
        TableName: BROWSER_COOKIES_TABLE,
        Item: {
          userId,
          domain: '__all__',
          cookies,
          updatedAt: now,
          createdAt: now,
        },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'saveBrowserCookies');
      throw error;
    }
  },

  async getCookies(userId: string): Promise<any[] | null> {
    try {
      const result = await dynamodb.get({
        TableName: BROWSER_COOKIES_TABLE,
        Key: { userId, domain: '__all__' },
      }).promise();
      return result.Item?.cookies || null;
    } catch (error) {
      handleDynamoDbError(error, 'getBrowserCookies');
      throw error;
    }
  },

  async deleteAllCookies(userId: string): Promise<void> {
    try {
      await dynamodb.delete({
        TableName: BROWSER_COOKIES_TABLE,
        Key: { userId, domain: '__all__' },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'deleteAllBrowserCookies');
      throw error;
    }
  },

  /**
   * Save a manually-imported (e.g. pasted from DevTools) cookie set for a specific
   * domain, distinct from the auto-persisted '__all__' blob. Caller is responsible
   * for normalizing `domain` (lowercase) before calling. Encrypted at rest — unlike
   * the auto-persisted blob, this is a user-supplied, already-authenticated bearer
   * credential.
   */
  async saveDomainCookies(userId: string, domain: string, cookies: any[]): Promise<void> {
    const now = new Date().toISOString();
    // Cookies from one parseCookieHeader() call all share the same synthetic expiry,
    // but take the earliest present (defensive, e.g. if callers ever mix sources) as
    // the honest floor: once ANY cookie in the set is past this, injection is a no-op
    // anyway, so surface/exclude the whole entry rather than silently keep using it.
    const expirySeconds = cookies
      .map((c) => c.expires)
      .filter((e): e is number => typeof e === 'number');
    const expiresAt = expirySeconds.length > 0
      ? new Date(Math.min(...expirySeconds) * 1000).toISOString()
      : undefined;

    try {
      await dynamodb.put({
        TableName: BROWSER_COOKIES_TABLE,
        Item: {
          userId,
          domain,
          encryptedCookies: encryptPassword(JSON.stringify(cookies), userId),
          cookieCount: cookies.length,
          ...(expiresAt ? { expiresAt } : {}),
          updatedAt: now,
          createdAt: now,
        },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'saveDomainBrowserCookies');
      throw error;
    }
  },

  /** List manually-imported cookie domains for a user — metadata only, never the encrypted values. */
  async listDomainCookies(userId: string): Promise<Array<{ domain: string; cookieCount: number; createdAt: string; expiresAt?: string; lastFailedAt?: string }>> {
    try {
      const items = await paginatedQuery(dynamodb, {
        TableName: BROWSER_COOKIES_TABLE,
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':userId': userId },
      });

      return items
        .filter((item) => item.domain !== '__all__')
        .map((item) => ({
          domain: item.domain,
          cookieCount: item.cookieCount ?? 0,
          createdAt: item.createdAt,
          ...(item.expiresAt ? { expiresAt: item.expiresAt } : {}),
          ...(item.lastFailedAt ? { lastFailedAt: item.lastFailedAt } : {}),
        }));
    } catch (error) {
      handleDynamoDbError(error, 'listDomainBrowserCookies');
      throw error;
    }
  },

  /**
   * Records that a manually-imported session for a domain failed to authenticate
   * mid-task (e.g. the site still showed a signin page after load_browser_cookies
   * injected it — the session died server-side before its synthetic expiresAt
   * floor was reached). Called by Emma's mark_browser_session_failed tool so the
   * failure is visible in Settings on the user's next visit instead of silently
   * recurring on every future run. A fresh re-import (saveDomainCookies) fully
   * overwrites the item, clearing this automatically.
   *
   * Best-effort: this is an observability signal, not a critical write. If the
   * domain was deleted out from under it (condition fails) or the update
   * otherwise errors, it's logged and swallowed rather than thrown — a failed
   * "mark as failed" call must never break the automation task that reported it.
   */
  async markDomainCookiesFailed(userId: string, domain: string): Promise<void> {
    try {
      await dynamodb.update({
        TableName: BROWSER_COOKIES_TABLE,
        Key: { userId, domain },
        ConditionExpression: 'attribute_exists(userId)',
        UpdateExpression: 'SET lastFailedAt = :now',
        ExpressionAttributeValues: { ':now': new Date().toISOString() },
      }).promise();
    } catch (error) {
      console.warn(`Failed to mark browser cookies as failed for domain "${domain}" (userId: ${userId}):`, error);
    }
  },

  async deleteDomainCookies(userId: string, domain: string): Promise<void> {
    try {
      await dynamodb.delete({
        TableName: BROWSER_COOKIES_TABLE,
        Key: { userId, domain },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'deleteDomainBrowserCookies');
      throw error;
    }
  },

  /**
   * Combined cookie set for browser-automation injection: the auto-persisted
   * '__all__' blob followed by every manually-imported per-domain entry. Order
   * matters — per-domain (deliberately human-provided) cookies are appended AFTER
   * '__all__' so they take precedence for the same site when Playwright's
   * addCookies dedups by name/domain/path (empirically verified: last entry in
   * the array wins). A per-domain entry past its `expiresAt` floor is skipped —
   * injecting it would be a guaranteed no-op, so don't waste the attempt. A
   * corrupted/undecryptable entry is likewise logged and skipped rather than
   * failing the whole load.
   *
   * Defense in depth: the read path changed from a single get() to a query()
   * to support per-domain entries, but the overwhelming majority of users
   * have never touched that feature. If the query itself fails outright
   * (throttling, a bug in this new path, etc.), fall back to the old,
   * narrower get()-based read for '__all__' — the one nearly every user's
   * automation actually depends on — rather than failing their whole task
   * because of a code path they never opted into. If THAT also fails, the
   * error is a real, visible infra problem and is allowed to propagate
   * rather than being swallowed as a silent "no cookies saved".
   */
  async getAllCookiesForUser(userId: string): Promise<any[]> {
    try {
      const items = await paginatedQuery(dynamodb, {
        TableName: BROWSER_COOKIES_TABLE,
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':userId': userId },
      });

      const allItem = items.find((item) => item.domain === '__all__');
      const combined: any[] = [...(allItem?.cookies || [])];
      const now = Date.now();

      for (const item of items) {
        if (item.domain === '__all__') continue;

        if (item.expiresAt && new Date(item.expiresAt).getTime() <= now) {
          console.warn(`Skipping expired manually-imported browser cookies for domain "${item.domain}" (userId: ${userId}, expiresAt: ${item.expiresAt})`);
          continue;
        }

        try {
          const { password: cookiesJson } = decryptPassword(item.encryptedCookies);
          combined.push(...JSON.parse(cookiesJson));
        } catch (error) {
          console.error(`Failed to decrypt/parse browser cookies for domain "${item.domain}" (userId: ${userId}):`, error);
        }
      }

      return combined;
    } catch (queryError) {
      console.warn(`getAllCookiesForUser query failed for userId ${userId}, falling back to get()-based getCookies:`, queryError);
      try {
        const fallbackCookies = await browserCookieDb.getCookies(userId);
        return fallbackCookies || [];
      } catch (fallbackError) {
        handleDynamoDbError(fallbackError, 'getAllBrowserCookiesForUser');
        throw fallbackError;
      }
    }
  },
};

// ENG-2840 (W2-1): the bounds are in utils/memoryReadLimits.ts (why a read now follows the cursor, and why these numbers).
export interface MemoryReadOptions {
  /** Hard bound on rows returned. Default: MEMORY_READ_MAX_ROWS_PROMPT. Ignored when a `limit` is passed. */
  maxRows?: number;
  /** Newest rows first (memory ids are ULIDs). Default true. Ignored when a `limit` is passed (that call keeps its old order), and
   * for a category read, whose index sorts by category, not by time. */
  newestFirst?: boolean;
  /** Do not fetch the embedding vectors at all (a projection: about 40 of every 45 KB of a row on the wire). Default false: the
   * prompt loader ranks by them. */
  omitEmbeddings?: boolean;
  /** Strongly consistent read (`ConsistentRead`), so a memory saved a moment ago is in the answer. Applies to a read of the table only:
   * a category read goes through an index, which cannot be read consistently, and ignores this. Costs twice the read capacity. */
  consistentRead?: boolean;
}

/** The bound of a read, as a whole number of at least 1 (a zero or negative bound would send DynamoDB an invalid Limit). */
function memoryReadBound(options: MemoryReadOptions): number {
  const requested = options.maxRows ?? MEMORY_READ_MAX_ROWS_PROMPT;
  // Not a number, zero or negative: the default. A fraction rounds down but never below 1.
  if (!Number.isFinite(requested) || requested <= 0) return MEMORY_READ_MAX_ROWS_PROMPT;
  return Math.max(1, Math.floor(requested));
}

/** DynamoDB returns a LastEvaluatedKey whenever the Limit was used up, even when nothing is left, so "stopped at the bound" means "there may be more". */
function warnReadStoppedAtBound(kind: 'account' | 'org', bound: number, ownerId: unknown): void {
  console.warn(`[memory] ${kind} memory read stopped at its ${bound}-row bound (there may be more rows stored) (${ownerId})`);
}

// The attributes a memory row carries (read from every row on prod on 2026-11-23). A list read that omits the embeddings names them
// all, so it fetches everything the row holds except the 1,536-number vector.
export const ACCOUNT_MEMORY_LIST_ATTRIBUTES = ['userId', 'memoryId', 'category', 'content', 'createdAt', 'updatedAt', 'sourceSessionId'] as const;
export const ORG_MEMORY_LIST_ATTRIBUTES = ['orgId', 'memoryId', 'category', 'content', 'createdAt', 'updatedAt', 'sourceUserId'] as const;

function withoutEmbeddingsProjection(attributes: readonly string[]): Pick<AWS.DynamoDB.DocumentClient.QueryInput, 'ProjectionExpression' | 'ExpressionAttributeNames'> {
  return {
    ProjectionExpression: attributes.map((_, i) => `#mp${i}`).join(', '),
    ExpressionAttributeNames: Object.fromEntries(attributes.map((name, i) => [`#mp${i}`, name])),
  };
}

function withoutEmbeddings<T extends Record<string, any>>(rows: T[]): Omit<T, 'embedding'>[] {
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name]) => name !== 'embedding')) as Omit<T, 'embedding'>);
}

/** Keep structured ads lessons out of generic relevance injection, without consuming its
 * requested limit. Scope-aware readers use adsLearningDb; malformed pages fail closed.
 *
 * `opts.maxRows` bounds a read that has no `limit`: the loop follows the cursor until the rows run out or the bound is reached
 * (it used to return after the first page that held any ordinary row). That read now reaches rows far past the first page, so one row
 * without a text `content` (nothing to show, nothing to rank) is skipped and logged instead of failing the whole list and every prompt.
 * A read WITH a `limit` still fails closed on it, exactly as before, and an item that is not a row at all (not an object, no string
 * id) always fails closed. */
async function queryOrdinaryAccountMemories(
  params: AWS.DynamoDB.DocumentClient.QueryInput,
  opts: { maxRows?: number } = {},
): Promise<any[]> {
  const rows: any[] = [];
  let query = { ...params };
  let cursor: AWS.DynamoDB.DocumentClient.Key | undefined;
  const want = params.Limit ?? opts.maxRows;
  const skipUnreadable = params.Limit === undefined && Boolean(opts.maxRows);
  const skipped: string[] = [];
  const finish = (result: any[]): any[] => {
    if (skipped.length > 0) {
      console.warn(`[memory] account memory read skipped ${skipped.length} row(s) without text content, ids ${skipped.slice(0, 5).join(', ')} (${params.ExpressionAttributeValues?.[':userId']})`);
    }
    return result;
  };
  // One page holds 40 or more rows even at the largest row size, so the page budget grows with the bound.
  const maxPages = params.Limit === undefined && opts.maxRows ? Math.max(10, Math.ceil(opts.maxRows / 30) + 10) : 10;
  for (let page = 0; page < maxPages; page++) {
    const result = await dynamodb.query({ ...query, ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      ...(want ? { Limit: want - rows.length } : {}) }).promise();
    if (result.Items !== undefined && !Array.isArray(result.Items)) throw new Error('Malformed account memory page');
    for (const item of result.Items ?? []) {
      // Not a row at all (not an object, no string id): the page itself is wrong, always fail closed.
      if (!item || typeof item !== 'object' || typeof item.memoryId !== 'string') throw new Error('Malformed account memory item');
      if (typeof item.content !== 'string') {
        if (!skipUnreadable) throw new Error('Malformed account memory item');
        skipped.push(item.memoryId);
        continue;
      }
      if (!item.memoryId.startsWith('ads-learning#')) rows.push(item);
    }
    cursor = result.LastEvaluatedKey;
    if (!params.IndexName && typeof cursor?.memoryId === 'string' && cursor.memoryId.startsWith('ads-learning#')) {
      // Learning IDs form one contiguous range. Jump over it rather than consuming an
      // arbitrary number of pages (or starving ordinary ULID memories in descending reads).
      const descending = params.ScanIndexForward === false;
      query = { ...params, KeyConditionExpression: `${params.KeyConditionExpression} AND memoryId ${descending ? '<' : '>'} :learningBoundary`,
        ExpressionAttributeValues: { ...params.ExpressionAttributeValues,
          ':learningBoundary': descending ? 'ads-learning#' : 'ads-learning#\uffff' } };
      cursor = undefined;
      if (want && rows.length >= want) {
        if (params.Limit === undefined && opts.maxRows) warnReadStoppedAtBound('account', opts.maxRows, params.ExpressionAttributeValues?.[':userId']);
        return finish(rows.slice(0, want));
      }
      continue;
    }
    // With a bound (a `limit` or `opts.maxRows`) keep reading until it is reached or the rows run out. Without one, the old rule
    // stands: the first page that holds any ordinary row is the answer.
    if (!cursor || (want ? rows.length >= want : rows.length > 0)) {
      if (cursor && params.Limit === undefined && opts.maxRows) {
        warnReadStoppedAtBound('account', opts.maxRows, params.ExpressionAttributeValues?.[':userId']);
      }
      return finish(want ? rows.slice(0, want) : rows);
    }
  }
  throw new Error('Account memory retrieval exceeded its bounded page budget; incomplete results withheld');
}

/** Org memory rows (no learning range to skip): follow the cursor until the rows run out or `maxRows` is reached. Fails closed
 * when the page budget runs out, like the account reader. */
async function queryOrgMemoryRows(params: AWS.DynamoDB.DocumentClient.QueryInput, maxRows: number): Promise<any[]> {
  const rows: any[] = [];
  let cursor: AWS.DynamoDB.DocumentClient.Key | undefined;
  const maxPages = Math.max(10, Math.ceil(maxRows / 30) + 10);
  for (let page = 0; page < maxPages; page++) {
    const result = await dynamodb.query({ ...params, ...(cursor ? { ExclusiveStartKey: cursor } : {}), Limit: maxRows - rows.length }).promise();
    if (result.Items !== undefined && !Array.isArray(result.Items)) throw new Error('Malformed org memory page');
    // No row validation here: the org reader never had any, and one odd row must not take the whole org list (or every member's prompt) down.
    rows.push(...(result.Items ?? []));
    cursor = result.LastEvaluatedKey;
    if (!cursor || rows.length >= maxRows) {
      if (cursor) warnReadStoppedAtBound('org', maxRows, params.ExpressionAttributeValues?.[':orgId']);
      return rows.slice(0, maxRows);
    }
  }
  throw new Error('Org memory retrieval exceeded its bounded page budget; incomplete results withheld');
}

export const accountMemoryDb = {
  async addMemory(
    userId: string,
    category: string,
    content: string,
    sourceSessionId?: string,
    embedding?: number[]
  ) {
    if (!VALID_MEMORY_CATEGORIES.includes(category as MemoryCategory)) {
      throw new Error(`Invalid category: ${category}. Must be one of: ${VALID_MEMORY_CATEGORIES.join(', ')}`);
    }
    if (!content || content.trim().length === 0) {
      throw new Error('Content is required');
    }
    // Counted in Unicode characters (code points), matching the `maxLength: 2000`
    // the memory tools advertise in JSON Schema and that the tool gateway
    // enforces. `content.length` counts UTF-16 code units, so it rejected 1,001
    // emoji — 1,001 characters, well inside the declared limit — turning a
    // schema-valid call into a runtime throw (ENG-821). Declared and enforced
    // have to use the same unit or the contract is a lie for astral input.
    //
    // Only ever accepts MORE than before, never less, so nothing previously
    // valid becomes invalid. Worst-case stored size roughly doubles (2,000
    // astral chars ≈ 8 KB UTF-8) — negligible against DynamoDB's 400 KB limit.
    // The other three memory guards below/above match this unit deliberately.
    assertMemoryContentWithinLimit(content);

    const { ulid } = await import('ulid');
    const now = new Date().toISOString();
    const item: Record<string, any> = {
      userId,
      memoryId: ulid(),
      category,
      content: content.trim(),
      createdAt: now,
      updatedAt: now,
    };
    if (sourceSessionId) {
      item.sourceSessionId = sourceSessionId;
    }
    // Persisted so memory can later be retrieved by semantic relevance, not just recency.
    if (embedding && embedding.length > 0) {
      item.embedding = embedding;
    }

    try {
      await dynamodb.put({ TableName: ACCOUNT_MEMORY_TABLE, Item: item }).promise();
      return item;
    } catch (error) {
      handleDynamoDbError(error, 'addMemory');
      throw error;
    }
  },

  /**
   * A call with a `limit` behaves exactly as before. A call without one now reads up to `options.maxRows` rows (default: the
   * newest MEMORY_READ_MAX_ROWS_PROMPT) by following the cursor; it used to return one page.
   */
  async getUserMemories(userId: string, category?: string, limit?: number, options: MemoryReadOptions = {}) {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = category
        ? {
          TableName: ACCOUNT_MEMORY_TABLE,
          IndexName: 'UserIdCategoryIndex',
          KeyConditionExpression: 'userId = :userId AND category = :category',
          ExpressionAttributeValues: { ':userId': userId, ':category': category },
          ...(limit ? { Limit: limit } : {}),
        }
        : {
          TableName: ACCOUNT_MEMORY_TABLE,
          KeyConditionExpression: 'userId = :userId',
          ExpressionAttributeValues: { ':userId': userId },
          ...(limit ? { Limit: limit } : {}),
          // Newest first only for an unbounded-by-limit table read: the category index sorts by category, not by time.
          ...(!limit && (options.newestFirst ?? true) ? { ScanIndexForward: false } : {}),
          ...(options.consistentRead ? { ConsistentRead: true } : {}),
        };

      // A list read that leaves the vectors out does not fetch them: a projection, not a strip after the read.
      const readParams = options.omitEmbeddings ? { ...params, ...withoutEmbeddingsProjection(ACCOUNT_MEMORY_LIST_ATTRIBUTES) } : params;
      const rows = await queryOrdinaryAccountMemories(readParams, limit ? {} : { maxRows: memoryReadBound(options) });
      return options.omitEmbeddings ? withoutEmbeddings(rows) : rows;
    } catch (error) {
      handleDynamoDbError(error, 'getUserMemories');
      throw error;
    }
  },

  async getRecentMemories(userId: string, limit: number = 20) {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: ACCOUNT_MEMORY_TABLE,
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':userId': userId },
        ScanIndexForward: false,
        Limit: limit,
      };

      return await queryOrdinaryAccountMemories(params);
    } catch (error) {
      handleDynamoDbError(error, 'getRecentMemories');
      throw error;
    }
  },

  // Backfill an embedding onto an existing memory (e.g. one written before embeddings
  // existed), so relevance retrieval pays the embedding cost at most once per memory.
  async setMemoryEmbedding(userId: string, memoryId: string, embedding: number[]) {
    try {
      await dynamodb.update({
        TableName: ACCOUNT_MEMORY_TABLE,
        Key: { userId, memoryId },
        UpdateExpression: 'SET embedding = :e',
        ExpressionAttributeValues: { ':e': embedding },
        // UpdateItem upserts: without this, a memory deleted while its embedding was being backfilled comes back as a row with no content.
        ConditionExpression: 'attribute_exists(memoryId)',
      }).promise();
    } catch (error: any) {
      // The memory was deleted in the meantime: there is nothing to backfill.
      if (error?.code === 'ConditionalCheckFailedException') return;
      handleDynamoDbError(error, 'setMemoryEmbedding');
      throw error;
    }
  },

  async updateMemory(
    userId: string,
    memoryId: string,
    updates: { content?: string; category?: string }
  ) {
    if (memoryId.startsWith('ads-learning#')) throw new Error('Use learning review to preserve audit history');
    if (updates.category && !VALID_MEMORY_CATEGORIES.includes(updates.category as MemoryCategory)) {
      throw new Error(`Invalid category: ${updates.category}. Must be one of: ${VALID_MEMORY_CATEGORIES.join(', ')}`);
    }
    if (updates.content !== undefined && updates.content.trim().length === 0) {
      throw new Error('Content cannot be empty');
    }
    // Code points, not UTF-16 code units — same unit as the declared
    // `maxLength: 2000` and the addMemory guard (ENG-821).
    if (updates.content !== undefined) assertMemoryContentWithinLimit(updates.content);

    const expressions: string[] = ['#updatedAt = :updatedAt'];
    const names: Record<string, string> = { '#updatedAt': 'updatedAt' };
    const values: Record<string, any> = { ':updatedAt': new Date().toISOString() };

    if (updates.content !== undefined) {
      expressions.push('#content = :content');
      names['#content'] = 'content';
      values[':content'] = updates.content.trim();
    }
    if (updates.category) {
      expressions.push('#category = :category');
      names['#category'] = 'category';
      values[':category'] = updates.category;
    }

    try {
      const result = await dynamodb.update({
        TableName: ACCOUNT_MEMORY_TABLE,
        Key: { userId, memoryId },
        UpdateExpression: `SET ${expressions.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        // UpdateItem upserts: without this, editing a memory deleted
        // elsewhere silently re-creates it (ENG-2404).
        ConditionExpression: 'attribute_exists(memoryId)',
        ReturnValues: 'ALL_NEW',
      }).promise();
      return result.Attributes;
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') {
        throw new MemoryNotFoundError(memoryId);
      }
      handleDynamoDbError(error, 'updateMemory');
      throw error;
    }
  },

  /** Resolves true when a row was deleted and false when there was no such memory (a delete of a missing id used to look like success). */
  async deleteMemory(userId: string, memoryId: string): Promise<boolean> {
    if (memoryId.startsWith('ads-learning#')) throw new Error('Use learning review to preserve audit history');
    try {
      const result = await dynamodb.delete({
        TableName: ACCOUNT_MEMORY_TABLE,
        Key: { userId, memoryId },
        ReturnValues: 'ALL_OLD',
      }).promise();
      return Boolean(result?.Attributes);
    } catch (error) {
      handleDynamoDbError(error, 'deleteMemory');
      throw error;
    }
  },
};

// ─── Org Memory ───────────────────────────────────────────────

export const orgMemoryDb = {
  async addMemory(
    orgId: string,
    category: string,
    content: string,
    sourceUserId?: string,
    embedding?: number[]
  ) {
    if (!VALID_MEMORY_CATEGORIES.includes(category as MemoryCategory)) {
      throw new Error(`Invalid category: ${category}. Must be one of: ${VALID_MEMORY_CATEGORIES.join(', ')}`);
    }
    if (!content || content.trim().length === 0) {
      throw new Error('Content is required');
    }
    // Code points, not UTF-16 code units — same unit as the declared
    // `maxLength: 2000` and the addMemory guard (ENG-821).
    assertMemoryContentWithinLimit(content);

    const { ulid } = await import('ulid');
    const now = new Date().toISOString();
    const item: Record<string, any> = {
      orgId,
      memoryId: ulid(),
      category,
      content: content.trim(),
      createdAt: now,
      updatedAt: now,
    };
    if (sourceUserId) {
      item.sourceUserId = sourceUserId;
    }
    // Persisted so org memory can later be retrieved by semantic relevance, not just recency.
    if (embedding && embedding.length > 0) {
      item.embedding = embedding;
    }

    try {
      await dynamodb.put({ TableName: ORG_MEMORY_TABLE, Item: item }).promise();
      return item;
    } catch (error) {
      handleDynamoDbError(error, 'addOrgMemory');
      throw error;
    }
  },

  /** Same contract as accountMemoryDb.getUserMemories: a `limit` call is unchanged; without one, the read follows the cursor up to
   * `options.maxRows` (default: the newest MEMORY_READ_MAX_ROWS_PROMPT) instead of returning one page. */
  async getOrgMemories(orgId: string, category?: string, limit?: number, options: MemoryReadOptions = {}) {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = category
        ? {
          TableName: ORG_MEMORY_TABLE,
          IndexName: 'OrgIdCategoryIndex',
          KeyConditionExpression: 'orgId = :orgId AND category = :category',
          ExpressionAttributeValues: { ':orgId': orgId, ':category': category },
          ...(limit ? { Limit: limit } : {}),
        }
        : {
          TableName: ORG_MEMORY_TABLE,
          KeyConditionExpression: 'orgId = :orgId',
          ExpressionAttributeValues: { ':orgId': orgId },
          ...(limit ? { Limit: limit } : {}),
          ...(!limit && (options.newestFirst ?? true) ? { ScanIndexForward: false } : {}),
          ...(options.consistentRead ? { ConsistentRead: true } : {}),
        };

      const readParams = options.omitEmbeddings ? { ...params, ...withoutEmbeddingsProjection(ORG_MEMORY_LIST_ATTRIBUTES) } : params;
      const rows = limit
        ? (await dynamodb.query(readParams).promise()).Items || []
        : await queryOrgMemoryRows(readParams, memoryReadBound(options));
      return options.omitEmbeddings ? withoutEmbeddings(rows) : rows;
    } catch (error) {
      handleDynamoDbError(error, 'getOrgMemories');
      throw error;
    }
  },

  async getRecentOrgMemories(orgId: string, limit: number = 20) {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: ORG_MEMORY_TABLE,
        KeyConditionExpression: 'orgId = :orgId',
        ExpressionAttributeValues: { ':orgId': orgId },
        ScanIndexForward: false,
        Limit: limit,
      };

      const result = await dynamodb.query(params).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, 'getRecentOrgMemories');
      throw error;
    }
  },

  // Backfill an embedding onto an existing org memory (see accountMemoryDb.setMemoryEmbedding).
  async setMemoryEmbedding(orgId: string, memoryId: string, embedding: number[]) {
    try {
      await dynamodb.update({
        TableName: ORG_MEMORY_TABLE,
        Key: { orgId, memoryId },
        UpdateExpression: 'SET embedding = :e',
        ExpressionAttributeValues: { ':e': embedding },
        // UpdateItem upserts: without this, a memory deleted while its embedding was being backfilled comes back as a row with no content.
        ConditionExpression: 'attribute_exists(memoryId)',
      }).promise();
    } catch (error: any) {
      // The memory was deleted in the meantime: there is nothing to backfill.
      if (error?.code === 'ConditionalCheckFailedException') return;
      handleDynamoDbError(error, 'setMemoryEmbedding');
      throw error;
    }
  },

  async updateMemory(
    orgId: string,
    memoryId: string,
    updates: { content?: string; category?: string }
  ) {
    if (updates.category && !VALID_MEMORY_CATEGORIES.includes(updates.category as MemoryCategory)) {
      throw new Error(`Invalid category: ${updates.category}. Must be one of: ${VALID_MEMORY_CATEGORIES.join(', ')}`);
    }
    if (updates.content !== undefined && updates.content.trim().length === 0) {
      throw new Error('Content cannot be empty');
    }
    // Code points, not UTF-16 code units — same unit as the declared
    // `maxLength: 2000` and the addMemory guard (ENG-821).
    if (updates.content !== undefined) assertMemoryContentWithinLimit(updates.content);

    const expressions: string[] = ['#updatedAt = :updatedAt'];
    const names: Record<string, string> = { '#updatedAt': 'updatedAt' };
    const values: Record<string, any> = { ':updatedAt': new Date().toISOString() };

    if (updates.content !== undefined) {
      expressions.push('#content = :content');
      names['#content'] = 'content';
      values[':content'] = updates.content.trim();
    }
    if (updates.category) {
      expressions.push('#category = :category');
      names['#category'] = 'category';
      values[':category'] = updates.category;
    }

    try {
      const result = await dynamodb.update({
        TableName: ORG_MEMORY_TABLE,
        Key: { orgId, memoryId },
        UpdateExpression: `SET ${expressions.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        // UpdateItem upserts: without this, editing a memory deleted
        // elsewhere silently re-creates it (ENG-2404).
        ConditionExpression: 'attribute_exists(memoryId)',
        ReturnValues: 'ALL_NEW',
      }).promise();
      return result.Attributes;
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') {
        throw new MemoryNotFoundError(memoryId);
      }
      handleDynamoDbError(error, 'updateOrgMemory');
      throw error;
    }
  },

  async getMemory(orgId: string, memoryId: string) {
    try {
      const result = await dynamodb.get({
        TableName: ORG_MEMORY_TABLE,
        Key: { orgId, memoryId },
      }).promise();
      return result.Item || null;
    } catch (error) {
      handleDynamoDbError(error, 'getOrgMemory');
      throw error;
    }
  },

  /** Resolves true when a row was deleted and false when there was no such org memory. */
  async deleteMemory(orgId: string, memoryId: string): Promise<boolean> {
    try {
      const result = await dynamodb.delete({
        TableName: ORG_MEMORY_TABLE,
        Key: { orgId, memoryId },
        ReturnValues: 'ALL_OLD',
      }).promise();
      return Boolean(result?.Attributes);
    } catch (error) {
      handleDynamoDbError(error, 'deleteOrgMemory');
      throw error;
    }
  },
};

const SOCIAL_ENGAGEMENT_MAX_RETRIES = 3;

export const socialEngagementTrackingDb = {
  async recordEngagement(tracker: {
    userId: string;
    postId: string;
    commentId?: string;        // comment URN for auto-reply actions; undefined for post engagement
    platform: string;
    ownerAccountId: string;
    engagingAccountId: string;
    actionType: string;
    scheduleId: string;
    status: 'queued' | 'completed' | 'failed';
    executedAt?: string;
    generatedText?: string;    // generated comment or reply text
    reactionType?: string;     // LLM-selected reaction type
  }): Promise<boolean> {
    try {
      const dedupId = tracker.commentId || tracker.postId;
      // Legacy compound types keep the old key format (no action suffix) for backward compat.
      // New atomic types include the action type so like and reply can coexist on the same comment.
      const isLegacyCompound = tracker.actionType === 'like_and_reply_comment' || tracker.actionType === 'comment_and_like';
      const key = isLegacyCompound
        ? `${dedupId}#${tracker.engagingAccountId}`
        : `${dedupId}#${tracker.engagingAccountId}#${tracker.actionType}`;

      if (tracker.status === 'failed') {
        // Use UPDATE + ADD to atomically increment failCount instead of overwriting it
        const setFields: string[] = [
          '#status = :status', '#platform = :platform',
          'ownerAccountId = :ownerAccountId', 'actionType = :actionType', 'scheduleId = :scheduleId',
        ];
        const exprValues: Record<string, any> = {
          ':status': 'failed',
          ':platform': tracker.platform,
          ':ownerAccountId': tracker.ownerAccountId,
          ':actionType': tracker.actionType,
          ':scheduleId': tracker.scheduleId,
          ':one': 1,
        };
        if (tracker.executedAt) { setFields.push('executedAt = :executedAt'); exprValues[':executedAt'] = tracker.executedAt; }
        if (tracker.generatedText) { setFields.push('generatedText = :generatedText'); exprValues[':generatedText'] = tracker.generatedText; }
        if (tracker.reactionType) { setFields.push('reactionType = :reactionType'); exprValues[':reactionType'] = tracker.reactionType; }

        await dynamodb.update({
          TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
          Key: { userId: tracker.userId, postId_engagingAccountId: key },
          UpdateExpression: `SET ${setFields.join(', ')} ADD failCount :one`,
          ExpressionAttributeNames: { '#status': 'status', '#platform': 'platform' },
          ExpressionAttributeValues: exprValues,
        }).promise();
      } else if (tracker.status === 'queued') {
        // Use conditional UPDATE so failCount is preserved across retries (a plain PUT
        // would reset failCount to 0, breaking the 3-retry cap), and so concurrent
        // scanner instances on multiple EB hosts cannot both claim the same slot.
        //
        // Condition: only write if the item doesn't exist yet (first scheduling) OR if
        // it's a retryable failed item (status=failed AND failCount < maxRetries).
        // If another instance already wrote a queued/completed record, return false so
        // the caller skips schedule creation — preventing duplicate replies.
        const executedAt = tracker.executedAt ?? new Date().toISOString();
        const setFields = [
          '#status = :status', '#platform = :platform',
          'ownerAccountId = :ownerAccountId', 'actionType = :actionType',
          'scheduleId = :scheduleId', 'createdAt = :createdAt', 'executedAt = :executedAt',
        ];
        const exprValues: Record<string, any> = {
          ':status': 'queued',
          ':platform': tracker.platform,
          ':ownerAccountId': tracker.ownerAccountId,
          ':actionType': tracker.actionType,
          ':scheduleId': tracker.scheduleId,
          ':createdAt': new Date().toISOString(),
          ':executedAt': executedAt,
          ':failed': 'failed',
          ':maxRetries': SOCIAL_ENGAGEMENT_MAX_RETRIES,
        };
        if (tracker.commentId) { setFields.push('commentId = :commentId'); exprValues[':commentId'] = tracker.commentId; }
        if (tracker.postId) { setFields.push('postId = :postId'); exprValues[':postId'] = tracker.postId; }
        try {
          await dynamodb.update({
            TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
            Key: { userId: tracker.userId, postId_engagingAccountId: key },
            UpdateExpression: `SET ${setFields.join(', ')}`,
            ConditionExpression: 'attribute_not_exists(postId_engagingAccountId) OR (#status = :failed AND failCount < :maxRetries)',
            ExpressionAttributeNames: { '#status': 'status', '#platform': 'platform' },
            ExpressionAttributeValues: exprValues,
          }).promise();
        } catch (condErr: any) {
          if (condErr.code === 'ConditionalCheckFailedException') {
            // Item already exists as queued/completed (or max retries reached) —
            // another instance claimed it first. Caller should skip schedule creation.
            return false;
          }
          throw condErr;
        }
      } else {
        // completed — plain PUT resets failCount intentionally on success
        await dynamodb.put({
          TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
          Item: { ...tracker, postId_engagingAccountId: key, createdAt: new Date().toISOString() },
        }).promise();
      }

      return true;
    } catch (error) {
      handleDynamoDbError(error, "recordEngagement");
      throw error;
    }
  },

  async hasEngaged(userId: string, postId: string, engagingAccountId: string, actionType?: string): Promise<boolean> {
    try {
      // For new atomic action types, check both the action-specific key (new format) and
      // the legacy compound key (old format) so existing records still block reschedules.
      const isLegacyCompound = !actionType || actionType === 'like_and_reply_comment' || actionType === 'comment_and_like';
      const keysToCheck = isLegacyCompound
        ? [`${postId}#${engagingAccountId}`]
        : [`${postId}#${engagingAccountId}#${actionType}`, `${postId}#${engagingAccountId}`];

      for (const key of keysToCheck) {
        const result = await dynamodb.query({
          TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
          KeyConditionExpression: "userId = :userId AND postId_engagingAccountId = :postId_engagingAccountId",
          // Block if already queued/completed, or if max retries reached
          FilterExpression: "#status IN (:queued, :completed) OR failCount >= :maxRetries",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: {
            ":userId": userId,
            ":postId_engagingAccountId": key,
            ":queued": "queued",
            ":completed": "completed",
            ":maxRetries": SOCIAL_ENGAGEMENT_MAX_RETRIES,
          }
        }).promise();
        if (result.Items && result.Items.length > 0) return true;
      }
      return false;
    } catch (error) {
      // Fail safe: assume already engaged on error to prevent duplicate scheduling
      handleDynamoDbError(error, "hasEngaged");
      return true;
    }
  },

  async deleteEngagement(params: {
    userId: string;
    postId: string;
    commentId?: string;
    engagingAccountId: string;
    actionType: string;
    scheduleId: string;
  }): Promise<boolean> {
    try {
      const dedupId = params.commentId || params.postId;
      const isLegacyCompound = params.actionType === 'like_and_reply_comment' || params.actionType === 'comment_and_like';
      const key = isLegacyCompound
        ? `${dedupId}#${params.engagingAccountId}`
        : `${dedupId}#${params.engagingAccountId}#${params.actionType}`;

      await dynamodb.delete({
        TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
        Key: { userId: params.userId, postId_engagingAccountId: key },
        // Only remove the queued reservation that belongs to this schedule.
        // A failed attempt can be rescheduled under a new ID before an older
        // schedule reaches cleanup; deleting by key alone would erase that
        // newer reservation and allow duplicate LinkedIn activity.
        ConditionExpression: 'scheduleId = :scheduleId AND #status = :queued',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':scheduleId': params.scheduleId,
          ':queued': 'queued',
        },
      }).promise();
      return true;
    } catch (error) {
      if ((error as any)?.code === 'ConditionalCheckFailedException') {
        return false;
      }
      handleDynamoDbError(error, "deleteEngagement");
      throw error;
    }
  },

  // Query all engagement activity for a specific account (account-wise view)
  async getEngagementsByAccount(engagingAccountId: string, options: { from?: string; to?: string } = {}): Promise<any[]> {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
        IndexName: 'EngagingAccountIndex',
        KeyConditionExpression: 'engagingAccountId = :engagingAccountId' + (options.from ? ' AND executedAt >= :from' : ''),
        ExpressionAttributeValues: {
          ':engagingAccountId': engagingAccountId,
          ...(options.from && { ':from': options.from }),
        },
      };

      if (options.to) {
        params.KeyConditionExpression = 'engagingAccountId = :engagingAccountId AND executedAt BETWEEN :from AND :to';
        params.ExpressionAttributeValues![':from'] = options.from || '0';
        params.ExpressionAttributeValues![':to'] = options.to;
      }

      const result = await dynamodb.query(params).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, 'getEngagementsByAccount');
      throw error;
    }
  },

  // Query all accounts that engaged with a specific post (post-wise view).
  // userId is required to scope results to the requesting user and prevent cross-user data leakage.
  async getEngagementsByPost(postId: string, options: { from?: string; to?: string; userId: string }): Promise<any[]> {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
        IndexName: 'PostEngagementIndex',
        KeyConditionExpression: 'postId = :postId' + (options.from ? ' AND executedAt >= :from' : ''),
        FilterExpression: 'userId = :userId',
        ExpressionAttributeValues: {
          ':postId': postId,
          ':userId': options.userId,
          ...(options.from && { ':from': options.from }),
        },
      };

      if (options.to) {
        params.KeyConditionExpression = 'postId = :postId AND executedAt BETWEEN :from AND :to';
        params.ExpressionAttributeValues![':from'] = options.from || '0';
        params.ExpressionAttributeValues![':to'] = options.to;
      }

      const result = await dynamodb.query(params).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, 'getEngagementsByPost');
      throw error;
    }
  },

  // Count comment like/reply actions already scheduled or completed for a post by a specific account.
  // Used to enforce per-post lifetime caps on comment engagement.
  async getCommentEngagementCountsForPost(postId: string, engagingAccountId: string): Promise<{ likedCount: number; repliedCount: number }> {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
        IndexName: 'PostEngagementIndex',
        KeyConditionExpression: 'postId = :postId',
        FilterExpression: 'engagingAccountId = :accountId AND attribute_exists(commentId)',
        ExpressionAttributeValues: {
          ':postId': postId,
          ':accountId': engagingAccountId,
        },
      };

      const result = await dynamodb.query(params).promise();
      const items = result.Items || [];

      const likedCount = items.filter((i: any) =>
        i.actionType === 'like_comment' || i.actionType === 'like_and_reply_comment'
      ).length;
      const repliedCount = items.filter((i: any) =>
        i.actionType === 'reply_comment' || i.actionType === 'like_and_reply_comment'
      ).length;

      return { likedCount, repliedCount };
    } catch (error) {
      handleDynamoDbError(error, 'getCommentEngagementCountsForPost');
      throw error;
    }
  },

  // Fetch the most recent N generated comment/reply texts for an account.
  // Used to inject comment history into LLM prompts to prevent repetitive outputs.
  async getRecentGeneratedTexts(engagingAccountId: string, limit: number = 10): Promise<string[]> {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: `${TABLE_PREFIX}AW-SocialEngagementTracking`,
        IndexName: 'EngagingAccountIndex',
        KeyConditionExpression: 'engagingAccountId = :engagingAccountId',
        FilterExpression: 'attribute_exists(generatedText) AND #status = :completed',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':engagingAccountId': engagingAccountId,
          ':completed': 'completed',
        },
        ScanIndexForward: false,
        Limit: limit * 3, // over-fetch to account for items without generatedText filtered out
      };

      const result = await dynamodb.query(params).promise();
      const texts = (result.Items || [])
        .map((i: any) => i.generatedText as string)
        .filter(Boolean)
        .slice(0, limit);
      return texts;
    } catch (error) {
      console.warn('[socialEngagementTrackingDb] getRecentGeneratedTexts failed, skipping history:', error);
      return [];
    }
  },
};

// ==================== Organization DB Operations ====================

const ORGS_TABLE = `${TABLE_PREFIX}AW-Organizations`;

export const orgDb = {
  /** Read-only organization listing, optionally capped for administrative diagnostics. */
  async listAll(maxItems?: number): Promise<Organization[]> {
    if (!maxItems || maxItems < 1) {
      return await paginatedScan<Organization>(dynamodb, { TableName: ORGS_TABLE });
    }

    const organizations: Organization[] = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await dynamodb.scan({
        TableName: ORGS_TABLE,
        Limit: maxItems - organizations.length,
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      }).promise();
      organizations.push(...((result.Items || []) as Organization[]));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey && organizations.length < maxItems);
    return organizations;
  },

  /**
   * Every org that holds a hot-lead caller number, as id and number only (projected). There is no index on the
   * number, so this is a scan. Callers: voice/inboundNumberIndex.ts (cached in process for 60 s) and the daily
   * stuck-record sweep (voice/stuckCallSweep.ts).
   */
  async listHotLeadCallNumbers(): Promise<Array<{ orgId: string; twilioNumber: string }>> {
    const items = await paginatedScan<{ orgId?: unknown; hotLeadCall?: { twilioNumber?: unknown } }>(dynamodb, {
      TableName: ORGS_TABLE,
      FilterExpression: 'attribute_exists(#h.#n)',
      ProjectionExpression: 'orgId, #h.#n',
      ExpressionAttributeNames: { '#h': 'hotLeadCall', '#n': 'twilioNumber' },
    });
    return items.flatMap((i) =>
      typeof i.orgId === 'string' && typeof i.hotLeadCall?.twilioNumber === 'string' ? [{ orgId: i.orgId, twilioNumber: i.hotLeadCall.twilioNumber }] : []);
  },

  /**
   * The id of every org that has ANY hot-lead config, as the id only (projected). Wider than listHotLeadCallNumbers:
   * releasing a number removes the number fields but keeps the config (calling off), so an org that released its
   * number still shows here. Same scan, same projected read; caller: the stuck-record sweep (voice/stuckCallSweep.ts).
   */
  async listHotLeadCallOrgIds(): Promise<string[]> {
    const items = await paginatedScan<{ orgId?: unknown }>(dynamodb, {
      TableName: ORGS_TABLE,
      FilterExpression: 'attribute_exists(#h)',
      ProjectionExpression: 'orgId',
      ExpressionAttributeNames: { '#h': 'hotLeadCall' },
    });
    return items.flatMap((i) => (typeof i.orgId === 'string' ? [i.orgId] : []));
  },

  async createOrg(org: Organization): Promise<Organization> {
    const params = {
      TableName: ORGS_TABLE,
      Item: org,
      ConditionExpression: "attribute_not_exists(orgId)",
    };
    await dynamodb.put(params).promise();
    return org;
  },

  // `fields` trims the read to just the listed top-level attributes (via
  // ProjectionExpression) for call sites that only need a few fields off an
  // otherwise large org record (brandGuidelines, competitors, etc). Omit it
  // to fetch the full item as before — every existing caller is unaffected.
  async getOrgById(orgId: string, fields?: string[], consistent = false): Promise<Organization | null> {
    const params: any = {
      TableName: ORGS_TABLE,
      Key: { orgId },
      ...(consistent ? { ConsistentRead: true } : {}),
    };
    if (fields && fields.length > 0) {
      const names: Record<string, string> = {};
      params.ProjectionExpression = fields
        .map((f, i) => {
          const alias = `#p${i}`;
          names[alias] = f;
          return alias;
        })
        .join(', ');
      params.ExpressionAttributeNames = names;
    }
    const result = await dynamodb.get(params).promise();
    return (result.Item as Organization) || null;
  },

  /**
   * Serialize owner-losing operations on one org.
   *
   * The "an org always keeps an owner" invariant spans MEMBER items, so no
   * single conditional write can express it: two concurrent departures each
   * read the roster, each see the other owner, and both proceed to zero.
   *
   * This makes the org item the serialization point. A caller reads
   * `ownerEpoch` alongside the roster it validated, then claims the change
   * conditionally. Whoever wins bumps the epoch; the loser's condition fails,
   * so it must re-read and re-validate against the roster the winner left
   * behind — where it will correctly find itself removing the last owner.
   *
   * No backfill: `attribute_not_exists` treats an org that has never had an
   * owner change as epoch 0, so the attribute appears on first use.
   *
   * Returns false when another departure claimed the same epoch.
   */
  async claimOwnerChange(orgId: string, expectedEpoch: number): Promise<boolean> {
    try {
      await dynamodb
        .update({
          TableName: ORGS_TABLE,
          Key: { orgId },
          UpdateExpression: "SET ownerEpoch = :next",
          ConditionExpression:
            expectedEpoch === 0
              ? "attribute_not_exists(ownerEpoch) OR ownerEpoch = :expected"
              : "ownerEpoch = :expected",
          ExpressionAttributeValues: { ":next": expectedEpoch + 1, ":expected": expectedEpoch },
        })
        .promise();
      return true;
    } catch (e: any) {
      if (e?.code === "ConditionalCheckFailedException") return false;
      throw e;
    }
  },

  /**
   * `options.condition` mirrors `userDb.updateUser`'s: an optional guard so a
   * caller doing read-modify-write on an org can refuse to clobber a value that
   * moved underneath it. Unmet conditions are rethrown verbatim so the caller
   * can tell "my guard fired" apart from a real DynamoDB fault.
   */
  async updateOrg(
    orgId: string,
    updates: Partial<Organization>,
    options?: {
      condition?: {
        expression: string;
        names?: { [key: string]: string };
        values?: { [key: string]: any };
      };
    }
  ): Promise<Organization> {
    const { orgId: _, createdAt: __, ...updatableFields } = updates;

    if (Object.keys(updatableFields).length === 0) {
      const org = await this.getOrgById(orgId);
      if (!org) throw new Error(`Organization ${orgId} not found`);
      return org;
    }

    const setExpressions: string[] = [];
    const removeExpressions: string[] = [];
    const expressionAttributeNames: Record<string, string> = {};
    const expressionAttributeValues: Record<string, any> = {};

    Object.entries(updatableFields).forEach(([key, value]) => {
      if (value === undefined) return;
      expressionAttributeNames[`#${key}`] = key;
      if (value === null) {
        // Same REMOVE-on-null convention as userDb.updateUser — needed to
        // actually clear a GSI-keyed attribute like autoJoinDomain, since
        // DynamoDB rejects SET-ing a GSI key to NULL.
        removeExpressions.push(`#${key}`);
      } else {
        setExpressions.push(`#${key} = :${key}`);
        expressionAttributeValues[`:${key}`] = value;
      }
    });

    if (setExpressions.length === 0 && removeExpressions.length === 0) {
      const org = await this.getOrgById(orgId);
      if (!org) throw new Error(`Organization ${orgId} not found`);
      return org;
    }

    // Always update updatedAt
    setExpressions.push("#updatedAt = :updatedAt");
    expressionAttributeNames["#updatedAt"] = "updatedAt";
    expressionAttributeValues[":updatedAt"] = new Date().toISOString();

    const updateExpressionParts: string[] = [];
    updateExpressionParts.push(`SET ${setExpressions.join(", ")}`);
    if (removeExpressions.length > 0) updateExpressionParts.push(`REMOVE ${removeExpressions.join(", ")}`);

    const params: any = {
      TableName: ORGS_TABLE,
      Key: { orgId },
      UpdateExpression: updateExpressionParts.join(" "),
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: "ALL_NEW" as const,
    };
    if (options?.condition) {
      params.ConditionExpression = options.condition.expression;
      Object.assign(expressionAttributeNames, options.condition.names || {});
      Object.assign(expressionAttributeValues, options.condition.values || {});
    }

    const result = await withTransactionConflictRetry(() =>
      dynamodb.update(params).promise()
    );
    return result.Attributes as Organization;
  },

  async deleteOrg(orgId: string): Promise<void> {
    await dynamodb.delete({ TableName: ORGS_TABLE, Key: { orgId } }).promise();
  },

  async getOrgMembers(orgId: string): Promise<User[]> {
    const allItems: User[] = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-Users`,
        IndexName: "OrgIdIndex",
        KeyConditionExpression: "orgId = :orgId",
        FilterExpression: "NOT begins_with(userId, :tombstone)",
        ExpressionAttributeValues: { ":orgId": orgId, ":tombstone": "deleted_" },
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      }).promise();
      for (const item of result.Items || []) {
        if (typeof item.userId === "string" && !item.userId.startsWith("deleted_")) {
          allItems.push(item as User);
        }
      }
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return allItems;
  },

  async getOrgMemberCount(orgId: string): Promise<number> {
    let total = 0;
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await dynamodb.query({
        TableName: `${TABLE_PREFIX}AW-Users`,
        IndexName: "OrgIdIndex",
        KeyConditionExpression: "orgId = :orgId",
        FilterExpression: "NOT begins_with(userId, :tombstone)",
        ExpressionAttributeValues: { ":orgId": orgId, ":tombstone": "deleted_" },
        Select: "COUNT",
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      }).promise();
      total += result.Count || 0;
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return total;
  },

  // Find the first org that has a pending invite for the given email.
  // Used at registration time to stamp pendingOrgInvite on a brand-new account.
  async getOrgWithPendingInviteForEmail(email: string): Promise<Organization | null> {
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    const normalizedEmail = email.toLowerCase();
    do {
      const result = await dynamodb.scan({
        TableName: ORGS_TABLE,
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      }).promise();
      const match = (result.Items as Organization[] || []).find(
        (org) => (org.pendingInvites || []).some((inv) => inv.email === normalizedEmail)
      );
      if (match) return match;
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return null;
  },

  // Find all orgs with auto-join enabled for the given email domain (indexed
  // query via AutoJoinDomainIndex, not a scan — this runs on every signup).
  // Used at registration time to create pending domain-join requests.
  async getOrgsWithAutoJoinDomain(domain: string): Promise<Organization[]> {
    const allItems: Organization[] = [];
    let lastEvaluatedKey: AWS.DynamoDB.DocumentClient.Key | undefined;
    do {
      const result = await dynamodb.query({
        TableName: ORGS_TABLE,
        IndexName: "AutoJoinDomainIndex",
        KeyConditionExpression: "autoJoinDomain = :domain",
        FilterExpression: "autoJoinEnabled = :enabled",
        ExpressionAttributeValues: { ":domain": domain, ":enabled": true },
        ...(lastEvaluatedKey ? { ExclusiveStartKey: lastEvaluatedKey } : {}),
      }).promise();
      allItems.push(...((result.Items as Organization[]) || []));
      lastEvaluatedKey = result.LastEvaluatedKey;
    } while (lastEvaluatedKey);
    return allItems;
  },

  // Atomically appends a domain-join request via DynamoDB's list_append,
  // rather than reading pendingDomainJoinRequests then SET-ing the whole
  // array back (a read-modify-write that loses concurrent appends/removals
  // to the same org — flagged in review). Two signups matching the same org
  // at the same instant now both land correctly instead of one clobbering
  // the other's read-modify-write.
  async addPendingDomainJoinRequest(
    orgId: string,
    request: { userId: string; email: string; requestedAt: string; requestToken: string }
  ): Promise<void> {
    await dynamodb
      .update({
        TableName: ORGS_TABLE,
        Key: { orgId },
        UpdateExpression:
          "SET pendingDomainJoinRequests = list_append(if_not_exists(pendingDomainJoinRequests, :empty), :new), updatedAt = :now",
        ExpressionAttributeValues: {
          ":empty": [],
          ":new": [request],
          ":now": new Date().toISOString(),
        },
      })
      .promise();
  },

  // Atomically removes a domain-join request by token (approve/reject),
  // via optimistic-concurrency retry rather than the read-filter-then-SET-
  // whole-array pattern this replaced — that pattern silently dropped a
  // concurrently-appended request (a new signup landing via
  // addPendingDomainJoinRequest while an owner was mid-approve on this same
  // org) or let two concurrent owner actions overwrite each other and
  // resurrect an already-processed request (flagged in review). Each retry
  // re-reads the org fresh and re-filters, conditioned on updatedAt not
  // having changed since that read; on a conflict it just retries against
  // the new state. Returns false if the token isn't found (already removed,
  // or never existed) — never throws for that case.
  async removeDomainJoinRequest(orgId: string, requestToken: string): Promise<boolean> {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const result = await dynamodb.get({ TableName: ORGS_TABLE, Key: { orgId } }).promise();
      const org = result.Item as Organization | undefined;
      if (!org) return false;

      const pending = org.pendingDomainJoinRequests || [];
      const updated = pending.filter((r) => r.requestToken !== requestToken);
      if (updated.length === pending.length) return false; // Not found.

      try {
        await dynamodb
          .update({
            TableName: ORGS_TABLE,
            Key: { orgId },
            UpdateExpression: "SET pendingDomainJoinRequests = :updated, updatedAt = :now",
            ConditionExpression: "updatedAt = :expectedUpdatedAt",
            ExpressionAttributeValues: {
              ":updated": updated,
              ":now": new Date().toISOString(),
              ":expectedUpdatedAt": org.updatedAt,
            },
          })
          .promise();
        return true;
      } catch (error: any) {
        if (error.code === "ConditionalCheckFailedException") {
          continue; // Org changed concurrently — re-read and retry.
        }
        throw error;
      }
    }
    throw new Error(`removeDomainJoinRequest: exceeded ${MAX_ATTEMPTS} retry attempts for org ${orgId}`);
  },

  // Optimistic-concurrency guard is MANDATORY: every caller does a
  // read-modify-write of the whole shareSettings document, so every caller
  // must pass the updatedAt it read (or `undefined` for a legacy org record
  // that has no updatedAt yet). An overlapping writer then surfaces as a
  // ConditionalCheckFailedException instead of a silent last-writer-wins
  // that erases the other writer's grants.
  async updateModelRoles(
    orgId: string,
    settings: import('./modelRoles').ModelRoles,
    expectedUpdatedAt: string | undefined,
  ): Promise<string> {
    const nowMs = Date.now();
    const expectedMs = expectedUpdatedAt === undefined ? Number.NaN : Date.parse(expectedUpdatedAt);
    // `updatedAt` is the compare-and-swap revision for this whole-document
    // write. It must advance even when two writes land in the same millisecond
    // (or this process's clock trails the stored revision), otherwise the next
    // stale writer can match the old token and silently overwrite this write.
    const nextUpdatedAt = new Date(
      Number.isFinite(expectedMs) && expectedMs >= nowMs ? expectedMs + 1 : nowMs,
    ).toISOString();
    await dynamodb.update({
      TableName: ORGS_TABLE,
      Key: { orgId },
      UpdateExpression: "SET modelRoles = :s, updatedAt = :u",
      ConditionExpression:
        expectedUpdatedAt !== undefined
          ? "attribute_exists(orgId) AND updatedAt = :expected"
          : "attribute_exists(orgId) AND attribute_not_exists(updatedAt)",
      ExpressionAttributeValues: {
        ":s": settings,
        ":u": nextUpdatedAt,
        ...(expectedUpdatedAt !== undefined ? { ":expected": expectedUpdatedAt } : {}),
      },
    }).promise();
    return nextUpdatedAt;
  },

  async updateShareSettings(
    orgId: string,
    settings: OrgShareSettings,
    expectedUpdatedAt: string | undefined,
  ): Promise<string> {
    const nowMs = Date.now();
    const expectedMs = expectedUpdatedAt === undefined ? Number.NaN : Date.parse(expectedUpdatedAt);
    // `updatedAt` is the compare-and-swap revision for this whole-document
    // write. It must advance even when two writes land in the same millisecond
    // (or this process's clock trails the stored revision), otherwise the next
    // stale writer can match the old token and silently overwrite this write.
    const nextUpdatedAt = new Date(
      Number.isFinite(expectedMs) && expectedMs >= nowMs ? expectedMs + 1 : nowMs,
    ).toISOString();
    await dynamodb.update({
      TableName: ORGS_TABLE,
      Key: { orgId },
      UpdateExpression: "SET shareSettings = :s, updatedAt = :u",
      ConditionExpression:
        expectedUpdatedAt !== undefined
          ? "updatedAt = :expected"
          : "attribute_not_exists(updatedAt)",
      ExpressionAttributeValues: {
        ":s": settings,
        ":u": nextUpdatedAt,
        ...(expectedUpdatedAt !== undefined ? { ":expected": expectedUpdatedAt } : {}),
      },
    }).promise();
    return nextUpdatedAt;
  },

  async pruneEditorListsForUser(orgId: string, removedUserId: string): Promise<void> {
    const MAX_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const got = await dynamodb.get({
        TableName: ORGS_TABLE,
        Key: { orgId },
      }).promise();
      const org = got.Item as Organization | undefined;
      if (!org?.shareSettings) return;
      const ss = org.shareSettings;
      const strip = (arr: string[]) => arr.filter((uid) => uid !== removedUserId);
      const next: OrgShareSettings = {
        knowledgeBase:     { ...ss.knowledgeBase,     editors: strip(ss.knowledgeBase.editors) },
        htmlTemplates:     { ...ss.htmlTemplates,     editors: strip(ss.htmlTemplates.editors) },
        landingPages:      { ...ss.landingPages,      editors: strip(ss.landingPages.editors) },
        workPlans:         { ...ss.workPlans,         editors: strip(ss.workPlans.editors) },
        skills:            { ...ss.skills,            editors: strip(ss.skills.editors) },
        analytics:         { ...(ss.analytics ?? { enabled: false, editors: [] }), editors: strip((ss.analytics?.editors) ?? []) },
        crm:               { ...(ss.crm ?? { enabled: true, editors: [] }), editors: strip((ss.crm?.editors) ?? []) },
        brandGuidelines:   { editors: strip(ss.brandGuidelines.editors) },
        marketingStrategy: { editors: strip(ss.marketingStrategy.editors) },
      };
      try {
        await this.updateShareSettings(orgId, next, org.updatedAt);
        return;
      } catch (error: any) {
        if (error.code === "ConditionalCheckFailedException") {
          continue; // Org changed concurrently — re-read and retry.
        }
        throw error;
      }
    }
    throw new Error(`pruneEditorListsForUser: exceeded ${MAX_ATTEMPTS} retry attempts for org ${orgId}`);
  },


  /**
   * Persist an encrypted secret value to the org record.
   * Uses an atomic UpdateExpression so it does not clobber other secrets.
   */
  async setOrgSecret(orgId: string, key: string, encryptedValue: string): Promise<void> {
    const params = {
      TableName: ORGS_TABLE,
      Key: { orgId },
      UpdateExpression: "SET #secrets.#key = :val, #updatedAt = :updatedAt",
      ExpressionAttributeNames: {
        "#secrets": "secrets",
        "#key": key,
        "#updatedAt": "updatedAt",
      },
      ExpressionAttributeValues: {
        ":val": encryptedValue,
        ":updatedAt": new Date().toISOString(),
      },
      // If secrets map doesn't exist yet, the nested set will fail.
      // We use a conditional expression + fallback to initialise the map.
      ConditionExpression: "attribute_exists(#secrets)",
    };

    try {
      await dynamodb.update(params).promise();
    } catch (err: any) {
      if (err.code === "ConditionalCheckFailedException") {
        // secrets map does not exist — create it now
        await dynamodb.update({
          TableName: ORGS_TABLE,
          Key: { orgId },
          UpdateExpression: "SET #secrets = :secretsMap, #updatedAt = :updatedAt",
          ExpressionAttributeNames: {
            "#secrets": "secrets",
            "#updatedAt": "updatedAt",
          },
          ExpressionAttributeValues: {
            ":secretsMap": { [key]: encryptedValue },
            ":updatedAt": new Date().toISOString(),
          },
        }).promise();
      } else {
        throw err;
      }
    }
  },

  /**
   * Write an org secret only if that key is not already set — the check and the
   * write are one conditional update, so a concurrent writer is never clobbered.
   * Returns false when the key already exists.
   */
  async setOrgSecretIfAbsent(orgId: string, key: string, encryptedValue: string): Promise<boolean> {
    const names = { "#secrets": "secrets", "#key": key, "#updatedAt": "updatedAt" };
    try {
      await dynamodb.update({
        TableName: ORGS_TABLE,
        Key: { orgId },
        UpdateExpression: "SET #secrets.#key = :val, #updatedAt = :updatedAt",
        ConditionExpression: "attribute_exists(#secrets) AND attribute_not_exists(#secrets.#key)",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ":val": encryptedValue, ":updatedAt": new Date().toISOString() },
      }).promise();
      return true;
    } catch (err: any) {
      if (err.code !== "ConditionalCheckFailedException") throw err;
    }
    // Either the key exists (done) or the secrets map is missing (create it, still conditionally).
    try {
      await dynamodb.update({
        TableName: ORGS_TABLE,
        Key: { orgId },
        UpdateExpression: "SET #secrets = :secretsMap, #updatedAt = :updatedAt",
        ConditionExpression: "attribute_not_exists(#secrets)",
        ExpressionAttributeNames: { "#secrets": "secrets", "#updatedAt": "updatedAt" },
        ExpressionAttributeValues: { ":secretsMap": { [key]: encryptedValue }, ":updatedAt": new Date().toISOString() },
      }).promise();
      return true;
    } catch (err: any) {
      if (err.code === "ConditionalCheckFailedException") return false;
      throw err;
    }
  },

  /**
   * Retrieve a single encrypted secret from the org record.
   * Returns null if the org doesn't exist or the key is absent.
   */
  async getOrgSecret(orgId: string, key: string): Promise<string | null> {
    const org = await this.getOrgById(orgId);
    if (!org?.secrets) return null;
    return (org.secrets as Record<string, string>)[key] ?? null;
  },

  /**
   * Remove a single secret key from the org record. Idempotent; throws on real failures.
   */
  async removeOrgSecret(orgId: string, key: string): Promise<void> {
    try {
      await dynamodb.update({
        TableName: ORGS_TABLE,
        Key: { orgId },
        UpdateExpression: "REMOVE #secrets.#key SET #updatedAt = :updatedAt",
        ExpressionAttributeNames: {
          "#secrets": "secrets",
          "#key": key,
          "#updatedAt": "updatedAt",
        },
        ExpressionAttributeValues: {
          ":updatedAt": new Date().toISOString(),
        },
      }).promise();
    } catch (err: any) {
      // Removing an absent key is a no-op in DynamoDB. The only "already absent" error is the
      // whole secrets map missing (invalid document path); anything else is a real failure
      // the caller must see rather than report as a successful disconnect.
      if (err?.code === "ValidationException" && /document path/i.test(err?.message ?? "")) return;
      throw err;
    }
  },
};

// ─── Schedule Templates ──────────────────────────────────────────────────────

export const scheduleTemplateDb = {
  async createTemplate(template: {
    templateId: string;
    createdBy: string;
    name: string;
    description?: string;
    category: string;
    visibility: 'system' | 'private' | 'public' | 'pending_review';
    startingMessage: string;
    variables?: Array<{ name: string; description?: string; type?: 'text' | 'long_text' | 'file' }>;
    keywords?: string[];
    requiredFunctionCalls?: string[];
    functionCallMinCalls?: { [functionName: string]: number };
    suggestedFrequency?: string;
    frequencyIntervalDays?: number;
    emailNotifications?: string[];
    dailyDigest?: boolean;
    llmModel?: string;
    usageCount?: number;
    reviewFeedback?: string;
    createdAt: string;
    updatedAt: string;
  }, opts: {
    /**
     * ENG-1722: refuse to overwrite an existing row with this `templateId`.
     *
     * The seed script used to check-then-create with a freshly generated id on
     * every run, so two concurrent runs could both observe "absent" and create
     * DUPLICATE system templates — each visible to every customer — which is
     * exactly the idempotence contract the seed is supposed to hold (CodeRabbit).
     * A stable id plus this condition makes the create itself the uniqueness
     * check, so there is no window between the two.
     *
     * On a collision the thrown error carries `alreadyExists`, which a seeder can
     * treat as success rather than as a fault.
     */
    onlyIfAbsent?: boolean;
  } = {}) {
    try {
      const params: any = {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
        Item: template,
        ...(opts.onlyIfAbsent ? { ConditionExpression: 'attribute_not_exists(templateId)' } : {}),
      };
      await dynamodb.put(params).promise();
      return template;
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') {
        const exists: any = new Error(`Schedule template ${template.templateId} already exists`);
        exists.alreadyExists = true;
        throw exists;
      }
      handleDynamoDbError(error, "createTemplate");
    }
  },

  async getTemplateById(templateId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
        Key: { templateId },
      };
      const result = await dynamodb.get(params).promise();
      return result.Item;
    } catch (error) {
      handleDynamoDbError(error, "getTemplateById");
    }
  },

  async getTemplatesByCreator(createdBy: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
        IndexName: 'CreatedByIndex',
        KeyConditionExpression: 'createdBy = :createdBy',
        ExpressionAttributeValues: { ':createdBy': createdBy },
      };
      return await paginatedQuery(dynamodb, params);
    } catch (error) {
      handleDynamoDbError(error, "getTemplatesByCreator");
      return [];
    }
  },

  async getTemplatesByVisibility(visibility: string, category?: string) {
    try {
      let keyCondition = 'visibility = :visibility';
      const expressionValues: any = { ':visibility': visibility };

      if (category) {
        keyCondition += ' AND category = :category';
        expressionValues[':category'] = category;
      }

      const params = {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
        IndexName: 'VisibilityCategoryIndex',
        KeyConditionExpression: keyCondition,
        ExpressionAttributeValues: expressionValues,
      };
      return await paginatedQuery(dynamodb, params);
    } catch (error) {
      handleDynamoDbError(error, "getTemplatesByVisibility");
      return [];
    }
  },

  async updateTemplate(
    templateId: string,
    updates: Partial<{
      name: string;
      description: string;
      category: string;
      visibility: 'system' | 'private' | 'public' | 'pending_review';
      startingMessage: string;
      variables: Array<{ name: string; description?: string; type?: 'text' | 'long_text' | 'file' }>;
      keywords: string[];
      requiredFunctionCalls: string[];
      functionCallMinCalls: { [functionName: string]: number };
      suggestedFrequency: string;
      frequencyIntervalDays: number;
      emailNotifications: string[];
      dailyDigest: boolean;
      llmModel: string;
      usageCount: number;
      reviewFeedback: string;
      updatedAt: string;
    }>,
    opts: {
      /**
       * ENG-1716: compare-and-swap on the stored `visibility`. When supplied, the
       * update only lands if the row still carries this value — i.e. nothing has
       * changed the template's visibility since the caller read it and decided the
       * write was authorized.
       *
       * Needed because that decision is made against a SNAPSHOT: the owner route
       * authorizes `pending_review -> private` from the row it just read, while the
       * admin approval path reads `pending_review` and writes `public`. Without the
       * condition an in-flight owner write silently overwrites the approval
       * (CodeRabbit on PR #2810). Pass the empty string to require the attribute to
       * be ABSENT, which is how legacy rows with no visibility read.
       *
       * On a lost race the thrown error carries `preconditionFailed` so the caller
       * can report a conflict instead of pretending the write landed. Omit it for
       * unconditional updates — behaviour is unchanged.
       */
      expectedVisibility?: string;
    } = {}
  ) {
    try {
      const updateExpressions: string[] = [];
      const expressionAttributeNames: { [key: string]: string } = {};
      const expressionAttributeValues: { [key: string]: any } = {};

      Object.entries(updates).forEach(([key, value]) => {
        updateExpressions.push(`#${key} = :${key}`);
        expressionAttributeNames[`#${key}`] = key;
        expressionAttributeValues[`:${key}`] = value;
      });

      if (updateExpressions.length === 0) return;

      let conditionExpression: string | undefined;
      if (opts.expectedVisibility !== undefined) {
        expressionAttributeNames['#expectedVisibility'] = 'visibility';
        if (opts.expectedVisibility === '') {
          conditionExpression = 'attribute_not_exists(#expectedVisibility)';
        } else {
          conditionExpression = '#expectedVisibility = :expectedVisibility';
          expressionAttributeValues[':expectedVisibility'] = opts.expectedVisibility;
        }
      }

      const params = {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
        Key: { templateId },
        UpdateExpression: `SET ${updateExpressions.join(', ')}`,
        ExpressionAttributeNames: expressionAttributeNames,
        ExpressionAttributeValues: expressionAttributeValues,
        ...(conditionExpression ? { ConditionExpression: conditionExpression } : {}),
        ReturnValues: 'ALL_NEW' as const,
      };

      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error: any) {
      // A lost CAS is an expected outcome, not a database fault — surface it as a
      // conflict the caller can report rather than swallowing it as a failed write.
      if (error?.code === 'ConditionalCheckFailedException') {
        const conflict: any = new Error('Template visibility changed since it was read');
        conflict.preconditionFailed = true;
        throw conflict;
      }
      handleDynamoDbError(error, "updateTemplate");
    }
  },

  async deleteTemplate(templateId: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
        Key: { templateId },
      };
      await dynamodb.delete(params).promise();
    } catch (error) {
      handleDynamoDbError(error, "deleteTemplate");
    }
  },

  async incrementUsageCount(templateId: string, userId?: string) {
    try {
      const params = {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
        Key: { templateId },
        UpdateExpression: 'SET usageCount = if_not_exists(usageCount, :zero) + :one, updatedAt = :now',
        ExpressionAttributeValues: {
          ':zero': 0,
          ':one': 1,
          ':now': new Date().toISOString(),
        },
        ReturnValues: 'ALL_NEW' as const,
      };
      if (isEvaluationUser(userId)) {
        const { ReturnValues: _returnValues, ...update } = params;
        await writeWithEvaluationGuard(dynamodb, userId, TABLE_PREFIX, { Update: update });
        const result = await dynamodb.get({ TableName: params.TableName, Key: params.Key, ConsistentRead: true }).promise();
        return result.Item;
      }
      const result = await dynamodb.update(params).promise();
      return result.Attributes;
    } catch (error) {
      handleDynamoDbError(error, "incrementUsageCount");
    }
  },

  async getAllTemplates() {
    try {
      return await paginatedScan(dynamodb, {
        TableName: `${TABLE_PREFIX}AW-ScheduleTemplates`,
      });
    } catch (error) {
      handleDynamoDbError(error, "getAllTemplates");
      return [];
    }
  },
};

const OAUTH_SESSIONS_TABLE = `${TABLE_PREFIX}AW-OAuthSessions`;

export interface PendingOAuthSession {
  sessionId: string;
  userId: string;
  provider: 'hubspot' | 'fathom';
  payload: unknown;
}

export const oauthSessionDb = {
  async save(session: {
    sessionId: string;
    userId: string;
    access_token: string;
    expires_in?: number;
    /** Scopes REQUESTED during the OAuth dialog. Not a capability signal. */
    scopes: string[];
    /** Scopes actually GRANTED, when the provider could tell us (ENG-629). */
    granted_scopes?: string[];
    /** Whether at least one Facebook Page is accessible, when probed (ENG-2232). */
    has_meta_pages?: boolean;
    /**
     * The accessible Facebook Page ids themselves, when probed (ENG-2232).
     * Lets /connect-ad-accounts cross-check each selected ad account's
     * existing ads against the actual set, instead of just the boolean —
     * without re-fetching Pages once per ad account in that loop.
     */
    meta_page_ids?: string[];
    flow: string;
  } | PendingOAuthSession): Promise<void> {
    const TEN_MINUTES_SECONDS = 10 * 60;
    const ttl = Math.floor(Date.now() / 1000) + TEN_MINUTES_SECONDS;
    try {
      await dynamodb.put({
        TableName: OAUTH_SESSIONS_TABLE,
        Item: { ...session, ttl },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'oauthSessionDb.save');
    }
  },

  /** Atomically return and burn a live provider session; TTL deletion is asynchronous. */
  async consume(sessionId: string, userId: string, provider: PendingOAuthSession['provider']): Promise<PendingOAuthSession | null> {
    try {
      const result = await dynamodb.delete({
        TableName: OAUTH_SESSIONS_TABLE,
        Key: { sessionId },
        ConditionExpression: 'userId = :userId AND #provider = :provider AND #ttl > :now',
        ExpressionAttributeNames: { '#provider': 'provider', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':userId': userId, ':provider': provider, ':now': Math.floor(Date.now() / 1000) },
        ReturnValues: 'ALL_OLD',
      }).promise();
      return (result.Attributes as PendingOAuthSession | undefined) ?? null;
    } catch (error: any) {
      if (error?.code === 'ConditionalCheckFailedException') return null;
      handleDynamoDbError(error, 'oauthSessionDb.consume');
      throw error;
    }
  },

  async get(sessionId: string, userId: string): Promise<{
    userId: string;
    access_token: string;
    expires_in?: number;
    scopes: string[];
    granted_scopes?: string[];
    has_meta_pages?: boolean;
    meta_page_ids?: string[];
    flow: string;
  } | null> {
    try {
      const result = await dynamodb.get({
        TableName: OAUTH_SESSIONS_TABLE,
        Key: { sessionId },
      }).promise();
      if (!result.Item) return null;
      if (result.Item.userId !== userId) return null;
      return result.Item as any;
    } catch (error) {
      handleDynamoDbError(error, 'oauthSessionDb.get');
      return null;
    }
  },

  async delete(sessionId: string): Promise<void> {
    try {
      await dynamodb.delete({
        TableName: OAUTH_SESSIONS_TABLE,
        Key: { sessionId },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'oauthSessionDb.delete');
    }
  },
};

const TEMP_EMAILS_TABLE = `${TABLE_PREFIX}AW-TempEmails`;

export const tempEmailDb = {
  async save(email: {
    emailId: string;
    toAddress: string;
    fromAddress: string;
    subject: string;
    text?: string;
    receivedAt: string;
  }) {
    try {
      const ttlSeconds = Math.floor(Date.now() / 1000) + 3600; // 1 hour TTL
      await dynamodb.put({
        TableName: TEMP_EMAILS_TABLE,
        Item: {
          emailId: email.emailId,
          toAddress: email.toAddress.toLowerCase(),
          fromAddress: email.fromAddress,
          subject: email.subject || '',
          text: email.text || '',
          receivedAt: email.receivedAt,
          ttl: ttlSeconds,
        },
      }).promise();
    } catch (error) {
      handleDynamoDbError(error, "tempEmailDb.save");
    }
  },

  async getByAddress(toAddress: string, since?: string): Promise<any[]> {
    try {
      const params: AWS.DynamoDB.DocumentClient.QueryInput = {
        TableName: TEMP_EMAILS_TABLE,
        IndexName: 'ToAddressIndex',
        KeyConditionExpression: since
          ? 'toAddress = :addr AND receivedAt >= :since'
          : 'toAddress = :addr',
        ExpressionAttributeValues: {
          ':addr': toAddress.toLowerCase(),
          ...(since ? { ':since': since } : {}),
        },
        ScanIndexForward: false,
        Limit: 20,
      };
      const result = await dynamodb.query(params).promise();
      return result.Items || [];
    } catch (error) {
      handleDynamoDbError(error, "tempEmailDb.getByAddress");
      return [];
    }
  },
};

// ─── Test Accounts ────────────────────────────────────────────────────────────

const TEST_ACCOUNTS_TABLE = `${TABLE_PREFIX}AW-TestAccounts`;

export interface TestAccount {
  accountId: string;
  userId: string;
  domain: string;
  siteUrl: string;
  email: string;
  password: string;
  notes?: string;
  source: 'manual' | 'auto-created';
  createdAt: string;
  updatedAt: string;
}

export const testAccountsDb = {
  async create(
    userId: string,
    data: { domain: string; siteUrl: string; email: string; password: string; notes?: string; source?: 'manual' | 'auto-created' }
  ): Promise<TestAccount> {
    const { ulid } = await import('ulid');
    const now = new Date().toISOString();
    const item: TestAccount = {
      accountId: ulid(),
      userId,
      domain: data.domain.toLowerCase(),
      siteUrl: data.siteUrl,
      email: data.email,
      password: data.password,
      notes: data.notes,
      source: data.source ?? 'manual',
      createdAt: now,
      updatedAt: now,
    };
    if (!item.notes) delete item.notes;
    try {
      await dynamodb.put({ TableName: TEST_ACCOUNTS_TABLE, Item: item }).promise();
      return item;
    } catch (error) {
      handleDynamoDbError(error, 'testAccountsDb.create');
      throw error;
    }
  },

  async getByUserId(userId: string): Promise<TestAccount[]> {
    try {
      const result = await dynamodb.query({
        TableName: TEST_ACCOUNTS_TABLE,
        IndexName: 'UserIdIndex',
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':userId': userId },
        ScanIndexForward: false,
      }).promise();
      return (result.Items || []) as TestAccount[];
    } catch (error) {
      handleDynamoDbError(error, 'testAccountsDb.getByUserId');
      throw error;
    }
  },

  async getById(accountId: string): Promise<TestAccount | undefined> {
    try {
      const result = await dynamodb.get({
        TableName: TEST_ACCOUNTS_TABLE,
        Key: { accountId },
      }).promise();
      return result.Item as TestAccount | undefined;
    } catch (error) {
      handleDynamoDbError(error, 'testAccountsDb.getById');
      throw error;
    }
  },

  async getByDomain(userId: string, domain: string): Promise<TestAccount[]> {
    try {
      const result = await dynamodb.query({
        TableName: TEST_ACCOUNTS_TABLE,
        IndexName: 'UserIdDomainIndex',
        KeyConditionExpression: 'userId = :userId AND #domain = :domain',
        ExpressionAttributeNames: { '#domain': 'domain' },
        ExpressionAttributeValues: { ':userId': userId, ':domain': domain.toLowerCase() },
      }).promise();
      return (result.Items || []) as TestAccount[];
    } catch (error) {
      handleDynamoDbError(error, 'testAccountsDb.getByDomain');
      throw error;
    }
  },

  async update(
    accountId: string,
    updates: Partial<Pick<TestAccount, 'email' | 'password' | 'notes' | 'siteUrl'>>
  ): Promise<TestAccount | undefined> {
    const expressions: string[] = ['#updatedAt = :updatedAt'];
    const names: Record<string, string> = { '#updatedAt': 'updatedAt' };
    const values: Record<string, any> = { ':updatedAt': new Date().toISOString() };

    if (updates.email !== undefined) { expressions.push('#email = :email'); names['#email'] = 'email'; values[':email'] = updates.email; }
    if (updates.password !== undefined) { expressions.push('#password = :password'); names['#password'] = 'password'; values[':password'] = updates.password; }
    if (updates.siteUrl !== undefined) { expressions.push('#siteUrl = :siteUrl'); names['#siteUrl'] = 'siteUrl'; values[':siteUrl'] = updates.siteUrl; }
    if (updates.notes !== undefined) { expressions.push('#notes = :notes'); names['#notes'] = 'notes'; values[':notes'] = updates.notes; }

    try {
      const result = await dynamodb.update({
        TableName: TEST_ACCOUNTS_TABLE,
        Key: { accountId },
        UpdateExpression: `SET ${expressions.join(', ')}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
        ReturnValues: 'ALL_NEW',
      }).promise();
      return result.Attributes as TestAccount | undefined;
    } catch (error) {
      handleDynamoDbError(error, 'testAccountsDb.update');
      throw error;
    }
  },

  async delete(accountId: string): Promise<void> {
    try {
      await dynamodb.delete({ TableName: TEST_ACCOUNTS_TABLE, Key: { accountId } }).promise();
    } catch (error) {
      handleDynamoDbError(error, 'testAccountsDb.delete');
      throw error;
    }
  },
};
