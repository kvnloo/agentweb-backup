/**
 * Zoma YouTube Ads toolkit manifest. Dark until ZOMA_YOUTUBE_ADS_ENABLED is "read" or "true" (and ZOMA_GOOGLE_ENABLED is
 * "true": YouTube ads are campaigns on the user's Google Ads connection).
 *
 * youtube_ads_read runs fixed queries (services/youtubeAdsReadService.ts):
 *   CAMPAIGN LIST                     Demand Gen and Video campaigns, each labelled YOUTUBE_ONLY / MULTI_CHANNEL / CLASSIC_VIDEO / UNKNOWN
 *   AD_GROUP LIST  (campaign_id)      ad groups with their channel controls
 *   AD LIST        (campaign_id)      video ads, their review state and the videos they use
 *   CAMPAIGN REPORT (campaign_id?)    TrueView views, view rate, cost per view, quartiles; optionally split by YouTube surface
 *   CAMPAIGN DIAGNOSE (campaign_id)   why it is or is not delivering
 * youtube_ads_write (ZOMA_YOUTUBE_ADS_ENABLED=true only; see youtubeAdsToolkitWrites.ts) creates a Demand Gen campaign limited to
 * YouTube and enables / pauses / re-budgets it. In "read" mode it is not listed and is refused at call time.
 * Anything else is refused before any account lookup or Google call.
 */
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { withUseWhen } from './zomaUseWhen';
import { youtubeAdsWritesEnabled } from './zomaToolDefinitions';
import { YOUTUBE_WRITE_ENTITIES } from './youtubeAdsWriteValidation';
import {
  diagnoseYouTubeCampaign, listYouTubeAdGroups, listYouTubeAds, listYouTubeCampaigns, openYouTubeAdsSource, parseReportRange,
  reportYouTubeCampaigns, requireNumericId, YOUTUBE_REPORT_PRESETS, type YouTubeAdsSource, type YouTubeReportRange,
} from '../services/youtubeAdsReadService';

export const YOUTUBE_ADS_READ_TOOL = 'youtube_ads_read';
export const YOUTUBE_ADS_WRITE_TOOL = 'youtube_ads_write';
const YOUTUBE_ADS_TOOL_NAMES = [YOUTUBE_ADS_READ_TOOL, YOUTUBE_ADS_WRITE_TOOL] as const;

export function isYouTubeAdsToolkitWrite(name: string): boolean {
  return name === YOUTUBE_ADS_WRITE_TOOL;
}

/** In read mode the write tool is routed only to be refused, before any scope check, paywall, lookup or Google call. */
export function refuseYouTubeWriteWhenNotOffered(name: string, env: NodeJS.ProcessEnv = process.env): void {
  if (isYouTubeAdsToolkitWrite(name) && !youtubeAdsWritesEnabled(env)) {
    throw new MetaToolkitRefusal('Creating and changing YouTube ads is not available yet. Reading YouTube ads (youtube_ads_read) is.');
  }
}

/** entity_type -> actions, with the arguments each needs. */
const YOUTUBE_READ_SURFACE: Record<string, readonly string[]> = {
  CAMPAIGN: ['LIST', 'REPORT', 'DIAGNOSE'],
  AD_GROUP: ['LIST'],
  AD: ['LIST'],
};

const ALLOWED_ARGS = ['customer_id', 'entity_type', 'action', 'campaign_id', 'date_range', 'start_date', 'end_date', 'split_by_surface'] as const;
/** Arguments that mean "change something". Named so the refusal can say why. */
const WRITE_ARGS = ['confirm', 'preview_token', 'status', 'amount', 'name', 'headlines', 'descriptions', 'final_url', 'data'];
/** Overrides that no external caller may use on a write. */
const OVERRIDE_ARGS = ['client_id', 'override_tracking_check', 'tracking_override_token'];

/** The actions a surface table lists for an entity. Own keys only: "constructor" or "__proto__" is an unknown entity, not a lookup on Object.prototype. */
function surfaceActions(surface: Readonly<Record<string, readonly string[]>>, entity: string): readonly string[] {
  return Object.prototype.hasOwnProperty.call(surface, entity) ? surface[entity] : [];
}

export function isYouTubeAdsToolkitTool(name: string): boolean {
  return (YOUTUBE_ADS_TOOL_NAMES as readonly string[]).includes(name);
}

const DESCRIPTION =
  'YouTube ads on the connected Google Ads account (Demand Gen and Video campaigns); nothing changes. ' +
  'CAMPAIGN LIST: each campaign with a channels label: YOUTUBE_ONLY, MULTI_CHANNEL (also serves beyond YouTube: say so), CLASSIC_VIDEO (read only) or UNKNOWN (never call it YouTube only). ' +
  'AD_GROUP LIST and AD LIST (campaign_id): channel controls; video ads with review state and the YouTube videos they use. ' +
  'CAMPAIGN REPORT (optional campaign_id; date_range or start_date + end_date; split_by_surface for in-stream, in-feed and Shorts): impressions, clicks, cost, conversions, TrueView views, view rate, cost per view and quartile rates. ' +
  'CAMPAIGN DIAGNOSE (campaign_id): why a YouTube campaign is or is not delivering (campaign, budget, ad group, ad review, video review). ' +
  'Money is in the account currency, major units. Creating or changing YouTube campaigns is youtube_ads_write (when it is offered).';

const WRITE_DESCRIPTION =
  'Create and change YouTube ads on the connected Google Ads account: Demand Gen campaigns limited to YouTube placements (in-stream, in-feed, Shorts). ' +
  'Every write is two calls: first without confirm (returns a PREVIEW and preview_token; nothing is created, and Google has already checked the request), show the preview to the user, ' +
  'then after their explicit approval repeat the exact same call with confirm=true and the preview_token (single use, 15 minutes). A write is done only when the result says verification CONFIRMED. ' +
  'CAMPAIGN CREATE (name, amount = daily budget in major units of the account currency, bidding_strategy MAXIMIZE_CLICKS | MAXIMIZE_CONVERSIONS (needs recent recorded conversions; adding target_cpa makes it the Target CPA strategy), ' +
  'contains_eu_political_advertising true|false (ask the user; never assume), location_target_ids at least one (google_ads_read LOCATION SEARCH), language_ids at least one, final_url https, business_name <=25, ' +
  'logo_asset_resource_name (a square image from google_ads_write ASSET UPLOAD asset_type LOGO), video_ids 1-5 (YouTube video ids or links; the user must have the rights; public videos are the safe choice, unlisted ones may not serve), headlines 1-5 <=40, long_headlines 1-5 <=90, descriptions 1-5 <=90; ' +
  'optional audience: age_ranges, genders, include_unknown_demographics, user_list_resource_names, user_interest_resource_names) creates the budget, campaign, ad group and video ad in ONE request, all PAUSED. ' +
  'UPDATE status ENABLED|PAUSED on a CAMPAIGN (campaign_resource_name), AD_GROUP (ad_group_resource_name) or AD (ad_resource_name) of a Demand Gen campaign; BUDGET UPDATE (budget_resource_name, amount). ' +
  'Going live needs the campaign, an ad group and an ad all ENABLED: enable each with its own preview and approval, and never say a campaign is live until all three are. ' +
  'Enabling is refused for a campaign not limited to YouTube and when the landing page cannot be shown to measure conversions (this cannot be overridden). Classic Video campaigns can be read and paused (with google_ads_write), not otherwise changed.';

const PARAMS: Record<string, any> = {
  customer_id: { type: 'string', description: 'Google Ads customer id (numeric, no dashes), from zoma_status.' },
  entity_type: { type: 'string', enum: Object.keys(YOUTUBE_READ_SURFACE), description: 'CAMPAIGN (LIST, REPORT, DIAGNOSE), AD_GROUP (LIST) or AD (LIST).' },
  action: { type: 'string', enum: ['LIST', 'REPORT', 'DIAGNOSE'], description: 'See the description for which entity supports which action.' },
  campaign_id: { type: 'string', description: 'Numeric campaign id from CAMPAIGN LIST. Required for AD_GROUP LIST, AD LIST and DIAGNOSE; optional for REPORT.' },
  date_range: { type: 'string', enum: [...YOUTUBE_REPORT_PRESETS], description: 'REPORT: a preset range (default LAST_7_DAYS). Not together with start_date / end_date.' },
  start_date: { type: 'string', description: 'REPORT: first day, YYYY-MM-DD, with end_date (at most 366 days).' },
  end_date: { type: 'string', description: 'REPORT: last day, YYYY-MM-DD.' },
  split_by_surface: { type: 'boolean', description: 'REPORT: break Demand Gen results out by YouTube surface (in-stream, in-feed, Shorts).' },
};

const num = (description: string) => ({ type: 'array', items: { type: 'number' }, description });
const strs = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
const WRITE_PARAMS: Record<string, any> = {
  customer_id: PARAMS.customer_id,
  entity_type: { type: 'string', enum: Object.keys(YOUTUBE_WRITE_ENTITIES), description: 'CAMPAIGN (CREATE, UPDATE), AD_GROUP (UPDATE), AD (UPDATE) or BUDGET (UPDATE).' },
  action: { type: 'string', enum: ['CREATE', 'UPDATE'], description: 'See the description for which entity supports which action.' },
  name: { type: 'string', description: 'CAMPAIGN CREATE: the campaign name (1-100 characters, unique in the account).' },
  amount: { type: 'number', description: 'CAMPAIGN CREATE and BUDGET UPDATE: the daily budget in MAJOR units of the account currency (25 = 25.00). Converted to micros; the preview echoes both.' },
  bidding_strategy: { type: 'string', enum: ['MAXIMIZE_CLICKS', 'MAXIMIZE_CONVERSIONS'], description: 'CAMPAIGN CREATE. MAXIMIZE_CONVERSIONS needs recently recorded conversions on the account.' },
  target_cpa: { type: 'number', description: 'CAMPAIGN CREATE with MAXIMIZE_CONVERSIONS only: optional target cost per conversion in major units. Setting it makes the campaign use the Target CPA strategy (Demand Gen does not accept a target on Maximize conversions).' },
  contains_eu_political_advertising: { type: 'boolean', description: 'CAMPAIGN CREATE, required: ask the user whether the campaign contains political advertising targeted at the European Union. Never assume.' },
  location_target_ids: num('CAMPAIGN CREATE: 1-50 Google location ids (google_ads_read LOCATION SEARCH). Required; there is no worldwide default.'),
  language_ids: num('CAMPAIGN CREATE: 1-10 Google language constant ids (for example 1000 is English). Required.'),
  final_url: { type: 'string', description: 'CAMPAIGN CREATE: the https landing page.' },
  business_name: { type: 'string', description: 'CAMPAIGN CREATE: the business name shown on the ad (at most 25 characters).' },
  logo_asset_resource_name: { type: 'string', description: 'CAMPAIGN CREATE: customers/<id>/assets/<id> of a square (1:1) logo of at least 128x128 pixels, from google_ads_write ASSET UPLOAD asset_type LOGO.' },
  video_ids: strs('CAMPAIGN CREATE: 1-5 YouTube video ids or youtube.com / youtu.be links the user has the rights to advertise. Public videos are the safe choice (Google says an unlisted video may not serve); videos under 10 seconds do not serve in-stream.'),
  headlines: strs('CAMPAIGN CREATE: 1-5 headlines of at most 40 characters.'),
  long_headlines: strs('CAMPAIGN CREATE: 1-5 long headlines of at most 90 characters.'),
  descriptions: strs('CAMPAIGN CREATE: 1-5 descriptions of at most 90 characters.'),
  age_ranges: { type: 'array', items: { type: 'object', properties: { min_age: { type: 'number' }, max_age: { type: 'number' } }, required: ['min_age'] }, description: 'CAMPAIGN CREATE audience: age ranges. min_age is 18, 25, 35, 45, 55 or 65; max_age is 24, 34, 44, 54, 64 or omitted for no upper limit.' },
  genders: { type: 'array', items: { type: 'string', enum: ['MALE', 'FEMALE'] }, description: 'CAMPAIGN CREATE audience: genders to include.' },
  include_unknown_demographics: { type: 'boolean', description: 'CAMPAIGN CREATE audience: also include people whose age or gender is unknown. Default true.' },
  user_list_resource_names: strs("CAMPAIGN CREATE audience: customers/<id>/userLists/<id> the account already owns (for example website visitors or a customer list)."),
  user_interest_resource_names: strs('CAMPAIGN CREATE audience: customers/<id>/userInterests/<id> Google affinity or in-market segments.'),
  campaign_resource_name: { type: 'string', description: 'CAMPAIGN UPDATE: customers/<id>/campaigns/<id> of a Demand Gen campaign.' },
  ad_group_resource_name: { type: 'string', description: 'AD_GROUP UPDATE: customers/<id>/adGroups/<id>.' },
  ad_resource_name: { type: 'string', description: 'AD UPDATE: customers/<id>/adGroupAds/<adGroupId>~<adId>.' },
  budget_resource_name: { type: 'string', description: 'BUDGET UPDATE: customers/<id>/campaignBudgets/<id> of a budget used only by Demand Gen campaigns.' },
  status: { type: 'string', enum: ['ENABLED', 'PAUSED'], description: 'UPDATE of a CAMPAIGN, AD_GROUP or AD (alone). Creates are always PAUSED; enabling is its own preview and approval.' },
  confirm: { type: 'boolean', description: 'Omit to get a PREVIEW (nothing changes). Set true only after the user explicitly approved that preview, together with its preview_token.' },
  preview_token: { type: 'string', description: 'The preview_token returned by the preview the user approved. Single use, 15 minutes; the call must repeat the previewed arguments exactly.' },
};

/** The YouTube Ads tool definitions: the read tool, plus the write tool only in full mode. */
export function getYouTubeAdsToolkitManifest(writes: boolean = youtubeAdsWritesEnabled()) {
  return withUseWhen([
    {
      name: YOUTUBE_ADS_READ_TOOL,
      description: DESCRIPTION,
      inputSchema: { type: 'object', properties: PARAMS, required: ['customer_id', 'entity_type', 'action'], additionalProperties: false },
    },
    ...(writes ? [{
      name: YOUTUBE_ADS_WRITE_TOOL,
      description: WRITE_DESCRIPTION,
      inputSchema: { type: 'object', properties: WRITE_PARAMS, required: ['customer_id', 'entity_type', 'action'], additionalProperties: false },
    }] : []),
  ]);
}

/** The write tool's surface check: entity and action only; the per-operation arguments are validated by validateYouTubeWriteShape. */
function assertYouTubeWriteSurface(args: any): void {
  const sent = Object.keys(args && typeof args === 'object' ? args : {});
  const overrides = sent.filter((k) => OVERRIDE_ARGS.includes(k) && args[k] !== undefined);
  if (overrides.length) throw new MetaToolkitRefusal(`${overrides.join(', ')} is not available to external YouTube Ads callers.`);
  if (typeof args?.entity_type !== 'string' || typeof args?.action !== 'string') throw new MetaToolkitRefusal('entity_type and action are required strings.');
  if (!surfaceActions(YOUTUBE_WRITE_ENTITIES, args.entity_type).includes(args.action)) {
    throw new MetaToolkitRefusal(`${args.entity_type} ${args.action} is not part of the YouTube Ads write surface.`);
  }
}

/** Throws MetaToolkitRefusal (the toolkit's tool-level refusal) when outside the surface. */
export function assertYouTubeAdsToolkitCall(name: string, args: any): void {
  if (!isYouTubeAdsToolkitTool(name)) throw new MetaToolkitRefusal(`Tool ${name} is not part of the YouTube Ads toolkit.`);
  if (isYouTubeAdsToolkitWrite(name)) return assertYouTubeWriteSurface(args);
  const sent = Object.keys(args && typeof args === 'object' ? args : {});
  const writeArgs = sent.filter((k) => WRITE_ARGS.includes(k) && args[k] !== undefined);
  if (writeArgs.length) {
    throw new MetaToolkitRefusal(`${YOUTUBE_ADS_READ_TOOL} is read-only and does not take ${writeArgs.join(', ')}. ${youtubeAdsWritesEnabled() ? `To create or change YouTube ads use ${YOUTUBE_ADS_WRITE_TOOL}.` : 'Creating or changing YouTube ads is not available yet.'}`);
  }
  const unknown = sent.filter((k) => !(ALLOWED_ARGS as readonly string[]).includes(k) && args[k] !== undefined);
  if (unknown.length) throw new MetaToolkitRefusal(`${YOUTUBE_ADS_READ_TOOL} does not take ${unknown.join(', ')}.`);
  if (typeof args?.entity_type !== 'string' || typeof args?.action !== 'string') {
    throw new MetaToolkitRefusal('entity_type and action are required strings.');
  }
  if (!surfaceActions(YOUTUBE_READ_SURFACE, args.entity_type).includes(args.action)) {
    throw new MetaToolkitRefusal(`${args.entity_type} ${args.action} is not part of the YouTube Ads read surface.`);
  }
}

type ValidatedRead =
  | { kind: 'report'; range: YouTubeReportRange; split: boolean; campaignId?: string }
  | { kind: 'campaigns' }
  | { kind: 'diagnose'; campaignId: string }
  | { kind: 'ad_groups' | 'ads'; campaignId: string };

/** Every input of a read, checked once and before the account is opened. Assumes the surface check (assertYouTubeAdsToolkitCall) passed. */
function validateYouTubeReadArgs(args: any): ValidatedRead {
  const { entity_type: entity, action } = args;
  if (action === 'REPORT') {
    const range = parseReportRange(args);
    const campaignId = args.campaign_id === undefined ? undefined : requireNumericId(args.campaign_id, 'campaign_id');
    if (args.split_by_surface !== undefined && typeof args.split_by_surface !== 'boolean') throw new MetaToolkitRefusal('split_by_surface must be true or false.');
    return { kind: 'report', range, split: args.split_by_surface === true, campaignId };
  }
  if (action === 'LIST' && entity === 'CAMPAIGN') return { kind: 'campaigns' };
  const campaignId = requireNumericId(args.campaign_id, 'campaign_id');
  if (action === 'DIAGNOSE') return { kind: 'diagnose', campaignId };
  return { kind: entity === 'AD_GROUP' ? 'ad_groups' : 'ads', campaignId };
}

function runValidatedRead(src: YouTubeAdsSource, v: ValidatedRead) {
  switch (v.kind) {
    case 'report': return reportYouTubeCampaigns(src, { range: v.range, split: v.split, campaignId: v.campaignId });
    case 'campaigns': return listYouTubeCampaigns(src);
    case 'diagnose': return diagnoseYouTubeCampaign(src, v.campaignId);
    case 'ad_groups': return listYouTubeAdGroups(src, v.campaignId);
    case 'ads': return listYouTubeAds(src, v.campaignId);
  }
}

/** Execute a toolkit read. `open` is injectable for tests. */
export async function executeYouTubeAdsToolkitRead(
  userId: string,
  args: any,
  open: (userId: string, customerId: string) => Promise<YouTubeAdsSource> = openYouTubeAdsSource,
) {
  if (!userId) throw new MetaToolkitRefusal('YouTube Ads toolkit calls require an authenticated user.');
  assertYouTubeAdsToolkitCall(YOUTUBE_ADS_READ_TOOL, args);
  const validated = validateYouTubeReadArgs(args); // before the account is opened
  return runValidatedRead(await open(userId, args.customer_id), validated);
}
