/** ENG-3730: Meta reports and Google Ads lists refuse an argument they don't use, instead of answering for other days or the whole account. */
import { executeGoogleToolkitRead } from '../googleToolkitManifest';
import { executeMetaToolkitCall, getMetaToolkitManifest } from '../metaToolkitManifest';

const INSIGHTS = 'call_meta_ads_insights_api';
const METRICS = 'get_meta_ads_metrics';
const CAMPAIGNS = 'list_meta_ads_campaigns';
const execute = jest.fn();
const meta = (name: string, args: Record<string, unknown>) => executeMetaToolkitCall(name, args, { userId: 'u1' }, { execute } as any);
const google = (args: Record<string, unknown>) =>
  executeGoogleToolkitRead('call_google_ads_api', { customer_id: '1', action: 'LIST', ...args }, { userId: 'u1' }, { execute } as any);
const report = { account_id: '1', object_type: 'account', fields: ['spend'] };

beforeEach(() => execute.mockReset().mockResolvedValue({ success: true }));

it.each([
  [INSIGHTS, { ...report, campaign_id: '999' }, 'campaign_id'],
  [INSIGHTS, { ...report, since: '2026-12-01', until: '2026-12-02' }, 'since, until'],
  [INSIGHTS, { ...report, time_increment: 1 }, 'time_increment'],
  [METRICS, { campaign_ids: ['1'], date_preset: 'last_30d' }, 'date_preset'],
  [CAMPAIGNS, { account_id: '1', status: 'ACTIVE' }, 'status'],
])('%s refuses %j before Meta is asked', async (name, args, names) => {
  await expect(meta(name, args)).rejects.toThrow(`${name} does not take ${names}.`);
  expect(execute).not.toHaveBeenCalled();
});

it('an account report refuses the id of a campaign, and takes the id of the account', async () => {
  await expect(meta(INSIGHTS, { ...report, object_id: '999' })).rejects.toThrow('object_type account reports on the whole account.');
  expect(execute).not.toHaveBeenCalled();
  await expect(meta(INSIGHTS, { ...report, object_id: 'act_1' })).resolves.toEqual({ success: true });
  await expect(meta(INSIGHTS, { ...report, object_type: 'campaign', object_id: '999' })).resolves.toEqual({ success: true });
});

it.each([INSIGHTS, METRICS, CAMPAIGNS])('%s takes every advertised argument, limit and empty leftovers', async (name) => {
  const { properties } = getMetaToolkitManifest().find((t: any) => t.name === name).inputSchema;
  const args = Object.fromEntries(Object.keys(properties).map((key) => [key, 'x']));
  await expect(meta(name, { ...args, limit: 5, since: '', status: null, params: {}, ids: [], confirm: false })).resolves.toEqual({ success: true });
});

it.each([
  [{ entity_type: 'CAMPAIGN', campaign_id: '999' }, 'campaign_id'],
  [{ entity_type: 'CAMPAIGN', status: 'ENABLED' }, 'status'],
  [{ entity_type: 'BUDGET', campaign_id: '999' }, 'campaign_id'],
  [{ entity_type: 'CONVERSION_ACTION', campaign_ids: ['999'] }, 'campaign_ids'],
  [{ entity_type: 'BIDDING_STRATEGY', campaign_id: '999' }, 'campaign_id'],
  [{ entity_type: 'CAMPAIGN_CONVERSION_GOAL', campaign_resource_name: 'customers/1/campaigns/9' }, 'campaign_resource_name'],
  [{ entity_type: 'KEYWORD', ad_group_resource_name: 'g', status: 'ENABLED' }, 'status'],
])('a Google list refuses %j before Google is asked', async (args, name) => {
  await expect(google(args)).rejects.toThrow(`${args.entity_type} LIST can't be narrowed by ${name}. Send it without ${name} and pick from the answer.`);
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  { entity_type: 'CAMPAIGN' },
  { entity_type: 'CAMPAIGN', campaign_id: '', confirm: false, limit: 10, fields: ['name'] },
  { entity_type: 'AD_GROUP', campaign_resource_name: 'c' },
  { entity_type: 'KEYWORD', ad_group_resource_name: 'g', campaign_id: '9' },
  { entity_type: 'AD', ad_group_resource_name: 'g' },
  { entity_type: 'CAMPAIGN_CONVERSION_GOAL', campaign_id: '9' },
  { entity_type: 'LOCATION', action: 'SEARCH', query: 'Austin', locale: 'en' },
])('a Google read still takes %j', async (args) => {
  await expect(google(args)).resolves.toEqual({ success: true });
  expect(execute).toHaveBeenCalledTimes(1);
});
