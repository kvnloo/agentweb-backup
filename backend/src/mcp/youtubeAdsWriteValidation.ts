/**
 * youtube_ads_write: the pure half. Per-currency spend limits, the arguments each operation accepts, and every shape check,
 * with no I/O, before credentials or Google are touched. The flows that use them are in youtubeAdsToolkitWrites.ts.
 */
import type { MetaSpendCeilingPolicy } from '../services/agentMode/metaSpendCeiling';
import { chars, majorToMicros } from './googleToolkitWrites';
import { MetaToolkitRefusal } from './metaToolkitErrors';

// ── Spend limits (provisional: to confirm with Harsha) ───────────────────────

interface YouTubeCurrencyLimits {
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
const YOUTUBE_MAX_CHANGE_RATIO = 2;
/** Google Ads money fields are in millionths of the currency unit. */
const MICROS_PER_UNIT = 1_000_000;

/** The upper-case currency code, or '' when there is none. Every currency comparison goes through this. */
export const normalizeCurrency = (currency: unknown): string => (typeof currency === 'string' ? currency.trim().toUpperCase() : '');

export function youtubeLimitsForCurrency(currency: unknown): { limits: YouTubeCurrencyLimits; policy: MetaSpendCeilingPolicy } {
  const code = normalizeCurrency(currency);
  if (!code) {
    throw new MetaToolkitRefusal(
      'This Google Ads account has no currency on file in Zoma, so its budget cannot be checked against a limit and YouTube ad budgets are refused. '
      + 'Reconnect the Google Ads account, then try again. Nothing was sent.',
    );
  }
  const limits = YOUTUBE_CURRENCY_LIMITS[code];
  if (!limits) {
    throw new MetaToolkitRefusal(`YouTube ad budgets are not available in ${code} yet (supported: ${Object.keys(YOUTUBE_CURRENCY_LIMITS).join(', ')}). Nothing was sent. Contact Zoma support (support@agentweb.pro) to add the currency.`);
  }
  return { limits, policy: { maxDailyBudget: Math.round(limits.maxDaily * MICROS_PER_UNIT), maxChangeRatio: YOUTUBE_MAX_CHANGE_RATIO } };
}

// ── Surface, arguments and shape validation (pure) ───────────────────────────

/** Arguments each operation accepts: the one definition of the write surface (YOUTUBE_WRITE_ENTITIES below is derived from its keys). */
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

/** entity_type -> actions the write tool accepts, derived from ALLOWED so the tool's schema and the shape check cannot drift. */
export const YOUTUBE_WRITE_ENTITIES: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.keys(ALLOWED).reduce<Record<string, string[]>>((byEntity, op) => {
    const [entity, action] = op.split(' ');
    (byEntity[entity] ??= []).push(action);
    return byEntity;
  }, {}),
);

export const YOUTUBE_TEXT_LIMITS = {
  name: 100, businessName: 25, headline: { min: 1, max: 5, chars: 40 }, longHeadline: { min: 1, max: 5, chars: 90 }, description: { min: 1, max: 5, chars: 90 },
  videos: { min: 1, max: 5 }, locations: 50, languages: 10, listIds: 10,
} as const;
/** Smallest square logo the API reference accepts for Demand Gen video ads, pixels (128x128, 1:1 within 1%). */
export const YOUTUBE_LOGO_MIN_PIXELS = 128;
/** A logo counts as square when width / height is within this of 1 (Google: 1:1 within 1%). */
export const YOUTUBE_LOGO_SQUARE_TOLERANCE = 0.01;
/** Google's help page asks for at least 144x144; a smaller logo is accepted but warned about. */
export const YOUTUBE_LOGO_RECOMMENDED_PIXELS = 144;
/** Google's help page asks for at least this many unique headlines, long headlines and descriptions; fewer are accepted but warned about. */
export const YOUTUBE_RECOMMENDED_TEXT_COUNT = 3;
const ALLOWED_MIN_AGES = [18, 25, 35, 45, 55, 65];
const ALLOWED_MAX_AGES = [24, 34, 44, 54, 64];

type YouTubeBidding = 'MAXIMIZE_CLICKS' | 'MAXIMIZE_CONVERSIONS';

interface YouTubeAudienceSpec {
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
/** How much of a refused video value is echoed back in the message. */
const VIDEO_ECHO_MAX = 80;
const hasControlChars = (v: string) => [...v].some((ch) => ch.charCodeAt(0) < 0x20);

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
    const resName = resource(field, collection, composite);
    need(args.status === 'ENABLED' || args.status === 'PAUSED', 'status must be ENABLED or PAUSED.');
    return { kind: 'status', customerId: cid, entity: entity as 'CAMPAIGN' | 'AD_GROUP' | 'AD', resourceName: resName, status: args.status, args: { ...base, [field]: resName, status: args.status } };
  }

  const { limits } = youtubeLimitsForCurrency(currency);
  const code = normalizeCurrency(currency);
  const budgetMicros = (): number => {
    need(typeof args.amount === 'number', 'amount is the daily budget in major units of the account currency (e.g. 25 = 25.00).');
    const micros = majorToMicros(args.amount, code, 'amount');
    need(micros >= Math.round(limits.minDaily * MICROS_PER_UNIT), `amount ${args.amount} is below the minimum daily budget for YouTube ads (${limits.minDaily} ${code} a day).`);
    return micros;
  };

  if (op === 'BUDGET UPDATE') {
    const resName = resource('budget_resource_name', 'campaignBudgets');
    const micros = budgetMicros();
    return { kind: 'budget', customerId: cid, resourceName: resName, amountMicros: micros, args: { ...base, budget_resource_name: resName, amount_micros: micros } };
  }

  // CAMPAIGN CREATE
  need(nonBlank(args.name) && chars(args.name) <= YOUTUBE_TEXT_LIMITS.name && !hasControlChars(args.name), `name must be 1-${YOUTUBE_TEXT_LIMITS.name} characters.`);
  const dailyBudgetMicros = budgetMicros();
  need(args.bidding_strategy === 'MAXIMIZE_CLICKS' || args.bidding_strategy === 'MAXIMIZE_CONVERSIONS', 'bidding_strategy must be MAXIMIZE_CLICKS or MAXIMIZE_CONVERSIONS.');
  let targetCpaMicros: number | undefined;
  if (args.target_cpa !== undefined) {
    need(args.bidding_strategy === 'MAXIMIZE_CONVERSIONS', 'target_cpa goes with bidding_strategy MAXIMIZE_CONVERSIONS only.');
    need(typeof args.target_cpa === 'number' && args.target_cpa > 0, 'target_cpa must be a number greater than 0 (major units of the account currency).');
    targetCpaMicros = majorToMicros(args.target_cpa, code, 'target_cpa');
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
    // Only a string is echoed back: coercing any other value could throw (for example an object with a broken toString) instead of refusing.
    need(id, typeof raw === 'string'
      ? `"${raw.slice(0, VIDEO_ECHO_MAX)}" is not a YouTube video id or a youtube.com / youtu.be link.`
      : 'Each video_ids entry must be a YouTube video id or a youtube.com / youtu.be link (as text).');
    return id as string;
  });
  need(new Set(videoIds).size === videoIds.length, 'video_ids contains the same video twice.');
  const texts = (field: string, limits: { min: number; max: number; chars: number }): string[] => {
    const v = args[field];
    need(Array.isArray(v) && v.length >= limits.min && v.length <= limits.max && v.every(nonBlank), `${field} must be ${limits.min}-${limits.max} non-empty strings.`);
    // Sent, counted and de-duplicated trimmed: padding is never sent to Google.
    const trimmed = (v as string[]).map((t) => t.trim());
    const tooLong = trimmed.filter((t) => chars(t) > limits.chars);
    need(!tooLong.length, `${field} must be at most ${limits.chars} characters each. Too long: ${tooLong.map((t) => `"${t}" (${chars(t)})`).join(', ')}.`);
    need(new Set(trimmed.map((t) => t.toLowerCase())).size === trimmed.length, `${field} contains a duplicate. Google rejects duplicate text assets.`);
    return trimmed;
  };
  const headlines = texts('headlines', YOUTUBE_TEXT_LIMITS.headline);
  const longHeadlines = texts('long_headlines', YOUTUBE_TEXT_LIMITS.longHeadline);
  const descriptions = texts('descriptions', YOUTUBE_TEXT_LIMITS.description);

  // Audience: age, gender, the account's own lists, Google interest segments. No lookalike creation.
  const ageRanges: Array<{ minAge: number; maxAge?: number }> = [];
  if (args.age_ranges !== undefined) {
    need(Array.isArray(args.age_ranges) && args.age_ranges.length >= 1 && args.age_ranges.length <= ALLOWED_MIN_AGES.length, `age_ranges must be 1-${ALLOWED_MIN_AGES.length} items of {min_age, max_age?}.`);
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
  // The flag only changes how age and gender are applied; sent with neither it would be silently ignored.
  need(args.include_unknown_demographics === undefined || ageRanges.length > 0 || genders.length > 0, 'include_unknown_demographics applies only together with age_ranges or genders.');

  const plan = {
    customerId: cid, name: args.name.trim(), dailyBudgetMicros, bidding: args.bidding_strategy as YouTubeBidding, ...(targetCpaMicros !== undefined ? { targetCpaMicros } : {}),
    euPolitical: args.contains_eu_political_advertising as boolean, locationIds, languageIds, finalUrl: finalUrl!.toString(), businessName: args.business_name.trim(),
    logoAsset, videoIds, headlines, longHeadlines, descriptions,
    ...(hasAudience ? { audience: { ageRanges, genders, includeUnknown: args.include_unknown_demographics !== false, userLists, userInterests } } : {}),
  };
  return { kind: 'create', customerId: cid, plan, args: { ...base, ...plan } };
}
