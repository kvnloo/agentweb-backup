/**
 * A failed Google call's error carries the request: bearer token, developer token, and for a token exchange the client secret and
 * refresh token. Callers log that error, so the request comes off it where the call is made.
 */
import util from 'util';

const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();
jest.mock('axios', () => ({
  post: (...args: any[]) => mockAxiosPost(...args),
  get: (...args: any[]) => mockAxiosGet(...args),
}));

jest.mock('../utils/secretsManager', () => ({
  getGoogleAdsCredentials: jest.fn().mockResolvedValue({ clientId: 'id', clientSecret: 'zz-client-secret', developerToken: 'zz-developer-token' }),
}));
jest.mock('../config/integrations', () => ({
  getGoogleAdsConfig: jest.fn().mockResolvedValue({ tokenUrl: 'https://oauth.example/token', clientId: 'id', clientSecret: 'zz-client-secret', redirectUri: 'https://cb.example' }),
}));
jest.mock('../services/journeyMilestones', () => ({ zomaMilestone: jest.fn() }));

const mockAccounts = jest.fn();
jest.mock('../services/connectedAccountsDb', () => ({
  updateAccountTokens: jest.fn(),
  createAccount: jest.fn(),
  getAccountsByUserId: jest.fn(),
  getAccountsWithOwnerIncludingOrgShared: (...args: any[]) => mockAccounts(...args),
}));
jest.mock('../services/db', () => ({ userDb: {} }));

import { GoogleAdsService } from '../services/googleAdsService';
import { finalizeGoogleAdsOAuth } from '../services/googleAdsOAuthFinalize';
import { scrubRequestSecrets } from '../utils/scrubHttpError';

const SECRETS = ['zz-bearer', 'zz-developer-token', 'zz-client-secret', 'zz-refresh-token'];

/** Shaped like a real client error: the same request sits in `config`, `request` and `response`. */
function failedCall() {
  const config = {
    method: 'post',
    url: 'https://googleads.googleapis.com/v24/x',
    headers: { Authorization: 'Bearer zz-bearer', 'developer-token': 'zz-developer-token' },
    data: 'client_secret=zz-client-secret&refresh_token=zz-refresh-token',
  };
  const request = { _header: 'POST /x\r\nAuthorization: Bearer zz-bearer\r\ndeveloper-token: zz-developer-token\r\n' };
  return Object.assign(new Error('Request failed with status code 400'), {
    isAxiosError: true,
    config,
    request,
    response: { status: 400, data: { error: { message: 'bad request' } }, config, request },
  });
}

const account = (expiresAt: number) => [{
  userId: 'user-1', platform: 'google_ads', account_id: '1234567890',
  config: { customer_id: '1234567890', access_token: 'zz-bearer', refresh_token: 'zz-refresh-token', token_expires_at: expiresAt },
}];

const expectClean = (caught: any) => {
  const printed = util.inspect(caught, { depth: 10 });
  for (const secret of SECRETS) expect(printed).not.toContain(secret);
  // what callers read is still there
  expect(caught.response.status).toBe(400);
  expect(caught.response.data.error.message).toContain('bad request');
  expect(caught.isAxiosError).toBe(true);
};
const rejection = async (work: Promise<unknown>) => work.then(() => { throw new Error('should have failed'); }, (err) => err);

let service: GoogleAdsService;
beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  service = new GoogleAdsService();
  mockAccounts.mockResolvedValue(account(Date.now() + 3600 * 1000));
  mockAxiosPost.mockImplementation(() => Promise.reject(failedCall()));
  mockAxiosGet.mockImplementation(() => Promise.reject(failedCall()));
});
afterEach(() => jest.restoreAllMocks());

describe('a failed Google call hands on an error without the request', () => {
  it('an API call', async () => {
    expectClean(await rejection(service.search('1234567890', 'zz-bearer', 'SELECT campaign.id FROM campaign')));
  });

  it('the account list', async () => {
    expectClean(await rejection(service.listAccountHierarchy('zz-bearer')));
  });

  it('a token refresh', async () => {
    mockAccounts.mockResolvedValue(account(Date.now() - 1000));

    expectClean(await rejection(service.getAccountCredentials('user-1', '1234567890')));
  });

  it('a location search', async () => {
    expectClean(await rejection(service.searchLocations('user-1', '1234567890', 'pune')));
  });

  it('the sign-in code exchange', async () => {
    expectClean(await rejection(finalizeGoogleAdsOAuth({ userId: 'user-1', code: 'code' })));
  });

  it('leaves an error that never carried a request alone', () => {
    const plain = new Error('nothing to remove');

    expect(scrubRequestSecrets(plain)).toBe(plain);
    expect(plain.message).toBe('nothing to remove');
  });
});
