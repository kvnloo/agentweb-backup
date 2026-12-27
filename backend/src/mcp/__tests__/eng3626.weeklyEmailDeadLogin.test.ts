/**
 * ENG-3626: the weekly email sends the reader of an unreadable account to zoma_status, so a login that is gone must be marked.
 * Real account reads of the weekly job, real provider rules; only HTTP and storage are faked.
 */
process.env.ZOMA_GOOGLE_ENABLED = 'true';
jest.mock('axios');
jest.mock('../../services/connectedAccountsDb', () => {
  const list = jest.fn();
  return { getAccountsByUserIdIncludingOrgShared: list, getAccountsWithOwnerIncludingOrgShared: list, getAccountsByUserId: jest.fn(), updateAccountConfig: jest.fn(), updateAccountTokens: jest.fn() };
});
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getGoogleAdsCredentials: jest.fn().mockResolvedValue({ clientId: 'ci', clientSecret: 'cs', developerToken: 'dt' }),
}));
jest.mock('../../config/integrations', () => ({ ...jest.requireActual('../../config/integrations'), getLinkedInAdsConfig: jest.fn().mockResolvedValue({ clientId: 'ci', clientSecret: 'cs' }) }));
jest.mock('../../services/linkedInAdsService', () => ({ refreshAccessToken: jest.fn(), getAdAnalytics: jest.fn() }));

import axios from 'axios';
import { getAccountsByUserId, getAccountsByUserIdIncludingOrgShared, updateAccountConfig } from '../../services/connectedAccountsDb';
import { refreshAccessToken } from '../../services/linkedInAdsService';
import { adsWindows, defaultZomaWeeklyReportDeps } from '../zomaWeeklyReport';

const mark = updateAccountConfig as jest.Mock;
const googleToken = axios.post as jest.Mock;
const past = Date.now() - 1000;
const CONFIG: Record<string, any> = {
  google_ads: { account_type: 'google_ads', customer_id: '123', access_token: 'old', refresh_token: 'r1', token_expires_at: past },
  linkedin_ads: { account_type: 'ad_account', access_token: 'old', refresh_token: 'r1', token_expires_at: past },
};
const row = (platform: string, userId = 'u1', over = {}): any => ({ platform, account_id: '123', account_name: '123', userId, config: { ...CONFIG[platform], ...over } });
const http = (status: number, data: unknown) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data } });

const read = (accounts: any[]) => {
  (getAccountsByUserIdIncludingOrgShared as jest.Mock).mockResolvedValue(accounts);
  (getAccountsByUserId as jest.Mock).mockImplementation(async (owner: string) => accounts.filter((a) => a.userId === owner));
  return defaultZomaWeeklyReportDeps.getAdsWeeks('u1', adsWindows(Date.now()), { final: true });
};

beforeEach(() => {
  jest.clearAllMocks();
  mark.mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  googleToken.mockRejectedValue(http(400, { error: 'invalid_grant' }));
  (refreshAccessToken as jest.Mock).mockRejectedValue(http(400, { error: 'invalid_grant' }));
});
afterEach(() => jest.restoreAllMocks());

describe.each(['google_ads', 'linkedin_ads'])('%s', (platform) => {
  it('marks a login that is gone, and the email still says the account could not be read', async () => {
    await expect(read([row(platform)])).resolves.toEqual([{ platform, status: 'unreadable' }]);
    expect(mark.mock.calls.map((c) => c.slice(0, 3))).toEqual([['u1', platform, '123']]);
    expect(mark.mock.calls[0][3](CONFIG[platform])).toMatchObject({ updates: { needs_reconnect: true }, skip: false });
  });

  it("marks a teammate's shared account on the owner's record", async () => {
    await read([row(platform, 'owner')]);
    expect(mark.mock.calls.map((c) => c[0])).toEqual(['owner']);
  });

  it('marks nothing when the platform is only failing', async () => {
    googleToken.mockRejectedValue(http(503, 'busy'));
    (refreshAccessToken as jest.Mock).mockRejectedValue(http(503, 'busy'));
    await expect(read([row(platform)])).resolves.toEqual([{ platform, status: 'unreadable' }]);
    expect(mark).not.toHaveBeenCalled();
  });

  it('still reports when the mark cannot be saved', async () => {
    mark.mockRejectedValue(new Error('throttled'));
    await expect(read([row(platform)])).resolves.toEqual([{ platform, status: 'unreadable' }]);
  });
});

it('does not mark a working Google login because another saved copy of the ad account is dead', async () => {
  const dead = row('google_ads', 'owner', { needs_reconnect: true, refresh_token: 'dead' });
  googleToken.mockImplementation(async (_url: string, body: string) => {
    if (body.includes('refresh_token=dead')) throw http(400, { error: 'invalid_grant' });
    return { data: { access_token: 'new', expires_in: 3600 } };
  });
  await read([dead, row('google_ads')]);
  expect(mark).not.toHaveBeenCalled();
});

describe('meta', () => {
  const account = (userId = 'u1') => row('meta', userId, { account_type: 'ad_account', ad_account_id: '123', access_token: 'old' });
  const meta = (report: object, login: object) => jest.spyOn(global, 'fetch').mockImplementation(async (url) =>
    ({ ok: false, status: 400, json: async () => ({ error: String(url).includes('/me?') ? login : report }) }) as any);
  const refused = { message: 'Error validating access token: Session has expired', code: 190 };

  it("marks a login that Meta says is gone, on the owner's record, and the email still says the account could not be read", async () => {
    meta(refused, { ...refused, error_subcode: 460 });
    await expect(read([account('owner')])).resolves.toEqual([{ platform: 'meta', status: 'unreadable' }]);
    expect(mark.mock.calls.map((c) => c.slice(0, 3))).toEqual([['owner', 'meta', '123']]);
  });

  it.each([
    ['Meta does not confirm it', refused, { ...refused, error_subcode: 459 }],
    ['a permission is missing', { message: '(#200) Requires ads_read permission', code: 200 }, { ...refused, error_subcode: 460 }],
  ])('marks nothing when %s', async (_why, report, login) => {
    meta(report, login);
    await expect(read([account()])).resolves.toEqual([{ platform: 'meta', status: 'unreadable' }]);
    expect(mark).not.toHaveBeenCalled();
  });
});
