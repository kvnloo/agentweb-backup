/** youtube_ads_write: the independent read-back after a create. Each part is read on its own; a part that cannot be read is UNCONFIRMED. */
import { summarizeChannels, youtubeQueries } from '../services/youtubeAdsReadService';
import type { WriteVerification } from './zomaWriteGuard';
import { lastId, youtubeWriteQueries } from './youtubeAdsWriteQueries';
import type { ValidatedYouTubeWrite } from './youtubeAdsWriteValidation';

type CreateSpec = Extract<ValidatedYouTubeWrite, { kind: 'create' }>['plan'];

export interface ReadBack { verification: WriteVerification; problems: string[]; unread: string[]; campaignStatus?: string }

const sameTexts = (want: string[], got: unknown): boolean => {
  const have = Array.isArray(got) ? got.map((x: { text?: unknown } | null) => String(x?.text ?? '').trim()).sort() : [];
  const expected = [...want].sort();
  return have.length === expected.length && have.every((t, i) => t === expected[i]);
};

/** The campaign, budget, ad group (channels, audience setting), criteria, ad and its text, each read independently. */
export async function readBackCreate(
  query: (gaql: string) => Promise<any[]>, cid: string, ids: { campaign: string; adGroup?: string; ad?: string }, p: CreateSpec,
): Promise<ReadBack> {
  const problems: string[] = [];
  const unread: string[] = [];
  const campaignId = lastId(ids.campaign);
  let campaignStatus: string | undefined;
  const read = async (what: string, gaql: () => string): Promise<any[] | null> => {
    try {
      return await query(gaql());
    } catch {
      unread.push(what);
      return null;
    }
  };
  const campaignRows = await read('the campaign', () => youtubeWriteQueries.campaignForReadBack(cid, ids.campaign));
  let budgetName: string | undefined;
  if (campaignRows) {
    const c = campaignRows[0]?.campaign;
    if (!c) unread.push('the campaign');
    else {
      budgetName = c.campaignBudget;
      campaignStatus = c.status;
      if (c.advertisingChannelType !== 'DEMAND_GEN') problems.push(`type is ${c.advertisingChannelType}`);
      if (c.status !== 'PAUSED') problems.push(`campaign status is ${c.status}`);
      const wantBidding = p.bidding === 'MAXIMIZE_CLICKS' ? 'TARGET_SPEND' : 'MAXIMIZE_CONVERSIONS';
      if (c.biddingStrategyType !== wantBidding) problems.push(`bidding is ${c.biddingStrategyType}`);
      if (p.targetCpaMicros !== undefined && Number(c.maximizeConversions?.targetCpaMicros) !== p.targetCpaMicros) {
        problems.push(`target CPA is ${c.maximizeConversions?.targetCpaMicros ?? 'not set'} micros, not ${p.targetCpaMicros}`);
      }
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
      const textRows = await read('the ad text', () => youtubeWriteQueries.adTexts(campaignId));
      if (textRows) {
        const ad = textRows[0]?.adGroupAd?.ad?.demandGenVideoResponsiveAd;
        if (!ad) unread.push('the ad text');
        else {
          if (String(ad.businessName?.text ?? '').trim() !== p.businessName) problems.push('the business name differs');
          if (!sameTexts(p.headlines, ad.headlines)) problems.push('the headlines differ');
          if (!sameTexts(p.longHeadlines, ad.longHeadlines)) problems.push('the long headlines differ');
          if (!sameTexts(p.descriptions, ad.descriptions)) problems.push('the descriptions differ');
        }
      }
    } else if (!problems.length) unread.push('the ad');
  }
  return { verification: problems.length ? 'MISMATCH' : unread.length ? 'UNCONFIRMED' : 'CONFIRMED', problems, unread, campaignStatus };
}
