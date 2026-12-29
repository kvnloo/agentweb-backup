/** ENG-3826: a LinkedIn Ads read names the ids that aren't in the ad account, instead of answering "nothing there". No LinkedIn call is made. */
import { executeLinkedInAdsRead } from '../linkedInAdsToolkitManifest';

const ok = (elements: unknown[]) => jest.fn().mockResolvedValue({ success: true, status: 200, data: { elements } });
const REFUSED = { success: false, status: 403, error: 'Application is not configured to access the related advertiser account(s)' };
/** Ids 1 to 49 exist; `failure` is what every other id answers. */
const lookup = (failure: object = { success: false, status: 404, error: 'Not Found' }) =>
  jest.fn(async (_token: string, _account: string, id: string) => (Number(id) < 50 ? { success: true, status: 200, data: { id } } : failure));

const setup = (over: Record<string, unknown> = {}) => {
  const api: any = {
    listCampaigns: ok([]), listCreatives: ok([]), getAdAnalytics: ok([]),
    getCampaignGroup: lookup(), getCampaign: lookup(), getCreative: lookup(), ...over,
  };
  const read = (args: object): Promise<any> => executeLinkedInAdsRead(args, { accountId: '5001', accessToken: 'tok', currency: 'USD' }, api);
  return { api, read };
};
const report = (more: object) => ({ action: 'GET_ANALYTICS', pivot: 'CAMPAIGN', start_date: '2026-12-01', end_date: '2026-12-07', ...more });
const row = (urn: string) => ({ impressions: 5, pivotValues: [urn] });

describe('ENG-3826 linkedin_ads_read', () => {
  it('LIST_CAMPAIGNS names a campaign group that is not in the account', async () => {
    const { api, read } = setup();
    expect(await read({ action: 'LIST_CAMPAIGNS', campaign_group_id: '99' })).toEqual({
      success: true, account_id: '5001', count: 0, data: [],
      campaign_group_ids_not_in_account: ['99'], note: 'campaign group 99 was not found on LinkedIn Ads account 5001.',
    });
    expect(api.getCampaignGroup).toHaveBeenCalledWith('tok', '5001', '99');
  });

  it('LIST_CREATIVES names a campaign that is not in the account', async () => {
    expect(await setup().read({ action: 'LIST_CREATIVES', campaign_id: 'urn:li:sponsoredCampaign:99' })).toMatchObject({ count: 0, campaign_ids_not_in_account: ['99'] });
  });

  it.each([
    [{ action: 'LIST_CAMPAIGNS', campaign_group_id: '7' }],
    [{ action: 'LIST_CREATIVES', campaign_id: '7' }],
    [report({ campaign_ids: ['7'], campaign_group_ids: ['8'], creative_ids: ['9'] })],
  ])('an id that exists and has nothing gets no note: %j', async (args) => {
    const answer = await setup().read(args);
    expect(answer.data).toEqual([]);
    expect(Object.keys(answer).filter((k) => /note|_not_/.test(k))).toEqual([]);
  });

  it('GET_ANALYTICS looks up only the ids without a row, each with its own kind', async () => {
    const { api, read } = setup({ getAdAnalytics: ok([row('urn:li:sponsoredCampaign:7')]) });
    const answer = await read(report({ campaign_ids: ['7', '99'], campaign_group_ids: ['98'], creative_ids: ['97'] }));
    expect(answer).toMatchObject({
      data: [{ impressions: 5 }], campaign_ids_not_in_account: ['99'], campaign_group_ids_not_in_account: ['98'], creative_ids_not_in_account: ['97'],
    });
    expect(answer.note).toBe(['campaign group 98', 'campaign 99', 'creative 97'].map((x) => `${x} was not found on LinkedIn Ads account 5001.`).join(' '));
    expect(api.getCampaign.mock.calls.map((c: any[]) => c[2])).toEqual(['99']);
  });

  it('rows grouped by something else do not count as rows of the campaign', async () => {
    const { read } = setup({ getAdAnalytics: ok([row('urn:li:sponsoredCreative:99')]) });
    expect(await read(report({ pivot: 'CREATIVE', campaign_ids: ['7', '99'] }))).toMatchObject({ campaign_ids_not_in_account: ['99'] });
  });

  it.each([['not enabled', REFUSED], ['rate limited', { success: false, status: 429 }], ['an old login', { success: false, status: 401 }], ['no answer', { success: false }]])(
    'a lookup that fails (%s) keeps the numbers and says the id was not checked', async (_label, failure) => {
      const { api, read } = setup({ getAdAnalytics: ok([row('urn:li:sponsoredCampaign:7')]), getCampaign: lookup(failure) });
      const answer = await read(report({ campaign_ids: ['7', '99'] }));
      expect(answer).toMatchObject({ success: true, data: [{ impressions: 5 }], campaign_ids_not_checked: ['99'] });
      expect(answer.note).toBe('Could not check whether campaign 99 is on LinkedIn Ads account 5001.');
      expect(answer).not.toHaveProperty('campaign_ids_not_in_account');
      expect(api.getCampaign).toHaveBeenCalledTimes(1);
    });

  it('looks up at most ten ids and names the rest as not checked', async () => {
    const { api, read } = setup();
    const answer = await read(report({ campaign_ids: Array.from({ length: 12 }, (_, i) => String(i + 1)) }));
    expect(api.getCampaign).toHaveBeenCalledTimes(10);
    expect(answer.campaign_ids_not_checked).toEqual(['11', '12']);
  });

  it('a read without ids makes no lookup', async () => {
    const { api, read } = setup();
    await read(report({}));
    await read({ action: 'LIST_CAMPAIGNS' });
    for (const get of [api.getCampaignGroup, api.getCampaign, api.getCreative]) expect(get).not.toHaveBeenCalled();
  });
});
