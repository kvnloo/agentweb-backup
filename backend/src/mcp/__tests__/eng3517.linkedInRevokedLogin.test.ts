/**
 * ENG-3517: LinkedIn refuses the saved login. The call must ask for a LinkedIn reconnect and the connection must stop
 * counting as usable, but only when the login really is gone; a token that can still be renewed is renewed instead.
 * Real toolkit gateway, LinkedIn gateway, token renewal and linkedInAdsService; only HTTP and storage are faked.
 */
process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true';
jest.mock('axios', () => Object.assign(jest.fn(), { post: jest.fn(), get: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  getAccountsByUserId: jest.fn(),
  updateAccountConfig: jest.fn(),
  updateAccountTokens: jest.fn(),
}));
jest.mock('../../config/integrations', () => ({
  ...jest.requireActual('../../config/integrations'),
  getLinkedInAdsConfig: jest.fn().mockResolvedValue({ clientId: 'ci', clientSecret: 'cs' }),
}));

import axios from 'axios';
import { getAccountsByUserId, updateAccountConfig, updateAccountTokens } from '../../services/connectedAccountsDb';
import { resetLinkedInRefreshesForTests } from '../../services/linkedInAdsCredentials';
import { callLinkedIn, LinkedInReconnectRefusal, type LinkedInAdsSession } from '../linkedInAdsCall';
import { handleMetaToolkitCall, MetaToolkitAuthError, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { LINKEDIN_ADS_PROVIDER } from '../zomaProviders';

const DAY = 86_400_000;
const http = axios as unknown as jest.Mock;
const refresh = axios.post as jest.Mock;
const mark = updateAccountConfig as jest.Mock;
const RECOVERY = { error: 'authorization_expired', platform: 'linkedin_ads' };
/** What is stored on the owner's own record. */
const owned = (rows: any[]) => (getAccountsByUserId as jest.Mock).mockResolvedValue(rows);

const row = (id = '5001', over: Record<string, unknown> = {}, userId = 'u1'): any => ({
  platform: 'linkedin_ads', account_id: id, account_name: id, userId,
  config: { account_type: 'ad_account', currency: 'USD', status: 'ACTIVE', access_token: 'old', refresh_token: 'r1', token_expires_at: Date.now() - 1000, ...over },
});
/** The stored date says the access token is good for another 20 days. */
const unexpired = (over: Record<string, unknown> = {}) => row('5001', { token_expires_at: Date.now() + 20 * DAY, ...over });

const gatewayDeps = (accounts: any[]) => ({
  validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
  validateOAuthToken: jest.fn().mockResolvedValue(null),
  listAccounts: jest.fn().mockResolvedValue(accounts),
  execute: jest.fn(),
  recordUsage: jest.fn().mockResolvedValue(true),
  recordWrite: jest.fn().mockResolvedValue(true),
  now: () => Date.now(),
  sleep: jest.fn().mockResolvedValue(undefined),
  rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
}) as unknown as MetaToolkitGatewayDeps;
const read = (accounts = [row()]) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName: 'linkedin_ads_read', args: { action: 'LIST_CAMPAIGNS', account_id: '5001' } }, gatewayDeps(accounts));
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e: any) => e);
const httpError = (status: number | undefined, data?: unknown) =>
  Object.assign(new Error(`Request failed with status code ${status}`), status ? { response: { status, data } } : { code: 'ECONNABORTED' });
const DEAD_REFRESH = { error: 'invalid_request', error_description: 'The provided authorization grant or refresh token is invalid, expired or revoked' };
const REVOKED_ACCESS = { status: 401, serviceErrorCode: 65601, code: 'REVOKED_ACCESS_TOKEN', message: 'The token used in the request has been revoked by the user' };
const tokensUsed = () => http.mock.calls.map((c) => c[0].headers.Authorization);
const page = { status: 200, headers: {}, data: { elements: [{ id: 11 }], metadata: {} } };

beforeEach(() => {
  jest.clearAllMocks();
  resetLinkedInRefreshesForTests();
  http.mockReset().mockResolvedValue(page);
  refresh.mockReset();
  mark.mockResolvedValue(undefined);
  owned([row()]);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('ENG-3517 a dead LinkedIn login', () => {
  it.each([['the documented answer', DEAD_REFRESH], ['invalid_grant', { error: 'invalid_grant' }]])('%s to a renewal asks for a reconnect, marks the row, and calls no LinkedIn API', async (_n, data) => {
    refresh.mockRejectedValue(httpError(400, data));
    const e = await failure(read());
    expect(e).toBeInstanceOf(MetaToolkitAuthError);
    expect(e).toMatchObject({ status: 403, message: expect.stringContaining('Reconnect LinkedIn Ads.'), connectionRecovery: RECOVERY });
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith('u1', 'linkedin_ads', '5001', expect.any(Function));
    expect(http).not.toHaveBeenCalled();
  });

  it('an access token refused before its stored expiry, with a dead refresh token, does the same', async () => {
    http.mockRejectedValue(httpError(401, REVOKED_ACCESS));
    refresh.mockRejectedValue(httpError(400, DEAD_REFRESH));
    owned([unexpired()]);
    const e = await failure(read([unexpired()]));
    expect(e).toMatchObject({ status: 403, message: expect.stringContaining('needs to be reconnected'), connectionRecovery: RECOVERY });
    expect(http).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledTimes(1);
  });

  it('without a refresh token, a revoked access token marks every row that holds it', async () => {
    http.mockRejectedValue(httpError(401, REVOKED_ACCESS));
    const noRefresh = unexpired({ refresh_token: undefined });
    owned([noRefresh, { ...noRefresh, account_id: '5002' }, row('5003', { access_token: 'other', refresh_token: undefined })]);
    expect(await failure(read([noRefresh]))).toMatchObject({ status: 403, connectionRecovery: RECOVERY });
    expect(refresh).not.toHaveBeenCalled();
    expect(mark.mock.calls.map((c) => c[2])).toEqual(['5001', '5002']);
  });

  it("a teammate's call marks every account the owner saved from that login, and no other login", async () => {
    refresh.mockRejectedValue(httpError(400, DEAD_REFRESH));
    owned([row('5001', {}, 'owner'), row('5002', {}, 'owner'), row('5003', { refresh_token: 'r2' }, 'owner')]);
    await failure(read([row('5001', {}, 'owner')]));
    expect(getAccountsByUserId).toHaveBeenCalledWith('owner');
    expect(mark.mock.calls.map((c) => [c[0], c[2]])).toEqual([['owner', '5001'], ['owner', '5002']]);
  });

  it('a reconnect that finished meanwhile is left alone', async () => {
    refresh.mockRejectedValue(httpError(400, DEAD_REFRESH));
    await failure(read());
    const mutate = mark.mock.calls[0][3];
    expect(mutate(row().config)).toEqual({ updates: { needs_reconnect: true }, skip: false });
    expect(mutate(row('5001', { refresh_token: 'r2' }).config).skip).toBe(true);
  });

  it('still asks for a reconnect when the mark cannot be saved', async () => {
    refresh.mockRejectedValue(httpError(400, DEAD_REFRESH));
    mark.mockRejectedValue(new Error('storage down'));
    expect(await failure(read())).toMatchObject({ status: 403, connectionRecovery: RECOVERY });
  });

  it('a marked row is not usable, and is refused without asking LinkedIn', async () => {
    const marked = unexpired({ needs_reconnect: true });
    expect(LINKEDIN_ADS_PROVIDER.isUsable(marked, Date.now())).toBe(false);
    expect(await failure(read([marked]))).toMatchObject({ status: 403, connectionRecovery: RECOVERY });
    expect(http).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('ENG-3517 a login that is not known to be gone is never marked', () => {
  it.each([
    ['a timeout', undefined, undefined],
    ['a 503', 503, 'busy'],
    ['our own app key refused', 401, { error: 'invalid_client', error_description: 'Client authentication failed' }],
    ['a 400 with another reason', 400, { error: 'invalid_request', error_description: 'A required parameter "client_id" is missing' }],
  ])('%s on renewal', async (_n, status, data) => {
    refresh.mockRejectedValue(httpError(status, data));
    expect(await failure(read())).toMatchObject({ status: 403 });
    refresh.mockClear();
    http.mockRejectedValue(httpError(401, REVOKED_ACCESS));
    await failure(read([unexpired()]));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mark).not.toHaveBeenCalled();
  });

  it('a refused access token is renewed once, saved, and the call runs with the new one', async () => {
    http.mockRejectedValueOnce(httpError(401, REVOKED_ACCESS));
    refresh.mockResolvedValue({ data: { access_token: 'new', refresh_token: 'r1', expires_in: 5_184_000 } });
    await expect(read([unexpired()])).resolves.toMatchObject({ success: true, count: 1 });
    expect(tokensUsed()).toEqual(['Bearer old', 'Bearer new']);
    expect(updateAccountTokens).toHaveBeenCalledWith('u1', 'linkedin_ads', expect.objectContaining({ access_token: 'new' }), '5001');
    expect(mark).not.toHaveBeenCalled();
  });

  it('a renewed token that LinkedIn still refuses gets the one delayed retry, then a reconnect message without a mark', async () => {
    http.mockRejectedValue(httpError(401, REVOKED_ACCESS));
    refresh.mockResolvedValue({ data: { access_token: 'new', refresh_token: 'r1', expires_in: 5_184_000 } });
    expect(await failure(read([unexpired()]))).toMatchObject({ status: 403, connectionRecovery: RECOVERY });
    expect(tokensUsed()).toEqual(['Bearer old', 'Bearer new', 'Bearer new']);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mark).not.toHaveBeenCalled();
  });
});

describe('ENG-3517 writes', () => {
  const session = (over: Partial<LinkedInAdsSession> = {}): LinkedInAdsSession =>
    ({ accountId: '5001', accessToken: 'old', currency: 'USD', sleep: async () => undefined, renewToken: jest.fn().mockResolvedValue('new'), ...over });
  const refused = { success: false, status: 401, error: 'revoked' };

  it('only a refused write is sent again; an unclear answer is not', async () => {
    const fn = jest.fn().mockResolvedValueOnce(refused).mockResolvedValueOnce({ success: true });
    await expect(callLinkedIn(session(), fn, { changedNothing: true })).resolves.toEqual({ success: true });
    expect(fn.mock.calls).toEqual([['old'], ['new']]);
    for (const answer of [{ success: false, status: 502 }, { success: false }, { success: false, status: 401, errorType: 'read_back_failed' }]) {
      const s = session();
      const once = jest.fn().mockResolvedValue(answer);
      await expect(callLinkedIn(s, once, { changedNothing: true })).resolves.toBe(answer);
      expect(once).toHaveBeenCalledTimes(1);
      expect(s.renewToken).not.toHaveBeenCalled();
    }
  });

  it('the read-back after a write neither renews nor throws', async () => {
    const s = session();
    await expect(callLinkedIn(s, async () => refused, { unauthorized: 'return' })).resolves.toBe(refused);
    expect(s.renewToken).not.toHaveBeenCalled();
  });

  it('says nothing was changed when the login is refused', async () => {
    const e = await failure(callLinkedIn(session({ renewToken: undefined }), async () => refused, { changedNothing: true }));
    expect(e).toBeInstanceOf(LinkedInReconnectRefusal);
    expect(e.message).toMatch(/needs to be reconnected\. Nothing was changed\.$/);
  });
});
