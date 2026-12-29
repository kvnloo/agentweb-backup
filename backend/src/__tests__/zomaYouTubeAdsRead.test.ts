/**
 * ZOMA_YOUTUBE_ADS_ENABLED — YouTube Ads, read only. Invariants:
 *   - one variable, strict states, and it needs Google on; off, the product is what Meta, Google and X alone produce;
 *   - youtube_ads_read is a read: read scope, no paywall, listed on Databricks, one metering event on the Google
 *     platform carrying the tool name; a call that reports failure is not metered;
 *   - a write attempt is refused before any account lookup or Google call, and in read mode youtube_ads_write is refused too;
 *   - every query is a fixed GAQL string: a hostile id never reaches Google;
 *   - a campaign is YOUTUBE_ONLY only when every ad group's channels say so.
 * Mock-only: there is no YouTube test ad account yet.
 */
import fs from 'fs';
import path from 'path';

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
  googleAdsService: { getAccountCredentials: jest.fn(), search: jest.fn() },
}));

import { googleAdsService } from '../services/googleAdsService';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { getMetaToolkitManifest } from '../mcp/metaToolkitManifest';
import { getGoogleToolkitManifest } from '../mcp/googleToolkitManifest';
import { annotateToolkitTools } from '../mcp/toolkitToolAnnotations';
import { databricksToolView } from '../mcp/zomaDatabricksOrigin';
import { withoutUnavailableTools } from '../mcp/zomaUnavailableTools';
import { youtubeAdsMode, youtubeAdsToolkitEnabled } from '../mcp/zomaToolDefinitions';
import { assertYouTubeAdsToolkitCall } from '../mcp/youtubeAdsToolkitManifest';
import {
  campaignChannelLabel, diagnoseFromRows, diagnoseYouTubeCampaign, listYouTubeAds, listYouTubeCampaigns, parseReportRange, summarizeChannels, YOUTUBE_CHANNEL_ROWS_LIMIT, YOUTUBE_LIST_LIMIT,
  youtubeQueries, type YouTubeAdsSource,
} from '../services/youtubeAdsReadService';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { toolkitManifest, zomaSkillDoc } = require('../routes/metaToolkit');

const NOW = Date.parse('2026-12-09T00:00:00Z');
const doc = fs.readFileSync(path.join(__dirname, '../../docs/meta-toolkit-skill.md'), 'utf-8');
const mockedGoogle = googleAdsService as unknown as { getAccountCredentials: jest.Mock; search: jest.Mock };

const googleAccount = () => ({
  platform: 'google_ads', account_id: '1234567890', account_name: 'Acme',
  config: { customer_id: '1234567890', login_customer_id: '1234567890', refresh_token: 'r', access_token: 'a', currency: 'USD' },
});

function gatewayDeps(accounts: any[], over: Partial<MetaToolkitGatewayDeps> = {}): MetaToolkitGatewayDeps {
  return {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u-yt', keyId: 'k1' }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue(accounts),
    execute: jest.fn().mockRejectedValue(new MetaToolkitRefusal('not part of the toolkit')) as any,
    recordUsage: jest.fn().mockResolvedValue(true) as any,
    recordWrite: jest.fn().mockResolvedValue(true) as any,
    recordFailure: jest.fn().mockResolvedValue(true) as any,
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) } as any,
    ...over,
  };
}
const call = (deps: MetaToolkitGatewayDeps, toolName: string, args: any) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args }, deps);

const keys = ['ZOMA_YOUTUBE_ADS_ENABLED', 'ZOMA_GOOGLE_ENABLED', 'ZOMA_X_ADS_ENABLED', 'ZOMA_LINKEDIN_ADS_ENABLED'] as const;
const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of keys) {
    if (prev[k] === undefined) delete process.env[k];
    else process.env[k] = prev[k];
  }
  jest.clearAllMocks();
});

const campaignRows = [{
  campaign: { id: '11', name: 'Shorts push', status: 'ENABLED', primaryStatus: 'ELIGIBLE', advertisingChannelType: 'DEMAND_GEN', biddingStrategyType: 'TARGET_SPEND', startDateTime: '2026-12-01 00:00:00' },
  campaignBudget: { amountMicros: '10000000', explicitlyShared: false },
}];
const youtubeOnlyGroup = (campaignId = '11') => ({
  campaign: { id: campaignId },
  adGroup: { id: '21', status: 'ENABLED', demandGenAdGroupSettings: { channelControls: { channelConfig: 'SELECTED_CHANNELS', selectedChannels: { youtubeShorts: true, youtubeInFeed: true } } } },
});
function routeSearch(query: string): any[] {
  if (query.includes('FROM customer')) return [{ customer: { currencyCode: 'USD', timeZone: 'UTC' } }];
  if (query.includes('FROM campaign') && query.includes('campaign_budget.amount_micros') && query.includes('bidding_strategy_type')) return campaignRows;
  if (query.includes('FROM ad_group WHERE campaign.advertising_channel_type')) return [youtubeOnlyGroup()];
  return [];
}

describe('the flag is one variable with strict states and needs Google', () => {
  it('only "read" and "true" turn anything on, and only while Google is on', () => {
    for (const off of [undefined, '', 'false', '1', 'TRUE', 'Read', ' read', 'yes']) {
      const env: any = { ZOMA_GOOGLE_ENABLED: 'true', ...(off === undefined ? {} : { ZOMA_YOUTUBE_ADS_ENABLED: off }) };
      expect(youtubeAdsMode(env)).toBe('off');
      expect(youtubeAdsToolkitEnabled(env)).toBe(false);
    }
    expect(youtubeAdsMode({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'read' })).toBe('read');
    expect(youtubeAdsMode({ ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe('full');
    expect(youtubeAdsToolkitEnabled({ ZOMA_YOUTUBE_ADS_ENABLED: 'read' })).toBe(false); // Google off
    expect(youtubeAdsToolkitEnabled({ ZOMA_GOOGLE_ENABLED: 'false', ZOMA_YOUTUBE_ADS_ENABLED: 'true' })).toBe(false);
  });
});

describe('flag OFF: nothing about YouTube is listed, routed or served', () => {
  beforeEach(() => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    delete process.env.ZOMA_YOUTUBE_ADS_ENABLED;
    delete process.env.ZOMA_X_ADS_ENABLED;
    delete process.env.ZOMA_LINKEDIN_ADS_ENABLED;
  });

  it('the advertised tool list equals the Meta + Google list', () => {
    const expected = annotateToolkitTools(withoutUnavailableTools([...getMetaToolkitManifest(), ...getGoogleToolkitManifest()], true));
    expect(JSON.stringify(toolkitManifest(false))).toBe(JSON.stringify(expected));
    expect(JSON.stringify(toolkitManifest(false))).not.toMatch(/youtube_ads/);
  });

  it('the served guide does not mention YouTube ads', () => {
    expect(zomaSkillDoc(doc)).not.toMatch(/youtube_ads|zoma-youtube/);
  });

  it('a call is not routed (it falls to the Meta path) and Google is never called', async () => {
    const deps = gatewayDeps([googleAccount()]);
    await expect(call(deps, 'youtube_ads_read', { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'LIST' })).rejects.toThrow(/No usable Meta ad account is connected/);
    expect(mockedGoogle.search).not.toHaveBeenCalled();
    expect(mockedGoogle.getAccountCredentials).not.toHaveBeenCalled();
    expect(deps.recordUsage).not.toHaveBeenCalled();
  });
});

describe('flag "read": youtube_ads_read is a read and there is no write tool', () => {
  beforeEach(() => {
    process.env.ZOMA_GOOGLE_ENABLED = 'true';
    process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'read';
    mockedGoogle.getAccountCredentials.mockResolvedValue({ accessToken: 't', loginCustomerId: '1234567890', customerId: '1234567890', currency: 'USD' });
    mockedGoogle.search.mockImplementation(async (_c: string, _t: string, query: string) => routeSearch(query));
  });

  it('lists exactly one YouTube tool, read-only, and serves the guide section', () => {
    const names = toolkitManifest(false).map((t: any) => t.name);
    expect(names.filter((n: string) => /^youtube_ads/.test(n))).toEqual(['youtube_ads_read']);
    const tool = toolkitManifest(false).find((t: any) => t.name === 'youtube_ads_read');
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(zomaSkillDoc(doc)).toContain('## YouTube Ads (when enabled for the account)');
    expect(zomaSkillDoc(doc)).not.toContain('zoma-youtube:');
  });

  it('is listed on Databricks', () => {
    expect(databricksToolView(toolkitManifest(false)).map((t: any) => t.name)).toContain('youtube_ads_read');
  });

  it('a read returns the campaign with a YOUTUBE_ONLY label and is metered once on the Google platform with the tool name', async () => {
    const deps = gatewayDeps([googleAccount()]);
    const result: any = await call(deps, 'youtube_ads_read', { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'LIST' });
    expect(result.campaigns).toEqual([expect.objectContaining({ id: '11', type: 'DEMAND_GEN', channels: 'YOUTUBE_ONLY', daily_budget: 10 })]);
    expect(deps.recordUsage).toHaveBeenCalledTimes(1);
    expect(deps.recordUsage).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'youtube_ads_read', platform: 'google_ads' }));
  });

  it('a call that reports failure in-band is not metered', async () => {
    mockedGoogle.search.mockImplementation(async (_c: string, _t: string, query: string) => {
      if (query.includes('FROM customer')) throw new Error('boom');
      return [];
    });
    const deps = gatewayDeps([googleAccount()]);
    const result: any = await call(deps, 'youtube_ads_read', { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'DIAGNOSE', campaign_id: '11' });
    expect(result).toMatchObject({ success: false, state: 'UNVERIFIED' });
    expect(deps.recordUsage).not.toHaveBeenCalled();
  });

  it('refuses a write attempt before any account lookup or Google call', async () => {
    const deps = gatewayDeps([googleAccount()]);
    for (const args of [
      { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'CREATE', name: 'x' },
      { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'UPDATE', status: 'ENABLED', confirm: true, preview_token: 't' },
      { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'LIST', confirm: true },
      { customer_id: '1234567890', entity_type: 'AD', action: 'UPLOAD', data: 'abc' },
      { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'LIST', query: 'SELECT 1' },
    ]) {
      await expect(call(deps, 'youtube_ads_read', args)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    }
    expect(deps.listAccounts).not.toHaveBeenCalled();
    expect(mockedGoogle.search).not.toHaveBeenCalled();
    expect(deps.recordUsage).not.toHaveBeenCalled();
  });

  it('in read mode youtube_ads_write is refused before any lookup (writes exist only in full mode: zomaYouTubeAdsWrite.test.ts)', async () => {
    const deps = gatewayDeps([googleAccount()]);
    await expect(call(deps, 'youtube_ads_write', { customer_id: '1234567890', entity_type: 'CAMPAIGN', action: 'CREATE' })).rejects.toThrow(/not available yet/);
    expect(mockedGoogle.search).not.toHaveBeenCalled();
  });

  it('a hostile id never reaches Google', async () => {
    const deps = gatewayDeps([googleAccount()]);
    for (const campaign_id of ['11 OR campaign.id > 0', "11' OR '1'='1", '11; DROP', '', '-1', '1.5']) {
      await expect(call(deps, 'youtube_ads_read', { customer_id: '1234567890', entity_type: 'AD', action: 'LIST', campaign_id })).rejects.toBeInstanceOf(MetaToolkitRefusal);
    }
    expect(mockedGoogle.search).not.toHaveBeenCalled();
  });

  it('every query sent for every action is fixed: a SELECT with only digits, listed enums and validated dates', async () => {
    const deps = gatewayDeps([googleAccount()]);
    const base = { customer_id: '1234567890' };
    // ENG-3821: campaign 11 is in the account and empty; an empty read of a missing one is refused.
    mockedGoogle.search.mockImplementation(async (_customer: string, _token: string, query: string) =>
      ([youtubeQueries.campaignType('11'), youtubeQueries.diagnoseCampaign('11')].includes(query) ? [{ campaign: { id: '11', advertisingChannelType: 'DEMAND_GEN' } }] : routeSearch(query)));
    await call(deps, 'youtube_ads_read', { ...base, entity_type: 'CAMPAIGN', action: 'LIST' });
    await call(deps, 'youtube_ads_read', { ...base, entity_type: 'AD_GROUP', action: 'LIST', campaign_id: '11' });
    await call(deps, 'youtube_ads_read', { ...base, entity_type: 'AD', action: 'LIST', campaign_id: '11' });
    await call(deps, 'youtube_ads_read', { ...base, entity_type: 'CAMPAIGN', action: 'REPORT', campaign_id: '11', start_date: '2026-12-01', end_date: '2026-12-08', split_by_surface: true });
    await call(deps, 'youtube_ads_read', { ...base, entity_type: 'CAMPAIGN', action: 'REPORT', date_range: 'LAST_30_DAYS' });
    await call(deps, 'youtube_ads_read', { ...base, entity_type: 'CAMPAIGN', action: 'DIAGNOSE', campaign_id: '11' });
    const queries = mockedGoogle.search.mock.calls.map((c) => String(c[2]));
    expect(queries.length).toBeGreaterThan(10);
    for (const q of queries) {
      expect(q).toMatch(/^SELECT [a-z0-9_., ]+ FROM [a-z_]+/);
      expect(q).not.toMatch(/;|--|\/\*|\bMUTATE\b|\bINSERT\b|\bDELETE\b/i);
      // The only literals: digits, quoted listed values, resource names and ISO dates.
      for (const literal of q.match(/'[^']*'/g) ?? []) expect(literal).toMatch(/^'([A-Z_]+|\d{4}-\d{2}-\d{2}|customers\/\d+\/assets\/\d+)'$/);
    }
  });
});

describe('report range and ids', () => {
  it('defaults to LAST_7_DAYS and refuses odd, reversed, mixed or too-long ranges', () => {
    expect(parseReportRange({})).toEqual({ preset: 'LAST_7_DAYS' });
    expect(parseReportRange({ start_date: '2026-12-01', end_date: '2026-12-08' })).toEqual({ startDate: '2026-12-01', endDate: '2026-12-08' });
    for (const bad of [
      { date_range: 'LAST_999_DAYS' }, { start_date: '2026-12-08', end_date: '2026-12-01' }, { start_date: '2026-02-30', end_date: '2026-03-01' },
      { start_date: '2026-12-01', end_date: '2026-12-08', date_range: 'LAST_7_DAYS' }, { start_date: '2025-01-01', end_date: '2026-12-08' }, { start_date: '2026-12-01' },
    ]) expect(() => parseReportRange(bad)).toThrow(MetaToolkitRefusal);
  });

  it('the surface refuses unknown entities, actions and arguments', () => {
    expect(() => assertYouTubeAdsToolkitCall('youtube_ads_read', { entity_type: 'BUDGET', action: 'LIST' })).toThrow(MetaToolkitRefusal);
    expect(() => assertYouTubeAdsToolkitCall('youtube_ads_read', { entity_type: 'AD', action: 'REPORT' })).toThrow(MetaToolkitRefusal);
    expect(() => assertYouTubeAdsToolkitCall('youtube_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST', client_id: 'x' })).toThrow(MetaToolkitRefusal);
    expect(() => assertYouTubeAdsToolkitCall('google_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' })).toThrow(MetaToolkitRefusal);
    expect(() => youtubeQueries.videoAssets(['customers/1/assets/2', "x' OR '1'='1"])).toThrow(MetaToolkitRefusal);
    expect(() => youtubeQueries.adGroups('1; DROP')).toThrow(MetaToolkitRefusal);
  });
});

describe('where a campaign serves is never assumed', () => {
  const selected = (flags: Record<string, boolean>) => ({
    adGroup: { demandGenAdGroupSettings: { channelControls: { channelConfig: 'SELECTED_CHANNELS', selectedChannels: flags } } },
  });

  it('YOUTUBE_ONLY only when every ad group is selected channels with YouTube on and nothing else', () => {
    const only = summarizeChannels(selected({ youtubeShorts: true }));
    expect(only).toMatchObject({ mode: 'SELECTED_CHANNELS', youtube: ['YOUTUBE_SHORTS'], other: [], youtube_only: true });
    expect(campaignChannelLabel('DEMAND_GEN', [only, only])).toBe('YOUTUBE_ONLY');
  });

  it('MULTI_CHANNEL when any ad group also serves elsewhere or uses an all-channels strategy', () => {
    const only = summarizeChannels(selected({ youtubeShorts: true }));
    const plusDiscover = summarizeChannels(selected({ youtubeShorts: true, discover: true }));
    const all = summarizeChannels({ adGroup: { demandGenAdGroupSettings: { channelControls: { channelConfig: 'CHANNEL_STRATEGY', channelStrategy: 'ALL_CHANNELS' } } } });
    expect(campaignChannelLabel('DEMAND_GEN', [only, plusDiscover])).toBe('MULTI_CHANNEL');
    expect(campaignChannelLabel('DEMAND_GEN', [all])).toBe('MULTI_CHANNEL');
  });

  it('Google may omit channelConfig: the flags decide (omitted means off), and a setting with no flags or both kinds is never YouTube only', () => {
    const withoutConfig = (controls: Record<string, unknown>) => ({ adGroup: { demandGenAdGroupSettings: { channelControls: controls } } });
    const onlyYouTube = summarizeChannels(withoutConfig({ selectedChannels: { youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true } }));
    expect(onlyYouTube).toMatchObject({ mode: 'SELECTED_CHANNELS', youtube_only: true, other: [] });
    expect(summarizeChannels(withoutConfig({ selectedChannels: { youtubeShorts: true, gmail: true } })).youtube_only).toBe(false);
    expect(summarizeChannels(withoutConfig({ selectedChannels: {} })).youtube_only).toBe(false);
    expect(summarizeChannels(withoutConfig({})).mode).toBe('UNKNOWN');
    expect(summarizeChannels(withoutConfig({ channelStrategy: 'ALL_CHANNELS' }))).toMatchObject({ mode: 'CHANNEL_STRATEGY', youtube_only: false });
    // Both a strategy and selected channels with no config to say which: ambiguous, so not YouTube only.
    expect(summarizeChannels(withoutConfig({ channelStrategy: 'ALL_CHANNELS', selectedChannels: { youtubeShorts: true } })).mode).toBe('UNKNOWN');
    // A config naming one kind with only the other present is unreadable, not YouTube only.
    expect(summarizeChannels(withoutConfig({ channelConfig: 'SELECTED_CHANNELS' })).mode).toBe('UNKNOWN');
    expect(summarizeChannels(withoutConfig({ channelConfig: 'SOMETHING_NEW', selectedChannels: { youtubeShorts: true } })).youtube_only).toBe(false);
  });

  it('UNKNOWN when a setting is missing or unreadable, and CLASSIC_VIDEO for Video campaigns', () => {
    expect(summarizeChannels({ adGroup: {} }).mode).toBe('UNKNOWN');
    expect(campaignChannelLabel('DEMAND_GEN', [])).toBe('UNKNOWN');
    expect(campaignChannelLabel('DEMAND_GEN', [summarizeChannels({ adGroup: {} })])).toBe('UNKNOWN');
    expect(campaignChannelLabel('VIDEO', [])).toBe('CLASSIC_VIDEO');
  });
});

describe('ENG-3911: every video behind the ads is looked up, however many there are', () => {
  const name = (n: number) => `customers/1/assets/${n}`;
  /** One enabled, approved ad per five videos; `disapproved` are the video numbers Google refused. */
  const source = (videos: number, disapproved: number[] = [], failOn?: number) => {
    const asked: string[][] = [];
    const src: YouTubeAdsSource = {
      query: async (q) => {
        if (q.includes('FROM customer')) return [{ customer: { currencyCode: 'USD', timeZone: 'UTC' } }];
        if (q.includes('FROM ad_group_ad')) {
          return Array.from({ length: Math.ceil(videos / 5) }, (_, a) => ({
            campaign: { id: '11' }, adGroup: { id: '21' },
            adGroupAd: {
              status: 'ENABLED', policySummary: { approvalStatus: 'APPROVED', reviewStatus: 'REVIEWED' },
              ad: { id: String(100 + a), demandGenVideoResponsiveAd: { videos: Array.from({ length: Math.min(5, videos - a * 5) }, (_v, v) => ({ asset: name(a * 5 + v + 1) })) } },
            },
          }));
        }
        if (q.includes('FROM asset')) {
          const names: string[] = q.match(/customers\/1\/assets\/\d+/g) ?? [];
          asked.push(names);
          if (failOn !== undefined && names.includes(name(failOn))) throw new Error('asset read failed');
          return names.map((resourceName) => {
            const n = Number(resourceName.split('/').pop());
            return { asset: { resourceName, youtubeVideoAsset: { youtubeVideoId: `vid${n}`, youtubeVideoTitle: `Video ${n}` }, policySummary: { approvalStatus: disapproved.includes(n) ? 'DISAPPROVED' : 'APPROVED', reviewStatus: 'REVIEWED' } } };
          });
        }
        if (q.includes('FROM ad_group')) return [{ ...youtubeOnlyGroup(), campaign: { id: '11', advertisingChannelType: 'DEMAND_GEN' } }];
        if (q.includes('segments.date')) return [];
        return [{ campaign: { id: '11', status: 'ENABLED', advertisingChannelType: 'DEMAND_GEN' }, campaignBudget: { status: 'ENABLED', amountMicros: '10000000' } }];
      },
    };
    return { src, asked };
  };

  it.each([[1, [1]], [50, [50]], [51, [50, 1]], [120, [50, 50, 20]]])('%i videos: each is listed with its id, title and review result', async (videos, sizes) => {
    const { src, asked } = source(videos, [videos]);
    const { ads } = await listYouTubeAds(src, '11');
    const listed = ads.flatMap((a) => a.videos);
    expect(listed.map((v) => v.youtube_video_id)).toEqual(Array.from({ length: videos }, (_, i) => `vid${i + 1}`));
    expect(listed[videos - 1]).toMatchObject({ title: `Video ${videos}`, approval: 'DISAPPROVED', review: 'REVIEWED' });
    expect(asked.map((names) => names.length)).toEqual(sizes);
  });

  it('the delivery check sees a disapproved video after the 50th', async () => {
    const one = await diagnoseYouTubeCampaign(source(60, [58]).src, '11', new Date(NOW));
    expect(one).toMatchObject({ state: 'READY', ad_issues: [{ ad_id: '111', issues: ['video vid58 is DISAPPROVED'] }] });
    const all = await diagnoseYouTubeCampaign(source(60, Array.from({ length: 12 }, (_, i) => i * 5 + 1)).src, '11', new Date(NOW));
    expect(all).toMatchObject({ state: 'BLOCKED_BY_POLICY', ready: false });
  });

  it('a lookup that fails fails the read: never part of the videos', async () => {
    await expect(listYouTubeAds(source(60, [], 58).src, '11')).rejects.toThrow('asset read failed');
    expect(await diagnoseYouTubeCampaign(source(60, [], 58).src, '11', new Date(NOW))).toMatchObject({ success: false, state: 'UNVERIFIED' });
  });
});

describe('delivery diagnosis names the first blocker and never guesses', () => {
  const ad = (over: any = {}) => ({
    adGroup: { id: '21' },
    adGroupAd: { ad: { id: '31' }, status: 'ENABLED', policySummary: { approvalStatus: 'APPROVED', reviewStatus: 'REVIEWED' }, ...over },
  });
  const input = (over: any = {}) => ({
    campaignId: '11', today: '2026-12-09', assets: new Map(),
    campaignRow: { campaign: { id: '11', status: 'ENABLED', advertisingChannelType: 'DEMAND_GEN', startDateTime: '2026-12-01 00:00:00' }, campaignBudget: { status: 'ENABLED', amountMicros: '10000000' } },
    adGroupRows: [{ adGroup: { id: '21', status: 'ENABLED' }, campaign: { advertisingChannelType: 'DEMAND_GEN' } }],
    adRows: [ad()],
    ...over,
  });

  it('READY with nothing blocking and no delivery today; DELIVERING with impressions', () => {
    expect(diagnoseFromRows(input())).toMatchObject({ state: 'READY', blockers: [] });
    expect(diagnoseFromRows(input({ todayRow: { metrics: { impressions: '12', costMicros: '0' } } })).state).toBe('DELIVERING');
  });

  it('a paused campaign, a zero budget, a paused ad group, a disapproved ad and a disapproved video each block', () => {
    const paused = input(); paused.campaignRow.campaign.status = 'PAUSED';
    expect(diagnoseFromRows(paused).state).toBe('BLOCKED_BY_CAMPAIGN');
    const zero = input(); zero.campaignRow.campaignBudget.amountMicros = '0';
    expect(diagnoseFromRows(zero).state).toBe('BLOCKED_BY_BUDGET');
    expect(diagnoseFromRows(input({ adGroupRows: [{ adGroup: { id: '21', status: 'PAUSED' } }] })).state).toBe('BLOCKED_BY_AD_GROUP');
    expect(diagnoseFromRows(input({ adRows: [ad({ policySummary: { approvalStatus: 'DISAPPROVED', reviewStatus: 'REVIEWED' } })] })).state).toBe('BLOCKED_BY_POLICY');
    const video = {
      adGroup: { id: '21' },
      adGroupAd: { ad: { id: '31', demandGenVideoResponsiveAd: { videos: [{ asset: 'customers/1/assets/9' }] } }, status: 'ENABLED', policySummary: { approvalStatus: 'APPROVED', reviewStatus: 'REVIEWED' } },
    };
    const assets = new Map([['customers/1/assets/9', { youtube_video_id: 'abcdefghijk', title: null, approval: 'DISAPPROVED', review: 'REVIEWED' }]]);
    expect(diagnoseFromRows(input({ adRows: [video], assets })).blockers).toEqual([expect.objectContaining({ state: 'BLOCKED_BY_POLICY' })]);
  });

  it.each([undefined, '0'])('ENG-3640: a total budget is judged on its total, not on a daily amount of %s', (amountMicros) => {
    const run = (over: Record<string, unknown>) => {
      const i = input();
      Object.assign(i.campaignRow.campaignBudget, { period: 'CUSTOM_PERIOD', amountMicros, totalAmountMicros: '3000000000', ...over });
      return diagnoseFromRows(i);
    };
    expect(run({})).toMatchObject({ state: 'READY', blockers: [] });
    expect(run({ totalAmountMicros: '0' }).blockers).toEqual([expect.objectContaining({ state: 'BLOCKED_BY_BUDGET', reason: 'total budget is 0' })]);
    expect(run({ status: 'REMOVED' }).state).toBe('BLOCKED_BY_BUDGET');
  });

  it.each([['daily', {}], ['total', { period: 'CUSTOM_PERIOD', amountMicros: '0' }]])('ENG-3642: a %s budget returned without its amount is not a budget of 0', (_kind, budget) => {
    const run = (over: any = {}, status = 'ENABLED') => {
      const i = input(over);
      i.campaignRow.campaignBudget = { status, ...budget } as any;
      return diagnoseFromRows(i);
    };
    const unread = run();
    expect(unread).toMatchObject({ success: false, state: 'UNVERIFIED', ready: false, serving: false, blockers: [] });
    expect(unread.error).toMatch(/did not return the campaign's budget amount/);
    // Delivery today is proof on its own, and the other blockers are still reported.
    expect(run({ todayRow: { metrics: { impressions: '5', costMicros: '0' } } })).toMatchObject({ success: true, state: 'DELIVERING' });
    expect(run({ adRows: [] })).toMatchObject({ success: true, state: 'BLOCKED_BY_AD' });
    expect(run({}, 'REMOVED').blockers).toEqual([expect.objectContaining({ state: 'BLOCKED_BY_BUDGET', reason: 'budget REMOVED' })]);
  });

  it('ENG-3642: a daily budget Google returns as 0 still blocks', () => {
    const i = input();
    i.campaignRow.campaignBudget.amountMicros = '0';
    expect(diagnoseFromRows(i).blockers).toEqual([expect.objectContaining({ state: 'BLOCKED_BY_BUDGET', reason: 'daily budget is 0' })]);
  });

  it('ENG-3640: CAMPAIGN LIST gives a total budget as total_budget, never as a daily one', async () => {
    const list = (campaignBudget: any) => listYouTubeCampaigns({
      query: async (q: string) => (q.includes('bidding_strategy_type') ? [{ ...campaignRows[0], campaignBudget }] : routeSearch(q)),
    } as any);
    expect((await list({ period: 'CUSTOM_PERIOD', amountMicros: '0', totalAmountMicros: '3000000000' })).campaigns[0]).toMatchObject({ daily_budget: null, total_budget: 3000 });
    const daily = (await list({ period: 'DAILY', amountMicros: '10000000' })).campaigns[0];
    expect(daily.daily_budget).toBe(10);
    expect(daily).not.toHaveProperty('total_budget');
  });

  it('a rejected video blocks the campaign only when no enabled ad can still serve', () => {
    const adWith = (id: string, asset: string) => ({
      adGroup: { id: '21' },
      adGroupAd: { ad: { id, demandGenVideoResponsiveAd: { videos: [{ asset }] } }, status: 'ENABLED', policySummary: { approvalStatus: 'APPROVED', reviewStatus: 'REVIEWED' } },
    });
    const assets = new Map([
      ['customers/1/assets/1', { youtube_video_id: 'goodvideo11', title: null, approval: 'APPROVED', review: 'REVIEWED' }],
      ['customers/1/assets/2', { youtube_video_id: 'badvideo111', title: null, approval: 'DISAPPROVED', review: 'REVIEWED' }],
    ]);
    const both: any = diagnoseFromRows(input({ adRows: [adWith('31', 'customers/1/assets/1'), adWith('32', 'customers/1/assets/2')], assets, todayRow: { metrics: { impressions: '9', costMicros: '1000000' } } }));
    expect(both).toMatchObject({ state: 'DELIVERING', blockers: [], ad_issues: [{ ad_id: '32', issues: [expect.stringContaining('DISAPPROVED')] }] });
    const only: any = diagnoseFromRows(input({ adRows: [adWith('32', 'customers/1/assets/2')], assets }));
    expect(only.state).toBe('BLOCKED_BY_POLICY');
    expect(only.blockers).toEqual([expect.objectContaining({ entity_id: '32' })]);
  });

  it('a note about a rejected ad never says the campaign is not blocked while Google reports it blocked', () => {
    const adWith = (id: string, asset: string) => ({
      adGroup: { id: '21' },
      adGroupAd: { ad: { id, demandGenVideoResponsiveAd: { videos: [{ asset }] } }, status: 'ENABLED', policySummary: { approvalStatus: 'APPROVED', reviewStatus: 'REVIEWED' } },
    });
    const assets = new Map([
      ['customers/1/assets/1', { youtube_video_id: 'goodvideo11', title: null, approval: 'APPROVED', review: 'REVIEWED' }],
      ['customers/1/assets/2', { youtube_video_id: 'badvideo111', title: null, approval: 'DISAPPROVED', review: 'REVIEWED' }],
    ]);
    const row = input({ adRows: [adWith('31', 'customers/1/assets/1'), adWith('32', 'customers/1/assets/2')], assets });
    row.campaignRow.campaign = { ...row.campaignRow.campaign, primaryStatus: 'MISCONFIGURED', primaryStatusReasons: ['BIDDING_STRATEGY_MISCONFIGURED'] };
    const result: any = diagnoseFromRows(row);
    expect(result.state).toBe('BLOCKED_BY_CAMPAIGN');
    const notes = JSON.stringify(result.notes ?? result);
    expect(notes).toContain('blocked for the reason above');
    expect(notes).not.toContain('is not blocked');
  });

  it.each([['MISCONFIGURED', ['BIDDING_STRATEGY_MISCONFIGURED']], ['NOT_ELIGIBLE', []]])('Google reporting the campaign as %s is never READY or DELIVERING', (primaryStatus, reasons) => {
    const row = input({ todayRow: { metrics: { impressions: '50', costMicros: '2000000' } } });
    row.campaignRow.campaign = { ...row.campaignRow.campaign, primaryStatus, primaryStatusReasons: reasons };
    const result: any = diagnoseFromRows(row);
    expect(result).toMatchObject({ state: 'BLOCKED_BY_CAMPAIGN', ready: false, serving: false });
    expect(result.blockers[0].reason).toContain(primaryStatus);
  });

  it.each(['ELIGIBLE', 'LIMITED', 'LEARNING'])('Google reporting %s does not block a campaign that is otherwise ready', (primaryStatus) => {
    const row = input();
    row.campaignRow.campaign = { ...row.campaignRow.campaign, primaryStatus };
    expect(diagnoseFromRows(row)).toMatchObject({ state: 'READY', blockers: [] });
  });

  it('says plainly when a Demand Gen campaign also serves beyond YouTube', () => {
    const wide = input({ adGroupRows: [{ adGroup: { id: '21', status: 'ENABLED', demandGenAdGroupSettings: { channelControls: { channelConfig: 'CHANNEL_STRATEGY', channelStrategy: 'ALL_CHANNELS' } } }, campaign: { advertisingChannelType: 'DEMAND_GEN' } }] });
    const result = diagnoseFromRows(wide);
    expect(result.channels).toBe('MULTI_CHANNEL');
    expect(result.notes.join(' ')).toMatch(/not YouTube only/);
  });
});

// ── Capped reads: googleAdsService cannot tell a capped read from a complete one ──

describe('a read that hit its row cap is never judged as if it were complete', () => {
  const sourceFor = (answers: Record<string, any[]>): YouTubeAdsSource => ({
    query: async (gaql: string) => {
      const hit = Object.entries(answers).find(([key]) => gaql.includes(key));
      return hit ? hit[1] : [];
    },
  });
  const channelRows = (count: number) => Array.from({ length: count }, (_, i) => youtubeOnlyGroup(i === 0 ? '11' : String(9000 + i)));

  it('the campaign list labels campaigns UNKNOWN and says it is truncated when the ad group read is at its cap; one row fewer is trusted', async () => {
    const answers = (rows: number) => ({
      'FROM customer': [{ customer: { currencyCode: 'USD' } }],
      'campaign_budget.amount_micros': campaignRows,
      'FROM ad_group WHERE campaign.advertising_channel_type': channelRows(rows),
    });
    const cut: any = await listYouTubeCampaigns(sourceFor(answers(YOUTUBE_CHANNEL_ROWS_LIMIT)));
    expect(cut.campaigns[0].channels).toBe('UNKNOWN');
    expect(cut.truncated).toBe(true);
    const whole: any = await listYouTubeCampaigns(sourceFor(answers(YOUTUBE_CHANNEL_ROWS_LIMIT - 1)));
    expect(whole.campaigns[0].channels).toBe('YOUTUBE_ONLY');
    expect(whole.truncated).toBeUndefined();
  });

  it('a classic Video campaign keeps its label when the channel read is cut: it has no channels to read', async () => {
    const video = [{ ...campaignRows[0], campaign: { ...campaignRows[0].campaign, advertisingChannelType: 'VIDEO' } }];
    const result: any = await listYouTubeCampaigns(sourceFor({
      'FROM customer': [{ customer: { currencyCode: 'USD' } }], 'campaign_budget.amount_micros': video, 'FROM ad_group WHERE campaign.advertising_channel_type': channelRows(YOUTUBE_CHANNEL_ROWS_LIMIT),
    }));
    expect(result.campaigns[0].channels).toBe('CLASSIC_VIDEO');
  });

  const diagnoseInput = (over: any = {}) => ({
    campaignId: '11', today: '2026-12-09', assets: new Map(),
    campaignRow: { campaign: { id: '11', status: 'ENABLED', advertisingChannelType: 'DEMAND_GEN', startDateTime: '2026-12-01 00:00:00' }, campaignBudget: { status: 'ENABLED', amountMicros: '10000000' } },
    adGroupRows: [{ adGroup: { id: '21', status: 'PAUSED' }, campaign: { advertisingChannelType: 'DEMAND_GEN' } }],
    adRows: [],
    ...over,
  });

  it('a diagnosis from a cut ad group or ad list does not say READY or DELIVERING, and does not guess a channel verdict', () => {
    const result: any = diagnoseFromRows(diagnoseInput({ truncated: true, todayRow: { metrics: { impressions: '40', costMicros: '3000000' } } }));
    expect(result).toMatchObject({ state: 'UNVERIFIED', success: false, ready: false, serving: false, truncated: true, channels: 'UNKNOWN' });
    expect(result.blockers).toEqual([]); // "no enabled ad group" and "no ads" could be false on a cut list
    expect(result.error).toBeTruthy();
  });

  it('a campaign or budget blocker is still reported from a cut list: it does not depend on the lists', () => {
    const paused = diagnoseInput({ truncated: true });
    paused.campaignRow.campaign.status = 'PAUSED';
    expect(diagnoseFromRows(paused)).toMatchObject({ state: 'BLOCKED_BY_CAMPAIGN', success: true, truncated: true });
  });

  it('end to end, a campaign with a full page of ad groups is UNVERIFIED', async () => {
    const result: any = await diagnoseYouTubeCampaign(sourceFor({
      'FROM customer': [{ customer: { timeZone: 'UTC' } }],
      'campaign.primary_status_reasons': [diagnoseInput().campaignRow],
      'FROM ad_group WHERE campaign.id = 11': Array.from({ length: YOUTUBE_LIST_LIMIT }, (_, i) => ({ adGroup: { id: String(i), status: 'ENABLED' }, campaign: { advertisingChannelType: 'DEMAND_GEN' } })),
    }), '11', new Date('2026-12-09T12:00:00Z'));
    expect(result).toMatchObject({ state: 'UNVERIFIED', success: false, ready: false });
  });
});
