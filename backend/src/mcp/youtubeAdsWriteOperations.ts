/** youtube_ads_write: the one atomic GoogleAdsService.Mutate request a campaign create sends (pure). */
import type { YouTubeCreatePlan } from './youtubeAdsWriteValidation';

const GENDER_ORDER = ['MALE', 'FEMALE'];

/**
 * Google switches these on by default for a Demand Gen video responsive ad: it may then serve reformatted or shortened
 * versions of the video, or text taken from the landing page, that the user never approved. The create opts out of each.
 * v26 also defaults OVERLAY_TEXT_ON_VIDEOS to on (not in the v24 enum): add it with the upgrade (ENG-3283).
 * https://developers.google.com/google-ads/api/docs/assets/asset-automation-settings
 */
export const YOUTUBE_OPTED_OUT_AUTOMATIONS = ['GENERATE_VERTICAL_YOUTUBE_VIDEOS', 'GENERATE_SHORTER_YOUTUBE_VIDEOS', 'GENERATE_LANDING_PAGE_TEXT'] as const;

/**
 * The one atomic GoogleAdsService.Mutate request that creates everything, all PAUSED, with negative temporary ids so the
 * parts reference each other. Any part failing fails the whole request: nothing is left half created.
 */
export function buildYouTubeCreateOperations(plan: YouTubeCreatePlan): any[] {
  const c = plan.customerId;
  const budget = `customers/${c}/campaignBudgets/-1`;
  const campaign = `customers/${c}/campaigns/-2`;
  const adGroup = `customers/${c}/adGroups/-3`;
  const audience = `customers/${c}/audiences/-4`;
  const ops: any[] = [];
  ops.push({ campaignBudgetOperation: { create: { resourceName: budget, name: `${plan.name} budget`, amountMicros: plan.dailyBudgetMicros, deliveryMethod: 'STANDARD', explicitlyShared: false } } });
  ops.push({
    campaignOperation: {
      create: {
        resourceName: campaign, name: plan.name, advertisingChannelType: 'DEMAND_GEN', status: 'PAUSED', campaignBudget: budget,
        containsEuPoliticalAdvertising: plan.euPolitical ? 'CONTAINS_EU_POLITICAL_ADVERTISING' : 'DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING',
        // Google rejects MaximizeConversions.target_cpa_micros on Demand Gen (OPERATION_NOT_PERMITTED_FOR_CONTEXT): a target is set on Campaign.target_cpa instead.
        // https://developers.google.com/google-ads/api/docs/campaigns/bidding/strategy-types
        ...(plan.bidding === 'MAXIMIZE_CLICKS' ? { targetSpend: {} }
          : plan.targetCpaMicros !== undefined ? { targetCpa: { targetCpaMicros: plan.targetCpaMicros } } : { maximizeConversions: {} }),
      },
    },
  });
  ops.push({
    adGroupOperation: {
      create: {
        resourceName: adGroup, name: `${plan.name} ad group`, campaign, status: 'PAUSED',
        audienceSetting: { useAudienceGrouped: true },
        demandGenAdGroupSettings: {
          channelControls: { selectedChannels: { youtubeInStream: true, youtubeInFeed: true, youtubeShorts: true, discover: false, gmail: false, display: false, maps: false } },
        },
      },
    },
  });
  const videoAssets: string[] = [];
  plan.videos.forEach((video, i) => {
    if (video.asset) {
      videoAssets.push(video.asset);
      return;
    }
    const temp = `customers/${c}/assets/-${10 + i}`;
    videoAssets.push(temp);
    ops.push({ assetOperation: { create: { resourceName: temp, name: `${plan.name} video ${i + 1}`, youtubeVideoAsset: { youtubeVideoId: video.id } } } });
  });
  for (const id of plan.locationIds) ops.push({ adGroupCriterionOperation: { create: { adGroup, location: { geoTargetConstant: `geoTargetConstants/${id}` } } } });
  for (const id of plan.languageIds) ops.push({ adGroupCriterionOperation: { create: { adGroup, language: { languageConstant: `languageConstants/${id}` } } } });
  if (plan.audience) {
    const a = plan.audience;
    const dimensions: any[] = [];
    if (a.ageRanges.length) dimensions.push({ age: { ageRanges: a.ageRanges, includeUndetermined: a.includeUnknown } });
    if (a.genders.length) dimensions.push({ gender: { genders: [...a.genders].sort((x, y) => GENDER_ORDER.indexOf(x) - GENDER_ORDER.indexOf(y)), includeUndetermined: a.includeUnknown } });
    const segments = [
      ...a.userLists.map((userList) => ({ userList: { userList } })),
      ...a.userInterests.map((userInterestCategory) => ({ userInterest: { userInterestCategory } })),
    ];
    if (segments.length) dimensions.push({ audienceSegments: { segments } });
    ops.push({ audienceOperation: { create: { resourceName: audience, name: `${plan.name} audience`, dimensions } } });
    ops.push({ adGroupCriterionOperation: { create: { adGroup, audience: { audience } } } });
  }
  ops.push({
    adGroupAdOperation: {
      create: {
        adGroup, status: 'PAUSED',
        adGroupAdAssetAutomationSettings: YOUTUBE_OPTED_OUT_AUTOMATIONS.map((assetAutomationType) => ({ assetAutomationType, assetAutomationStatus: 'OPTED_OUT' })),
        ad: {
          name: `${plan.name} ad`, finalUrls: [plan.finalUrl],
          demandGenVideoResponsiveAd: {
            businessName: { text: plan.businessName }, logoImages: [{ asset: plan.logoAsset }], videos: videoAssets.map((asset) => ({ asset })),
            headlines: plan.headlines.map((text) => ({ text })), longHeadlines: plan.longHeadlines.map((text) => ({ text })), descriptions: plan.descriptions.map((text) => ({ text })),
          },
        },
      },
    },
  });
  return ops;
}
