/**
 * youtube_ads_write: the fixed GAQL it runs. Resource names reach a query only after matching a strict per-customer pattern,
 * names are escaped, and ids and video ids are matched against closed shapes: there is no free-form query.
 */
import { CHANNEL_FIELDS, requireNumericId } from '../services/youtubeAdsReadService';
import { MetaToolkitRefusal } from './metaToolkitErrors';
import { YOUTUBE_TEXT_LIMITS } from './youtubeAdsWriteValidation';

const escapeGaql = (v: string) => v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** The last path segment of a resource name: customers/1/campaigns/2 -> 2. */
export const lastId = (resourceName: string) => String(resourceName).split('/').pop() ?? '';

const CAMPAIGN_FIELDS = 'campaign.resource_name, campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign.campaign_budget, campaign.bidding_strategy_type, campaign.contains_eu_political_advertising';
/** Only the create read-back asks for the target CPA, so an unsupported field cannot break status or budget changes. */
const CREATE_READ_BACK_CAMPAIGN_FIELDS = `${CAMPAIGN_FIELDS}, campaign.target_cpa.target_cpa_micros`;
const AD_TEXT_FIELDS = ['headlines', 'long_headlines', 'descriptions', 'business_name'].map((f) => `ad_group_ad.ad.demand_gen_video_responsive_ad.${f}`)
  .concat('ad_group_ad.ad_group_ad_asset_automation_settings').join(', ');

/** The enable and budget checks read every ad group of a campaign; more than this and the YouTube-only rule cannot be shown to hold, so they refuse. */
export const MAX_AD_GROUPS_CHECKED = 50;
/** One create makes a handful of criteria (at most locations + languages + audience); a read-back that returns this many cannot be shown to be complete. */
export const CRITERIA_READ_LIMIT = 200;

/** Resource names reach GAQL only after matching a strict per-customer pattern (the shape validator or the callers check it). */
const checkedName = (customerId: string, collection: string, value: string, composite = false): string => {
  if (!new RegExp(`^customers/${customerId}/${collection}/${composite ? '\\d+~\\d+' : '\\d+'}$`).test(value)) throw new MetaToolkitRefusal(`Invalid ${collection} resource name.`);
  return value;
};

export const youtubeWriteQueries = {
  campaignByName: (name: string) => `SELECT campaign.id FROM campaign WHERE campaign.name = '${escapeGaql(name)}' AND campaign.status != 'REMOVED' LIMIT 1`,
  budgetByName: (name: string) => `SELECT campaign_budget.id FROM campaign_budget WHERE campaign_budget.name = '${escapeGaql(name)}' AND campaign_budget.status != 'REMOVED' LIMIT 1`,
  existingVideoAssets: (videoIds: string[]) => {
    if (!videoIds.length || videoIds.length > YOUTUBE_TEXT_LIMITS.videos.max || !videoIds.every((v) => /^[A-Za-z0-9_-]{11}$/.test(v))) throw new MetaToolkitRefusal('Invalid video list.');
    return `SELECT asset.resource_name, asset.youtube_video_asset.youtube_video_id FROM asset WHERE asset.type = 'YOUTUBE_VIDEO' AND asset.youtube_video_asset.youtube_video_id IN (${videoIds.map((v) => `'${v}'`).join(', ')})`;
  },
  logo: (c: string, asset: string) => `SELECT asset.resource_name, asset.type, asset.image_asset.full_size.width_pixels, asset.image_asset.full_size.height_pixels FROM asset WHERE asset.resource_name = '${checkedName(c, 'assets', asset)}'`,
  userLists: (c: string, names: string[]) => `SELECT user_list.resource_name, user_list.name FROM user_list WHERE user_list.resource_name IN (${names.map((n) => `'${checkedName(c, 'userLists', n)}'`).join(', ')})`,
  userInterests: (c: string, names: string[]) => `SELECT user_interest.resource_name, user_interest.name FROM user_interest WHERE user_interest.resource_name IN (${names.map((n) => `'${checkedName(c, 'userInterests', n)}'`).join(', ')})`,
  recentConversions: () => 'SELECT metrics.conversions FROM customer WHERE segments.date DURING LAST_30_DAYS',
  campaign: (c: string, name: string) => `SELECT ${CAMPAIGN_FIELDS} FROM campaign WHERE campaign.resource_name = '${checkedName(c, 'campaigns', name)}'`,
  campaignForReadBack: (c: string, name: string) => `SELECT ${CREATE_READ_BACK_CAMPAIGN_FIELDS} FROM campaign WHERE campaign.resource_name = '${checkedName(c, 'campaigns', name)}'`,
  /** The text of ONE ad, by the resource name the create returned: never "the first ad of the campaign". */
  adTexts: (c: string, adName: string) => `SELECT ad_group_ad.resource_name, ${AD_TEXT_FIELDS} FROM ad_group_ad WHERE ad_group_ad.resource_name = '${checkedName(c, 'adGroupAds', adName, true)}'`,
  budget: (c: string, name: string) => 'SELECT campaign_budget.resource_name, campaign_budget.name, campaign_budget.amount_micros, campaign_budget.period, campaign_budget.total_amount_micros, '
    + 'campaign_budget.explicitly_shared, campaign_budget.reference_count FROM campaign_budget '
    + `WHERE campaign_budget.resource_name = '${checkedName(c, 'campaignBudgets', name)}'`,
  budgetCampaigns: (c: string, name: string) => 'SELECT campaign.resource_name, campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type '
    + `FROM campaign WHERE campaign.campaign_budget = '${checkedName(c, 'campaignBudgets', name)}' AND campaign.status != 'REMOVED'`,
  adGroup: (c: string, name: string) => `SELECT ad_group.resource_name, ad_group.name, ad_group.status, ${CAMPAIGN_FIELDS} FROM ad_group WHERE ad_group.resource_name = '${checkedName(c, 'adGroups', name)}'`,
  ad: (c: string, name: string) => 'SELECT ad_group_ad.resource_name, ad_group_ad.status, ad_group.resource_name, ad_group.status, '
    + `${CAMPAIGN_FIELDS} FROM ad_group_ad WHERE ad_group_ad.resource_name = '${checkedName(c, 'adGroupAds', name, true)}'`,
  adGroupsOfCampaign: (campaignId: string) =>
    'SELECT ad_group.resource_name, ad_group.name, ad_group.status, ad_group.audience_setting.use_audience_grouped, '
    + `${CHANNEL_FIELDS} FROM ad_group WHERE campaign.id = ${requireNumericId(campaignId, 'campaign_id')} `
    + `AND ad_group.status != 'REMOVED' LIMIT ${MAX_AD_GROUPS_CHECKED + 1}`,
  criteria: (c: string, adGroup: string) =>
    'SELECT ad_group_criterion.type, ad_group_criterion.negative, ad_group_criterion.location.geo_target_constant, '
    + 'ad_group_criterion.language.language_constant, ad_group_criterion.audience.audience FROM ad_group_criterion '
    + `WHERE ad_group.resource_name = '${checkedName(c, 'adGroups', adGroup)}' AND ad_group_criterion.status != 'REMOVED' LIMIT ${CRITERIA_READ_LIMIT}`,
};
