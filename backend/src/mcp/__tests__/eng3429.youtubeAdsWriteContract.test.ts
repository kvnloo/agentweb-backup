/**
 * ENG-3429 (ENG-2912.bc) — contract tests for the pure halves of youtube_ads_write: shape validation, the create
 * request, and the create read-back.
 *
 * The flow through executeYouTubeAdsWrite (preview token, confirm, single use, stale previews, enabling, budgets) is
 * covered in __tests__/zomaYouTubeAdsWrite.test.ts against a simulated Google account. This file calls the three pure
 * modules directly, so each rule is pinned at the function that owns it rather than through the whole flow:
 *   - validateYouTubeWriteShape: one refusal per broken field, always a MetaToolkitRefusal, before any I/O;
 *   - buildYouTubeCreateOperations: every status in the request is PAUSED, whatever the plan;
 *   - readBackCreate: CONFIRMED only when every part was read and matches; a part that cannot be read is UNCONFIRMED
 *     and a part that differs is MISMATCH, which outranks UNCONFIRMED.
 * Offline: the only dependency is an injected query function; nothing reaches Google, AWS or the network.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the rows mimic Google's untyped GAQL responses and mutate operations */
import { MetaToolkitRefusal } from '../metaToolkitErrors';
import { buildYouTubeCreateOperations, YOUTUBE_OPTED_OUT_AUTOMATIONS } from '../youtubeAdsWriteOperations';
import { readBackCreate } from '../youtubeAdsWriteReadBack';
import { CRITERIA_READ_LIMIT } from '../youtubeAdsWriteQueries';
import {
  normalizeCurrency,
  validateYouTubeWriteShape,
  YOUTUBE_CURRENCY_LIMITS,
  YOUTUBE_WRITE_ENTITIES,
  youtubeLimitsForCurrency,
  type ValidatedYouTubeWrite,
  type YouTubeCreatePlan,
} from '../youtubeAdsWriteValidation';

const CID = '1234567890';
const VIDEO = 'dQw4w9WgXcQ';
const VIDEO_2 = 'aaaaaaaaaaa';

const createArgs = (over: Record<string, unknown> = {}) => ({
  customer_id: CID,
  entity_type: 'CAMPAIGN',
  action: 'CREATE',
  name: 'Launch',
  amount: 25,
  bidding_strategy: 'MAXIMIZE_CLICKS',
  contains_eu_political_advertising: false,
  location_target_ids: [2840],
  language_ids: [1000],
  final_url: 'https://example.com/',
  business_name: 'Acme',
  logo_asset_resource_name: `customers/${CID}/assets/7`,
  video_ids: [VIDEO],
  headlines: ['H1'],
  long_headlines: ['L1'],
  descriptions: ['D1'],
  ...over,
});
const statusArgs = (over: Record<string, unknown> = {}) => ({
  customer_id: CID, entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: `customers/${CID}/campaigns/22`, status: 'PAUSED', ...over,
});
const budgetArgs = (over: Record<string, unknown> = {}) => ({
  customer_id: CID, entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: `customers/${CID}/campaignBudgets/11`, amount: 30, ...over,
});

/** The refusal a call makes: fails the test when it does not refuse, or refuses with anything but a MetaToolkitRefusal. */
function refusal(args: unknown, ...rest: [currency?: unknown]): string {
  // An explicit undefined is a real case (no currency on file), so it must not fall back to the default.
  const currency = rest.length ? rest[0] : 'USD';
  try {
    validateYouTubeWriteShape(args, currency);
  } catch (error) {
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    return (error as Error).message;
  }
  throw new Error('expected a refusal, but the arguments were accepted');
}
type CreateWrite = Extract<ValidatedYouTubeWrite, { kind: 'create' }>;
const validCreate = (over: Record<string, unknown> = {}, currency: unknown = 'USD') => validateYouTubeWriteShape(createArgs(over), currency) as CreateWrite;

describe('validateYouTubeWriteShape: the accepted shapes', () => {
  it('a create returns the plan in micros, trimmed, with nothing added that was not asked for', () => {
    const v = validCreate({ name: '  Launch  ', business_name: ' Acme ', headlines: [' H1 '], video_ids: [`https://youtu.be/${VIDEO}`] });
    expect(v.kind).toBe('create');
    expect(v.plan).toEqual({
      customerId: CID, name: 'Launch', dailyBudgetMicros: 25_000_000, bidding: 'MAXIMIZE_CLICKS', euPolitical: false, locationIds: [2840], languageIds: [1000],
      finalUrl: 'https://example.com/', businessName: 'Acme', logoAsset: `customers/${CID}/assets/7`, videoIds: [VIDEO], headlines: ['H1'], longHeadlines: ['L1'], descriptions: ['D1'],
    });
    expect(v.plan).not.toHaveProperty('audience');
    expect(v.plan).not.toHaveProperty('targetCpaMicros');
  });

  it('a status change needs no currency: a pause is accepted on an account with none on file', () => {
    for (const currency of [undefined, '', 'KWD']) {
      expect(validateYouTubeWriteShape(statusArgs(), currency)).toMatchObject({ kind: 'status', entity: 'CAMPAIGN', status: 'PAUSED', resourceName: `customers/${CID}/campaigns/22` });
    }
    expect(validateYouTubeWriteShape(statusArgs({ entity_type: 'AD', campaign_resource_name: undefined, ad_resource_name: `customers/${CID}/adGroupAds/33~44`, status: 'ENABLED' }), 'USD'))
      .toMatchObject({ kind: 'status', entity: 'AD', status: 'ENABLED' });
  });

  it('a budget change returns the amount in micros of the account currency', () => {
    expect(validateYouTubeWriteShape(budgetArgs(), ' usd ')).toMatchObject({ kind: 'budget', amountMicros: 30_000_000, args: { amount_micros: 30_000_000 } });
    expect(validateYouTubeWriteShape(budgetArgs({ amount: 700 }), 'JPY')).toMatchObject({ kind: 'budget', amountMicros: 700_000_000 });
  });

  it('the surface is campaign create plus status and budget updates, and nothing else', () => {
    expect(YOUTUBE_WRITE_ENTITIES).toEqual({ CAMPAIGN: ['CREATE', 'UPDATE'], AD_GROUP: ['UPDATE'], AD: ['UPDATE'], BUDGET: ['UPDATE'] });
  });
});

describe('validateYouTubeWriteShape: every refusal is a MetaToolkitRefusal that names the field', () => {
  it.each([
    ['no arguments', undefined],
    ['null', null],
    ['customer_id missing', createArgs({ customer_id: undefined })],
    ['customer_id with dashes', createArgs({ customer_id: '123-456-7890' })],
    ['customer_id as a number', createArgs({ customer_id: 1234567890 })],
  ])('%s → customer_id must be numeric', (_name, args) => {
    expect(refusal(args)).toMatch(/customer_id must be the numeric Google Ads customer id/);
  });

  it.each([
    ['CAMPAIGN', 'REMOVE'],
    ['AD', 'CREATE'],
    ['AD_GROUP', 'CREATE'],
    ['BUDGET', 'CREATE'],
    ['KEYWORD', 'UPDATE'],
    ['campaign', 'create'],
    ['', ''],
  ])('%s %s is outside the surface', (entity_type, action) => {
    expect(refusal(createArgs({ entity_type, action }))).toMatch(/is not part of the YouTube Ads surface/);
  });

  it('a create cannot carry a status: there is no way to ask for a campaign that starts ENABLED', () => {
    expect(refusal(createArgs({ status: 'ENABLED' }))).toMatch(/Not allowed: status\./);
    expect(refusal(createArgs({ status: 'PAUSED' }))).toMatch(/Not allowed: status\./);
  });

  it('an argument of another operation, or money in micros, is refused by name', () => {
    expect(refusal(statusArgs({ amount: 25 }))).toMatch(/CAMPAIGN UPDATE via YouTube Ads accepts only: campaign_resource_name, status\. Not allowed: amount\./);
    expect(refusal(budgetArgs({ status: 'ENABLED' }))).toMatch(/Not allowed: status\./);
    expect(refusal(createArgs({ amount: undefined, amount_micros: 25_000_000 }))).toMatch(/major units of the account currency.*not micros/);
    expect(refusal(createArgs({ client_id: 'x' }))).toMatch(/Not allowed: client_id\./);
  });

  it.each([
    ['REMOVED'], ['enabled'], ['UNKNOWN'], [''], [undefined], [true],
  ])('status %p is refused: only ENABLED or PAUSED', (status) => {
    expect(refusal(statusArgs({ status }))).toBe('status must be ENABLED or PAUSED.');
  });

  it.each([
    ['another customer', { campaign_resource_name: 'customers/999/campaigns/22' }, /campaign_resource_name must be customers\/1234567890\/campaigns\/<id>/],
    ['a trailing newline', { campaign_resource_name: `customers/${CID}/campaigns/22\n` }, /campaign_resource_name must be/],
    ['missing', { campaign_resource_name: undefined }, /campaign_resource_name must be/],
    ['an ad name without the composite id', { entity_type: 'AD', campaign_resource_name: undefined, ad_resource_name: `customers/${CID}/adGroupAds/33` }, /ad_resource_name must be/],
    ['an ad group given a campaign name', { entity_type: 'AD_GROUP', campaign_resource_name: undefined, ad_group_resource_name: `customers/${CID}/campaigns/22` }, /ad_group_resource_name must be/],
  ])('a status change on %s is refused', (_name, over, message) => {
    expect(refusal(statusArgs(over))).toMatch(message);
  });

  it.each([
    ['missing', undefined, /amount is the daily budget in major units/],
    ['a string', '25', /amount is the daily budget in major units/],
    ['NaN', Number.NaN, /amount must be a non-negative number/],
    ['Infinity', Number.POSITIVE_INFINITY, /amount must be a non-negative number/],
    ['negative', -5, /amount must be a non-negative number/],
    ['zero', 0, /below the minimum daily budget for YouTube ads \(5 USD a day\)/],
    ['just under the minimum', 4.99, /below the minimum daily budget for YouTube ads \(5 USD a day\)/],
    ['more decimals than the currency has', 25.001, /has more decimals than USD allows/],
    ['too large to send exactly', 1e16, /too large/],
  ])('create and budget change: amount %s is refused', (_name, amount, message) => {
    expect(refusal(createArgs({ amount }))).toMatch(message);
    expect(refusal(budgetArgs({ amount }))).toMatch(message);
  });

  it('the minimum itself is accepted, in each currency own unit', () => {
    for (const [code, limits] of Object.entries(YOUTUBE_CURRENCY_LIMITS)) {
      expect(validCreate({ amount: limits.minDaily }, code).plan.dailyBudgetMicros).toBe(limits.minDaily * 1_000_000);
    }
    expect(refusal(createArgs({ amount: 100 }), 'JPY')).toMatch(/below the minimum daily budget for YouTube ads \(700 JPY a day\)/);
    expect(refusal(budgetArgs({ amount: 7.5 }), 'JPY')).toMatch(/more decimals than JPY allows/);
  });

  it.each([
    [undefined, /no currency on file.*Nothing was sent/],
    ['', /no currency on file/],
    ['   ', /no currency on file/],
    [840, /no currency on file/],
    ['KWD', /not available in KWD yet \(supported: USD, EUR, GBP, AUD, CAD, INR, JPY\)\. Nothing was sent/],
    ['US', /not available in US yet/],
  ])('create and budget change with currency %p are refused before the amount is read', (currency, message) => {
    expect(refusal(createArgs(), currency)).toMatch(message);
    expect(refusal(budgetArgs(), currency)).toMatch(message);
  });

  const createRefusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ['name missing', { name: undefined }, /name must be 1-100 characters/],
    ['name blank', { name: '   ' }, /name must be 1-100 characters/],
    ['name over 100 characters', { name: 'n'.repeat(101) }, /name must be 1-100 characters/],
    ['name with a control character', { name: 'Launch\nDROP' }, /name must be 1-100 characters/],
    ['bidding_strategy missing', { bidding_strategy: undefined }, /bidding_strategy must be MAXIMIZE_CLICKS or MAXIMIZE_CONVERSIONS/],
    ['bidding_strategy unknown', { bidding_strategy: 'TARGET_ROAS' }, /bidding_strategy must be/],
    ['target_cpa with Maximize clicks', { target_cpa: 10 }, /target_cpa goes with bidding_strategy MAXIMIZE_CONVERSIONS only/],
    ['target_cpa zero', { bidding_strategy: 'MAXIMIZE_CONVERSIONS', target_cpa: 0 }, /target_cpa must be a number greater than 0/],
    ['target_cpa as text', { bidding_strategy: 'MAXIMIZE_CONVERSIONS', target_cpa: '10' }, /target_cpa must be a number greater than 0/],
    ['EU declaration missing', { contains_eu_political_advertising: undefined }, /contains_eu_political_advertising is required.*never assumed/],
    ['EU declaration as text', { contains_eu_political_advertising: 'false' }, /contains_eu_political_advertising is required/],
    ['no locations (worldwide)', { location_target_ids: [] }, /location_target_ids must be 1-50 different positive Google ids.*worldwide campaign is not offered/],
    ['locations missing', { location_target_ids: undefined }, /location_target_ids must be/],
    ['a location twice', { location_target_ids: [2840, 2840] }, /location_target_ids must be/],
    ['a fractional location id', { location_target_ids: [2840.5] }, /location_target_ids must be/],
    ['a location id as text', { location_target_ids: ['2840'] }, /location_target_ids must be/],
    ['51 locations', { location_target_ids: Array.from({ length: 51 }, (_, i) => i + 1) }, /location_target_ids must be 1-50/],
    ['no languages', { language_ids: [] }, /language_ids must be 1-10 different positive Google ids\./],
    ['a negative language id', { language_ids: [-1] }, /language_ids must be/],
    ['final_url missing', { final_url: undefined }, /final_url must be an https URL/],
    ['final_url over http', { final_url: 'http://example.com/' }, /final_url must be an https URL/],
    ['final_url with credentials', { final_url: 'https://user:pw@example.com/' }, /final_url must be an https URL/],
    ['final_url not a URL', { final_url: 'example dot com' }, /final_url must be an https URL/],
    ['business_name missing', { business_name: undefined }, /business_name must be 1-25 characters/],
    ['business_name over 25 characters', { business_name: 'b'.repeat(26) }, /business_name must be 1-25 characters/],
    ['logo missing', { logo_asset_resource_name: undefined }, /logo_asset_resource_name must be customers\/1234567890\/assets\/<id>/],
    ['logo of another customer', { logo_asset_resource_name: 'customers/999/assets/7' }, /logo_asset_resource_name must be/],
    ['no videos', { video_ids: [] }, /video_ids must be 1-5 YouTube video ids or links/],
    ['six videos', { video_ids: ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => c.repeat(11)) }, /video_ids must be 1-5/],
    ['a video that is not a YouTube id', { video_ids: ['https://vimeo.com/123'] }, /"https:\/\/vimeo\.com\/123" is not a YouTube video id/],
    ['the same video as an id and as a link', { video_ids: [VIDEO, `https://www.youtube.com/watch?v=${VIDEO}`] }, /video_ids contains the same video twice/],
    ['headlines missing', { headlines: undefined }, /headlines must be 1-5 non-empty strings/],
    ['a blank headline', { headlines: ['H1', '  '] }, /headlines must be 1-5 non-empty strings/],
    ['six headlines', { headlines: ['1', '2', '3', '4', '5', '6'] }, /headlines must be 1-5/],
    ['a headline over 40 characters', { headlines: ['h'.repeat(41)] }, /headlines must be at most 40 characters each\. Too long: "h{41}" \(41\)/],
    ['the same headline in another case', { headlines: ['Buy now', ' buy NOW '] }, /headlines contains a duplicate/],
    ['a long headline over 90 characters', { long_headlines: ['l'.repeat(91)] }, /long_headlines must be at most 90 characters each/],
    ['a description over 90 characters', { descriptions: ['d'.repeat(91)] }, /descriptions must be at most 90 characters each/],
    ['an age that is not a Google bracket', { age_ranges: [{ min_age: 21 }] }, /min_age must be one of 18, 25, 35, 45, 55, 65/],
    ['a max_age at or below min_age', { age_ranges: [{ min_age: 35, max_age: 34 }] }, /max_age must be one of 24, 34, 44, 54, 64 and above min_age/],
    ['an age range with another key', { age_ranges: [{ min_age: 18, label: 'x' }] }, /Each age range is \{min_age, max_age\?\} only/],
    ['the same min_age twice', { age_ranges: [{ min_age: 18, max_age: 24 }, { min_age: 18, max_age: 34 }] }, /age_ranges has the same min_age twice/],
    ['an empty age_ranges', { age_ranges: [] }, /age_ranges must be 1-6 items/],
    ['a gender outside MALE and FEMALE', { genders: ['MALE', 'UNDETERMINED'] }, /genders must be MALE and\/or FEMALE/],
    ['a gender twice', { genders: ['MALE', 'MALE'] }, /genders must be MALE and\/or FEMALE/],
    ['include_unknown_demographics as text', { genders: ['MALE'], include_unknown_demographics: 'yes' }, /include_unknown_demographics must be true or false/],
    ['a user list of another customer', { user_list_resource_names: ['customers/999/userLists/1'] }, /user_list_resource_names must be 1-10 customers\/1234567890\/userLists\/<id> resource names/],
    ['an interest given as a user list name', { user_interest_resource_names: [`customers/${CID}/userLists/1`] }, /user_interest_resource_names must be/],
    ['eleven user lists', { user_list_resource_names: Array.from({ length: 11 }, (_, i) => `customers/${CID}/userLists/${i + 1}`) }, /user_list_resource_names must be 1-10/],
  ];
  it.each(createRefusals)('create with %s is refused', (_name, over, message) => {
    expect(refusal(createArgs(over))).toMatch(message);
  });

  it('validation is pure: the same arguments give the same answer and are not changed', () => {
    const args = createArgs({ name: '  Launch  ', genders: ['FEMALE', 'MALE'] });
    const snapshot = JSON.stringify(args);
    expect(validateYouTubeWriteShape(args, 'USD')).toEqual(validateYouTubeWriteShape(args, 'USD'));
    expect(JSON.stringify(args)).toBe(snapshot);
  });
});

describe('per-currency limits', () => {
  it('every listed currency has a minimum below its maximum, and a policy in micros with a 2x change ratio', () => {
    for (const [code, limits] of Object.entries(YOUTUBE_CURRENCY_LIMITS)) {
      expect(limits.minDaily).toBeGreaterThan(0);
      expect(limits.minDaily).toBeLessThan(limits.maxDaily);
      expect(youtubeLimitsForCurrency(code.toLowerCase())).toEqual({ limits, policy: { maxDailyBudget: limits.maxDaily * 1_000_000, maxChangeRatio: 2 } });
    }
    expect(Object.isFrozen(YOUTUBE_CURRENCY_LIMITS)).toBe(true);
  });

  it('normalizeCurrency: upper case, trimmed, and empty for anything that is not text', () => {
    expect([' usd ', 'Jpy', '', null, undefined, 840, {}].map(normalizeCurrency)).toEqual(['USD', 'JPY', '', '', '', '', '']);
  });
});

const planOf = (over: Record<string, unknown> = {}, videos?: YouTubeCreatePlan['videos']): YouTubeCreatePlan => {
  const { videoIds, ...plan } = validCreate(over).plan;
  return { ...plan, videos: videos ?? videoIds.map((id) => ({ id })) };
};
/** Every value stored under a `status` key anywhere in the request. */
const statusesIn = (value: unknown): unknown[] => {
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (k === 'status' ? [v] : statusesIn(v)));
};
const AUDIENCE = { age_ranges: [{ min_age: 25, max_age: 34 }], genders: ['FEMALE', 'MALE'], user_list_resource_names: [`customers/${CID}/userLists/5`], user_interest_resource_names: [`customers/${CID}/userInterests/6`] };

describe('buildYouTubeCreateOperations: everything is created PAUSED', () => {
  const variants: Array<[string, YouTubeCreatePlan]> = [
    ['Maximize clicks', planOf()],
    ['Maximize conversions', planOf({ bidding_strategy: 'MAXIMIZE_CONVERSIONS' })],
    ['Maximize conversions with a target CPA', planOf({ bidding_strategy: 'MAXIMIZE_CONVERSIONS', target_cpa: 12.5 })],
    ['an audience', planOf(AUDIENCE)],
    ['EU political advertising declared', planOf({ contains_eu_political_advertising: true })],
    ['five videos, several locations and languages', planOf({ video_ids: ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(11)), location_target_ids: [2840, 2124, 2826], language_ids: [1000, 1003] })],
    ['a video the account already holds', planOf({}, [{ id: VIDEO, asset: `customers/${CID}/assets/50` }])],
  ];

  it.each(variants)('%s: the campaign, the ad group and the ad are PAUSED and no ENABLED appears anywhere', (_name, plan) => {
    const ops = buildYouTubeCreateOperations(plan);
    expect(statusesIn(ops)).toEqual(['PAUSED', 'PAUSED', 'PAUSED']);
    expect(ops.find((o) => o.campaignOperation).campaignOperation.create.status).toBe('PAUSED');
    expect(ops.find((o) => o.adGroupOperation).adGroupOperation.create.status).toBe('PAUSED');
    expect(ops.find((o) => o.adGroupAdOperation).adGroupAdOperation.create.status).toBe('PAUSED');
    expect(JSON.stringify(ops)).not.toContain('ENABLED');
  });

  it.each(variants)('%s: creates only (no update or remove), one budget, one campaign, one ad group, one ad, budget first and ad last', (_name, plan) => {
    const ops = buildYouTubeCreateOperations(plan);
    for (const op of ops) {
      const bodies = Object.values(op) as Array<Record<string, unknown>>;
      expect(bodies).toHaveLength(1);
      expect(Object.keys(bodies[0])).toEqual(['create']);
    }
    const count = (key: string) => ops.filter((o) => o[key]).length;
    expect([count('campaignBudgetOperation'), count('campaignOperation'), count('adGroupOperation'), count('adGroupAdOperation')]).toEqual([1, 1, 1, 1]);
    expect(Object.keys(ops[0])).toEqual(['campaignBudgetOperation']);
    expect(Object.keys(ops[ops.length - 1])).toEqual(['adGroupAdOperation']);
  });

  it('the parts reference each other by negative temporary ids of the same customer, on a budget that is not shared', () => {
    const ops = buildYouTubeCreateOperations(planOf());
    const budget = ops[0].campaignBudgetOperation.create;
    const campaign = ops[1].campaignOperation.create;
    const adGroup = ops[2].adGroupOperation.create;
    expect(budget).toMatchObject({ resourceName: `customers/${CID}/campaignBudgets/-1`, amountMicros: 25_000_000, explicitlyShared: false });
    expect(campaign).toMatchObject({ resourceName: `customers/${CID}/campaigns/-2`, campaignBudget: budget.resourceName, advertisingChannelType: 'DEMAND_GEN' });
    expect(adGroup).toMatchObject({ resourceName: `customers/${CID}/adGroups/-3`, campaign: campaign.resourceName });
    expect(ops[ops.length - 1].adGroupAdOperation.create.adGroup).toBe(adGroup.resourceName);
  });

  it('the ad group serves on the three YouTube placements only, and automatic video and text generation is opted out', () => {
    const ops = buildYouTubeCreateOperations(planOf());
    expect(ops[2].adGroupOperation.create.demandGenAdGroupSettings.channelControls.selectedChannels)
      .toEqual({ youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, discover: false, gmail: false, display: false, maps: false });
    expect(ops[ops.length - 1].adGroupAdOperation.create.adGroupAdAssetAutomationSettings)
      .toEqual(YOUTUBE_OPTED_OUT_AUTOMATIONS.map((assetAutomationType) => ({ assetAutomationType, assetAutomationStatus: 'OPTED_OUT' })));
  });

  it('exactly one bidding field is set, and the EU declaration is sent as declared', () => {
    const campaignOf = (plan: YouTubeCreatePlan) => buildYouTubeCreateOperations(plan)[1].campaignOperation.create;
    const biddingKeys = (c: Record<string, unknown>) => ['targetSpend', 'targetCpa', 'maximizeConversions'].filter((k) => k in c);
    expect(biddingKeys(campaignOf(planOf()))).toEqual(['targetSpend']);
    expect(biddingKeys(campaignOf(planOf({ bidding_strategy: 'MAXIMIZE_CONVERSIONS' })))).toEqual(['maximizeConversions']);
    const withTarget = campaignOf(planOf({ bidding_strategy: 'MAXIMIZE_CONVERSIONS', target_cpa: 12.5 }));
    expect(biddingKeys(withTarget)).toEqual(['targetCpa']);
    expect(withTarget.targetCpa).toEqual({ targetCpaMicros: 12_500_000 });
    expect(campaignOf(planOf()).containsEuPoliticalAdvertising).toBe('DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING');
    expect(campaignOf(planOf({ contains_eu_political_advertising: true })).containsEuPoliticalAdvertising).toBe('CONTAINS_EU_POLITICAL_ADVERTISING');
  });

  it('a held video is reused and a new one is created once; the ad lists them in the order given', () => {
    const held = `customers/${CID}/assets/50`;
    const ops = buildYouTubeCreateOperations(planOf({ video_ids: [VIDEO, VIDEO_2] }, [{ id: VIDEO, asset: held }, { id: VIDEO_2 }]));
    const created = ops.filter((o) => o.assetOperation).map((o) => o.assetOperation.create);
    expect(created).toEqual([{ resourceName: `customers/${CID}/assets/-11`, name: 'Launch video 2', youtubeVideoAsset: { youtubeVideoId: VIDEO_2 } }]);
    expect(ops[ops.length - 1].adGroupAdOperation.create.ad.demandGenVideoResponsiveAd.videos).toEqual([{ asset: held }, { asset: `customers/${CID}/assets/-11` }]);
  });

  it('an audience is created and attached only when asked for, with genders in a fixed order', () => {
    expect(buildYouTubeCreateOperations(planOf()).some((o) => o.audienceOperation)).toBe(false);
    const ops = buildYouTubeCreateOperations(planOf({ ...AUDIENCE, include_unknown_demographics: false }));
    const audience = ops.find((o) => o.audienceOperation).audienceOperation.create;
    expect(audience.resourceName).toBe(`customers/${CID}/audiences/-4`);
    expect(audience.dimensions).toEqual([
      { age: { ageRanges: [{ minAge: 25, maxAge: 34 }], includeUndetermined: false } },
      { gender: { genders: ['MALE', 'FEMALE'], includeUndetermined: false } },
      { audienceSegments: { segments: [{ userList: { userList: `customers/${CID}/userLists/5` } }, { userInterest: { userInterestCategory: `customers/${CID}/userInterests/6` } }] } },
    ]);
    expect(ops.filter((o) => o.adGroupCriterionOperation?.create.audience)).toEqual([{ adGroupCriterionOperation: { create: { adGroup: `customers/${CID}/adGroups/-3`, audience: { audience: audience.resourceName } } } }]);
  });

  it('building is pure: the plan is not changed and the same plan gives the same request', () => {
    const plan = planOf(AUDIENCE);
    const snapshot = JSON.stringify(plan);
    expect(buildYouTubeCreateOperations(plan)).toEqual(buildYouTubeCreateOperations(plan));
    expect(JSON.stringify(plan)).toBe(snapshot);
  });
});

// ── Read-back ────────────────────────────────────────────────────────────────

const CAMPAIGN = `customers/${CID}/campaigns/22`;
const BUDGET = `customers/${CID}/campaignBudgets/11`;
const AD_GROUP = `customers/${CID}/adGroups/33`;
const AD = `customers/${CID}/adGroupAds/33~44`;
const AUDIENCE_NAME = `customers/${CID}/audiences/77`;
const VIDEO_ASSET = `customers/${CID}/assets/50`;

type Part = 'campaign' | 'budget' | 'adGroups' | 'criteria' | 'ads' | 'videos' | 'adText';
const PARTS: Part[] = ['campaign', 'budget', 'adGroups', 'criteria', 'ads', 'videos', 'adText'];

/** What Google holds after a create that applied exactly as approved (Maximize clicks, one video, US, English). */
const matchingAccount = (): Record<Part, any[]> => ({
  campaign: [{ campaign: { resourceName: CAMPAIGN, campaignBudget: BUDGET, status: 'PAUSED', advertisingChannelType: 'DEMAND_GEN', biddingStrategyType: 'TARGET_SPEND', containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING' } }],
  budget: [{ campaignBudget: { resourceName: BUDGET, amountMicros: '25000000', explicitlyShared: false } }],
  adGroups: [{
    adGroup: {
      resourceName: AD_GROUP, status: 'PAUSED', audienceSetting: { useAudienceGrouped: true },
      demandGenAdGroupSettings: { channelControls: { channelConfig: 'SELECTED_CHANNELS', selectedChannels: { youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, discover: false, gmail: false, display: false, maps: false } } },
    },
  }],
  criteria: [
    { adGroupCriterion: { location: { geoTargetConstant: 'geoTargetConstants/2840' } } },
    { adGroupCriterion: { language: { languageConstant: 'languageConstants/1000' } } },
  ],
  ads: [{ adGroupAd: { resourceName: AD, status: 'PAUSED', ad: { type: 'DEMAND_GEN_VIDEO_RESPONSIVE_AD', finalUrls: ['https://example.com/'], demandGenVideoResponsiveAd: { videos: [{ asset: VIDEO_ASSET }] } } } }],
  videos: [{ asset: { resourceName: VIDEO_ASSET, youtubeVideoAsset: { youtubeVideoId: VIDEO } } }],
  adText: [{
    adGroupAd: {
      resourceName: AD,
      adGroupAdAssetAutomationSettings: YOUTUBE_OPTED_OUT_AUTOMATIONS.map((assetAutomationType) => ({ assetAutomationType, assetAutomationStatus: 'OPTED_OUT' })),
      ad: { demandGenVideoResponsiveAd: { businessName: { text: 'Acme' }, headlines: [{ text: 'H1' }], longHeadlines: [{ text: 'L1' }], descriptions: [{ text: 'D1' }] } },
    },
  }],
});

const partOf = (gaql: string): Part => {
  if (gaql.includes("FROM ad_group_ad WHERE ad_group_ad.resource_name = '")) return 'adText';
  if (gaql.includes('FROM ad_group_ad WHERE campaign.id')) return 'ads';
  if (gaql.includes('FROM ad_group_criterion')) return 'criteria';
  if (gaql.includes('FROM ad_group WHERE campaign.id')) return 'adGroups';
  if (gaql.includes('FROM campaign_budget')) return 'budget';
  if (gaql.includes('FROM campaign WHERE')) return 'campaign';
  if (gaql.includes('FROM asset')) return 'videos';
  throw new Error(`unexpected query: ${gaql}`);
};

async function readBack(opts: { account?: Record<Part, any[]>; failing?: Part[]; ids?: Partial<{ campaign: string; adGroup: string; ad: string; audience: string }>; create?: Record<string, unknown> } = {}) {
  const account = opts.account ?? matchingAccount();
  const asked: Part[] = [];
  const query = jest.fn(async (gaql: string) => {
    const part = partOf(gaql);
    asked.push(part);
    if (opts.failing?.includes(part)) throw new Error('Google did not answer');
    return account[part];
  });
  const ids = { campaign: CAMPAIGN, adGroup: AD_GROUP, ad: AD, ...opts.ids };
  const result = await readBackCreate(query, CID, ids, validCreate(opts.create).plan);
  return { ...result, asked };
}
const tampered = (change: (account: Record<Part, any[]>) => void) => {
  const account = matchingAccount();
  change(account);
  return account;
};

describe('readBackCreate: CONFIRMED only when every part was read and matches', () => {
  it('a create that applied as approved: CONFIRMED, every part read once, and what is never read is listed', async () => {
    const r = await readBack();
    expect(r).toMatchObject({ verification: 'CONFIRMED', problems: [], unread: [], campaignStatus: 'PAUSED', audienceAttached: false });
    expect(r.asked).toEqual(PARTS);
    expect(r.unverified).toEqual(['the logo', 'other assets']);
  });

  it.each([
    ['campaign', 'the campaign'],
    ['budget', 'the budget'],
    ['adGroups', 'the ad group'],
    ['criteria', 'the targeting criteria'],
    ['ads', 'the ad'],
    ['videos', 'the videos'],
    ['adText', 'the ad text'],
  ] as Array<[Part, string]>)('a %s read that throws is UNCONFIRMED and named, never CONFIRMED and never a throw', async (part, label) => {
    const r = await readBack({ failing: [part] });
    expect(r.verification).toBe('UNCONFIRMED');
    expect(r.unread).toContain(label);
    expect(r.problems).toEqual([]);
  });

  it('every read failing: UNCONFIRMED, with no status claimed for the campaign', async () => {
    const r = await readBack({ failing: PARTS });
    expect(r).toMatchObject({ verification: 'UNCONFIRMED', problems: [], audienceAttached: false });
    expect(r.campaignStatus).toBeUndefined();
    expect(r.unread).toEqual(['the campaign', 'the ad group', 'the ad']);
  });

  it.each([
    ['campaign', 'UNCONFIRMED'],
    ['budget', 'UNCONFIRMED'],
    ['adGroups', 'MISMATCH'],
    ['criteria', 'MISMATCH'],
    ['ads', 'MISMATCH'],
    ['videos', 'MISMATCH'],
    ['adText', 'UNCONFIRMED'],
  ] as Array<[Part, string]>)('a %s read that returns no rows is %s: an empty answer never confirms', async (part, verification) => {
    const r = await readBack({ account: tampered((a) => { a[part] = []; }) });
    expect(r.verification).toBe(verification);
    expect(r.problems.length + r.unread.length).toBeGreaterThan(0);
  });

  it('a campaign row without a budget name leaves the budget unread: UNCONFIRMED', async () => {
    const r = await readBack({ account: tampered((a) => { delete a.campaign[0].campaign.campaignBudget; }) });
    expect(r).toMatchObject({ verification: 'UNCONFIRMED', unread: ['the budget'] });
    expect(r.asked).not.toContain('budget');
  });

  it('without the ad name Google returned, the ad text cannot be tied to this create: UNCONFIRMED', async () => {
    const r = await readBack({ ids: { ad: undefined } });
    expect(r).toMatchObject({ verification: 'UNCONFIRMED', unread: ['the ad text (Google did not return the ad id)'] });
    expect(r.asked).not.toContain('adText');
  });

  it('ad text returned for another ad does not confirm this one: UNCONFIRMED', async () => {
    const r = await readBack({ account: tampered((a) => { a.adText[0].adGroupAd.resourceName = `customers/${CID}/adGroupAds/33~99`; }) });
    expect(r).toMatchObject({ verification: 'UNCONFIRMED', unread: ['the ad text'] });
  });
});

describe('readBackCreate: anything that differs from what was approved is MISMATCH', () => {
  const mismatches: Array<[string, (a: Record<Part, any[]>) => void, string]> = [
    ['the campaign is ENABLED', (a) => { a.campaign[0].campaign.status = 'ENABLED'; }, 'campaign status is ENABLED'],
    ['the campaign is not Demand Gen', (a) => { a.campaign[0].campaign.advertisingChannelType = 'SEARCH'; }, 'type is SEARCH'],
    ['another bidding strategy', (a) => { a.campaign[0].campaign.biddingStrategyType = 'MAXIMIZE_CONVERSIONS'; }, 'bidding is MAXIMIZE_CONVERSIONS'],
    ['another EU declaration', (a) => { a.campaign[0].campaign.containsEuPoliticalAdvertising = 'CONTAINS_EU_POLITICAL_ADVERTISING'; }, 'the EU political advertising declaration differs'],
    ['another budget amount', (a) => { a.budget[0].campaignBudget.amountMicros = '50000000'; }, 'budget is 50000000 micros, not 25000000'],
    ['a shared budget', (a) => { a.budget[0].campaignBudget.explicitlyShared = true; }, 'the budget is shared'],
    ['the ad group is ENABLED', (a) => { a.adGroups[0].adGroup.status = 'ENABLED'; }, 'ad group status is ENABLED'],
    ['a second ad group', (a) => { a.adGroups.push(a.adGroups[0]); }, '2 ad groups (expected 1)'],
    ['Discover switched on', (a) => { a.adGroups[0].adGroup.demandGenAdGroupSettings.channelControls.selectedChannels.discover = true; }, 'the ad group is not limited to YouTube in-stream, in-feed and Shorts'],
    ['Shorts switched off', (a) => { a.adGroups[0].adGroup.demandGenAdGroupSettings.channelControls.selectedChannels.youtubeShorts = false; }, 'the ad group is not limited to YouTube in-stream, in-feed and Shorts'],
    ['all channels by strategy', (a) => { a.adGroups[0].adGroup.demandGenAdGroupSettings.channelControls = { channelConfig: 'CHANNEL_STRATEGY', channelStrategy: 'ALL_CHANNELS' }; }, 'the ad group is not limited to YouTube in-stream, in-feed and Shorts'],
    ['audience grouping off', (a) => { a.adGroups[0].adGroup.audienceSetting = {}; }, 'audience_setting.use_audience_grouped is not set'],
    ['a missing language', (a) => { a.criteria.pop(); }, 'languages missing: 1000'],
    ['the ad is ENABLED', (a) => { a.ads[0].adGroupAd.status = 'ENABLED'; }, 'ad status is ENABLED'],
    ['another ad type', (a) => { a.ads[0].adGroupAd.ad.type = 'VIDEO_RESPONSIVE_AD'; }, 'ad type is VIDEO_RESPONSIVE_AD'],
    ['another landing page', (a) => { a.ads[0].adGroupAd.ad.finalUrls = ['https://example.com/other']; }, 'the landing page differs'],
    ['a second landing page', (a) => { a.ads[0].adGroupAd.ad.finalUrls.push('https://example.org/'); }, 'the landing page differs'],
    ['an extra video on the ad', (a) => { a.ads[0].adGroupAd.ad.demandGenVideoResponsiveAd.videos.push({ asset: `customers/${CID}/assets/51` }); }, '2 video(s) on the ad, expected 1'],
    ['another video on the ad', (a) => { a.videos[0].asset.youtubeVideoAsset.youtubeVideoId = VIDEO_2; }, `videos not on the ad: ${VIDEO}`],
    ['a second ad', (a) => { a.ads.push({ adGroupAd: { ...a.ads[0].adGroupAd, resourceName: `customers/${CID}/adGroupAds/33~45` } }); }, '2 ads (expected 1)'],
    ['the created ad replaced by another', (a) => { a.ads[0].adGroupAd.resourceName = `customers/${CID}/adGroupAds/33~45`; }, `the ad Google created (${AD}) is not among the campaign's ads`],
    ['another business name', (a) => { a.adText[0].adGroupAd.ad.demandGenVideoResponsiveAd.businessName.text = 'Other'; }, 'the business name differs'],
    ['an extra headline', (a) => { a.adText[0].adGroupAd.ad.demandGenVideoResponsiveAd.headlines.push({ text: 'H2' }); }, 'the headlines differ'],
    ['a missing long headline', (a) => { a.adText[0].adGroupAd.ad.demandGenVideoResponsiveAd.longHeadlines = []; }, 'the long headlines differ'],
    ['another description', (a) => { a.adText[0].adGroupAd.ad.demandGenVideoResponsiveAd.descriptions = [{ text: 'D2' }]; }, 'the descriptions differ'],
    ['an automation opted in', (a) => { a.adText[0].adGroupAd.adGroupAdAssetAutomationSettings[0].assetAutomationStatus = 'OPTED_IN'; }, 'automatic video and text generation is not switched off'],
  ];
  it.each(mismatches)('%s', async (_name, change, problem) => {
    const r = await readBack({ account: tampered(change) });
    expect(r.verification).toBe('MISMATCH');
    expect(r.problems).toContain(problem);
  });

  it('the status reported is the one read back, not the one asked for', async () => {
    const r = await readBack({ account: tampered((a) => { a.campaign[0].campaign.status = 'ENABLED'; }) });
    expect(r.campaignStatus).toBe('ENABLED');
  });

  it('a difference outranks an unread part: MISMATCH, with the unread part still named', async () => {
    const r = await readBack({ account: tampered((a) => { a.adGroups[0].adGroup.status = 'ENABLED'; }), failing: ['adText', 'budget'] });
    expect(r.verification).toBe('MISMATCH');
    expect(r.problems).toEqual(['ad group status is ENABLED']);
    expect(r.unread).toEqual(['the budget', 'the ad text']);
  });

  it('a target CPA is compared in micros: unset or different is MISMATCH, equal is CONFIRMED', async () => {
    const create = { bidding_strategy: 'MAXIMIZE_CONVERSIONS', target_cpa: 12.5 };
    const withTarget = (micros?: string) => tampered((a) => {
      a.campaign[0].campaign.biddingStrategyType = 'TARGET_CPA';
      if (micros !== undefined) a.campaign[0].campaign.targetCpa = { targetCpaMicros: micros };
    });
    expect(await readBack({ create, account: withTarget('12500000') })).toMatchObject({ verification: 'CONFIRMED' });
    expect((await readBack({ create, account: withTarget('12000000') })).problems).toEqual(['target CPA is 12000000 micros, not 12500000']);
    expect((await readBack({ create, account: withTarget() })).problems).toEqual(['target CPA is not set micros, not 12500000']);
  });
});

describe('readBackCreate: the audience is claimed only when it is the one this create made', () => {
  const withAudience = (name?: string) => tampered((a) => { if (name) a.criteria.push({ adGroupCriterion: { audience: { audience: name } } }); });

  it('attached and named by Google: CONFIRMED and claimed, with its contents listed as not read back', async () => {
    const r = await readBack({ create: AUDIENCE, ids: { audience: AUDIENCE_NAME }, account: withAudience(AUDIENCE_NAME) });
    expect(r).toMatchObject({ verification: 'CONFIRMED', audienceAttached: true });
    expect(r.unverified).toEqual(['the audience contents (ages, genders, lists, interests)', 'the logo', 'other assets']);
  });

  it('not attached, or another audience attached: MISMATCH and not claimed', async () => {
    const missing = await readBack({ create: AUDIENCE, ids: { audience: AUDIENCE_NAME }, account: withAudience() });
    expect(missing).toMatchObject({ verification: 'MISMATCH', audienceAttached: false, problems: ['the audience is not attached to the ad group'] });
    const other = await readBack({ create: AUDIENCE, ids: { audience: AUDIENCE_NAME }, account: withAudience(`customers/${CID}/audiences/78`) });
    expect(other).toMatchObject({ verification: 'MISMATCH', audienceAttached: false, problems: ['the audience attached to the ad group is not the one created for this campaign'] });
  });

  it('Google did not name the new audience: the attachment is not claimed and is listed as unverified', async () => {
    const r = await readBack({ create: AUDIENCE, account: withAudience(AUDIENCE_NAME) });
    expect(r.audienceAttached).toBe(false);
    expect(r.unverified).toContain('which audience is attached (Google did not return the new audience name)');
  });

  it('an excluded criterion never counts as the audience, a location or a language', async () => {
    const r = await readBack({ create: AUDIENCE, ids: { audience: AUDIENCE_NAME }, account: tampered((a) => {
      for (const row of a.criteria) row.adGroupCriterion.negative = true;
      a.criteria.push({ adGroupCriterion: { negative: true, audience: { audience: AUDIENCE_NAME } } });
    }) });
    expect(r).toMatchObject({ verification: 'MISMATCH', audienceAttached: false });
    expect(r.problems).toEqual(['locations missing: 2840', 'languages missing: 1000', 'the audience is not attached to the ad group']);
  });
});

// ENG-3440: the read-back cases the suites above did not pin.
describe('readBackCreate: bidding, targeting that is too wide, and a criteria list too long to trust (ENG-3440)', () => {
  it('Maximize conversions with no target CPA reads back as MAXIMIZE_CONVERSIONS: CONFIRMED; TARGET_CPA there is MISMATCH', async () => {
    const create = { bidding_strategy: 'MAXIMIZE_CONVERSIONS' };
    const withBidding = (type: string) => tampered((a) => { a.campaign[0].campaign.biddingStrategyType = type; });
    expect(await readBack({ create, account: withBidding('MAXIMIZE_CONVERSIONS') })).toMatchObject({ verification: 'CONFIRMED', problems: [], unread: [] });
    expect(await readBack({ create, account: withBidding('TARGET_CPA') })).toMatchObject({ verification: 'MISMATCH', problems: ['bidding is TARGET_CPA'] });
    expect(await readBack({ create, account: withBidding('TARGET_SPEND') })).toMatchObject({ verification: 'MISMATCH', problems: ['bidding is TARGET_SPEND'] });
  });

  it('a location or language that was not approved is MISMATCH and named', async () => {
    const r = await readBack({ account: tampered((a) => {
      a.criteria.push({ adGroupCriterion: { location: { geoTargetConstant: 'geoTargetConstants/2124' } } });
      a.criteria.push({ adGroupCriterion: { language: { languageConstant: 'languageConstants/1003' } } });
    }) });
    expect(r.verification).toBe('MISMATCH');
    expect(r.problems).toEqual(['unexpected locations: 2124', 'unexpected languages: 1003']);
  });

  it('a missing location is MISMATCH and named', async () => {
    const r = await readBack({ account: tampered((a) => { a.criteria.shift(); }) });
    expect(r).toMatchObject({ verification: 'MISMATCH', problems: ['locations missing: 2840'] });
  });

  it('an excluded location or language beside the approved ones adds nothing: still CONFIRMED', async () => {
    const r = await readBack({ account: tampered((a) => {
      a.criteria.push({ adGroupCriterion: { negative: true, location: { geoTargetConstant: 'geoTargetConstants/2124' } } });
      a.criteria.push({ adGroupCriterion: { negative: true, language: { languageConstant: 'languageConstants/1003' } } });
    }) });
    expect(r).toMatchObject({ verification: 'CONFIRMED', problems: [], unread: [] });
  });

  it('a criteria read that reaches the read limit cannot be shown complete: UNCONFIRMED, and the rows are not compared', async () => {
    const filler = (n: number) => Array.from({ length: n }, (_, i) => ({ adGroupCriterion: { location: { geoTargetConstant: `geoTargetConstants/${3000 + i}` } } }));
    const atLimit = await readBack({ account: tampered((a) => { a.criteria = filler(CRITERIA_READ_LIMIT); }) });
    expect(atLimit).toMatchObject({ verification: 'UNCONFIRMED', problems: [], unread: ['the targeting criteria (too many to read in full)'] });
    // One row under the limit is read in full, so the same rows are compared and differ.
    const underLimit = await readBack({ account: tampered((a) => { a.criteria = filler(CRITERIA_READ_LIMIT - 1); }) });
    expect(underLimit.verification).toBe('MISMATCH');
    expect(underLimit.unread).toEqual([]);
  });

  it('a requested audience is never claimed when the criteria list is too long to read', async () => {
    const r = await readBack({ create: AUDIENCE, ids: { audience: AUDIENCE_NAME }, account: tampered((a) => {
      a.criteria = Array.from({ length: CRITERIA_READ_LIMIT }, () => ({ adGroupCriterion: { audience: { audience: AUDIENCE_NAME } } }));
    }) });
    expect(r).toMatchObject({ verification: 'UNCONFIRMED', audienceAttached: false });
    expect(r.unverified).toEqual(['the audience contents (ages, genders, lists, interests)', 'the logo', 'other assets']);
  });
});
