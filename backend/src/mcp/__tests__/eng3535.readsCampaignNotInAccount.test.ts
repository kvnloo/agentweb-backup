/**
 * ENG-3535: three more Zoma reads answered for a campaign of another ad account as if it had no delivery, or (Meta
 * insights) with that campaign's real spend under this account's id. Each must name the campaign, and must still be the
 * plain answer when the campaign is there or the check fails.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpToolFailed: jest.fn() }));

import { handleMetaToolkitCall } from '../metaToolkitGateway';
import { handleGoogleToolkitCall } from '../googleToolkitGateway';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const MISSING = 'Campaign 9 is not in the selected ad account.';

const notChecked = (r: any) => [r.message, 'Could not check whether campaign 9 is in the selected ad account.'].filter(Boolean).join(' ');

describe('Meta reads', () => {
  const ACCOUNT = {
    platform: 'meta', account_id: '111', account_name: 'AgentWeb', created_at: '', updated_at: '',
    config: { account_type: 'ad_account', ad_account_id: 'act_111', access_token: 'secret-111', token_expires_at: NOW + 86_400_000 },
  } as any;
  const fetchMock = jest.fn();
  const realFetch = global.fetch;
  beforeEach(() => { fetchMock.mockReset(); global.fetch = fetchMock as any; });
  afterAll(() => { global.fetch = realFetch; });

  const accountHas = (...ids: string[]) => fetchMock.mockImplementation(async (raw: string) => {
    const asked: string[] = JSON.parse(new URL(raw).searchParams.get('filtering')!)[0].value;
    return { ok: true, status: 200, json: async () => ({ data: asked.filter((id) => ids.includes(id)).map((id) => ({ id })) }) };
  });
  const call = (toolName: string, args: Record<string, unknown>, result: unknown): Promise<any> => handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args }, {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'key-1' }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue([ACCOUNT]),
    execute: jest.fn().mockResolvedValue(result),
    runHealthTool: jest.fn().mockResolvedValue(result),
    recordUsage: jest.fn().mockResolvedValue(true),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    now: () => NOW,
  } as any);

  const learning = (total: number) => ({ account_id: '111', ad_sets: [], summary: { total } });
  const insights = (...data: any[]) => ({ success: true, totalRows: data.length, metadata: { account_id: '111' }, data });
  const onCampaign = (id: string) => ({ object_type: 'campaign', object_id: id, fields: ['spend'] });
  const onAccount = (filtering: unknown) => ({ object_type: 'account', fields: ['spend'], filtering });

  it.each<[string, string, Record<string, unknown>, any]>([
    ['learning phase', 'meta_learning_phase', { campaign_id: '9' }, learning(0)],
    ['insights on the campaign, which returns its real spend', 'call_meta_ads_insights_api', onCampaign('9'), insights({ spend: '6055.87' })],
    ['insights on the account with an IN filter', 'call_meta_ads_insights_api', onAccount([{ field: 'campaign.id', operator: 'IN', value: ['9'] }]), insights()],
    ['insights on the account with an EQUAL filter sent as text', 'call_meta_ads_insights_api', onAccount('{"field":"campaign.id","operator":"EQUAL","value":"9"}'), insights()],
  ])('%s: names the campaign and keeps the numbers', async (_label, tool, args, result) => {
    accountHas('1');
    const answer = await call(tool, args, result);
    expect(answer).toEqual({ ...result, campaign_ids_not_in_account: ['9'], message: MISSING });
    expect(new URL(fetchMock.mock.calls[0][0]).pathname).toMatch(/\/act_111\/campaigns$/);

    accountHas('9');
    await expect(call(tool, args, result)).resolves.toEqual(result);

    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(call(tool, args, result)).resolves.toEqual({ ...result, campaign_ids_not_checked: ['9'], message: notChecked(result) });
  });

  it('asks only about filtered campaigns without a row of their own', async () => {
    accountHas('1');
    const result = insights({ campaign_id: '1', spend: '5' });
    const answer = await call('call_meta_ads_insights_api', onAccount([{ field: 'campaign.id', operator: 'IN', value: ['1', '9'] }]), result);
    expect(answer.campaign_ids_not_in_account).toEqual(['9']);
    expect(JSON.parse(new URL(fetchMock.mock.calls[0][0]).searchParams.get('filtering')!)[0].value).toEqual(['9']);
  });

  it.each<[string, string, Record<string, unknown>, any]>([
    ['learning phase with ad sets', 'meta_learning_phase', { campaign_id: '1' }, learning(2)],
    ['learning phase of the whole account', 'meta_learning_phase', {}, learning(0)],
    ['an insights filter that excludes the campaign', 'call_meta_ads_insights_api', onAccount([{ field: 'campaign.id', operator: 'NOT_IN', value: ['9'] }]), insights()],
    ['a failed insights read', 'call_meta_ads_insights_api', onCampaign('9'), { success: false, error: 'x' }],
  ])('makes no extra Meta call for %s', async (_label, tool, args, result) => {
    await expect(call(tool, args, result)).resolves.toEqual(result);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Google Ads dashboard', () => {
  const ACCOUNT = {
    platform: 'google_ads', account_id: '1234567890', account_name: 'Shop', userId: 'u1',
    config: { account_type: 'google_ads', customer_id: '1234567890', currency: 'USD', access_token: 't', refresh_token: 'r', token_expires_at: NOW + 86_400_000 },
  } as any;
  const dashboard = (...ids: string[]) => ({ success: true, formattedMarkdown: 'USD 0.00 spend', summary: { campaigns: ids.map((id) => ({ id })), totals: {}, currency: 'USD' } });
  const run = (campaign_ids: string[] | undefined, main: any, check: () => Promise<any>) => {
    const executeRead = jest.fn(async (_tool: string, args: any) => (args.mode === 'raw' ? check() : main));
    const answer = handleGoogleToolkitCall(
      { userId: 'u1', authMethod: 'api_key' } as any,
      { toolName: 'call_google_ads_reporting_api', args: { customer_id: '1234567890', mode: 'dashboard', campaign_ids } },
      { listAccounts: async () => [ACCOUNT], now: () => NOW, meter: jest.fn(), recordWrite: jest.fn(), executeRead, accessError: (m: string) => new Error(m) } as any,
    );
    return { answer, executeRead };
  };
  const accountHas = (...ids: string[]) => async () => ({ success: true, results: ids.map((id) => ({ campaign: { id } })) });

  it('names a campaign that is not in the account, asking only about campaigns without a row', async () => {
    const { answer, executeRead } = run(['1', '2', '9'], dashboard('1'), accountHas('2'));
    await expect(answer).resolves.toEqual({ ...dashboard('1'), campaign_ids_not_in_account: ['9'], message: MISSING });
    expect(executeRead.mock.calls[1][1]).toEqual({
      customer_id: '1234567890', mode: 'raw', query: 'SELECT campaign.id FROM campaign WHERE campaign.id IN (2,9)',
    });
  });

  it('leaves a campaign of the account that had no delivery at zero', async () => {
    await expect(run(['2'], dashboard(), accountHas('2')).answer).resolves.toEqual(dashboard());
  });

  it.each<[string, () => Promise<any>]>([
    ['fails', async () => ({ success: false, error: 'quota' })],
    ['throws', async () => { throw new Error('timeout'); }],
  ])('keeps the numbers and says the campaign was not checked when the check %s', async (_label, check) => {
    await expect(run(['9'], dashboard(), check).answer).resolves.toEqual({ ...dashboard(), campaign_ids_not_checked: ['9'], message: notChecked(dashboard()) });
  });

  it('makes no second read when no campaign was asked for or the first read failed', async () => {
    const all = run(undefined, dashboard(), accountHas());
    await expect(all.answer).resolves.toEqual(dashboard());
    const failed = run(['9'], { success: false, error: 'x' }, accountHas());
    await expect(failed.answer).resolves.toEqual({ success: false, error: 'x' });
    expect(all.executeRead).toHaveBeenCalledTimes(1);
    expect(failed.executeRead).toHaveBeenCalledTimes(1);
  });
});
