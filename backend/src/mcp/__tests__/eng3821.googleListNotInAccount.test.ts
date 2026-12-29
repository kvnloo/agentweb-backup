/** ENG-3821: a list or report about a Google campaign or ad group that isn't in the account answered "nothing there". */
import { executeGoogleToolkitRead } from '../googleToolkitManifest';
import { executeYouTubeAdsToolkitRead } from '../youtubeAdsToolkitManifest';

const CAMPAIGN = 'customers/1/campaigns/9';
const AD_GROUP = 'customers/1/adGroups/8';

describe('google_ads_read', () => {
  const run = (args: Record<string, unknown>, list: unknown, found?: unknown) => {
    const execute = jest.fn(async (tool: string) => (tool === 'call_google_ads_api' ? list : found));
    const answer = executeGoogleToolkitRead('call_google_ads_api', { customer_id: '1', action: 'LIST', ...args }, { userId: 'u1' }, { execute } as any);
    return { execute, answer };
  };
  const cases: Array<[string, Record<string, unknown>, string, string]> = [
    ['AD_GROUP', { campaign_resource_name: CAMPAIGN }, 'adGroups', `Campaign ${CAMPAIGN}`],
    ['KEYWORD', { ad_group_resource_name: AD_GROUP }, 'keywords', `Ad group ${AD_GROUP}`],
    ['AD', { ad_group_resource_name: AD_GROUP }, 'ads', `Ad group ${AD_GROUP}`],
    ['CAMPAIGN_CONVERSION_GOAL', { campaign_id: '9' }, 'conversionGoals', `Campaign ${CAMPAIGN}`],
  ];

  it.each(cases)('%s LIST names a parent that is not in the account', async (entity_type, args, rows, what) => {
    const { answer, execute } = run({ entity_type, ...args }, { success: true, [rows]: [] }, { success: true, results: [] });
    await expect(answer).rejects.toThrow(`${what} was not found in this Google Ads account.`);
    expect((execute.mock.calls[1] as any[])[1]).toMatchObject({ customer_id: '1', mode: 'raw', query: expect.stringContaining(`resource_name = '${what.split(' ').pop()}'`) });
  });

  it.each(cases)('%s LIST of a parent that is there and empty stays an empty list', async (entity_type, args, rows) => {
    const { answer } = run({ entity_type, ...args }, { success: true, [rows]: [] }, { success: true, results: [{}] });
    await expect(answer).resolves.toEqual({ success: true, [rows]: [] });
  });

  it('a check Google failed is a failed read, not an empty list', async () => {
    const failure = { success: false, errorCode: 'INTERNAL', error: 'Google failed', code: 500 };
    await expect(run({ entity_type: 'KEYWORD', ad_group_resource_name: AD_GROUP }, { success: true, keywords: [] }, failure).answer).resolves.toEqual(failure);
  });

  it.each([
    [{ entity_type: 'KEYWORD', ad_group_resource_name: AD_GROUP }, { success: true, keywords: [{ text: 'a' }] }],
    [{ entity_type: 'KEYWORD', ad_group_resource_name: AD_GROUP }, { success: false, error: 'x' }],
    [{ entity_type: 'CAMPAIGN_CONVERSION_GOAL' }, { success: true, conversionGoals: [] }],
    [{ entity_type: 'CAMPAIGN' }, { success: true, campaigns: [] }],
  ])('%j answering %j asks Google nothing more', async (args, list) => {
    const { answer, execute } = run(args, list);
    await expect(answer).resolves.toEqual(list);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('youtube_ads_read', () => {
  const run = (args: Record<string, unknown>, campaign: () => any[]) => executeYouTubeAdsToolkitRead('u1', { customer_id: '1', campaign_id: '9', ...args }, async () => ({
    query: async (gaql) => (gaql.startsWith('SELECT campaign.id, campaign.advertising_channel_type FROM campaign ') ? campaign() : []),
  }));
  const reads = [{ entity_type: 'AD_GROUP', action: 'LIST' }, { entity_type: 'AD', action: 'LIST' }, { entity_type: 'CAMPAIGN', action: 'REPORT' }];
  const ofType = (advertisingChannelType: string) => () => [{ campaign: { id: '9', advertisingChannelType } }];

  it.each(reads)('%j names a campaign that is not in the account, or is not a YouTube one', async (args) => {
    await expect(run(args, () => [])).rejects.toThrow('Campaign 9 was not found in this Google Ads account.');
    await expect(run(args, ofType('SEARCH'))).rejects.toThrow('Campaign 9 is a SEARCH campaign, not a YouTube one.');
  });

  it.each(reads)('%j of an empty YouTube campaign still answers', async (args) => {
    await expect(run(args, ofType('DEMAND_GEN'))).resolves.toMatchObject({ success: true });
  });

  it.each(reads)('%j passes on a check Google failed', async (args) => {
    await expect(run(args, () => { throw new Error('Google failed'); })).rejects.toThrow('Google failed');
  });
});
