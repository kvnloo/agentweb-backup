/**
 * ENG-3750: a running Performance Max campaign beside a checked Search campaign must not fail the serving check of the whole
 * account, and must never be reported as serving. Real GoogleAdsService and Zoma shape; only Google's answers are fake.
 */
jest.mock('../../utils/secretsManager', () => ({ ...jest.requireActual('../../utils/secretsManager'), getGoogleAdsCredentials: jest.fn() }));
jest.mock('../../services/connectedAccountsDb', () => ({ updateAccountTokens: jest.fn() }));

import { GoogleAdsService } from '../../services/googleAdsService';
import { shapeGoogleToolkitRead } from '../googleToolkitManifest';

const campaign = (id: string, type: string, status = 'ENABLED') => ({
  campaign: { id, resourceName: `customers/123/campaigns/${id}`, status, startDateTime: '2026-01-01 00:00:00', advertisingChannelType: type, campaignBudget: 'customers/123/campaignBudgets/5' },
  campaignBudget: { id: '5', resourceName: 'customers/123/campaignBudgets/5', status: 'ENABLED', amountMicros: '10000000', explicitlyShared: true },
});
const SEARCH_ROWS: Record<string, any[]> = {
  ad_group: [{ campaign: { id: '1' }, adGroup: { id: '2', resourceName: 'customers/123/adGroups/2', status: 'ENABLED' } }],
  ad_group_ad: [{ adGroup: { id: '2' }, adGroupAd: { resourceName: 'customers/123/adGroupAds/2~3', ad: { id: '3' }, status: 'ENABLED', policySummary: { approvalStatus: 'APPROVED', reviewStatus: 'REVIEWED' } } }],
  ad_group_criterion: [{ adGroup: { id: '2' }, adGroupCriterion: { criterionId: '4', resourceName: 'customers/123/adGroupCriteria/2~4', status: 'ENABLED', negative: false, approvalStatus: 'APPROVED', primaryStatus: 'ELIGIBLE' } }],
  metrics: [{ adGroup: { id: '2' }, metrics: { impressions: '10', costMicros: '5000' } }],
};

async function check(campaigns: any[], tables: Record<string, any[] | Error> = {}, campaignIds?: string[]) {
  const service = new GoogleAdsService();
  jest.spyOn(service, 'getAccountCredentials').mockResolvedValue({ accessToken: 't', customerId: '123', currency: 'USD', loginCustomerId: '123' });
  const rows: Record<string, any[] | Error> = { customer: [{ customer: { timeZone: 'America/Los_Angeles', currencyCode: 'USD' } }], campaign: campaigns, ...SEARCH_ROWS, ...tables };
  jest.spyOn(service as any, 'callApi').mockImplementation(async (...args: any[]) => {
    const { query } = args[3];
    const results = rows[query.includes('metrics.impressions') ? 'metrics' : query.match(/FROM (\w+)/)[1]];
    if (results instanceof Error) throw results;
    return { results, totalResultsCount: String(results.length) };
  });
  const report = await service.getServingChainStatus('u1', '123', campaignIds);
  const success = report.state === 'READY' || report.state === 'DELIVERING';
  return shapeGoogleToolkitRead('call_google_ads_reporting_api', { mode: 'serving_chain' }, { success, report, ...(success ? {} : { errorCode: report.state, error: JSON.stringify(report) }) });
}
afterEach(() => jest.restoreAllMocks());

it.each([['DELIVERING', SEARCH_ROWS.metrics, true], ['READY', [], false]])('Search %s beside a running Performance Max campaign', async (state, metrics, serving) => {
  const out = await check([campaign('9', 'PERFORMANCE_MAX'), campaign('1', 'SEARCH')], { metrics: metrics as any[] });
  expect(out).toMatchObject({ success: true, serving_state: state, serving, ready: true, not_checked: [{ campaign_id: '9', type: 'PERFORMANCE_MAX' }] });
  expect(out.message).toContain('9 (PERFORMANCE_MAX)');
  expect(out.error).toBeUndefined();
  expect(JSON.parse(JSON.stringify(out))).not.toHaveProperty('errorCode');
});

it('a paused Search campaign beside it is not serving and not ready', async () => {
  const out = await check([campaign('1', 'SEARCH', 'PAUSED'), campaign('9', 'DISPLAY')]);
  expect(out).toMatchObject({ success: true, serving_state: 'BLOCKED_BY_CAMPAIGN', serving: false, ready: false, not_checked: [{ campaign_id: '9', type: 'DISPLAY' }] });
});

it('stays a failure when only campaigns of another type run', async () => {
  expect(await check([campaign('9', 'PERFORMANCE_MAX')])).toMatchObject({ success: false, serving_state: 'UNVERIFIED' });
});

it('stays a failure when the budget of the Performance Max campaign is missing from the answer', async () => {
  const { campaignBudget: _missing, ...noBudget } = campaign('9', 'PERFORMANCE_MAX');
  expect(await check([campaign('1', 'SEARCH'), noBudget])).toMatchObject({ success: false, serving_state: 'UNVERIFIED' });
});

it('stays a failure when a read of the Search campaign fails', async () => {
  expect(await check([campaign('1', 'SEARCH'), campaign('8', 'SEARCH', 'PAUSED'), campaign('9', 'PERFORMANCE_MAX')], { ad_group_ad: new Error('PERMISSION_DENIED') }))
    .toMatchObject({ success: false, serving_state: 'UNVERIFIED' });
});

it('stays a failure when an asked campaign is not in the account', async () => {
  expect(await check([campaign('1', 'SEARCH')], {}, ['1', '77'])).toMatchObject({ success: false, serving_state: 'UNVERIFIED' });
});

it('without a campaign of another type the answer has no not_checked', async () => {
  const out = await check([campaign('1', 'SEARCH')]);
  expect(out).toMatchObject({ success: true, serving_state: 'DELIVERING' });
  expect(out).not.toHaveProperty('not_checked');
});
