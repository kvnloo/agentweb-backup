/** ENG-3767: a catalog ad's link is a destination, and "no destination URL" is said only when Zoma could see the ads. */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(async () => []) }));

import { destinationsFromCreatives } from '../mcp/zomaIndustryBenchmark';
import { campaignDestinations, creativeDestination, measurementFindings, type MeasurementCampaign } from '../mcp/zomaMeasurementReport';

const catalogAd = { object_story_spec: { page_id: '1', template_data: { link: 'https://www.shop.example/', message: 'Shoes for every day', name: '{{product.name}}' } } };
const existingPost = { id: '9' };
const photoPost = { object_story_spec: { page_id: '1', photo_data: { image_hash: 'h' } } };
const pageLink = { object_story_spec: { link_data: { link: 'https://www.facebook.com/somepage' } } };
const ad = (campaign_id: string, creative: any) => ({ campaign_id, creative });

const reasonFor = (creatives: any[]) => {
  const c: MeasurementCampaign = {
    campaign_id: '1', campaign_name: 'C', objective: 'OUTCOME_ENGAGEMENT', new_delivery: false, spend: 50, impressions: 1, clicks: 1,
    ctr: 1, cpc: 1, conversions: 0, roas: null, crm_leads: null, cost_per_lead: null,
  };
  const d = campaignDestinations(['1'], creatives.map((x) => ad('1', x)));
  return measurementFindings([c], { conversionEvent: 'purchase', newAccount: false, withDestination: d.withDestination, uncheckedDestination: d.unchecked }).excluded[0]?.reason;
};

describe('ENG-3767 the website behind an ad', () => {
  it('reads the link and the text of a catalog ad', () => {
    expect(creativeDestination(catalogAd)).toBe('https://www.shop.example/');
    expect(destinationsFromCreatives([catalogAd])).toEqual({ host: 'shop.example', url: 'https://www.shop.example/', copy: ['Shoes for every day'] });
    expect(reasonFor([catalogAd])).toBeUndefined();
  });

  it('a catalog ad that links to Facebook has no destination', () => {
    const fb = { object_story_spec: { template_data: { link: 'https://www.facebook.com/shop' } } };
    expect(creativeDestination(fb)).toBeNull();
    expect(destinationsFromCreatives([fb]).host).toBeNull();
  });

  it.each([
    ['an ad made from an existing post', [existingPost]],
    ['an ad without a creative', [undefined]],
    ['no ad in the list', []],
    ['one ad that can be read and one that cannot', [photoPost, existingPost]],
  ])('says the destination could not be checked: %s', (_what, creatives) => {
    expect(reasonFor(creatives)).toMatch(/could not be checked/);
  });

  it.each([['a photo', [photoPost]], ['a link to the Page', [pageLink]]])('still says there is no destination URL: %s', (_what, creatives) => {
    expect(reasonFor(creatives)).toMatch(/no destination URL/);
  });

  it('one ad with a website is enough, whatever the others are', () => {
    expect(reasonFor([existingPost, catalogAd])).toBeUndefined();
  });
});
