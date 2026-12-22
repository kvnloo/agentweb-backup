/**
 * ENG-3502: X stops accepting a customer's login (HTTP 401). The call must ask for an X reconnect
 * and the connection must stop counting as usable, but only when the login really is gone.
 * Runs the real toolkit gateway, X client and write executor; X is faked at fetch.
 */
delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD;
process.env.ZOMA_X_ADS_ENABLED = 'true';
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/connectedAccountsDb', () => ({
  getAccountsByUserIdIncludingOrgShared: jest.fn(),
  updateAccountConfig: jest.fn(),
}));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getXAdsCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
}));

import { updateAccountConfig } from '../../services/connectedAccountsDb';
import { encryptPassword } from '../../utils/crypto';
import { handleMetaToolkitCall, MetaToolkitAuthError, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { MetaToolkitRefusal } from '../metaToolkitErrors';
import * as onboarding from '../zomaOnboarding';

const NOW = 1_800_000_000_000;
const RECONNECT = 'The X Ads connection for this account was revoked or expired. Reconnect X Ads.';
const mark = updateAccountConfig as jest.Mock;

const row = (id: string, token = 'user-token', userId = 'u1'): any => ({
  platform: 'x_ads', account_id: id, account_name: id, userId,
  config: { account_type: 'x_ads', ad_account_id: id, currency: 'USD', token_expires_at: 0,
    access_token: encryptPassword(token, userId), access_token_secret: encryptPassword('sec', userId) },
});

interface XWorld { reads?: number; accountList?: number; put?: number; appKeys?: number; body?: string }
let requests: Array<{ method: string; path: string }>;

/** X, by status: every read, the account list used as the check, the PUT, and the app-key step. */
function fakeX(w: XWorld) {
  requests = [];
  (global as any).fetch = jest.fn(async (raw: string, init: any) => {
    const url = new URL(raw);
    requests.push({ method: init.method, path: url.pathname });
    const reply = (status: number, body: unknown) => {
      if (status === 0) throw new Error('ECONNRESET');
      return {
        status,
        text: async () => (status < 300 ? (typeof body === 'string' ? body : JSON.stringify(body))
          : w.body ?? JSON.stringify({ errors: [{ code: 'X_CODE', message: `answer ${status}` }] })),
      };
    };
    if (url.pathname.endsWith('/oauth/request_token')) {
      return reply(w.appKeys ?? 200, 'oauth_token=rt&oauth_token_secret=rs&oauth_callback_confirmed=true');
    }
    if (init.method === 'PUT') return reply(w.put ?? 200, { data: {} });
    if (url.pathname.endsWith('/accounts')) return reply(w.accountList ?? w.reads ?? 200, { data: [{ id: 'acc1' }] });
    return reply(w.reads ?? 200, { data: { id: 'c1', name: 'Launch', entity_status: 'ACTIVE' } });
  });
}

function gatewayDeps(accounts: any[]): MetaToolkitGatewayDeps {
  return {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue(accounts),
    execute: jest.fn() as any,
    recordUsage: jest.fn().mockResolvedValue(true) as any,
    recordWrite: jest.fn().mockResolvedValue(true) as any,
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) } as any,
  };
}
const call = (toolName: string, args: any, deps = gatewayDeps([row('acc1')])) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_good', toolName, args }, deps);
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a refusal'); }, (e: any) => e);
const LIST = { action: 'LIST_CAMPAIGNS' };
const PAUSE = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' };

const originalFetch = global.fetch;
beforeEach(() => {
  mark.mockReset().mockResolvedValue(undefined);
  jest.spyOn(onboarding, 'assertZomaWriteReady').mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => { global.fetch = originalFetch; });

const expectReconnect = (e: any) => {
  expect(e).toBeInstanceOf(MetaToolkitAuthError);
  expect(e).toMatchObject({ status: 403, message: RECONNECT, connectionRecovery: { error: 'authorization_expired', platform: 'x_ads' } });
};

describe('ENG-3502 a revoked X login', () => {
  it.each([['a read', 'x_ads_read', LIST], ['a write preview', 'x_ads_write', PAUSE]])('%s asks for an X reconnect and marks the connection', async (_n, tool, args) => {
    fakeX({ reads: 401 });
    expectReconnect(await failure(call(tool, args)));
    expect(mark).toHaveBeenCalledTimes(1);
    expect(mark).toHaveBeenCalledWith('u1', 'x_ads', 'acc1', expect.any(Function));
  });

  it('a confirm asks for an X reconnect, is not recorded as a write, and is sent once', async () => {
    fakeX({});
    const deps = gatewayDeps([row('acc1')]);
    const preview: any = await call('x_ads_write', PAUSE, deps);
    expect(preview.status).toBe('PREVIEW');

    fakeX({ put: 401, accountList: 401 });
    expectReconnect(await failure(call('x_ads_write', { ...PAUSE, confirm: true, preview_token: preview.preview_token }, deps)));
    expect(requests.filter((r) => r.method === 'PUT')).toHaveLength(1);
    expect(deps.recordWrite).not.toHaveBeenCalled();
    expect(mark).toHaveBeenCalledTimes(1);
  });

  it('marks only the login that failed: a reconnect that finished meanwhile is left alone', async () => {
    fakeX({ reads: 401 });
    const used = row('acc1');
    await failure(call('x_ads_read', LIST, gatewayDeps([used])));
    const mutate = mark.mock.calls[0][3];
    expect(mutate(used.config)).toEqual({ updates: { needs_reconnect: true }, skip: false });
    expect(mutate(row('acc1', 'new-token').config).skip).toBe(true);
  });

  it('marks every ad account saved from that login, on the owner\'s row, and no other login', async () => {
    fakeX({ reads: 401 });
    const accounts = [row('acc1', 'shared', 'owner'), row('acc2', 'shared', 'owner'), row('acc3', 'other', 'owner'), row('acc4', 'shared', 'u1')];
    expectReconnect(await failure(call('x_ads_read', { ...LIST, account_id: 'acc1' }, gatewayDeps(accounts))));
    expect(mark.mock.calls.map((c) => [c[0], c[2]])).toEqual([['owner', 'acc1'], ['owner', 'acc2']]);
  });

  it('zoma_status then shows X as not connected and offers a connect link', async () => {
    fakeX({ reads: 401 });
    const account = row('acc1');
    mark.mockImplementation(async (_u, _p, _id, mutate) => { Object.assign(account.config, mutate(account.config).updates); });
    await failure(call('x_ads_read', LIST, gatewayDeps([account])));
    const status = await onboarding.getZomaReadiness('u1', {
      getUser: async () => ({ userId: 'u1', zomaAdsExperience: 'runs_ads' }),
      listAccounts: async () => [account],
      buildMetaConnectUrl: async () => 'https://facebook.example/connect',
      buildXAdsConnectUrl: async () => 'https://api.example/x-connect',
      googleEnabled: () => false, xAdsEnabled: () => true, linkedInAdsEnabled: () => false,
      pagesUrl: () => 'https://api.example', now: () => NOW,
    } as any);
    expect(status.x_ads).toMatchObject({ ready: false, writes_enabled: false, link: 'https://api.example/x-connect' });
  });

  it('still asks for a reconnect when the flag cannot be saved', async () => {
    fakeX({ reads: 401 });
    mark.mockRejectedValue(new Error('table unavailable'));
    expectReconnect(await failure(call('x_ads_read', LIST)));
  });
});

describe('ENG-3502 a healthy login is never marked', () => {
  it.each<[string, XWorld]>([
    ['this ad account is refused, but the login still lists its accounts', { reads: 401, accountList: 200 }],
    ['X refuses our app keys too', { reads: 401, appKeys: 401 }],
    ['the check gets no answer', { reads: 401, accountList: 0 }],
    ['the app-key step fails on X\'s side', { reads: 401, appKeys: 503 }],
    ['403', { reads: 403 }],
    ['429', { reads: 429 }],
  ])('%s: X\'s own answer is shown and nothing is marked', async (_n, world) => {
    fakeX(world);
    const e = await failure(call('x_ads_read', LIST));
    expect(e).toBeInstanceOf(MetaToolkitRefusal);
    expect(e.message).toBe(`X Ads API ${world.reads}: X_CODE answer ${world.reads}`);
    expect(mark).not.toHaveBeenCalled();
  });

  it.each([[500], [503], [0]])('status %d stays an error, not a refusal, and nothing is marked', async (reads) => {
    fakeX({ reads });
    const e = await failure(call('x_ads_read', LIST));
    expect(e).not.toBeInstanceOf(MetaToolkitRefusal);
    expect(e).not.toBeInstanceOf(MetaToolkitAuthError);
    expect(mark).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
  });

  it('a confirm refused with 401 on a healthy login says nothing was changed', async () => {
    fakeX({});
    const deps = gatewayDeps([row('acc1')]);
    const preview: any = await call('x_ads_write', PAUSE, deps);
    fakeX({ put: 401 });
    const e = await failure(call('x_ads_write', { ...PAUSE, confirm: true, preview_token: preview.preview_token }, deps));
    expect(e).toBeInstanceOf(MetaToolkitRefusal);
    expect(e.message).toBe('X rejected the change, so nothing was changed: X Ads API 401: X_CODE answer 401');
    expect(mark).not.toHaveBeenCalled();
  });
});
