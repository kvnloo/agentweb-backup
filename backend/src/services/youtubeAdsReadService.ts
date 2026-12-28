/**
 * Zoma YouTube Ads, read side. YouTube ads are Demand Gen campaigns on the user's Google Ads connection. Classic Video
 * campaigns are only read and reported: the Google Ads API cannot create or change them
 * (https://developers.google.com/google-ads/api/docs/video/overview).
 *
 * Every query here is a fixed GAQL string: the only inputs are ids matched against /^\d+$/, dates matched against
 * a real calendar date, and values from closed lists. There is no free-form query argument. Nothing here writes.
 *
 * Google Ads API v24 (googleAdsService.ts). Most field names were checked against the v24 RPC field pages and the
 * Demand Gen guides (which are written for v26); nothing has run against a live v24 account yet, so anything not
 * listed in the dev note as live-checked is unverified.
 */
import { googleAdsFailureReason } from './googleAdsOAuthErrors';
import { googleAdsService } from './googleAdsService';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

export const YOUTUBE_CAMPAIGN_TYPES = ['DEMAND_GEN', 'VIDEO'] as const;
export const YOUTUBE_REPORT_PRESETS = ['TODAY', 'YESTERDAY', 'LAST_7_DAYS', 'LAST_14_DAYS', 'LAST_30_DAYS', 'THIS_MONTH', 'LAST_MONTH'] as const;
export type YouTubeReportPreset = (typeof YOUTUBE_REPORT_PRESETS)[number];

/** Rows one read returns at most; a result that hit it says so. */
export const YOUTUBE_LIST_LIMIT = 200;
/** Ad group rows the channel-label read asks for: up to this many ad groups per listed campaign, so a label never rests on a cut list. */
export const YOUTUBE_CHANNEL_ROWS_LIMIT = YOUTUBE_LIST_LIMIT * 5;
/** Video assets one query asks for; more are read in several queries. */
const VIDEO_ASSETS_PER_QUERY = 50;
/** Longest custom report range, in days. */
export const YOUTUBE_REPORT_MAX_DAYS = 366;

const TYPE_LIST = YOUTUBE_CAMPAIGN_TYPES.map((t) => `'${t}'`).join(', ');

// ── Input validation ─────────────────────────────────────────────────────────

export function requireNumericId(value: unknown, name: string): string {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,20}$/.test(text)) throw new MetaToolkitRefusal(`${name} must be a numeric Google Ads id.`);
  return text;
}

function validDay(day: unknown): day is string {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

export type YouTubeReportRange = { preset: YouTubeReportPreset } | { startDate: string; endDate: string };

/** Either a preset or both dates (YYYY-MM-DD, start <= end, at most 366 days). Default: LAST_7_DAYS. */
export function parseReportRange(args: { date_range?: unknown; start_date?: unknown; end_date?: unknown }): YouTubeReportRange {
  const { date_range: preset, start_date: start, end_date: end } = args;
  if (start !== undefined || end !== undefined) {
    if (preset !== undefined) throw new MetaToolkitRefusal('Give either date_range or start_date and end_date, not both.');
    if (!validDay(start) || !validDay(end)) throw new MetaToolkitRefusal('start_date and end_date must both be real dates written YYYY-MM-DD.');
    if (start > end) throw new MetaToolkitRefusal('start_date must not be after end_date.');
    const days = (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1;
    if (days > YOUTUBE_REPORT_MAX_DAYS) throw new MetaToolkitRefusal(`The date range is at most ${YOUTUBE_REPORT_MAX_DAYS} days.`);
    return { startDate: start, endDate: end };
  }
  if (preset === undefined) return { preset: 'LAST_7_DAYS' };
  if (!(YOUTUBE_REPORT_PRESETS as readonly string[]).includes(String(preset))) {
    throw new MetaToolkitRefusal(`date_range must be one of ${YOUTUBE_REPORT_PRESETS.join(', ')}.`);
  }
  return { preset: preset as YouTubeReportPreset };
}

// ── Fixed queries ────────────────────────────────────────────────────────────

/** Every channel-control field of an ad group, shared by the read and write queries so summarizeChannels sees the same fields. */
export const CHANNEL_FIELDS =
  'ad_group.demand_gen_ad_group_settings.channel_controls.channel_config, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.channel_strategy, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.youtube_in_stream, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.youtube_in_feed, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.youtube_shorts, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.discover, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.gmail, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.display, ' +
  'ad_group.demand_gen_ad_group_settings.channel_controls.selected_channels.maps';

const AD_FIELDS =
  'campaign.id, ad_group.id, ad_group_ad.resource_name, ad_group_ad.ad.id, ad_group_ad.ad.name, ad_group_ad.ad.type, ad_group_ad.status, ' +
  'ad_group_ad.primary_status, ad_group_ad.primary_status_reasons, ad_group_ad.policy_summary.approval_status, ad_group_ad.policy_summary.review_status, ' +
  'ad_group_ad.policy_summary.policy_topic_entries, ad_group_ad.ad.final_urls, ad_group_ad.ad.demand_gen_video_responsive_ad.videos, ' +
  'ad_group_ad.ad.video_responsive_ad.videos, ad_group_ad.ad.video_ad.video.asset';

export const youtubeQueries = {
  customer: () => 'SELECT customer.currency_code, customer.time_zone FROM customer',

  campaigns: () =>
    'SELECT campaign.id, campaign.name, campaign.status, campaign.primary_status, campaign.advertising_channel_type, campaign.bidding_strategy_type, ' +
    'campaign.start_date_time, campaign.end_date_time, campaign_budget.amount_micros, campaign_budget.period, campaign_budget.total_amount_micros, campaign_budget.explicitly_shared FROM campaign ' +
    `WHERE campaign.advertising_channel_type IN (${TYPE_LIST}) AND campaign.status != 'REMOVED' ORDER BY campaign.id LIMIT ${YOUTUBE_LIST_LIMIT}`,

  /** Channel controls of every Demand Gen ad group, to label each campaign (Video campaigns have none). */
  campaignChannels: () =>
    `SELECT campaign.id, ad_group.id, ad_group.status, ${CHANNEL_FIELDS} FROM ad_group ` +
    `WHERE campaign.advertising_channel_type = 'DEMAND_GEN' AND campaign.status != 'REMOVED' AND ad_group.status != 'REMOVED' LIMIT ${YOUTUBE_CHANNEL_ROWS_LIMIT}`,

  adGroups: (campaignId: string) =>
    `SELECT campaign.id, campaign.advertising_channel_type, ad_group.id, ad_group.name, ad_group.status, ad_group.primary_status, ad_group.primary_status_reasons, ${CHANNEL_FIELDS} ` +
    `FROM ad_group WHERE campaign.id = ${requireNumericId(campaignId, 'campaign_id')} AND campaign.advertising_channel_type IN (${TYPE_LIST}) AND ad_group.status != 'REMOVED' ORDER BY ad_group.id LIMIT ${YOUTUBE_LIST_LIMIT}`,

  ads: (campaignId: string) =>
    `SELECT ${AD_FIELDS} FROM ad_group_ad WHERE campaign.id = ${requireNumericId(campaignId, 'campaign_id')} ` +
    `AND campaign.advertising_channel_type IN (${TYPE_LIST}) AND ad_group_ad.status != 'REMOVED' ORDER BY ad_group_ad.ad.id LIMIT ${YOUTUBE_LIST_LIMIT}`,

  /** Video assets by resource name (customers/<id>/assets/<id>), at most VIDEO_ASSETS_PER_QUERY. */
  videoAssets: (assetNames: string[]) => {
    const names = [...new Set(assetNames)];
    if (!names.length || names.length > VIDEO_ASSETS_PER_QUERY || !names.every((n) => /^customers\/\d+\/assets\/\d+$/.test(n))) {
      throw new MetaToolkitRefusal('Invalid video asset list.');
    }
    return 'SELECT asset.resource_name, asset.youtube_video_asset.youtube_video_id, asset.youtube_video_asset.youtube_video_title, ' +
      'asset.policy_summary.approval_status, asset.policy_summary.review_status FROM asset ' +
      `WHERE asset.type = 'YOUTUBE_VIDEO' AND asset.resource_name IN (${names.map((n) => `'${n}'`).join(', ')})`;
  },

  /** No LIMIT: the totals need every row (ENG-3925). reportYouTubeCampaigns cuts the list it returns. */
  report: (range: YouTubeReportRange, split: boolean, campaignId?: string) => {
    const when = 'preset' in range ? `segments.date DURING ${range.preset}` : `segments.date BETWEEN '${range.startDate}' AND '${range.endDate}'`;
    const campaign = campaignId === undefined ? '' : ` AND campaign.id = ${requireNumericId(campaignId, 'campaign_id')}`;
    // segments.ad_sub_network_type must be selected with its parent segments.ad_network_type (Google Ads v24).
    const segments = split ? ', segments.ad_network_type, segments.ad_sub_network_type' : '';
    return 'SELECT campaign.id, campaign.name, campaign.advertising_channel_type' + segments +
      ', metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.video_trueview_views, metrics.video_trueview_view_rate, ' +
      'metrics.video_quartile_p25_rate, metrics.video_quartile_p50_rate, metrics.video_quartile_p75_rate, metrics.video_quartile_p100_rate ' +
      `FROM campaign WHERE campaign.advertising_channel_type IN (${TYPE_LIST}) AND ${when}${campaign} ORDER BY metrics.cost_micros DESC`;
  },

  diagnoseCampaign: (campaignId: string) =>
    'SELECT campaign.id, campaign.name, campaign.status, campaign.primary_status, campaign.primary_status_reasons, campaign.serving_status, ' +
    'campaign.advertising_channel_type, campaign.start_date_time, campaign.end_date_time, campaign_budget.status, campaign_budget.amount_micros, campaign_budget.period, campaign_budget.total_amount_micros FROM campaign ' +
    `WHERE campaign.id = ${requireNumericId(campaignId, 'campaign_id')}`,

  campaignType: (campaignId: string) =>
    `SELECT campaign.id, campaign.advertising_channel_type FROM campaign WHERE campaign.id = ${requireNumericId(campaignId, 'campaign_id')}`,

  today: (campaignId: string, day: string) => {
    if (!validDay(day)) throw new MetaToolkitRefusal('Invalid date.');
    return `SELECT campaign.id, metrics.impressions, metrics.cost_micros FROM campaign WHERE campaign.id = ${requireNumericId(campaignId, 'campaign_id')} AND segments.date = '${day}'`;
  },
};

// ── Source ───────────────────────────────────────────────────────────────────

export interface YouTubeAdsSource {
  /** Runs one fixed query. A truncated or malformed read throws; it is never returned as a short answer. */
  query(gaql: string): Promise<any[]>;
}

export async function openYouTubeAdsSource(userId: string, customerId: string): Promise<YouTubeAdsSource> {
  requireNumericId(customerId, 'customer_id');
  const { accessToken, loginCustomerId } = await googleAdsService.getAccountCredentials(userId, customerId);
  return {
    async query(gaql: string) {
      const completeness: { truncated?: boolean } = {};
      const rows = await googleAdsService.search(customerId, accessToken, gaql, loginCustomerId, completeness);
      if (completeness.truncated) throw new Error('Incomplete Google Ads read');
      return rows;
    },
  };
}

const notInAccount = (campaignId: string) => `Campaign ${campaignId} was not found in this Google Ads account.`;
const notYouTube = (campaignId: string, type: string) => `Campaign ${campaignId} is a ${type} campaign, not a YouTube one.`;
const isYouTubeType = (type: string) => (YOUTUBE_CAMPAIGN_TYPES as readonly string[]).includes(type);

/** ENG-3821: Google gives the same empty answer for a campaign that isn't in the account, or isn't a YouTube one, as for an empty one. */
async function refuseUnlessYouTubeCampaign(src: YouTubeAdsSource, campaignId: string): Promise<void> {
  const [row] = await src.query(youtubeQueries.campaignType(campaignId));
  if (!row) throw new MetaToolkitRefusal(notInAccount(campaignId));
  const type = String(row.campaign?.advertisingChannelType);
  if (!isYouTubeType(type)) throw new MetaToolkitRefusal(notYouTube(campaignId, type));
}

// ── Shaping ──────────────────────────────────────────────────────────────────

const micros = (value: unknown): number | null => {
  const n = Number(value);
  return value === undefined || value === null || !Number.isFinite(n) ? null : n / 1_000_000;
};
const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};
/** ENG-3640: a campaign's budget can be one total for its dates (CUSTOM_PERIOD, total_amount_micros) instead of a daily amount. */
const isTotalBudget = (budget: any): boolean => budget?.period === 'CUSTOM_PERIOD';
const idOf = (value: unknown): string => String(value ?? '');

const YOUTUBE_CHANNELS = [['youtubeInStream', 'YOUTUBE_IN_STREAM'], ['youtubeInFeed', 'YOUTUBE_IN_FEED'], ['youtubeShorts', 'YOUTUBE_SHORTS']] as const;
const OTHER_CHANNELS = [['discover', 'DISCOVER'], ['gmail', 'GMAIL'], ['display', 'DISPLAY'], ['maps', 'MAPS']] as const;
/** The YouTube placements a YouTube-only ad group has switched on (in-stream, in-feed, Shorts). */
export const YOUTUBE_CHANNEL_COUNT = YOUTUBE_CHANNELS.length;

export interface ChannelSummary {
  mode: 'SELECTED_CHANNELS' | 'CHANNEL_STRATEGY' | 'UNKNOWN';
  strategy?: string;
  youtube: string[];
  other: string[];
  youtube_only: boolean;
}

/**
 * Where one Demand Gen ad group may serve, from its channel controls. Anything unreadable or ambiguous is UNKNOWN, never
 * YouTube only. Google's JSON omits false booleans and may omit `channelConfig` (it is a one-of), so a `selectedChannels`
 * object with no `channelConfig` is read from its flags, with omitted flags meaning false.
 */
export function summarizeChannels(row: any): ChannelSummary {
  const unknown: ChannelSummary = { mode: 'UNKNOWN', youtube: [], other: [], youtube_only: false };
  const controls = row?.adGroup?.demandGenAdGroupSettings?.channelControls;
  if (!controls || typeof controls !== 'object') return unknown;
  const config = controls.channelConfig;
  const picked = controls.selectedChannels;
  const hasSelected = picked !== undefined && picked !== null;
  const hasStrategy = controls.channelStrategy !== undefined && controls.channelStrategy !== null;
  const wantsSelected = config === 'SELECTED_CHANNELS' || (config === undefined && hasSelected && !hasStrategy);
  const wantsStrategy = config === 'CHANNEL_STRATEGY' || (config === undefined && hasStrategy && !hasSelected);
  if (wantsSelected && typeof picked === 'object' && picked !== null) {
    const youtube = YOUTUBE_CHANNELS.filter(([key]) => picked[key] === true).map(([, name]) => name);
    const other = OTHER_CHANNELS.filter(([key]) => picked[key] === true).map(([, name]) => name);
    return { mode: 'SELECTED_CHANNELS', youtube, other, youtube_only: youtube.length > 0 && other.length === 0 };
  }
  if (wantsStrategy && typeof controls.channelStrategy === 'string') {
    // ALL_CHANNELS and ALL_OWNED_AND_OPERATED_CHANNELS both serve beyond YouTube.
    return { mode: 'CHANNEL_STRATEGY', strategy: controls.channelStrategy, youtube: [], other: [], youtube_only: false };
  }
  return unknown;
}

export type CampaignChannelLabel = 'YOUTUBE_ONLY' | 'MULTI_CHANNEL' | 'UNKNOWN' | 'CLASSIC_VIDEO';

/** Label for a campaign from its ad groups' channels. Multi-channel when any ad group serves beyond YouTube. */
export function campaignChannelLabel(type: string, groups: ChannelSummary[]): CampaignChannelLabel {
  if (type === 'VIDEO') return 'CLASSIC_VIDEO';
  if (!groups.length || groups.some((g) => g.mode === 'UNKNOWN')) return 'UNKNOWN';
  if (groups.every((g) => g.youtube_only)) return 'YOUTUBE_ONLY';
  return 'MULTI_CHANNEL';
}

const LABEL_NOTE: Record<CampaignChannelLabel, string> = {
  YOUTUBE_ONLY: 'Every ad group is limited to YouTube placements.',
  MULTI_CHANNEL: 'At least one ad group also serves beyond YouTube (Discover, Gmail, Display, Maps or all channels), so spend is not YouTube only.',
  UNKNOWN: 'The channel setting could not be read for every ad group, so do not say this is YouTube only.',
  CLASSIC_VIDEO: 'A classic Video campaign: Zoma can read and report it but cannot change it. Changes are made in Google Ads.',
};

/** Said instead of a label when the ad group read hit its row cap: the labels would rest on a cut list. */
const CHANNELS_CUT_NOTE = `There are ${YOUTUBE_CHANNEL_ROWS_LIMIT} or more Demand Gen ad groups in this account, more than Zoma can read to label campaigns, so do not say this is YouTube only. Check the channels in Google Ads.`;

export async function listYouTubeCampaigns(src: YouTubeAdsSource) {
  const [customerRows, rows, channelRows] = await Promise.all([
    src.query(youtubeQueries.customer()), src.query(youtubeQueries.campaigns()), src.query(youtubeQueries.campaignChannels()),
  ]);
  const currency = customerRows[0]?.customer?.currencyCode ?? null;
  // The channel read is capped and googleAdsService cannot tell a capped read from a complete one, so a full batch means ad groups may be missing.
  const channelsCut = channelRows.length >= YOUTUBE_CHANNEL_ROWS_LIMIT;
  const byCampaign = new Map<string, ChannelSummary[]>();
  for (const r of channelRows) {
    const id = idOf(r.campaign?.id);
    byCampaign.set(id, [...(byCampaign.get(id) ?? []), summarizeChannels(r)]);
  }
  const campaigns = rows.map((r: any) => {
    const id = idOf(r.campaign?.id);
    const type = String(r.campaign?.advertisingChannelType ?? '');
    const label = channelsCut && type !== 'VIDEO' ? 'UNKNOWN' : campaignChannelLabel(type, byCampaign.get(id) ?? []);
    return {
      id,
      name: r.campaign?.name ?? null,
      type,
      status: r.campaign?.status ?? null,
      primary_status: r.campaign?.primaryStatus ?? null,
      bidding_strategy: r.campaign?.biddingStrategyType ?? null,
      daily_budget: isTotalBudget(r.campaignBudget) ? null : micros(r.campaignBudget?.amountMicros),
      ...(isTotalBudget(r.campaignBudget) ? { total_budget: micros(r.campaignBudget.totalAmountMicros) } : {}),
      budget_shared: r.campaignBudget?.explicitlyShared === true,
      start: r.campaign?.startDateTime ?? null,
      end: r.campaign?.endDateTime || null,
      channels: label,
      channels_note: channelsCut && type !== 'VIDEO' ? CHANNELS_CUT_NOTE : LABEL_NOTE[label],
    };
  });
  return { success: true, currency, campaigns, count: campaigns.length, ...(campaigns.length >= YOUTUBE_LIST_LIMIT || channelsCut ? { truncated: true } : {}) };
}

export async function listYouTubeAdGroups(src: YouTubeAdsSource, campaignId: string) {
  const rows = await src.query(youtubeQueries.adGroups(campaignId));
  if (!rows.length) await refuseUnlessYouTubeCampaign(src, campaignId);
  const ad_groups = rows.map((r: any) => {
    const channels = String(r.campaign?.advertisingChannelType) === 'DEMAND_GEN' ? summarizeChannels(r) : undefined;
    return {
      id: idOf(r.adGroup?.id),
      name: r.adGroup?.name ?? null,
      status: r.adGroup?.status ?? null,
      primary_status: r.adGroup?.primaryStatus ?? null,
      primary_status_reasons: r.adGroup?.primaryStatusReasons ?? [],
      ...(channels ? { channels } : {}),
    };
  });
  return { success: true, campaign_id: campaignId, ad_groups, count: ad_groups.length, ...(ad_groups.length >= YOUTUBE_LIST_LIMIT ? { truncated: true } : {}) };
}

/** The video asset resource names an ad row uses (Demand Gen video ad, video responsive ad, or classic video ad). */
function adVideoAssetNames(row: any): string[] {
  const ad = row?.adGroupAd?.ad;
  const lists = [ad?.demandGenVideoResponsiveAd?.videos, ad?.videoResponsiveAd?.videos];
  const names = lists.flatMap((l) => (Array.isArray(l) ? l.map((v: any) => v?.asset) : []));
  if (ad?.videoAd?.video?.asset) names.push(ad.videoAd.video.asset);
  return names.filter((n): n is string => typeof n === 'string' && /^customers\/\d+\/assets\/\d+$/.test(n));
}

async function readVideoAssets(src: YouTubeAdsSource, adRows: any[]) {
  const names = [...new Set(adRows.flatMap(adVideoAssetNames))];
  const assets = new Map<string, { youtube_video_id: string | null; title: string | null; approval: string | null; review: string | null }>();
  // ENG-3911: every video is read. One left out would hide a disapproval from the delivery diagnosis.
  const batches: string[][] = [];
  for (let i = 0; i < names.length; i += VIDEO_ASSETS_PER_QUERY) batches.push(names.slice(i, i + VIDEO_ASSETS_PER_QUERY));
  for (const r of (await Promise.all(batches.map((batch) => src.query(youtubeQueries.videoAssets(batch))))).flat()) {
    assets.set(String(r.asset?.resourceName), {
      youtube_video_id: r.asset?.youtubeVideoAsset?.youtubeVideoId ?? null,
      title: r.asset?.youtubeVideoAsset?.youtubeVideoTitle ?? null,
      approval: r.asset?.policySummary?.approvalStatus ?? null,
      review: r.asset?.policySummary?.reviewStatus ?? null,
    });
  }
  return assets;
}

function shapeAd(row: any, assets: Map<string, any>) {
  const ad = row.adGroupAd;
  return {
    id: idOf(ad?.ad?.id),
    ad_group_id: idOf(row.adGroup?.id),
    name: ad?.ad?.name ?? null,
    type: ad?.ad?.type ?? null,
    status: ad?.status ?? null,
    primary_status: ad?.primaryStatus ?? null,
    primary_status_reasons: ad?.primaryStatusReasons ?? [],
    approval_status: ad?.policySummary?.approvalStatus ?? null,
    review_status: ad?.policySummary?.reviewStatus ?? null,
    policy_topics: (ad?.policySummary?.policyTopicEntries ?? []).map((t: any) => ({ topic: t?.topic ?? null, type: t?.type ?? null })),
    final_urls: ad?.ad?.finalUrls ?? [],
    videos: adVideoAssetNames(row).map((asset) => ({ asset, ...(assets.get(asset) ?? { youtube_video_id: null, title: null, approval: null, review: null }) })),
  };
}

export async function listYouTubeAds(src: YouTubeAdsSource, campaignId: string) {
  const rows = await src.query(youtubeQueries.ads(campaignId));
  if (!rows.length) await refuseUnlessYouTubeCampaign(src, campaignId);
  const assets = await readVideoAssets(src, rows);
  const ads = rows.map((r: any) => shapeAd(r, assets));
  return { success: true, campaign_id: campaignId, ads, count: ads.length, ...(ads.length >= YOUTUBE_LIST_LIMIT ? { truncated: true } : {}) };
}

// ── Reporting ────────────────────────────────────────────────────────────────

export async function reportYouTubeCampaigns(src: YouTubeAdsSource, args: { range: YouTubeReportRange; split: boolean; campaignId?: string }) {
  const [customerRows, rows] = await Promise.all([src.query(youtubeQueries.customer()), src.query(youtubeQueries.report(args.range, args.split, args.campaignId))]);
  if (args.campaignId !== undefined && !rows.length) await refuseUnlessYouTubeCampaign(src, args.campaignId);
  const currency = customerRows[0]?.customer?.currencyCode ?? null;
  const totals = { impressions: 0, clicks: 0, cost: 0, conversions: 0, trueview_views: 0 };
  const lines = rows.map((r: any) => {
    const m = r.metrics ?? {};
    const cost = micros(m.costMicros) ?? 0;
    const views = num(m.videoTrueviewViews);
    totals.impressions += num(m.impressions);
    totals.clicks += num(m.clicks);
    totals.cost += cost;
    totals.conversions += num(m.conversions);
    totals.trueview_views += views;
    return {
      campaign_id: idOf(r.campaign?.id),
      campaign: r.campaign?.name ?? null,
      type: r.campaign?.advertisingChannelType ?? null,
      ...(args.split ? { network: r.segments?.adNetworkType ?? null, youtube_surface: r.segments?.adSubNetworkType ?? null } : {}),
      impressions: num(m.impressions),
      clicks: num(m.clicks),
      cost,
      conversions: num(m.conversions),
      trueview_views: views,
      // Google's own rates, as returned (fractions: 0.25 = 25%). Not recomputed: Google's view-rate denominator depends on the format.
      view_rate: m.videoTrueviewViewRate ?? null,
      quartiles: { p25: m.videoQuartileP25Rate ?? null, p50: m.videoQuartileP50Rate ?? null, p75: m.videoQuartileP75Rate ?? null, p100: m.videoQuartileP100Rate ?? null },
      // cost / TrueView views, computed here (null when there are no views).
      cost_per_view: views > 0 ? cost / views : null,
    };
  });
  return {
    success: true,
    currency,
    range: args.range,
    split: args.split ? 'YOUTUBE_SURFACE' : 'NONE',
    rows: lines.slice(0, YOUTUBE_LIST_LIMIT),
    totals: { ...totals, cost_per_view: totals.trueview_views > 0 ? totals.cost / totals.trueview_views : null },
    note: 'Money is in the account currency, major units. YouTube surfaces (YOUTUBE_INSTREAM, YOUTUBE_INFEED, YOUTUBE_SHORTS) are only broken out for Demand Gen campaigns; other rows show UNSEGMENTED.',
    ...(lines.length > YOUTUBE_LIST_LIMIT ? { truncated: true } : {}),
  };
}

// ── Delivery diagnosis ───────────────────────────────────────────────────────

export type YouTubeServingState =
  | 'BLOCKED_BY_CAMPAIGN' | 'BLOCKED_BY_BUDGET' | 'BLOCKED_BY_AD_GROUP' | 'BLOCKED_BY_AD' | 'BLOCKED_BY_POLICY' | 'READY' | 'DELIVERING' | 'UNVERIFIED';

export interface YouTubeBlocker { state: YouTubeServingState; entity_id: string; reason: string }

const dayOf = (value: unknown): string | null => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);
const DIAGNOSE_CUT_NOTE = `This campaign has ${YOUTUBE_LIST_LIMIT} or more ad groups or ads, more than Zoma can read in full, so its ad group, ad and channel state is not judged. Check it in Google Ads.`;
const BUDGET_UNREAD_NOTE = "Google Ads did not return the campaign's budget amount, so the budget is not judged. Check it in Google Ads.";
/** CampaignPrimaryStatus values (Google Ads API v24) under which a campaign does not serve. */
const BLOCKING_PRIMARY_STATUSES = ['MISCONFIGURED', 'NOT_ELIGIBLE', 'PENDING', 'ENDED', 'PAUSED', 'REMOVED'];
const APPROVED = ['APPROVED', 'APPROVED_LIMITED', 'AREA_OF_INTEREST_ONLY'];
const REVIEWED = ['REVIEWED', 'ELIGIBLE_MAY_SERVE'];

/** The first blocker in this order is the state. Pure: all inputs are rows already read. */
export function diagnoseFromRows(input: {
  campaignId: string; today: string; campaignRow: any; adGroupRows: any[]; adRows: any[]; assets: Map<string, any>; todayRow?: any;
  /** The ad group or ad read hit its row cap: only the campaign and budget blockers can be trusted, never READY or DELIVERING. */
  truncated?: boolean;
}) {
  const { campaignRow, adGroupRows, adRows, assets, today } = input;
  const cut = input.truncated === true;
  const campaign = campaignRow.campaign ?? {};
  const budget = campaignRow.campaignBudget ?? {};
  const blockers: YouTubeBlocker[] = [];
  const block = (state: YouTubeServingState, entity_id: string, reason: string) => blockers.push({ state, entity_id, reason });

  const start = dayOf(campaign.startDateTime);
  const end = dayOf(campaign.endDateTime);
  if (campaign.status !== 'ENABLED' || (start !== null && start > today) || (end !== null && end < today)) {
    block('BLOCKED_BY_CAMPAIGN', input.campaignId, `${campaign.status}; dates=${start ?? 'unknown'}..${end ?? 'indefinite'}`);
  }
  // Google's own verdict on the campaign. ELIGIBLE, LIMITED and LEARNING still serve; these do not, whatever the other checks say.
  if (BLOCKING_PRIMARY_STATUSES.includes(String(campaign.primaryStatus))) {
    const why = Array.isArray(campaign.primaryStatusReasons) && campaign.primaryStatusReasons.length ? ` (${campaign.primaryStatusReasons.join(', ')})` : '';
    block('BLOCKED_BY_CAMPAIGN', input.campaignId, `Google reports the campaign as ${campaign.primaryStatus}${why}`);
  }
  if (budget.status !== undefined && budget.status !== 'ENABLED') block('BLOCKED_BY_BUDGET', input.campaignId, `budget ${budget.status}`);
  const total = isTotalBudget(budget);
  // ENG-3642: Google can answer without the amount. That is an unread budget, not a budget of 0.
  const budgetAmount = micros(total ? budget.totalAmountMicros : budget.amountMicros);
  if (budgetAmount === 0) block('BLOCKED_BY_BUDGET', input.campaignId, `${total ? 'total' : 'daily'} budget is 0`);

  const groups = adGroupRows.map((r) => ({
    id: idOf(r.adGroup?.id), name: r.adGroup?.name ?? null, status: r.adGroup?.status ?? null,
    primary_status: r.adGroup?.primaryStatus ?? null, primary_status_reasons: r.adGroup?.primaryStatusReasons ?? [],
    channels: String(campaign.advertisingChannelType) === 'DEMAND_GEN' ? summarizeChannels(r) : undefined,
  }));
  const enabledGroups = groups.filter((g) => g.status === 'ENABLED');
  const ads = adRows.map((r) => shapeAd(r, assets));
  const liveGroupIds = new Set(enabledGroups.map((g) => g.id));
  const enabledAds = ads.filter((a) => a.status === 'ENABLED' && liveGroupIds.has(a.ad_group_id));
  /** Why one ad cannot serve: its own review state, or a disapproved video on it. Empty = viable. */
  const adIssues = (a: (typeof ads)[number]): string[] => [
    ...(APPROVED.includes(String(a.approval_status)) && REVIEWED.includes(String(a.review_status)) ? [] : [`${a.approval_status}; ${a.review_status}`]),
    ...a.videos.filter((v: any) => v.approval === 'DISAPPROVED').map((v: any) => `video ${v.youtube_video_id ?? v.asset} is DISAPPROVED`),
  ];
  const viableAds = enabledAds.filter((a) => adIssues(a).length === 0);
  const adProblems = enabledAds.map((a) => ({ ad_id: a.id, issues: adIssues(a) })).filter((a) => a.issues.length);
  // From a cut list "no enabled ad group" or "no ad" could be false, so the ad group and ad blockers are only judged on complete lists.
  if (!cut) {
    if (!groups.length) block('BLOCKED_BY_AD_GROUP', input.campaignId, 'no ad groups');
    else if (!enabledGroups.length) for (const g of groups) block('BLOCKED_BY_AD_GROUP', g.id, String(g.status));
    if (!ads.length) block('BLOCKED_BY_AD', input.campaignId, 'no ads');
    else if (!enabledAds.length && enabledGroups.length) for (const a of ads) block('BLOCKED_BY_AD', a.id, String(a.status));
    else if (enabledAds.length && !viableAds.length) {
      // Approval belongs to each ad: the campaign is blocked by policy only when no enabled ad can serve.
      for (const a of enabledAds) block('BLOCKED_BY_POLICY', a.id, adIssues(a).join('; '));
    }
  }

  const impressions = num(input.todayRow?.metrics?.impressions);
  const cost = micros(input.todayRow?.metrics?.costMicros) ?? 0;
  const state: YouTubeServingState = blockers[0]?.state ?? (cut ? 'UNVERIFIED' : impressions > 0 || cost > 0 ? 'DELIVERING' : budgetAmount === null ? 'UNVERIFIED' : 'READY');

  const type = String(campaign.advertisingChannelType);
  const label: CampaignChannelLabel = cut && type !== 'VIDEO' ? 'UNKNOWN' : campaignChannelLabel(type, groups.map((g) => g.channels).filter((c): c is ChannelSummary => !!c));
  const notes: string[] = [cut ? DIAGNOSE_CUT_NOTE : LABEL_NOTE[label]];
  if (budgetAmount === null) notes.push(BUDGET_UNREAD_NOTE);
  if (campaign.primaryStatus && campaign.primaryStatus !== 'ELIGIBLE') {
    notes.push(`Google's own status for the campaign: ${campaign.primaryStatus}${(campaign.primaryStatusReasons ?? []).length ? ` (${campaign.primaryStatusReasons.join(', ')})` : ''}.`);
  }
  if (adProblems.length && viableAds.length) {
    const rest = blockers.length ? 'but the campaign is blocked for the reason above.' : 'so the ads are not the reason it is blocked.';
    notes.push(`${adProblems.length} enabled ad(s) cannot serve (${adProblems.map((a) => `${a.ad_id}: ${a.issues.join('; ')}`).join(' | ')}); ${viableAds.length} can, ${rest}`);
  }
  if (state === 'READY') notes.push('Nothing blocks delivery, but there are no impressions or spend yet today; new campaigns can take time to start.');

  return {
    success: state !== 'UNVERIFIED',
    campaign_id: input.campaignId,
    name: campaign.name ?? null,
    type,
    state,
    serving: state === 'DELIVERING',
    ready: state === 'READY' || state === 'DELIVERING',
    ...(state === 'UNVERIFIED' ? { error: `Delivery could not be verified: ${cut ? DIAGNOSE_CUT_NOTE : BUDGET_UNREAD_NOTE}` } : {}),
    ...(cut ? { truncated: true } : {}),
    blockers,
    ...(adProblems.length ? { ad_issues: adProblems } : {}),
    notes,
    channels: label,
    ad_groups: groups,
    ads,
    today: { date: today, impressions, cost },
  };
}

/** A calendar date (YYYY-MM-DD) in the given IANA time zone. */
export function dayInTimeZone(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  return ['year', 'month', 'day'].map((k) => parts.find((p) => p.type === k)!.value).join('-');
}

export async function diagnoseYouTubeCampaign(src: YouTubeAdsSource, campaignId: string, now: Date = new Date()) {
  try {
    const customerRows = await src.query(youtubeQueries.customer());
    const timeZone = customerRows[0]?.customer?.timeZone;
    if (typeof timeZone !== 'string') throw new Error('Missing account time zone');
    const today = dayInTimeZone(timeZone, now);
    const campaignRows = await src.query(youtubeQueries.diagnoseCampaign(campaignId));
    if (!campaignRows.length) throw new MetaToolkitRefusal(notInAccount(campaignId));
    const type = String(campaignRows[0].campaign?.advertisingChannelType);
    if (!isYouTubeType(type)) {
      throw new MetaToolkitRefusal(`${notYouTube(campaignId, type)} For Search campaigns use call_google_ads_reporting_api with mode serving_chain.`);
    }
    const [adGroupRows, adRows, todayRows] = await Promise.all([
      src.query(youtubeQueries.adGroups(campaignId)), src.query(youtubeQueries.ads(campaignId)), src.query(youtubeQueries.today(campaignId, today)),
    ]);
    const assets = await readVideoAssets(src, adRows);
    // The two reads are capped, and a capped read looks complete to googleAdsService.
    const truncated = adGroupRows.length >= YOUTUBE_LIST_LIMIT || adRows.length >= YOUTUBE_LIST_LIMIT;
    return { ...diagnoseFromRows({ campaignId, today, campaignRow: campaignRows[0], adGroupRows, adRows, assets, todayRow: todayRows[0], truncated }), checked_at: now.toISOString() };
  } catch (error) {
    if (error instanceof MetaToolkitRefusal) throw error;
    // A failed read is a failure, said in one line, never a verdict.
    return {
      success: false,
      campaign_id: campaignId,
      state: 'UNVERIFIED' as const,
      serving: false,
      ready: false,
      error: `Delivery could not be verified: ${error instanceof Error ? error.message : 'Google Ads read failed'}.`,
      ...googleAdsFailureReason(error),
    };
  }
}
