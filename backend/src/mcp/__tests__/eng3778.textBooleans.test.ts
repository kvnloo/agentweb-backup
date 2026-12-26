/**
 * ENG-3778: a true/false argument sent as text is refused by name before a tool runs, and never confirms a change.
 * Real gateway and pause/archive tool; Meta, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import { handleMetaToolkitCall } from '../metaToolkitGateway';
import { executeMetaToolkitLifecycle } from '../metaToolkitLifecycle';

const ACCOUNTS: any = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const ARCHIVE = { action: 'ARCHIVE', entity_type: 'CAMPAIGN', campaign_id: '999' };
const FLAGS = ['ZOMA_GOOGLE_ENABLED', 'ZOMA_YOUTUBE_ADS_ENABLED', 'ZOMA_X_ADS_ENABLED', 'ZOMA_LINKEDIN_ADS_ENABLED'];
const env = { ...process.env };
const bill = jest.fn();
const sent = jest.fn();
const listAccounts = jest.fn();
const runHealthTool = jest.fn();
let deps: any;
const call = (toolName: string, args: any) => handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args } as any, deps) as Promise<any>;

beforeEach(() => {
  for (const flag of FLAGS) process.env[flag] = 'true';
  [bill, sent].forEach((m) => m.mockReset());
  listAccounts.mockReset().mockResolvedValue(ACCOUNTS);
  runHealthTool.mockReset().mockResolvedValue({ ad_sets: [] });
  let status = 'PAUSED';
  const lifecycleDeps: any = {
    assertReady: async () => undefined, listAccounts: async () => ACCOUNTS, secret: () => 's', now: () => Date.now(), shadowClassify: () => undefined,
    consumedTokens: new Map(), recentSpend: async () => 0, readNode: async (_u: any, _a: any, _e: any, id: string) => ({ id, name: 'C', status }),
    archive: async () => { sent(); status = 'ARCHIVED'; },
  };
  const ok = async () => true;
  deps = {
    validateApiKey: async () => ({ userId: 'u1', keyId: 'k1', scopes: ['tools:read', 'tools:execute'] }), validateOAuthToken: jest.fn(), listAccounts, execute: jest.fn(),
    executeLifecycle: (u: string, a: any) => executeMetaToolkitLifecycle(u, a, lifecycleDeps), runHealthTool,
    recordUsage: ok, recordFailure: ok, recordRefusal: ok, recordWrite: ok, reportBillableCall: bill, assertPublishAllowed: async () => undefined, unavailableToolMessage: () => null,
    now: () => Date.now(), sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  };
});
afterAll(() => { process.env = env; });

it('confirm as text is refused with the reason and changes nothing; the same token then works with true', async () => {
  const { preview_token } = await call('meta_ads_delete', ARCHIVE);
  bill.mockClear();
  await expect(call('meta_ads_delete', { ...ARCHIVE, confirm: 'true', preview_token })).rejects.toThrow('confirm must be true or false, not text. Nothing was changed.');
  expect(sent).not.toHaveBeenCalled();
  expect(bill).not.toHaveBeenCalled();
  expect(await call('meta_ads_delete', { ...ARCHIVE, confirm: true, preview_token })).toMatchObject({ verification: 'CONFIRMED' });
  expect(sent).toHaveBeenCalledTimes(1);
});

it.each([
  ['meta_ads_write', 'confirm', 'true'], ['google_ads_write', 'confirm', 'true'], ['youtube_ads_write', 'confirm', 'true'],
  ['x_ads_write', 'confirm', 'true'], ['linkedin_ads_write', 'confirm', 1], ['zoma_custom_audiences', 'confirm_in_use', 'true'],
  ['meta_feed_upload_create', 'update_only', 'true'], ['meta_learning_phase', 'include_inactive', ['true']],
])('%s refuses %s: %p before it looks at an account', async (tool, flag, value) => {
  await expect(call(tool, { action: 'UPDATE', [flag]: value })).rejects.toThrow(`${flag} must be true or false`);
  expect(listAccounts).not.toHaveBeenCalled();
  expect(bill).not.toHaveBeenCalled();
});

it.each([[true], [false], [null], [undefined], ['false'], ['0']])('include_inactive: %p reaches the tool unchanged', async (value) => {
  await call('meta_learning_phase', { include_inactive: value });
  expect(runHealthTool.mock.calls[0][3].include_inactive).toBe(value);
});

it.each([[false], [null], [undefined], [''], ['false'], ['False'], ['0'], [0]])('confirm: %p is still a preview', async (confirm) => {
  expect(await call('meta_ads_delete', { ...ARCHIVE, confirm })).toMatchObject({ status: 'PREVIEW' });
  expect(sent).not.toHaveBeenCalled();
});

it.each([['1'], ['yes'], ['TRUE'], [1], [[]]])('confirm: %p is refused, not guessed', async (confirm) => {
  await expect(call('meta_ads_delete', { ...ARCHIVE, confirm })).rejects.toThrow('confirm must be true or false');
  expect(sent).not.toHaveBeenCalled();
});

it('update_only: "false" reaches the feed tool unchanged', async () => {
  deps.assertCatalogWriteReady = async () => undefined;
  deps.runCatalogFeedTool = jest.fn(async () => ({ status: 'PREVIEW' }));
  await call('meta_feed_upload_create', { feed_id: '71', update_only: 'false' });
  expect(deps.runCatalogFeedTool.mock.calls[0][3].update_only).toBe('false');
});

it('a read with an empty confirm still answers', async () => {
  deps.execute = jest.fn(async () => ({ success: true, data: [] }));
  await call('meta_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST', confirm: '' });
  expect(deps.execute).toHaveBeenCalledTimes(1);
});
