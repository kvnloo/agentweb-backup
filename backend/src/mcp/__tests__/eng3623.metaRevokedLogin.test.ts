/**
 * ENG-3623: Meta refuses the saved login before its stored end date. The connection must stop counting as usable, but only
 * when Meta confirms that the login itself is gone. Real toolkit gateway; only the tool, HTTP and storage are faked.
 */
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  getAccountsByUserId: jest.fn(),
  updateAccountConfig: jest.fn(),
}));

import { getAccountsByUserId, updateAccountConfig } from '../../services/connectedAccountsDb';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { META_RECONNECT_MESSAGE } from '../../utils/metaReadErrorClass';
import { META_PROVIDER, metaUnusableMessage, ownAccountsToReconnect } from '../zomaProviders';

const NOW = Date.now();
const mark = updateAccountConfig as jest.Mock;
const REMOVED = 'Error validating access token: The user has not authorized application 1. (OAuthException, code 190, subcode 458)';
let me: jest.SpyInstance;

const row = (id = '123', over: Record<string, unknown> = {}, userId = 'u1'): any => ({
  platform: 'meta', account_id: id, account_name: id, userId,
  config: { account_type: 'ad_account', ad_account_id: id, access_token: 't1', token_expires_at: NOW + 20 * 86_400_000, ...over },
});
/** What Meta answers when asked about the login itself. */
const meAnswers = (body: unknown) => me.mockResolvedValue({ json: async () => body } as any);
const refused = (error_subcode?: number, code = 190) => meAnswers({ error: { code, error_subcode, message: 'no' } });

const call = (execute: jest.Mock, accounts = [row()]) => handleMetaToolkitCall(
  { authorization: 'Bearer aw_k', toolName: 'meta_ads_read', args: { entity_type: 'CAMPAIGN', action: 'LIST' } },
  {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(accounts),
    execute,
    recordUsage: jest.fn().mockResolvedValue(true),
    recordFailure: jest.fn().mockResolvedValue(true),
    reportBillableCall: jest.fn(),
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps,
);
const fails = (error = REMOVED) => jest.fn().mockResolvedValue({ success: false, error });

beforeEach(() => {
  jest.clearAllMocks();
  mark.mockResolvedValue(undefined);
  (getAccountsByUserId as jest.Mock).mockResolvedValue([row()]);
  me = jest.spyOn(global, 'fetch');
  refused(458);
});
afterEach(() => me.mockRestore());

it('marks the login when Meta confirms it is gone, and leaves the answer as it was', async () => {
  await expect(call(fails())).resolves.toMatchObject({ success: false, error: REMOVED });
  expect(me).toHaveBeenCalledTimes(1);
  expect(String(me.mock.calls[0][0])).toMatch(/\/me\?fields=id$/); // the token travels in the header, never in the URL
  expect(mark).toHaveBeenCalledWith('u1', 'meta', '123', expect.any(Function));
  const mutate = mark.mock.calls[0][3];
  expect(mutate(row().config)).toEqual({ updates: { needs_reconnect: true }, skip: false });
  expect(mutate(row('123', { access_token: 't2' }).config).skip).toBe(true); // reconnected meanwhile
});

it('marks the login when the call throws, and throws the same error', async () => {
  await expect(call(jest.fn().mockRejectedValue(new Error('Meta access token expired or invalid')))).rejects.toThrow('Meta access token expired or invalid');
  expect(mark).toHaveBeenCalledTimes(1);
});

// Opslane on #4798: Meta's own text does not always mention the token.
it.each<[string, Record<string, unknown>]>([
  ['the campaign list (code in details)', { message: 'Refused.', error: 'Refused.', details: { code: 190, error_subcode: 458 } }],
  ['a signals read (metaErrorCode)', { message: 'Refused.', error: 'Refused.', metaErrorCode: 190 }],
  ['a diagnostics read (our reconnect sentence only)', { message: `Refused. ${META_RECONNECT_MESSAGE}` }],
])('marks the login when only the code or our own wording says so: %s', async (_label, result) => {
  await call(jest.fn().mockResolvedValue({ success: false, ...result }));
  expect(mark).toHaveBeenCalledTimes(1);
});

it('marks the login when the thrown error carries only the code', async () => {
  await expect(call(jest.fn().mockRejectedValue(Object.assign(new Error('Refused.'), { structuredError: { code: 190 } })))).rejects.toThrow('Refused.');
  expect(mark).toHaveBeenCalledTimes(1);
});

it("marks a teammate's shared account on the owner's record", async () => {
  (getAccountsByUserId as jest.Mock).mockResolvedValue([row('123', {}, 'owner')]);
  await call(fails(), [row('123', {}, 'owner')]);
  expect(getAccountsByUserId).toHaveBeenCalledWith('owner');
  expect(mark.mock.calls.map((c) => [c[0], c[2]])).toEqual([['owner', '123']]);
});

it.each<[string, () => unknown]>([
  ['the login still works', () => meAnswers({ id: '9' })],
  ['the user only has to confirm the login on Facebook', () => refused(459)],
  ['Meta gives no reason', () => refused(undefined)],
  ['Meta is rate limiting', () => refused(undefined, 4)],
  ['Meta does not answer', () => me.mockRejectedValue(new Error('timeout'))],
])('does not mark it when %s', async (_label, answer) => {
  answer();
  await expect(call(fails())).resolves.toMatchObject({ success: false, error: REMOVED });
  expect(mark).not.toHaveBeenCalled();
});

it.each<[string, jest.Mock]>([
  ['a call that worked', jest.fn().mockResolvedValue({ success: true, note: REMOVED })],
  ['a missing permission reported by code', jest.fn().mockResolvedValue({ success: false, error: 'Refused.', details: { code: 200 } })],
  ['a missing permission', fails('(#200) Requires ads_management permission (OAuthException, code 200)')],
])('does not ask Meta after %s', async (_label, execute) => {
  await call(execute);
  expect(me).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
});

it('a marked login is not usable and is offered for a reconnect, even when the ad account was not shared either', async () => {
  const marked = row('123', { needs_reconnect: true, ads_scope_revoked_at: 'x', ads_scope_tier: 'asset' });
  expect(META_PROVIDER.isUsable(row('123', { needs_reconnect: true }), NOW)).toBe(false);
  expect(metaUnusableMessage(marked, NOW)).toBeUndefined();
  expect(ownAccountsToReconnect(META_PROVIDER, [marked], 'u1', NOW)).toEqual(['123']);
  const execute = fails();
  await expect(call(execute, [marked])).rejects.toMatchObject({ status: 403, connectionRecovery: { error: 'authorization_expired', platform: 'meta' } });
  expect(execute).not.toHaveBeenCalled();
});

describe('ads_get_ad_accounts (ENG-3040), which reads every connected account', () => {
  const list = (accounts: unknown[]) => handleMetaToolkitCall(
    { authorization: 'Bearer aw_k', toolName: 'ads_get_ad_accounts', args: {} },
    {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
      validateOAuthToken: jest.fn(),
      listAccounts: jest.fn().mockResolvedValue(accounts),
      execute: jest.fn(),
      recordUsage: jest.fn().mockResolvedValue(true),
      recordFailure: jest.fn().mockResolvedValue(true),
      reportBillableCall: jest.fn(),
      now: () => NOW,
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    } as unknown as MetaToolkitGatewayDeps,
  );
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const EXPIRED = { error: { code: 190, error_subcode: 463, message: 'Error validating access token: Session has expired' } };
  /** Account 222 uses another login (t2), which still works. */
  const graphAnswers = (limitedOrRefused: unknown, status = 400) => me.mockImplementation(async (url: unknown) => (
    /\/me\?|act_123/.test(String(url)) ? answer(limitedOrRefused, status)
      : answer({ name: 'B', account_status: 1, currency: 'USD', timezone_name: 'UTC' })));
  const accounts = () => [row(), row('222', { access_token: 't2' })];

  it('marks only the login Meta refused, and leaves the list as it was', async () => {
    (getAccountsByUserId as jest.Mock).mockResolvedValue(accounts());
    graphAnswers(EXPIRED);
    const out: any = await list(accounts());
    expect(out.accounts.map((a: any) => [a.account_id, a.status])).toEqual([['123', 'UNREADABLE'], ['222', 'ACTIVE']]);
    expect(mark.mock.calls.map((c) => [c[0], c[2]])).toEqual([['u1', '123']]);
  });

  it('marks nothing when the read failed for another reason', async () => {
    graphAnswers({ error: { code: 2, message: 'Service temporarily unavailable' } }, 500);
    const out: any = await list(accounts());
    expect(out.accounts[0]).toMatchObject({ account_id: '123', status: 'UNREADABLE' });
    expect(mark).not.toHaveBeenCalled();
  });
});
