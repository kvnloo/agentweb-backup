/** youtube_ads_write: the independent read-back after a create. Each part is read on its own; a part that cannot be read is UNCONFIRMED. */
import { summarizeChannels, YOUTUBE_CHANNEL_COUNT, youtubeQueries } from '../services/youtubeAdsReadService';
import type { WriteVerification } from './zomaWriteGuard';
import { CRITERIA_READ_LIMIT, lastId, youtubeWriteQueries } from './youtubeAdsWriteQueries';
import { YOUTUBE_OPTED_OUT_AUTOMATIONS } from './youtubeAdsWriteOperations';
import type { ValidatedYouTubeWrite } from './youtubeAdsWriteValidation';

type CreateSpec = Extract<ValidatedYouTubeWrite, { kind: 'create' }>['plan'];

export /** `unread`: parts that could not be read (UNCONFIRMED). `unverified`: parts that are never read back, listed so the result does not claim them. */
interface ReadBack { verification: WriteVerification; problems: string[]; unread: string[]; unverified: string[]; campaignStatus?: string; audienceAttached: boolean }

const sameTexts = (want: string[], got: unknown): boolean => {
  const have = Array.isArray(got) ? got.map((x: { text?: unknown } | null) => String(x?.text ?? '').trim()).sort() : [];
  const expected = [...want].sort();
  return have.length === expected.length && have.every((t, i) => t === expected[i]);
};

/** The campaign, budget, ad group (channels, audience setting), criteria, ad and its text, each read independently. */
export async function readBackCreate(
  query: (gaql: string) => Promise<any[]>, cid: string, ids: { campaign: string; adGroup?: string; ad?: string; audience?: string }, p: CreateSpec,
): Promise<ReadBack> {
  const problems: string[] = [];
  const unread: string[] = [];
  const campaignId = lastId(ids.campaign);
  let campaignStatus: string | undefined;
  let audienceAttached = false;
  let audienceUnnamed = false;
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
      // A target CPA on Demand Gen is Google's Target CPA strategy; without one it is Maximize conversions.
      const wantBidding = p.bidding === 'MAXIMIZE_CLICKS' ? 'TARGET_SPEND' : p.targetCpaMicros !== undefined ? 'TARGET_CPA' : 'MAXIMIZE_CONVERSIONS';
      if (c.biddingStrategyType !== wantBidding) problems.push(`bidding is ${c.biddingStrategyType}`);
      if (p.targetCpaMicros !== undefined && Number(c.targetCpa?.targetCpaMicros) !== p.targetCpaMicros) {
        problems.push(`target CPA is ${c.targetCpa?.targetCpaMicros ?? 'not set'} micros, not ${p.targetCpaMicros}`);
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
      if (!(channels.mode === 'SELECTED_CHANNELS' && channels.youtube_only && channels.youtube.length === YOUTUBE_CHANNEL_COUNT)) problems.push('the ad group is not limited to YouTube in-stream, in-feed and Shorts');
      if (g.adGroup?.audienceSetting?.useAudienceGrouped !== true) problems.push('audience_setting.use_audience_grouped is not set');
      const criteria = await read('the targeting criteria', () => youtubeWriteQueries.criteria(cid, g.adGroup.resourceName));
      if (criteria && criteria.length >= CRITERIA_READ_LIMIT) unread.push('the targeting criteria (too many to read in full)');
      else if (criteria) {
        // Only positive criteria count: an excluded location or language does not satisfy (or add to) what was approved.
        const positive = criteria.filter((r: any) => r.adGroupCriterion?.negative !== true);
        const have = (pick: (c: any) => unknown) => new Set(positive.map((r: any) => String(pick(r.adGroupCriterion ?? {}) ?? '')).filter(Boolean));
        const locations = have((c) => c.location?.geoTargetConstant);
        const languages = have((c) => c.language?.languageConstant);
        const wantedLoc = new Set(p.locationIds.map((id) => `geoTargetConstants/${id}`));
        const wantedLang = new Set(p.languageIds.map((id) => `languageConstants/${id}`));
        const missingLoc = [...wantedLoc].filter((n) => !locations.has(n));
        const missingLang = [...wantedLang].filter((n) => !languages.has(n));
        const extraLoc = [...locations].filter((n) => !wantedLoc.has(n));
        const extraLang = [...languages].filter((n) => !wantedLang.has(n));
        if (missingLoc.length) problems.push(`locations missing: ${missingLoc.map(lastId).join(', ')}`);
        if (missingLang.length) problems.push(`languages missing: ${missingLang.map(lastId).join(', ')}`);
        if (extraLoc.length) problems.push(`unexpected locations: ${extraLoc.map(lastId).join(', ')}`);
        if (extraLang.length) problems.push(`unexpected languages: ${extraLang.map(lastId).join(', ')}`);
        if (p.audience) {
          const attached = have((c) => c.audience?.audience);
          if (!attached.size) problems.push('the audience is not attached to the ad group');
          else if (!ids.audience) audienceUnnamed = true; // Google did not return the new audience's name: any attachment cannot be tied to it
          else if (!attached.has(ids.audience)) problems.push('the audience attached to the ad group is not the one created for this campaign');
          else audienceAttached = true;
        }
      }
    } else if (!problems.length) unread.push('the ad group');
  }
  const ads = await read('the ad', () => youtubeQueries.ads(campaignId));
  if (ads) {
    if (ads.length !== 1) problems.push(`${ads.length} ads (expected 1)`);
    // The ad the create returned, not whichever the campaign lists first.
    const a = ids.ad ? ads.find((x: any) => x?.adGroupAd?.resourceName === ids.ad)?.adGroupAd : ads[0]?.adGroupAd;
    if (ids.ad && !a && ads.length) problems.push(`the ad Google created (${ids.ad}) is not among the campaign's ads`);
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
      const textRows = ids.ad ? await read('the ad text', () => youtubeWriteQueries.adTexts(cid, ids.ad!)) : null;
      if (!ids.ad) unread.push('the ad text (Google did not return the ad id)');
      if (textRows) {
        // Only the row for the created ad counts; another row (an ad replaced in between) must never confirm it.
        const row = textRows.find((x: any) => x?.adGroupAd?.resourceName === ids.ad)?.adGroupAd;
        const ad = row?.ad?.demandGenVideoResponsiveAd;
        if (!ad) unread.push('the ad text');
        else {
          const optedOut = new Set((row.adGroupAdAssetAutomationSettings ?? [])
            .filter((s: any) => s?.assetAutomationStatus === 'OPTED_OUT').map((s: any) => s.assetAutomationType));
          if (YOUTUBE_OPTED_OUT_AUTOMATIONS.some((t) => !optedOut.has(t))) problems.push('automatic video and text generation is not switched off');
          if (String(ad.businessName?.text ?? '').trim() !== p.businessName) problems.push('the business name differs');
          if (!sameTexts(p.headlines, ad.headlines)) problems.push('the headlines differ');
          if (!sameTexts(p.longHeadlines, ad.longHeadlines)) problems.push('the long headlines differ');
          if (!sameTexts(p.descriptions, ad.descriptions)) problems.push('the descriptions differ');
        }
      }
    } else if (!problems.length) unread.push('the ad');
  }
  // Never read back: what the audience resource holds, the logo asset, and the other assets. A CONFIRMED means everything that is read matches.
  const unverified = [
    ...(p.audience ? ['the audience contents (ages, genders, lists, interests)'] : []),
    ...(audienceUnnamed ? ['which audience is attached (Google did not return the new audience name)'] : []),
    'the logo', 'other assets',
  ];
  return { verification: problems.length ? 'MISMATCH' : unread.length ? 'UNCONFIRMED' : 'CONFIRMED', problems, unread, unverified, campaignStatus, audienceAttached };
}
