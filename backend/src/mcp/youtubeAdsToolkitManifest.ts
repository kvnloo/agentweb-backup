/**
 * Zoma YouTube Ads toolkit manifest (Phase 1, read only). Dark until ZOMA_YOUTUBE_ADS_ENABLED is "read" or "true"
 * (and ZOMA_GOOGLE_ENABLED is "true": YouTube ads are campaigns on the user's Google Ads connection).
 *
 * One tool, youtube_ads_read, over fixed queries (services/youtubeAdsReadService.ts):
 *   CAMPAIGN LIST                     Demand Gen and Video campaigns, each labelled YOUTUBE_ONLY / MULTI_CHANNEL / CLASSIC_VIDEO / UNKNOWN
 *   AD_GROUP LIST  (campaign_id)      ad groups with their channel controls
 *   AD LIST        (campaign_id)      video ads, their review state and the videos they use
 *   CAMPAIGN REPORT (campaign_id?)    TrueView views, view rate, cost per view, quartiles; optionally split by YouTube surface
 *   CAMPAIGN DIAGNOSE (campaign_id)   why it is or is not delivering
 * There is no write tool yet. Anything else is refused before any account lookup or Google call.
 */
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { withUseWhen } from './zomaUseWhen';
import {
  diagnoseYouTubeCampaign, listYouTubeAdGroups, listYouTubeAds, listYouTubeCampaigns, openYouTubeAdsSource, parseReportRange,
  reportYouTubeCampaigns, requireNumericId, YOUTUBE_REPORT_PRESETS, type YouTubeAdsSource,
} from '../services/youtubeAdsReadService';

export const YOUTUBE_ADS_READ_TOOL = 'youtube_ads_read';
export const YOUTUBE_ADS_TOOL_NAMES = [YOUTUBE_ADS_READ_TOOL] as const;

/** entity_type -> actions, with the arguments each needs. */
export const YOUTUBE_READ_SURFACE: Record<string, readonly string[]> = {
  CAMPAIGN: ['LIST', 'REPORT', 'DIAGNOSE'],
  AD_GROUP: ['LIST'],
  AD: ['LIST'],
};

const ALLOWED_ARGS = ['customer_id', 'entity_type', 'action', 'campaign_id', 'date_range', 'start_date', 'end_date', 'split_by_surface'] as const;
/** Arguments that mean "change something". Named so the refusal can say why. */
const WRITE_ARGS = ['confirm', 'preview_token', 'status', 'amount', 'name', 'headlines', 'descriptions', 'final_url', 'data'];

export function isYouTubeAdsToolkitTool(name: string): boolean {
  return (YOUTUBE_ADS_TOOL_NAMES as readonly string[]).includes(name);
}

const DESCRIPTION =
  'YouTube ads on the connected Google Ads account (Demand Gen and Video campaigns); nothing changes. ' +
  'CAMPAIGN LIST: each campaign with a channels label: YOUTUBE_ONLY, MULTI_CHANNEL (also serves beyond YouTube: say so), CLASSIC_VIDEO (read only) or UNKNOWN (never call it YouTube only). ' +
  'AD_GROUP LIST and AD LIST (campaign_id): channel controls; video ads with review state and the YouTube videos they use. ' +
  'CAMPAIGN REPORT (optional campaign_id; date_range or start_date + end_date; split_by_surface for in-stream, in-feed and Shorts): impressions, clicks, cost, conversions, TrueView views, view rate, cost per view and quartile rates. ' +
  'CAMPAIGN DIAGNOSE (campaign_id): why a YouTube campaign is or is not delivering (campaign, budget, ad group, ad review, video review). ' +
  'Money is in the account currency, major units. Creating or changing YouTube campaigns is not available yet.';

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

export function getYouTubeAdsToolkitManifest() {
  return withUseWhen([{
    name: YOUTUBE_ADS_READ_TOOL,
    description: DESCRIPTION,
    inputSchema: { type: 'object', properties: PARAMS, required: ['customer_id', 'entity_type', 'action'], additionalProperties: false },
  }]);
}

/** Throws MetaToolkitRefusal (the toolkit's tool-level refusal) when outside the surface. */
export function assertYouTubeAdsToolkitCall(name: string, args: any): void {
  if (!isYouTubeAdsToolkitTool(name)) throw new MetaToolkitRefusal(`Tool ${name} is not part of the YouTube Ads toolkit.`);
  const sent = Object.keys(args && typeof args === 'object' ? args : {});
  const writeArgs = sent.filter((k) => WRITE_ARGS.includes(k) && args[k] !== undefined);
  if (writeArgs.length) {
    throw new MetaToolkitRefusal(`${YOUTUBE_ADS_READ_TOOL} is read-only and does not take ${writeArgs.join(', ')}. Creating or changing YouTube ads is not available yet.`);
  }
  const unknown = sent.filter((k) => !(ALLOWED_ARGS as readonly string[]).includes(k) && args[k] !== undefined);
  if (unknown.length) throw new MetaToolkitRefusal(`${YOUTUBE_ADS_READ_TOOL} does not take ${unknown.join(', ')}.`);
  if (typeof args?.entity_type !== 'string' || typeof args?.action !== 'string') {
    throw new MetaToolkitRefusal('entity_type and action are required strings.');
  }
  if (!(YOUTUBE_READ_SURFACE[args.entity_type] ?? []).includes(args.action)) {
    throw new MetaToolkitRefusal(`${args.entity_type} ${args.action} is not part of the YouTube Ads read surface.`);
  }
}

/** Runs the read on an already-opened source. Inputs are validated before any query is built. */
export async function runYouTubeAdsRead(src: YouTubeAdsSource, args: any) {
  const { entity_type: entity, action } = args;
  if (action === 'REPORT') {
    const range = parseReportRange(args);
    const campaignId = args.campaign_id === undefined ? undefined : requireNumericId(args.campaign_id, 'campaign_id');
    if (args.split_by_surface !== undefined && typeof args.split_by_surface !== 'boolean') throw new MetaToolkitRefusal('split_by_surface must be true or false.');
    return reportYouTubeCampaigns(src, { range, split: args.split_by_surface === true, campaignId });
  }
  if (action === 'LIST' && entity === 'CAMPAIGN') return listYouTubeCampaigns(src);
  const campaignId = requireNumericId(args.campaign_id, 'campaign_id');
  if (action === 'DIAGNOSE') return diagnoseYouTubeCampaign(src, campaignId);
  return entity === 'AD_GROUP' ? listYouTubeAdGroups(src, campaignId) : listYouTubeAds(src, campaignId);
}

/** Execute a toolkit read. `open` is injectable for tests. */
export async function executeYouTubeAdsToolkitRead(
  userId: string,
  args: any,
  open: (userId: string, customerId: string) => Promise<YouTubeAdsSource> = openYouTubeAdsSource,
) {
  if (!userId) throw new MetaToolkitRefusal('YouTube Ads toolkit calls require an authenticated user.');
  assertYouTubeAdsToolkitCall(YOUTUBE_ADS_READ_TOOL, args);
  // Validate every input before the account is opened.
  if (args.action === 'REPORT') parseReportRange(args);
  else if (!(args.action === 'LIST' && args.entity_type === 'CAMPAIGN')) requireNumericId(args.campaign_id, 'campaign_id');
  return runYouTubeAdsRead(await open(userId, args.customer_id), args);
}
