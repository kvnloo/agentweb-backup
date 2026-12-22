/**
 * ENG-3529: with several usable Meta ad accounts and no account_id, Zoma runs on the biggest spender
 * (ENG-3127). The answer must say which account that was and which others exist.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn() }));

import { handleMetaToolkitCall, __resetActiveMetaAccountCache } from '../mcp/metaToolkitGateway';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const account = (id: string, name: string, config: Record<string, unknown> = {}) => ({
  platform: 'meta', account_id: id, account_name: name, created_at: '', updated_at: '',
  config: { account_type: 'ad_account', ad_account_id: `act_${id}`, access_token: `secret-${id}`, token_expires_at: NOW + 86_400_000, ...config },
}) as any;
const THREE = [account('111', 'AgentWeb'), account('222', 'Teroai'), account('333', 'Haven AI')];

const makeDeps = (overrides: Record<string, unknown> = {}) => ({
  validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'key-1' }),
  validateOAuthToken: jest.fn().mockResolvedValue(null),
  listAccounts: jest.fn().mockResolvedValue(THREE),
  execute: jest.fn().mockResolvedValue({ success: true, campaigns: [] }),
  recordUsage: jest.fn().mockResolvedValue(true),
  reportBillableCall: jest.fn().mockResolvedValue(undefined),
  accountSpend: jest.fn(async (_a: unknown, id: string) => (id === '333' ? 50 : 0)),
  now: () => NOW,
  ...overrides,
}) as any;

const call = (deps: any, args: Record<string, unknown> = {}, toolName = 'list_meta_ads_campaigns'): Promise<any> =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args }, deps);

const USED = {
  account_id: '333',
  name: 'Haven AI',
  chosen_by: 'highest_spend_last_30_days',
  other_accounts: [{ account_id: '111', name: 'AgentWeb' }, { account_id: '222', name: 'Teroai' }],
};

beforeEach(() => __resetActiveMetaAccountCache());

describe('ENG-3529 the answer names the Meta ad account Zoma chose', () => {
  it('names the chosen account and the others, on the first call and on a cached one', async () => {
    const deps = makeDeps();
    await expect(call(deps)).resolves.toEqual({ success: true, campaigns: [], ad_account_used: USED });
    await expect(call(deps)).resolves.toMatchObject({ ad_account_used: USED });
    expect(deps.accountSpend).toHaveBeenCalledTimes(3);
    expect(deps.execute.mock.calls[0][1]).toEqual({ account_id: '333' });
    expect(deps.recordUsage).toHaveBeenCalledTimes(2);
  });

  it('covers a tool with its own branch in the gateway', async () => {
    const deps = makeDeps({ runHealthTool: jest.fn().mockResolvedValue({ status: 'ACTIVE' }) });
    await expect(call(deps, {}, 'meta_account_health')).resolves.toEqual({ status: 'ACTIVE', ad_account_used: USED });
  });

  it('puts no credential in the answer', async () => {
    expect(JSON.stringify(await call(makeDeps()))).not.toContain('secret-');
  });

  it('leaves an unusable account out of the others', async () => {
    const listAccounts = jest.fn().mockResolvedValue([...THREE, account('444', 'Expired', { token_expires_at: NOW - 1 })]);
    expect((await call(makeDeps({ listAccounts }))).ad_account_used).toEqual(USED);
  });

  it('adds nothing when the caller named the account', async () => {
    await expect(call(makeDeps(), { account_id: '111' })).resolves.toEqual({ success: true, campaigns: [] });
  });

  it('adds nothing when only one account is usable', async () => {
    const deps = makeDeps({ listAccounts: jest.fn().mockResolvedValue([THREE[0]]) });
    await expect(call(deps)).resolves.toEqual({ success: true, campaigns: [] });
  });

  it('still refuses when no account is clearly the active one', async () => {
    const deps = makeDeps({ accountSpend: jest.fn().mockResolvedValue(0) });
    await expect(call(deps)).rejects.toThrow(/none is clearly the active one; pass account_id/);
    expect(deps.recordUsage).not.toHaveBeenCalled();
  });
});
