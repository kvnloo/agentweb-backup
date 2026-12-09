/** youtube_ads_write: the one atomic GoogleAdsService.Mutate request a campaign create sends (pure). */
import type { YouTubeCreatePlan } from './youtubeAdsWriteValidation';

const GENDER_ORDER = ['MALE', 'FEMALE'];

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
        ...(plan.bidding === 'MAXIMIZE_CLICKS' ? { targetSpend: {} } : { maximizeConversions: plan.targetCpaMicros !== undefined ? { targetCpaMicros: plan.targetCpaMicros } : {} }),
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
