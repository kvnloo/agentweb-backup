/**
 * ENG-2303 P3 — guarded Meta writes for external MCP agents (lifts ENG-2268 D2 for a
 * narrow surface, per Harsha 2026-10-12).
 *
 * Allowed: CAMPAIGN / AD_SET / AD  CREATE, and UPDATE of status (ACTIVE|PAUSED), budget, and
 * (ENG-2913) post-launch edits: CAMPAIGN bid_strategy/spend_cap, AD_SET bid_amount/
 * bid_strategy/targeting/start_time/end_time, AD creative swap (creative_id), and name on all three (ENG-2960). Every
 * UPDATE preview shows a before → after field diff and the read-back verifies every field.
 * Still excluded here: COPY_AD, RETAG_UTM, launch_*. ARCHIVE / DELETE / COPY are their own guarded
 * path (ENG-2922, metaToolkitLifecycle.ts). Custom audiences are metaToolkitAudiences.ts (ENG-2914).
 * Creative assets (AD_CREATIVE UPLOAD_IMAGE / UPLOAD_VIDEO / CREATE) are metaToolkitCreatives.ts.
 *
 * Flow (preview → confirm, bound):
 *   1. Call without `confirm` → full guard run, nothing sent to Meta, returns a PREVIEW and a
 *      single-use `preview_token` (HMAC over the user, the exact arguments, and what the
 *      preview showed: target summary, money echo, budget-anomaly verdict; 15 min TTL).
 *   2. Same call with `confirm: true` + that token → the guards and preview are recomputed;
 *      the token must match the fresh preview, so changed arguments or changed Meta state
 *      cannot ride an old approval. Then the write is dispatched exactly like an approved
 *      Emma approval-deck item (dispatchAuthorizedMetaWrite: budget-anomaly re-check,
 *      tracking pre-flight, rate shaper) and read back.
 *
 * Invariants: new entities are always created PAUSED; activation (status→ACTIVE) is its own
 * UPDATE with its own preview + confirm; writes need a payment method + usable Meta
 * connection (P2) and a GRANTED `ads_management` scope (D4); money is echoed in the ad
 * account's currency (`5000 (= $50.00)`); a write whose read-back cannot confirm it is
 * reported UNCONFIRMED, never success.
 *
 * Replay: tokens are single-use per process. There is no durable claim store (that would
 * be new persistence — data-plane gate); a cross-instance replay inside the TTL could at
 * worst repeat an identical PAUSED create or an idempotent status/budget update.
 */
import { getJwtSecret } from '../config/jwt';
import { getAccountsByUserIdIncludingOrgShared, type ConnectedAccount } from '../services/connectedAccountsDb';
import { isMetaAdAccount } from '../services/metaTokenRefresh';
import { applyMetaAdSetCreateRules } from '../services/agentMode/metaAdSetCreateRules';
import { evaluateMetaSpendCeiling, type MetaSpendCeilingPolicy } from '../services/agentMode/metaSpendCeiling';
import { campaignBidStrategyDefault } from '../utils/metaCampaignBidStrategyDefault';
import { metaFailureReason, unansweredChangeReason } from '../utils/metaErrorDetail';
import type { LifecycleEntity } from '../services/agentMode/metaToolkitLifecycleGraph';
import { MetaToolkitRefusal, unusedArgs } from './metaToolkitErrors';
import { metaChangeReview } from './zomaChangeReview';
import { spendCannotRise } from './zomaSpendDirection';
import { classifyCampaignChange, type CampaignChange, type CampaignChangeClassification } from '../services/campaignChangeRiskPolicy';
import { flattenNestedCampaignCreate } from '../services/agentMode/metaCampaignCreateParams';
import { metaPageAccessRefusalText } from './metaPageAccessRefusal';
import { getAccessiblePageIds, getMetaPagesAccessState } from '../utils/metaAdsScope';
import { assertOptimisationEventConfigured, type ConversionLookup } from './metaToolkitConversionGate';
import { GUARDED_WRITE_ACTIONS, GUARDED_WRITE_ENTITIES, isGuardedWriteRequest } from './metaToolkitWriteSurface';
import { adsManagementScopeState, assertZomaWriteReady, ZomaNotReadyError } from './zomaOnboarding';
import {
  consumeToken, defaultConsumedTokenStore, type ConsumedTokens, isOutcomeUnknownFailure, previewFingerprint, previewResponse, previewTokenMatches,
  rememberTokenOutcome, replayTokenOutcome,
  PREVIEW_TOKEN_TTL_MS, type WriteVerification,
} from './zomaWriteGuard';

export { GUARDED_WRITE_ENTITIES, GUARDED_WRITE_ACTIONS, isGuardedWriteRequest, PREVIEW_TOKEN_TTL_MS };
export type { WriteVerification };

const UPDATE_FIELDS: Record<string, string[]> = {
  CAMPAIGN: ['status', 'daily_budget', 'lifetime_budget', 'budget_amount', 'bid_strategy', 'spend_cap', 'name'],
  AD_SET: ['status', 'daily_budget', 'lifetime_budget', 'bid_amount', 'bid_strategy', 'targeting', 'start_time', 'end_time', 'name'],
  AD: ['status', 'creative_id', 'name'],
};
/**
 * ENG-3733: what a create sends to Meta (metaService createAdSet / createAd). Anything else was shown in the preview and then
 * dropped, so a user could approve a spend_cap that never existed. A CAMPAIGN CREATE has its own check (validateCampaignParams).
 */
const CREATE_IDS = ['account_id', 'campaign_id', 'ad_set_id', 'adset_id'];
const CREATE_FIELDS: Record<string, string[]> = {
  AD_SET: [
    'name', 'status', 'daily_budget', 'lifetime_budget', 'bid_strategy', 'bid_amount', 'billing_event', 'optimization_goal', 'targeting',
    'start_time', 'end_time', 'promoted_object', 'destination_type', 'adset_schedule', 'pacing_type',
  ],
  AD: ['name', 'status', 'creative_id'],
};
// LOWEST_COST_WITH_MIN_ROAS is not offered: it needs a ROAS floor (bid_constraints) that no
// allowed UPDATE field carries, and the create path rejects ROAS bidding as unsupported.
export const BID_STRATEGIES = ['LOWEST_COST_WITHOUT_CAP', 'LOWEST_COST_WITH_BID_CAP', 'COST_CAP'];
const TIME_FIELDS = ['start_time', 'end_time'] as const;
/** ISO 8601 date-time with an explicit offset; Meta reads offsetless times in the ad account's timezone. */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
/**
 * Budget fields the write rate shaper coalesces on (metaWriteRateShaper BUDGET_FIELDS): a repeat
 * of the same budget is answered "no change" without sending, so it must not carry other edits.
 */
const SHAPED_BUDGET_FIELDS = ['daily_budget', 'lifetime_budget', 'budget_amount', 'spend_cap'];
/** Targeting lists that are removed when a full replacement spec leaves them out. */
const REMOVABLE_TARGETING_LISTS = ['custom_audiences', 'excluded_custom_audiences', 'flexible_spec', 'exclusions'];
const MONEY_FIELDS = ['budget_amount', 'daily_budget', 'lifetime_budget', 'bid_amount', 'spend_cap'];
const CEILING_FIELDS = ['daily_budget', 'lifetime_budget', 'spend_cap', 'bid_amount'] as const;
// Gate-only flags of the internal path; an external caller never supplies these.
const FORBIDDEN_PARAMS = ['confirm', 'override_tracking_check', 'tracking_override_token', 'budget_confirmation_token'];

export interface MetaToolkitWriteDeps {
  assertReady: (userId: string) => Promise<void>;
  listAccounts: (userId: string) => Promise<ConnectedAccount[]>;
  previewMoney: (userId: string, accountId: string, params: any) => Promise<{ params: any; currency?: string; confirmation: string }>;
  /** Sessionless shared-gate preview (AgentModeService.previewToolkitMetaWrite); never dispatches. */
  preview: (
    userId: string, entity: any, action: string, accountId: string,
    campaignId?: string, adSetId?: string, adId?: string, params?: any,
  ) => Promise<any>;
  dispatch: (userId: string, dispatch: any) => Promise<{ result: any; createdId?: string }>;
  readBack: (userId: string, accountId: string, entity: string, id: string) => Promise<Record<string, any> | null>;
  /** ENG-3606: every ad set of a campaign (status and budgets), for the spend limit when the campaign is turned on. */
  listAdSets?: (userId: string, accountId: string, campaignId: string) => Promise<{ adSets: Array<Record<string, any>>; truncated: boolean }>;
  /** ENG-3830: asked when an UPDATE target could not be read back; null = the account has no `entity` with this id. */
  readEntity?: (userId: string, accountId: string, entity: LifecycleEntity, id: string) => Promise<unknown>;
  /** ENG-2913: throws unless the creative belongs to the selected ad account (creative ids are global). */
  assertCreativeOwned: (userId: string, accountId: string, creativeId: string) => Promise<void>;
  /** ENG-3129: one-click Meta reconnect link for the Page-access refusal. */
  connectLink?: (userId: string) => Promise<string>;
  /** ENG-2942: account-scoped custom conversion / pixel event reads for AD_SET CREATE. */
  conversionLookup?: (userId: string, accountId: string) => Promise<ConversionLookup>;
  spendCeilingPolicy: () => MetaSpendCeilingPolicy | null;
  secret: () => string;
  now: () => number;
  consumedTokens: ConsumedTokens;
  /** ENG-2931: outcome per consumed preview token, replayed on a repeat confirm. */
  /** requestKey binds a recorded CREATE outcome to its exact request (see createRequestKey). */
  tokenOutcomes?: Map<string, { exp: number; outcome: any; requestKey?: string }>;
  /**
   * ENG-3358: the tracking pre-flight this write would hit, decided at preview time (no ledger
   * row, nothing sent). Absent → the preview says nothing about tracking, and the dispatch runs
   * the gate with no waiver, so a block still stops the launch.
   */
  trackingCheck?: (userId: string, dispatch: any) => Promise<{ gated: boolean; proceed: boolean; reason?: string; notes: string[] }>;
  /** ENG-3267: shadow-only risk telemetry on PREVIEW. Never affects the response. */
  shadowClassify?: (change: CampaignChange, classification: CampaignChangeClassification) => void | Promise<void>;
}

/**
 * ENG-3267 (child of ENG-1970): map a Meta UPDATE to risk-policy changes. CREATE (always PAUSED)
 * is not classified. `params` are the minor-unit params; `prior` is the read-back (may be null).
 */
export function metaWriteToCampaignChanges(
  userId: string, accountId: string, entity: string, action: string, id: string | undefined,
  params: Record<string, any>, prior: Record<string, any> | null,
): CampaignChange[] {
  if (action !== 'UPDATE' || !id) return [];
  const base = { orgId: userId, provider: 'meta', objectId: `${accountId}:${entity}:${id}` };
  const out: CampaignChange[] = [];
  if (params.status === 'PAUSED') out.push({ ...base, kind: 'pause', field: 'status', value: 'PAUSED', reversible: true });
  if (params.status === 'ACTIVE') out.push({ ...base, kind: 'activation', field: 'status', value: 'ACTIVE', reversible: true });
  for (const field of ['daily_budget', 'lifetime_budget', 'spend_cap']) {
    if (params[field] === undefined) continue;
    const proposed = Number(params[field]);
    const was = prior?.[field] == null ? NaN : Number(prior[field]);
    // Unreadable prior counts as an increase (conservative).
    const decrease = Number.isFinite(proposed) && Number.isFinite(was) && proposed <= was;
    out.push({ ...base, kind: decrease ? 'budget_decrease' : 'budget_increase', field, value: params[field], reversible: true });
  }
  for (const field of ['bid_amount', 'bid_strategy']) {
    if (params[field] !== undefined) out.push({ ...base, kind: 'bid_adjustment', field, value: params[field], reversible: true });
  }
  if (params.targeting !== undefined) out.push({ ...base, kind: 'targeting', field: 'targeting', value: null, reversible: true });
  for (const field of ['creative_id', 'name']) {
    if (params[field] !== undefined) out.push({ ...base, kind: 'creative_copy_edit', field, value: null, reversible: true });
  }
  // A schedule change can start or extend delivery.
  for (const field of TIME_FIELDS) {
    if (params[field] !== undefined) out.push({ ...base, kind: 'activation', field, value: params[field], reversible: true });
  }
  return out;
}

function defaultMetaShadowClassify(change: CampaignChange, c: CampaignChangeClassification): void {
  console.info(JSON.stringify({
    event: 'campaign_change_risk_shadow', provider: change.provider, kind: change.kind,
    objectId: change.objectId, risk: c.risk, decision: c.decision, reasons: c.reasons,
  }));
}

/**
 * Optional global ceiling for external writes, minor units. Per-account ceilings need a
 * policy store (data-plane, not built). Unset = no ceiling; malformed = fail closed.
 */
export function spendCeilingPolicyFromEnv(raw = process.env.META_TOOLKIT_SPEND_CEILING): MetaSpendCeilingPolicy | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return { maxDailyBudget: parsed.maxDailyBudget, maxChangeRatio: parsed.maxChangeRatio };
  } catch {
    /* fall through */
  }
  return { maxChangeRatio: -1 }; // invalid on purpose → evaluator refuses
}

// agentModeService is loaded lazily: it is the 24k-line monolith and the toolkit's read
// path (and its tests) must not pay for importing it.
const ams = async () => (await import('../services/agentModeService')).agentModeService;

const defaultDeps: MetaToolkitWriteDeps = {
  assertReady: (userId) => assertZomaWriteReady(userId),
  listAccounts: getAccountsByUserIdIncludingOrgShared,
  previewMoney: async (userId, accountId, params) => (await ams()).previewMetaMoneyParams(userId, accountId, params),
  preview: async (...a) => (await ams()).previewToolkitMetaWrite(...a),
  dispatch: async (userId, d) => (await ams()).dispatchToolkitConfirmedMetaWrite(userId, d),
  readBack: async (userId, accountId, entity, id) => (await ams()).readBackMetaWriteTarget(userId, accountId, entity, id),
  listAdSets: async (userId, accountId, campaignId) => {
    const { accountId: account, accessToken } = await (await ams()).getToolkitMetaGraphCredentials(userId, accountId);
    const { metaService } = await import('../services/metaService');
    return metaService.listAdSets(account, accessToken, campaignId, { fields: ['id', 'name', 'status', 'daily_budget'] });
  },
  readEntity: async (...a) => (await import('./metaToolkitLifecycle')).readMetaEntity(...a),
  assertCreativeOwned: async (userId, accountId, creativeId) => (await ams()).assertToolkitMetaCreativeOwned(userId, accountId, creativeId),
  conversionLookup: async (userId, accountId) => (await ams()).toolkitMetaConversionLookup(userId, accountId),
  trackingCheck: async (userId, d) => (await ams()).toolkitMetaTrackingCheck(userId, d),
  // Zoma-token callers: the zoma state claim routes the Meta callback back to Zoma's pages.
  connectLink: async (userId) =>
    (await import('../services/metaConnectUrl')).buildMetaConnectUrl(userId, 'marketing', (await import('./zomaSetupLinks')).zomaMcpStateClaims('meta')),
  spendCeilingPolicy: () => spendCeilingPolicyFromEnv(),
  secret: () => getJwtSecret(),
  now: () => Date.now(),
  consumedTokens: defaultConsumedTokenStore,
  tokenOutcomes: new Map(),
};

function targetId(entity: string, args: any): string | undefined {
  return entity === 'CAMPAIGN' ? args.campaign_id : entity === 'AD_SET' ? args.ad_set_id : args.ad_id;
}

/** Shape checks that need no I/O. Returns the params to preview/dispatch. */
function validateWriteShape(entity: string, action: string, args: any): any {
  if (args.client_id !== undefined) throw new MetaToolkitRefusal('client_id is not available to external Meta Toolkit callers.');
  let params = args.params && typeof args.params === 'object' && !Array.isArray(args.params) ? { ...args.params } : {};
  // The campaign's fields may arrive nested as params.campaign; lifted before anything reads them
  // (the objective line, money normalization, the preview binding).
  if (entity === 'CAMPAIGN' && action === 'CREATE') {
    const flat = flattenNestedCampaignCreate(
      params,
      'Zoma creates one entity per call: create the campaign, then AD_SET CREATE with its campaign_id, then AD CREATE with the ad set id — each with its own preview and approval.',
    );
    if (flat.error !== undefined) throw new MetaToolkitRefusal(flat.error);
    params = flat.params;
  }
  for (const key of FORBIDDEN_PARAMS) {
    if (params[key] !== undefined) {
      throw new MetaToolkitRefusal(`params.${key} is not available to external Meta Toolkit callers. Use the top-level confirm + preview_token flow.`);
    }
  }
  if (action === 'CREATE') {
    if (params.status !== undefined && params.status !== 'PAUSED') {
      throw new MetaToolkitRefusal(
        'New campaigns, ad sets and ads are always created PAUSED. Create it paused first, then activate it with a separate UPDATE status=ACTIVE preview and approval.',
      );
    }
    const settable = CREATE_FIELDS[entity];
    // campaign_objective is only read to check the goal, never sent.
    const unused = settable ? unusedArgs(params, [...settable, ...CREATE_IDS, 'campaign_objective']) : [];
    if (unused.length) {
      throw new MetaToolkitRefusal(`${entity} CREATE via the Meta Toolkit can set only: ${settable.join(', ')}. Not allowed: ${unused.join(', ')}.`);
    }
    params.status = 'PAUSED';
    return params;
  }
  // UPDATE
  if (!targetId(entity, args)) {
    const field = entity === 'CAMPAIGN' ? 'campaign_id' : entity === 'AD_SET' ? 'ad_set_id' : 'ad_id';
    throw new MetaToolkitRefusal(`${entity} UPDATE requires ${field}.`);
  }
  const keys = Object.keys(params).filter((k) => params[k] !== undefined);
  const allowed = UPDATE_FIELDS[entity];
  const extra = keys.filter((k) => !allowed.includes(k));
  if (keys.length === 0 || extra.length > 0) {
    throw new MetaToolkitRefusal(`${entity} UPDATE via the Meta Toolkit can change only: ${allowed.join(', ')}.${extra.length ? ` Not allowed: ${extra.join(', ')}.` : ''}`);
  }
  if (params.status !== undefined && !['ACTIVE', 'PAUSED'].includes(params.status)) {
    throw new MetaToolkitRefusal('status can only be set to ACTIVE or PAUSED.');
  }
  if (params.status === 'ACTIVE' && keys.length > 1) {
    throw new MetaToolkitRefusal('Activation (status=ACTIVE) must be its own change with its own preview and approval. Change the budget first, then activate separately.');
  }
  validateEditFields(params, keys);
  return params;
}

/** ENG-2913: shape checks for the post-launch edit fields. */
function validateEditFields(params: any, keys: string[]) {
  // status counts too: a coalesced budget repeat would also drop a bundled PAUSE.
  const others = (fields: string[]) => keys.filter((k) => !fields.includes(k));
  if (keys.some((k) => SHAPED_BUDGET_FIELDS.includes(k)) && others(SHAPED_BUDGET_FIELDS).length) {
    throw new MetaToolkitRefusal(
      `Change the budget or spend cap in its own UPDATE, separately from ${others(SHAPED_BUDGET_FIELDS).join(', ')}. ` +
        'A repeated budget can be answered "no change" without sending anything, which would drop the other edits.',
    );
  }
  if (params.creative_id !== undefined && keys.some((k) => k !== 'creative_id')) {
    throw new MetaToolkitRefusal(
      'Swap the creative (creative_id) in its own UPDATE. Meta applies a creative swap and other ad edits as separate updates, ' +
        'and allows one update per ad about every 30 seconds, so combining them can leave the ad half-changed.',
    );
  }
  if (params.bid_strategy !== undefined && !BID_STRATEGIES.includes(params.bid_strategy)) {
    throw new MetaToolkitRefusal(`bid_strategy must be one of: ${BID_STRATEGIES.join(', ')}.`);
  }
  if (params.bid_strategy === 'LOWEST_COST_WITHOUT_CAP' && params.bid_amount !== undefined) {
    throw new MetaToolkitRefusal('bid_amount must not be set with LOWEST_COST_WITHOUT_CAP.');
  }
  // Same bid guard as AD_SET CREATE (createMetaAdsAdSet): major units, $0.01 – $1,000.
  if (params.bid_amount !== undefined) {
    const bid = Number(params.bid_amount);
    if (!Number.isFinite(bid) || bid < 0.01) throw new MetaToolkitRefusal('bid_amount must be at least 0.01.');
    if (bid > 1000) throw new MetaToolkitRefusal('bid_amount exceeds safety limit of 1,000 (same limit as creating an ad set).');
  }
  if (params.targeting !== undefined && (!params.targeting || typeof params.targeting !== 'object' || Array.isArray(params.targeting))) {
    throw new MetaToolkitRefusal('targeting must be a Meta targeting object (e.g. {geo_locations, age_min, excluded_custom_audiences}). Send the full targeting spec; it replaces the current one.');
  }
  const excluded = params.targeting?.excluded_custom_audiences;
  if (excluded !== undefined && (!Array.isArray(excluded) || excluded.some((a: any) => !a || typeof a !== 'object' || !a.id))) {
    throw new MetaToolkitRefusal('targeting.excluded_custom_audiences must be a list of {id} objects.');
  }
  // Same location guard as AD_SET CREATE: a replacement spec without locations would silently
  // strip the ad set's country targeting (the spec replaces the current one as a whole).
  if (params.targeting !== undefined) {
    const geo = params.targeting.geo_locations;
    const hasLocation = geo && typeof geo === 'object' && ['countries', 'regions', 'cities', 'zips', 'geo_markets', 'custom_locations', 'places']
      .some((k) => Array.isArray(geo[k]) && geo[k].length > 0);
    if (!hasLocation) {
      throw new MetaToolkitRefusal('targeting.geo_locations is required and cannot be empty: the targeting spec replaces the current one, so include the locations (e.g. {"countries": ["US"]}) along with any other changes.');
    }
  }
  for (const f of TIME_FIELDS) {
    if (params[f] === undefined) continue;
    if (typeof params[f] !== 'string' || !ISO_WITH_OFFSET.test(params[f]) || Number.isNaN(Date.parse(params[f])) || !isCalendarDate(params[f])) {
      throw new MetaToolkitRefusal(`${f} must be an ISO 8601 date-time with a timezone offset (e.g. 2026-12-01T09:00:00-0800).`);
    }
  }
  if (params.start_time !== undefined && params.end_time !== undefined && Date.parse(params.end_time) <= Date.parse(params.start_time)) {
    throw new MetaToolkitRefusal('end_time must be after start_time.');
  }
  if (params.creative_id !== undefined && !/^\d+$/.test(String(params.creative_id))) {
    throw new MetaToolkitRefusal('creative_id must be a Meta ad creative id (digits). Create the new creative first (AD_CREATIVE CREATE), then swap it in.');
  }
  if (params.name !== undefined && (typeof params.name !== 'string' || !params.name.trim())) {
    throw new MetaToolkitRefusal('name must be a non-empty string.');
  }
}

const BOUND_PRIOR_FIELDS = ['status', 'name', 'daily_budget', 'lifetime_budget', 'spend_cap', 'bid_amount', 'bid_strategy', 'targeting', 'start_time', 'end_time', 'creative_id'];
function priorStateForBinding(prior: Record<string, any> | null): Record<string, unknown> | null {
  if (!prior) return null;
  return Object.fromEntries(BOUND_PRIOR_FIELDS.filter((f) => prior[f] !== undefined).map((f) => [f, prior[f]]));
}

/** The YYYY-MM-DD part is a real calendar day (Date.parse rolls 2026-02-30 over to March). */
function isCalendarDate(iso: string): boolean {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function show(v: unknown): string {
  if (v === undefined || v === null || v === '') return '(not set)';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/** ENG-2913: "field: before → after" lines for an UPDATE preview (money shown in minor units). */
export function fieldDiffLines(params: any, minor: any, prior: Record<string, any> | null): string[] {
  return Object.keys(params).filter((k) => params[k] !== undefined && k !== 'status').map((k) => {
    const apiField = k === 'budget_amount' ? 'daily_budget' : k;
    const after = MONEY_FIELDS.includes(k) ? minor?.[apiField] ?? params[k] : params[k];
    const before = prior ? prior[apiField] : undefined;
    return `- ${apiField}: ${prior ? show(before) : '(current value unavailable)'} → ${show(after)}`;
  });
}

function findMetaAdAccount(accounts: ConnectedAccount[], accountId: string): ConnectedAccount | undefined {
  const norm = (v: unknown) => String(v ?? '').trim().replace(/^act_/, '');
  return accounts.filter(isMetaAdAccount).find(
    (a) => norm((a.config as any)?.ad_account_id) === norm(accountId) || norm(a.account_id) === norm(accountId),
  );
}

export function assertAdsManagementGranted(accounts: ConnectedAccount[], accountId: string) {
  const account = findMetaAdAccount(accounts, accountId);
  const state = account ? adsManagementScopeState(account) : 'missing';
  if (state === 'granted') return;
  throw new MetaToolkitRefusal(
    state === 'missing'
      ? 'This Meta connection was not granted the ads_management permission, so Zoma cannot change ads on it. Reconnect Meta (run zoma_status for the link) and approve ads management.'
      : 'Zoma cannot verify that this Meta connection was granted the ads_management permission. Reconnect Meta (run zoma_status for the link) so the granted permissions are recorded.',
  );
}

/**
 * ENG-3129: refuse an ad / creative CREATE on an account whose stored Page probe says no
 * Facebook Page is accessible, before anything reaches Meta. Only a confirmed 'missing'
 * refuses; never-probed ('unknown') goes through, as in the Emma gate (adsApis.ts).
 * A link that cannot be minted degrades to "run zoma_status for the link", never blocks.
 */
export async function assertMetaPageAccessForCreate(
  accounts: ConnectedAccount[], accountId: string,
  opts: { pageId?: string; pageIds?: string[]; connectLink?: () => Promise<string> } = {},
) {
  const config = findMetaAdAccount(accounts, accountId)?.config as any;
  if (getMetaPagesAccessState(config) !== 'missing') return;
  // The account flag is account-wide; requested Pages the probe lists as accessible are usable.
  // Ids compare as text (callers may send numbers); every requested Page must be reachable.
  const requested = [...(opts.pageIds ?? []), ...(opts.pageId ? [opts.pageId] : [])].map(String);
  const storedList = getAccessiblePageIds(config);
  // No stored reachable-Page list but the probe counted Pages: the flag is a wrong-Page
  // mismatch we cannot check per Page, so a named Page goes on to Meta (Opslane run 2370 AT4).
  if (requested.length && storedList === undefined && Number(config?.meta_page_count) > 0) return;
  const accessible = (storedList ?? []).map(String);
  const blocked = requested.find((id) => !accessible.includes(id));
  if (requested.length && !blocked) return;
  const link = opts.connectLink ? await opts.connectLink().catch(() => undefined) : undefined;
  throw new MetaToolkitRefusal(metaPageAccessRefusalText(config, { pageId: blocked, link }));
}

/**
 * ENG-3606: turning a campaign on starts spend at its own daily budget or, without one, at the daily budget of each
 * ACTIVE ad set in it. Each budget is checked on its own, as when an ad set is turned on. A budget that could not be
 * read refuses; a lifetime-only budget has no daily amount to check and is let through.
 * Returns the budgets it checked, so a change after the preview voids the approval.
 */
async function assertCampaignEnableWithinLimit(
  userId: string, accountId: string, campaignId: string, policy: MetaSpendCeilingPolicy,
  deps: Pick<MetaToolkitWriteDeps, 'readBack' | 'listAdSets'>,
): Promise<Record<string, any>> {
  const hasBudget = (v: unknown) => v != null && Number(v) !== 0;
  const check = (what: string, proposed: unknown) => {
    const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed });
    if (!verdict.allowed) throw new MetaToolkitRefusal(`Enabling this campaign would start spend at ${what}. ${verdict.message}`);
  };
  const campaign = await deps.readBack(userId, accountId, 'CAMPAIGN', campaignId).catch(() => null);
  if (!campaign) check('its budget', undefined);
  const own = { daily_budget: campaign?.daily_budget, lifetime_budget: campaign?.lifetime_budget };
  if (hasBudget(own.daily_budget)) {
    check('its budget', own.daily_budget);
    return { campaign: own };
  }
  if (hasBudget(own.lifetime_budget) || !deps.listAdSets) return { campaign: own };
  const listed = await deps.listAdSets(userId, accountId, campaignId).catch(() => null);
  if (!listed || listed.truncated) check('the budgets of its ad sets', undefined);
  const adSets = listed!.adSets.filter((s) => s.status === 'ACTIVE' && hasBudget(s.daily_budget))
    .map((s) => ({ id: String(s.id), daily_budget: s.daily_budget, name: s.name }));
  for (const s of adSets) check(`the budget of its ad set ${s.name ? `"${s.name}" ` : ''}(${s.id})`, s.daily_budget);
  return { campaign: own, adSets: adSets.map(({ id, daily_budget }) => ({ id, daily_budget })) };
}

/**
 * ENG-3593: Meta still returns deleted and archived objects by id but refuses to change them, except renaming (or
 * deleting) an archived one, so such an UPDATE is refused before a preview.
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/best-practices/manage-your-ad-object-status
 */
function refuseGoneObject(entity: string, id: string | undefined, prior: Record<string, any> | null, params: any): void {
  const what = `${entity} ${prior?.name ? `"${prior.name}" (${id})` : id}`;
  if (prior?.status === 'DELETED') throw new MetaToolkitRefusal(`${what} is deleted and cannot be changed. Nothing was sent to Meta.`);
  const renameOnly = Object.keys(params).every((k) => k === 'name' || params[k] === undefined);
  if (prior?.status === 'ARCHIVED' && !renameOnly) {
    throw new MetaToolkitRefusal(`${what} is archived. Meta only allows renaming or deleting it. Nothing was sent to Meta.`);
  }
}

function errorText(result: any): string {
  return String(result?.error || result?.message || 'The change could not be prepared.');
}

function statusLine(action: string, params: any): string {
  if (action === 'CREATE') return 'Status: PAUSED — new entities are always created paused; going live is a separate preview and approval.';
  if (params.status === 'ACTIVE') return 'Status: ACTIVE — this starts delivery and spending as soon as Meta applies it.';
  if (params.status === 'PAUSED') return 'Status: PAUSED — stops delivery.';
  return 'Status: unchanged.';
}

/**
 * Execute (or preview) one guarded write. `args.account_id` must already be the resolved,
 * ownership-checked ad account (the gateway does that before calling here).
 */
/** Stable identity of a CREATE request (user + every argument except confirm/preview_token). */
function createRequestKey(userId: string, args: any): string {
  const stable = (v: any): any => Array.isArray(v) ? v.map(stable)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;
  return JSON.stringify([userId, stable(args)]);
}

export async function executeMetaToolkitWrite(userId: string, rawArgs: any, deps: MetaToolkitWriteDeps = defaultDeps) {
  const { confirm, preview_token: previewToken, ...args } = rawArgs ?? {};
  const entity = String(args.entity_type);
  const action = String(args.action);
  const accountId = String(args.account_id ?? '');
  const params = validateWriteShape(entity, action, args);

  try {
    await deps.assertReady(userId);
  } catch (error) {
    if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
    throw error;
  }
  const accounts = await deps.listAccounts(userId);
  assertAdsManagementGranted(accounts, accountId);
  if (action === 'CREATE') {
    // A repeat confirm of a CREATE that already ran gets its recorded outcome, not a
    // "nothing was sent" refusal from the Page or budget check; only new CREATE dispatch is gated.
    // The replay is bound to the request that recorded it: the same token with changed
    // arguments falls through to the gate (and later PREVIEW_MISMATCH), never a stale success.
    if (confirm === true && typeof previewToken === 'string') {
      const outcomes = (deps.tokenOutcomes ??= new Map());
      const replay = replayTokenOutcome(outcomes, previewToken, deps.now());
      if (replay && outcomes.get(previewToken)?.requestKey === createRequestKey(userId, args)) return replay;
    }
    // Only an AD needs a Page here (creatives are gated in metaToolkitCreatives); CAMPAIGN / AD_SET carry none.
    if (entity === 'AD') await assertMetaPageAccessForCreate(accounts, accountId, { connectLink: deps.connectLink && (() => deps.connectLink!(userId)) });
  }

  // ENG-3733: Meta takes a budget on the campaign or on its ad sets, not both, so the create drops this one. Say so before the preview promises it.
  const ownBudget = ['daily_budget', 'lifetime_budget'].filter((f) => params[f] !== undefined && params[f] !== null);
  let campaign: Record<string, any> | null = null;
  if (entity === 'AD_SET' && action === 'CREATE' && args.campaign_id) {
    const read = await deps.readBack(userId, accountId, 'CAMPAIGN', String(args.campaign_id)).catch(() => null);
    if (read?.id === String(args.campaign_id)) campaign = read;
    if (campaign && ownBudget.length && (Number(campaign.daily_budget) > 0 || Number(campaign.lifetime_budget) > 0)) {
      throw new MetaToolkitRefusal(
        `Campaign ${args.campaign_id} has its own budget, which its ad sets share, so a new ad set there can't have ${ownBudget.join(' or ')}. ` +
          'Nothing was sent. Tell the user, then send it without that budget, or use a campaign without one.',
      );
    }
  }

  // Currency echo + minor units, via the same normalizer the writers use.
  let money: { params: any; currency?: string; confirmation: string } = { params, confirmation: '' };
  if (MONEY_FIELDS.some((f) => params[f] !== undefined)) {
    try {
      money = await deps.previewMoney(userId, accountId, params);
    } catch (error) {
      throw new MetaToolkitRefusal(error instanceof Error ? error.message : 'Money amounts could not be normalized; nothing was sent.');
    }
  }

  const policy = deps.spendCeilingPolicy();
  let enableBudgetState: Record<string, any> | undefined;
  if (entity === 'AD_SET' && action === 'UPDATE' && params.status === 'ACTIVE' && policy) {
    const adSet = await deps.readBack(userId, accountId, entity, targetId(entity, args)!).catch(() => null);
    // Campaign-budgeted ad sets have no positive daily budget of their own. Resolve
    // their parent from provider state, never from a caller-supplied campaign_id.
    const budget = adSet?.daily_budget != null && Number(adSet.daily_budget) !== 0
      ? adSet
      : adSet?.campaign_id
        ? await deps.readBack(userId, accountId, 'CAMPAIGN', String(adSet.campaign_id)).catch(() => null)
        : null;
    enableBudgetState = { adSet, budget };
    const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed: budget?.daily_budget });
    if (!verdict.allowed) throw new MetaToolkitRefusal(`Enabling this ad set would start spend at its budget. ${verdict.message}`);
  }
  const priorId = targetId(entity, args);
  const prior = action === 'UPDATE' && priorId ? await deps.readBack(userId, accountId, entity, priorId).catch(() => null) : null;
  if (action === 'UPDATE') refuseGoneObject(entity, priorId, prior, params);
  // ENG-3830: Meta would apply the change to whatever has this id, e.g. pause a whole campaign sent as an ad set. If Meta can't be read
  // here either, the preview goes on without the current values, as before.
  if (action === 'UPDATE' && priorId && !prior && deps.readEntity
    && await deps.readEntity(userId, accountId, entity as LifecycleEntity, String(priorId)).catch(() => undefined) === null) {
    throw new MetaToolkitRefusal(`${entity} ${priorId} was not found in ad account ${accountId}. Nothing was changed.`);
  }
  // After the check above, so a wrong id is reported as not found and not as a budget that couldn't be read.
  if (entity === 'CAMPAIGN' && action === 'UPDATE' && params.status === 'ACTIVE' && policy) {
    enableBudgetState = await assertCampaignEnableWithinLimit(userId, accountId, targetId(entity, args)!, policy, deps);
  }
  const diff = action === 'UPDATE' ? fieldDiffLines(params, money.params, prior) : [];
  // ENG-2364: updateCampaign adds the no-cap bid strategy when a budget lands on a campaign
  // with no strategy; the preview names it so what is approved is what is written.
  if (action === 'UPDATE' && entity === 'CAMPAIGN') {
    const added = campaignBidStrategyDefault(params, prior);
    if (added) {
      diff.push(prior
        ? `- bid_strategy: ${show(prior.bid_strategy)} → ${added}`
        : `- bid_strategy: (current value unavailable) → ${added} if the campaign has no bid strategy`);
    }
  }
  if (action === 'UPDATE' && params.creative_id !== undefined) {
    try {
      await deps.assertCreativeOwned(userId, accountId, String(params.creative_id));
    } catch (error: any) {
      // Only a confirmed "not in this account" answer says so; a Meta outage is not a verdict.
      if (error?.creativeLookupFailed) {
        throw new MetaToolkitRefusal(`Could not check creative ${params.creative_id} with Meta right now (${error?.message || 'Meta request failed'}). Nothing was changed; try again shortly.`, metaFailureReason(error));
      }
      throw new MetaToolkitRefusal(`Creative ${params.creative_id} was not found in ad account ${accountId}. Nothing was changed.`, metaFailureReason(error));
    }
  }
  // ENG-2942: a custom conversion / custom pixel event is accepted only when the account has it.
  if (entity === 'AD_SET' && action === 'CREATE' && params.promoted_object && deps.conversionLookup) {
    const lookup = await deps.conversionLookup(userId, accountId);
    await assertOptimisationEventConfigured(params.promoted_object, lookup);
  }
  // A bid amount on an ad set that stays on the no-cap strategy is stored but unused by Meta.
  if (action === 'UPDATE' && entity === 'AD_SET' && params.bid_amount !== undefined && params.bid_strategy === undefined
    && prior?.bid_strategy === 'LOWEST_COST_WITHOUT_CAP') {
    throw new MetaToolkitRefusal('This ad set uses LOWEST_COST_WITHOUT_CAP, which ignores bid_amount. Send bid_strategy (LOWEST_COST_WITH_BID_CAP or COST_CAP) together with bid_amount.');
  }
  // A schedule change on a live ad set can start or extend delivery (e.g. a past end_time moved
  // into the future), so it gets the same treatment as an activation: its own change, current
  // status known, and the enable spend ceiling.
  const scheduleChange = action === 'UPDATE' && TIME_FIELDS.some((f) => params[f] !== undefined);
  let scheduleBudgetState: Record<string, any> | undefined;
  if (scheduleChange) {
    if (!prior?.status) throw new MetaToolkitRefusal('Could not read the current status of this ad set, so its schedule was not changed. Try again.');
    // ENG-3901: with one new time, the other is the one Meta has stored. A stored end of 0 or before 1970 means no end
    // (an epoch date can come back a second early); Date.parse reads "0" as the year 2000.
    const [startMs, endMs] = TIME_FIELDS.map((f) => Date.parse(String(params[f] ?? prior[f]).replace(/^0$/, '')));
    const noEnd = params.end_time !== undefined ? endMs === 0 : endMs <= 0;
    if (!noEnd && endMs <= startMs) throw new MetaToolkitRefusal('end_time must be after start_time.');
    if (prior.status === 'ACTIVE') {
      const extra = Object.keys(params).filter((k) => params[k] !== undefined && !TIME_FIELDS.includes(k as any));
      if (extra.length) {
        throw new MetaToolkitRefusal(`This ad set is ACTIVE: change its schedule in its own UPDATE, separately from ${extra.join(', ')}.`);
      }
      if (policy) {
        const budget = prior.daily_budget != null && Number(prior.daily_budget) !== 0
          ? prior
          : prior.campaign_id
            ? await deps.readBack(userId, accountId, 'CAMPAIGN', String(prior.campaign_id)).catch(() => null)
            : null;
        scheduleBudgetState = { budget };
        const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed: budget?.daily_budget });
        if (!verdict.allowed) throw new MetaToolkitRefusal(`Changing the schedule of this ACTIVE ad set can start spend at its budget. ${verdict.message}`);
      }
    }
  }
  if (policy) {
    for (const field of CEILING_FIELDS) {
      if (money.params[field] === undefined) continue;
      const verdict = evaluateMetaSpendCeiling(policy, { field, proposed: money.params[field], prior: prior?.[field] });
      if (!verdict.allowed) throw new MetaToolkitRefusal(verdict.message);
    }
  }

  // The shared gate: validation, objective/Page checks, ownership, budget anomaly. With no
  // session it can only halt with a preview; it never dispatches.
  const preview = await deps.preview(
    userId, entity, action, accountId, args.campaign_id, args.ad_set_id, args.ad_id, params,
  );
  if (!preview?.awaitingUserConfirmation || !preview.metaWriteDispatch) {
    throw new MetaToolkitRefusal(`Not prepared, nothing was sent to Meta: ${errorText(preview)}`);
  }
  // ENG-3950: the create's own rules, on a copy because they fill in defaults. A campaign that couldn't be read is checked by the create, as before.
  if (campaign?.objective) {
    try {
      applyMetaAdSetCreateRules(structuredClone(params), campaign);
    } catch (error) {
      throw new MetaToolkitRefusal(`Not prepared, nothing was sent to Meta: ${errorText(error)}`);
    }
  }
  // ENG-3593: the object could be deleted. Checked after the gate, so a wrong id gets the gate's ad account message.
  // Only an activation: a user must still be able to pause a running ad while Meta's reads fail.
  // The text speaks for this call only: an earlier confirm of the same change may already have been sent.
  if (action === 'UPDATE' && priorId && !prior && params.status === 'ACTIVE') {
    throw new MetaToolkitRefusal(`Could not read the current status of ${entity} ${priorId}, so this call sent nothing to Meta. Try again.`);
  }

  /*
   * ENG-3358: run the launch's tracking check now, so the preview states its outcome. A blocked
   * launch is previewed as WAIVED, with the reason; approving that preview is the waiver. It is
   * bound into the fingerprint, so a confirm whose fresh check differs from what was previewed
   * (a waiver that was not shown, or one that no longer applies) gets PREVIEW_MISMATCH. The
   * waiver never comes from caller params: those flags stay forbidden above.
   */
  let tracking: { waived: true; reason: string } | { notes: string[] } | undefined;
  const dispatchCall = preview.metaWriteDispatch;
  // trackingCheck itself reports `gated: false` (no I/O) for a write that starts no delivery.
  if (deps.trackingCheck) {
    let check: Awaited<ReturnType<NonNullable<MetaToolkitWriteDeps['trackingCheck']>>>;
    try {
      check = await deps.trackingCheck(userId, dispatchCall);
    } catch (error) {
      throw new MetaToolkitRefusal(`Could not run the Meta tracking check, so nothing was prepared or sent: ${error instanceof Error ? error.message : String(error)}`, metaFailureReason(error));
    }
    if (check.gated) {
      tracking = check.proceed
        ? { notes: check.notes ?? [] }
        : { waived: true, reason: check.reason || 'The tracking pre-flight blocked this launch.' };
    }
  }
  const trackingLines = !tracking ? [] : 'waived' in tracking
    ? [
      'TRACKING CHECK WILL BE WAIVED: the Meta tracking pre-flight blocks this launch. Approving this preview launches it ' +
        'anyway without that check, so Meta may not be able to measure conversions from it. Approving it is the ' +
        'tracking-check override the reason below may mention; nothing else is needed. Why the check blocks it:',
      tracking.reason,
    ]
    : tracking.notes;

  const fingerprint = previewFingerprint({
    userId, entity, action, accountId,
    campaign_id: args.campaign_id, ad_set_id: args.ad_set_id, ad_id: args.ad_id, params,
    summary: preview.summary, budgetAnomaly: preview.budgetAnomaly ?? null, money: money.confirmation,
    ...(diff.length ? { diff } : {}),
    ...(enableBudgetState ? { enableBudgetState } : {}),
    ...(scheduleBudgetState ? { scheduleBudgetState } : {}),
    // Bind the status the schedule warning was based on, with or without a spend policy.
    ...(scheduleChange ? { schedulePriorStatus: prior?.status ?? null } : {}),
    // Bind the entity's configured state (not delivery state), so an approval does not apply
    // to an ad set someone else changed after the preview (targeting, status, bidding, …).
    ...(action === 'UPDATE' ? { priorState: priorStateForBinding(prior) } : {}),
    // ENG-3358: a waiver is approved only if the previewed call carried it (the reason text can
    // vary between fetches, so the fact of the waiver is bound, not its wording).
    ...(tracking ? { tracking: 'waived' in tracking ? { waived: true } : { notes: tracking.notes } } : {}),
  });
  const now = deps.now();
  const secret = deps.secret();
  // ENG-3719: the summary cuts a long value (targeting, usually). An UPDATE shows it in full in its diff; a CREATE has no diff.
  const summary = String(preview.summary ?? '');
  const cutInSummary = action !== 'CREATE' ? [] : Object.keys(params)
    .filter((k) => summary.includes(`${k} → `) && params[k] && ['string', 'object'].includes(typeof params[k]) && !summary.includes(show(params[k])))
    .map((k) => `${k} in full: ${show(params[k])}`);
  const replacesTargeting = action === 'UPDATE' && params.targeting !== undefined;
  const previewText = [
    'PREVIEW — nothing has changed yet.',
    String(preview.summary ?? `${action} ${entity}`),
    entity === 'CAMPAIGN' && action === 'CREATE' ? `Objective: ${params.objective} (cannot be changed after creation)` : '',
    money.confirmation ? `Money${money.confirmation}` : '',
    diff.length ? `Changes (current → proposed):\n${diff.join('\n')}` : '',
    ...cutInSummary,
    replacesTargeting ? 'Targeting is replaced as a whole by the proposed spec; anything not in it is removed.' : '',
    scheduleChange && prior?.status === 'ACTIVE' ? 'This ad set is ACTIVE: the new schedule can start or extend delivery (and spend) as soon as it is applied.' : '',
    ...trackingLines,
    statusLine(action, params),
  ].filter(Boolean).join('\n');
  const review = metaChangeReview({
    entity, action, accountId,
    accountName: (findMetaAdAccount(accounts, accountId) as any)?.account_name,
    params, minorParams: money.params, currency: money.currency, prior,
    addedBidStrategy: action === 'UPDATE' && entity === 'CAMPAIGN' ? campaignBidStrategyDefault(params, prior) || undefined : undefined,
    notes: [
      replacesTargeting ? 'The new targeting replaces the current targeting completely; anything not in it is removed.' : '',
      scheduleChange && prior?.status === 'ACTIVE' ? 'This ad set is running: the new schedule can start or extend delivery, and spending, as soon as it is applied.' : '',
      tracking && 'waived' in tracking ? 'Meta\'s tracking check blocks this launch. Approving launches it anyway, so Meta may not be able to measure conversions from it.' : '',
    ],
  });
  // A proven cut needs no browser approval on Databricks (zomaDatabricksApproval spendCannotRise). Same classification
  // as the shadow risk policy below; any failure to classify means it can raise spend.
  let cannotRise = false;
  try {
    cannotRise = spendCannotRise(metaWriteToCampaignChanges(userId, accountId, entity, action, priorId, money.params, prior), Object.keys(params));
  } catch {
    cannotRise = false;
  }
  const freshPreview = () => previewResponse({ secret, userId, now, fingerprint, preview: previewText, review, spendCannotRise: cannotRise });

  if (confirm !== true) {
    // Shadow mode (ENG-3267): no standing authorization is passed; classification is telemetry only.
    try {
      for (const change of metaWriteToCampaignChanges(userId, accountId, entity, action, priorId, money.params, prior)) {
        try {
          const pending = (deps.shadowClassify ?? defaultMetaShadowClassify)(change, classifyCampaignChange(change, null));
          if (pending) pending.catch(() => undefined);
        } catch {
          /* telemetry must never break a preview */
        }
      }
    } catch {
      /* telemetry must never break a preview */
    }
    return freshPreview();
  }

  if (!previewTokenMatches(previewToken, secret, userId, fingerprint, now)) {
    return {
      ...freshPreview(),
      status: 'PREVIEW_MISMATCH',
      note: 'The confirmation did not match a current preview (missing, expired, or the arguments or Meta state changed). Nothing was sent. Show this new preview and get approval again.',
    };
  }
  if (!(await consumeToken(deps.consumedTokens, previewToken, now))) {
    // ENG-2931: a client that lost the answer and repeats the same confirm gets that outcome back.
    const replay = replayTokenOutcome((deps.tokenOutcomes ??= new Map()), previewToken, now);
    if (replay) return replay;
    throw new MetaToolkitRefusal('This preview_token was already used. Run a new preview for another change.');
  }

  const outcome = await (async () => {
    // ENG-2931: a throw after the token was consumed (timeout, 5xx, transport) is outcome-unknown:
    // Meta may have applied it, so it is UNCONFIRMED, never success and never "did not apply".
    let dispatched: { result: any; createdId?: string | null };
    try {
      // ENG-3358: the waiver token is minted only here — after the confirm matched a preview that
      // stated the waiver — and the dispatcher re-verifies it against this exact write.
      // metaLaunchGate is loaded lazily for the same reason agentModeService is (see ams above).
      const waiverToken = tracking && 'waived' in tracking
        ? (await import('../services/metaLaunchGate')).computeToolkitTrackingWaiverDigest(secret, dispatchCall)
        : undefined;
      dispatched = await deps.dispatch(userId, waiverToken ? { ...dispatchCall, tracking_waiver_token: waiverToken } : dispatchCall);
    } catch (error: unknown) {
      return {
        success: false,
        verification: 'UNCONFIRMED' as WriteVerification,
        id: action === 'CREATE' ? null : (targetId(entity, args) ?? null),
        message: `UNCONFIRMED: the ${action} ${entity} request failed without a definite answer from Meta (${error instanceof Error ? error.message : String(error)}), so it may or may not have been applied. Do not report this as done and do not retry blindly — check the ${entity} first.`,
        ...unansweredChangeReason(error),
      };
    }
    const { result, createdId } = dispatched;
    if (result?.coalesced) {
      return { status: 'NO_CHANGE', success: true, message: String(result.message ?? 'No change was needed.') };
    }
    if (result?.awaitingUserConfirmation) {
      return { status: 'NEEDS_NEW_PREVIEW', success: false, message: 'Meta state changed after approval; nothing was sent. Run the preview again.' };
    }
    if (isOutcomeUnknownFailure(result)) {
      // ENG-2931: the wrapper caught a transport failure (no response, timeout, 5xx); Meta may
      // have applied it, so UNCONFIRMED — never a definite "did not apply" that invites a duplicate.
      return {
        success: false,
        verification: 'UNCONFIRMED' as WriteVerification,
        id: action === 'CREATE' ? null : (targetId(entity, args) ?? null),
        message: `UNCONFIRMED: the ${action} ${entity} request failed without a definite answer from Meta (${errorText(result)}), so it may or may not have been applied. Do not report this as done and do not retry blindly — check the ${entity} first.`,
        ...unansweredChangeReason(result),
      };
    }
    if (!result?.success || result?.blocked || result?.throttled) {
      return {
        status: 'FAILED', success: false, failed_step: `${action} ${entity}`, message: errorText(result),
        ...(result?.blocked || result?.throttled ? { errorCode: result.reason } : metaFailureReason(result)),
        ...(result?.retryAfterMs ? { retry_after_ms: result.retryAfterMs } : {}),
      };
    }

    const id = action === 'CREATE' ? createdId : targetId(entity, args);
    let readError: string | null = id ? null : 'Meta returned no id to read back';
    const readBack = id
      ? await deps.readBack(userId, accountId, entity, id).catch((error: unknown) => {
        readError = `read-back failed: ${error instanceof Error ? error.message : String(error)}`;
        return null;
      })
      : null;
    // ENG-3337: MISMATCH carries the diverging field; UNCONFIRMED carries why the read could not confirm.
    const { verification, delta, reason } = verify(action, params, money.params, readBack);
    const base = {
      success: verification === 'CONFIRMED',
      verification,
      id: id ?? null,
      status: readBack?.status ?? null,
      effective_status: readBack?.effective_status ?? null,
      meta_message: String(result.message ?? ''),
      ...(delta ? { mismatch: delta } : {}),
      ...(verification === 'UNCONFIRMED' ? { read_back_error: readError ?? reason } : {}),
    };
    if (verification === 'CONFIRMED') {
      return { ...base, message: `${action} ${entity} confirmed by read-back: id ${id}, status ${readBack!.status}${readBack!.effective_status ? ` (effective ${readBack!.effective_status})` : ''}.` };
    }
    if (verification === 'MISMATCH') {
      return { ...base, message: `Meta accepted the ${action}, but the read-back does not match what was approved. Review ${entity} ${id} before doing anything else.` };
    }
    return {
      ...base,
      message: `UNCONFIRMED: Meta accepted the ${action} request${id ? ` (id ${id})` : ''}, but the read-back could not confirm it. Do not report this as done and do not retry blindly — check the ${entity} first.`,
    };
  })();
  const outcomes = (deps.tokenOutcomes ??= new Map());
  rememberTokenOutcome(outcomes, previewToken, outcome);
  if (action === 'CREATE') outcomes.get(previewToken)!.requestKey = createRequestKey(userId, args);
  return outcome;
}

interface ReadBackVerdict {
  verification: WriteVerification;
  delta?: { field: string; requested: unknown; actual: unknown };
  reason?: string;
}

function verify(action: string, params: any, minor: any, readBack: Record<string, any> | null): ReadBackVerdict {
  const unconfirmed = (reason: string): ReadBackVerdict => ({ verification: 'UNCONFIRMED', reason });
  const mismatch = (field: string, requested: unknown, actual: unknown): ReadBackVerdict =>
    ({ verification: 'MISMATCH', delta: { field, requested, actual } });
  const absent = (field: string) => unconfirmed(`${field} was absent on read-back`);
  if (!readBack) return unconfirmed('read-back returned no object');
  const expectedStatus = action === 'CREATE' ? 'PAUSED' : params.status;
  // ENG-3305: an unreadable status is unverified, not a divergence.
  if (expectedStatus !== undefined && (readBack.status === undefined || readBack.status === null)) return absent('status');
  if (expectedStatus !== undefined && readBack.status !== expectedStatus) return mismatch('status', expectedStatus, readBack.status);
  for (const field of ['daily_budget', 'lifetime_budget', 'bid_amount', 'spend_cap'] as const) {
    if (minor?.[field] === undefined) continue;
    if (readBack[field] === undefined || readBack[field] === null) return absent(field);
    if (Number(readBack[field]) !== Number(minor[field])) return mismatch(field, minor[field], readBack[field]);
  }
  if (action !== 'UPDATE') return { verification: 'CONFIRMED' };
  for (const field of ['bid_strategy', 'name', 'creative_id'] as const) {
    if (params[field] === undefined) continue;
    if (readBack[field] === undefined || readBack[field] === null) return absent(field);
    if (String(readBack[field]) !== String(params[field])) return mismatch(field, params[field], readBack[field]);
  }
  for (const field of TIME_FIELDS) {
    if (params[field] === undefined) continue;
    if (!readBack[field]) return absent(field);
    const got = Date.parse(readBack[field]);
    const want = Date.parse(params[field]);
    if (Number.isNaN(got) || Number.isNaN(want)) return unconfirmed(`${field} could not be parsed on read-back`);
    if (got !== want) return mismatch(field, params[field], readBack[field]);
  }
  if (params.targeting !== undefined) {
    if (!readBack.targeting || typeof readBack.targeting !== 'object') return absent('targeting');
    if (!targetingApplied(params.targeting, readBack.targeting)) return mismatch('targeting', params.targeting, readBack.targeting);
    // A full replacement that leaves out a list (e.g. drops all exclusions) must remove it.
    for (const key of REMOVABLE_TARGETING_LISTS) {
      if (params.targeting[key] === undefined && Array.isArray(readBack.targeting[key]) && readBack.targeting[key].length) {
        return mismatch(`targeting.${key}`, null, readBack.targeting[key]);
      }
    }
  }
  return { verification: 'CONFIRMED' };
}

/**
 * Meta enriches targeting on read (names, defaults, automation flags), so objects are checked
 * by containment: every key sent must be present in what Meta reports. Lists must match
 * exactly as sets (Meta does not add list items): objects by `id`/`key` when they have one,
 * primitives by value. Such an object's name is not compared: Meta answers with its own name for the id (ENG-3743).
 * An empty list (or null) sent means "none", matched by an absent field.
 */
export function targetingApplied(sent: any, got: any): boolean {
  if (sent === null || (Array.isArray(sent) && sent.length === 0)) {
    return got === undefined || got === null || (Array.isArray(got) && got.length === 0);
  }
  if (Array.isArray(sent)) {
    if (!Array.isArray(got) || got.length !== sent.length) return false;
    const left = [...got]; // each item Meta answers with matches one sent item, so a repeated id can't hide another one
    return sent.every((item) => {
      if (item && typeof item === 'object') {
        const k = item.id !== undefined ? 'id' : item.key !== undefined ? 'key' : null;
        if (!k) return got.some((g: any) => targetingApplied(item, g));
        const at = left.findIndex((g: any) => g && String(g[k]) === String(item[k]) && targetingApplied({ ...item, name: undefined }, g));
        return at >= 0 && left.splice(at, 1).length === 1;
      }
      return got.map(String).includes(String(item));
    });
  }
  if (sent && typeof sent === 'object') {
    if (!got || typeof got !== 'object') return false;
    return Object.keys(sent).every((k) => sent[k] === undefined || targetingApplied(sent[k], got[k]));
  }
  return got !== undefined && got !== null && String(got) === String(sent);
}
