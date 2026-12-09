/**
 * Zoma YouTube Ads, guarded writes (Phase 3). One tool, youtube_ads_write, behind ZOMA_YOUTUBE_ADS_ENABLED=true.
 *
 * YouTube ads are Demand Gen campaigns limited to YouTube placements (the Google Ads API cannot create classic Video
 * campaigns). Allowed:
 *   CAMPAIGN CREATE   one atomic googleAds:mutate: non-shared daily budget, campaign (DEMAND_GEN, PAUSED), ad group (no
 *                     type, PAUSED, all seven channel flags set, audience_setting.use_audience_grouped), location +
 *                     language (+ optional audience) criteria, YouTube video assets, a Demand Gen video responsive ad
 *                     (PAUSED). The preview sends the same request with validateOnly, so Google's errors show before
 *                     anyone approves; nothing is created without confirm.
 *   CAMPAIGN | AD_GROUP | AD UPDATE status ENABLED | PAUSED, on Demand Gen campaigns only. Enabling needs the campaign, an
 *                     ad group and an ad all ENABLED and the campaign limited to YouTube (checked from Google every time).
 *   BUDGET UPDATE     amount, only for a budget used by Demand Gen campaigns.
 * Classic Video campaigns can be read but never changed (the API cannot). Everything else is refused.
 *
 * Flow (shared guard, zomaWriteGuard.ts): shape validation (pure) -> readiness -> read the state the preview describes ->
 * per-currency spend limits -> no confirm: PREVIEW + single-use preview_token bound to user, arguments and that state ->
 * confirm + matching token: apply once -> independent read-back, CONFIRMED / MISMATCH / UNCONFIRMED. A failure without a
 * definite answer may have applied, so it is UNCONFIRMED, never "did not apply".
 *
 * Google Ads API v24 field names, checked against Google's v26 reference text (see the dev note); v24-only differences are
 * unverified until the live check.
 */
import { getJwtSecret } from '../config/jwt';
import { evaluateMetaSpendCeiling, type MetaSpendCeilingPolicy } from '../services/agentMode/metaSpendCeiling';
import { requireNumericId, summarizeChannels, youtubeQueries } from '../services/youtubeAdsReadService';
import { chars, formatMicros, majorToMicros, spendCeilingRefusalMessage } from './googleToolkitWrites';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { YOUTUBE_ADS_WRITE_TOOL } from './youtubeAdsToolkitManifest';
import { assertZomaWriteReady, ZomaNotReadyError } from './zomaOnboarding';
import {
  consumeToken, defaultConsumedTokenStore, isOutcomeUnknownFailure, type ConsumedTokens, previewFingerprint, previewResponse, previewTokenMatches,
  type WriteVerification,
} from './zomaWriteGuard';
import { zomaWriteKindFor } from '../services/zomaWriteKind';

// ── Spend limits (provisional: to confirm with Harsha) ───────────────────────

export interface YouTubeCurrencyLimits {
  /** Lowest daily budget, major units. Google's own minimum is about USD 5 a day; these are rounded down so Zoma never refuses what Google accepts. */
  minDaily: number;
  /** Highest daily budget, major units (about USD 100). */
  maxDaily: number;
}

/**
 * Demand Gen daily budget limits by account currency, major units. PROVISIONAL (TO CONFIRM WITH HARSHA): numbers and the
 * currency list. A currency not listed, or an account with no currency on file, is refused: the Search / X ceiling compares
 * raw micros whatever the currency, which is wrong for JPY or KWD. Google's exact per-currency minimum is only queryable
 * from API v26, so below the minimum Google's own error (shown at preview through validateOnly) is the final word.
 */
export const YOUTUBE_CURRENCY_LIMITS: Readonly<Record<string, YouTubeCurrencyLimits>> = Object.freeze({
  USD: { minDaily: 5, maxDaily: 100 },
  EUR: { minDaily: 4, maxDaily: 90 },
  GBP: { minDaily: 4, maxDaily: 80 },
  AUD: { minDaily: 7, maxDaily: 150 },
  CAD: { minDaily: 6, maxDaily: 135 },
  INR: { minDaily: 400, maxDaily: 8_000 },
  JPY: { minDaily: 700, maxDaily: 15_000 },
});

/** At most this many times the current budget in one change. */
export const YOUTUBE_MAX_CHANGE_RATIO = 2;

export function youtubeLimitsForCurrency(currency: unknown): { limits: YouTubeCurrencyLimits; policy: MetaSpendCeilingPolicy } {
  const code = typeof currency === 'string' ? currency.trim().toUpperCase() : '';
  if (!code) {
    throw new MetaToolkitRefusal('This Google Ads account has no currency on file in Zoma, so its budget cannot be checked against a limit and YouTube ad budgets are refused. Reconnect the Google Ads account, then try again. Nothing was sent.');
  }
  const limits = YOUTUBE_CURRENCY_LIMITS[code];
  if (!limits) {
    throw new MetaToolkitRefusal(`YouTube ad budgets are not available in ${code} yet (supported: ${Object.keys(YOUTUBE_CURRENCY_LIMITS).join(', ')}). Nothing was sent. Contact Zoma support (support@agentweb.pro) to add the currency.`);
  }
  return { limits, policy: { maxDailyBudget: Math.round(limits.maxDaily * 1_000_000), maxChangeRatio: YOUTUBE_MAX_CHANGE_RATIO } };
}

// ── Surface, arguments and shape validation (pure) ───────────────────────────

export const YOUTUBE_WRITE_SURFACE: Record<string, readonly string[]> = {
  CAMPAIGN: ['CREATE', 'UPDATE'],
  AD_GROUP: ['UPDATE'],
  AD: ['UPDATE'],
  BUDGET: ['UPDATE'],
};

const COMMON = ['customer_id', 'entity_type', 'action'];
const CREATE_ARGS = [
  'name', 'amount', 'bidding_strategy', 'target_cpa', 'contains_eu_political_advertising', 'location_target_ids', 'language_ids', 'final_url',
  'business_name', 'logo_asset_resource_name', 'video_ids', 'headlines', 'long_headlines', 'descriptions', 'age_ranges', 'genders',
  'include_unknown_demographics', 'user_list_resource_names', 'user_interest_resource_names',
];
const ALLOWED: Record<string, string[]> = {
  'CAMPAIGN CREATE': CREATE_ARGS,
  'CAMPAIGN UPDATE': ['campaign_resource_name', 'status'],
  'AD_GROUP UPDATE': ['ad_group_resource_name', 'status'],
  'AD UPDATE': ['ad_resource_name', 'status'],
  'BUDGET UPDATE': ['budget_resource_name', 'amount'],
};

export const YOUTUBE_TEXT_LIMITS = {
  name: 100, businessName: 25, headline: { min: 1, max: 5, chars: 40 }, longHeadline: { min: 1, max: 5, chars: 90 }, description: { min: 1, max: 5, chars: 90 },
  videos: { min: 1, max: 5 }, locations: 50, languages: 10, listIds: 10,
} as const;
/** Smallest square logo Google accepts for Demand Gen video ads, pixels (v26 reference: 128x128, 1:1 within 1%). */
export const YOUTUBE_LOGO_MIN_PIXELS = 128;
const ALLOWED_MIN_AGES = [18, 25, 35, 45, 55, 65];
const ALLOWED_MAX_AGES = [24, 34, 44, 54, 64];

export type YouTubeBidding = 'MAXIMIZE_CLICKS' | 'MAXIMIZE_CONVERSIONS';

export interface YouTubeAudienceSpec {
  ageRanges: Array<{ minAge: number; maxAge?: number }>;
  genders: string[];
  includeUnknown: boolean;
  userLists: string[];
  userInterests: string[];
}

export interface YouTubeCreatePlan {
  customerId: string;
  name: string;
  dailyBudgetMicros: number;
  bidding: YouTubeBidding;
  targetCpaMicros?: number;
  euPolitical: boolean;
  locationIds: number[];
  languageIds: number[];
  finalUrl: string;
  businessName: string;
  logoAsset: string;
  /** `asset` is set when the account already holds a YouTube video asset for that id (reused, never duplicated). */
  videos: Array<{ id: string; asset?: string }>;
  headlines: string[];
  longHeadlines: string[];
  descriptions: string[];
  audience?: YouTubeAudienceSpec;
}

export type ValidatedYouTubeWrite =
  | { kind: 'create'; customerId: string; args: Record<string, unknown>; plan: Omit<YouTubeCreatePlan, 'videos'> & { videoIds: string[] } }
  | { kind: 'status'; customerId: string; args: Record<string, unknown>; entity: 'CAMPAIGN' | 'AD_GROUP' | 'AD'; resourceName: string; status: 'ENABLED' | 'PAUSED' }
  | { kind: 'budget'; customerId: string; args: Record<string, unknown>; resourceName: string; amountMicros: number };

const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
const escapeGaql = (v: string) => v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** An 11 character YouTube id from an id or a youtube.com / youtu.be link. Anything else is refused, never guessed. */
export function parseYouTubeVideoId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const host = url.hostname.toLowerCase();
  let id: string | null = null;
  if (host === 'youtu.be') id = url.pathname.split('/')[1] ?? null;
  else if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
    const [, kind, second] = url.pathname.split('/');
    id = url.pathname === '/watch' ? url.searchParams.get('v') : kind === 'shorts' || kind === 'embed' ? second ?? null : null;
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

/** Every shape check, with no I/O, before credentials or Google are touched. */
export function validateYouTubeWriteShape(args: any, currency: unknown): ValidatedYouTubeWrite {
  const entity = typeof args?.entity_type === 'string' ? args.entity_type : '';
  const action = typeof args?.action === 'string' ? args.action : '';
  const op = `${entity} ${action}`;
  const cid = typeof args?.customer_id === 'string' ? args.customer_id : '';
  if (!/^\d+$/.test(cid)) throw new MetaToolkitRefusal('customer_id must be the numeric Google Ads customer id.');
  const allowed = ALLOWED[op];
  if (!allowed) throw new MetaToolkitRefusal(`${op} is not part of the YouTube Ads surface.`);
  const keys = Object.keys(args).filter((k) => args[k] !== undefined && !COMMON.includes(k));
  if (keys.some((k) => k.endsWith('_micros'))) {
    throw new MetaToolkitRefusal(`Money is passed in major units of the account currency (amount: 25 = 25.00), not micros.`);
  }
  const extra = keys.filter((k) => !allowed.includes(k));
  if (extra.length) throw new MetaToolkitRefusal(`${op} via YouTube Ads accepts only: ${allowed.join(', ')}. Not allowed: ${extra.join(', ')}.`);

  const need = (cond: unknown, message: string) => {
    if (!cond) throw new MetaToolkitRefusal(message);
  };
  const resource = (field: string, collection: string, composite = false) => {
    const v = args[field];
    const id = composite ? '\\d+~\\d+' : '\\d+';
    need(typeof v === 'string' && new RegExp(`^customers/${cid}/${collection}/${id}$`).test(v), `${field} must be customers/${cid}/${collection}/<id>.`);
    return v as string;
  };
  const base = { customer_id: cid, entity_type: entity, action };

  if (op === 'CAMPAIGN UPDATE' || op === 'AD_GROUP UPDATE' || op === 'AD UPDATE') {
    const [field, collection, composite] = entity === 'CAMPAIGN' ? ['campaign_resource_name', 'campaigns', false] as const
      : entity === 'AD_GROUP' ? ['ad_group_resource_name', 'adGroups', false] as const : ['ad_resource_name', 'adGroupAds', true] as const;
    const rn = resource(field, collection, composite);
    need(args.status === 'ENABLED' || args.status === 'PAUSED', 'status must be ENABLED or PAUSED.');
    return { kind: 'status', customerId: cid, entity: entity as 'CAMPAIGN' | 'AD_GROUP' | 'AD', resourceName: rn, status: args.status, args: { ...base, [field]: rn, status: args.status } };
  }

  const { limits } = youtubeLimitsForCurrency(currency);
  const budgetMicros = (): number => {
    need(typeof args.amount === 'number', 'amount is the daily budget in major units of the account currency (e.g. 25 = 25.00).');
    const micros = majorToMicros(args.amount, String(currency).trim().toUpperCase(), 'amount');
    need(micros >= Math.round(limits.minDaily * 1_000_000), `amount ${args.amount} is below the minimum daily budget for YouTube ads (${limits.minDaily} ${String(currency).toUpperCase()} a day).`);
    return micros;
  };

  if (op === 'BUDGET UPDATE') {
    const rn = resource('budget_resource_name', 'campaignBudgets');
    const micros = budgetMicros();
    return { kind: 'budget', customerId: cid, resourceName: rn, amountMicros: micros, args: { ...base, budget_resource_name: rn, amount_micros: micros } };
  }

  // CAMPAIGN CREATE
  need(nonBlank(args.name) && chars(args.name) <= YOUTUBE_TEXT_LIMITS.name && !/[\u0000-\u001f]/.test(args.name), `name must be 1-${YOUTUBE_TEXT_LIMITS.name} characters.`);
  const dailyBudgetMicros = budgetMicros();
  need(args.bidding_strategy === 'MAXIMIZE_CLICKS' || args.bidding_strategy === 'MAXIMIZE_CONVERSIONS', 'bidding_strategy must be MAXIMIZE_CLICKS or MAXIMIZE_CONVERSIONS.');
  let targetCpaMicros: number | undefined;
  if (args.target_cpa !== undefined) {
    need(args.bidding_strategy === 'MAXIMIZE_CONVERSIONS', 'target_cpa goes with bidding_strategy MAXIMIZE_CONVERSIONS only.');
    need(typeof args.target_cpa === 'number' && args.target_cpa > 0, 'target_cpa must be a number greater than 0 (major units of the account currency).');
    targetCpaMicros = majorToMicros(args.target_cpa, String(currency).trim().toUpperCase(), 'target_cpa');
    need(targetCpaMicros > 0, 'target_cpa must be greater than 0.');
  }
  need(typeof args.contains_eu_political_advertising === 'boolean',
    'contains_eu_political_advertising is required: ask the user whether this campaign contains political advertising targeted at the European Union (true or false). It is never assumed.');
  const ids = (field: string, max: number): number[] => {
    const v = args[field];
    need(Array.isArray(v) && v.length >= 1 && v.length <= max && v.every((n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0) && new Set(v).size === v.length,
      `${field} must be 1-${max} different positive Google ids${field === 'location_target_ids' ? ' (from google_ads_read LOCATION SEARCH). A worldwide campaign is not offered' : ''}.`);
    return v as number[];
  };
  const locationIds = ids('location_target_ids', YOUTUBE_TEXT_LIMITS.locations);
  const languageIds = ids('language_ids', YOUTUBE_TEXT_LIMITS.languages);
  let finalUrl: URL | null = null;
  try {
    finalUrl = nonBlank(args.final_url) ? new URL(args.final_url) : null;
  } catch {
    finalUrl = null;
  }
  need(finalUrl && finalUrl.protocol === 'https:' && !finalUrl.username && !finalUrl.password, 'final_url must be an https URL.');
  need(nonBlank(args.business_name) && chars(args.business_name) <= YOUTUBE_TEXT_LIMITS.businessName, `business_name must be 1-${YOUTUBE_TEXT_LIMITS.businessName} characters.`);
  const logoAsset = resource('logo_asset_resource_name', 'assets');
  need(Array.isArray(args.video_ids) && args.video_ids.length >= YOUTUBE_TEXT_LIMITS.videos.min && args.video_ids.length <= YOUTUBE_TEXT_LIMITS.videos.max,
    `video_ids must be ${YOUTUBE_TEXT_LIMITS.videos.min}-${YOUTUBE_TEXT_LIMITS.videos.max} YouTube video ids or links.`);
  const videoIds = (args.video_ids as unknown[]).map((raw) => {
    const id = parseYouTubeVideoId(raw);
    need(id, `"${String(raw).slice(0, 80)}" is not a YouTube video id or a youtube.com / youtu.be link.`);
    return id as string;
  });
  need(new Set(videoIds).size === videoIds.length, 'video_ids contains the same video twice.');
  const texts = (field: string, limits: { min: number; max: number; chars: number }): string[] => {
    const v = args[field];
    need(Array.isArray(v) && v.length >= limits.min && v.length <= limits.max && v.every(nonBlank), `${field} must be ${limits.min}-${limits.max} non-empty strings.`);
    const tooLong = (v as string[]).filter((t) => chars(t) > limits.chars);
    need(!tooLong.length, `${field} must be at most ${limits.chars} characters each. Too long: ${tooLong.map((t) => `"${t}" (${chars(t)})`).join(', ')}.`);
    need(new Set((v as string[]).map((t) => t.trim().toLowerCase())).size === v.length, `${field} contains a duplicate. Google rejects duplicate text assets.`);
    return v as string[];
  };
  const headlines = texts('headlines', YOUTUBE_TEXT_LIMITS.headline);
  const longHeadlines = texts('long_headlines', YOUTUBE_TEXT_LIMITS.longHeadline);
  const descriptions = texts('descriptions', YOUTUBE_TEXT_LIMITS.description);

  // Audience: age, gender, the account's own lists, Google interest segments. No lookalike creation.
  const ageRanges: Array<{ minAge: number; maxAge?: number }> = [];
  if (args.age_ranges !== undefined) {
    need(Array.isArray(args.age_ranges) && args.age_ranges.length >= 1 && args.age_ranges.length <= ALLOWED_MIN_AGES.length, 'age_ranges must be 1-6 items of {min_age, max_age?}.');
    for (const r of args.age_ranges as any[]) {
      need(r && typeof r === 'object' && !Array.isArray(r) && Object.keys(r).every((k) => k === 'min_age' || k === 'max_age'), 'Each age range is {min_age, max_age?} only.');
      need(ALLOWED_MIN_AGES.includes(r.min_age), `min_age must be one of ${ALLOWED_MIN_AGES.join(', ')}.`);
      need(r.max_age === undefined || (ALLOWED_MAX_AGES.includes(r.max_age) && r.max_age > r.min_age), `max_age must be one of ${ALLOWED_MAX_AGES.join(', ')} and above min_age, or omitted.`);
      ageRanges.push({ minAge: r.min_age, ...(r.max_age !== undefined ? { maxAge: r.max_age } : {}) });
    }
    need(new Set(ageRanges.map((r) => r.minAge)).size === ageRanges.length, 'age_ranges has the same min_age twice.');
  }
  let genders: string[] = [];
  if (args.genders !== undefined) {
    need(Array.isArray(args.genders) && args.genders.length >= 1 && args.genders.every((g: unknown) => g === 'MALE' || g === 'FEMALE') && new Set(args.genders).size === args.genders.length, 'genders must be MALE and/or FEMALE.');
    genders = args.genders as string[];
  }
  need(args.include_unknown_demographics === undefined || typeof args.include_unknown_demographics === 'boolean', 'include_unknown_demographics must be true or false.');
  const resourceList = (field: string, collection: string): string[] => {
    const v = args[field];
    if (v === undefined) return [];
    need(Array.isArray(v) && v.length >= 1 && v.length <= YOUTUBE_TEXT_LIMITS.listIds && new Set(v).size === v.length
      && v.every((r: unknown) => typeof r === 'string' && new RegExp(`^customers/${cid}/${collection}/\\d+$`).test(r)), `${field} must be 1-${YOUTUBE_TEXT_LIMITS.listIds} customers/${cid}/${collection}/<id> resource names.`);
    return v as string[];
  };
  const userLists = resourceList('user_list_resource_names', 'userLists');
  const userInterests = resourceList('user_interest_resource_names', 'userInterests');
  const hasAudience = ageRanges.length > 0 || genders.length > 0 || userLists.length > 0 || userInterests.length > 0;

  const plan = {
    customerId: cid, name: args.name.trim(), dailyBudgetMicros, bidding: args.bidding_strategy as YouTubeBidding, ...(targetCpaMicros !== undefined ? { targetCpaMicros } : {}),
    euPolitical: args.contains_eu_political_advertising as boolean, locationIds, languageIds, finalUrl: finalUrl!.toString(), businessName: args.business_name.trim(),
    logoAsset, videoIds, headlines, longHeadlines, descriptions,
    ...(hasAudience ? { audience: { ageRanges, genders, includeUnknown: args.include_unknown_demographics !== false, userLists, userInterests } } : {}),
  };
  return { kind: 'create', customerId: cid, plan, args: { ...base, ...plan } };
}

/** The scoreboard's create | edit | pause | approve for a YouTube write (same field every provider records). */
export function youtubeWriteKind(args: Record<string, unknown>) {
  return zomaWriteKindFor(args.action, args, 'ENABLED');
}

// ── Fixed queries ────────────────────────────────────────────────────────────

const CHANNEL_FIELDS =
  'ad_group.demand_gen_ad_group_settings.channel_controls.channel_config, ad_group.demand_gen_ad_group_settings.channel_controls.channel_strategy, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.youtube_in_stream, ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.youtube_in_feed, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.youtube_shorts, ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.discover, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.gmail, ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.display, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.maps';
const CAMPAIGN_FIELDS = 'campaign.resource_name, campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.campaign_budget, campaign.bidding_strategy_type, campaign.contains_eu_political_advertising';

/** Resource names reach GAQL only after matching a strict per-customer pattern (the shape validator or the callers check it). */
const rn = (customerId: string, collection: string, value: string, composite = false): string => {
  if (!new RegExp(`^customers/${customerId}/${collection}/${composite ? '\\d+~\\d+' : '\\d+'}$`).test(value)) throw new MetaToolkitRefusal(`Invalid ${collection} resource name.`);
  return value;
};

export const youtubeWriteQueries = {
  campaignByName: (name: string) => `SELECT campaign.id FROM campaign WHERE campaign.name = '${escapeGaql(name)}' AND campaign.status != 'REMOVED' LIMIT 1`,
  budgetByName: (name: string) => `SELECT campaign_budget.id FROM campaign_budget WHERE campaign_budget.name = '${escapeGaql(name)}' AND campaign_budget.status != 'REMOVED' LIMIT 1`,
  existingVideoAssets: (videoIds: string[]) => {
    if (!videoIds.length || videoIds.length > 5 || !videoIds.every((v) => /^[A-Za-z0-9_-]{11}$/.test(v))) throw new MetaToolkitRefusal('Invalid video list.');
    return `SELECT asset.resource_name, asset.youtube_video_asset.youtube_video_id FROM asset WHERE asset.type = 'YOUTUBE_VIDEO' AND asset.youtube_video_asset.youtube_video_id IN (${videoIds.map((v) => `'${v}'`).join(', ')})`;
  },
  logo: (c: string, asset: string) => `SELECT asset.resource_name, asset.type, asset.image_asset.full_size.width_pixels, asset.image_asset.full_size.height_pixels FROM asset WHERE asset.resource_name = '${rn(c, 'assets', asset)}'`,
  userLists: (c: string, names: string[]) => `SELECT user_list.resource_name, user_list.name FROM user_list WHERE user_list.resource_name IN (${names.map((n) => `'${rn(c, 'userLists', n)}'`).join(', ')})`,
  userInterests: (c: string, names: string[]) => `SELECT user_interest.resource_name, user_interest.name FROM user_interest WHERE user_interest.resource_name IN (${names.map((n) => `'${rn(c, 'userInterests', n)}'`).join(', ')})`,
  recentConversions: () => 'SELECT metrics.conversions FROM customer WHERE segments.date DURING LAST_30_DAYS',
  campaign: (c: string, name: string) => `SELECT ${CAMPAIGN_FIELDS} FROM campaign WHERE campaign.resource_name = '${rn(c, 'campaigns', name)}'`,
  budget: (c: string, name: string) => `SELECT campaign_budget.resource_name, campaign_budget.name, campaign_budget.amount_micros, campaign_budget.explicitly_shared, campaign_budget.reference_count FROM campaign_budget WHERE campaign_budget.resource_name = '${rn(c, 'campaignBudgets', name)}'`,
  budgetCampaigns: (c: string, name: string) => `SELECT campaign.resource_name, campaign.name, campaign.status, campaign.advertising_channel_type FROM campaign WHERE campaign.campaign_budget = '${rn(c, 'campaignBudgets', name)}' AND campaign.status != 'REMOVED'`,
  adGroup: (c: string, name: string) => `SELECT ad_group.resource_name, ad_group.name, ad_group.status, ${CAMPAIGN_FIELDS} FROM ad_group WHERE ad_group.resource_name = '${rn(c, 'adGroups', name)}'`,
  ad: (c: string, name: string) => `SELECT ad_group_ad.resource_name, ad_group_ad.status, ad_group.resource_name, ad_group.status, ${CAMPAIGN_FIELDS} FROM ad_group_ad WHERE ad_group_ad.resource_name = '${rn(c, 'adGroupAds', name, true)}'`,
  adGroupsOfCampaign: (campaignId: string) =>
    `SELECT ad_group.resource_name, ad_group.name, ad_group.status, ad_group.audience_setting.use_audience_grouped, ${CHANNEL_FIELDS} FROM ad_group WHERE campaign.id = ${requireNumericId(campaignId, 'campaign_id')} AND ad_group.status != 'REMOVED' LIMIT 50`,
  criteria: (c: string, adGroup: string) =>
    `SELECT ad_group_criterion.type, ad_group_criterion.negative, ad_group_criterion.location.geo_target_constant, ad_group_criterion.language.language_constant, ad_group_criterion.audience.audience FROM ad_group_criterion WHERE ad_group.resource_name = '${rn(c, 'adGroups', adGroup)}' AND ad_group_criterion.status != 'REMOVED' LIMIT 200`,
};

// ── Operations (pure) ────────────────────────────────────────────────────────

const GENDER_ORDER = ['MALE', 'FEMALE'];

/**
 * The one atomic GoogleAdsService.Mutate request that creates everything, all PAUSED, with negative temporary ids so the
 * parts reference each other. Any part failing fails the whole request: nothing is left half created.
 */
export function buildYouTubeCreateOperations(plan: YouTubeCreatePlan): any[] {
  const c = plan.customerId;
  const budget = `customers/${c}/campaignBudgets/-1`;
  const campaign = `customers/${c}/campaigns/-2`;
  const adGroup = `customers/${c}/adGroups/-3`;
  const audience = `customers/${c}/audiences/-4`;
  const ops: any[] = [];
  ops.push({ campaignBudgetOperation: { create: { resourceName: budget, name: `${plan.name} budget`, amountMicros: plan.dailyBudgetMicros, deliveryMethod: 'STANDARD', explicitlyShared: false } } });
  ops.push({
    campaignOperation: {
      create: {
        resourceName: campaign, name: plan.name, advertisingChannelType: 'DEMAND_GEN', status: 'PAUSED', campaignBudget: budget,
        containsEuPoliticalAdvertising: plan.euPolitical ? 'CONTAINS_EU_POLITICAL_ADVERTISING' : 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
        ...(plan.bidding === 'MAXIMIZE_CLICKS' ? { targetSpend: {} } : { maximizeConversions: plan.targetCpaMicros !== undefined ? { targetCpaMicros: plan.targetCpaMicros } : {} }),
      },
    },
  });
  ops.push({
    adGroupOperation: {
      create: {
        resourceName: adGroup, name: `${plan.name} ad group`, campaign, status: 'PAUSED',
        audienceSetting: { useAudienceGrouped: true },
        demandGenAdGroupSettings: {
          channelControls: { selectedChannels: { youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, discover: false, gmail: false, display: false, maps: false } },
        },
      },
    },
  });
  const videoAssets: string[] = [];
  plan.videos.forEach((video, i) => {
    if (video.asset) {
      videoAssets.push(video.asset);
      return;
    }
    const temp = `customers/${c}/assets/-${10 + i}`;
    videoAssets.push(temp);
    ops.push({ assetOperation: { create: { resourceName: temp, name: `${plan.name} video ${i + 1}`, youtubeVideoAsset: { youtubeVideoId: video.id } } } });
  });
  for (const id of plan.locationIds) ops.push({ adGroupCriterionOperation: { create: { adGroup, location: { geoTargetConstant: `geoTargetConstants/${id}` } } } });
  for (const id of plan.languageIds) ops.push({ adGroupCriterionOperation: { create: { adGroup, language: { languageConstant: `languageConstants/${id}` } } } });
  if (plan.audience) {
    const a = plan.audience;
    const dimensions: any[] = [];
    if (a.ageRanges.length) dimensions.push({ age: { ageRanges: a.ageRanges, includeUndetermined: a.includeUnknown } });
    if (a.genders.length) dimensions.push({ gender: { genders: [...a.genders].sort((x, y) => GENDER_ORDER.indexOf(x) - GENDER_ORDER.indexOf(y)), includeUndetermined: a.includeUnknown } });
    const segments = [
      ...a.userLists.map((userList) => ({ userList: { userList } })),
      ...a.userInterests.map((userInterestCategory) => ({ userInterest: { userInterestCategory } })),
    ];
    if (segments.length) dimensions.push({ audienceSegments: { segments } });
    ops.push({ audienceOperation: { create: { resourceName: audience, name: `${plan.name} audience`, dimensions } } });
    ops.push({ adGroupCriterionOperation: { create: { adGroup, audience: { audience } } } });
  }
  ops.push({
    adGroupAdOperation: {
      create: {
        adGroup, status: 'PAUSED',
        ad: {
          name: `${plan.name} ad`, finalUrls: [plan.finalUrl],
          demandGenVideoResponsiveAd: {
            businessName: { text: plan.businessName }, logoImages: [{ asset: plan.logoAsset }], videos: videoAssets.map((asset) => ({ asset })),
            headlines: plan.headlines.map((text) => ({ text })), longHeadlines: plan.longHeadlines.map((text) => ({ text })), descriptions: plan.descriptions.map((text) => ({ text })),
          },
        },
      },
    },
  });
  return ops;
}

// ── Dependencies ─────────────────────────────────────────────────────────────

export interface YouTubeTrackingCheck { ok: boolean; message: string; warnings?: unknown[] }

export interface YouTubeWriteDeps {
  assertReady: (userId: string) => Promise<void>;
  /** One fixed GAQL query on the resolved customer. */
  query: (userId: string, customerId: string, gaql: string) => Promise<any[]>;
  /** One GoogleAdsService.Mutate request (atomic). `validateOnly` checks it with Google without applying any of it. */
  mutate: (userId: string, customerId: string, operations: any[], opts: { validateOnly: boolean }) => Promise<any>;
  /** Landing-page measurement check on the final urls, no persistence (the preview warning / block). */
  trackingPreview: (urls: string[]) => Promise<YouTubeTrackingCheck>;
  /** The persisted launch gate (enforceGoogleAdsLaunchGate semantics); external callers can never override it. */
  trackingEnforce: (userId: string, customerId: string, campaignResourceName: string) => Promise<{ proceed: boolean; blockResult?: any; warning?: string }>;
  secret: () => string;
  now: () => number;
  consumedTokens: ConsumedTokens;
}

export const defaultYouTubeWriteDeps: YouTubeWriteDeps = {
  assertReady: (userId) => assertZomaWriteReady(userId, undefined, 'google_ads'),
  query: async (userId, customerId, gaql) => (await import('../services/googleAdsService')).googleAdsService.queryReporting(userId, customerId, gaql),
  mutate: async (userId, customerId, operations, opts) => {
    const { googleAdsService } = await import('../services/googleAdsService');
    const { accessToken, loginCustomerId } = await googleAdsService.getAccountCredentials(userId, customerId);
    return googleAdsService.batchMutate(customerId, accessToken, operations, loginCustomerId, opts);
  },
  trackingPreview: async (urls) => (await import('../services/googleAdsTrackingPreflight')).preflightTrackingGate(urls),
  trackingEnforce: async (userId, customerId, campaignResourceName) =>
    (await import('../emma/impl/adsCrmApis')).enforceGoogleAdsLaunchGate(userId, customerId, campaignResourceName, 'UPDATE', false),
  secret: () => getJwtSecret(),
  now: () => Date.now(),
  consumedTokens: defaultConsumedTokenStore,
};

// ── Helpers ──────────────────────────────────────────────────────────────────

const lastId = (resourceName: string) => String(resourceName).split('/').pop() ?? '';
const campaignOf = (row: any) => row?.campaign;
const text = (value: unknown, max = 400) => String(value ?? '').replace(/\s+/g, ' ').slice(0, max);
const DAY_NOTE = 'Google can spend up to twice the daily budget on a single day; across a month it averages out to the daily budget.';

/** A fixed query that must answer: a failed read is a refusal, never an empty answer. */
async function mustQuery(deps: YouTubeWriteDeps, userId: string, cid: string, gaql: string, what: string): Promise<any[]> {
  try {
    return await deps.query(userId, cid, gaql);
  } catch {
    throw new MetaToolkitRefusal(`Could not read ${what} from Google Ads, so nothing was sent. Try again shortly.`);
  }
}

/** Google's reason for a rejected request, in one line without request secrets. */
function googleReason(error: unknown): string {
  const body = (error as any)?.response?.data?.error;
  const details = Array.isArray(body?.details) ? body.details.flatMap((d: any) => (Array.isArray(d?.errors) ? d.errors.map((e: any) => e?.message).filter(Boolean) : [])) : [];
  return text(details.length ? details.slice(0, 3).join('; ') : (error as any)?.message ?? error, 500);
}

/** A thrown mutate error that may still have been applied (timeout, network, 5xx). */
const outcomeUnknownError = (error: unknown) => isOutcomeUnknownFailure({
  success: false, code: (error as any)?.response?.status, error: (error as any)?.message, message: '',
});

const failed = (message: string, extra: Record<string, unknown> = {}) => ({ status: 'FAILED', success: false, message, ...extra });

interface GuardedContext {
  userId: string;
  currency: string;
  deps: YouTubeWriteDeps;
  confirm: boolean;
  previewToken: unknown;
  fingerprintArgs: unknown;
  state: unknown;
  lines: string[];
  /** Runs only when a preview is produced (never on an applied confirm): Google's validateOnly check of the request. */
  validate?: () => Promise<string | undefined>;
  apply: () => Promise<any>;
}

/** Preview, or (confirm + matching single-use token) apply once. A confirm whose token does not match is a preview again, validated again. */
async function guarded(ctx: GuardedContext) {
  const { deps, userId } = ctx;
  const fingerprint = previewFingerprint({ platform: 'google_ads', tool: YOUTUBE_ADS_WRITE_TOOL, userId, args: ctx.fingerprintArgs, state: ctx.state, currency: ctx.currency });
  const now = deps.now();
  const secret = deps.secret();
  if (ctx.confirm && previewTokenMatches(ctx.previewToken, secret, userId, fingerprint, now)) {
    if (!(await consumeToken(deps.consumedTokens, ctx.previewToken as string, now))) {
      throw new MetaToolkitRefusal('This preview_token was already used. Run a new preview for another change.');
    }
    return ctx.apply();
  }
  const validated = ctx.validate ? await ctx.validate() : undefined;
  const preview = previewResponse({ secret, userId, now, fingerprint, preview: [...ctx.lines, validated].filter(Boolean).join('\n') });
  return ctx.confirm
    ? { ...preview, status: 'PREVIEW_MISMATCH', note: 'The confirmation did not match a current preview (missing, expired, or the arguments or Google Ads state changed). Nothing was sent. Show this new preview and get approval again.' }
    : preview;
}

function budgetCeiling(policy: MetaSpendCeilingPolicy, proposed: unknown, prior: unknown, currency: string, prefix = '') {
  const verdict = evaluateMetaSpendCeiling(policy, { field: 'daily_budget', proposed, prior });
  if (!verdict.allowed) {
    throw new MetaToolkitRefusal(`${prefix}${spendCeilingRefusalMessage(verdict, policy, proposed, prior, currency)}`);
  }
}

// ── Execute ──────────────────────────────────────────────────────────────────

/**
 * Execute (or preview) one guarded YouTube ads write. `args.customer_id` must already be the resolved, ownership-checked
 * customer, and `currency` its account currency as Zoma holds it (undefined when it holds none: budgets are then refused).
 */
export async function executeYouTubeAdsWrite(userId: string, rawArgs: any, currency: unknown, deps: YouTubeWriteDeps = defaultYouTubeWriteDeps) {
  const { confirm, preview_token: previewToken, ...args } = rawArgs ?? {};
  const validated = validateYouTubeWriteShape(args, currency);
  const code = String(currency).trim().toUpperCase();
  try {
    await deps.assertReady(userId);
  } catch (error) {
    if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
    throw error;
  }
  const common = { userId, currency: code, deps, confirm: confirm === true, previewToken };
  if (validated.kind === 'create') return runCreate(validated, common);
  if (validated.kind === 'budget') return runBudgetUpdate(validated, common);
  return runStatusUpdate(validated, common);
}

type Common = { userId: string; currency: string; deps: YouTubeWriteDeps; confirm: boolean; previewToken: unknown };

async function runCreate(v: Extract<ValidatedYouTubeWrite, { kind: 'create' }>, common: Common) {
  const { userId, currency, deps } = common;
  const { plan: p } = v;
  const cid = v.customerId;
  const { limits, policy } = youtubeLimitsForCurrency(currency);
  budgetCeiling(policy, p.dailyBudgetMicros, undefined, currency);

  // Names must be unique in the account; Google would reject the whole request, so say it now.
  if ((await mustQuery(deps, userId, cid, youtubeWriteQueries.campaignByName(p.name), 'the account campaigns')).length) {
    throw new MetaToolkitRefusal(`A campaign named "${p.name}" already exists in this account. Choose another name. Nothing was sent.`);
  }
  if ((await mustQuery(deps, userId, cid, youtubeWriteQueries.budgetByName(`${p.name} budget`), 'the account budgets')).length) {
    throw new MetaToolkitRefusal(`A budget named "${p.name} budget" already exists in this account. Choose another campaign name. Nothing was sent.`);
  }
  // The logo must be a square image Google accepts.
  const logoRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.logo(cid, p.logoAsset), 'the logo asset');
  const logo = logoRows[0]?.asset;
  if (!logo) throw new MetaToolkitRefusal(`Logo asset ${p.logoAsset} was not found in this Google Ads account. Upload it with google_ads_write ASSET UPLOAD asset_type LOGO. Nothing was sent.`);
  const w = Number(logo.imageAsset?.fullSize?.widthPixels);
  const h = Number(logo.imageAsset?.fullSize?.heightPixels);
  if (logo.type !== 'IMAGE' || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    throw new MetaToolkitRefusal(`Logo asset ${p.logoAsset} is not an image Zoma can check. Upload a square logo with google_ads_write ASSET UPLOAD asset_type LOGO. Nothing was sent.`);
  }
  if (Math.abs(w / h - 1) > 0.01 || Math.min(w, h) < YOUTUBE_LOGO_MIN_PIXELS) {
    throw new MetaToolkitRefusal(`The logo is ${w}x${h} pixels; Demand Gen video ads need a square (1:1) logo of at least ${YOUTUBE_LOGO_MIN_PIXELS}x${YOUTUBE_LOGO_MIN_PIXELS}. Nothing was sent.`);
  }
  // Reuse a YouTube video asset the account already holds; never create a duplicate.
  const existingRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.existingVideoAssets(p.videoIds), 'the existing video assets');
  const existing = new Map<string, string>(existingRows.map((r: any) => [String(r?.asset?.youtubeVideoAsset?.youtubeVideoId), String(r?.asset?.resourceName)]));
  const plan: YouTubeCreatePlan = { ...p, videos: p.videoIds.map((id) => ({ id, ...(existing.has(id) ? { asset: existing.get(id) } : {}) })) };

  const audienceLines: string[] = [];
  if (p.audience) {
    const a = p.audience;
    for (const [what, names, query] of [['audience list', a.userLists, youtubeWriteQueries.userLists], ['interest segment', a.userInterests, youtubeWriteQueries.userInterests]] as const) {
      if (!names.length) continue;
      const rows = await mustQuery(deps, userId, cid, query(cid, names), `the ${what}s`);
      const found = new Set(rows.map((r: any) => String(r?.userList?.resourceName ?? r?.userInterest?.resourceName)));
      const missing = names.filter((n) => !found.has(n));
      if (missing.length) throw new MetaToolkitRefusal(`${what} ${missing.join(', ')} was not found in this Google Ads account. Nothing was sent.`);
    }
    if (a.ageRanges.length) audienceLines.push(`ages ${a.ageRanges.map((r) => (r.maxAge ? `${r.minAge}-${r.maxAge}` : `${r.minAge}+`)).join(', ')}`);
    if (a.genders.length) audienceLines.push(`gender ${a.genders.join(' and ').toLowerCase()}`);
    if (a.ageRanges.length || a.genders.length) audienceLines.push(a.includeUnknown ? 'including people whose age or gender is unknown' : 'excluding people whose age or gender is unknown');
    if (a.userLists.length) audienceLines.push(`${a.userLists.length} of the account's own audience list(s)`);
    if (a.userInterests.length) audienceLines.push(`${a.userInterests.length} Google interest segment(s)`);
  }
  if (p.bidding === 'MAXIMIZE_CONVERSIONS') {
    const rows = await mustQuery(deps, userId, cid, youtubeWriteQueries.recentConversions(), 'recent conversions');
    const conversions = rows.reduce((n: number, r: any) => n + Number(r?.metrics?.conversions ?? 0), 0);
    if (!(conversions > 0)) {
      throw new MetaToolkitRefusal('MAXIMIZE_CONVERSIONS needs recently recorded conversions, and this account has none in the last 30 days. Use MAXIMIZE_CLICKS, or set up conversion tracking first. Nothing was sent.');
    }
  }
  let tracking: YouTubeTrackingCheck | null = null;
  try {
    tracking = await deps.trackingPreview([p.finalUrl]);
  } catch {
    tracking = null;
  }

  const operations = buildYouTubeCreateOperations(plan);
  const cur = (micros: number) => `${formatMicros(micros, currency)} (= ${micros} micros)`;
  const lines = [
    'PREVIEW — nothing has changed yet.',
    `Create the YouTube campaign "${p.name}": a Demand Gen campaign limited to YouTube. The budget, campaign, ad group and video ad are all created PAUSED in one request: either everything is created or nothing is.`,
    `Budget: ${cur(p.dailyBudgetMicros)} a day, its own budget (not shared). ${DAY_NOTE}`,
    `Bidding: ${p.bidding === 'MAXIMIZE_CLICKS' ? 'Maximize clicks' : `Maximize conversions${p.targetCpaMicros !== undefined ? ` with a target CPA of ${cur(p.targetCpaMicros)}` : ' (no target CPA)'}`}.`,
    'Channels: YouTube in-stream, in-feed and Shorts only. Discover, Gmail, Display and Maps are switched off on the ad group.',
    `Locations: ${p.locationIds.join(', ')} (Google location ids). Languages: ${p.languageIds.join(', ')} (Google language ids).`,
    audienceLines.length ? `Audience: ${audienceLines.join('; ')}.` : 'Audience: none chosen beyond location and language.',
    'Google may expand who sees the ads beyond the locations, languages and audience above (Demand Gen widens targeting by default); Zoma does not switch that off.',
    `Videos (${plan.videos.length}): ${plan.videos.map((x) => `https://www.youtube.com/watch?v=${x.id}${x.asset ? ' (already in the account)' : ''}`).join(', ')}. They must be public or unlisted and the user must have the rights to advertise them.`,
    `Ad: business name "${p.businessName}", logo ${p.logoAsset} (${w}x${h}), ${p.headlines.length} headline(s), ${p.longHeadlines.length} long headline(s), ${p.descriptions.length} description(s), landing page ${p.finalUrl}.`,
    `Headlines: ${p.headlines.map((x) => `"${x}"`).join(' | ')}`,
    `Long headlines: ${p.longHeadlines.map((x) => `"${x}"`).join(' | ')}`,
    `Descriptions: ${p.descriptions.map((x) => `"${x}"`).join(' | ')}`,
    'Automatic asset enhancements: Zoma leaves them at Google\'s defaults, so Google may apply some to these ads.',
    `EU political advertising: declared as ${p.euPolitical ? 'CONTAINS' : 'does NOT contain'} political advertising targeted at the European Union (the user\'s own declaration).`,
    tracking === null ? 'Landing page: the measurement check could not run now; it runs again, and blocks, before any enable.'
      : tracking.ok ? `Landing page: ${tracking.warnings?.length ? 'measurable (a tag container was found, but no Google Ads conversion tag was seen)' : 'conversion measurement detected'}.`
        : `WARNING — the landing page cannot be shown to measure conversions, and enabling this campaign will be blocked until it can: ${text(tracking.message, 600)}`,
    `Status: PAUSED everywhere. Going live is three separate previews and approvals (campaign, ad group, ad); it is not live until all three are enabled. Daily budget limit for ${currency}: ${limits.minDaily}-${limits.maxDaily}.`,
  ];

  return guarded({
    ...common,
    fingerprintArgs: v.args,
    state: { videos: plan.videos, logo: { w, h }, audience: p.audience ?? null, tracking: tracking === null ? 'unknown' : tracking.ok },
    lines,
    validate: async () => {
      // The same request, validate only: Google's errors show before the user approves anything.
      try {
        await deps.mutate(userId, cid, operations, { validateOnly: true });
        return 'Google checked this exact request (validate only) and would accept it. Nothing was created.';
      } catch (error) {
        throw new MetaToolkitRefusal(outcomeUnknownError(error)
          ? 'Google Ads could not check this request just now (no definite answer), so no preview is offered. Nothing was created. Try again shortly.'
          : `Google Ads rejected this request when checking it: ${googleReason(error)}. Nothing was created. Fix this and run the preview again.`);
      }
    },
    apply: async () => {
      let response: any;
      try {
        response = await deps.mutate(userId, cid, operations, { validateOnly: false });
      } catch (error) {
        if (outcomeUnknownError(error)) {
          const found = await deps.query(userId, cid, youtubeWriteQueries.campaignByName(p.name)).catch(() => null);
          return {
            success: false, verification: 'UNCONFIRMED' as WriteVerification, id: found?.[0]?.campaign?.id ? `customers/${cid}/campaigns/${found[0].campaign.id}` : null,
            message: `UNCONFIRMED: the create request failed without a definite answer from Google Ads (${text(googleReason(error), 200)}), so the campaign "${p.name}" may or may not exist${found?.length ? ' (a campaign with that name now exists: check it)' : ''}. It is one atomic request, so there is nothing half created. Do not retry blindly: list the YouTube campaigns first.`,
          };
        }
        return failed(`Google Ads rejected the create request, so nothing was created: ${googleReason(error)}`);
      }
      const results = Array.isArray(response?.mutateOperationResponses) ? response.mutateOperationResponses : [];
      const pick = (key: string): string | undefined => results.map((r: any) => r?.[key]?.resourceName).find(Boolean);
      const ids = { campaign: pick('campaignResult'), adGroup: pick('adGroupResult'), ad: pick('adGroupAdResult') };
      if (!ids.campaign) {
        const found = await deps.query(userId, cid, youtubeWriteQueries.campaignByName(p.name)).catch(() => null);
        return {
          success: false, verification: 'UNCONFIRMED' as WriteVerification, id: found?.[0]?.campaign?.id ? `customers/${cid}/campaigns/${found[0].campaign.id}` : null,
          message: 'UNCONFIRMED: Google accepted the create request but did not return the campaign id. Do not report it as done and do not retry: list the YouTube campaigns to find it.',
        };
      }
      const rb = await readBackCreate(deps, userId, cid, ids as { campaign: string; adGroup?: string; ad?: string }, p);
      const base = { success: rb.verification === 'CONFIRMED', verification: rb.verification, id: ids.campaign, campaign_id: lastId(ids.campaign), ad_group: ids.adGroup ?? null, ad: ids.ad ?? null, status: 'PAUSED' };
      if (rb.verification === 'CONFIRMED') {
        return { ...base, message: `CAMPAIGN CREATE confirmed by read-back: ${ids.campaign}. Budget, YouTube-only channels, locations, languages${p.audience ? ', audience' : ''}, videos, landing page and PAUSED statuses all read back as approved. Nothing is live: enable the campaign, the ad group and the ad (one preview and approval each) to start delivery.` };
      }
      return {
        ...base,
        message: rb.verification === 'MISMATCH'
          ? `Google created ${ids.campaign}, but the read-back does not match what was approved: ${rb.problems.join('; ')}. Keep it paused and review it before doing anything else.`
          : `UNCONFIRMED: Google accepted the create request (${ids.campaign}), but the read-back could not confirm ${rb.unread.join(', ')}. Do not report this as done; check the campaign before enabling it.`,
      };
    },
  });
}

interface ReadBack { verification: WriteVerification; problems: string[]; unread: string[] }

/** The campaign, budget, ad group (channels, audience setting), criteria and ad, each read independently. */
async function readBackCreate(
  deps: YouTubeWriteDeps, userId: string, cid: string, ids: { campaign: string; adGroup?: string; ad?: string }, p: { euPolitical: boolean; bidding: YouTubeBidding; dailyBudgetMicros: number; finalUrl: string; locationIds: number[]; languageIds: number[]; audience?: YouTubeAudienceSpec; videoIds: string[] },
): Promise<ReadBack> {
  const problems: string[] = [];
  const unread: string[] = [];
  const campaignId = lastId(ids.campaign);
  const read = async (what: string, gaql: () => string): Promise<any[] | null> => {
    try {
      return await deps.query(userId, cid, gaql());
    } catch {
      unread.push(what);
      return null;
    }
  };
  const campaignRows = await read('the campaign', () => youtubeWriteQueries.campaign(cid, ids.campaign));
  let budgetName: string | undefined;
  if (campaignRows) {
    const c = campaignOf(campaignRows[0]);
    if (!c) unread.push('the campaign');
    else {
      budgetName = c.campaignBudget;
      if (c.advertisingChannelType !== 'DEMAND_GEN') problems.push(`type is ${c.advertisingChannelType}`);
      if (c.status !== 'PAUSED') problems.push(`campaign status is ${c.status}`);
      const wantBidding = p.bidding === 'MAXIMIZE_CLICKS' ? 'TARGET_SPEND' : 'MAXIMIZE_CONVERSIONS';
      if (c.biddingStrategyType !== wantBidding) problems.push(`bidding is ${c.biddingStrategyType}`);
      const wantEu = p.euPolitical ? 'CONTAINS_EU_POLITICAL_ADVERTISING' : 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING';
      if (c.containsEuPoliticalAdvertising !== wantEu) problems.push('the EU political advertising declaration differs');
    }
  }
  if (budgetName) {
    const rows = await read('the budget', () => youtubeWriteQueries.budget(cid, budgetName!));
    const b = rows?.[0]?.campaignBudget;
    if (rows && !b) unread.push('the budget');
    else if (b) {
      if (Number(b.amountMicros) !== p.dailyBudgetMicros) problems.push(`budget is ${b.amountMicros} micros, not ${p.dailyBudgetMicros}`);
      if (b.explicitlyShared === true) problems.push('the budget is shared');
    }
  } else if (campaignRows && !unread.includes('the campaign')) unread.push('the budget');

  const groups = await read('the ad group', () => youtubeWriteQueries.adGroupsOfCampaign(campaignId));
  if (groups) {
    if (groups.length !== 1) problems.push(`${groups.length} ad groups (expected 1)`);
    const g = groups[0];
    if (g) {
      if (g.adGroup?.status !== 'PAUSED') problems.push(`ad group status is ${g.adGroup?.status}`);
      const channels = summarizeChannels(g);
      if (!(channels.mode === 'SELECTED_CHANNELS' && channels.youtube_only && channels.youtube.length === 3)) problems.push('the ad group is not limited to YouTube in-stream, in-feed and Shorts');
      if (g.adGroup?.audienceSetting?.useAudienceGrouped !== true) problems.push('audience_setting.use_audience_grouped is not set');
      const criteria = await read('the targeting criteria', () => youtubeWriteQueries.criteria(cid, g.adGroup.resourceName));
      if (criteria) {
        const have = (pick: (c: any) => unknown) => new Set(criteria.map((r: any) => String(pick(r.adGroupCriterion ?? {}) ?? '')).filter(Boolean));
        const locations = have((c) => c.location?.geoTargetConstant);
        const languages = have((c) => c.language?.languageConstant);
        const missingLoc = p.locationIds.filter((id) => !locations.has(`geoTargetConstants/${id}`));
        const missingLang = p.languageIds.filter((id) => !languages.has(`languageConstants/${id}`));
        if (missingLoc.length) problems.push(`locations missing: ${missingLoc.join(', ')}`);
        if (missingLang.length) problems.push(`languages missing: ${missingLang.join(', ')}`);
        if (p.audience && !have((c) => c.audience?.audience).size) problems.push('the audience is not attached to the ad group');
      }
    } else if (!problems.length) unread.push('the ad group');
  }
  const ads = await read('the ad', () => youtubeQueries.ads(campaignId));
  if (ads) {
    if (ads.length !== 1) problems.push(`${ads.length} ads (expected 1)`);
    const a = ads[0]?.adGroupAd;
    if (a) {
      if (a.status !== 'PAUSED') problems.push(`ad status is ${a.status}`);
      if (a.ad?.type !== 'DEMAND_GEN_VIDEO_RESPONSIVE_AD') problems.push(`ad type is ${a.ad?.type}`);
      const urls: string[] = Array.isArray(a.ad?.finalUrls) ? a.ad.finalUrls : [];
      if (urls.length !== 1 || urls[0] !== p.finalUrl) problems.push('the landing page differs');
      const assets: string[] = (a.ad?.demandGenVideoResponsiveAd?.videos ?? []).map((x: any) => String(x?.asset)).filter(Boolean);
      if (assets.length !== p.videoIds.length) problems.push(`${assets.length} video(s) on the ad, expected ${p.videoIds.length}`);
      else if (assets.length) {
        const videoRows = await read('the videos', () => youtubeQueries.videoAssets(assets));
        if (videoRows) {
          const got = new Set(videoRows.map((r: any) => String(r?.asset?.youtubeVideoAsset?.youtubeVideoId)));
          const missing = p.videoIds.filter((id) => !got.has(id));
          if (missing.length) problems.push(`videos not on the ad: ${missing.join(', ')}`);
        }
      }
    } else if (!problems.length) unread.push('the ad');
  }
  return { verification: problems.length ? 'MISMATCH' : unread.length ? 'UNCONFIRMED' : 'CONFIRMED', problems, unread };
}

async function runBudgetUpdate(v: Extract<ValidatedYouTubeWrite, { kind: 'budget' }>, common: Common) {
  const { userId, currency, deps } = common;
  const cid = v.customerId;
  const { policy } = youtubeLimitsForCurrency(currency);
  const budgetRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.budget(cid, v.resourceName), 'the budget');
  const prior = budgetRows[0]?.campaignBudget;
  if (!prior) throw new MetaToolkitRefusal(`Budget ${v.resourceName} was not found in this Google Ads account. Nothing was sent.`);
  if (prior.explicitlyShared === true) throw new MetaToolkitRefusal('That is a shared budget; YouTube ads use their own budget. Change it in Google Ads. Nothing was sent.');
  const attached = await mustQuery(deps, userId, cid, youtubeWriteQueries.budgetCampaigns(cid, v.resourceName), 'the campaigns using this budget');
  const campaigns = attached.map((r: any) => r?.campaign).filter(Boolean);
  if (!campaigns.length || campaigns.some((c: any) => c.advertisingChannelType !== 'DEMAND_GEN')) {
    throw new MetaToolkitRefusal('This budget is not used only by Demand Gen (YouTube) campaigns, so it cannot be changed here. Use google_ads_write for Search and Performance Max budgets. Nothing was sent.');
  }
  const priorMicros = Number(prior.amountMicros);
  budgetCeiling(policy, v.amountMicros, priorMicros, currency);
  const live = campaigns.filter((c: any) => c.status === 'ENABLED');
  const lines = [
    'PREVIEW — nothing has changed yet.',
    `Change the daily budget of "${text(prior.name)}": ${formatMicros(priorMicros, currency)} → ${formatMicros(v.amountMicros, currency)} (= ${v.amountMicros} micros).`,
    `Used by: ${campaigns.map((c: any) => `"${text(c.name)}" (${c.status})`).join(', ')}.`,
    live.length ? 'This campaign is ENABLED, so spend changes as soon as Google applies it.' : 'No campaign using this budget is enabled, so nothing spends yet.',
    DAY_NOTE,
  ];
  return guarded({
    ...common, fingerprintArgs: v.args, state: { prior: { amountMicros: priorMicros }, campaigns: campaigns.map((c: any) => [c.resourceName, c.status]) }, lines,
    apply: async () => {
      const outcome = await dispatchUpdate(deps, userId, cid, { campaignBudgetOperation: { update: { resourceName: v.resourceName, amountMicros: v.amountMicros }, updateMask: 'amount_micros' } }, 'budget change');
      if (outcome) return { ...outcome, id: v.resourceName };
      const rows = await deps.query(userId, cid, youtubeWriteQueries.budget(cid, v.resourceName)).catch(() => null);
      const got = rows?.[0]?.campaignBudget?.amountMicros;
      const verification: WriteVerification = got === undefined ? 'UNCONFIRMED' : Number(got) === v.amountMicros ? 'CONFIRMED' : 'MISMATCH';
      return {
        success: verification === 'CONFIRMED', verification, id: v.resourceName, ...(got !== undefined ? { amount_micros: Number(got), amount: formatMicros(Number(got), currency) } : {}),
        message: verification === 'CONFIRMED' ? `BUDGET UPDATE confirmed by read-back: ${formatMicros(v.amountMicros, currency)} a day.`
          : verification === 'MISMATCH' ? `Google accepted the change, but the budget reads back as ${got} micros. Review it before doing anything else.`
            : 'UNCONFIRMED: Google accepted the change, but the read-back failed. Check the budget before retrying.',
      };
    },
  });
}

/** One update operation. Returns a result when it did not complete (unknown outcome or rejection), otherwise null. */
async function dispatchUpdate(deps: YouTubeWriteDeps, userId: string, cid: string, operation: any, what: string): Promise<any | null> {
  try {
    await deps.mutate(userId, cid, [operation], { validateOnly: false });
    return null;
  } catch (error) {
    if (outcomeUnknownError(error)) {
      return { success: false, verification: 'UNCONFIRMED' as WriteVerification, message: `UNCONFIRMED: the ${what} failed without a definite answer from Google Ads (${text(googleReason(error), 200)}), so it may or may not have been applied. Do not retry blindly: read the current state first.` };
    }
    return failed(`Google Ads rejected the ${what}: ${googleReason(error)}`);
  }
}

async function runStatusUpdate(v: Extract<ValidatedYouTubeWrite, { kind: 'status' }>, common: Common) {
  const { userId, currency, deps } = common;
  const cid = v.customerId;
  const { policy } = youtubeLimitsForCurrency(currency);
  const query = v.entity === 'CAMPAIGN' ? youtubeWriteQueries.campaign(cid, v.resourceName)
    : v.entity === 'AD_GROUP' ? youtubeWriteQueries.adGroup(cid, v.resourceName) : youtubeWriteQueries.ad(cid, v.resourceName);
  const rows = await mustQuery(deps, userId, cid, query, `the ${v.entity === 'AD_GROUP' ? 'ad group' : v.entity.toLowerCase()}`);
  const row = rows[0];
  const campaign = campaignOf(row);
  const target = v.entity === 'CAMPAIGN' ? row?.campaign : v.entity === 'AD_GROUP' ? row?.adGroup : row?.adGroupAd;
  if (!target || !campaign) throw new MetaToolkitRefusal(`${v.resourceName} was not found in this Google Ads account. Nothing was sent.`);
  if (campaign.advertisingChannelType === 'VIDEO') {
    throw new MetaToolkitRefusal('This is a classic Video campaign. The Google Ads API cannot change those, so Zoma can only read and report them. Pause or change it in Google Ads. Nothing was sent.');
  }
  if (campaign.advertisingChannelType !== 'DEMAND_GEN') {
    throw new MetaToolkitRefusal(`This belongs to a ${campaign.advertisingChannelType ?? 'non-Demand Gen'} campaign. youtube_ads_write changes Demand Gen (YouTube) campaigns only; use google_ads_write for this one. Nothing was sent.`);
  }
  const noun = v.entity === 'AD_GROUP' ? 'ad group' : v.entity.toLowerCase();
  const label = `${noun} "${text(target.name ?? row?.campaign?.name ?? v.resourceName)}"`;
  const lines: string[] = ['PREVIEW — nothing has changed yet.', `${label}: ${target.status} → ${v.status}. It belongs to the YouTube campaign "${text(campaign.name)}".`];
  let state: Record<string, unknown> = { target: { status: target.status }, campaign: { status: campaign.status } };
  let delivery: Record<string, unknown> | undefined;
  const campaignId = String(campaign.id);

  if (v.status === 'ENABLED') {
    const groups = await mustQuery(deps, userId, cid, youtubeWriteQueries.adGroupsOfCampaign(campaignId), 'the ad groups');
    const ads = await mustQuery(deps, userId, cid, youtubeQueries.ads(campaignId), 'the ads');
    // Not limited to YouTube any more (or never was): enabling would spend beyond what was promised.
    const summaries = groups.map((g: any) => ({ name: g.adGroup?.name, channels: summarizeChannels(g) }));
    const notYoutube = summaries.filter((g) => !g.channels.youtube_only);
    if (!summaries.length || notYoutube.length) {
      throw new MetaToolkitRefusal(`Campaign "${text(campaign.name)}" is not limited to YouTube (${!summaries.length ? 'no ad group channels could be read' : `ad group(s) ${notYoutube.map((g) => `"${text(g.name)}" ${g.channels.mode === 'UNKNOWN' ? 'could not be read' : 'also serves beyond YouTube'}`).join(', ')}`}), so Zoma will not enable it: it is labelled MULTI_CHANNEL. It can still be paused here; change the channels in Google Ads. Nothing was sent.`);
    }
    const afterStatus = (current: string | undefined, isTarget: boolean) => (isTarget ? v.status : current);
    const campaignOn = afterStatus(campaign.status, v.entity === 'CAMPAIGN') === 'ENABLED';
    const groupsOn = groups.filter((g: any) => afterStatus(g.adGroup?.status, v.entity === 'AD_GROUP' && g.adGroup?.resourceName === v.resourceName) === 'ENABLED').length;
    const adsOn = ads.filter((a: any) => afterStatus(a.adGroupAd?.status, v.entity === 'AD' && a.adGroupAd?.resourceName === v.resourceName) === 'ENABLED').length;
    delivery = { campaign_enabled: campaignOn, ad_groups_enabled: groupsOn, ads_enabled: adsOn };
    const paused = [!campaignOn && 'the campaign', groupsOn === 0 && 'every ad group', adsOn === 0 && 'every ad'].filter(Boolean);
    lines.push(paused.length
      ? `Still PAUSED after this: ${paused.join(', ')}. This alone does not start delivery, and it is NOT live until the campaign, an ad group and an ad are all ENABLED.`
      : 'With this, the campaign, an ad group and an ad are all ENABLED: it can start delivery and spending as soon as Google applies it.');
    lines.push('Channels checked now from Google: every ad group is limited to YouTube in-stream, in-feed and Shorts.');
    const budgetRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.budget(cid, campaign.campaignBudget), 'the campaign budget');
    const budget = budgetRows[0]?.campaignBudget;
    // Fail closed: a limit that cannot see the budget never allows enabling.
    if (!budget) throw new MetaToolkitRefusal('The campaign budget could not be read, so enabling is refused. Nothing was sent.');
    if (budget.explicitlyShared === true) throw new MetaToolkitRefusal('This campaign uses a shared budget, which YouTube ads do not use. Change it in Google Ads. Nothing was sent.');
    budgetCeiling(policy, Number(budget.amountMicros), undefined, currency, 'Enabling this would start spend at the campaign budget. ');
    lines.push(`Budget: ${formatMicros(Number(budget.amountMicros), currency)} a day. ${DAY_NOTE}`);
    // Landing page measurement: blocks here (no override for external callers) and again, persisted, when applied.
    const urls = [...new Set(ads.flatMap((a: any) => (Array.isArray(a.adGroupAd?.ad?.finalUrls) ? a.adGroupAd.ad.finalUrls : [])))] as string[];
    let measured: YouTubeTrackingCheck | null = null;
    if (urls.length) {
      try {
        measured = await deps.trackingPreview(urls);
      } catch {
        measured = null;
      }
      if (measured && !measured.ok) throw new MetaToolkitRefusal(`Blocked: the landing page cannot be shown to measure conversions. ${text(measured.message, 800)} This check cannot be overridden through Zoma. Nothing was sent.`);
      lines.push(measured?.ok ? 'Landing page: conversion measurement detected.' : 'Landing page: the measurement check could not run just now; it runs again before this is applied and blocks if it fails.');
    }
    state = { ...state, groups: groups.map((g: any) => [g.adGroup?.resourceName, g.adGroup?.status]), ads: ads.map((a: any) => [a.adGroupAd?.resourceName, a.adGroupAd?.status]), budget: Number(budget.amountMicros) };
  } else {
    lines.push('Status: PAUSED — stops delivery.');
  }

  const operation = v.entity === 'CAMPAIGN' ? { campaignOperation: { update: { resourceName: v.resourceName, status: v.status }, updateMask: 'status' } }
    : v.entity === 'AD_GROUP' ? { adGroupOperation: { update: { resourceName: v.resourceName, status: v.status }, updateMask: 'status' } }
      : { adGroupAdOperation: { update: { resourceName: v.resourceName, status: v.status }, updateMask: 'status' } };
  return guarded({
    ...common, fingerprintArgs: v.args, state, lines,
    apply: async () => {
      if (v.status === 'ENABLED') {
        const gate = await deps.trackingEnforce(userId, cid, String(campaign.resourceName));
        if (!gate.proceed) {
          return failed(text(gate.blockResult?.error ?? 'Blocked: the landing page cannot be shown to measure conversions.', 800), { blocked: true, reason: gate.blockResult?.reason ?? 'tracking_preflight', note: 'Nothing was changed.' });
        }
      }
      const outcome = await dispatchUpdate(deps, userId, cid, operation, `${noun} status change`);
      if (outcome) return { ...outcome, id: v.resourceName };
      const back = await deps.query(userId, cid, query).catch(() => null);
      const got = v.entity === 'CAMPAIGN' ? back?.[0]?.campaign?.status : v.entity === 'AD_GROUP' ? back?.[0]?.adGroup?.status : back?.[0]?.adGroupAd?.status;
      const verification: WriteVerification = got === undefined ? 'UNCONFIRMED' : got === v.status ? 'CONFIRMED' : 'MISMATCH';
      const stillPaused = v.status === 'ENABLED' && delivery && !(delivery.campaign_enabled && Number(delivery.ad_groups_enabled) > 0 && Number(delivery.ads_enabled) > 0);
      return {
        success: verification === 'CONFIRMED', verification, id: v.resourceName, status: got ?? null, ...(delivery ? { delivery } : {}),
        message: verification === 'CONFIRMED'
          ? `${v.entity} UPDATE confirmed by read-back: ${noun} is ${got}.${v.status === 'ENABLED' ? (stillPaused ? ' It is NOT live yet: enable the rest (campaign, an ad group and an ad all need to be ENABLED) before saying it is running.' : ' Campaign, ad group and ad are all enabled: it can start delivering.') : ''}`
          : verification === 'MISMATCH' ? `Google accepted the change, but the ${noun} reads back as ${got}. Review it before doing anything else.`
            : `UNCONFIRMED: Google accepted the change, but the read-back failed. Check the ${noun} before retrying.`,
      };
    },
  });
}

