/**
 * Zoma YouTube Ads, guarded writes. One tool, youtube_ads_write, behind ZOMA_YOUTUBE_ADS_ENABLED=true.
 *
 * YouTube ads are Demand Gen campaigns limited to YouTube placements. The Google Ads API cannot create or change classic
 * Video campaigns (https://developers.google.com/google-ads/api/docs/video/overview). Allowed:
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
 * Google Ads API v24. Field names come from the v24 RPC field pages where they were reachable and otherwise from Google's v26
 * Demand Gen guides (see the dev note); nothing has run against a live v24 account, so v24 differences are unverified.
 */
import { getJwtSecret } from '../config/jwt';
import { evaluateMetaSpendCeiling, type MetaSpendCeilingPolicy } from '../services/agentMode/metaSpendCeiling';
import { summarizeChannels, YOUTUBE_LIST_LIMIT, youtubeQueries } from '../services/youtubeAdsReadService';
import { googleAdsFailureReason } from '../services/googleAdsOAuthErrors';
import { formatMicros, refuseTotalBudget, spendCeilingRefusalMessage, totalBudgetEnableLine, totalBudgetMicros } from './googleToolkitWrites';
import { describeGoogleConstants } from './googleConstantNames';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { YOUTUBE_ADS_WRITE_TOOL } from './youtubeAdsToolkitManifest';
import { buildYouTubeCreateOperations, YOUTUBE_OPTED_OUT_AUTOMATIONS } from './youtubeAdsWriteOperations';
import { lastId, MAX_AD_GROUPS_CHECKED, youtubeWriteQueries } from './youtubeAdsWriteQueries';
import { readBackCreate } from './youtubeAdsWriteReadBack';
import {
  normalizeCurrency, validateYouTubeWriteShape, YOUTUBE_LOGO_MIN_PIXELS, YOUTUBE_LOGO_RECOMMENDED_PIXELS, YOUTUBE_LOGO_SQUARE_TOLERANCE,
  YOUTUBE_RECOMMENDED_TEXT_COUNT, youtubeLimitsForCurrency, type ValidatedYouTubeWrite, type YouTubeCreatePlan,
} from './youtubeAdsWriteValidation';
import { assertZomaWriteReady, ZomaNotReadyError } from './zomaOnboarding';
import {
  consumeToken, defaultConsumedTokenStore, isOutcomeUnknownFailure, type ConsumedTokens, previewFingerprint, previewResponse, previewTokenMatches,
  type WriteVerification,
} from './zomaWriteGuard';
import { trackingMessageForZoma, ZOMA_NO_TRACKING_OVERRIDE } from '../services/googleAdsTrackingPreflight';
import { zomaWriteKindFor } from '../services/zomaWriteKind';

// The pure parts live in youtubeAdsWriteValidation / Operations; the fixed queries and the read-back have their own modules.

/** The scoreboard's create | edit | pause | approve for a YouTube write (same field every provider records). */
export function youtubeWriteKind(args: Record<string, unknown>) {
  return zomaWriteKindFor(args.action, args, 'ENABLED');
}

// ── Dependencies ─────────────────────────────────────────────────────────────

interface YouTubeTrackingCheck { ok: boolean; message: string; warnings?: unknown[] }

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

/** Longest echo of free text (names, ad group names) in a preview or result. */
const TEXT_LINE_MAX = 400;
/** Longest echo of Google's error reason, and of a short reason quoted inside a longer message. */
const GOOGLE_REASON_MAX = 500;
const REASON_SNIPPET_MAX = 200;
/** Longest echo of a landing-page measurement message. */
const TRACKING_MESSAGE_MAX = 800;
/** One line of text, bounded: Google's free text and names never reach a result unchanged. */
const oneLine = (value: unknown, max = TEXT_LINE_MAX) => String(value ?? '').replace(/\s+/g, ' ').slice(0, max);
const DAY_NOTE = 'Google can spend up to twice the daily budget on a single day; across a month it averages out to the daily budget.';

/** A fixed query that must answer: a failed read is a refusal, never an empty answer. */
async function mustQuery(deps: YouTubeWriteDeps, userId: string, cid: string, gaql: string, what: string): Promise<any[]> {
  try {
    return await deps.query(userId, cid, gaql);
  } catch (error) {
    throw new MetaToolkitRefusal(`Could not read ${what} from Google Ads, so nothing was sent. Try again shortly.`, googleAdsFailureReason(error));
  }
}

/** Google's reason for a rejected request, in one line without request secrets. */
function googleReason(error: unknown): string {
  const body = (error as any)?.response?.data?.error;
  const details = Array.isArray(body?.details) ? body.details.flatMap((d: any) => (Array.isArray(d?.errors) ? d.errors.map((e: any) => e?.message).filter(Boolean) : [])) : [];
  return oneLine(details.length ? details.slice(0, 3).join('; ') : (error as any)?.message ?? error, GOOGLE_REASON_MAX);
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

type SpendLimits = ReturnType<typeof youtubeLimitsForCurrency>;
/** `spend` is the per-currency limits, computed once up front; only a pause has none (it never needs a currency). */
type Common = { userId: string; currency: string; deps: YouTubeWriteDeps; confirm: boolean; previewToken: unknown; spend?: SpendLimits };
const spendOf = (common: Common): SpendLimits => common.spend ?? youtubeLimitsForCurrency(common.currency);

/**
 * What Google Ads reports as the account currency must equal what Zoma holds: the per-currency limits are in that unit, and a
 * stored value that drifted (for example a default written at connect time) would apply the wrong limit. Returns the live code.
 */
async function confirmedCurrency(deps: YouTubeWriteDeps, userId: string, cid: string, stored: unknown): Promise<string> {
  const rows = await mustQuery(deps, userId, cid, youtubeQueries.customer(), 'the account currency');
  const live = normalizeCurrency(rows[0]?.customer?.currencyCode);
  if (!live) throw new MetaToolkitRefusal('Google Ads did not report the account currency, so budgets cannot be checked against a limit. Nothing was sent. Try again shortly.');
  const held = normalizeCurrency(stored);
  if (live !== held) {
    throw new MetaToolkitRefusal(
      `Zoma holds ${held || 'no currency'} for this account but Google Ads reports ${live}, so the budget limits could be in the wrong unit. `
      + 'Reconnect the Google Ads account so the two agree, then try again. Nothing was sent.',
    );
  }
  return live;
}

/**
 * Execute (or preview) one guarded YouTube ads write. `args.customer_id` must already be the resolved, ownership-checked
 * customer, and `currency` its account currency as Zoma holds it (undefined when it holds none: budgets are then refused).
 */
export async function executeYouTubeAdsWrite(userId: string, rawArgs: any, currency: unknown, deps: YouTubeWriteDeps = defaultYouTubeWriteDeps) {
  const { confirm, preview_token: previewToken, ...args } = rawArgs ?? {};
  const validated = validateYouTubeWriteShape(args, currency);
  try {
    await deps.assertReady(userId);
  } catch (error) {
    if (error instanceof ZomaNotReadyError) throw new MetaToolkitRefusal(error.message);
    throw error;
  }
  // Anything that can start or raise spend is checked against the currency limits. A pause needs no currency, but like every Zoma write
  // (Meta and Google pauses included) it still needs a connected account and a payment method on file: assertReady above is the shared check.
  const startsSpend = validated.kind !== 'status' || validated.status === 'ENABLED';
  let code = normalizeCurrency(currency);
  let spend: SpendLimits | undefined;
  if (startsSpend) {
    spend = youtubeLimitsForCurrency(currency); // refuses a missing or unlisted currency, no I/O
    if (validated.kind === 'create') budgetCeiling(spend.policy, validated.plan.dailyBudgetMicros, undefined, code); // before any Google call
    code = await confirmedCurrency(deps, userId, validated.customerId, currency);
  }
  const common: Common = { userId, currency: code, deps, confirm: confirm === true, previewToken, spend };
  if (validated.kind === 'create') return runCreate(validated, common);
  if (validated.kind === 'budget') return runBudgetUpdate(validated, common);
  return runStatusUpdate(validated, common);
}

/** Every ad group of a campaign, for a safety claim: more than the cap cannot be shown to hold, so it is refused (never silently cut). */
type AdGroupRow = { adGroup?: { name?: string; resourceName?: string; status?: string } };

async function readAllAdGroups(deps: YouTubeWriteDeps, userId: string, cid: string, campaignId: string): Promise<AdGroupRow[]> {
  const rows = await mustQuery(deps, userId, cid, youtubeWriteQueries.adGroupsOfCampaign(campaignId), 'the ad groups');
  if (rows.length > MAX_AD_GROUPS_CHECKED) {
    throw new MetaToolkitRefusal(`This campaign has more than ${MAX_AD_GROUPS_CHECKED} ad groups, more than Zoma can check against the YouTube-only rule, so it is refused. Check it in Google Ads. Nothing was sent.`);
  }
  return rows;
}

/** Why a campaign's ad groups are not shown to be limited to YouTube, or null when every one is. Unreadable counts as not YouTube only. */
function notYouTubeOnlyReason(groups: AdGroupRow[]): string | null {
  if (!groups.length) return 'no ad group channels could be read';
  const bad = groups.map((g) => ({ name: g.adGroup?.name, channels: summarizeChannels(g) })).filter((g) => !g.channels.youtube_only);
  if (!bad.length) return null;
  return `ad group(s) ${bad.map((g) => `"${oneLine(g.name)}" ${g.channels.mode === 'UNKNOWN' ? 'could not be read' : 'also serves beyond YouTube'}`).join(', ')}`;
}

/** Re-reads what an enable depends on. Returns why it no longer holds, or null. A read that fails counts as changed (fail closed). */
async function enableConditionsChanged(
  deps: YouTubeWriteDeps, userId: string, cid: string, campaignId: string,
  before: { groups: unknown; ads: unknown; budget: unknown; budgetName: string } | undefined,
): Promise<string | null> {
  if (!before) return 'The state this enable was checked against is not available.';
  try {
    const groups = await readAllAdGroups(deps, userId, cid, campaignId);
    const ads = await mustQuery(deps, userId, cid, youtubeQueries.ads(campaignId), 'the ads');
    // Google lets a campaign be moved to another budget: read which budget it uses now, not the one saved at preview.
    const campaignRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.campaign(cid, `customers/${cid}/campaigns/${campaignId}`), 'the campaign');
    if (campaignRows[0]?.campaign?.campaignBudget !== before.budgetName) return 'The campaign now uses a different budget than the one checked in the preview.';
    const budgetRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.budget(cid, before.budgetName), 'the campaign budget');
    const budget = budgetRows[0]?.campaignBudget;
    if (!budget) return 'The campaign budget could not be read again just before the change.';
    const channels = notYouTubeOnlyReason(groups);
    if (channels) return `The campaign is no longer limited to YouTube (${channels}).`;
    if (budget.explicitlyShared === true) return 'The campaign budget is now shared.';
    if ((totalBudgetMicros(budget) ?? Number(budget.amountMicros)) !== before.budget) return 'The campaign budget changed since the preview.';
    const sameGroups = JSON.stringify(groups.map((g) => [g.adGroup?.resourceName, g.adGroup?.status])) === JSON.stringify(before.groups);
    const sameAds = JSON.stringify(ads.map((a: any) => [a.adGroupAd?.resourceName, a.adGroupAd?.status])) === JSON.stringify(before.ads);
    return sameGroups && sameAds ? null : 'An ad group or ad changed status since the preview.';
  } catch (error) {
    if (error instanceof MetaToolkitRefusal) return error.message.replace(/ Nothing was sent\.$/, '');
    return 'The campaign could not be read again just before the change.';
  }
}

async function runCreate(v: Extract<ValidatedYouTubeWrite, { kind: 'create' }>, common: Common) {
  const { userId, currency, deps } = common;
  const { plan: p } = v;
  const cid = v.customerId;
  const { limits } = spendOf(common);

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
  if (Math.abs(w / h - 1) > YOUTUBE_LOGO_SQUARE_TOLERANCE || Math.min(w, h) < YOUTUBE_LOGO_MIN_PIXELS) {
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
  const askGoogle = (gaql: string) => deps.query(userId, cid, gaql);
  const [locations, languages] = await Promise.all([describeGoogleConstants('location', p.locationIds, askGoogle), describeGoogleConstants('language', p.languageIds, askGoogle)]);
  let tracking: YouTubeTrackingCheck | null = null;
  try {
    tracking = await deps.trackingPreview([p.finalUrl]);
  } catch {
    tracking = null;
  }

  const operations = buildYouTubeCreateOperations(plan);
  const cur = (micros: number) => `${formatMicros(micros, currency)} (= ${micros} micros)`;
  // Accepted, but Google's help asks for more: say so before the user approves.
  const thin = ([['headlines', p.headlines], ['long headlines', p.longHeadlines], ['descriptions', p.descriptions]] as const)
    .filter(([, list]) => list.length < YOUTUBE_RECOMMENDED_TEXT_COUNT).map(([name, list]) => `${list.length} ${name}`);
  const lines = [
    'PREVIEW — nothing has changed yet.',
    `Create the YouTube campaign "${p.name}": a Demand Gen campaign limited to YouTube. The budget, campaign, ad group and video ad are all created PAUSED in one request: either everything is created or nothing is.`,
    `Budget: ${cur(p.dailyBudgetMicros)} a day, its own budget (not shared). ${DAY_NOTE}`,
    `Bidding: ${p.bidding === 'MAXIMIZE_CLICKS' ? 'Maximize clicks' : (p.targetCpaMicros !== undefined ? `Target CPA of ${cur(p.targetCpaMicros)} (Google aims for conversions at about that cost each)` : 'Maximize conversions (no target CPA)')}.`,
    'Channels: YouTube in-stream, in-feed and Shorts only. Discover, Gmail, Display and Maps are switched off on the ad group.',
    `Locations: ${locations}. Languages: ${languages}.`,
    audienceLines.length ? `Audience: ${audienceLines.join('; ')}.` : 'Audience: none chosen beyond location and language.',
    "Targeting: Zoma sets only the locations, languages and audience above and leaves Google's other targeting options at their defaults.",
    `Videos (${plan.videos.length}): ${plan.videos.map((x) => `https://www.youtube.com/watch?v=${x.id}${x.asset ? ' (already in the account)' : ''}`).join(', ')}. `
      + "The user must have the rights to advertise them. Google's help says an unlisted video may not serve on YouTube, so public videos are the safe choice, "
      + 'and a video under 10 seconds will not serve in-stream.',
    `Ad: business name "${p.businessName}", logo ${p.logoAsset} (${w}x${h}), ${p.headlines.length} headline(s), ${p.longHeadlines.length} long headline(s), ${p.descriptions.length} description(s), landing page ${p.finalUrl}.`,
    `Headlines: ${p.headlines.map((x) => `"${x}"`).join(' | ')}`,
    `Long headlines: ${p.longHeadlines.map((x) => `"${x}"`).join(' | ')}`,
    `Descriptions: ${p.descriptions.map((x) => `"${x}"`).join(' | ')}`,
    ...(thin.length ? [
      `Note: Google recommends at least ${YOUTUBE_RECOMMENDED_TEXT_COUNT} unique headlines, long headlines and descriptions; this ad has ${thin.join(', ')}. `
      + 'It is accepted, but more text gives Google more to combine.',
    ] : []),
    ...(Math.min(w, h) < YOUTUBE_LOGO_RECOMMENDED_PIXELS ? [
      `Note: the logo is ${w}x${h}; Google's help asks for at least ${YOUTUBE_LOGO_RECOMMENDED_PIXELS}x${YOUTUBE_LOGO_RECOMMENDED_PIXELS}. `
      + 'It is accepted, but a larger one is safer.',
    ] : []),
    'Automatic enhancements: Zoma switches off Google making vertical or shorter versions of your videos and writing ad text from your landing page.',
    `EU political advertising: declared as ${p.euPolitical ? 'CONTAINS' : 'does NOT contain'} political advertising targeted at the European Union (the user's own declaration).`,
    tracking === null ? 'Landing page: the measurement check could not run now; it runs again, and blocks, before any enable.'
      : tracking.ok ? `Landing page: ${tracking.warnings?.length ? 'measurable (a tag container was found, but no Google Ads conversion tag was seen)' : 'conversion measurement detected'}.`
        : `WARNING — the landing page cannot be shown to measure conversions, and enabling this campaign will be blocked until it can: ${oneLine(trackingMessageForZoma(tracking.message), TRACKING_MESSAGE_MAX)}`,
    `Status: PAUSED everywhere. Going live is three separate previews and approvals (campaign, ad group, ad); it is not live until all three are enabled. Daily budget limit for ${currency}: ${limits.minDaily}-${limits.maxDaily}.`,
  ];

  return guarded({
    ...common,
    fingerprintArgs: v.args,
    // Only whether the landing page is shown to be unmeasurable binds the token; a check that timed out then passed is not a change.
    state: { videos: plan.videos, logo: { w, h }, audience: p.audience ?? null, automationOptOuts: YOUTUBE_OPTED_OUT_AUTOMATIONS, trackingBlocked: tracking !== null && tracking.ok === false },
    lines,
    validate: async () => {
      // The same request, validate only: Google's errors show before the user approves anything.
      try {
        await deps.mutate(userId, cid, operations, { validateOnly: true });
        return 'Google checked this exact request (validate only) and would accept it. Nothing was created.';
      } catch (error) {
        throw new MetaToolkitRefusal(outcomeUnknownError(error)
          ? 'Google Ads could not check this request just now (no definite answer), so no preview is offered. Nothing was created. Try again shortly.'
          : `Google Ads rejected this request when checking it: ${googleReason(error)}. Nothing was created. Fix this and run the preview again.`, googleAdsFailureReason(error));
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
            message: `UNCONFIRMED: the create request failed without a definite answer from Google Ads (${oneLine(googleReason(error), REASON_SNIPPET_MAX)}), `
              + `so the campaign "${p.name}" may or may not exist${found?.length ? ' (a campaign with that name now exists: check it)' : ''}. `
              + 'It is one atomic request, so there is nothing half created. Do not retry blindly: list the YouTube campaigns first.',
            ...googleAdsFailureReason(error),
          };
        }
        return failed(`Google Ads rejected the create request, so nothing was created: ${googleReason(error)}`, googleAdsFailureReason(error));
      }
      const results = Array.isArray(response?.mutateOperationResponses) ? response.mutateOperationResponses : [];
      const pick = (key: string): string | undefined => results.map((r: any) => r?.[key]?.resourceName).find(Boolean);
      const ids = { campaign: pick('campaignResult'), adGroup: pick('adGroupResult'), ad: pick('adGroupAdResult'), audience: pick('audienceResult') };
      if (!ids.campaign) {
        const found = await deps.query(userId, cid, youtubeWriteQueries.campaignByName(p.name)).catch(() => null);
        return {
          success: false, verification: 'UNCONFIRMED' as WriteVerification, id: found?.[0]?.campaign?.id ? `customers/${cid}/campaigns/${found[0].campaign.id}` : null,
          message: 'UNCONFIRMED: Google accepted the create request but did not return the campaign id. Do not report it as done and do not retry: list the YouTube campaigns to find it.',
        };
      }
      const rb = await readBackCreate((gaql) => deps.query(userId, cid, gaql), cid, ids as { campaign: string; adGroup?: string; ad?: string; audience?: string }, p);
      const base = { success: rb.verification === 'CONFIRMED', verification: rb.verification, id: ids.campaign, campaign_id: lastId(ids.campaign), ad_group: ids.adGroup ?? null, ad: ids.ad ?? null, status: rb.campaignStatus ?? null, not_read_back: rb.unverified };
      if (rb.verification === 'CONFIRMED') {
        const verified = `campaign type, budget, bidding${p.targetCpaMicros !== undefined ? ' and target CPA' : ''}, EU declaration, YouTube-only channels, `
          + 'locations, languages, videos, ad text (business name, headlines, long headlines, descriptions), automatic video and text generation switched off, landing page and PAUSED statuses';
        return {
          ...base,
          message: `CAMPAIGN CREATE confirmed by read-back: ${ids.campaign}. Read back and matching what was approved: ${verified}`
            + `${rb.audienceAttached ? ' and that the audience created for it is attached' : ''}. Not read back, so not confirmed: ${rb.unverified.join('; ')}. `
            + 'Nothing is live: enable the campaign, the ad group and the ad (one preview and approval each) to start delivery.',
        };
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

async function runBudgetUpdate(v: Extract<ValidatedYouTubeWrite, { kind: 'budget' }>, common: Common) {
  const { userId, currency, deps } = common;
  const cid = v.customerId;
  const { policy } = spendOf(common);
  const budgetRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.budget(cid, v.resourceName), 'the budget');
  const prior = budgetRows[0]?.campaignBudget;
  if (!prior) throw new MetaToolkitRefusal(`Budget ${v.resourceName} was not found in this Google Ads account. Nothing was sent.`);
  if (prior.explicitlyShared === true) throw new MetaToolkitRefusal('That is a shared budget; YouTube ads use their own budget. Change it in Google Ads. Nothing was sent.');
  refuseTotalBudget(totalBudgetMicros(prior), oneLine(prior.name ?? v.resourceName), currency);
  const attached = await mustQuery(deps, userId, cid, youtubeWriteQueries.budgetCampaigns(cid, v.resourceName), 'the campaigns using this budget');
  const campaigns = attached.map((r: any) => r?.campaign).filter(Boolean);
  if (!campaigns.length || campaigns.some((c: any) => c.advertisingChannelType !== 'DEMAND_GEN')) {
    throw new MetaToolkitRefusal('This budget is not used only by Demand Gen (YouTube) campaigns, so it cannot be changed here. Use google_ads_write for Search and Performance Max budgets. Nothing was sent.');
  }
  const priorMicros = Number(prior.amountMicros);
  if (v.amountMicros === priorMicros) {
    throw new MetaToolkitRefusal(`The budget is already ${formatMicros(priorMicros, currency)} a day, so there is nothing to change. Nothing was sent.`);
  }
  budgetCeiling(policy, v.amountMicros, priorMicros, currency);
  // The same rule as enabling: spend on a campaign that also serves on Discover, Gmail or Display is not changed here, up or down.
  for (const c of campaigns) {
    const reason = notYouTubeOnlyReason(await readAllAdGroups(deps, userId, cid, String(c.id)));
    if (reason) {
      throw new MetaToolkitRefusal(`Campaign "${oneLine(c.name)}" is not limited to YouTube (${reason}), so Zoma will not change its budget: it is labelled MULTI_CHANNEL. Change it in Google Ads. Nothing was sent.`);
    }
  }
  const live = campaigns.filter((c: any) => c.status === 'ENABLED');
  const lines = [
    'PREVIEW — nothing has changed yet.',
    `Change the daily budget of "${oneLine(prior.name)}": ${formatMicros(priorMicros, currency)} → ${formatMicros(v.amountMicros, currency)} (= ${v.amountMicros} micros).`,
    `Used by: ${campaigns.map((c: any) => `"${oneLine(c.name)}" (${c.status})`).join(', ')}.`,
    'Channels checked now from Google: every ad group is limited to YouTube in-stream, in-feed and Shorts.',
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

/** What a confirmed ENABLE adds to its message: whether the campaign can deliver yet. */
// Only the status of the changed object is read back. The rest of the chain is what was checked just before the change, not re-read after it.
const liveNote = (stillPaused: boolean | undefined) => (stillPaused
  ? ' It is NOT live yet: enable the rest (the campaign, an ad group and an ad in it all need to be ENABLED) before saying it is running.'
  : ' As checked just before this change (not re-read after it), the campaign, an ad group and an ad in it are all enabled: it can start delivering.');

/** One update operation. Returns a result when it did not complete (unknown outcome or rejection), otherwise null. */
async function dispatchUpdate(deps: YouTubeWriteDeps, userId: string, cid: string, operation: any, what: string): Promise<any | null> {
  try {
    await deps.mutate(userId, cid, [operation], { validateOnly: false });
    return null;
  } catch (error) {
    if (outcomeUnknownError(error)) {
      return {
        success: false, verification: 'UNCONFIRMED' as WriteVerification,
        message: `UNCONFIRMED: the ${what} failed without a definite answer from Google Ads (${oneLine(googleReason(error), REASON_SNIPPET_MAX)}), `
          + 'so it may or may not have been applied. Do not retry blindly: read the current state first.',
        ...googleAdsFailureReason(error),
      };
    }
    return failed(`Google Ads rejected the ${what}: ${googleReason(error)}`, googleAdsFailureReason(error));
  }
}

async function runStatusUpdate(v: Extract<ValidatedYouTubeWrite, { kind: 'status' }>, common: Common) {
  const { userId, currency, deps } = common;
  const cid = v.customerId;
  const query = v.entity === 'CAMPAIGN' ? youtubeWriteQueries.campaign(cid, v.resourceName)
    : v.entity === 'AD_GROUP' ? youtubeWriteQueries.adGroup(cid, v.resourceName) : youtubeWriteQueries.ad(cid, v.resourceName);
  const rows = await mustQuery(deps, userId, cid, query, `the ${v.entity === 'AD_GROUP' ? 'ad group' : v.entity.toLowerCase()}`);
  const row = rows[0];
  const campaign = row?.campaign;
  const target = v.entity === 'CAMPAIGN' ? campaign : v.entity === 'AD_GROUP' ? row?.adGroup : row?.adGroupAd;
  if (!target || !campaign) throw new MetaToolkitRefusal(`${v.resourceName} was not found in this Google Ads account. Nothing was sent.`);
  if (campaign.advertisingChannelType === 'VIDEO') {
    throw new MetaToolkitRefusal('This is a classic Video campaign. The Google Ads API cannot change those, so Zoma can only read and report them. Pause it with google_ads_write (CAMPAIGN UPDATE, status PAUSED) or change it in Google Ads. Nothing was sent.');
  }
  if (campaign.advertisingChannelType !== 'DEMAND_GEN') {
    throw new MetaToolkitRefusal(`This belongs to a ${campaign.advertisingChannelType ?? 'non-Demand Gen'} campaign. youtube_ads_write changes Demand Gen (YouTube) campaigns only; use google_ads_write for this one. Nothing was sent.`);
  }
  const noun = v.entity === 'AD_GROUP' ? 'ad group' : v.entity.toLowerCase();
  if ([target.status, campaign.status, row?.adGroup?.status].includes('REMOVED')) {
    throw new MetaToolkitRefusal(`This ${noun} (or the campaign or ad group it belongs to) is removed in Google Ads and cannot be changed. Nothing was sent.`);
  }
  if (target.status === v.status) throw new MetaToolkitRefusal(`This ${noun} is already ${v.status}, so there is nothing to change. Nothing was sent.`);
  const label = `${noun} "${oneLine(target.name ?? campaign.name ?? v.resourceName)}"`;
  const lines: string[] = ['PREVIEW — nothing has changed yet.', `${label}: ${target.status} → ${v.status}. It belongs to the YouTube campaign "${oneLine(campaign.name)}".`];
  let state: Record<string, unknown> = { target: { status: target.status }, campaign: { status: campaign.status } };
  let delivery: { campaign_enabled: boolean; ad_groups_enabled: number; ads_enabled: number; ads_in_enabled_ad_groups: number } | undefined;
  /** What the enable preview saw (statuses, budget); compared again right before the change is sent. */
  let enableFacts: { groups: unknown; ads: unknown; budget: unknown; budgetName: string } | undefined;
  const campaignId = String(campaign.id);

  if (v.status === 'ENABLED') {
    const { policy } = spendOf(common);
    const groups = await readAllAdGroups(deps, userId, cid, campaignId);
    const ads = await mustQuery(deps, userId, cid, youtubeQueries.ads(campaignId), 'the ads');
    if (ads.length >= YOUTUBE_LIST_LIMIT) {
      throw new MetaToolkitRefusal(`This campaign has ${YOUTUBE_LIST_LIMIT} or more ads, more than Zoma can read in full to check it is ready, so enabling is refused. Check it in Google Ads. Nothing was sent.`);
    }
    // Not limited to YouTube any more (or never was): enabling would spend beyond what was promised.
    const notYoutube = notYouTubeOnlyReason(groups);
    if (notYoutube) {
      throw new MetaToolkitRefusal(
        `Campaign "${oneLine(campaign.name)}" is not limited to YouTube (${notYoutube}), so Zoma will not enable it: it is labelled MULTI_CHANNEL. `
        + 'It can still be paused here; change the channels in Google Ads. Nothing was sent.',
      );
    }
    // What would be enabled after this change; an ad counts only when the ad group it sits in is enabled too.
    const afterStatus = (current: string | undefined, isTarget: boolean) => (isTarget ? v.status : current);
    const groupStatus = new Map<string, string | undefined>(groups.map((g) => [lastId(String(g.adGroup?.resourceName ?? '')), afterStatus(g.adGroup?.status, v.entity === 'AD_GROUP' && g.adGroup?.resourceName === v.resourceName)]));
    const adStatus = (a: any) => afterStatus(a.adGroupAd?.status, v.entity === 'AD' && a.adGroupAd?.resourceName === v.resourceName);
    const campaignOn = afterStatus(campaign.status, v.entity === 'CAMPAIGN') === 'ENABLED';
    const groupsOn = [...groupStatus.values()].filter((s) => s === 'ENABLED').length;
    const adsOn = ads.filter((a: any) => adStatus(a) === 'ENABLED').length;
    const adsLive = ads.filter((a: any) => adStatus(a) === 'ENABLED' && groupStatus.get(String(a.adGroup?.id ?? '')) === 'ENABLED').length;
    delivery = { campaign_enabled: campaignOn, ad_groups_enabled: groupsOn, ads_enabled: adsOn, ads_in_enabled_ad_groups: adsLive };
    const paused = [!campaignOn && 'the campaign', groupsOn === 0 && 'every ad group', adsOn === 0 && 'every ad', groupsOn > 0 && adsOn > 0 && adsLive === 0 && 'an ad inside an enabled ad group'].filter(Boolean);
    lines.push(paused.length
      ? `Still PAUSED after this: ${paused.join(', ')}. This alone does not start delivery, and it is NOT live until the campaign, an ad group and an ad in it are all ENABLED.`
      : 'With this, the campaign, an ad group and an ad in it are all ENABLED: it can start delivery and spending as soon as Google applies it.');
    lines.push('Channels checked now from Google: every ad group is limited to YouTube in-stream, in-feed and Shorts.');
    const budgetRows = await mustQuery(deps, userId, cid, youtubeWriteQueries.budget(cid, campaign.campaignBudget), 'the campaign budget');
    const budget = budgetRows[0]?.campaignBudget;
    // Fail closed: a limit that cannot see the budget never allows enabling.
    if (!budget) throw new MetaToolkitRefusal('The campaign budget could not be read, so enabling is refused. Nothing was sent.');
    if (budget.explicitlyShared === true) throw new MetaToolkitRefusal('This campaign uses a shared budget, which YouTube ads do not use. Change it in Google Ads. Nothing was sent.');
    const totalMicros = totalBudgetMicros(budget);
    const budgetMicros = totalMicros ?? Number(budget.amountMicros);
    const budgetLine = totalMicros !== undefined
      ? totalBudgetEnableLine(totalMicros, oneLine(budget.name ?? campaign.campaignBudget), policy, currency)
      : `Budget: ${formatMicros(budgetMicros, currency)} a day. ${DAY_NOTE}`;
    budgetCeiling(policy, budgetMicros, undefined, currency, 'Enabling this would start spend at the campaign budget. ');
    lines.push(budgetLine);
    // Landing page measurement: blocks here (no override for external callers) and again, persisted, when applied.
    const urls = [...new Set(ads.flatMap((a: any) => (Array.isArray(a.adGroupAd?.ad?.finalUrls) ? a.adGroupAd.ad.finalUrls : [])))] as string[];
    let measured: YouTubeTrackingCheck | null = null;
    if (urls.length) {
      try {
        measured = await deps.trackingPreview(urls);
      } catch {
        measured = null;
      }
      if (measured && !measured.ok) throw new MetaToolkitRefusal(`Blocked: the landing page cannot be shown to measure conversions. ${oneLine(trackingMessageForZoma(measured.message), TRACKING_MESSAGE_MAX)} ${ZOMA_NO_TRACKING_OVERRIDE} Nothing was sent.`);
      lines.push(measured?.ok ? 'Landing page: conversion measurement detected.' : 'Landing page: the measurement check could not run just now; it runs again before this is applied and blocks if it fails.');
    }
    state = { ...state, groups: groups.map((g) => [g.adGroup?.resourceName, g.adGroup?.status]), ads: ads.map((a: any) => [a.adGroupAd?.resourceName, a.adGroupAd?.status]), budget: budgetMicros };
    enableFacts = { groups: state.groups, ads: state.ads, budget: state.budget, budgetName: String(campaign.campaignBudget) };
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
          return failed(
            `${oneLine(trackingMessageForZoma(gate.blockResult?.error ?? 'Blocked: the landing page cannot be shown to measure conversions.'), TRACKING_MESSAGE_MAX)} ${ZOMA_NO_TRACKING_OVERRIDE}`,
            { blocked: true, reason: gate.blockResult?.reason ?? 'tracking_preflight', note: 'Nothing was changed.' },
          );
        }
        // The tracking check can take a while: read the budget, channels and statuses again immediately before sending. Google offers no
        // write-time precondition on a status change, so this narrows the window between the checks and the change; it does not close it.
        const changed = await enableConditionsChanged(deps, userId, cid, campaignId, enableFacts);
        if (changed) return failed(`${changed} Nothing was changed. Run the preview again.`, { note: 'Nothing was changed.' });
      }
      const outcome = await dispatchUpdate(deps, userId, cid, operation, `${noun} status change`);
      if (outcome) return { ...outcome, id: v.resourceName };
      const back = await deps.query(userId, cid, query).catch(() => null);
      const got = v.entity === 'CAMPAIGN' ? back?.[0]?.campaign?.status : v.entity === 'AD_GROUP' ? back?.[0]?.adGroup?.status : back?.[0]?.adGroupAd?.status;
      const verification: WriteVerification = got === undefined ? 'UNCONFIRMED' : got === v.status ? 'CONFIRMED' : 'MISMATCH';
      const stillPaused = v.status === 'ENABLED' && delivery && !(delivery.campaign_enabled && delivery.ads_in_enabled_ad_groups > 0);
      return {
        success: verification === 'CONFIRMED', verification, id: v.resourceName, status: got ?? null,
        ...(delivery ? { delivery, delivery_checked: 'just before the change; only the status of this object is read back after it' } : {}),
        message: verification === 'CONFIRMED'
          ? `${v.entity} UPDATE confirmed by read-back: ${noun} is ${got}.${v.status === 'ENABLED' ? liveNote(stillPaused) : ''}`
          : verification === 'MISMATCH' ? `Google accepted the change, but the ${noun} reads back as ${got}. Review it before doing anything else.`
            : `UNCONFIRMED: Google accepted the change, but the read-back failed. Check the ${noun} before retrying.`,
      };
    },
  });
}
