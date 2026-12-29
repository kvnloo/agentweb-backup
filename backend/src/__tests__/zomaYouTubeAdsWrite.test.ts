/**
 * ZOMA_YOUTUBE_ADS_ENABLED=true — youtube_ads_write. Invariants:
 *   - the tool is offered only in full mode; in "read" it is not listed and is refused before any scope check, paywall or lookup;
 *   - nothing is created without confirm + a matching single-use token; the preview sends the same atomic request with
 *     validateOnly; a changed argument is a new preview; a replay never applies twice;
 *   - the atomic request: own non-shared budget, DEMAND_GEN campaign, ad group with no type and all seven channel flags plus
 *     use_audience_grouped, location + language (+ audience) criteria, a Demand Gen video ad, everything PAUSED;
 *   - budgets are limited per currency (JPY, a missing or unlisted currency included) and per change;
 *   - enabling re-reads the channels from Google and refuses anything not limited to YouTube; "live" is never claimed until the
 *     campaign, an ad group and an ad are all enabled; an unmeasurable landing page blocks enabling, with no override;
 *   - go-live is a paywalled write; the tool needs the write scope and is refused on Databricks;
 *   - google_ads_write refuses Demand Gen and Video campaigns by type (only pausing stays open).
 * Mock-only: there is no YouTube test ad account yet, so every Google answer here is simulated.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  updateAccountTokens: jest.fn(),
}));
jest.mock('../services/googleAdsService', () => ({
  googleAdsService: { getAccountCredentials: jest.fn(), search: jest.fn(), batchMutate: jest.fn(), queryReporting: jest.fn() },
}));

import { googleAdsService } from '../services/googleAdsService';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { needsDatabricksApproval } from '../mcp/zomaDatabricksApproval';
import { isZomaPublishWrite } from '../mcp/zomaBilling';
import { youtubeAdsWritesEnabled } from '../mcp/zomaToolDefinitions';
import { refuseYouTubeWriteWhenNotOffered } from '../mcp/youtubeAdsToolkitManifest';
import { handleYouTubeAdsToolkitCall } from '../mcp/youtubeAdsToolkitGateway';
import { ZomaNotReadyError } from '../mcp/zomaOnboarding';
import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';
import { defaultYouTubeWriteDeps, executeYouTubeAdsWrite, youtubeWriteKind, type YouTubeWriteDeps } from '../mcp/youtubeAdsToolkitWrites';
import { buildYouTubeCreateOperations } from '../mcp/youtubeAdsWriteOperations';
import { CRITERIA_READ_LIMIT, youtubeWriteQueries } from '../mcp/youtubeAdsWriteQueries';
import { parseYouTubeVideoId, validateYouTubeWriteShape, YOUTUBE_CURRENCY_LIMITS, YOUTUBE_WRITE_ENTITIES } from '../mcp/youtubeAdsWriteValidation';
import { YOUTUBE_LIST_LIMIT } from '../services/youtubeAdsReadService';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { toolkitManifest } = require('../routes/metaToolkit');

const NOW = Date.parse('2026-12-09T00:00:00Z');
const CID = '1234567890';
const LOGO = `customers/${CID}/assets/77`;
const mockedGoogle = googleAdsService as unknown as { getAccountCredentials: jest.Mock; search: jest.Mock; batchMutate: jest.Mock; queryReporting: jest.Mock };

const keys = ['ZOMA_YOUTUBE_ADS_ENABLED', 'ZOMA_GOOGLE_ENABLED', 'ZOMA_X_ADS_ENABLED', 'ZOMA_LINKEDIN_ADS_ENABLED'] as const;
const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of keys) {
    if (prev[k] === undefined) delete process.env[k];
    else process.env[k] = prev[k];
  }
  jest.clearAllMocks();
});

// ── A simulated Google Ads account ───────────────────────────────────────────

interface World {
  campaigns: Map<string, any>;
  budgets: Map<string, any>;
  adGroups: any[];
  ads: any[];
  criteria: any[];
  videoAssets: Map<string, string>; // resource name -> youtube id
  existingVideoAssets: Map<string, string>; // youtube id -> resource name
  logo: { type: string; w: number; h: number } | null;
  conversions: number;
  userLists: string[];
  interests: string[];
  failQueries: RegExp | null;
  currency: string | undefined;
  seq: number;
}

const freshWorld = (): World => ({
  campaigns: new Map(), budgets: new Map(), adGroups: [], ads: [], criteria: [], videoAssets: new Map(), existingVideoAssets: new Map(),
  logo: { type: 'IMAGE', w: 600, h: 600 }, conversions: 12, userLists: [`customers/${CID}/userLists/5`], interests: [`customers/${CID}/userInterests/9`], failQueries: null, currency: 'USD', seq: 500,
});

const SELECTED = (over: Record<string, boolean> = {}) => ({ youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, discover: false, gmail: false, display: false, maps: false, ...over });
const groupRow = (g: any) => ({
  adGroup: {
    resourceName: g.rn, name: g.name, status: g.status, audienceSetting: { useAudienceGrouped: g.audienceGrouped },
    // Google's JSON may omit channelConfig (a one-of); `omitConfig` simulates that.
    demandGenAdGroupSettings: g.channels === null ? undefined : { channelControls: { ...(g.omitConfig ? {} : { channelConfig: 'SELECTED_CHANNELS' }), selectedChannels: g.channels } },
  },
  campaign: { id: g.campaignId },
});

/** Seed an existing campaign with one ad group and one ad. */
function seedCampaign(w: World, over: { id?: string; type?: string; status?: string; groupStatus?: string; adStatus?: string; channels?: any; amountMicros?: number; shared?: boolean; finalUrl?: string } = {}) {
  const id = over.id ?? '300';
  const crn = `customers/${CID}/campaigns/${id}`;
  const brn = `customers/${CID}/campaignBudgets/${id}1`;
  w.budgets.set(brn, { resourceName: brn, name: `Budget ${id}`, amountMicros: over.amountMicros ?? 25_000_000, explicitlyShared: over.shared ?? false, referenceCount: 1 });
  w.campaigns.set(crn, { resourceName: crn, id, name: `Existing ${id}`, status: over.status ?? 'PAUSED', advertisingChannelType: over.type ?? 'DEMAND_GEN', campaignBudget: brn, biddingStrategyType: 'TARGET_SPEND', containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING' });
  const grn = `customers/${CID}/adGroups/${id}2`;
  w.adGroups.push({ rn: grn, name: `Group ${id}`, status: over.groupStatus ?? 'PAUSED', campaignId: id, campaign: crn, audienceGrouped: true, channels: over.channels === undefined ? SELECTED() : over.channels });
  const arn = `customers/${CID}/adGroupAds/${id}2~${id}3`;
  w.ads.push({ rn: arn, status: over.adStatus ?? 'PAUSED', adGroup: grn, campaignId: id, finalUrls: [over.finalUrl ?? 'https://shop.example.com/'], type: 'DEMAND_GEN_VIDEO_RESPONSIVE_AD', videos: [] });
  return { crn, brn, grn, arn, id };
}

function route(w: World, gaql: string): any[] {
  if (w.failQueries && w.failQueries.test(gaql)) throw new Error('boom');
  const has = (s: string) => gaql.includes(s);
  const name = (re: RegExp) => gaql.match(re)?.[1];
  if (has('demand_gen_video_responsive_ad.headlines')) {
    // The text of ONE ad, selected by its resource name.
    const rn = name(/ad_group_ad\.resource_name = '([^']+)'/);
    return w.ads.filter((a) => a.rn === rn).map((a) => ({ adGroupAd: { resourceName: a.rn, adGroupAdAssetAutomationSettings: a.automation, ad: { demandGenVideoResponsiveAd: a.content ?? {} } } }));
  }
  if (has('FROM campaign WHERE campaign.name =')) {
    const n = name(/campaign\.name = '((?:[^'\\]|\\.)*)'/)!.replace(/\\(.)/g, '$1');
    return [...w.campaigns.values()].filter((c) => c.name === n && c.status !== 'REMOVED').map((c) => ({ campaign: { id: c.id } }));
  }
  if (has('FROM campaign_budget WHERE campaign_budget.name =')) {
    const n = name(/campaign_budget\.name = '((?:[^'\\]|\\.)*)'/)!.replace(/\\(.)/g, '$1');
    return [...w.budgets.values()].filter((b) => b.name === n).map(() => ({ campaignBudget: { id: '1' } }));
  }
  if (has("asset.youtube_video_asset.youtube_video_id IN")) {
    const ids = [...gaql.matchAll(/'([A-Za-z0-9_-]{11})'/g)].map((m) => m[1]);
    return ids.filter((id) => w.existingVideoAssets.has(id)).map((id) => ({ asset: { resourceName: w.existingVideoAssets.get(id), youtubeVideoAsset: { youtubeVideoId: id } } }));
  }
  if (has("asset.resource_name IN")) {
    const rns = [...gaql.matchAll(/'(customers\/\d+\/assets\/-?\d+)'/g)].map((m) => m[1]);
    return rns.filter((r) => w.videoAssets.has(r)).map((r) => ({ asset: { resourceName: r, youtubeVideoAsset: { youtubeVideoId: w.videoAssets.get(r) } } }));
  }
  if (has('asset.image_asset.full_size')) return w.logo ? [{ asset: { resourceName: LOGO, type: w.logo.type, imageAsset: { fullSize: { widthPixels: String(w.logo.w), heightPixels: String(w.logo.h) } } } }] : [];
  if (has('FROM user_list')) return w.userLists.filter((n) => gaql.includes(`'${n}'`)).map((n) => ({ userList: { resourceName: n } }));
  if (has('FROM user_interest')) return w.interests.filter((n) => gaql.includes(`'${n}'`)).map((n) => ({ userInterest: { resourceName: n } }));
  if (has('FROM customer WHERE segments.date')) return [{ metrics: { conversions: w.conversions } }];
  if (gaql === 'SELECT customer.currency_code, customer.time_zone FROM customer') return [{ customer: { currencyCode: w.currency } }];
  if (has('FROM campaign WHERE campaign.resource_name =')) {
    const c = w.campaigns.get(name(/= '([^']+)'/)!);
    return c ? [{ campaign: { ...c } }] : [];
  }
  if (has('FROM campaign_budget WHERE campaign_budget.resource_name =')) {
    const b = w.budgets.get(name(/= '([^']+)'/)!);
    return b ? [{ campaignBudget: { ...b, amountMicros: String(b.amountMicros) } }] : [];
  }
  if (has('FROM campaign WHERE campaign.campaign_budget =')) {
    const brn = name(/= '([^']+)'/)!;
    return [...w.campaigns.values()].filter((c) => c.campaignBudget === brn).map((c) => ({ campaign: { ...c } }));
  }
  if (has('FROM ad_group WHERE ad_group.resource_name =')) {
    const g = w.adGroups.find((x) => x.rn === name(/= '([^']+)'/));
    return g ? [{ ...groupRow(g), campaign: { ...w.campaigns.get(g.campaign) } }] : [];
  }
  if (has('FROM ad_group_ad WHERE ad_group_ad.resource_name =')) {
    const a = w.ads.find((x) => x.rn === name(/= '([^']+)'/));
    return a ? [{ adGroupAd: { resourceName: a.rn, status: a.status }, adGroup: { resourceName: a.adGroup }, campaign: { ...w.campaigns.get(w.adGroups.find((g) => g.rn === a.adGroup).campaign) } }] : [];
  }
  if (has('FROM ad_group WHERE campaign.id =')) return w.adGroups.filter((g) => gaql.includes(`campaign.id = ${g.campaignId} `)).map(groupRow);
  if (has('FROM ad_group_ad WHERE campaign.id =')) {
    return w.ads.filter((a) => gaql.includes(`campaign.id = ${a.campaignId} `)).map((a) => ({
      adGroup: { id: String(a.adGroup).split('/').pop() },
      adGroupAd: { resourceName: a.rn, status: a.status, ad: { type: a.type, finalUrls: a.finalUrls, demandGenVideoResponsiveAd: { videos: a.videos.map((asset: string) => ({ asset })) } } },
    }));
  }
  if (has('FROM ad_group_criterion')) {
    const g = name(/ad_group\.resource_name = '([^']+)'/);
    return w.criteria.filter((c) => c.adGroup === g).map((c) => ({ adGroupCriterion: c.body }));
  }
  const constantIds = () => gaql.match(/IN \(([\d, ]+)\)/)![1].split(', ').filter((id) => id !== '99999999');
  if (has('FROM geo_target_constant')) return constantIds().map((id) => ({ geoTargetConstant: { id, canonicalName: id === '2840' ? 'United States' : `Place ${id}` } }));
  if (has('FROM language_constant')) return constantIds().map((id) => ({ languageConstant: { id, name: id === '1000' ? 'English' : `Language ${id}` } }));
  throw new Error(`unrouted query: ${gaql}`);
}

/** Apply an atomic create to the world exactly as sent, so the read-back reflects the request itself. */
function applyCreate(w: World, ops: any[]) {
  const temp = new Map<string, string>();
  const real = (rn: string) => temp.get(rn) ?? rn;
  const out: any[] = [];
  for (const op of ops) {
    const [key, body] = Object.entries(op)[0] as [string, any];
    const c = body.create;
    w.seq += 1;
    if (key === 'campaignBudgetOperation') {
      const rn = `customers/${CID}/campaignBudgets/${w.seq}`; temp.set(c.resourceName, rn);
      w.budgets.set(rn, { resourceName: rn, name: c.name, amountMicros: c.amountMicros, explicitlyShared: c.explicitlyShared === true, referenceCount: 1 });
      out.push({ campaignBudgetResult: { resourceName: rn } });
    } else if (key === 'campaignOperation') {
      const rn = `customers/${CID}/campaigns/${w.seq}`; temp.set(c.resourceName, rn);
      w.campaigns.set(rn, {
        resourceName: rn, id: String(w.seq), name: c.name, status: c.status, advertisingChannelType: c.advertisingChannelType, campaignBudget: real(c.campaignBudget),
        biddingStrategyType: c.targetSpend ? 'TARGET_SPEND' : c.targetCpa ? 'TARGET_CPA' : 'MAXIMIZE_CONVERSIONS', maximizeConversions: c.maximizeConversions, targetCpa: c.targetCpa, containsEuPoliticalAdvertising: c.containsEuPoliticalAdvertising,
      });
      out.push({ campaignResult: { resourceName: rn } });
    } else if (key === 'adGroupOperation') {
      const rn = `customers/${CID}/adGroups/${w.seq}`; temp.set(c.resourceName, rn);
      const campaign = real(c.campaign);
      w.adGroups.push({ rn, name: c.name, status: c.status, campaignId: String(w.campaigns.get(campaign).id), campaign, audienceGrouped: c.audienceSetting?.useAudienceGrouped === true, channels: c.demandGenAdGroupSettings?.channelControls?.selectedChannels ?? null });
      out.push({ adGroupResult: { resourceName: rn } });
    } else if (key === 'assetOperation') {
      const rn = `customers/${CID}/assets/${w.seq}`; temp.set(c.resourceName, rn);
      w.videoAssets.set(rn, c.youtubeVideoAsset.youtubeVideoId);
      out.push({ assetResult: { resourceName: rn } });
    } else if (key === 'audienceOperation') {
      const rn = `customers/${CID}/audiences/${w.seq}`; temp.set(c.resourceName, rn);
      out.push({ audienceResult: { resourceName: rn } });
    } else if (key === 'adGroupCriterionOperation') {
      const body2: any = { ...c }; delete body2.adGroup;
      if (body2.audience) body2.audience = { audience: real(body2.audience.audience) };
      w.criteria.push({ adGroup: real(c.adGroup), body: body2 });
      out.push({ adGroupCriterionResult: { resourceName: 'x' } });
    } else if (key === 'adGroupAdOperation') {
      const rn = `${real(c.adGroup).replace('adGroups', 'adGroupAds')}~${w.seq}`;
      const ag = w.adGroups.find((g) => g.rn === real(c.adGroup));
      w.ads.push({ rn, status: c.status, adGroup: ag.rn, campaignId: ag.campaignId, finalUrls: c.ad.finalUrls, type: c.ad.demandGenVideoResponsiveAd ? 'DEMAND_GEN_VIDEO_RESPONSIVE_AD' : 'OTHER', videos: c.ad.demandGenVideoResponsiveAd.videos.map((v: any) => real(v.asset)), content: c.ad.demandGenVideoResponsiveAd, automation: c.adGroupAdAssetAutomationSettings });
      out.push({ adGroupAdResult: { resourceName: rn } });
    }
  }
  return { mutateOperationResponses: out };
}

function applyUpdate(w: World, op: any) {
  const [key, body] = Object.entries(op)[0] as [string, any];
  const u = body.update;
  if (key === 'campaignOperation') Object.assign(w.campaigns.get(u.resourceName), { status: u.status });
  if (key === 'adGroupOperation') Object.assign(w.adGroups.find((g) => g.rn === u.resourceName), { status: u.status });
  if (key === 'adGroupAdOperation') Object.assign(w.ads.find((a) => a.rn === u.resourceName), { status: u.status });
  if (key === 'campaignBudgetOperation') Object.assign(w.budgets.get(u.resourceName), { amountMicros: u.amountMicros });
  return { mutateOperationResponses: [{}] };
}

function makeDeps(w: World, over: Partial<YouTubeWriteDeps> = {}) {
  const deps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    query: jest.fn(async (_u: string, _c: string, gaql: string) => route(w, gaql)),
    mutate: jest.fn(async (_u: string, _c: string, ops: any[], opts: { validateOnly: boolean }) => {
      if (opts.validateOnly) return {};
      const only = ops.length === 1 ? (Object.values(ops[0])[0] as any) : null;
      return only?.update ? applyUpdate(w, ops[0]) : applyCreate(w, ops);
    }),
    trackingPreview: jest.fn().mockResolvedValue({ ok: true, message: 'measured' }),
    trackingEnforce: jest.fn().mockResolvedValue({ proceed: true }),
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map<string, number>(),
    ...over,
  } as unknown as YouTubeWriteDeps & { query: jest.Mock; mutate: jest.Mock; trackingPreview: jest.Mock; trackingEnforce: jest.Mock; assertReady: jest.Mock };
  return deps;
}

const createArgs = (over: Record<string, unknown> = {}) => ({
  customer_id: CID, entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Spring launch', amount: 25, bidding_strategy: 'MAXIMIZE_CLICKS', contains_eu_political_advertising: false,
  location_target_ids: [2840], language_ids: [1000], final_url: 'https://shop.example.com/spring', business_name: 'Acme', logo_asset_resource_name: LOGO,
  video_ids: ['dQw4w9WgXcQ', 'https://youtu.be/aaaaaaaaaaa'], headlines: ['Spring sale'], long_headlines: ['Everything for spring, 20% off this week'], descriptions: ['Shop the new range today.'],
  ...over,
});
const real = (deps: any) => deps.mutate.mock.calls.filter((c: any[]) => c[3].validateOnly === false);
const checked = (deps: any) => deps.mutate.mock.calls.filter((c: any[]) => c[3].validateOnly === true);

// ── Flag and mode ────────────────────────────────────────────────────────────

describe('write mode needs the "true" state, with Google on', () => {
  it('only "true" offers writes; "read" does not', () => {
    expect(youtubeAdsWritesEnabled({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe(true);
    for (const v of [undefined, 'read', 'TRUE', '1', 'false']) {
      expect(youtubeAdsWritesEnabled({ ZOMA_GOOGLE_ENABLED: 'true', ...(v === undefined ? {} : { ZOMA_YOUTUBE_ADS_ENABLED: v }) } as any)).toBe(false);
    }
    expect(youtubeAdsWritesEnabled({ ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe(false); // Google off
  });

  it('the tool is listed only in full mode, and then asks for confirm and preview_token', () => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'read';
    expect(toolkitManifest(false).map((t: any) => t.name)).not.toContain('youtube_ads_write');
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    const tool = toolkitManifest(false).find((t: any) => t.name === 'youtube_ads_write');
    expect(tool).toBeDefined();
    expect(Object.keys(tool.inputSchema.properties)).toEqual(expect.arrayContaining(['confirm', 'preview_token', 'contains_eu_political_advertising', 'location_target_ids', 'language_ids']));
    expect(toolkitManifest(false).map((t: any) => t.name)).toContain('youtube_ads_read');
  });

  it('refuseYouTubeWriteWhenNotOffered refuses the write tool only when writes are off', () => {
    expect(() => refuseYouTubeWriteWhenNotOffered('youtube_ads_write', { ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'read' })).toThrow(MetaToolkitRefusal);
    expect(() => refuseYouTubeWriteWhenNotOffered('youtube_ads_write', { ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).not.toThrow();
    expect(() => refuseYouTubeWriteWhenNotOffered('youtube_ads_read', { ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'read' })).not.toThrow();
  });
});

function gatewayDeps(over: Partial<MetaToolkitGatewayDeps> = {}, scopes?: string[]): MetaToolkitGatewayDeps {
  return {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u-yt', keyId: 'k1', ...(scopes ? { scopes } : {}) }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'google_ads', account_id: CID, account_name: 'Acme', config: { customer_id: CID, login_customer_id: CID, refresh_token: 'r', access_token: 'a', currency: 'USD' } }]),
    execute: jest.fn().mockRejectedValue(new MetaToolkitRefusal('not part of the toolkit')) as any,
    recordUsage: jest.fn().mockResolvedValue(true) as any,
    recordWrite: jest.fn().mockResolvedValue(true) as any,
    recordFailure: jest.fn().mockResolvedValue(true) as any,
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) } as any,
    ...over,
  };
}
const call = (deps: MetaToolkitGatewayDeps, toolName: string, args: any) => handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args }, deps);
const WRITE_CALL = { customer_id: CID, entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: `customers/${CID}/campaigns/300`, status: 'ENABLED' };

describe('the gateway: scope, paywall, read mode and Databricks', () => {
  beforeEach(() => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    delete process.env.ZOMA_X_ADS_ENABLED;
    delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
  });

  it('in "read" mode a write is refused before the scope check, the paywall and any lookup', async () => {
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'read';
    const assertPublishAllowed = jest.fn();
    const deps = gatewayDeps({ assertPublishAllowed });
    await expect(call(deps, 'youtube_ads_write', WRITE_CALL)).rejects.toThrow(/not available yet/);
    expect(deps.listAccounts).not.toHaveBeenCalled();
    expect(assertPublishAllowed).not.toHaveBeenCalled();
    expect(mockedGoogle.search).not.toHaveBeenCalled();
    expect(mockedGoogle.batchMutate).not.toHaveBeenCalled();
  });

  it('with the flag off the name is not routed at all', async () => {
    delete process.env.ZOMA_YOUTUBE_ADS_ENABLED;
    const deps = gatewayDeps();
    await expect(call(deps, 'youtube_ads_write', WRITE_CALL)).rejects.toThrow(/No usable Meta ad account is connected/);
    expect(mockedGoogle.search).not.toHaveBeenCalled();
    expect(mockedGoogle.batchMutate).not.toHaveBeenCalled();
  });

  it('a read-only API key cannot call it', async () => {
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    const deps = gatewayDeps({}, ['tools:read']);
    await expect(call(deps, 'youtube_ads_write', WRITE_CALL)).rejects.toThrow(/lacks the .* scope/);
    expect(deps.listAccounts).not.toHaveBeenCalled();
  });

  it('enabling reaches the paywall before any account lookup; a paused or create call does not', async () => {
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    const assertPublishAllowed = jest.fn().mockRejectedValue(new ZomaNotReadyError('Start the Zoma plan first.'));
    const deps = gatewayDeps({ assertPublishAllowed });
    await expect(call(deps, 'youtube_ads_write', WRITE_CALL)).rejects.toThrow('Start the Zoma plan first.');
    expect(assertPublishAllowed).toHaveBeenCalledWith('u-yt', { platform: 'google_ads', toolName: 'youtube_ads_write' });
    expect(deps.listAccounts).not.toHaveBeenCalled();
  });

  it('is classified as a go-live write only when status is ENABLED, and is never allowed on Databricks', () => {
    expect(isZomaPublishWrite('google_ads', { entity_type: 'CAMPAIGN', action: 'UPDATE', status: 'ENABLED' })).toBe(true);
    expect(isZomaPublishWrite('google_ads', { entity_type: 'AD', action: 'UPDATE', status: 'ENABLED' })).toBe(true);
    expect(isZomaPublishWrite('google_ads', { entity_type: 'CAMPAIGN', action: 'UPDATE', status: 'PAUSED' })).toBe(false);
    expect(isZomaPublishWrite('google_ads', createArgs())).toBe(false);
    expect(isZomaPublishWrite('google_ads', { status: ['ENABLED'] })).toBe(false); // the shape check refuses it; it must not be mistaken for a paused write
    // From Databricks, a YouTube write needs the user's approval (deny-by-default: not known to be spend-neutral).
    expect(needsDatabricksApproval('youtube_ads_write', WRITE_CALL)).toBe(true);
  });
});

describe('the gateway handler: currency, metering, no override', () => {
  const account = (currency?: string) => ({ platform: 'google_ads', account_id: CID, account_name: 'Acme', config: { customer_id: CID, login_customer_id: CID, refresh_token: 'r', access_token: 'a', ...(currency === undefined ? {} : { currency }) } }) as any;
  const handler = (currency: string | undefined, executeWrite: jest.Mock) => {
    const recordWrite = jest.fn().mockResolvedValue(true);
    const meter = jest.fn().mockResolvedValue(true);
    const deps = { listAccounts: jest.fn().mockResolvedValue([account(currency)]), now: () => NOW, meter, recordWrite: recordWrite as any, executeWrite, accessError: (m: string) => new Error(m) };
    return { deps, recordWrite, meter };
  };

  it('passes the account currency as held (none stays none) and records one write event with the tool name and kind', async () => {
    const exec = jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', id: `customers/${CID}/campaigns/300` });
    const { deps, recordWrite, meter } = handler(undefined, exec);
    await handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { ...WRITE_CALL } }, deps);
    expect(exec).toHaveBeenCalledWith('u1', expect.objectContaining({ customer_id: CID }), undefined);
    expect(recordWrite).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'youtube_ads_write', platform: 'google_ads', entityType: 'CAMPAIGN', action: 'UPDATE', verification: 'CONFIRMED', writeKind: 'approve' }));
    expect(meter).toHaveBeenCalledTimes(1);
  });

  it('a preview is not recorded as an executed write', async () => {
    const exec = jest.fn().mockResolvedValue({ status: 'PREVIEW', success: false, preview: 'x', preview_token: 'v1.1.x' });
    const { deps, recordWrite } = handler('USD', exec);
    await handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { ...WRITE_CALL } }, deps);
    expect(recordWrite).not.toHaveBeenCalled();
  });

  it('refuses client_id and tracking overrides before any lookup', async () => {
    const exec = jest.fn();
    for (const extra of [{ client_id: 'x' }, { override_tracking_check: true }, { tracking_override_token: 't' }]) {
      const { deps } = handler('USD', exec);
      await expect(handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { ...WRITE_CALL, ...extra } }, deps)).rejects.toThrow(/not available to external/);
      expect(deps.listAccounts).not.toHaveBeenCalled();
    }
    expect(exec).not.toHaveBeenCalled();
  });

  it('refuses an operation outside the surface', async () => {
    const { deps } = handler('USD', jest.fn());
    await expect(handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { customer_id: CID, entity_type: 'KEYWORD', action: 'ADD' } }, deps)).rejects.toThrow(/not part of the YouTube Ads write surface/);
    await expect(handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { customer_id: CID, entity_type: 'CAMPAIGN', action: 'REMOVE' } }, deps)).rejects.toThrow(/write surface/);
  });
});

// ── Shape and spend limits ───────────────────────────────────────────────────

describe('shape validation and per-currency limits (pure, before any Google call)', () => {
  it('YouTube links and ids are parsed strictly', () => {
    expect(parseYouTubeVideoId('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=3')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    for (const bad of ['http://youtu.be/dQw4w9WgXcQ', 'https://evil.example.com/watch?v=dQw4w9WgXcQ', 'short', 'https://www.youtube.com/watch?v=dQw4w9WgXcQx', 5, null]) {
      expect(parseYouTubeVideoId(bad)).toBeNull();
    }
  });

  it('the EU declaration is asked, never assumed; a worldwide campaign, a status on create and micros are refused', () => {
    const noEu: any = createArgs();
    delete noEu.contains_eu_political_advertising;
    expect(() => validateYouTubeWriteShape(noEu, 'USD')).toThrow(/contains_eu_political_advertising is required/);
    expect(() => validateYouTubeWriteShape(createArgs({ location_target_ids: [] }), 'USD')).toThrow(/location_target_ids/);
    expect(() => validateYouTubeWriteShape(createArgs({ language_ids: undefined }), 'USD')).toThrow(/language_ids/);
    expect(() => validateYouTubeWriteShape(createArgs({ status: 'ENABLED' }), 'USD')).toThrow(/accepts only/);
    expect(() => validateYouTubeWriteShape(createArgs({ amount_micros: 5_000_000 }), 'USD')).toThrow(/major units/);
    expect(() => validateYouTubeWriteShape(createArgs({ target_cpa: 5 }), 'USD')).toThrow(/MAXIMIZE_CONVERSIONS/);
    expect(() => validateYouTubeWriteShape(createArgs({ headlines: ['x'.repeat(41)] }), 'USD')).toThrow(/at most 40/);
    expect(() => validateYouTubeWriteShape(createArgs({ business_name: 'x'.repeat(26) }), 'USD')).toThrow(/business_name/);
    expect(() => validateYouTubeWriteShape(createArgs({ final_url: 'http://shop.example.com' }), 'USD')).toThrow(/https/);
    expect(() => validateYouTubeWriteShape(createArgs({ video_ids: [] }), 'USD')).toThrow(/video_ids/);
    expect(() => validateYouTubeWriteShape(createArgs({ age_ranges: [{ min_age: 20 }] }), 'USD')).toThrow(/min_age/);
  });

  it('budgets are limited per currency: JPY is not USD, and a missing or unlisted currency is refused', () => {
    expect(() => validateYouTubeWriteShape(createArgs({ amount: 25 }), 'JPY')).toThrow(/below the minimum/); // 25 yen
    expect(() => validateYouTubeWriteShape(createArgs({ amount: 2000 }), 'JPY')).not.toThrow(); // about USD 13
    expect(() => validateYouTubeWriteShape(createArgs({ amount: 2000 }), 'USD')).not.toThrow(); // limits are checked at execute, the shape only needs the currency
    expect(() => validateYouTubeWriteShape(createArgs(), undefined)).toThrow(/no currency on file/);
    expect(() => validateYouTubeWriteShape(createArgs(), '')).toThrow(/no currency on file/);
    expect(() => validateYouTubeWriteShape(createArgs(), 'KWD')).toThrow(/not available in KWD/);
    expect(() => validateYouTubeWriteShape(createArgs({ amount: 5.555 }), 'USD')).toThrow(/decimals/);
    expect(Object.keys(YOUTUBE_CURRENCY_LIMITS)).toEqual(expect.arrayContaining(['USD', 'INR', 'EUR', 'GBP', 'AUD', 'CAD', 'JPY']));
  });

  it('the maximum is enforced at execute in the account currency, before any Google call', async () => {
    const w = freshWorld();
    for (const [currency, amount] of [['USD', 150], ['JPY', 20_000], ['INR', 9_000], ['EUR', 100]] as const) {
      const deps = makeDeps(w);
      await expect(executeYouTubeAdsWrite('u1', createArgs({ amount }), currency, deps)).rejects.toThrow(/exceeds/);
      expect(deps.query).not.toHaveBeenCalled();
      expect(deps.mutate).not.toHaveBeenCalled();
    }
    w.currency = 'JPY';
    const ok = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', createArgs({ amount: 2000 }), 'JPY', ok)).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('write kinds: create, approve, pause, edit', () => {
    expect(youtubeWriteKind({ action: 'CREATE' })).toBe('create');
    expect(youtubeWriteKind({ action: 'UPDATE', status: 'ENABLED' })).toBe('approve');
    expect(youtubeWriteKind({ action: 'UPDATE', status: 'PAUSED' })).toBe('pause');
    expect(youtubeWriteKind({ action: 'UPDATE', amount: 30 })).toBe('edit');
  });
});

// ── CAMPAIGN CREATE ──────────────────────────────────────────────────────────

describe('CAMPAIGN CREATE: preview, confirm, read-back', () => {
  it('the preview validates the same request with validateOnly and creates nothing', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    expect(p.status).toBe('PREVIEW');
    expect(p.preview_token).toMatch(/^v1\./);
    expect(checked(deps)).toHaveLength(1);
    expect(real(deps)).toHaveLength(0);
    expect(w.campaigns.size).toBe(0);
    for (const text of ['25.00 USD', 'twice the daily budget', 'YouTube in-stream, in-feed and Shorts only', 'Locations: United States (2840). Languages: English (1000).', 'Audience: none',
      "leaves Google's other targeting options at their defaults", 'does NOT contain political advertising', 'PAUSED everywhere', 'enhancements', 'would accept it']) {
      expect(p.preview).toContain(text);
    }
  });

  it('ENG-3938: an unknown location or language id is refused before Google checks the request; ids are shown when the names cannot be read', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', createArgs({ location_target_ids: [2840, 99999999] }), 'USD', deps)).rejects.toThrow(/does not know the location id 99999999/);
    await expect(executeYouTubeAdsWrite('u1', createArgs({ language_ids: [99999999] }), 'USD', deps)).rejects.toThrow(/does not know the language id 99999999/);
    expect(deps.mutate).not.toHaveBeenCalled();
    w.failQueries = /FROM (geo_target|language)_constant/;
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    expect(p.preview).toContain('Locations: 2840 (Google location ids). Languages: 1000 (Google language ids).');
  });

  it('sends one atomic request: own budget, DEMAND_GEN campaign, typeless ad group with all seven channel flags, criteria, ad; everything PAUSED', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    await executeYouTubeAdsWrite('u1', createArgs({ age_ranges: [{ min_age: 25, max_age: 44 }], genders: ['FEMALE'], user_list_resource_names: [`customers/${CID}/userLists/5`], user_interest_resource_names: [`customers/${CID}/userInterests/9`] }), 'USD', deps);
    const ops: any[] = checked(deps)[0][2];
    const byKey = (k: string) => ops.filter((o) => k in o).map((o) => o[k].create);
    const [budget] = byKey('campaignBudgetOperation');
    expect(budget).toMatchObject({ amountMicros: 25_000_000, explicitlyShared: false, name: 'Spring launch budget' });
    const [campaign] = byKey('campaignOperation');
    expect(campaign).toMatchObject({ advertisingChannelType: 'DEMAND_GEN', status: 'PAUSED', campaignBudget: budget.resourceName, containsEuPoliticalAdvertising: 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING', targetSpend: {} });
    expect(campaign.advertisingChannelSubType).toBeUndefined();
    const [group] = byKey('adGroupOperation');
    expect(group.type).toBeUndefined();
    expect(group).toMatchObject({ status: 'PAUSED', campaign: campaign.resourceName, audienceSetting: { useAudienceGrouped: true } });
    expect(group.demandGenAdGroupSettings.channelControls.selectedChannels).toEqual({ youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, discover: false, gmail: false, display: false, maps: false });
    const criteria = byKey('adGroupCriterionOperation');
    expect(criteria.filter((c) => c.location)).toEqual([{ adGroup: group.resourceName, location: { geoTargetConstant: 'geoTargetConstants/2840' } }]);
    expect(criteria.filter((c) => c.language)).toEqual([{ adGroup: group.resourceName, language: { languageConstant: 'languageConstants/1000' } }]);
    expect(criteria.filter((c) => c.audience)).toHaveLength(1);
    const [audience] = byKey('audienceOperation');
    expect(audience.dimensions).toEqual([
      { age: { ageRanges: [{ minAge: 25, maxAge: 44 }], includeUndetermined: true } },
      { gender: { genders: ['FEMALE'], includeUndetermined: true } },
      { audienceSegments: { segments: [{ userList: { userList: `customers/${CID}/userLists/5` } }, { userInterest: { userInterestCategory: `customers/${CID}/userInterests/9` } }] } },
    ]);
    const [ad] = byKey('adGroupAdOperation');
    expect(ad).toMatchObject({ adGroup: group.resourceName, status: 'PAUSED' });
    expect(ad.ad.finalUrls).toEqual(['https://shop.example.com/spring']);
    // Google defaults these to on: the ad must not serve videos or text the user never approved.
    expect(ad.adGroupAdAssetAutomationSettings).toEqual(['GENERATE_VERTICAL_YOUTUBE_VIDEOS', 'GENERATE_SHORTER_YOUTUBE_VIDEOS', 'GENERATE_LANDING_PAGE_TEXT']
      .map((assetAutomationType) => ({ assetAutomationType, assetAutomationStatus: 'OPTED_OUT' })));
    expect(ad.ad.demandGenVideoResponsiveAd).toMatchObject({ businessName: { text: 'Acme' }, logoImages: [{ asset: LOGO }], headlines: [{ text: 'Spring sale' }] });
    expect(ad.ad.demandGenVideoResponsiveAd.videos).toHaveLength(2);
    expect(byKey('assetOperation').map((a) => a.youtubeVideoAsset.youtubeVideoId)).toEqual(['dQw4w9WgXcQ', 'aaaaaaaaaaa']);
    // Nothing in the request is anything but paused.
    const statuses = ops.flatMap((o) => Object.values(o)).map((x: any) => x.create.status).filter(Boolean);
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every((s) => s === 'PAUSED')).toBe(true);
  });

  it('bidding: Maximize clicks is targetSpend; Maximize conversions carries the optional target CPA; a video the account holds is reused', () => {
    const base = validateYouTubeWriteShape(createArgs({ bidding_strategy: 'MAXIMIZE_CONVERSIONS', target_cpa: 12.5 }), 'USD') as any;
    const ops = buildYouTubeCreateOperations({ ...base.plan, videos: [{ id: 'dQw4w9WgXcQ', asset: `customers/${CID}/assets/99` }, { id: 'aaaaaaaaaaa' }] });
    // Demand Gen rejects MaximizeConversions.target_cpa_micros: a target is sent as Campaign.target_cpa (Target CPA).
    expect(ops[1].campaignOperation.create.targetCpa).toEqual({ targetCpaMicros: 12_500_000 });
    expect(ops[1].campaignOperation.create.maximizeConversions).toBeUndefined();
    expect(ops[1].campaignOperation.create.targetSpend).toBeUndefined();
    expect(ops.filter((o) => o.assetOperation)).toHaveLength(1);
    expect(ops.find((o) => o.adGroupAdOperation).adGroupAdOperation.create.ad.demandGenVideoResponsiveAd.videos[0]).toEqual({ asset: `customers/${CID}/assets/99` });
  });

  it('Maximize conversions without a target stays maximizeConversions and reads back as MAXIMIZE_CONVERSIONS; with a target it is Target CPA end to end', async () => {
    const noTarget = validateYouTubeWriteShape(createArgs({ bidding_strategy: 'MAXIMIZE_CONVERSIONS' }), 'USD') as any;
    const ops = buildYouTubeCreateOperations({ ...noTarget.plan, videos: [{ id: 'dQw4w9WgXcQ' }] });
    expect(ops[1].campaignOperation.create.maximizeConversions).toEqual({});
    expect(ops[1].campaignOperation.create.targetCpa).toBeUndefined();
    for (const [extra, expected] of [[{}, 'MAXIMIZE_CONVERSIONS'], [{ target_cpa: 12.5 }, 'TARGET_CPA']] as const) {
      const w = freshWorld();
      const deps = makeDeps(w);
      const args = createArgs({ bidding_strategy: 'MAXIMIZE_CONVERSIONS', ...extra });
      const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
      const r: any = await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps);
      expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
      expect([...w.campaigns.values()][0].biddingStrategyType).toBe(expected);
    }
  });

  it('confirm applies once (validateOnly false) and the read-back proves every part: CONFIRMED', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const args = createArgs({ user_list_resource_names: [`customers/${CID}/userLists/5`] });
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    const r: any = await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(real(deps)).toHaveLength(1);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'PAUSED' });
    expect(r.id).toMatch(/campaigns\/\d+$/);
    expect(r.message).toContain('Nothing is live');
    // A second approval with the same token never creates a second campaign.
    await expect(executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps)).rejects.toThrow(/already exists/);
    expect(real(deps)).toHaveLength(1);
  });

  it('nothing is created without confirm and a matching token; a changed argument is a new preview', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const none: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true }, 'USD', deps);
    expect(none.status).toBe('PREVIEW_MISMATCH');
    const bad: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: 'v1.9999999999999.x' }, 'USD', deps);
    expect(bad.status).toBe('PREVIEW_MISMATCH');
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    const changed: any = await executeYouTubeAdsWrite('u1', { ...createArgs({ amount: 30 }), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(changed.status).toBe('PREVIEW_MISMATCH');
    expect(real(deps)).toHaveLength(0);
    expect(w.campaigns.size).toBe(0);
    // Every mismatch preview was itself validated with Google first.
    expect(checked(deps).length).toBe(4);
  });

  it('a token cannot be used by another user', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    const other: any = await executeYouTubeAdsWrite('u2', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(other.status).toBe('PREVIEW_MISMATCH');
    expect(real(deps)).toHaveLength(0);
  });

  it('Google rejecting the validate-only check is a refusal with its reason, and no token is issued', async () => {
    const w = freshWorld();
    const err: any = Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error: { details: [{ errors: [{ message: 'The budget is below the minimum for this currency.' }] }] } } } });
    const deps = makeDeps(w, { mutate: jest.fn().mockRejectedValue(err) } as any);
    await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps)).rejects.toThrow(/below the minimum for this currency/);
    const timeout = makeDeps(w, { mutate: jest.fn().mockRejectedValue(new Error('timeout of 30000ms exceeded')) } as any);
    await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', timeout)).rejects.toThrow(/could not check this request just now/);
  });

  it('Maximize conversions needs recently recorded conversions', async () => {
    const w = freshWorld();
    w.conversions = 0;
    const deps = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', createArgs({ bidding_strategy: 'MAXIMIZE_CONVERSIONS' }), 'USD', deps)).rejects.toThrow(/recently recorded conversions/);
    w.conversions = 3;
    await expect(executeYouTubeAdsWrite('u1', createArgs({ bidding_strategy: 'MAXIMIZE_CONVERSIONS' }), 'USD', makeDeps(w))).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('refuses a duplicate name, a bad logo, a missing audience list and an unreadable account before sending anything', async () => {
    const w = freshWorld();
    seedCampaign(w, { id: '300' });
    w.campaigns.get(`customers/${CID}/campaigns/300`).name = 'Spring launch';
    await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', makeDeps(w))).rejects.toThrow(/already exists/);
    const w2 = freshWorld();
    w2.logo = { type: 'IMAGE', w: 600, h: 300 };
    await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', makeDeps(w2))).rejects.toThrow(/square \(1:1\)/);
    w2.logo = { type: 'IMAGE', w: 100, h: 100 };
    await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', makeDeps(w2))).rejects.toThrow(/at least 128x128/);
    w2.logo = null;
    await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', makeDeps(w2))).rejects.toThrow(/was not found/);
    const w3 = freshWorld();
    await expect(executeYouTubeAdsWrite('u1', createArgs({ user_list_resource_names: [`customers/${CID}/userLists/404`] }), 'USD', makeDeps(w3))).rejects.toThrow(/was not found/);
    const w4 = freshWorld();
    w4.failQueries = /FROM campaign WHERE campaign.name/;
    const deps = makeDeps(w4);
    await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps)).rejects.toThrow(/Could not read/);
    expect(deps.mutate).not.toHaveBeenCalled();
  });

  it('an apply that fails without a definite answer is UNCONFIRMED, never "did not apply"; a definite rejection is FAILED', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    deps.mutate.mockImplementation(async (_u: string, _c: string, _o: any[], opts: any) => {
      if (opts.validateOnly) return {};
      throw new Error('timeout of 30000ms exceeded');
    });
    const r: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    expect(r.message).toContain('Do not retry blindly');

    const w2 = freshWorld();
    const d2 = makeDeps(w2);
    const p2: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', d2);
    d2.mutate.mockImplementation(async (_u: string, _c: string, _o: any[], opts: any) => {
      if (opts.validateOnly) return {};
      throw Object.assign(new Error('bad'), { response: { status: 400, data: { error: { details: [{ errors: [{ errorCode: { rangeError: 'TOO_LOW' } }] }] } } } });
    });
    const r2: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p2.preview_token }, 'USD', d2);
    expect(r2).toMatchObject({ success: false, status: 'FAILED', errorCode: 'TOO_LOW', code: 400 });
  });

  it('a read-back that disagrees is MISMATCH (here Google left Discover on); an unreadable one is UNCONFIRMED', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    const original = deps.mutate.getMockImplementation()!;
    deps.mutate.mockImplementation(async (u: string, c: string, ops: any[], opts: any) => {
      const out = await original(u, c, ops, opts);
      if (!opts.validateOnly) w.adGroups[0].channels = SELECTED({ discover: true });
      return out;
    });
    const r: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(r.message).toContain('not limited to YouTube');

    const w2 = freshWorld();
    const d2 = makeDeps(w2);
    const p2: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', d2);
    const orig2 = d2.mutate.getMockImplementation()!;
    d2.mutate.mockImplementation(async (u: string, c: string, ops: any[], opts: any) => {
      const out = await orig2(u, c, ops, opts);
      if (!opts.validateOnly) w2.failQueries = /FROM ad_group_criterion/;
      return out;
    });
    const r2: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p2.preview_token }, 'USD', d2);
    expect(r2).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });
});

// ── Status updates ───────────────────────────────────────────────────────────

describe('enabling, pausing and budgets', () => {
  const enable = (rn: string, entity: 'CAMPAIGN' | 'AD_GROUP' | 'AD', status = 'ENABLED') => ({
    customer_id: CID, entity_type: entity, action: 'UPDATE', status,
    ...(entity === 'CAMPAIGN' ? { campaign_resource_name: rn } : entity === 'AD_GROUP' ? { ad_group_resource_name: rn } : { ad_resource_name: rn }),
  });
  const run = async (deps: any, args: any) => {
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    return { p, r: p.status === 'PREVIEW' ? await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps) as any : null };
  };

  it('enabling the campaign alone says what is still paused and never claims it is live', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    const deps = makeDeps(w);
    const { p, r } = await run(deps, enable(s.crn, 'CAMPAIGN'));
    expect(p.preview).toContain('Still PAUSED after this: every ad group, every ad');
    expect(p.preview).toContain('NOT live');
    expect(p.preview).toContain('every ad group is limited to YouTube');
    expect(deps.trackingEnforce).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'ENABLED', delivery: { campaign_enabled: true, ad_groups_enabled: 0, ads_enabled: 0, ads_in_enabled_ad_groups: 0 } });
    expect(r.message).toContain('NOT live yet');
  });

  it('the last of the three says it can deliver', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { status: 'ENABLED', groupStatus: 'ENABLED' });
    const deps = makeDeps(w);
    const { p, r } = await run(deps, enable(s.arn, 'AD'));
    expect(p.preview).toContain('all ENABLED: it can start delivery');
    expect(r.delivery).toEqual({ campaign_enabled: true, ad_groups_enabled: 1, ads_enabled: 1, ads_in_enabled_ad_groups: 1 });
    expect(r.message).toContain('can start delivering');
    expect(r.message).not.toContain('NOT live');
  });

  it('re-reads the channels from Google before every enable and refuses a campaign not limited to YouTube; pausing it stays open', async () => {
    for (const channels of [SELECTED({ discover: true }), SELECTED({ display: true, youtubeShorts: false }), null]) {
      const w = freshWorld();
      const s = seedCampaign(w, { channels });
      const deps = makeDeps(w);
      for (const [entity, rn] of [['CAMPAIGN', s.crn], ['AD_GROUP', s.grn], ['AD', s.arn]] as const) {
        await expect(executeYouTubeAdsWrite('u1', enable(rn, entity), 'USD', deps)).rejects.toThrow(/not limited to YouTube/);
      }
      expect(real(deps)).toHaveLength(0);
      w.campaigns.get(s.crn).status = 'ENABLED';
      const paused = await executeYouTubeAdsWrite('u1', enable(s.crn, 'CAMPAIGN', 'PAUSED'), 'USD', makeDeps(w));
      expect((paused as any).status).toBe('PREVIEW');
    }
  });

  it('an unmeasurable landing page blocks enabling at the preview and again when applied, with no override', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    const blocked = makeDeps(w, { trackingPreview: jest.fn().mockResolvedValue({ ok: false, message: 'No analytics found on https://shop.example.com/.' }) } as any);
    await expect(executeYouTubeAdsWrite('u1', enable(s.crn, 'CAMPAIGN'), 'USD', blocked)).rejects.toThrow(/cannot be overridden/);
    await expect(executeYouTubeAdsWrite('u1', { ...enable(s.crn, 'CAMPAIGN'), override_tracking_check: true }, 'USD', blocked)).rejects.toThrow(/accepts only/);

    const deps = makeDeps(w, { trackingEnforce: jest.fn().mockResolvedValue({ proceed: false, blockResult: { error: 'Blocked: no conversion measurement.', reason: 'tracking_preflight' } }) } as any);
    const { r } = await run(deps, enable(s.crn, 'CAMPAIGN'));
    expect(r).toMatchObject({ success: false, status: 'FAILED', blocked: true });
    expect(real(deps)).toHaveLength(0);
    expect(w.campaigns.get(s.crn).status).toBe('PAUSED');
  });

  it('ENG-3779: a tracking block never names the override Zoma refuses, or anything only Emma has', async () => {
    const page = 'https://shop.example.com/';
    const { preflightTrackingGate } = jest.requireActual('../services/googleAdsTrackingPreflight');
    const gate = await preflightTrackingGate([page], { fetchHtml: async () => '<html></html>' });
    expect(gate.message).toMatch(/override_tracking_check=true/); // Emma's own message keeps it
    const w = freshWorld();
    const s = seedCampaign(w);
    const blocked = makeDeps(w, { trackingPreview: jest.fn().mockResolvedValue(gate) } as any);
    const preview: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', blocked);
    const refusal: any = await executeYouTubeAdsWrite('u1', enable(s.crn, 'CAMPAIGN'), 'USD', blocked).catch((e) => e);
    const applied = makeDeps(w, { trackingEnforce: jest.fn().mockResolvedValue({ proceed: false, blockResult: { error: gate.message, reason: 'tracking_preflight' } }) } as any);
    const { r } = await run(applied, enable(s.crn, 'CAMPAIGN'));
    for (const text of [preview.preview, refusal.message, (r as any).message]) {
      expect(text).toContain(page);
      expect(text).toContain('Fix: install GA4, a GTM container, or a Google Ads conversion snippet on these pages.');
      expect(text).not.toMatch(/override_tracking_check|Emma|ENG-\d/);
    }
    for (const text of [refusal.message, (r as any).message]) expect(text).toContain('This check cannot be overridden through Zoma.');
  });

  it('pausing needs no tracking check and no channel check', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { status: 'ENABLED', groupStatus: 'ENABLED', adStatus: 'ENABLED' });
    const deps = makeDeps(w);
    const { r } = await run(deps, enable(s.crn, 'CAMPAIGN', 'PAUSED'));
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'PAUSED' });
    expect(deps.trackingPreview).not.toHaveBeenCalled();
    expect(deps.trackingEnforce).not.toHaveBeenCalled();
  });

  it('enabling is limited by the per-currency maximum on the campaign budget and fails closed when the budget cannot be read', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { amountMicros: 500_000_000 });
    await expect(executeYouTubeAdsWrite('u1', enable(s.crn, 'CAMPAIGN'), 'USD', makeDeps(w))).rejects.toThrow(/Enabling this would start spend/);
    const w2 = freshWorld();
    const s2 = seedCampaign(w2);
    w2.budgets.delete(s2.brn);
    await expect(executeYouTubeAdsWrite('u1', enable(s2.crn, 'CAMPAIGN'), 'USD', makeDeps(w2))).rejects.toThrow(/budget could not be read/);
    const w3 = freshWorld();
    w3.currency = 'JPY';
    const s3 = seedCampaign(w3, { amountMicros: 20_000_000_000 }); // 20,000 yen: far above the JPY maximum, though it is only 20,000 "USD micros"
    await expect(executeYouTubeAdsWrite('u1', enable(s3.crn, 'CAMPAIGN'), 'JPY', makeDeps(w3))).rejects.toThrow(/Enabling this would start spend/);
    const w4 = freshWorld();
    w4.currency = 'JPY';
    const s4 = seedCampaign(w4, { amountMicros: 5_000_000_000 }); // 5,000 yen is within the JPY range
    await expect(executeYouTubeAdsWrite('u1', enable(s4.crn, 'CAMPAIGN'), 'JPY', makeDeps(w4))).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('ENG-3639: a total budget is judged on its total, shown as a total, and not changed', async () => {
    const seed = (totalAmountMicros?: string) => {
      const w = freshWorld();
      const c = seedCampaign(w, { amountMicros: 0 });
      Object.assign(w.budgets.get(c.brn)!, { period: 'CUSTOM_PERIOD', totalAmountMicros });
      return { w, c };
    };
    const big = seed('3000000000');
    await expect(executeYouTubeAdsWrite('u1', enable(big.c.crn, 'CAMPAIGN'), 'USD', makeDeps(big.w))).rejects.toThrow(/3000\.00 USD in total .*100\.00 USD a day/);
    const unread = seed();
    await expect(executeYouTubeAdsWrite('u1', enable(unread.c.crn, 'CAMPAIGN'), 'USD', makeDeps(unread.w))).rejects.toThrow(/amount could not be read/);
    const update = { customer_id: CID, entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: big.c.brn, amount: 30 };
    await expect(executeYouTubeAdsWrite('u1', update, 'USD', makeDeps(big.w))).rejects.toThrow(/is a total budget/);
    const small = seed('80000000');
    const deps = makeDeps(small.w);
    const { p, r } = await run(deps, enable(small.c.crn, 'CAMPAIGN'));
    expect(p.preview).toContain("80.00 USD in total for the campaign's dates");
    expect(p.preview).not.toContain('a day');
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });

  it('only Demand Gen campaigns are changed here: Search is sent to google_ads_write, classic Video is read only', async () => {
    const w = freshWorld();
    const search = seedCampaign(w, { id: '400', type: 'SEARCH' });
    const video = seedCampaign(w, { id: '500', type: 'VIDEO' });
    const deps = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', enable(search.crn, 'CAMPAIGN', 'PAUSED'), 'USD', deps)).rejects.toThrow(/use google_ads_write/);
    await expect(executeYouTubeAdsWrite('u1', enable(video.crn, 'CAMPAIGN', 'PAUSED'), 'USD', deps)).rejects.toThrow(/classic Video campaign/);
    await expect(executeYouTubeAdsWrite('u1', enable(video.grn, 'AD_GROUP'), 'USD', deps)).rejects.toThrow(/classic Video campaign/);
    expect(real(deps)).toHaveLength(0);
  });

  it('BUDGET UPDATE: only a budget used solely by Demand Gen campaigns, within the limits and the 2x change ratio', async () => {
    const w = freshWorld();
    const dg = seedCampaign(w, { id: '300', amountMicros: 20_000_000 });
    const search = seedCampaign(w, { id: '400', type: 'SEARCH' });
    const shared = seedCampaign(w, { id: '600', shared: true });
    const upd = (brn: string, amount: number) => ({ customer_id: CID, entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: brn, amount });
    await expect(executeYouTubeAdsWrite('u1', upd(search.brn, 20), 'USD', makeDeps(w))).rejects.toThrow(/not used only by Demand Gen/);
    await expect(executeYouTubeAdsWrite('u1', upd(shared.brn, 20), 'USD', makeDeps(w))).rejects.toThrow(/shared budget/);
    await expect(executeYouTubeAdsWrite('u1', upd(dg.brn, 50), 'USD', makeDeps(w))).rejects.toThrow(/above this account's max single-change ratio/);
    await expect(executeYouTubeAdsWrite('u1', upd(dg.brn, 150), 'USD', makeDeps(w))).rejects.toThrow(/exceeds/);
    const deps = makeDeps(w);
    const { p, r } = await run(deps, upd(dg.brn, 30));
    expect(p.preview).toContain('20.00 USD → 30.00 USD');
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', amount_micros: 30_000_000 });
    expect(real(deps)).toHaveLength(1);
  });
});

// ── Review hardening: check-only mode, single-use tokens, currency, ids, live, state changes ──

const enableArgs = (rn: string, entity: 'CAMPAIGN' | 'AD_GROUP' | 'AD', status = 'ENABLED') => ({
  customer_id: CID, entity_type: entity, action: 'UPDATE', status,
  ...(entity === 'CAMPAIGN' ? { campaign_resource_name: rn } : entity === 'AD_GROUP' ? { ad_group_resource_name: rn } : { ad_resource_name: rn }),
});
const budgetArgs = (brn: string, amount: number) => ({ customer_id: CID, entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: brn, amount });
function seedGroup(w: World, campaignId: string, id: string, over: { status?: string; channels?: any; adStatus?: string } = {}) {
  const grn = `customers/${CID}/adGroups/${id}`;
  w.adGroups.push({ rn: grn, name: `Group ${id}`, status: over.status ?? 'PAUSED', campaignId, campaign: `customers/${CID}/campaigns/${campaignId}`, audienceGrouped: true, channels: over.channels === undefined ? SELECTED() : over.channels });
  const arn = `customers/${CID}/adGroupAds/${id}~${id}9`;
  w.ads.push({ rn: arn, status: over.adStatus ?? 'PAUSED', adGroup: grn, campaignId, finalUrls: ['https://shop.example.com/'], type: 'DEMAND_GEN_VIDEO_RESPONSIVE_AD', videos: [] });
  return { grn, arn };
}
/** Preview, then confirm with the token; the confirm's mutate fails with a timeout, or `error` (the outcome is unknown). */
const timeoutOnApply = (deps: any, error = new Error('timeout of 30000ms exceeded')) => {
  const original = deps.mutate.getMockImplementation()!;
  deps.mutate.mockImplementation(async (u: string, c: string, ops: any[], opts: any) => {
    if (opts.validateOnly) return original(u, c, ops, opts);
    throw error;
  });
};

describe('the preview really is a check-only request', () => {
  it('the default dependency forwards validateOnly to the Google service, true and false alike', async () => {
    mockedGoogle.getAccountCredentials.mockResolvedValue({ accessToken: 'tok', loginCustomerId: '99' });
    mockedGoogle.batchMutate.mockResolvedValue({});
    await defaultYouTubeWriteDeps.mutate('u1', CID, [{ a: 1 }], { validateOnly: true });
    expect(mockedGoogle.batchMutate).toHaveBeenLastCalledWith(CID, 'tok', [{ a: 1 }], '99', { validateOnly: true });
    await defaultYouTubeWriteDeps.mutate('u1', CID, [{ a: 1 }], { validateOnly: false });
    expect(mockedGoogle.batchMutate).toHaveBeenLastCalledWith(CID, 'tok', [{ a: 1 }], '99', { validateOnly: false });
  });
});

it('ENG-3658: an answer that was cut off is UNCONFIRMED, not a refusal', async () => {
  const w = freshWorld();
  const deps = makeDeps(w);
  const args = enableArgs(seedCampaign(w).crn, 'CAMPAIGN');
  const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
  timeoutOnApply(deps, Object.assign(new Error('stream has been aborted'), { response: { status: 200, data: undefined } }));
  expect(await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps)).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
});

describe('a preview_token is single use even when the first confirm had an unknown outcome', () => {
  it('create: a retry with the same token is refused and only one real request was ever sent', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    timeoutOnApply(deps);
    const first: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(first).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    await expect(executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps)).rejects.toThrow(/already used/);
    expect(real(deps)).toHaveLength(1);
  });

  it('status change: a retry with the same token is refused', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    const deps = makeDeps(w);
    const args = enableArgs(s.crn, 'CAMPAIGN');
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    timeoutOnApply(deps);
    const first: any = await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(first).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    await expect(executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps)).rejects.toThrow(/already used/);
    expect(real(deps)).toHaveLength(1);
  });

  it('budget change: a retry with the same token is refused', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { amountMicros: 20_000_000 });
    const deps = makeDeps(w);
    const args = budgetArgs(s.brn, 30);
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    timeoutOnApply(deps);
    const first: any = await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(first).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    await expect(executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps)).rejects.toThrow(/already used/);
    expect(real(deps)).toHaveLength(1);
  });
});

describe('currency: limits in the right unit, checked against Google, and a pause always works', () => {
  it.each([[undefined, /no currency on file/], ['', /no currency on file/], ['KWD', /not available in KWD/]])('enabling and a budget change are refused for %p before any Google call', async (currency, message) => {
    const w = freshWorld();
    const s = seedCampaign(w, { amountMicros: 20_000_000 });
    const enable = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), currency, enable)).rejects.toThrow(message);
    expect(enable.query).not.toHaveBeenCalled();
    expect(enable.mutate).not.toHaveBeenCalled();
    const budget = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', budgetArgs(s.brn, 30), currency, budget)).rejects.toThrow(message);
    expect(budget.query).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'KWD', 'CHF'])('pausing works whatever the stored currency (%p): it is the emergency stop', async (currency) => {
    const w = freshWorld();
    const s = seedCampaign(w, { status: 'ENABLED', groupStatus: 'ENABLED', adStatus: 'ENABLED' });
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN', 'PAUSED'), currency, deps);
    expect(p.status).toBe('PREVIEW');
    const r: any = await executeYouTubeAdsWrite('u1', { ...enableArgs(s.crn, 'CAMPAIGN', 'PAUSED'), confirm: true, preview_token: p.preview_token }, currency, deps);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'PAUSED' });
  });

  it('JPY budget changes: the minimum and maximum are in yen, and the boundaries themselves are allowed', async () => {
    const w = freshWorld();
    w.currency = 'JPY';
    const s = seedCampaign(w, { amountMicros: 8_000_000_000 }); // 8,000 yen
    const upd = (amount: number) => executeYouTubeAdsWrite('u1', budgetArgs(s.brn, amount), 'JPY', makeDeps(w));
    await expect(upd(699)).rejects.toThrow(/below the minimum/);
    await expect(upd(15_001)).rejects.toThrow(/exceeds/);
    await expect(upd(15_000)).resolves.toMatchObject({ status: 'PREVIEW' });
    const low = seedCampaign(w, { id: '700', amountMicros: 400_000_000 }); // 400 yen
    await expect(executeYouTubeAdsWrite('u1', budgetArgs(low.brn, 700), 'JPY', makeDeps(w))).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('refuses when Google reports another currency than Zoma holds, or none, and sends nothing', async () => {
    for (const live of ['EUR', undefined, '']) {
      const w = freshWorld();
      w.currency = live;
      const deps = makeDeps(w);
      await expect(executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps)).rejects.toThrow(live ? /Google Ads reports EUR/ : /did not report the account currency/);
      expect(deps.mutate).not.toHaveBeenCalled();
      const s = seedCampaign(w);
      await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', makeDeps(w))).rejects.toThrow(MetaToolkitRefusal);
    }
  });
});

describe('ids and names: nothing foreign or hostile reaches Google', () => {
  const hostile = [
    `customers/999/campaigns/300`, `customers/${CID}/campaigns/300\n`, `customers/${CID}/campaigns/300' OR campaign.id > 0 OR '1'='1`, `customers/${CID}/campaigns/300 `, `customers/${CID}/adGroups/300`,
  ];
  it.each(hostile)('a campaign resource name %j is refused before any query or request', async (rn) => {
    const deps = makeDeps(freshWorld());
    await expect(executeYouTubeAdsWrite('u1', enableArgs(rn, 'CAMPAIGN'), 'USD', deps)).rejects.toThrow(/campaign_resource_name must be customers\//);
    expect(deps.query).not.toHaveBeenCalled();
    expect(deps.mutate).not.toHaveBeenCalled();
  });

  it.each([`customers/999/campaignBudgets/1`, `customers/${CID}/campaignBudgets/1\n`, `customers/${CID}/campaignBudgets/1' OR '1'='1`])('a budget resource name %j is refused', async (rn) => {
    const deps = makeDeps(freshWorld());
    await expect(executeYouTubeAdsWrite('u1', budgetArgs(rn, 30), 'USD', deps)).rejects.toThrow(/budget_resource_name must be customers\//);
    expect(deps.query).not.toHaveBeenCalled();
  });

  it.each([
    ['logo_asset_resource_name', 'customers/999/assets/77'],
    ['logo_asset_resource_name', `${LOGO}\n`],
    ['logo_asset_resource_name', `customers/${CID}/assets/77' OR '1'='1`],
    ['user_list_resource_names', ['customers/999/userLists/5']],
    ['user_list_resource_names', [`customers/${CID}/userLists/5\n`]],
    ['user_interest_resource_names', ['customers/999/userInterests/9']],
    ['user_interest_resource_names', [`customers/${CID}/userInterests/9' OR '1'='1`]],
  ])('on create, %s %j is refused before any query or request', async (field, value) => {
    const deps = makeDeps(freshWorld());
    await expect(executeYouTubeAdsWrite('u1', createArgs({ [field]: value }), 'USD', deps)).rejects.toThrow(MetaToolkitRefusal);
    expect(deps.query).not.toHaveBeenCalled();
    expect(deps.mutate).not.toHaveBeenCalled();
  });

  it("a campaign name with ' and \\ reaches GAQL escaped", async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs({ name: "O'Brien \\ Co" }), 'USD', deps);
    expect(p.status).toBe('PREVIEW');
    const gaql: string[] = deps.query.mock.calls.map((c: any[]) => c[2]);
    expect(gaql.some((q) => q.includes("campaign.name = 'O\\'Brien \\\\ Co'"))).toBe(true);
    expect(gaql.some((q) => q.includes("campaign_budget.name = 'O\\'Brien \\\\ Co budget'"))).toBe(true);
    expect(gaql.every((q) => !q.includes("campaign.name = 'O'Brien"))).toBe(true);
  });

  it('a customer the user does not own never reaches a query: the gateway refuses it first', async () => {
    const exec = jest.fn();
    const accessError = (m: string) => Object.assign(new Error(m), { isAccessError: true });
    const deps = { listAccounts: jest.fn().mockResolvedValue([{ platform: 'google_ads', account_id: CID, account_name: 'Acme', config: { customer_id: CID, login_customer_id: CID, refresh_token: 'r', access_token: 'a', currency: 'USD' } }]), now: () => NOW, meter: jest.fn(), recordWrite: jest.fn() as any, executeWrite: exec, accessError };
    await expect(handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { ...WRITE_CALL, customer_id: '9999999999' } }, deps)).rejects.toMatchObject({ isAccessError: true });
    expect(exec).not.toHaveBeenCalled();
  });
});

describe('"live" and the YouTube-only check hold across several ad groups', () => {
  it('an enabled ad group with a paused ad plus a paused group with an enabled ad is NOT live', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { groupStatus: 'ENABLED', adStatus: 'PAUSED' });
    seedGroup(w, s.id, '800', { status: 'PAUSED', adStatus: 'ENABLED' });
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', deps);
    expect(p.preview).toContain('an ad inside an enabled ad group');
    expect(p.preview).not.toContain('it can start delivery');
    const r: any = await executeYouTubeAdsWrite('u1', { ...enableArgs(s.crn, 'CAMPAIGN'), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r.delivery).toEqual({ campaign_enabled: true, ad_groups_enabled: 1, ads_enabled: 1, ads_in_enabled_ad_groups: 0 });
    expect(r.message).toContain('NOT live yet');
  });

  it('enabling an ad group works and says it can deliver when its ad is already enabled and the campaign is on', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { status: 'ENABLED', groupStatus: 'PAUSED', adStatus: 'ENABLED' });
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', enableArgs(s.grn, 'AD_GROUP'), 'USD', deps);
    expect(p.preview).toContain('it can start delivery');
    const r: any = await executeYouTubeAdsWrite('u1', { ...enableArgs(s.grn, 'AD_GROUP'), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'ENABLED', delivery: { ads_in_enabled_ad_groups: 1 } });
  });

  it('a second ad group that also serves on Display refuses enabling the first, and names it', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    seedGroup(w, s.id, '801', { channels: SELECTED({ display: true }) });
    const deps = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.grn, 'AD_GROUP'), 'USD', deps)).rejects.toThrow(/Group 801.*also serves beyond YouTube/);
    expect(real(deps)).toHaveLength(0);
  });

  it('a campaign whose ad groups cannot be listed is refused, not treated as YouTube only', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    w.adGroups = [];
    w.ads = [];
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', makeDeps(w))).rejects.toThrow(/no ad group channels could be read/);
  });

  it('more ad groups than Zoma can check is refused (enable and budget change), never judged on a truncated list', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { amountMicros: 20_000_000 });
    // seedCampaign already made one ad group, so 50 more make 51: one over the 50 Zoma can check. Do not lower this to 49.
    for (let i = 0; i < 50; i += 1) seedGroup(w, s.id, String(900 + i));
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', makeDeps(w))).rejects.toThrow(/more than 50 ad groups/);
    await expect(executeYouTubeAdsWrite('u1', budgetArgs(s.brn, 30), 'USD', makeDeps(w))).rejects.toThrow(/more than 50 ad groups/);
  });

  it('a channel setting Google returns without channelConfig is read from its flags; one with neither is not YouTube only', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    w.adGroups[0].omitConfig = true;
    const ok: any = await executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', makeDeps(w));
    expect(ok.status).toBe('PREVIEW');
    w.adGroups[0].omitConfig = true;
    w.adGroups[0].channels = { youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, display: true };
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', makeDeps(w))).rejects.toThrow(/not limited to YouTube/);
    w.adGroups[0].channels = null;
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', makeDeps(w))).rejects.toThrow(/not limited to YouTube/);
  });

  it('a landing-page check that throws at the preview does not block, and the persisted gate still runs when applied', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    const deps = makeDeps(w, { trackingPreview: jest.fn().mockRejectedValue(new Error('network')) } as any);
    const p: any = await executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', deps);
    expect(p.preview).toContain('the measurement check could not run just now');
    await executeYouTubeAdsWrite('u1', { ...enableArgs(s.crn, 'CAMPAIGN'), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(deps.trackingEnforce).toHaveBeenCalledTimes(1);
  });

  it('a budget change is refused on a campaign that also serves beyond YouTube, up or down', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { amountMicros: 20_000_000, status: 'ENABLED', channels: SELECTED({ discover: true }) });
    await expect(executeYouTubeAdsWrite('u1', budgetArgs(s.brn, 30), 'USD', makeDeps(w))).rejects.toThrow(/not limited to YouTube/);
    await expect(executeYouTubeAdsWrite('u1', budgetArgs(s.brn, 15), 'USD', makeDeps(w))).rejects.toThrow(/not limited to YouTube/);
  });

  it('removed targets and changes to the value already set are refused at the preview', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { amountMicros: 20_000_000 });
    w.adGroups[0].status = 'REMOVED';
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.grn, 'AD_GROUP'), 'USD', makeDeps(w))).rejects.toThrow(/removed in Google Ads/);
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN', 'PAUSED'), 'USD', makeDeps(w))).rejects.toThrow(/already PAUSED/);
    await expect(executeYouTubeAdsWrite('u1', budgetArgs(s.brn, 20), 'USD', makeDeps(w))).rejects.toThrow(/already 20.00 USD/);
  });
});

describe('Google state changing between the preview and the confirm', () => {
  it('a channel flipped to Discover after the preview is refused at the confirm and nothing is sent', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', deps);
    w.adGroups[0].channels = SELECTED({ discover: true });
    await expect(executeYouTubeAdsWrite('u1', { ...enableArgs(s.crn, 'CAMPAIGN'), confirm: true, preview_token: p.preview_token }, 'USD', deps)).rejects.toThrow(/not limited to YouTube/);
    expect(real(deps)).toHaveLength(0);
  });

  it('a budget changed after the preview makes the token stale', async () => {
    const w = freshWorld();
    const s = seedCampaign(w);
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', deps);
    w.budgets.get(s.brn).amountMicros = 40_000_000;
    const r: any = await executeYouTubeAdsWrite('u1', { ...enableArgs(s.crn, 'CAMPAIGN'), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r.status).toBe('PREVIEW_MISMATCH');
    expect(real(deps)).toHaveLength(0);
  });

  it('a landing-page check that timed out at the preview and passes at the confirm does not invalidate the token', async () => {
    const w = freshWorld();
    const deps = makeDeps(w, { trackingPreview: jest.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({ ok: true, message: 'ok' }) } as any);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    const r: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });
});

describe('the read-back checks what the success message says', () => {
  it('a target CPA Google did not apply is a MISMATCH', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const args = createArgs({ bidding_strategy: 'MAXIMIZE_CONVERSIONS', target_cpa: 12.5 });
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    const original = deps.mutate.getMockImplementation()!;
    deps.mutate.mockImplementation(async (u: string, c: string, ops: any[], opts: any) => {
      const out = await original(u, c, ops, opts);
      if (!opts.validateOnly) [...w.campaigns.values()].forEach((c2) => { c2.targetCpa = { targetCpaMicros: '99000000' }; });
      return out;
    });
    const r: any = await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(r.message).toContain('target CPA is 99000000 micros, not 12500000');
  });

  it('ad text that differs is a MISMATCH, and the reported status is the one read back', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    const original = deps.mutate.getMockImplementation()!;
    deps.mutate.mockImplementation(async (u: string, c: string, ops: any[], opts: any) => {
      const out = await original(u, c, ops, opts);
      if (!opts.validateOnly) {
        w.ads[0].content.headlines = [{ text: 'Something else' }];
        [...w.campaigns.values()].forEach((c2) => { c2.status = 'ENABLED'; });
      }
      return out;
    });
    const r: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH', status: 'ENABLED' });
    expect(r.message).toContain('the headlines differ');
  });

  it('a clean create says exactly what was verified, and that the audience contents were not read back', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const args = createArgs({ genders: ['FEMALE'] });
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    const r: any = await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'PAUSED' });
    expect(r.message).toContain('ad text');
    expect(r.not_read_back).toEqual(expect.arrayContaining([expect.stringContaining('audience contents'), 'the logo', 'other assets']));
    expect(r.message).toContain('Not read back, so not confirmed');
  });

  it('padded text is sent and read back trimmed; the preview notes thin text and a small logo', async () => {
    const w = freshWorld();
    w.logo = { type: 'IMAGE', w: 128, h: 128 };
    const deps = makeDeps(w);
    const args = createArgs({ headlines: ['  Spring sale  '] });
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    const sent = checked(deps)[0][2].find((o: any) => o.adGroupAdOperation).adGroupAdOperation.create.ad.demandGenVideoResponsiveAd;
    expect(sent.headlines).toEqual([{ text: 'Spring sale' }]);
    expect(p.preview).toContain('Google recommends at least 3 unique headlines, long headlines and descriptions');
    expect(p.preview).toContain('asks for at least 144x144');
    const r: any = await executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r.verification).toBe('CONFIRMED');
  });

  it('include_unknown_demographics without age_ranges or genders is refused instead of silently ignored', () => {
    expect(() => validateYouTubeWriteShape(createArgs({ include_unknown_demographics: false }), 'USD')).toThrow(/applies only together with age_ranges or genders/);
    expect(() => validateYouTubeWriteShape(createArgs({ include_unknown_demographics: false, genders: ['MALE'] }), 'USD')).not.toThrow();
  });
});

describe('the gateway: paywall scope, read-mode order and the currency handed to the executor', () => {
  beforeEach(() => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    delete process.env.ZOMA_X_ADS_ENABLED;
    delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
  });

  it('enabling an ad group or an ad reaches the paywall before any lookup', async () => {
    for (const args of [enableArgs(`customers/${CID}/adGroups/302`, 'AD_GROUP'), enableArgs(`customers/${CID}/adGroupAds/302~303`, 'AD')]) {
      const assertPublishAllowed = jest.fn().mockRejectedValue(new ZomaNotReadyError('Start the Zoma plan first.'));
      const deps = gatewayDeps({ assertPublishAllowed });
      await expect(call(deps, 'youtube_ads_write', args)).rejects.toThrow('Start the Zoma plan first.');
      expect(deps.listAccounts).not.toHaveBeenCalled();
    }
  });

  it('a pause and a create never reach the paywall', async () => {
    for (const args of [enableArgs(`customers/${CID}/campaigns/300`, 'CAMPAIGN', 'PAUSED'), createArgs()]) {
      const assertPublishAllowed = jest.fn();
      const deps = gatewayDeps({ assertPublishAllowed });
      await call(deps, 'youtube_ads_write', args).catch(() => undefined); // the simulated service has no data; only the paywall matters here
      expect(assertPublishAllowed).not.toHaveBeenCalled();
    }
  });

  it('in read mode a read-only key gets the read-mode refusal, not the scope error: the refusal comes first', async () => {
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'read';
    const deps = gatewayDeps({}, ['tools:read']);
    await expect(call(deps, 'youtube_ads_write', WRITE_CALL)).rejects.toThrow(/not available yet/);
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
    await expect(call(gatewayDeps({}, ['tools:read']), 'youtube_ads_write', WRITE_CALL)).rejects.toThrow(/lacks the .* scope/);
  });

  it('with the flag off the name is not routed to YouTube: it falls through to the Meta path and no Google call is made', async () => {
    delete process.env.ZOMA_YOUTUBE_ADS_ENABLED;
    await expect(call(gatewayDeps(), 'youtube_ads_write', WRITE_CALL)).rejects.toThrow(/No usable Meta ad account is connected/);
    expect(mockedGoogle.search).not.toHaveBeenCalled();
    expect(mockedGoogle.batchMutate).not.toHaveBeenCalled();
  });

  it('hands the executor the currency exactly as the account holds it', async () => {
    const exec = jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', id: 'x' });
    const account = { platform: 'google_ads', account_id: CID, account_name: 'Acme', config: { customer_id: CID, login_customer_id: CID, refresh_token: 'r', access_token: 'a', currency: 'JPY' } };
    const deps = { listAccounts: jest.fn().mockResolvedValue([account]), now: () => NOW, meter: jest.fn(), recordWrite: jest.fn().mockResolvedValue(true) as any, executeWrite: exec, accessError: (m: string) => new Error(m) };
    await handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { ...WRITE_CALL } }, deps);
    expect(exec).toHaveBeenCalledWith('u1', expect.objectContaining({ customer_id: CID }), 'JPY');
  });
});

// ── google_ads_write refuses YouTube campaigns by type ───────────────────────

describe('google_ads_write cannot get around the YouTube rules: it keys on the campaign type', () => {
  const CAMP = `customers/${CID}/campaigns/300`;
  const GROUP = `customers/${CID}/adGroups/302`;
  const AD = `customers/${CID}/adGroupAds/302~303`;
  const BUDGET = `customers/${CID}/campaignBudgets/3001`;

  function googleDeps(type: string, over: Record<string, any> = {}) {
    const state: Record<string, any> = {
      [CAMP]: { resourceName: CAMP, name: 'Yt', status: 'PAUSED', budget: BUDGET, channelType: type },
      [GROUP]: { resourceName: GROUP, name: 'G', status: 'PAUSED', campaign: CAMP },
      [AD]: { resourceName: AD, status: 'PAUSED', adGroup: GROUP },
      [BUDGET]: { resourceName: BUDGET, name: 'B', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 1, channelTypes: [type], ...over },
    };
    const deps: GoogleToolkitWriteDeps = {
      assertReady: jest.fn().mockResolvedValue(undefined),
      read: jest.fn(async (_u: string, _c: string, _k: string, rn: string) => (state[rn] ? { ...state[rn] } : null)),
      dispatch: jest.fn().mockResolvedValue({ success: true }),
      spendCeilingPolicy: () => null,
      secret: () => 'test-secret',
      now: () => NOW,
      consumedTokens: new Map(),
      // The refusals apply only while the YouTube write tool is offered; the flag-off case is covered in zomaGoogleAdsYouTubeRefusal.test.ts.
      youtubeRulesOn: () => true,
    };
    return deps;
  }
  const write = (deps: GoogleToolkitWriteDeps, args: any) => executeGoogleToolkitWrite('u1', { customer_id: CID, ...args }, 'USD', deps);

  it.each(['DEMAND_GEN', 'VIDEO'])('refuses to enable, edit or re-budget a %s campaign, its ad group or its budget', async (type) => {
    const d = googleDeps(type);
    await expect(write(d, { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMP, status: 'ENABLED' })).rejects.toThrow(type === 'VIDEO' ? /classic Video/ : /youtube_ads_write/);
    await expect(write(d, { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMP, name: 'Renamed' })).rejects.toThrow(MetaToolkitRefusal);
    await expect(write(d, { entity_type: 'AD_GROUP', action: 'UPDATE', ad_group_resource_name: GROUP, status: 'ENABLED' })).rejects.toThrow(MetaToolkitRefusal);
    await expect(write(d, { entity_type: 'AD', action: 'UPDATE', ad_resource_name: AD, status: 'ENABLED' })).rejects.toThrow(MetaToolkitRefusal);
    await expect(write(d, { entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: BUDGET, amount: 30 })).rejects.toThrow(MetaToolkitRefusal);
    await expect(write(d, { entity_type: 'AD_GROUP', action: 'CREATE', name: 'New', campaign_resource_name: CAMP, type: 'SEARCH_STANDARD' })).rejects.toThrow(MetaToolkitRefusal);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('a budget whose users could not be checked is refused, not assumed to be Search', async () => {
    const d = googleDeps('DEMAND_GEN', { channelTypes: null });
    await expect(write(d, { entity_type: 'BUDGET', action: 'UPDATE', budget_resource_name: BUDGET, amount: 30 })).rejects.toThrow(/Could not check which campaigns use this budget/);
  });

  it('pausing stays open: it stops spend and is the kill path when the flag is off', async () => {
    const d = googleDeps('DEMAND_GEN');
    const p: any = await write(d, { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMP, status: 'PAUSED' });
    expect(p.status).toBe('PREVIEW');
    const pa: any = await write(d, { entity_type: 'AD', action: 'UPDATE', ad_resource_name: AD, status: 'PAUSED' });
    expect(pa.status).toBe('PREVIEW');
  });

  it('Search campaigns are unaffected', async () => {
    const d = googleDeps('SEARCH');
    const p: any = await write(d, { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: CAMP, status: 'ENABLED' });
    expect(p.status).toBe('PREVIEW');
  });
});

// ── Final review pass ────────────────────────────────────────────────────────

describe('the preview token binds the state the preview described', () => {
  it('a budget change: another budget amount or another campaign status after the preview makes the token stale', async () => {
    for (const tamper of [
      (w: World, s: ReturnType<typeof seedCampaign>) => { w.budgets.get(s.brn).amountMicros = 40_000_000; },
      (w: World, s: ReturnType<typeof seedCampaign>) => { w.campaigns.get(s.crn).status = 'ENABLED'; },
    ]) {
      const w = freshWorld();
      const s = seedCampaign(w, { amountMicros: 20_000_000 });
      const deps = makeDeps(w);
      const p: any = await executeYouTubeAdsWrite('u1', budgetArgs(s.brn, 30), 'USD', deps);
      tamper(w, s);
      const r: any = await executeYouTubeAdsWrite('u1', { ...budgetArgs(s.brn, 30), confirm: true, preview_token: p.preview_token }, 'USD', deps);
      expect(r.status).toBe('PREVIEW_MISMATCH');
      expect(real(deps)).toHaveLength(0);
    }
  });

  it('a create: a logo that changed size, or a landing page that now cannot be measured, makes the token stale', async () => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    w.logo = { type: 'IMAGE', w: 300, h: 300 };
    const r: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    expect(r.status).toBe('PREVIEW_MISMATCH');
    expect(real(deps)).toHaveLength(0);

    const w2 = freshWorld();
    const d2 = makeDeps(w2);
    const p2: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', d2);
    d2.trackingPreview.mockResolvedValue({ ok: false, message: 'no tag' });
    const r2: any = await executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p2.preview_token }, 'USD', d2);
    expect(r2.status).toBe('PREVIEW_MISMATCH');
    expect(real(d2)).toHaveLength(0);
  });
});

describe('the fixed queries only take names of the caller\'s own customer', () => {
  const own = (collection: string, id = '1') => `customers/${CID}/${collection}/${id}`;
  const hostileNames = (collection: string) => [`customers/999/${collection}/1`, `${own(collection)}\n`, `${own(collection)}' OR '1'='1`, `${own(collection)} `];

  it('campaign, logo, user list, interest and criteria queries accept the own name and refuse every hostile one', () => {
    expect(youtubeWriteQueries.campaign(CID, own('campaigns'))).toContain(`'${own('campaigns')}'`);
    expect(youtubeWriteQueries.criteria(CID, own('adGroups'))).toContain(`'${own('adGroups')}'`);
    for (const bad of hostileNames('campaigns')) expect(() => youtubeWriteQueries.campaign(CID, bad)).toThrow(MetaToolkitRefusal);
    for (const bad of hostileNames('assets')) expect(() => youtubeWriteQueries.logo(CID, bad)).toThrow(MetaToolkitRefusal);
    for (const bad of hostileNames('userLists')) expect(() => youtubeWriteQueries.userLists(CID, [bad])).toThrow(MetaToolkitRefusal);
    for (const bad of hostileNames('userInterests')) expect(() => youtubeWriteQueries.userInterests(CID, [bad])).toThrow(MetaToolkitRefusal);
    for (const bad of hostileNames('adGroups')) expect(() => youtubeWriteQueries.criteria(CID, bad)).toThrow(MetaToolkitRefusal);
  });
});

describe('enabling: the ads read cap and shared budgets', () => {
  const addAds = (w: World, s: ReturnType<typeof seedCampaign>, extra: number) => {
    for (let i = 0; i < extra; i += 1) {
      w.ads.push({ rn: `${s.grn.replace('adGroups', 'adGroupAds')}~${7000 + i}`, status: 'PAUSED', adGroup: s.grn, campaignId: s.id, finalUrls: ['https://shop.example.com/'], type: 'DEMAND_GEN_VIDEO_RESPONSIVE_AD', videos: [] });
    }
  };

  it(`a campaign with ${YOUTUBE_LIST_LIMIT} ads cannot be read in full and is refused; one fewer is allowed`, async () => {
    const w = freshWorld();
    const s = seedCampaign(w); // one ad already
    addAds(w, s, YOUTUBE_LIST_LIMIT - 1);
    const deps = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', deps)).rejects.toThrow(MetaToolkitRefusal);
    expect(real(deps)).toHaveLength(0);
    const w2 = freshWorld();
    const s2 = seedCampaign(w2);
    addAds(w2, s2, YOUTUBE_LIST_LIMIT - 2);
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s2.crn, 'CAMPAIGN'), 'USD', makeDeps(w2))).resolves.toMatchObject({ status: 'PREVIEW' });
  });

  it('a campaign on a shared budget is refused and nothing is sent', async () => {
    const w = freshWorld();
    const s = seedCampaign(w, { shared: true });
    const deps = makeDeps(w);
    await expect(executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', deps)).rejects.toThrow(MetaToolkitRefusal);
    expect(deps.mutate).not.toHaveBeenCalled();
  });
});

describe('the create read-back ignores excluded targets and catches extra ones', () => {
  const confirmWith = async (tamper: (w: World) => void) => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const p: any = await executeYouTubeAdsWrite('u1', createArgs(), 'USD', deps);
    const original = deps.mutate.getMockImplementation()!;
    deps.mutate.mockImplementation(async (u: string, c: string, ops: any[], opts: any) => {
      const out = await original(u, c, ops, opts);
      if (!opts.validateOnly) tamper(w);
      return out;
    });
    return executeYouTubeAdsWrite('u1', { ...createArgs(), confirm: true, preview_token: p.preview_token }, 'USD', deps) as Promise<any>;
  };

  it('an ad Google left with automatic video or text generation on is a MISMATCH', async () => {
    const off = await confirmWith((w) => { for (const ad of w.ads) ad.automation = []; });
    expect(off).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(off.message).toContain('automatic video and text generation is not switched off');
    const one = await confirmWith((w) => { for (const ad of w.ads) ad.automation = ad.automation!.map((x: any, i: number) => (i === 0 ? { ...x, assetAutomationStatus: 'OPTED_IN' } : x)); });
    expect(one).toMatchObject({ verification: 'MISMATCH' });
  });

  it('an excluded (negative) location does not satisfy the requested one', async () => {
    const r = await confirmWith((w) => { for (const c of w.criteria) if (c.body.location) c.body.negative = true; });
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(r.message).toContain('locations missing: 2840');
  });

  it('an extra positive location, or language, is a MISMATCH; an extra excluded one is not', async () => {
    const group = (w: World) => w.adGroups[w.adGroups.length - 1].rn;
    const extraLocation = await confirmWith((w) => { w.criteria.push({ adGroup: group(w), body: { location: { geoTargetConstant: 'geoTargetConstants/2124' } } }); });
    expect(extraLocation).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(extraLocation.message).toContain('unexpected locations: 2124');
    const extraLanguage = await confirmWith((w) => { w.criteria.push({ adGroup: group(w), body: { language: { languageConstant: 'languageConstants/1002' } } }); });
    expect(extraLanguage).toMatchObject({ verification: 'MISMATCH' });
    const excluded = await confirmWith((w) => { w.criteria.push({ adGroup: group(w), body: { negative: true, location: { geoTargetConstant: 'geoTargetConstants/2124' } } }); });
    expect(excluded).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });

  it('a criteria read at its row cap cannot show completeness: UNCONFIRMED', async () => {
    const r = await confirmWith((w) => {
      const rn = w.adGroups[w.adGroups.length - 1].rn;
      for (let i = 0; i < CRITERIA_READ_LIMIT; i += 1) w.criteria.push({ adGroup: rn, body: { negative: true, location: { geoTargetConstant: `geoTargetConstants/${5000 + i}` } } });
    });
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });
});

describe('the write surface has one definition', () => {
  it('the tool schema and the shape check allow the same entity and action pairs', () => {
    const fromSchema = Object.entries(YOUTUBE_WRITE_ENTITIES).flatMap(([entity, actions]) => actions.map((a) => `${entity} ${a}`)).sort();
    expect(fromSchema).toEqual(['AD UPDATE', 'AD_GROUP UPDATE', 'BUDGET UPDATE', 'CAMPAIGN CREATE', 'CAMPAIGN UPDATE']);
  });
});

describe('a failing usage meter does not hide a write that reached Google', () => {
  it('the result still comes back, marked as not recorded', async () => {
    const account = { platform: 'google_ads', account_id: CID, account_name: 'Acme', config: { customer_id: CID, login_customer_id: CID, refresh_token: 'r', access_token: 'a', currency: 'USD' } } as any;
    const exec = jest.fn().mockResolvedValue({ success: true, verification: 'CONFIRMED', id: `customers/${CID}/campaigns/300` });
    const meter = jest.fn().mockRejectedValue(new Error('usage store down'));
    const deps = { listAccounts: jest.fn().mockResolvedValue([account]), now: () => NOW, meter, recordWrite: jest.fn().mockResolvedValue(true) as any, executeWrite: exec, accessError: (m: string) => new Error(m) };
    const result: any = await handleYouTubeAdsToolkitCall({ userId: 'u1' }, { toolName: 'youtube_ads_write', args: { ...WRITE_CALL } }, deps);
    expect(result).toMatchObject({ verification: 'CONFIRMED', metering: expect.stringContaining('not recorded') });
    expect(exec).toHaveBeenCalledTimes(1);
  });
});

describe('enabling: everything is read again right before the change is sent', () => {
  const enableAfterTracking = async (changeDuringTracking: (w: World) => void) => {
    const w = freshWorld();
    const s = seedCampaign(w);
    const deps = makeDeps(w, { trackingEnforce: jest.fn(async () => { changeDuringTracking(w); return { proceed: true }; }) } as any);
    const p: any = await executeYouTubeAdsWrite('u1', enableArgs(s.crn, 'CAMPAIGN'), 'USD', deps);
    const r: any = await executeYouTubeAdsWrite('u1', { ...enableArgs(s.crn, 'CAMPAIGN'), confirm: true, preview_token: p.preview_token }, 'USD', deps);
    return { r, deps, w, s };
  };

  it('a channel added while the tracking check ran: nothing is sent', async () => {
    const { r, deps } = await enableAfterTracking((w) => { w.adGroups[0].channels = SELECTED({ discover: true }); });
    expect(r).toMatchObject({ success: false, status: 'FAILED' });
    expect(r.message).toMatch(/no longer limited to YouTube/);
    expect(real(deps)).toHaveLength(0);
  });

  it('the campaign moved to another budget meanwhile: nothing is sent', async () => {
    const { r, deps } = await enableAfterTracking((w) => { for (const c of w.campaigns.values()) c.campaignBudget = `customers/${CID}/campaignBudgets/999`; });
    expect(r).toMatchObject({ success: false, status: 'FAILED' });
    expect(r.message).toMatch(/different budget/);
    expect(real(deps)).toHaveLength(0);
  });

  it('a budget raised meanwhile: nothing is sent', async () => {
    const { r, deps } = await enableAfterTracking((w) => { for (const b of w.budgets.values()) b.amountMicros = 90_000_000; });
    expect(r).toMatchObject({ success: false, status: 'FAILED' });
    expect(r.message).toMatch(/budget changed/);
    expect(real(deps)).toHaveLength(0);
  });

  it('an ad group paused meanwhile: nothing is sent; unchanged state enables and says the chain was checked before the change', async () => {
    const paused = await enableAfterTracking((w) => { w.adGroups[0].status = 'ENABLED'; });
    expect(paused.r).toMatchObject({ success: false, status: 'FAILED' });
    expect(real(paused.deps)).toHaveLength(0);
    const ok = await enableAfterTracking(() => undefined);
    expect(ok.r).toMatchObject({ success: true, verification: 'CONFIRMED', status: 'ENABLED' });
    expect(ok.r.delivery_checked).toMatch(/just before the change/);
    expect(real(ok.deps)).toHaveLength(1);
  });
});

describe('the create read-back ties the audience and the ad text to what the mutation created', () => {
  const audienceArgs = () => createArgs({ user_list_resource_names: [`customers/${CID}/userLists/5`] });
  const confirmAudience = async (tamper: (w: World) => void, filter?: (out: any) => any) => {
    const w = freshWorld();
    const deps = makeDeps(w);
    const args = audienceArgs();
    const p: any = await executeYouTubeAdsWrite('u1', args, 'USD', deps);
    const original = deps.mutate.getMockImplementation()!;
    deps.mutate.mockImplementation(async (u: string, c: string, ops: any[], opts: any) => {
      const out = await original(u, c, ops, opts);
      if (opts.validateOnly) return out;
      tamper(w);
      return filter ? filter(out) : out;
    });
    return executeYouTubeAdsWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, 'USD', deps) as Promise<any>;
  };
  const without = (key: string) => (out: any) => ({ mutateOperationResponses: out.mutateOperationResponses.filter((r: any) => !(key in r)) });

  it('a different audience attached in between is a MISMATCH', async () => {
    const r = await confirmAudience((w) => { for (const c of w.criteria) if (c.body.audience) c.body.audience = { audience: `customers/${CID}/audiences/999` }; });
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(r.message).toContain('not the one created');
  });

  it('when Google does not return the audience name the attachment is not claimed', async () => {
    const r = await confirmAudience(() => undefined, without('audienceResult'));
    expect(r.not_read_back.join(' ')).toContain('which audience is attached');
    expect(r.message).not.toContain('the audience created for it is attached');
  });

  it('the returned audience, attached, is confirmed and said so', async () => {
    const r = await confirmAudience(() => undefined);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(r.message).toContain('the audience created for it is attached');
  });

  it('an ad replaced in between is not the created one: MISMATCH, never confirmed by the other ad\'s text', async () => {
    const r = await confirmAudience((w) => { w.ads[w.ads.length - 1].rn += '9'; });
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH' });
    expect(r.message).toContain('is not among the campaign\'s ads');
  });

  it('without the created ad name the text cannot be confirmed: UNCONFIRMED', async () => {
    const r = await confirmAudience(() => undefined, without('adGroupAdResult'));
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    expect(r.message).toContain('the ad text');
  });
});

describe('a video_ids entry that is not text is refused, never coerced', () => {
  it.each([[{ toString: 'x' }], [{ toString: () => 'dQw4w9WgXcQ' }], [12345678901], [null], [['dQw4w9WgXcQ']]])('%p gives a refusal, not a TypeError', (entry) => {
    let error: unknown;
    try {
      validateYouTubeWriteShape(createArgs({ video_ids: [entry] }), 'USD');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(MetaToolkitRefusal);
    expect(String((error as Error).message)).toMatch(/video_ids entry|YouTube video id/);
  });
});
