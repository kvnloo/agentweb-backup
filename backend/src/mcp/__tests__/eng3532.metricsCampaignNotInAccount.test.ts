/**
 * ENG-3532: get_meta_ads_metrics through Zoma said "Total Spend $0.00" for a campaign of another ad account. The answer
 * must name that campaign, and must still be the plain metrics when the campaign is there or the check fails.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpToolFailed: jest.fn() }));

import { handleMetaToolkitCall } from '../metaToolkitGateway';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const ACCOUNT = {
  platform: 'meta', account_id: '111', account_name: 'AgentWeb', created_at: '', updated_at: '',
  config: { account_type: 'ad_account', ad_account_id: 'act_111', access_token: 'secret-111', token_expires_at: NOW + 86_400_000 },
} as any;
const metrics = (totalCampaigns: number) => ({
  success: true, message: 'Meta ads metrics loaded for 90d timeframe', campaignSummary: { totalCampaigns, totalSpend: 0 }, formattedContent: 'Total Spend $0.00',
});

const fetchMock = jest.fn();
const realFetch = global.fetch;
beforeEach(() => { fetchMock.mockReset(); global.fetch = fetchMock as any; });
afterAll(() => { global.fetch = realFetch; });

/** The ad account has these campaigns. */
const accountHas = (...ids: string[]) => fetchMock.mockImplementation(async (raw: string) => {
  const asked: string[] = JSON.parse(new URL(raw).searchParams.get('filtering')!)[0].value;
  return { ok: true, status: 200, json: async () => ({ data: asked.filter((id) => ids.includes(id)).map((id) => ({ id })) }) };
});

function call(result: unknown, args: Record<string, unknown>, overrides: Record<string, unknown> = {}, toolName = 'get_meta_ads_metrics'): Promise<any> {
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'key-1' }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue([ACCOUNT]),
    execute: jest.fn().mockResolvedValue(result),
    recordUsage: jest.fn().mockResolvedValue(true),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    now: () => NOW,
    ...overrides,
  } as any;
  return handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args }, deps);
}

describe('ENG-3532 get_meta_ads_metrics on a campaign that is not in the ad account', () => {
  it.each([
    ['campaign_ids', { campaign_ids: ['9'] }],
    ['a single string', { campaign_ids: '9' }],
    ['the legacy campaign_id', { campaign_id: '9' }],
  ])('names the campaign, asked for with %s', async (_label, args) => {
    accountHas('1');
    const answer = await call(metrics(0), args);
    expect(answer).toMatchObject({ ...metrics(0), message: expect.any(String), campaign_ids_not_in_account: ['9'] });
    expect(answer.message).toBe('Meta ads metrics loaded for 90d timeframe. Campaign 9 is not in the selected ad account.');
    expect(new URL(fetchMock.mock.calls[0][0]).pathname).toMatch(/\/act_111\/campaigns$/);
    expect(JSON.stringify(answer)).not.toContain('secret-');
  });

  it('names only the missing campaign when a request mixes both', async () => {
    accountHas('1');
    expect((await call(metrics(1), { campaign_ids: ['1', '9'] })).campaign_ids_not_in_account).toEqual(['9']);
  });

  it('leaves a campaign of the account at zero, without another Meta call', async () => {
    await expect(call(metrics(1), { campaign_ids: ['1'] })).resolves.toEqual(metrics(1));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not call an archived campaign missing: the metrics leave it out, the account has it', async () => {
    accountHas('1');
    await expect(call(metrics(0), { campaign_ids: ['1'] })).resolves.toEqual(metrics(0));
    expect(JSON.parse(new URL(fetchMock.mock.calls[0][0]).searchParams.get('filtering')!)[1].value).toContain('ARCHIVED');
  });

  // Without a sentence next to them, zeros after a failed check read as "no delivery" (as in ENG-3531).
  const notChecked = (r: any) => `${r.message ? `${r.message}. ` : ''}Could not check whether campaign 9 is in the selected ad account.`;

  it('keeps the metrics and says which ids were not checked when Meta fails', async () => {
    fetchMock.mockRejectedValue(new Error('timeout'));
    await expect(call(metrics(0), { campaign_ids: ['9'] })).resolves.toEqual({ ...metrics(0), campaign_ids_not_checked: ['9'], message: notChecked(metrics(0)) });
  });

  it('keeps the metrics when Meta limits only the check, without waiting for the limit', async () => {
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ error: { code: 17, message: 'User request limit reached' } }), { status: 400 }));
    const sleep = jest.fn().mockResolvedValue(undefined);
    await expect(call(metrics(0), { campaign_ids: ['9'] }, { sleep })).resolves.toEqual({ ...metrics(0), campaign_ids_not_checked: ['9'], message: notChecked(metrics(0)) });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('keeps the metrics when the second account read fails', async () => {
    const listAccounts = jest.fn().mockResolvedValueOnce([ACCOUNT]).mockRejectedValue(new Error('throttled'));
    await expect(call(metrics(0), { campaign_ids: ['9'] }, { listAccounts })).resolves.toEqual({ ...metrics(0), campaign_ids_not_checked: ['9'], message: notChecked(metrics(0)) });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves a failed read and other tools alone', async () => {
    const failed = { success: false, message: 'Meta API error', error: 'x' };
    await expect(call(failed, { campaign_ids: ['9'] })).resolves.toEqual(failed);
    await expect(call(metrics(0), { campaign_ids: ['9'] }, {}, 'list_meta_ads_campaigns')).resolves.toEqual(metrics(0));
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
