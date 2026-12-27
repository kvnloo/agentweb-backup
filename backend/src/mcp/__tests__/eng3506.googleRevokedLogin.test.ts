/**
 * ENG-3506: Google refuses the stored refresh token (invalid_grant). The call must ask for a Google reconnect and the
 * connection must stop counting as usable, but only when the login really is gone.
 * Real toolkit gateway, Google provider and googleAdsService token renewal; only HTTP and storage are faked.
 */
process.env.ZOMA_GOOGLE_ENABLED = 'true';
process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
jest.mock('axios');
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn().mockResolvedValue({ success: true, campaigns: [] }),
  handleCallGoogleAdsReportingApi: jest.fn().mockResolvedValue({ success: true, results: [] }),
}));
jest.mock('../../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  getAccountsByUserId: jest.fn(),
  updateAccountConfig: jest.fn(),
  updateAccountTokens: jest.fn(),
}));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getGoogleAdsCredentials: jest.fn().mockResolvedValue({ clientId: 'ci', clientSecret: 'cs', developerToken: 'dt' }),
}));

import axios from 'axios';
import * as adsCrmApis from '../../emma/impl/adsCrmApis';
import { getAccountsByUserId, updateAccountConfig, updateAccountTokens } from '../../services/connectedAccountsDb';
import { handleMetaToolkitCall, MetaToolkitAuthError, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import * as onboarding from '../zomaOnboarding';
import { GOOGLE_ADS_PROVIDER } from '../zomaProviders';

const RECONNECT = 'The Google Ads connection for this account was revoked or expired. Reconnect Google Ads.';
const CID = '1234567890';
const post = axios.post as jest.Mock;
const mark = updateAccountConfig as jest.Mock;
/** What is stored on the owner's own record. */
const owned = (rows: any[]) => (getAccountsByUserId as jest.Mock).mockResolvedValue(rows);

const row = (id = CID, over: Record<string, unknown> = {}, userId = 'u1'): any => ({
  platform: 'google_ads', account_id: id, account_name: id, userId,
  config: { account_type: 'google_ads', customer_id: id, currency: 'USD', access_token: 'old', refresh_token: 'r1', token_expires_at: Date.now() - 1000, ...over },
});
const gatewayDeps = (accounts: any[]): MetaToolkitGatewayDeps => ({
  validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
  validateOAuthToken: jest.fn().mockResolvedValue(null),
  listAccounts: jest.fn().mockResolvedValue(accounts),
  execute: jest.fn() as any,
  recordUsage: jest.fn().mockResolvedValue(true) as any,
  recordWrite: jest.fn().mockResolvedValue(true) as any,
  now: () => Date.now(),
  rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) } as any,
});
const READ: [string, any] = ['google_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' }];
const WRITE: [string, any] = ['google_ads_write', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: `customers/${CID}/campaigns/77`, status: 'PAUSED' }];
const YOUTUBE: [string, any] = ['youtube_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' }];
const call = ([toolName, args]: [string, any], accounts = [row()]) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args: { customer_id: CID, ...args } }, gatewayDeps(accounts));
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e: any) => e);
const refreshFails = (status: number | undefined, data?: unknown) =>
  post.mockRejectedValue(Object.assign(new Error(`Request failed with status code ${status}`), status ? { response: { status, data } } : { code: 'ECONNABORTED' }));
const revoked = () => refreshFails(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });

beforeEach(() => {
  jest.clearAllMocks();
  mark.mockResolvedValue(undefined);
  owned([row()]);
  post.mockReset();
  (axios.get as jest.Mock).mockReset();
  jest.spyOn(onboarding, 'assertZomaWriteReady').mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('ENG-3506 a revoked Google login', () => {
  it.each([['a read', READ], ['a write', WRITE], ['a YouTube read', YOUTUBE]])('%s asks for a Google reconnect, marks the row, and sends nothing to Google Ads', async (_n, request) => {
    revoked();
    const e = await failure(call(request));
    expect(e).toBeInstanceOf(MetaToolkitAuthError);
    expect(e).toMatchObject({ status: 403, message: RECONNECT, connectionRecovery: { error: 'authorization_expired', platform: 'google_ads' } });
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith('u1', 'google_ads', CID, expect.any(Function));
    expect(post).toHaveBeenCalledTimes(1); // the token renewal only
    expect(axios.get).not.toHaveBeenCalled();
    expect(adsCrmApis.handleCallGoogleAdsApi).not.toHaveBeenCalled();
  });

  it('marks only the login that failed: a reconnect that finished meanwhile is left alone', async () => {
    revoked();
    await failure(call(READ));
    const mutate = mark.mock.calls[0][3];
    expect(mutate(row().config)).toEqual({ updates: { needs_reconnect: true }, skip: false });
    expect(mutate(row(CID, { refresh_token: 'r2' }).config).skip).toBe(true);
  });

  it("a teammate's call marks every account the owner saved from that login, shared or not, and no other login", async () => {
    revoked();
    owned([row(CID, {}, 'owner'), row('222', {}, 'owner'), row('333', { refresh_token: 'r2' }, 'owner')]);
    await failure(call(READ, [row(CID, {}, 'owner'), row('444')])); // 222 is not shared with the caller
    expect(getAccountsByUserId).toHaveBeenCalledWith('owner');
    expect(mark.mock.calls.map((c) => [c[0], c[2]])).toEqual([['owner', CID], ['owner', '222']]);
  });

  it('still asks for a reconnect when the mark cannot be saved', async () => {
    revoked();
    mark.mockRejectedValue(new Error('storage down'));
    expect((await failure(call(READ))).message).toBe(RECONNECT);
  });

  it('a marked row is not usable, and is refused without asking Google again', async () => {
    const marked = row(CID, { needs_reconnect: true });
    expect(GOOGLE_ADS_PROVIDER.isUsable(marked, Date.now())).toBe(false);
    expect((await failure(call(READ, [marked]))).message).toBe(RECONNECT);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('ENG-3506 a login that is not known to be gone is never marked', () => {
  it.each([
    ['a timeout', undefined, undefined],
    ['a 503', 503, 'busy'],
    ['a 400 that is not invalid_grant', 400, { error: 'invalid_request' }],
    ['our own client being refused', 401, { error: 'invalid_client' }],
  ])('%s leaves the call to run as before', async (_n, status, data) => {
    refreshFails(status, data);
    await expect(call(READ)).resolves.toMatchObject({ success: true });
    expect(mark).not.toHaveBeenCalled();
  });

  it('an expired token that renews is saved and the call runs', async () => {
    post.mockResolvedValue({ data: { access_token: 'new', expires_in: 3600 } });
    await expect(call(READ)).resolves.toMatchObject({ success: true });
    expect(updateAccountTokens).toHaveBeenCalledWith('u1', 'google_ads', expect.objectContaining({ access_token: 'new' }), CID);
    expect(mark).not.toHaveBeenCalled();
  });

  it('a token that is still good is used without asking Google', async () => {
    await expect(call(READ, [row(CID, { token_expires_at: Date.now() + 3_600_000 })])).resolves.toMatchObject({ success: true });
    expect(post).not.toHaveBeenCalled();
  });
});
