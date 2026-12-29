/**
 * ENG-2823 — guarded Google Ads writes for external Zoma agents (provider #2 of the
 * ENG-2303 guarded-write flow; Meta's is metaToolkitWrites.ts).
 *
 * Allowed: BUDGET CREATE/UPDATE (amount), CAMPAIGN CREATE (PMax with its brand business name +
 * logo) / UPDATE status or name, AD_GROUP CREATE / UPDATE status or name+cpc_bid (ENG-2959),
 * CAMPAIGN_CONVERSION_GOAL UPDATE.
 * ENG-2928: KEYWORD ADD / UPDATE status / REMOVE / ADD_NEGATIVE (ad group or campaign level),
 * AD CREATE (RESPONSIVE_SEARCH_AD) / UPDATE status or RSA content (ENG-2979), ASSET_GROUP CREATE / UPDATE status, and
 * ASSET UPLOAD (image/logo from https or a staged file, text, YouTube video).
 * Everything else stays refused by googleToolkitManifest.assertGoogleToolkitCall.
 *
 * ASSET UPLOAD cannot spend (an asset does nothing until an ad / asset group uses it, and those
 * are created PAUSED on this guarded path), so — like Meta's creative upload — it runs without
 * a preview token, behind the same write gate, key scope, read-back and metering.
 *
 * Flow (shared guard, zomaWriteGuard.ts):
 *   1. Shape validation — pure, before any credential or Google call (ENG-2036).
 *   2. Payment method + usable Google Ads connection (assertZomaWriteReady 'google_ads').
 *   3. Read the current state the preview describes (target, budget, shared-budget usage).
 *   4. GOOGLE_TOOLKIT_SPEND_CEILING (mirrors META_TOOLKIT_SPEND_CEILING, micros) — on budget
 *      amounts, and on enabling a campaign at its current budget. Unset/empty → built-in
 *      DEFAULT_GOOGLE_X_SPEND_CEILING ($500/day, ≤2x per change; ENG-3212), never "no ceiling".
 *   5. No confirm → PREVIEW + single-use preview_token bound to the user, the exact arguments
 *      AND the state read in step 3. A create, add or edit is first checked by Google with
 *      validateOnly (ENG-3960), which applies nothing; what Google refuses gets no preview.
 *   6. confirm=true + matching token → dispatched ONCE through the same call_google_ads_api
 *      handler Emma uses (tracking pre-flight on enable, PAUSED defaults, ENG-592 read-back)
 *      → independent read-back. Only CONFIRMED is success; ENG-592's "accepted but unchanged"
 *      is MISMATCH, never success. A failure without a definite answer (timeout, network,
 *      5xx) may have applied, so it is UNCONFIRMED (metered), never "did not apply".
 *
 * Money: callers send MAJOR currency units (amount: 50 = $50.00); converted to micros using
 * the account currency's minor-unit precision (more precision than the currency has is
 * refused, not rounded) and echoed as both.
 */
import { trackingMessageForZoma, ZOMA_NO_TRACKING_OVERRIDE } from '../services/googleAdsTrackingPreflight';
import { watchChanges } from '../utils/acceptedChange';
import { getJwtSecret } from '../config/jwt';
import { evaluateMetaSpendCeiling, SPEND_CEILING_RAISE_PATH, type MetaSpendCeilingPolicy, type MetaSpendCeilingVerdict } from '../services/agentMode/metaSpendCeiling';
import { CHECKED_ON_CONFIRM } from './zomaNextStep';
import { describeGoogleConstants } from './googleConstantNames';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { spendCannotRise } from './zomaSpendDirection';
import { youtubeAdsWritesEnabled } from './zomaToolDefinitions';
import { assertBidTargetIsAddressable } from '../services/googleAdsBidTargets';
import { pinnedPositions } from '../utils/googleAdPins';
import { resolveZomaImageUrl } from './metaToolkitCreatives';
import { assertZomaWriteReady, ZomaNotReadyError } from './zomaOnboarding';
import { classifyCampaignChange, type CampaignChange, type CampaignChangeClassification } from '../services/campaignChangeRiskPolicy';
import {
  consumeToken, defaultConsumedTokenStore, type ConsumedTokens, isCutOffStatus, previewFingerprint, previewResponse, previewTokenMatches, type WriteVerification,
} from './zomaWriteGuard';

export type GoogleReadKind =
  | 'budget' | 'campaign' | 'ad_group' | 'campaign_conversion_goal'
  | 'keyword' | 'ad' | 'asset' | 'asset_group'
  /** Multi-row reads (arrays / aggregates), keyed by the parent's resource name. */
  | 'ad_group_keywords' | 'campaign_negative_keywords' | 'campaign_brand' | 'campaign_conversion_goals' | 'campaign_locations';

export interface GoogleBudgetState {
  resourceName: string; name?: string; amountMicros: number; explicitlyShared: boolean; referenceCount: number; status?: string;
  /** Only on a total budget (see totalBudgetMicros): the whole amount for the campaign's dates. `amountMicros` means nothing then. */
  totalMicros?: number;
  /** Advertising channel type of every campaign using the budget (set by the default reader; null when that read failed). Decides which tool may change it. */
  channelTypes?: string[] | null;
}
export interface GoogleCampaignState {
  resourceName: string; name?: string; status: string; budget?: string; channelType?: string;
  /** network_settings (proto3 JSON omits false, so absent reads as false). */
  googleSearch?: boolean; searchPartners?: boolean; displayNetwork?: boolean;
}
export interface GoogleAdGroupState { resourceName: string; name?: string; status: string; campaign?: string; cpcBidMicros?: number }
export interface GoogleKeywordState { resourceName: string; text: string; matchType: string; status?: string; /** Undefined: Google's answer didn't say. */ negative?: boolean; adGroup?: string }
export interface GoogleAdState { resourceName: string; status: string; type?: string; adGroup?: string; finalUrls?: string[]; headlines?: string[]; descriptions?: string[];
  /** ENG-3817: pinned position (HEADLINE_1, ...) by text. */
  headlinePins?: Record<string, string>; descriptionPins?: Record<string, string> }
export interface GoogleAssetState { resourceName: string; name?: string; type: string; text?: string }
export interface GoogleAssetGroupState { resourceName: string; name?: string; status: string; campaign?: string; finalUrls?: string[] }
export interface GoogleCampaignBrand { businessName?: string; logoAssets: string[] }

export interface GoogleToolkitWriteDeps {
  assertReady: (userId: string) => Promise<void>;
  read: (userId: string, customerId: string, kind: GoogleReadKind, resourceName: string) => Promise<any | null>;
  /** One GAQL query on the resolved customer, for the names of location ids. Without it the preview shows the ids. */
  query?: (userId: string, customerId: string, gaql: string) => Promise<any[]>;
  /** The call_google_ads_api handler Emma registers (emma/googleAdsTools.ts). */
  dispatch: (userId: string, args: Record<string, unknown>) => Promise<any>;
  /** ENG-3960: the same call as `dispatch`, checked by Google (validateOnly) and never applied. The failed result only when Google refused that request. */
  check?: (userId: string, args: Record<string, unknown>) => Promise<any>;
  /** Staged file (caller's own) or public https image URL → the URL Google's uploader fetches. Defaults to the Meta creative rule. */
  resolveImageUrl?: (userId: string, raw: unknown, field: string) => Promise<string>;
  spendCeilingPolicy: () => MetaSpendCeilingPolicy | null;
  secret: () => string;
  now: () => number;
  consumedTokens: ConsumedTokens;
  /** ENG-3264: shadow-only risk telemetry on PREVIEW. Never affects the response. */
  shadowClassify?: (change: CampaignChange, classification: CampaignChangeClassification) => void;
  /** Whether Demand Gen / Video campaigns are reserved for youtube_ads_write (default: ZOMA_YOUTUBE_ADS_ENABLED=true). Off: google_ads_write behaves as it did before YouTube ads existed. */
  youtubeRulesOn?: () => boolean;
}

/**
 * Built-in ceiling when the env var is unset or empty (ENG-3212): $500/day, at most 2x per change.
 * Prod EB is at CloudFormation's 4096-char EnvironmentVariables limit, so the env var cannot be
 * relied on to exist. Mirrors DEFAULT_LINKEDIN_SPEND_CEILING.
 */
export const DEFAULT_GOOGLE_X_SPEND_CEILING: Readonly<MetaSpendCeilingPolicy> = Object.freeze({ maxDailyBudget: 500_000_000, maxChangeRatio: 2 });

/**
 * Global ceiling for external Google (and X) writes, in MICROS (Google's native unit):
 * {"maxDailyBudget": 100000000, "maxChangeRatio": 3}. Unset/empty = DEFAULT_GOOGLE_X_SPEND_CEILING;
 * a set value fully replaces the default; malformed = fail closed.
 * `raw` is required so X passes its own env var and never inherits Google's.
 */
export function googleSpendCeilingPolicyFromEnv(raw: string | undefined): MetaSpendCeilingPolicy {
  if (!raw) return { ...DEFAULT_GOOGLE_X_SPEND_CEILING };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed.maxDailyBudget !== undefined || parsed.maxChangeRatio !== undefined)) return { maxDailyBudget: parsed.maxDailyBudget, maxChangeRatio: parsed.maxChangeRatio };
  } catch {
    /* fall through */
  }
  return { maxChangeRatio: -1 }; // invalid on purpose → evaluator refuses
}

const RESOURCE: Record<GoogleReadKind, string> = {
  budget: 'campaignBudgets', campaign: 'campaigns', ad_group: 'adGroups', campaign_conversion_goal: 'campaignConversionGoals',
  keyword: 'adGroupCriteria', ad: 'adGroupAds', asset: 'assets', asset_group: 'assetGroups',
  ad_group_keywords: 'adGroups', campaign_negative_keywords: 'campaigns', campaign_brand: 'campaigns',
  campaign_conversion_goals: 'campaigns', campaign_locations: 'campaigns',
};
/** Composite ids (`<adGroupId>~<id>`); every other resource is a bare numeric id. */
const COMPOSITE_ID: Partial<Record<GoogleReadKind, true>> = { keyword: true, ad: true };
const MULTI_ROW: Partial<Record<GoogleReadKind, true>> = { ad_group_keywords: true, campaign_negative_keywords: true, campaign_brand: true, campaign_conversion_goals: true, campaign_locations: true };
const KEYWORD_FIELDS = 'ad_group_criterion.resource_name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group_criterion.negative, ad_group_criterion.ad_group';
const GAQL: Record<GoogleReadKind, string> = {
  campaign_conversion_goal: 'SELECT campaign.name, campaign_conversion_goal.resource_name, campaign_conversion_goal.campaign, campaign_conversion_goal.category, campaign_conversion_goal.origin, campaign_conversion_goal.biddable FROM campaign_conversion_goal WHERE campaign_conversion_goal.resource_name = ',
  budget: 'SELECT campaign_budget.resource_name, campaign_budget.name, campaign_budget.amount_micros, campaign_budget.period, campaign_budget.total_amount_micros, campaign_budget.explicitly_shared, campaign_budget.reference_count, campaign_budget.status FROM campaign_budget WHERE campaign_budget.resource_name = ',
  campaign: 'SELECT campaign.resource_name, campaign.name, campaign.status, campaign.campaign_budget, campaign.advertising_channel_type, campaign.network_settings.target_google_search, campaign.network_settings.target_search_network, campaign.network_settings.target_content_network FROM campaign WHERE campaign.resource_name = ',
  campaign_locations: 'SELECT campaign_criterion.location.geo_target_constant FROM campaign_criterion WHERE campaign_criterion.type = \'LOCATION\' AND campaign_criterion.negative = FALSE AND campaign_criterion.status != \'REMOVED\' AND campaign_criterion.campaign = ',
  campaign_conversion_goals: 'SELECT campaign.name, campaign_conversion_goal.resource_name, campaign_conversion_goal.campaign, campaign_conversion_goal.category, campaign_conversion_goal.origin, campaign_conversion_goal.biddable FROM campaign_conversion_goal WHERE campaign_conversion_goal.campaign = ',
  ad_group: 'SELECT ad_group.resource_name, ad_group.name, ad_group.status, ad_group.campaign, ad_group.cpc_bid_micros FROM ad_group WHERE ad_group.resource_name = ',
  keyword: `SELECT ${KEYWORD_FIELDS} FROM ad_group_criterion WHERE ad_group_criterion.resource_name = `,
  ad: 'SELECT ad_group_ad.resource_name, ad_group_ad.status, ad_group_ad.ad_group, ad_group_ad.ad.type, ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions FROM ad_group_ad WHERE ad_group_ad.resource_name = ',
  asset: 'SELECT asset.resource_name, asset.name, asset.type, asset.text_asset.text FROM asset WHERE asset.resource_name = ',
  asset_group: 'SELECT asset_group.resource_name, asset_group.name, asset_group.status, asset_group.campaign, asset_group.final_urls FROM asset_group WHERE asset_group.resource_name = ',
  ad_group_keywords: `SELECT ${KEYWORD_FIELDS} FROM ad_group_criterion WHERE ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED' AND ad_group_criterion.ad_group = `,
  campaign_negative_keywords: 'SELECT campaign_criterion.resource_name, campaign_criterion.keyword.text, campaign_criterion.keyword.match_type, campaign_criterion.negative, campaign_criterion.campaign FROM campaign_criterion WHERE campaign_criterion.type = \'KEYWORD\' AND campaign_criterion.negative = TRUE AND campaign_criterion.status != \'REMOVED\' AND campaign_criterion.campaign = ',
  campaign_brand: 'SELECT campaign_asset.resource_name, campaign_asset.field_type, campaign_asset.asset, asset.text_asset.text FROM campaign_asset WHERE campaign_asset.status != \'REMOVED\' AND campaign_asset.field_type IN (\'BUSINESS_NAME\', \'LOGO\') AND campaign_asset.campaign = ',
};

/** Resource names are only accepted inside the resolved customer (also keeps GAQL injection-free). */
export function isCustomerResource(customerId: string, kind: GoogleReadKind, value: unknown): value is string {
  if (!/^\d+$/.test(customerId)) return false;
  if (kind === 'campaign_conversion_goal') return typeof value === 'string' && new RegExp(`^customers/${customerId}/campaignConversionGoals/\\d+~[A-Z][A-Z_]*~[A-Z][A-Z_]*$`).test(value);
  const id = COMPOSITE_ID[kind] ? '\\d+~\\d+' : '\\d+';
  return typeof value === 'string' && new RegExp(`^customers/${customerId}/${RESOURCE[kind]}/${id}$`).test(value);
}

export function mapGoogleReadRow(kind: GoogleReadKind, row: any): any | null {
  if (!row) return null;
  if (kind === 'campaign_conversion_goal' || kind === 'campaign_conversion_goals') {
    const g = row.campaignConversionGoal;
    // ENG-2995: Google Ads REST (proto3 JSON) omits `false` booleans, so a non-biddable goal
    // arrives with no `biddable` field. The query selects it, so absent means false.
    if (!g?.resourceName || (g.biddable !== undefined && typeof g.biddable !== 'boolean')) return null;
    return { resourceName: g.resourceName, campaign: g.campaign, name: row.campaign?.name, category: g.category, origin: g.origin, biddable: g.biddable === true };
  }
  if (kind === 'budget') {
    const b = row.campaignBudget;
    if (!b?.resourceName) return null;
    const totalMicros = totalBudgetMicros(b);
    return {
      resourceName: b.resourceName, name: b.name, amountMicros: Number(b.amountMicros),
      explicitlyShared: b.explicitlyShared === true, referenceCount: Number(b.referenceCount ?? 0), status: b.status,
      ...(totalMicros !== undefined ? { totalMicros } : {}),
    } as GoogleBudgetState;
  }
  if (kind === 'campaign') {
    const c = row.campaign;
    return c?.resourceName ? ({
      resourceName: c.resourceName, name: c.name, status: c.status, budget: c.campaignBudget, channelType: c.advertisingChannelType,
      googleSearch: c.networkSettings?.targetGoogleSearch === true, searchPartners: c.networkSettings?.targetSearchNetwork === true, displayNetwork: c.networkSettings?.targetContentNetwork === true,
    } as GoogleCampaignState) : null;
  }
  if (kind === 'keyword' || kind === 'ad_group_keywords') {
    const k = row.adGroupCriterion;
    // ENG-3973: for one keyword, a missing or unreadable field stays unknown, so its removal needs the user's approval.
    const negative = kind === 'keyword' && typeof k?.negative !== 'boolean' ? undefined : k?.negative === true;
    return k?.resourceName && k.keyword?.text
      ? ({ resourceName: k.resourceName, text: k.keyword.text, matchType: k.keyword.matchType, status: k.status, negative, adGroup: k.adGroup } as GoogleKeywordState) : null;
  }
  if (kind === 'campaign_negative_keywords') {
    const k = row.campaignCriterion;
    return k?.resourceName && k.keyword?.text
      ? ({ resourceName: k.resourceName, text: k.keyword.text, matchType: k.keyword.matchType, negative: k.negative === true } as GoogleKeywordState) : null;
  }
  if (kind === 'ad') {
    const a = row.adGroupAd;
    return a?.resourceName ? ({ resourceName: a.resourceName, status: a.status, type: a.ad?.type, adGroup: a.adGroup, finalUrls: a.ad?.finalUrls,
      headlines: a.ad?.responsiveSearchAd?.headlines?.map((h: any) => h.text), descriptions: a.ad?.responsiveSearchAd?.descriptions?.map((d: any) => d.text),
      headlinePins: pinnedPositions(a.ad?.responsiveSearchAd?.headlines), descriptionPins: pinnedPositions(a.ad?.responsiveSearchAd?.descriptions) } as GoogleAdState) : null;
  }
  if (kind === 'asset') {
    const a = row.asset;
    return a?.resourceName && a.type ? ({ resourceName: a.resourceName, name: a.name, type: a.type, text: a.textAsset?.text } as GoogleAssetState) : null;
  }
  if (kind === 'asset_group') {
    const g = row.assetGroup;
    return g?.resourceName ? ({ resourceName: g.resourceName, name: g.name, status: g.status, campaign: g.campaign, finalUrls: g.finalUrls } as GoogleAssetGroupState) : null;
  }
  const g = row.adGroup;
  return g?.resourceName ? ({
    resourceName: g.resourceName, name: g.name, status: g.status, campaign: g.campaign,
    ...(g.cpcBidMicros !== undefined && g.cpcBidMicros !== null ? { cpcBidMicros: Number(g.cpcBidMicros) } : {}),
  } as GoogleAdGroupState) : null;
}

/** Multi-row reads: keyword lists, and a campaign's brand (business name + logos). */
export function mapGoogleReadRows(kind: GoogleReadKind, rows: any[]): any {
  if (kind === 'campaign_locations') {
    // geoTargetConstants/<id> → numeric id, the form location_target_ids is given in.
    return rows.map((r) => Number(String(r?.campaignCriterion?.location?.geoTargetConstant ?? '').split('/').pop())).filter((n) => Number.isSafeInteger(n) && n > 0);
  }
  if (kind === 'campaign_brand') {
    const brand: GoogleCampaignBrand = { logoAssets: [] };
    for (const r of rows) {
      if (r?.campaignAsset?.fieldType === 'BUSINESS_NAME' && r.asset?.textAsset?.text) brand.businessName = r.asset.textAsset.text;
      if (r?.campaignAsset?.fieldType === 'LOGO' && r.campaignAsset.asset) brand.logoAssets.push(r.campaignAsset.asset);
    }
    return brand;
  }
  return rows.map((r) => mapGoogleReadRow(kind, r)).filter(Boolean);
}

// Loaded lazily: the Google service stack is not imported unless a Google write runs.
export const defaultGoogleToolkitWriteDeps: GoogleToolkitWriteDeps = {
  assertReady: (userId) => assertZomaWriteReady(userId, undefined, 'google_ads'),
  read: async (userId, customerId, kind, resourceName) => {
    if (!isCustomerResource(customerId, kind, resourceName)) return null;
    const { googleAdsService } = await import('../services/googleAdsService');
    const rows = await googleAdsService.queryReporting(userId, customerId, `${GAQL[kind]}'${resourceName}'`);
    if (MULTI_ROW[kind]) return mapGoogleReadRows(kind, rows);
    const mapped = rows.length === 1 ? mapGoogleReadRow(kind, rows[0]) : null;
    if (mapped && kind === 'budget' && youtubeAdsWritesEnabled()) {
      // Which kinds of campaign use this budget: a Demand Gen / Video campaign's budget is not changed through this tool.
      // Sorted and de-duplicated so the preview fingerprint does not depend on the order Google returns the rows in.
      mapped.channelTypes = await googleAdsService.queryReporting(userId, customerId,
        `SELECT campaign.advertising_channel_type FROM campaign WHERE campaign.status != 'REMOVED' AND campaign.campaign_budget = '${resourceName}'`)
        .then((r: Array<{ campaign?: { advertisingChannelType?: string } }>) => [...new Set(r.map((x) => String(x?.campaign?.advertisingChannelType ?? '')).filter(Boolean))].sort(), () => null);
    }
    return mapped;
  },
  query: async (userId, customerId, gaql) => (await import('../services/googleAdsService')).googleAdsService.queryReporting(userId, customerId, gaql),
  dispatch: async (userId, args) => (await import('../emma/googleAdsTools')).callGoogleAdsApiTool.execute(args, { userId }),
  check: async (userId, args) => {
    const { googleAdsService } = await import('../services/googleAdsService');
    const { result, refused } = await googleAdsService.checkOnly(() => defaultGoogleToolkitWriteDeps.dispatch(userId, args));
    return refused ? result : null; // any other failure (a login that can't be refreshed, a read) says nothing about the request
  },
  spendCeilingPolicy: () => googleSpendCeilingPolicyFromEnv(process.env.GOOGLE_TOOLKIT_SPEND_CEILING),
  secret: () => getJwtSecret(),
  now: () => Date.now(),
  consumedTokens: defaultConsumedTokenStore,
};

const CPA_TARGETS = ['MAXIMIZE_CONVERSIONS', 'TARGET_CPA'];
const ROAS_TARGETS = ['MAXIMIZE_CONVERSION_VALUE', 'TARGET_ROAS'];
/** ENG-3940: Google takes none of these on Performance Max (checked with validateOnly). */
const NOT_ON_PMAX = ['TARGET_SPEND', 'MANUAL_CPC', 'TARGET_IMPRESSION_SHARE'];
/** Strategies whose target the service would otherwise default silently (0 CPA, 100% ROAS / share). */
const TARGET_REQUIRED = ['TARGET_CPA', 'TARGET_ROAS', 'TARGET_IMPRESSION_SHARE'];

/**
 * CAMPAIGN CREATE bid target, validated and normalised so the preview shows exactly what is
 * sent: a CPA in major units rounded to the currency's digits, a ROAS ratio > 0, or an
 * impression-share fraction in (0, 1].
 */
function bidTarget(strategy: unknown, raw: unknown, currency: string): number | undefined {
  const s = String(strategy ?? '');
  if (raw === undefined) {
    if (TARGET_REQUIRED.includes(s)) throw new MetaToolkitRefusal(`${s} requires bidding_strategy_target.`);
    return undefined;
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) throw new MetaToolkitRefusal('bidding_strategy_target must be a number greater than 0.');
  if (CPA_TARGETS.includes(s)) return positiveMicros(raw, currency, 'bidding_strategy_target') / 1_000_000;
  if (s === 'TARGET_IMPRESSION_SHARE' && raw > 1) throw new MetaToolkitRefusal('bidding_strategy_target for TARGET_IMPRESSION_SHARE is a fraction in (0, 1], e.g. 0.65 for 65%.');
  return raw;
}

/** ENG-3940: Google never accepts these on a shared budget (checked with validateOnly), so they are refused before the preview. */
function refuseSharedBudget(budget: GoogleBudgetState, args: any): void {
  if (!budget.explicitlyShared) return;
  if (args.type === 'PERFORMANCE_MAX') {
    throw new MetaToolkitRefusal('This budget is shared, and Performance Max needs its own. Create one with BUDGET CREATE without explicitly_shared. Nothing was sent.');
  }
  if (['MAXIMIZE_CONVERSIONS', 'MAXIMIZE_CONVERSION_VALUE'].includes(args.bidding_strategy) && args.bidding_strategy_target === undefined) {
    throw new MetaToolkitRefusal(`This budget is shared, and Google does not allow ${args.bidding_strategy} without a target on a shared budget. Set bidding_strategy_target or use a budget of its own. Nothing was sent.`);
  }
}

/** CAMPAIGN CREATE preview: the strategy with its target and CPC cap, from the dispatched values. */
function biddingLabel(d: Record<string, unknown>, currency: string): string {
  if (d.bidding_strategy_resource_name) return `portfolio strategy ${d.bidding_strategy_resource_name}`;
  const s = String(d.bidding_strategy);
  const t = d.bidding_strategy_target as number | undefined;
  const ceiling = d.cpc_bid_ceiling_micros as number | undefined;
  const parts: string[] = [];
  if (t !== undefined && CPA_TARGETS.includes(s)) parts.push(`target CPA ${formatMicros(Math.round(t * 1_000_000), currency)}`);
  if (t !== undefined && ROAS_TARGETS.includes(s)) parts.push(`target ROAS ${t} (${Math.round(t * 100)}%)`);
  if (t !== undefined && s === 'TARGET_IMPRESSION_SHARE') parts.push(`${Math.round(t * 100)}% impression share`);
  if (ceiling !== undefined) parts.push(`max CPC cap ${formatMicros(ceiling, currency)}`);
  else if (s === 'TARGET_IMPRESSION_SHARE') parts.push(`max CPC cap ${formatMicros(100_000_000, currency)} (default)`);
  else if (s === 'TARGET_SPEND') parts.push('no max CPC cap');
  return `${s}${parts.length ? ` (${parts.join(', ')})` : ''}`;
}

function currencyDigits(currency: string): number {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** Major units → micros at the currency's precision. Refuses (never rounds) extra precision. */
export function majorToMicros(amount: unknown, currency: string, field: string): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new MetaToolkitRefusal(`${field} must be a non-negative number in major units of ${currency} (e.g. 50 = 50.00 ${currency}).`);
  }
  const digits = currencyDigits(currency);
  const minor = Math.round(amount * 10 ** digits);
  if (Math.abs(minor / 10 ** digits - amount) > 1e-9) {
    throw new MetaToolkitRefusal(`${field} ${amount} has more decimals than ${currency} allows (${digits}). Nothing was sent.`);
  }
  const micros = minor * 10 ** (6 - digits);
  // A huge amount must not reach Google as an imprecise float / "1e+21" (Hardening, ENG-2823).
  if (!Number.isSafeInteger(micros)) throw new MetaToolkitRefusal(`${field} ${amount} is too large. Nothing was sent.`);
  return micros;
}

const positiveMicros = (amount: unknown, currency: string, field: string): number => {
  const micros = majorToMicros(amount, currency, field);
  if (micros <= 0) throw new MetaToolkitRefusal(`${field} must be greater than 0.`);
  return micros;
};

export function formatMicros(micros: number, currency: string): string {
  const digits = currencyDigits(currency);
  return `${(micros / 1e6).toFixed(digits)} ${currency}`;
}

/**
 * A daily-budget spend-ceiling refusal in the account currency. The shared core reports raw
 * micros; Google and X show the same verdict as money. INVALID verdicts pass through unchanged.
 */
export function spendCeilingRefusalMessage(
  verdict: Extract<MetaSpendCeilingVerdict, { allowed: false }>,
  policy: MetaSpendCeilingPolicy,
  proposedAmount: unknown,
  prior: unknown,
  currency: string,
  field = 'daily_budget',
): string {
  if (verdict.code !== 'SPEND_CEILING_EXCEEDED') return verdict.message;
  const proposed = Number(proposedAmount);
  if (verdict.ceiling === 'maxDailyBudget') {
    return `daily_budget ${formatMicros(proposed, currency)} exceeds this account's max daily budget of ${formatMicros(policy.maxDailyBudget!, currency)}. ${SPEND_CEILING_RAISE_PATH}`;
  }
  const before = Number(prior);
  const ratio = before === 0 ? 'an increase from 0' : `${(proposed / before).toFixed(2)}x`;
  return `${field} change ${formatMicros(before, currency)} -> ${formatMicros(proposed, currency)} is ${ratio}, above this account's max single-change ratio of ${policy.maxChangeRatio}x. ${SPEND_CEILING_RAISE_PATH}`;
}

/**
 * ENG-3639: a campaign total budget (period CUSTOM_PERIOD) has one amount for the campaign's dates, in total_amount_micros, and
 * no daily amount. Returns that total (NaN when it can't be read), or undefined for a daily budget.
 * https://developers.google.com/google-ads/api/docs/campaigns/budgets/create-budgets
 */
export function totalBudgetMicros(budget: { period?: unknown; totalAmountMicros?: unknown }): number | undefined {
  if (budget.period !== 'CUSTOM_PERIOD') return undefined;
  const total = Number(budget.totalAmountMicros);
  return total > 0 ? total : NaN;
}

const totalBudgetText = (total: number, currency: string) => (Number.isFinite(total) ? `${formatMicros(total, currency)} in total` : 'one total amount');

/** ENG-3642: Google can answer without the amount. Nothing is put on, or turned on at, a daily budget Zoma can't read. */
function refuseUnreadableBudget(budget: GoogleBudgetState): void {
  if (budget.totalMicros !== undefined || Number.isFinite(budget.amountMicros)) return;
  throw new MetaToolkitRefusal(`The amount of budget "${budget.name ?? budget.resourceName}" could not be read from Google Ads, so this is refused. Nothing was sent. Try again shortly.`);
}

/** Zoma sets daily amounts only, so a total budget is never changed or given to a new campaign. */
export function refuseTotalBudget(total: number | undefined, name: string, currency: string): void {
  if (total === undefined) return;
  throw new MetaToolkitRefusal(`Budget "${name}" is a total budget for the campaign's dates (${totalBudgetText(total, currency)}), not a daily budget. Zoma sets daily budgets only. Change it in Google Ads. Nothing was sent.`);
}

/** The preview line for enabling on a total budget. A campaign can't spend more than its total on any day, so a total within the daily limit is safe; anything else is refused. */
export function totalBudgetEnableLine(total: number, name: string, policy: MetaSpendCeilingPolicy | null, currency: string): string {
  if (!Number.isFinite(total)) throw new MetaToolkitRefusal(`Budget "${name}" is a total budget for the campaign's dates and its amount could not be read, so enabling is refused. Nothing was sent.`);
  if (policy?.maxDailyBudget !== undefined && total > policy.maxDailyBudget) {
    throw new MetaToolkitRefusal(
      `Budget "${name}" is ${formatMicros(total, currency)} in total for the campaign's dates, not a daily budget. That is above this account's limit of ${formatMicros(policy.maxDailyBudget, currency)} a day, `
      + 'and Zoma cannot limit how much of a total is spent in one day, so it does not enable this. Enable it in Google Ads. Nothing was sent.',
    );
  }
  return `Budget "${name}": ${formatMicros(total, currency)} in total for the campaign's dates (= ${total} micros), not a daily amount.`;
}

export interface ToolkitKeyword { text: string; matchType: 'BROAD' | 'PHRASE' | 'EXACT' }

interface ValidatedWrite {
  /** Exactly what call_google_ads_api receives (internal micros field names). */
  dispatchArgs: Record<string, unknown>;
  /** The existing object an UPDATE / REMOVE changes (read before and after). */
  target?: { kind: GoogleReadKind; resourceName: string };
  /** CREATE / ADD: the existing object the new one is added to (read for the preview). */
  parent?: { kind: GoogleReadKind; resourceName: string };
  budgetMicros?: number;
  expectedStatus?: 'ENABLED' | 'PAUSED';
  /** ENG-2959: CAMPAIGN / AD_GROUP non-status UPDATE — the values the read-back must show. */
  expectedEdit?: { name?: string; cpcBidMicros?: number; searchPartners?: boolean; displayNetwork?: boolean };
  /** ENG-2979: AD UPDATE responsive search ad content — the values the read-back must show. */
  expectedAdContent?: { headlines?: string[]; descriptions?: string[]; finalUrl?: string };
  /** ENG-3817: AD UPDATE — the pins of the texts that stay, which the read-back must still show. */
  expectedPins?: { headlines: Record<string, string>; descriptions: Record<string, string> };
  /** KEYWORD ADD / ADD_NEGATIVE: what the read-back of the parent's keyword list must contain. */
  keywords?: ToolkitKeyword[];
  /** Keyword list read before (duplicates) and after (read-back) the write. */
  keywordList?: { kind: 'ad_group_keywords' | 'campaign_negative_keywords'; resourceName: string; negative: boolean };
  /** ASSET UPLOAD: non-spending, so no preview token. */
  direct?: boolean;
}

/** Google Ads text limits (characters). */
export const GOOGLE_TEXT_LIMITS = {
  rsaHeadlines: { min: 3, max: 15, chars: 30 },
  rsaDescriptions: { min: 2, max: 4, chars: 90 },
  pmaxHeadlines: { min: 3, max: 15, chars: 30 },
  pmaxLongHeadlines: { min: 1, max: 5, chars: 90 },
  pmaxDescriptions: { min: 2, max: 5, chars: 90 },
  businessName: 25,
  keyword: 80,
  keywordWords: 10,
  keywordsPerCall: 100,
  textAsset: 90,
} as const;
const MATCH_TYPES = ['BROAD', 'PHRASE', 'EXACT'];

const COMMON = ['customer_id', 'entity_type', 'action'];
const ALLOWED: Record<string, string[]> = {
  'CAMPAIGN_CONVERSION_GOAL UPDATE': ['resource_name', 'biddable'],
  'BUDGET CREATE': ['name', 'amount', 'explicitly_shared'],
  'BUDGET UPDATE': ['budget_resource_name', 'amount'],
  'CAMPAIGN CREATE': ['name', 'type', 'budget_resource_name', 'bidding_strategy', 'bidding_strategy_resource_name', 'bidding_strategy_target', 'cpc_bid_ceiling', 'location_target_ids', 'status', 'brand_business_name', 'brand_logo_asset_resource_name', 'target_search_network', 'target_content_network'],
  'CAMPAIGN UPDATE': ['campaign_resource_name', 'status', 'name', 'target_search_network', 'target_content_network'],
  'AD_GROUP CREATE': ['name', 'campaign_resource_name', 'type', 'cpc_bid', 'status'],
  'AD_GROUP UPDATE': ['ad_group_resource_name', 'status', 'name', 'cpc_bid'],
  'KEYWORD ADD': ['ad_group_resource_name', 'keywords', 'status'],
  'KEYWORD UPDATE': ['criterion_resource_name', 'status'],
  'KEYWORD REMOVE': ['criterion_resource_name'],
  'KEYWORD ADD_NEGATIVE': ['keywords', 'ad_group_resource_name', 'campaign_resource_name'],
  'AD CREATE': ['ad_group_resource_name', 'type', 'headlines', 'descriptions', 'final_url', 'status'],
  'AD UPDATE': ['ad_resource_name', 'status', 'headlines', 'descriptions', 'final_url'],
  'ASSET UPLOAD': ['asset_type', 'name', 'data'],
  'ASSET_GROUP CREATE': ['name', 'campaign_resource_name', 'final_url', 'headlines', 'long_headlines', 'descriptions', 'square_image_assets', 'landscape_image_assets', 'logo_assets', 'video_assets', 'status'],
  'ASSET_GROUP UPDATE': ['asset_group_resource_name', 'status'],
};
const MICROS_HINT: Record<string, string> = { amount_micros: 'amount', cpc_bid_micros: 'cpc_bid', cpc_bid_ceiling_micros: 'cpc_bid_ceiling' };

const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
/** Double-width scripts (CJK, Hangul, kana, fullwidth forms) that Google counts as two characters toward ad-text limits. */
const DOUBLE_WIDTH = /[\u1100-\u115F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]/u;
/** Characters as Google counts them for these limits: code points, double-width scripts weighted 2. */
export const chars = (v: string) => [...v].reduce((n, ch) => n + (DOUBLE_WIDTH.test(ch) ? 2 : 1), 0);
/** {KeyWord:default}, {LOCATION(City):default} and {CUSTOMIZER.name:default}: the default text is what has to fit. */
const DEFAULT_TEXT_TAG = /\{(?:[Kk][Ee][Yy][Ww][Oo][Rr][Dd]|LOCATION(?:\([A-Za-z]+\))?|CUSTOMIZER\.[^:{}]+):([^{}]+)\}/g;
const COUNTDOWN_TAG = /\{(?:GLOBAL_)?COUNTDOWN\(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}, ?\d+\)\}/g;
/** Google: a countdown "could generate a string that's 8 characters long" (support.google.com/google-ads/answer/6193743). */
const COUNTDOWN_CHARS = 8;
/**
 * ENG-3761: characters of a responsive search ad line as Google limits it, which is the text put in place of a tag, not the tag.
 * A tag in any other form is counted letter by letter. https://developers.google.com/google-ads/api/docs/ads/customize-responsive-search-ads
 */
const searchAdChars = (v: string) => chars(v.replace(COUNTDOWN_TAG, '0'.repeat(COUNTDOWN_CHARS)).replace(DEFAULT_TEXT_TAG, (_tag, text: string) => text));
const normalizeKeyword = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase();
const keywordKey = (k: { text: string; matchType: string }) => `${k.matchType}:${normalizeKeyword(k.text)}`;

/** ENG-2036: every shape check, with no I/O, before credentials or Google are touched. */
export function validateGoogleWriteShape(args: any, currency: string): ValidatedWrite {
  const entity = String(args.entity_type);
  const action = String(args.action);
  const op = `${entity} ${action}`;
  const cid = String(args.customer_id ?? '');
  if (!/^\d+$/.test(cid)) throw new MetaToolkitRefusal('customer_id must be the numeric Google Ads customer id.');
  const allowed = ALLOWED[op];
  if (!allowed) throw new MetaToolkitRefusal(`${op} is not part of the Google Ads toolkit surface.`);

  const keys = Object.keys(args).filter((k) => args[k] !== undefined && !COMMON.includes(k));
  for (const key of keys) {
    if (MICROS_HINT[key]) throw new MetaToolkitRefusal(`${key} is not accepted by the Google Ads toolkit; pass ${MICROS_HINT[key]} in major units of ${currency} (it is converted to micros and echoed in the preview).`);
  }
  const extra = keys.filter((k) => !allowed.includes(k));
  if (extra.length) throw new MetaToolkitRefusal(`${op} via the Google Ads toolkit accepts only: ${allowed.join(', ')}. Not allowed: ${extra.join(', ')}.`);

  const base = { customer_id: cid, entity_type: entity, action };
  const need = (cond: unknown, message: string) => {
    if (!cond) throw new MetaToolkitRefusal(message);
  };
  const resource = (kind: GoogleReadKind, field: string) => {
    need(isCustomerResource(cid, kind, args[field]), `${field} must be a ${RESOURCE[kind]} resource name in customer ${cid} (customers/${cid}/${RESOURCE[kind]}/<id>).`);
    return args[field] as string;
  };
  /** ENG-3904: Google refuses a longer name, on a new object as on a rename. */
  const nameFits = (name: unknown = args.name, max = 255, count = chars) => need(nonBlank(name) && count(name) <= max, `name must be a non-empty string of at most ${max} characters.`);
  const createdPaused = () => {
    if (args.status !== undefined && args.status !== 'PAUSED') {
      throw new MetaToolkitRefusal('New campaigns, ad groups, keywords, ads and asset groups are always created PAUSED. Create it paused first, then enable it with a separate UPDATE status=ENABLED preview and approval.');
    }
  };
  const texts = (field: string, limits: { min: number; max: number; chars: number }, count = chars): string[] => {
    const v = args[field];
    need(Array.isArray(v) && v.length >= limits.min && v.length <= limits.max && v.every(nonBlank),
      `${field} must be ${limits.min}-${limits.max} non-empty strings.`);
    const tooLong = (v as string[]).filter((t) => count(t) > limits.chars);
    need(!tooLong.length, `${field} must be at most ${limits.chars} characters each. Too long: ${tooLong.map((t) => `"${t}" (${count(t)})`).join(', ')}.`);
    const seen = new Set<string>();
    for (const t of v as string[]) {
      const key = t.trim().toLowerCase();
      need(!seen.has(key), `${field} contains a duplicate: "${t}". Google rejects duplicate text assets.`);
      seen.add(key);
    }
    return v as string[];
  };
  const assets = (field: string, min: number, max: number): string[] => {
    const v = args[field] ?? [];
    need(Array.isArray(v) && v.length >= min && v.length <= max && v.every((a: unknown) => isCustomerResource(cid, 'asset', a)),
      `${field} must be ${min}-${max} asset resource names in customer ${cid} (customers/${cid}/assets/<id>, from ASSET UPLOAD).`);
    return v as string[];
  };
  const httpsUrl = (field: string): string => {
    let url: URL | null = null;
    try {
      url = nonBlank(args[field]) ? new URL(args[field]) : null;
    } catch {
      url = null;
    }
    need(url && url.protocol === 'https:' && !url.username && !url.password, `${field} must be an https URL.`);
    return args[field] as string;
  };
  const keywordList = (): ToolkitKeyword[] => {
    const v = args.keywords;
    need(Array.isArray(v) && v.length >= 1 && v.length <= GOOGLE_TEXT_LIMITS.keywordsPerCall,
      `keywords must be 1-${GOOGLE_TEXT_LIMITS.keywordsPerCall} items of {text, matchType}.`);
    const seen = new Set<string>();
    return (v as any[]).map((k) => {
      need(k && typeof k === 'object' && !Array.isArray(k) && Object.keys(k).every((key) => key === 'text' || key === 'matchType'),
        'Each keyword is {text, matchType} only.');
      need(nonBlank(k.text) && chars(k.text) <= GOOGLE_TEXT_LIMITS.keyword && k.text.trim().split(/\s+/).length <= GOOGLE_TEXT_LIMITS.keywordWords,
        `Keyword text must be non-empty, at most ${GOOGLE_TEXT_LIMITS.keyword} characters and ${GOOGLE_TEXT_LIMITS.keywordWords} words: "${String(k.text)}".`);
      need(MATCH_TYPES.includes(k.matchType), `matchType must be BROAD, PHRASE or EXACT ("${String(k.text)}").`);
      const key = keywordKey(k);
      need(!seen.has(key), `Duplicate keyword in this call: ${k.matchType} "${k.text}".`);
      seen.add(key);
      return { text: k.text, matchType: k.matchType };
    });
  };
  const statusOnly = (kind: GoogleReadKind, field: string): ValidatedWrite => {
    const rn = resource(kind, field);
    need(args.status === 'ENABLED' || args.status === 'PAUSED', 'status must be ENABLED or PAUSED.');
    return { dispatchArgs: { ...base, [field]: rn, status: args.status }, target: { kind, resourceName: rn }, expectedStatus: args.status };
  };
  /** ENG-2959: CAMPAIGN UPDATE (status | name) and AD_GROUP UPDATE (status | name and/or cpc_bid). */
  const statusOrEdit = (kind: 'campaign' | 'ad_group', field: string): ValidatedWrite => {
    const edits = kind === 'campaign' ? ['name', 'target_search_network', 'target_content_network'] : ['name', 'cpc_bid'];
    const present = edits.filter((k) => args[k] !== undefined);
    if (args.status !== undefined) {
      need(!present.length, `status must be sent alone. Change ${present.join(' / ')} in a separate ${op} preview and approval.`);
      return statusOnly(kind, field);
    }
    need(present.length > 0, `${op} requires status${kind === 'campaign' ? ', name, target_search_network or target_content_network' : ', name or cpc_bid'}.`);
    const rn = resource(kind, field);
    const dispatchArgs: Record<string, unknown> = { ...base, [field]: rn };
    const expectedEdit: NonNullable<ValidatedWrite['expectedEdit']> = {};
    for (const key of ['target_search_network', 'target_content_network'] as const) {
      if (args[key] === undefined) continue;
      need(typeof args[key] === 'boolean', `${key} must be true or false.`);
      dispatchArgs[key] = args[key];
      // Google requires Google Search on with search partners (the service refuses otherwise).
      if (key === 'target_search_network' && args[key] === true) dispatchArgs.target_google_search = true;
      if (key === 'target_search_network') expectedEdit.searchPartners = args[key];
      else expectedEdit.displayNetwork = args[key];
    }
    if (args.name !== undefined) {
      nameFits(typeof args.name === 'string' ? args.name.trim() : args.name);
      dispatchArgs.name = expectedEdit.name = (args.name as string).trim();
    }
    if (args.cpc_bid !== undefined) dispatchArgs.cpc_bid_micros = expectedEdit.cpcBidMicros = positiveMicros(args.cpc_bid, currency, 'cpc_bid');
    return { dispatchArgs, target: { kind, resourceName: rn }, expectedEdit };
  };

  switch (op) {
    case 'CAMPAIGN_CONVERSION_GOAL UPDATE': {
      const rn = resource('campaign_conversion_goal', 'resource_name');
      need(typeof args.biddable === 'boolean', 'biddable must be true or false.');
      return { dispatchArgs: { ...base, resource_name: rn, biddable: args.biddable }, target: { kind: 'campaign_conversion_goal', resourceName: rn } };
    }
    case 'BUDGET CREATE': {
      need(nonBlank(args.name), 'BUDGET CREATE requires name.');
      nameFits();
      need(args.explicitly_shared === undefined || typeof args.explicitly_shared === 'boolean', 'explicitly_shared must be true or false.');
      const micros = positiveMicros(args.amount, currency, 'amount');
      return {
        dispatchArgs: { ...base, name: args.name, amount_micros: micros, explicitly_shared: args.explicitly_shared === true },
        budgetMicros: micros,
      };
    }
    case 'BUDGET UPDATE': {
      const rn = resource('budget', 'budget_resource_name');
      const micros = positiveMicros(args.amount, currency, 'amount');
      return { dispatchArgs: { ...base, budget_resource_name: rn, amount_micros: micros }, target: { kind: 'budget', resourceName: rn }, budgetMicros: micros };
    }
    case 'CAMPAIGN CREATE': {
      createdPaused();
      need(nonBlank(args.name), 'CAMPAIGN CREATE requires name.');
      nameFits();
      // Display is not offered: Zoma cannot create Display ads, so a Display campaign could never serve.
      need(['SEARCH', 'PERFORMANCE_MAX'].includes(args.type), 'type must be SEARCH or PERFORMANCE_MAX (Display campaigns are not available in Zoma).');
      for (const key of ['target_search_network', 'target_content_network']) {
        need(args[key] === undefined || (args.type === 'SEARCH' && typeof args[key] === 'boolean'), `${key} applies to SEARCH campaigns only and must be true or false.`);
      }
      // Performance Max requires its brand (business name + logo) at the campaign level, created
      // atomically with the campaign — without them the campaign can never serve (ENG-2928).
      if (args.type === 'PERFORMANCE_MAX') {
        need(nonBlank(args.brand_business_name) && chars(args.brand_business_name) <= GOOGLE_TEXT_LIMITS.businessName,
          `PERFORMANCE_MAX requires brand_business_name (at most ${GOOGLE_TEXT_LIMITS.businessName} characters).`);
        need(isCustomerResource(cid, 'asset', args.brand_logo_asset_resource_name),
          `PERFORMANCE_MAX requires brand_logo_asset_resource_name: a square logo image asset in customer ${cid} (ASSET UPLOAD asset_type=LOGO first).`);
      } else {
        need(args.brand_business_name === undefined && args.brand_logo_asset_resource_name === undefined,
          'brand_business_name / brand_logo_asset_resource_name apply to PERFORMANCE_MAX campaigns only.');
      }
      const budget = resource('budget', 'budget_resource_name');
      need(!!args.bidding_strategy !== !!args.bidding_strategy_resource_name, 'Pass exactly one of bidding_strategy (standard) or bidding_strategy_resource_name (portfolio).');
      if (args.bidding_strategy_resource_name !== undefined) {
        need(typeof args.bidding_strategy_resource_name === 'string' && new RegExp(`^customers/${cid}/biddingStrategies/\\d+$`).test(args.bidding_strategy_resource_name),
          `bidding_strategy_resource_name must be in customer ${cid}.`);
      }
      need(args.type !== 'PERFORMANCE_MAX' || !NOT_ON_PMAX.includes(args.bidding_strategy),
        `Performance Max does not take ${args.bidding_strategy}. Use MAXIMIZE_CONVERSIONS or MAXIMIZE_CONVERSION_VALUE. Nothing was sent.`);
      need(args.location_target_ids === undefined || (Array.isArray(args.location_target_ids) && args.location_target_ids.every((n: unknown) => Number.isSafeInteger(n))),
        'location_target_ids must be an array of numeric location ids (from LOCATION SEARCH).');
      const target = bidTarget(args.bidding_strategy, args.bidding_strategy_target, currency);
      const ceilingMicros = args.cpc_bid_ceiling === undefined ? undefined : positiveMicros(args.cpc_bid_ceiling, currency, 'cpc_bid_ceiling');
      try {
        // The same rule the service applies, checked here so it refuses before the preview
        // rather than after the user approved (and spent the token on) an unstorable target.
        assertBidTargetIsAddressable({
          biddingStrategy: args.bidding_strategy, biddingStrategyResourceName: args.bidding_strategy_resource_name,
          biddingStrategyTarget: target, cpcBidCeilingMicros: ceilingMicros,
        });
      } catch (error) {
        throw new MetaToolkitRefusal((error instanceof Error ? error.message : String(error)).replace(/cpc_bid_ceiling_micros/g, 'cpc_bid_ceiling'));
      }
      return {
        dispatchArgs: {
          ...base, name: args.name, type: args.type, budget_resource_name: budget,
          bidding_strategy: args.bidding_strategy, bidding_strategy_resource_name: args.bidding_strategy_resource_name,
          bidding_strategy_target: target,
          cpc_bid_ceiling_micros: ceilingMicros,
          location_target_ids: args.location_target_ids, status: 'PAUSED',
          brand_business_name: args.brand_business_name, brand_logo_asset_resource_name: args.brand_logo_asset_resource_name,
          // Search campaigns are Google Search only unless the caller opts in: Google's own create
          // default also serves on search partners and the Display Network.
          ...(args.type === 'SEARCH' ? {
            target_google_search: true,
            target_search_network: args.target_search_network === true,
            target_content_network: args.target_content_network === true,
          } : {}),
        },
        expectedStatus: 'PAUSED',
      };
    }
    case 'CAMPAIGN UPDATE':
      return statusOrEdit('campaign', 'campaign_resource_name');
    case 'AD_GROUP CREATE': {
      createdPaused();
      need(nonBlank(args.name), 'AD_GROUP CREATE requires name.');
      nameFits();
      need(args.type === 'SEARCH_STANDARD', 'type must be SEARCH_STANDARD (Display ad groups are not available in Zoma).');
      const campaign = resource('campaign', 'campaign_resource_name');
      return {
        dispatchArgs: {
          ...base, name: args.name, campaign_resource_name: campaign, type: args.type,
          cpc_bid_micros: args.cpc_bid === undefined ? undefined : positiveMicros(args.cpc_bid, currency, 'cpc_bid'), status: 'PAUSED',
        },
        expectedStatus: 'PAUSED',
      };
    }
    case 'KEYWORD ADD': {
      createdPaused();
      const adGroup = resource('ad_group', 'ad_group_resource_name');
      const keywords = keywordList();
      return {
        dispatchArgs: { ...base, ad_group_resource_name: adGroup, keywords, status: 'PAUSED' },
        parent: { kind: 'ad_group', resourceName: adGroup },
        expectedStatus: 'PAUSED',
        keywords,
        keywordList: { kind: 'ad_group_keywords', resourceName: adGroup, negative: false },
      };
    }
    case 'KEYWORD UPDATE':
      return statusOnly('keyword', 'criterion_resource_name');
    case 'KEYWORD REMOVE': {
      const rn = resource('keyword', 'criterion_resource_name');
      return { dispatchArgs: { ...base, criterion_resource_name: rn }, target: { kind: 'keyword', resourceName: rn } };
    }
    case 'KEYWORD ADD_NEGATIVE': {
      need((args.ad_group_resource_name === undefined) !== (args.campaign_resource_name === undefined),
        'Pass exactly one of ad_group_resource_name (ad group level) or campaign_resource_name (campaign level).');
      const level = args.campaign_resource_name !== undefined ? 'campaign' : 'ad_group';
      const field = level === 'campaign' ? 'campaign_resource_name' : 'ad_group_resource_name';
      const rn = resource(level, field);
      const keywords = keywordList();
      return {
        dispatchArgs: { ...base, [field]: rn, keywords },
        parent: { kind: level, resourceName: rn },
        keywords,
        keywordList: { kind: level === 'campaign' ? 'campaign_negative_keywords' : 'ad_group_keywords', resourceName: rn, negative: true },
      };
    }
    case 'AD CREATE': {
      createdPaused();
      need(args.type === undefined || args.type === 'RESPONSIVE_SEARCH_AD', 'The Google Ads toolkit creates RESPONSIVE_SEARCH_AD ads only (type may be omitted).');
      const adGroup = resource('ad_group', 'ad_group_resource_name');
      return {
        dispatchArgs: {
          ...base, ad_group_resource_name: adGroup, type: 'RESPONSIVE_SEARCH_AD',
          headlines: texts('headlines', GOOGLE_TEXT_LIMITS.rsaHeadlines, searchAdChars),
          descriptions: texts('descriptions', GOOGLE_TEXT_LIMITS.rsaDescriptions, searchAdChars),
          final_url: httpsUrl('final_url'), status: 'PAUSED',
        },
        parent: { kind: 'ad_group', resourceName: adGroup },
        expectedStatus: 'PAUSED',
      };
    }
    case 'AD UPDATE': {
      // ENG-2979: status | responsive search ad content (headlines / descriptions / final_url).
      const present = ['headlines', 'descriptions', 'final_url'].filter((k) => args[k] !== undefined);
      if (args.status !== undefined) {
        need(!present.length, `status must be sent alone. Change ${present.join(' / ')} in a separate AD UPDATE preview and approval.`);
        return statusOnly('ad', 'ad_resource_name');
      }
      need(present.length > 0, 'AD UPDATE requires status, or headlines / descriptions / final_url (responsive search ads only).');
      const rn = resource('ad', 'ad_resource_name');
      const dispatchArgs: Record<string, unknown> = { ...base, ad_resource_name: rn };
      const expectedAdContent: NonNullable<ValidatedWrite['expectedAdContent']> = {};
      if (args.headlines !== undefined) dispatchArgs.headlines = expectedAdContent.headlines = texts('headlines', GOOGLE_TEXT_LIMITS.rsaHeadlines, searchAdChars);
      if (args.descriptions !== undefined) dispatchArgs.descriptions = expectedAdContent.descriptions = texts('descriptions', GOOGLE_TEXT_LIMITS.rsaDescriptions, searchAdChars);
      if (args.final_url !== undefined) dispatchArgs.final_url = expectedAdContent.finalUrl = httpsUrl('final_url');
      return { dispatchArgs, target: { kind: 'ad', resourceName: rn }, expectedAdContent };
    }
    case 'ASSET UPLOAD': {
      need(['IMAGE', 'LOGO', 'TEXT', 'VIDEO'].includes(args.asset_type), 'asset_type must be IMAGE, LOGO, TEXT or VIDEO.');
      need(nonBlank(args.data), 'data is required: an https image URL or zoma_prepare_upload file_url (IMAGE/LOGO), the text (TEXT), or a YouTube video id (VIDEO).');
      if (args.asset_type === 'TEXT') {
        need(chars(args.data) <= GOOGLE_TEXT_LIMITS.textAsset, `A TEXT asset is at most ${GOOGLE_TEXT_LIMITS.textAsset} characters.`);
      } else {
        need(nonBlank(args.name), `ASSET UPLOAD ${args.asset_type} requires name.`);
      }
      if (args.asset_type === 'VIDEO') need(/^[A-Za-z0-9_-]{11}$/.test(args.data), 'VIDEO data must be the 11-character YouTube video id.');
      return {
        dispatchArgs: { ...base, asset_type: args.asset_type, name: nonBlank(args.name) ? args.name : String(args.data).slice(0, 50), data: args.data },
        direct: true,
      };
    }
    case 'ASSET_GROUP CREATE': {
      createdPaused();
      need(nonBlank(args.name), 'ASSET_GROUP CREATE requires name.');
      // Google's limit here is 128, with no mention of double-width characters.
      nameFits(args.name, 128, (v) => [...v].length);
      const campaign = resource('campaign', 'campaign_resource_name');
      const descriptions = texts('descriptions', GOOGLE_TEXT_LIMITS.pmaxDescriptions);
      need(descriptions.some((d) => chars(d) <= 60), 'Performance Max needs at least one description of 60 characters or fewer.');
      // ENG-3940: Google refuses the same image twice in one of these lists. With a repeated logo the asset group is still accepted.
      for (const field of ['square_image_assets', 'landscape_image_assets']) {
        need(!Array.isArray(args[field]) || new Set(args[field]).size === args[field].length, `${field} contains the same asset twice. Nothing was sent.`);
      }
      return {
        dispatchArgs: {
          ...base, name: args.name, campaign_resource_name: campaign, final_url: httpsUrl('final_url'),
          headlines: texts('headlines', GOOGLE_TEXT_LIMITS.pmaxHeadlines),
          long_headlines: texts('long_headlines', GOOGLE_TEXT_LIMITS.pmaxLongHeadlines),
          descriptions,
          square_image_assets: assets('square_image_assets', 1, 20),
          landscape_image_assets: assets('landscape_image_assets', 1, 20),
          logo_assets: assets('logo_assets', 0, 5),
          video_assets: args.video_assets === undefined ? undefined : assets('video_assets', 0, 5),
        },
        parent: { kind: 'campaign', resourceName: campaign },
        expectedStatus: 'PAUSED',
      };
    }
    case 'ASSET_GROUP UPDATE':
      return statusOnly('asset_group', 'asset_group_resource_name');
    default:
      return statusOrEdit('ad_group', 'ad_group_resource_name');
  }
}


/**
 * ENG-3264 (child of ENG-1970): map a Google write on an existing object to risk-policy changes.
 * CREATE / ADD make new PAUSED objects (never serving) and ASSET UPLOAD cannot spend, so they are
 * not classified. Shadow/telemetry only.
 */
export function googleWriteToCampaignChanges(
  userId: string,
  customerId: string,
  entity: string,
  action: string,
  v: Pick<ValidatedWrite, 'target' | 'parent' | 'budgetMicros' | 'expectedStatus' | 'expectedEdit' | 'expectedAdContent'>,
  prior: any,
): CampaignChange[] {
  const base = { orgId: userId, provider: 'google_ads' };
  if (entity === 'KEYWORD' && action === 'ADD_NEGATIVE' && v.parent) {
    return [{ ...base, objectId: `${customerId}:${v.parent.kind}:${v.parent.resourceName}`, kind: 'targeting', field: 'negative_keywords', value: null, reversible: true }];
  }
  if (!v.target || action === 'CREATE' || action === 'ADD' || action === 'UPLOAD') return [];
  const at = { ...base, objectId: `${customerId}:${v.target.kind}:${v.target.resourceName}` };
  if (action === 'REMOVE') return [{ ...at, kind: 'delete', field: 'status', value: 'REMOVED', reversible: false }];
  if (entity === 'CAMPAIGN_CONVERSION_GOAL') return [{ ...at, kind: 'conversion_definition', field: 'biddable', value: null, reversible: true }];
  if (v.expectedStatus === 'PAUSED') return [{ ...at, kind: 'pause', field: 'status', value: 'PAUSED', reversible: true }];
  if (v.expectedStatus === 'ENABLED') return [{ ...at, kind: 'activation', field: 'status', value: 'ENABLED', reversible: true }];
  const out: CampaignChange[] = [];
  if (v.budgetMicros !== undefined) {
    const was = prior?.amountMicros;
    // Unknown prior fails closed to an increase.
    const kind = Number.isFinite(was) && v.budgetMicros <= was ? 'budget_decrease' : 'budget_increase';
    out.push({ ...at, kind, field: 'daily_budget', value: v.budgetMicros, reversible: true });
  }
  const e = v.expectedEdit;
  if (e?.cpcBidMicros !== undefined) out.push({ ...at, kind: 'bid_adjustment', field: 'cpc_bid', value: e.cpcBidMicros, reversible: true });
  if (e && (e.searchPartners !== undefined || e.displayNetwork !== undefined)) {
    out.push({ ...at, kind: 'targeting', field: 'networks', value: { searchPartners: e.searchPartners, displayNetwork: e.displayNetwork }, reversible: true });
  }
  const copy = [...(e?.name !== undefined ? ['name'] : []), ...Object.keys(v.expectedAdContent ?? {})];
  if (copy.length) out.push({ ...at, kind: 'creative_copy_edit', field: copy.sort().join(','), value: null, reversible: true });
  return out;
}

function defaultGoogleShadowClassify(change: CampaignChange, c: CampaignChangeClassification): void {
  console.info(JSON.stringify({
    event: 'campaign_change_risk_shadow', provider: change.provider, kind: change.kind,
    objectId: change.objectId, risk: c.risk, decision: c.decision, reasons: c.reasons,
  }));
}

const CREATED: Record<string, { kind: GoogleReadKind; field: string }> = {
  BUDGET: { kind: 'budget', field: 'budgetResourceName' },
  CAMPAIGN: { kind: 'campaign', field: 'campaignResourceName' },
  AD_GROUP: { kind: 'ad_group', field: 'adGroupResourceName' },
  AD: { kind: 'ad', field: 'adResourceName' },
  ASSET_GROUP: { kind: 'asset_group', field: 'assetGroupResourceName' },
  ASSET: { kind: 'asset', field: 'assetResourceName' },
};
const NOUN: Partial<Record<GoogleReadKind, string>> = {
  campaign: 'campaign', ad_group: 'ad group', keyword: 'keyword', ad: 'ad', asset_group: 'asset group',
};
const PLURAL: Record<string, string> = {
  BUDGET: 'budgets', CAMPAIGN: 'campaigns', AD_GROUP: 'ad groups', KEYWORD: 'keywords', AD: 'ads', ASSET_GROUP: 'asset groups', ASSET: 'assets',
};
const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const keywordLabel = (k: { text: string; matchType: string }) => `${k.matchType} "${k.text}"`;

/** CONFIRMED only when every requested keyword is in the read-back list with the expected shape. */
function verifyKeywords(validated: ValidatedWrite, list: unknown): { verification: WriteVerification; ids: string[] } {
  if (!Array.isArray(list)) return { verification: 'UNCONFIRMED', ids: [] };
  const negative = validated.keywordList!.negative;
  const byKey = new Map<string, GoogleKeywordState>();
  for (const k of list as GoogleKeywordState[]) if (k.negative === negative) byKey.set(keywordKey(k), k);
  const ids: string[] = [];
  let ok = true;
  for (const k of validated.keywords!) {
    const found = byKey.get(keywordKey(k));
    if (!found || (validated.expectedStatus && found.status !== validated.expectedStatus)) ok = false;
    if (found) ids.push(found.resourceName);
  }
  return { verification: ok ? 'CONFIRMED' : 'MISMATCH', ids };
}

function verify(validated: ValidatedWrite, entity: string, readBack: any | null): WriteVerification {
  if (!readBack) return 'UNCONFIRMED';
  if (entity === 'CAMPAIGN_CONVERSION_GOAL') {
    if (typeof readBack.biddable !== 'boolean') return 'UNCONFIRMED';
    return readBack.biddable === validated.dispatchArgs.biddable ? 'CONFIRMED' : 'MISMATCH';
  }
  if (entity === 'BUDGET') {
    if (!Number.isFinite(readBack.amountMicros)) return 'UNCONFIRMED';
    if (readBack.amountMicros !== validated.budgetMicros) return 'MISMATCH';
    const shared = validated.dispatchArgs.explicitly_shared;
    if (shared !== undefined && readBack.explicitlyShared !== shared) return 'MISMATCH';
    return 'CONFIRMED';
  }
  if (validated.expectedAdContent) {
    const e = validated.expectedAdContent;
    const same = (a: unknown, b: string[]) => Array.isArray(a) && JSON.stringify(a) === JSON.stringify(b);
    if (readBack.type !== 'RESPONSIVE_SEARCH_AD') return 'MISMATCH';
    if (e.headlines && !Array.isArray(readBack.headlines)) return 'UNCONFIRMED';
    if (e.descriptions && !Array.isArray(readBack.descriptions)) return 'UNCONFIRMED';
    if (e.finalUrl !== undefined && !Array.isArray(readBack.finalUrls)) return 'UNCONFIRMED';
    if (e.headlines && !same(readBack.headlines, e.headlines)) return 'MISMATCH';
    if (e.descriptions && !same(readBack.descriptions, e.descriptions)) return 'MISMATCH';
    const pinsKept = (kept: Record<string, string> | undefined, now: Record<string, string> | undefined) =>
      Object.entries(kept ?? {}).every(([text, position]) => now?.[text] === position);
    if (!pinsKept(validated.expectedPins?.headlines, readBack.headlinePins)) return 'MISMATCH';
    if (!pinsKept(validated.expectedPins?.descriptions, readBack.descriptionPins)) return 'MISMATCH';
    if (e.finalUrl !== undefined && !same(readBack.finalUrls, [e.finalUrl])) return 'MISMATCH';
    return 'CONFIRMED';
  }
  if (validated.expectedEdit) {
    const e = validated.expectedEdit;
    if (e.name !== undefined && readBack.name !== e.name) return 'MISMATCH';
    if (e.searchPartners !== undefined && (readBack.searchPartners === true) !== e.searchPartners) return 'MISMATCH';
    if (e.searchPartners === true && readBack.googleSearch !== true) return 'MISMATCH';
    if (e.displayNetwork !== undefined && (readBack.displayNetwork === true) !== e.displayNetwork) return 'MISMATCH';
    if (e.cpcBidMicros !== undefined) {
      if (!Number.isFinite(readBack.cpcBidMicros)) return 'UNCONFIRMED';
      if (readBack.cpcBidMicros !== e.cpcBidMicros) return 'MISMATCH';
    }
    return 'CONFIRMED';
  }
  if (readBack.status !== validated.expectedStatus) return 'MISMATCH';
  if (entity === 'CAMPAIGN' && validated.dispatchArgs.action === 'CREATE' && validated.dispatchArgs.target_content_network !== undefined) {
    // Google's REST JSON omits false booleans, so an absent setting reads as off.
    if ((readBack.searchPartners === true) !== validated.dispatchArgs.target_search_network) return 'MISMATCH';
    if ((readBack.displayNetwork === true) !== validated.dispatchArgs.target_content_network) return 'MISMATCH';
  }
  if (entity === 'AD' && validated.dispatchArgs.action === 'CREATE' && readBack.type !== 'RESPONSIVE_SEARCH_AD') return 'MISMATCH';
  if (entity === 'ASSET_GROUP' && validated.parent && readBack.campaign !== validated.parent.resourceName) return 'MISMATCH';
  return 'CONFIRMED';
}

/**
 * True when a dispatch may have been applied without a definite answer: no success verdict at
 * all, or a failure with no HTTP status (timeout, network error), a 5xx, a 408 or a cut-off answer. Any other 4xx, an auth failure, a gate block or a confirmation halt happened
 * before or instead of the mutate, so nothing was applied.
 */
function outcomeUnknown(result: any): boolean {
  if (result?.success !== false && result?.success !== undefined && result?.success !== null) return false;
  if (result?.blocked || result?.awaitingUserConfirmation || result?.authError) return false;
  const code = Number(result?.code);
  return !Number.isInteger(code) || code >= 500 || code === 408 || isCutOffStatus(code);
}

/**
 * Campaign types reserved for youtube_ads_write: YouTube ads are Demand Gen campaigns, and classic Video campaigns cannot be
 * changed through the API at all. Same list as YOUTUBE_CAMPAIGN_TYPES in services/youtubeAdsReadService.ts, which is not imported
 * here so this module does not load the Google service stack up front; a test pins the two together.
 */
export const YOUTUBE_RESERVED_CAMPAIGN_TYPES: readonly string[] = ['DEMAND_GEN', 'VIDEO'];

/**
 * The rule keys on the campaign type, not the tool: while youtube_ads_write is offered, google_ads_write never starts, edits or
 * re-budgets a Demand Gen or Video campaign (only pausing, which stops spend, stays open). Called only once the type is known.
 */
function refuseYouTubeCampaign(channelType: unknown, what: string): void {
  if (!YOUTUBE_RESERVED_CAMPAIGN_TYPES.includes(String(channelType))) return;
  throw new MetaToolkitRefusal(channelType === 'VIDEO'
    ? `${what} belongs to a classic Video campaign. The Google Ads API cannot change those; google_ads_write can only pause one. Change it in Google Ads. Nothing was sent.`
    : `${what} belongs to a Demand Gen (YouTube) campaign. Those are changed with youtube_ads_write (google_ads_write can only pause them). Nothing was sent.`);
}

/** A budget shared with a Demand Gen / Video campaign is changed with youtube_ads_write. A failed check is a refusal. */
function refuseYouTubeBudget(budget: GoogleBudgetState): void {
  if (budget.channelTypes === null) throw new MetaToolkitRefusal('Could not check which campaigns use this budget, so nothing was sent. Try again shortly.');
  for (const type of budget.channelTypes ?? []) refuseYouTubeCampaign(type, `Budget "${budget.name ?? budget.resourceName}"`);
}

/**
 * Advertising channel type of the campaign a status or edit target belongs to: a campaign is its own; an ad group or asset
 * group names its campaign; a keyword or ad reaches it through its ad group. undefined when any step cannot be read.
 */
async function campaignTypeOf(
  deps: GoogleToolkitWriteDeps, userId: string, cid: string, kind: GoogleReadKind,
  prior: { channelType?: string; campaign?: string; adGroup?: string },
): Promise<string | undefined> {
  if (kind === 'campaign') return prior.channelType;
  let campaignRn: unknown;
  if (kind === 'ad_group' || kind === 'asset_group' || kind === 'campaign_conversion_goal') {
    campaignRn = prior.campaign;
  } else if ((kind === 'keyword' || kind === 'ad') && isCustomerResource(cid, 'ad_group', prior.adGroup)) {
    campaignRn = (await deps.read(userId, cid, 'ad_group', prior.adGroup).catch(() => null))?.campaign;
  }
  if (!isCustomerResource(cid, 'campaign', campaignRn)) return undefined;
  return (await deps.read(userId, cid, 'campaign', campaignRn).catch(() => null))?.channelType;
}

/**
 * ENG-3960: Google's own check of the request before the user approves it. Only a clear refusal (HTTP 400) stops the
 * preview; without a clear answer it goes on, and the confirm reports what Google says then.
 */
async function refuseWhatGoogleRefuses(deps: GoogleToolkitWriteDeps, userId: string, args: Record<string, unknown>, onConfirm: boolean): Promise<void> {
  const result = await deps.check?.(userId, args).catch(() => null);
  // Two changes at the same moment: nothing in the request to fix.
  if (result?.success !== false || result.code !== 400 || /CONCURRENT_MODIFICATION/.test(String(result.error))) return;
  throw new MetaToolkitRefusal(`Google Ads rejected this request when checking it: ${String(result.error).replace(/\.$/, '')}. ${
    onConfirm ? CHECKED_ON_CONFIRM : `Nothing was ${args.action === 'UPDATE' ? 'changed' : 'created'}. Fix this and run the preview again.`}`,
    { errorCode: result.errorCode, code: result.code });
}

const refuseNotFound = (what: string, rn: string): never => {
  throw new MetaToolkitRefusal(`${what} ${rn} was not found in this Google Ads account. Nothing was sent.`);
};

/** ENG-3591: Google still returns removed objects by resource name, but refuses every change to them, so they are refused before a preview. */
function refuseRemoved(noun: string, ...states: Array<{ status?: string } | null | undefined>): void {
  if (states.some((s) => s?.status === 'REMOVED')) {
    throw new MetaToolkitRefusal(`This ${noun} (or the campaign or ad group it belongs to) is removed in Google Ads and cannot be changed. Nothing was sent.`);
  }
}

const failedResult = (step: string, result: any) => ({
  status: 'FAILED', success: false, failed_step: step,
  message: trackingMessageForZoma(String(result?.error || result?.message || 'Google Ads did not apply the change.'))
    + (result?.reason === 'tracking_preflight' ? ` ${ZOMA_NO_TRACKING_OVERRIDE}` : ''),
  ...(result?.errorCode ? { errorCode: result.errorCode } : {}),
  ...(result?.authError ? { authError: true } : {}),
  ...(result?.code ? { code: result.code } : {}),
  ...(result?.blocked ? { blocked: true, reason: result.reason } : {}),
});

/** ENG-3664: why Google gave no definite answer, for the write row. Never Google's text. */
const unansweredReason = (result: any) => ({ errorCode: result?.errorCode, code: result?.code });

const dispatchOnce = (deps: GoogleToolkitWriteDeps, userId: string, args: Record<string, unknown>) => deps.dispatch(userId, args)
  .catch((error: unknown) => ({ success: false, error: error instanceof Error ? error.message : String(error) }));

/** A read whose failure is distinguishable from "not found" (needed to prove a REMOVE). */
const readSettled = (deps: GoogleToolkitWriteDeps, userId: string, cid: string, kind: GoogleReadKind, rn: string) => deps.read(userId, cid, kind, rn)
  .then((value) => ({ ok: true as const, value }), () => ({ ok: false as const, value: null }));

/** Where each uploaded asset type is used (ASSET_GROUP CREATE takes headlines and descriptions as plain text). */
const ASSET_USE: Record<string, string> = {
  IMAGE: 'Use it in ASSET_GROUP CREATE square_image_assets or landscape_image_assets.',
  LOGO: 'Use it in ASSET_GROUP CREATE logo_assets or as brand_logo_asset_resource_name on a PERFORMANCE_MAX CAMPAIGN CREATE.',
  VIDEO: 'Use it in ASSET_GROUP CREATE video_assets.',
  TEXT: 'It is stored in the account library; ASSET_GROUP CREATE and AD CREATE take headlines and descriptions as plain text, not asset ids.',
};

/**
 * ASSET UPLOAD (ENG-2928): an asset cannot spend on its own, so there is no preview token —
 * but it is still gated (readiness checked by the caller), URL-checked, dispatched once through
 * the Emma handler, read back and reported CONFIRMED / MISMATCH / UNCONFIRMED (and metered).
 */
async function executeAssetUpload(userId: string, cid: string, validated: ValidatedWrite, deps: GoogleToolkitWriteDeps) {
  const args = { ...validated.dispatchArgs };
  const type = String(args.asset_type);
  if (type === 'IMAGE' || type === 'LOGO') args.data = await (deps.resolveImageUrl ?? resolveZomaImageUrl)(userId, args.data, 'data');
  const result = await dispatchOnce(deps, userId, args);
  if (result?.success !== true && outcomeUnknown(result)) {
    return {
      success: false, verification: 'UNCONFIRMED' as WriteVerification, id: null,
      message: `UNCONFIRMED: the ASSET UPLOAD failed without a definite answer from Google Ads (${String(result?.error ?? 'unknown error')}), so the asset may or may not exist. An asset cannot spend on its own; check before uploading it again to avoid a duplicate.`,
      ...unansweredReason(result),
    };
  }
  if (!result?.success) return failedResult('UPLOAD ASSET', result);
  const id: string | undefined = result.assetResourceName;
  const readBack: GoogleAssetState | null = id && isCustomerResource(cid, 'asset', id) ? await deps.read(userId, cid, 'asset', id).catch(() => null) : null;
  const expectedType = type === 'TEXT' ? 'TEXT' : type === 'VIDEO' ? 'YOUTUBE_VIDEO' : 'IMAGE';
  const verification: WriteVerification = !readBack ? 'UNCONFIRMED'
    : readBack.type !== expectedType || (type === 'TEXT' && readBack.text !== args.data) ? 'MISMATCH' : 'CONFIRMED';
  return {
    success: verification === 'CONFIRMED', verification, id: id ?? null, asset_type: readBack?.type ?? null,
    message: verification === 'CONFIRMED'
      ? `ASSET ${type} confirmed by read-back: ${id}. ${ASSET_USE[type] ?? ''}`.trim()
      : verification === 'MISMATCH'
        ? `Google accepted the upload, but the read-back of ${id} does not match what was sent. Review it before using it.`
        : `UNCONFIRMED: Google accepted the upload${id ? ` (${id})` : ''}, but the read-back could not confirm it. Check the asset before using it or uploading again.`,
  };
}

/**
 * Execute (or preview) one guarded Google Ads write. `args.customer_id` must already be the
 * resolved, ownership-checked customer, and `currency` its account currency (the gateway
 * does both before calling here).
 */
export async function executeGoogleToolkitWrite(
  userId: string,
  rawArgs: any,
  currency: string,
  deps: GoogleToolkitWriteDeps = defaultGoogleToolkitWriteDeps,
) {
  const { confirm, preview_token: previewToken, ...args } = rawArgs ?? {};
  const entity = String(args.entity_type);
  const action = String(args.action);
  const validated = validateGoogleWriteShape(args, currency);
  const cid = String(validated.dispatchArgs.customer_id);
  const youtubeRulesOn = (deps.youtubeRulesOn ?? youtubeAdsWritesEnabled)();

  try {
    await deps.assertReady(userId);
  } catch (error) {
    if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
    throw error;
  }
  if (validated.direct) return executeAssetUpload(userId, cid, validated, deps);

  // State the preview describes (and the token is bound to).
  const lines: string[] = ['PREVIEW — nothing has changed yet.'];
  let state: Record<string, unknown> = {};
  const money = (micros: number) => `${formatMicros(micros, currency)}/day (= ${micros} micros)`;
  const sharedNote = (b: GoogleBudgetState) => (b.explicitlyShared
    ? `This is a SHARED budget: it caps the combined spend of all ${b.referenceCount} campaign(s) attached to it.`
    : '');
  const op = `${entity} ${action}`;
  let enableBudgetMicros: number | undefined;
  /** Enabling a child of a paused campaign: it cannot spend until the campaign is enabled too. */
  let parentPaused = 0;
  const readParent = async <T>(what: string): Promise<T> => {
    const parent = await deps.read(userId, cid, validated.parent!.kind, validated.parent!.resourceName);
    if (!parent) refuseNotFound(what, validated.parent!.resourceName);
    refuseRemoved(what.toLowerCase(), parent);
    return parent as T;
  };
  /** Existing keywords at the parent; a duplicate is refused here, before any token is minted. */
  const readExistingKeywords = async (): Promise<GoogleKeywordState[]> => {
    const list = await deps.read(userId, cid, validated.keywordList!.kind, validated.keywordList!.resourceName);
    if (!Array.isArray(list)) throw new MetaToolkitRefusal('Could not read the existing keywords, so nothing was sent. Try again shortly.');
    const existing = new Set((list as GoogleKeywordState[]).filter((k) => k.negative === validated.keywordList!.negative).map(keywordKey));
    const dupes = validated.keywords!.filter((k) => existing.has(keywordKey(k)));
    if (dupes.length) {
      throw new MetaToolkitRefusal(`Already present: ${dupes.map(keywordLabel).join(', ')}. Remove them from this call. Nothing was sent.`);
    }
    return list as GoogleKeywordState[];
  };

  if (op === 'CAMPAIGN_CONVERSION_GOAL UPDATE') {
    const prior = await deps.read(userId, cid, 'campaign_conversion_goal', validated.target!.resourceName);
    if (!prior || typeof prior.biddable !== 'boolean') refuseNotFound('Campaign conversion goal', validated.target!.resourceName);
    if (youtubeRulesOn) {
      // Which goal drives bidding is a bidding change: for a Demand Gen / Video campaign it is not made through this tool.
      const what = `Conversion goal ${prior.category ?? ''} for campaign "${prior.name ?? prior.campaign}"`;
      const type = await campaignTypeOf(deps, userId, cid, 'campaign_conversion_goal', prior);
      if (!type) throw new MetaToolkitRefusal(`Could not check which kind of campaign ${what} belongs to, so nothing was sent. Try again shortly.`);
      refuseYouTubeCampaign(type, what);
    }
    state = { prior };
    lines.push(`Campaign "${prior.name ?? prior.campaign ?? prior.resourceName}", category ${prior.category}, origin ${prior.origin}: biddable ${prior.biddable} → ${args.biddable}.`);
    if (args.biddable === false && prior.biddable === true && isCustomerResource(cid, 'campaign_conversion_goals', prior.campaign)) {
      // A warning, not a refusal: a custom conversion goal or a non-conversion bid strategy can
      // make this valid, and Google's own rejection still stops an invalid one. A failed read
      // loses the warning, never the preview; sorted so Google's row order cannot change the
      // fingerprint between preview and confirm.
      const read = await deps.read(userId, cid, 'campaign_conversion_goals', prior.campaign).catch(() => null);
      const goals = Array.isArray(read)
        ? [...read].sort((a: any, b: any) => String(a.resourceName).localeCompare(String(b.resourceName))).map((g: any) => ({ resourceName: String(g.resourceName), biddable: g.biddable === true }))
        : null;
      if (goals && !goals.some((g) => g.biddable && g.resourceName !== prior.resourceName)) {
        lines.push(`Warning: this is the only standard conversion goal campaign "${prior.name ?? prior.campaign}" bids on. Unless the campaign uses a custom conversion goal, Google rejects this with EMPTY_CONVERSION_GOALS; turn another goal on first.`);
      }
      state = { ...state, goals };
    }
    lines.push('This changes which conversion goal drives campaign bidding; it does not change the account default or campaign status.');
  } else if (op === 'BUDGET CREATE') {
    lines.push(`Create budget "${args.name}": ${money(validated.budgetMicros!)}${validated.dispatchArgs.explicitly_shared ? ', SHARED (can be attached to several campaigns; it caps their combined spend)' : ''}.`);
  } else if (op === 'BUDGET UPDATE') {
    const prior: GoogleBudgetState | null = await deps.read(userId, cid, 'budget', validated.target!.resourceName);
    if (!prior) refuseNotFound('Budget', validated.target!.resourceName);
    refuseRemoved('budget', prior);
    if (youtubeRulesOn && prior) refuseYouTubeBudget(prior);
    refuseTotalBudget(prior!.totalMicros, prior!.name ?? prior!.resourceName, currency);
    state = { prior };
    lines.push(`Change budget "${prior!.name ?? prior!.resourceName}": ${money(prior!.amountMicros)} → ${money(validated.budgetMicros!)}.`);
    const note = sharedNote(prior!);
    if (note) lines.push(note);
  } else if (op === 'CAMPAIGN CREATE') {
    const budget: GoogleBudgetState | null = await deps.read(userId, cid, 'budget', String(validated.dispatchArgs.budget_resource_name));
    if (!budget) refuseNotFound('Budget', String(validated.dispatchArgs.budget_resource_name));
    refuseRemoved('budget', budget);
    refuseTotalBudget(budget!.totalMicros, budget!.name ?? budget!.resourceName, currency);
    refuseUnreadableBudget(budget!);
    if (!budget!.explicitlyShared && budget!.referenceCount > 0) {
      throw new MetaToolkitRefusal('That budget already belongs to another campaign and is not shared. Create a new BUDGET for this campaign (or use a shared one). Nothing was sent.');
    }
    refuseSharedBudget(budget!, args);
    state = { budget };
    lines.push(`Create ${args.type} campaign "${args.name}" on budget "${budget!.name ?? budget!.resourceName}" (${money(budget!.amountMicros)}).`);
    const note = sharedNote(budget!);
    if (note) lines.push(`${note} This campaign would be added to it.`);
    if (!budget!.explicitlyShared && budget!.name && budget!.name !== args.name) {
      lines.push(`Google renames this (unshared) budget to "${args.name}" when the campaign is created.`);
    }
    const d = validated.dispatchArgs;
    lines.push(`Bidding: ${biddingLabel(d, currency)}.`);
    if (args.type === 'SEARCH') {
      lines.push(`Networks: Google Search${d.target_search_network ? ' + search partners' : ''}${d.target_content_network ? ' + Display Network (ads can also show on websites and apps)' : ''}`
        + `${!d.target_search_network || !d.target_content_network ? ` (off: ${[!d.target_search_network && 'search partners', !d.target_content_network && 'Display Network'].filter(Boolean).join(', ')})` : ''}.`);
    }
    const locations = (d.location_target_ids as number[] | undefined) ?? [];
    const askGoogle = async (gaql: string) => (deps.query ? deps.query(userId, cid, gaql) : Promise.reject(new Error('no query')));
    lines.push(locations.length
      ? `Locations: ${await describeGoogleConstants('location', locations, askGoogle)} — people in, or showing interest in, these locations (Google's default).`
      : 'Locations: none set — the campaign can serve in every country.');
    if (args.type === 'PERFORMANCE_MAX') {
      const logoRn = String(validated.dispatchArgs.brand_logo_asset_resource_name);
      const logo: GoogleAssetState | null = await deps.read(userId, cid, 'asset', logoRn);
      if (!logo) refuseNotFound('Logo asset', logoRn);
      if (logo!.type !== 'IMAGE') throw new MetaToolkitRefusal(`brand_logo_asset_resource_name ${logoRn} is a ${logo!.type} asset, not an image. Upload the logo with ASSET UPLOAD asset_type=LOGO. Nothing was sent.`);
      state = { ...state, logo };
      lines.push(`Brand: business name "${args.brand_business_name}", logo ${logoRn} — attached to the campaign in the same atomic request (Performance Max cannot serve without them).`);
    }
  } else if (op === 'AD_GROUP CREATE') {
    const campaign: GoogleCampaignState | null = await deps.read(userId, cid, 'campaign', String(validated.dispatchArgs.campaign_resource_name));
    if (!campaign) refuseNotFound('Campaign', String(validated.dispatchArgs.campaign_resource_name));
    refuseRemoved('campaign', campaign);
    if (youtubeRulesOn && campaign) refuseYouTubeCampaign(campaign.channelType, `Campaign "${campaign.name ?? campaign.resourceName}"`);
    state = { campaign };
    const bid = validated.dispatchArgs.cpc_bid_micros as number | undefined;
    lines.push(`Create ${args.type} ad group "${args.name}" in campaign "${campaign!.name ?? campaign!.resourceName}" (campaign is ${campaign!.status})${bid !== undefined ? `, max CPC ${formatMicros(bid, currency)} (= ${bid} micros)` : ''}.`);
  } else if (op === 'KEYWORD ADD') {
    const adGroup = await readParent<GoogleAdGroupState>('Ad group');
    const existing = await readExistingKeywords();
    state = { adGroup, existing: existing.map(keywordKey).sort() };
    lines.push(`Add ${validated.keywords!.length} keyword(s) to ad group "${adGroup.name ?? adGroup.resourceName}" (ad group is ${adGroup.status}): ${validated.keywords!.map(keywordLabel).join(', ')}.`);
  } else if (op === 'KEYWORD ADD_NEGATIVE') {
    const level = validated.parent!.kind === 'campaign' ? 'campaign' : 'ad group';
    const parent = await readParent<GoogleCampaignState | GoogleAdGroupState>(capitalize(level));
    const existing = await readExistingKeywords();
    state = { parent, existing: existing.filter((k) => k.negative).map(keywordKey).sort() };
    lines.push(`Exclude ${validated.keywords!.length} negative keyword(s) at ${level} level on "${parent.name ?? parent.resourceName}": ${validated.keywords!.map(keywordLabel).join(', ')}.`);
    lines.push('Negative keywords only stop ads showing on matching searches; they cannot start or increase spend.');
  } else if (op === 'KEYWORD REMOVE') {
    const prior: GoogleKeywordState | null = await deps.read(userId, cid, 'keyword', validated.target!.resourceName);
    if (!prior || prior.status === 'REMOVED') refuseNotFound('Keyword', validated.target!.resourceName);
    state = { prior };
    lines.push(`Remove ${prior!.negative ? 'negative ' : ''}keyword ${keywordLabel(prior!)}${prior!.status ? ` (currently ${prior!.status})` : ''}${prior!.adGroup ? ` from ad group ${prior!.adGroup}` : ''}.`);
    lines.push('Removal is permanent: adding the keyword again later creates a new keyword without its history.');
    if (prior!.negative) {
      lines.push('Removing this negative keyword lets ads show for these searches again, which can increase spend.');
    }
  } else if (op === 'AD CREATE') {
    const adGroup = await readParent<GoogleAdGroupState>('Ad group');
    state = { adGroup };
    const d = validated.dispatchArgs;
    lines.push(`Create a responsive search ad in ad group "${adGroup.name ?? adGroup.resourceName}" (ad group is ${adGroup.status}) → ${d.final_url}`);
    lines.push(`Headlines (${(d.headlines as string[]).length}): ${(d.headlines as string[]).map((h) => `"${h}"`).join(' | ')}`);
    lines.push(`Descriptions (${(d.descriptions as string[]).length}): ${(d.descriptions as string[]).map((h) => `"${h}"`).join(' | ')}`);
    lines.push('Headlines, descriptions and the final URL can be changed later with AD UPDATE (its own preview and approval).');
  } else if (op === 'ASSET_GROUP CREATE') {
    const campaign = await readParent<GoogleCampaignState>('Campaign');
    if (campaign.channelType !== 'PERFORMANCE_MAX') {
      throw new MetaToolkitRefusal(`Campaign "${campaign.name ?? campaign.resourceName}" is ${campaign.channelType ?? 'not confirmed as'} PERFORMANCE_MAX; asset groups belong to Performance Max campaigns. Nothing was sent.`);
    }
    const brand: GoogleCampaignBrand | null = await deps.read(userId, cid, 'campaign_brand', campaign.resourceName);
    const logos = validated.dispatchArgs.logo_assets as string[];
    if (!brand?.businessName || (!brand.logoAssets.length && !logos.length)) {
      throw new MetaToolkitRefusal(`Campaign "${campaign.name ?? campaign.resourceName}" has no ${!brand?.businessName ? 'business name' : 'logo'} linked. Create Performance Max campaigns with brand_business_name and brand_logo_asset_resource_name (PERFORMANCE_MAX CAMPAIGN CREATE). Nothing was sent.`);
    }
    state = { campaign, brand };
    const d = validated.dispatchArgs;
    const count = (k: string) => ((d[k] as string[] | undefined) ?? []).length;
    lines.push(`Create asset group "${d.name}" in Performance Max campaign "${campaign.name ?? campaign.resourceName}" (campaign is ${campaign.status}) → ${d.final_url}`);
    lines.push(`Brand (campaign level): business name "${brand.businessName}", ${brand.logoAssets.length} logo(s)${logos.length ? ` + ${logos.length} asset-group logo(s)` : ''}.`);
    lines.push(`Headlines (${count('headlines')}): ${(d.headlines as string[]).map((h) => `"${h}"`).join(' | ')}`);
    lines.push(`Long headlines (${count('long_headlines')}): ${(d.long_headlines as string[]).map((h) => `"${h}"`).join(' | ')}`);
    lines.push(`Descriptions (${count('descriptions')}): ${(d.descriptions as string[]).map((h) => `"${h}"`).join(' | ')}`);
    lines.push(`Images: ${count('square_image_assets')} square, ${count('landscape_image_assets')} landscape${count('video_assets') ? `, ${count('video_assets')} video(s)` : ''}.`);
  } else {
    // Status-only UPDATE of a CAMPAIGN, AD_GROUP, KEYWORD, AD or ASSET_GROUP.
    const kind = validated.target!.kind;
    const noun = capitalize(NOUN[kind] ?? kind);
    const prior = await deps.read(userId, cid, kind, validated.target!.resourceName);
    if (!prior) refuseNotFound(noun, validated.target!.resourceName);
    refuseRemoved(NOUN[kind] ?? kind, prior);
    if (kind === 'keyword' && prior.negative) {
      throw new MetaToolkitRefusal('Negative keywords have no status to change. Use KEYWORD REMOVE to stop excluding it. Nothing was sent.');
    }
    state = { prior };
    if (youtubeRulesOn && !(validated.expectedStatus === 'PAUSED' && !validated.expectedEdit && !validated.expectedAdContent)) {
      // Anything but a plain pause: refuse YouTube (Demand Gen / Video) campaigns here, and refuse when the type cannot be read.
      const what = `${noun} "${prior.name ?? prior.resourceName}"`;
      const type = await campaignTypeOf(deps, userId, cid, kind, prior);
      if (!type) throw new MetaToolkitRefusal(`Could not check which kind of campaign ${what} belongs to, so nothing was sent. Try again shortly.`);
      refuseYouTubeCampaign(type, what);
    }
    if (validated.expectedAdContent) {
      // ENG-2979: only responsive search ads are editable; current vs new, status untouched.
      if (prior.type !== 'RESPONSIVE_SEARCH_AD') {
        throw new MetaToolkitRefusal(`Ad ${prior.resourceName} is a ${prior.type ?? 'unknown type'} ad. Only RESPONSIVE_SEARCH_AD headlines, descriptions and final URL can be edited here. Nothing was sent.`);
      }
      const e = validated.expectedAdContent;
      const list = (v: unknown) => (Array.isArray(v) && v.length ? (v as string[]).map((t) => `"${t}"`).join(' | ') : '(none)');
      lines.push(`Responsive search ad ${prior.resourceName} (status ${prior.status}, unchanged):`);
      if (e.headlines) lines.push(`Headlines: ${list(prior.headlines)} → ${list(e.headlines)}.`);
      if (e.descriptions) lines.push(`Descriptions: ${list(prior.descriptions)} → ${list(e.descriptions)}.`);
      // ENG-3817: a pinned text always shows in its position, for example a legal line. It stays pinned only while it is in the ad.
      const pins = (now: Record<string, string> | undefined, next: string[] | undefined) => {
        const all = next ? Object.entries(now ?? {}) : [];
        const say = (some: Array<[string, string]>) => some.map(([text, position]) => `"${text}" (${position.toLowerCase().replace('_', ' ')})`).join(', ');
        const kept = all.filter(([text]) => next!.includes(text));
        const lost = all.filter(([text]) => !next!.includes(text));
        if (kept.length) lines.push(`Pinned, stays pinned: ${say(kept)}.`);
        if (lost.length) lines.push(`Pinned now, but no longer in the ad: ${say(lost)}. The new texts are not pinned, so Google decides what shows there.`);
        return Object.fromEntries(kept);
      };
      validated.expectedPins = { headlines: pins(prior.headlinePins, e.headlines), descriptions: pins(prior.descriptionPins, e.descriptions) };
      if (e.finalUrl !== undefined) lines.push(`Final URL: ${prior.finalUrls?.[0] ?? '(none)'} → ${e.finalUrl}.`);
      lines.push('Edited ads go back through Google policy review; the ad may stop serving until it is approved again.');
    } else if (validated.expectedEdit) {
      // ENG-2959: rename / ad-group max CPC — current vs new, status untouched.
      const e = validated.expectedEdit;
      lines.push(`${noun} "${prior.name ?? prior.resourceName}" (status ${prior.status}, unchanged):`);
      if (e.name !== undefined) lines.push(`Name: "${prior.name ?? ''}" → "${e.name}".`);
      if (e.searchPartners !== undefined || e.displayNetwork !== undefined) {
        if (prior.channelType !== 'SEARCH') {
          throw new MetaToolkitRefusal(`Campaign "${prior.name ?? prior.resourceName}" is ${prior.channelType ?? 'not confirmed as'} SEARCH; network settings apply to Search campaigns only. Nothing was sent.`);
        }
        const onOff = (v: unknown) => (v === true ? 'on' : 'off');
        const unchanged = (e.searchPartners === undefined || (prior.searchPartners === true) === e.searchPartners)
          && (e.displayNetwork === undefined || (prior.displayNetwork === true) === e.displayNetwork);
        if (unchanged && e.name === undefined) {
          throw new MetaToolkitRefusal(`Campaign "${prior.name ?? prior.resourceName}" already has these network settings; there is nothing to change. Nothing was sent.`);
        }
        if (e.searchPartners !== undefined) lines.push(`Search partners: ${onOff(prior.searchPartners)} → ${onOff(e.searchPartners)}.`);
        if (e.searchPartners === true) lines.push(`Google Search: ${onOff(prior.googleSearch)} → on (search partners require it).`);
        if (e.displayNetwork !== undefined) {
          lines.push(`Display Network (ads on websites and apps): ${onOff(prior.displayNetwork)} → ${onOff(e.displayNetwork)}.`);
          if (e.displayNetwork && !prior.displayNetwork) lines.push('Turning the Display Network on lets this budget also spend on display placements.');
        }
      }
      if (e.cpcBidMicros !== undefined) {
        const cur = Number.isFinite(prior.cpcBidMicros) ? `${formatMicros(prior.cpcBidMicros, currency)} (= ${prior.cpcBidMicros} micros)` : 'not set';
        lines.push(`Max CPC: ${cur} → ${formatMicros(e.cpcBidMicros, currency)} (= ${e.cpcBidMicros} micros).`);
      }
    } else lines.push(`${noun} ${kind === 'keyword' ? keywordLabel(prior) : `"${prior.name ?? prior.resourceName}"`}: ${prior.status} → ${validated.expectedStatus}.`);
    // Enabling starts spend at the campaign's budget, so the preview names that budget and
    // the ceiling applies to it — otherwise a budget set above the ceiling outside Zoma
    // (or before the ceiling existed) could be switched on here (Hardening, ENG-2823).
    let campaign = kind === 'campaign' ? prior as GoogleCampaignState : null;
    let adGroup: GoogleAdGroupState | null = null;
    if (validated.expectedStatus === 'ENABLED' && kind !== 'campaign') {
      let campaignName: string | undefined = kind === 'ad_group' ? prior.campaign : kind === 'asset_group' ? prior.campaign : undefined;
      if ((kind === 'keyword' || kind === 'ad') && isCustomerResource(cid, 'ad_group', prior.adGroup)) {
        adGroup = await deps.read(userId, cid, 'ad_group', prior.adGroup);
        state = { ...state, adGroup };
        campaignName = adGroup?.campaign;
      }
      if (isCustomerResource(cid, 'campaign', campaignName)) {
        campaign = await deps.read(userId, cid, 'campaign', campaignName);
        state = { ...state, campaign };
      }
    }
    refuseRemoved(NOUN[kind] ?? kind, adGroup, campaign);
    const budgetName = campaign?.budget;
    if (validated.expectedStatus === 'ENABLED' && isCustomerResource(cid, 'budget', budgetName)) {
      const budget: GoogleBudgetState | null = await deps.read(userId, cid, 'budget', budgetName);
      if (budget) {
        refuseUnreadableBudget(budget);
        state = { ...state, budget };
        enableBudgetMicros = budget.totalMicros ?? budget.amountMicros;
        const label = budget.name ?? budget.resourceName;
        lines.push(budget.totalMicros !== undefined
          ? totalBudgetEnableLine(budget.totalMicros, label, deps.spendCeilingPolicy(), currency)
          : `Budget "${label}": ${money(budget.amountMicros)}.`);
        const note = sharedNote(budget);
        if (note) lines.push(note);
      }
    }
    if (validated.expectedStatus === 'ENABLED' && kind !== 'campaign') {
      // Every paused parent blocks delivery; name each one so enabling the campaign alone is not promised to be enough.
      const blocking = [
        adGroup && adGroup.status !== 'ENABLED' ? `its ad group "${adGroup.name ?? adGroup.resourceName}" is ${adGroup.status}` : '',
        campaign && campaign.status !== 'ENABLED' ? `its campaign "${campaign.name ?? campaign.resourceName}" is ${campaign.status}` : '',
      ].filter(Boolean);
      if (blocking.length) {
        lines.push(`${capitalize(blocking.join(' and '))}, so this alone does not start delivery.`);
        parentPaused = blocking.length;
      }
    }
  }
  const adds = action === 'CREATE' || action === 'ADD';
  lines.push(validated.expectedStatus === 'ENABLED'
    ? parentPaused
      ? `Status: ENABLED — it starts delivery and spending only once ${parentPaused > 1 ? 'those are' : 'that is'} enabled too.`
      : 'Status: ENABLED — this can start delivery and spending as soon as Google applies it.'
    : validated.expectedStatus === 'PAUSED' && adds
      ? 'Status: PAUSED — new campaigns, ad groups, keywords, ads and asset groups are always created paused; enabling is a separate preview and approval.'
      : validated.expectedStatus === 'PAUSED'
        ? 'Status: PAUSED — stops delivery.'
        : op === 'BUDGET CREATE' ? 'A new budget spends nothing until an enabled campaign uses it.'
          : op === 'KEYWORD REMOVE' ? '' : 'Status: unchanged.');

  const policy = deps.spendCeilingPolicy();
  if (policy && validated.budgetMicros !== undefined) {
    const prior = (state.prior as GoogleBudgetState | undefined)?.amountMicros;
    const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed: validated.budgetMicros, prior });
    if (!verdict.allowed) throw new MetaToolkitRefusal(spendCeilingRefusalMessage(verdict, policy, validated.budgetMicros, prior, currency));
  }
  if (policy && action === 'UPDATE' && validated.expectedStatus === 'ENABLED') {
    // Fail closed: a ceiling that cannot see the campaign's budget never allows enabling it.
    const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed: enableBudgetMicros });
    if (!verdict.allowed) {
      throw new MetaToolkitRefusal(`Enabling this ${NOUN[validated.target!.kind] ?? 'object'} would start spend at its budget. ${spendCeilingRefusalMessage(verdict, policy, enableBudgetMicros, undefined, currency)}`);
    }
  }

  const fingerprint = previewFingerprint({ platform: 'google_ads', userId, args: validated.dispatchArgs, state, currency });
  const now = deps.now();
  const secret = deps.secret();
  // A proven cut needs no browser approval on Databricks (zomaSpendDirection); a classification failure means it can raise spend.
  let cannotRise = false;
  try {
    // ENG-3969: without a normal keyword fewer ads show; without a negative one, ads show for its searches again.
    cannotRise = op === 'KEYWORD REMOVE'
      ? (state.prior as GoogleKeywordState).negative === false
      : spendCannotRise(googleWriteToCampaignChanges(userId, cid, entity, action, validated, state.prior), Object.keys(args));
  } catch {
    cannotRise = false;
  }
  const freshPreview = async () => {
    const statusOnly = action === 'UPDATE' && validated.expectedStatus !== undefined;
    if (action !== 'REMOVE' && !statusOnly) await refuseWhatGoogleRefuses(deps, userId, validated.dispatchArgs, confirm === true);
    return previewResponse({ secret, userId, now, fingerprint, preview: lines.filter(Boolean).join('\n'), spendCannotRise: cannotRise });
  };

  if (confirm !== true) {
    // Shadow mode (ENG-3264): no standing authorization is passed; classification is telemetry only.
    try {
      for (const change of googleWriteToCampaignChanges(userId, cid, entity, action, validated, state.prior)) {
        (deps.shadowClassify ?? defaultGoogleShadowClassify)(change, classifyCampaignChange(change, null));
      }
    } catch {
      /* telemetry must never break a preview */
    }
    return freshPreview();
  }

  if (!previewTokenMatches(previewToken, secret, userId, fingerprint, now)) {
    return {
      ...(await freshPreview()),
      status: 'PREVIEW_MISMATCH',
      note: 'The confirmation did not match a current preview (missing, expired, or the arguments or Google Ads state changed). Nothing was sent. Show this new preview and get approval again.',
    };
  }
  if (!(await consumeToken(deps.consumedTokens, previewToken, now))) {
    throw new MetaToolkitRefusal('This preview_token was already used. Run a new preview for another change.');
  }

  // A throw after the token was consumed is treated like a transport failure: outcome unknown.
  const { result, accepted } = await watchChanges(async (isAccepted) => ({ result: await dispatchOnce(deps, userId, validated.dispatchArgs), accepted: isAccepted() }));
  const objectId = validated.target?.resourceName ?? validated.keywordList?.resourceName ?? null;
  if (result?.success === false && result?.errorType === 'unsupported_field') {
    // ENG-592: Google accepted the mutate but read-back shows it unchanged. Never success.
    return {
      success: false, verification: 'MISMATCH' as WriteVerification, id: objectId,
      message: String(result.error ?? 'Google accepted the change but read-back shows it did not apply.'),
    };
  }
  // ENG-3449: Google accepted the change and a step after it failed (its read-back hit the rate limit), so it is not a refusal.
  if (result?.success !== true && (accepted || outcomeUnknown(result))) {
    // The request may have reached Google and been applied (e.g. a timeout after Google
    // committed). "Did not apply" here invites a retry that double-applies a CREATE, so this
    // is UNCONFIRMED, metered as a write, with the current state read back when we can.
    const readBack = validated.target ? await deps.read(userId, cid, validated.target.kind, validated.target.resourceName).catch(() => null) : null;
    const what = args.name !== undefined ? `"${String(args.name)}" was created` : `they were ${action === 'CREATE' ? 'created' : 'added'}`;
    return {
      success: false,
      verification: 'UNCONFIRMED' as WriteVerification,
      id: objectId,
      status: readBack?.status ?? null,
      ...(Number.isFinite(readBack?.amountMicros) ? { amount_micros: readBack.amountMicros, amount: formatMicros(readBack.amountMicros, currency) } : {}),
      message: (accepted
        ? `UNCONFIRMED: Google Ads accepted the ${action} ${entity}, but checking the result failed (${String(result?.error ?? 'unknown error')}). It was probably applied. `
        : `UNCONFIRMED: the ${action} ${entity} request failed without a definite answer from Google Ads (${String(result?.error ?? 'unknown error')}), so it may or may not have been applied. `)
        + (validated.target
          ? `Do not retry blindly — check the current ${entity} state first${readBack ? ' (read back above)' : ''}.`
          : `Do not retry blindly — list the ${PLURAL[entity] ?? `${entity.toLowerCase()}s`} first to check whether ${what}.`),
      ...unansweredReason(result),
    };
  }
  if (!result?.success || result?.blocked || result?.awaitingUserConfirmation) return failedResult(`${action} ${entity}`, result);

  const warnings = {
    ...(result.trackingWarning ? { tracking_warning: result.trackingWarning } : {}),
    ...(result.pausedChildEntitiesWarning ? { paused_children_warning: result.pausedChildEntitiesWarning } : {}),
  };

  // KEYWORD ADD / ADD_NEGATIVE: Google returns no ids, so the parent's keyword list is the proof.
  if (validated.keywordList) {
    const list = await deps.read(userId, cid, validated.keywordList.kind, validated.keywordList.resourceName).catch(() => null);
    const { verification, ids } = verifyKeywords(validated, list);
    const n = validated.keywords!.length;
    return {
      success: verification === 'CONFIRMED', verification, id: objectId, ids, ...warnings,
      message: verification === 'CONFIRMED'
        ? `${action} KEYWORD confirmed by read-back: ${n} ${validated.keywordList.negative ? 'negative ' : ''}keyword(s)${validated.expectedStatus ? `, status ${validated.expectedStatus}` : ''}.`
        : verification === 'MISMATCH'
          ? `Google accepted the ${action}, but the read-back found ${ids.length} of ${n} keyword(s) as approved. Review the keywords of ${objectId} before doing anything else.`
          : `UNCONFIRMED: Google accepted the ${action} request, but the keyword read-back failed. Do not report this as done and do not retry blindly — list the keywords first.`,
    };
  }

  // KEYWORD REMOVE: proven when the criterion reads back REMOVED or is gone.
  if (action === 'REMOVE') {
    const rb = await readSettled(deps, userId, cid, validated.target!.kind, validated.target!.resourceName);
    const verification: WriteVerification = !rb.ok ? 'UNCONFIRMED' : !rb.value || rb.value.status === 'REMOVED' ? 'CONFIRMED' : 'MISMATCH';
    return {
      success: verification === 'CONFIRMED', verification, id: objectId, status: rb.value?.status ?? (rb.ok ? 'REMOVED' : null),
      message: verification === 'CONFIRMED' ? `REMOVE ${entity} confirmed by read-back: ${objectId}.`
        : verification === 'MISMATCH' ? `Google accepted the REMOVE, but ${objectId} still reads back ${rb.value?.status}. Review it before doing anything else.`
          : `UNCONFIRMED: Google accepted the REMOVE, but the read-back failed. Check ${objectId} before retrying.`,
    };
  }

  const created = CREATED[entity];
  const id: string | undefined = action === 'CREATE' ? result?.[created?.field] : validated.target!.resourceName;
  const kind: GoogleReadKind = validated.target?.kind ?? created.kind;
  const readBack = id ? await deps.read(userId, cid, kind, id).catch(() => null) : null;
  let verification = verify(validated, entity, readBack);
  let brand: GoogleCampaignBrand | null = null;
  if (verification === 'CONFIRMED' && op === 'CAMPAIGN CREATE' && args.type === 'PERFORMANCE_MAX') {
    // The brand assets are part of what was approved: a PMax campaign without them cannot serve.
    brand = await deps.read(userId, cid, 'campaign_brand', id!).catch(() => null);
    verification = !brand ? 'UNCONFIRMED'
      : brand.businessName === args.brand_business_name && brand.logoAssets.includes(String(args.brand_logo_asset_resource_name)) ? 'CONFIRMED' : 'MISMATCH';
  }
  let locationNote = '';
  const wantedLocations = (validated.dispatchArgs.location_target_ids as number[] | undefined) ?? [];
  if (verification === 'CONFIRMED' && op === 'CAMPAIGN CREATE' && wantedLocations.length) {
    // Without its locations the campaign would serve in every country, so the approved locations are part of the proof.
    const got: number[] | null = await deps.read(userId, cid, 'campaign_locations', id!).catch(() => null);
    const missing = Array.isArray(got) ? wantedLocations.filter((l) => !got.includes(l)) : wantedLocations;
    if (!Array.isArray(got)) verification = 'UNCONFIRMED';
    else if (missing.length) verification = 'MISMATCH';
    if (verification !== 'CONFIRMED') locationNote = ` Location targeting could not be confirmed (${Array.isArray(got) ? `missing ${missing.join(', ')}` : 'read failed'}): without it the campaign can serve in every country. Keep it paused and check its locations.`;
  }
  const base = {
    success: verification === 'CONFIRMED',
    verification,
    id: id ?? null,
    status: readBack?.status ?? null,
    ...(Number.isFinite(readBack?.amountMicros) ? { amount_micros: readBack.amountMicros, amount: formatMicros(readBack.amountMicros, currency) } : {}),
    ...(typeof readBack?.biddable === 'boolean' ? { biddable: readBack.biddable } : {}),
    ...(brand ? { brand: { business_name: brand.businessName ?? null, logo_assets: brand.logoAssets } } : {}),
    ...warnings,
  };
  if (verification === 'CONFIRMED') {
    return { ...base, message: `${action} ${entity} confirmed by read-back: ${id}${readBack?.status ? `, status ${readBack.status}` : ''}.` };
  }
  if (verification === 'MISMATCH') {
    return { ...base, message: `Google accepted the ${action}, but the read-back does not match what was approved. Review ${entity} ${id} before doing anything else.${locationNote}` };
  }
  return {
    ...base,
    message: `UNCONFIRMED: Google accepted the ${action} request${id ? ` (${id})` : ''}, but the read-back could not confirm it. Do not report this as done and do not retry blindly — check the ${entity} first.${locationNote}`,
  };
}
