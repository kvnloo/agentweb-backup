jest.mock('axios', () => ({ get: jest.fn(), post: jest.fn() }));
jest.mock('../services/connectedAccountsDb', () => ({ updateAccountTokens: jest.fn(), getAccountsWithOwnerIncludingOrgShared: jest.fn() }));
jest.mock('../utils/secretsManager', () => ({ getGoogleAdsCredentials: jest.fn().mockResolvedValue({ clientId: 'client', clientSecret: 'secret', developerToken: 'dev' }), getMetaCredentials: jest.fn().mockResolvedValue({ clientId: 'client', clientSecret: 'secret' }) }));
jest.mock('../config/integrations', () => ({ INTEGRATION_CONFIG: { meta: { tokenUrl: 'https://graph.facebook.com/v25.0/oauth/access_token' }, linkedinAds: { tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken', apiVersion: '202603' } }, getLinkedInAdsConfig: jest.fn().mockResolvedValue({ clientId: 'client', clientSecret: 'secret' }) }));
import axios from 'axios';
import { updateAccountTokens, getAccountsWithOwnerIncludingOrgShared } from '../services/connectedAccountsDb';
import { googleAdsService } from '../services/googleAdsService';
import { getLinkedInAdsCredentials } from '../services/emmaLinkedInAdsCredentials';
import { getSelectedMetaAdsCredentials } from '../services/emmaMetaAdsCredentials';
import * as li from '../services/linkedInAdsService';
const NOW = Date.parse('2026-12-17T12:00:00Z');
const row = (platform: string): any => ({ userId: 'owner', platform, account_id: '123', config: { customer_id: '123', account_type: 'ad_account', access_token: 'old', refresh_token: 'refresh', token_expires_at: NOW - 1 } });
const calls: Record<string, (a: any) => Promise<any>> = {
  google_ads: a => googleAdsService.getAccountCredentials('owner', '123', a),
  linkedin_ads: a => getLinkedInAdsCredentials('owner', '123', li.boundedReadCalls({ timeoutMs: 10000 }), a),
  meta: a => getSelectedMetaAdsCredentials(a, 'owner', true),
};
beforeEach(() => {
  jest.clearAllMocks(); jest.spyOn(Date, 'now').mockReturnValue(NOW);
  (updateAccountTokens as jest.Mock).mockResolvedValue(undefined);
  (axios.post as jest.Mock).mockResolvedValue({ data: { access_token: 'new', refresh_token: 'rotated', expires_in: 3600 } });
  (axios.get as jest.Mock).mockResolvedValue({ data: { access_token: 'new', expires_in: 3600 } });
});
afterEach(() => jest.restoreAllMocks());
test.each(Object.keys(calls))('%s uses real getter and exact owner/account refresh save only', async platform => {
  const result = await calls[platform](row(platform));
  expect(result.accessToken).toBe('new');
  expect(updateAccountTokens).toHaveBeenCalledTimes(1);
  expect(updateAccountTokens).toHaveBeenCalledWith('owner', platform, {
    access_token: 'new', token_expires_at: NOW + 3600000, ...(platform === 'linkedin_ads' ? { refresh_token: 'rotated' } : {}),
  }, '123');
  expect(getAccountsWithOwnerIncludingOrgShared).not.toHaveBeenCalled();
  const network = platform === 'meta' ? axios.get : axios.post;
  expect(network).toHaveBeenCalledTimes(1);
  expect((network as jest.Mock).mock.calls[0].at(-1).timeout).toBeGreaterThan(0);
});
test.each(Object.keys(calls))('%s save failure never releases new token', async platform => {
  (updateAccountTokens as jest.Mock).mockRejectedValue(new Error('storage secret'));
  await expect(calls[platform](row(platform))).rejects.toBeDefined();
});
test.each(Object.keys(calls))('%s fresh token has no persistence or network', async platform => {
  const a = row(platform); a.config.token_expires_at = NOW + 90 * 86400000;
  expect((await calls[platform](a)).accessToken).toBe('old');
  expect(updateAccountTokens).not.toHaveBeenCalled(); expect(axios.get).not.toHaveBeenCalled(); expect(axios.post).not.toHaveBeenCalled();
});
test('Meta refresh failure has no raw error logging even for still-valid old token', async () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  (axios.get as jest.Mock).mockRejectedValue(new Error('secret-provider-payload'));
  const a = row('meta'); a.config.token_expires_at = NOW + 3600000;
  await expect(calls.meta(a)).rejects.toThrow('reauthorization_required');
  expect(JSON.stringify([...warn.mock.calls, ...log.mock.calls])).not.toContain('secret-provider-payload');
});
test.each(Object.keys(calls))('%s only contacts its normal OAuth exchange endpoint', async platform => {
  await calls[platform](row(platform));
  if (platform === 'google_ads') {
    expect(axios.post).toHaveBeenCalledWith('https://oauth2.googleapis.com/token', 'client_id=client&client_secret=secret&refresh_token=refresh&grant_type=refresh_token', expect.objectContaining({ timeout: 60000 }));
    expect(axios.get).not.toHaveBeenCalled();
  } else if (platform === 'linkedin_ads') {
    expect(axios.post).toHaveBeenCalledWith('https://www.linkedin.com/oauth/v2/accessToken', null, expect.objectContaining({ timeout: 10000, params: { grant_type: 'refresh_token', refresh_token: 'refresh', client_id: 'client', client_secret: 'secret' } }));
    expect(axios.get).not.toHaveBeenCalled();
  } else {
    expect(axios.get).toHaveBeenCalledWith('https://graph.facebook.com/v25.0/oauth/access_token', expect.objectContaining({ timeout: 15000, params: { grant_type: 'fb_exchange_token', client_id: 'client', client_secret: 'secret', fb_exchange_token: 'old' } }));
    expect(axios.post).not.toHaveBeenCalled();
  }
});
test('Meta strict dashboard and normal Emma callers share one refresh/save', async () => {
  const { ensureFreshMetaAdAccountToken } = await import('../services/metaTokenRefresh');
  await Promise.all([calls.meta(row('meta')), ensureFreshMetaAdAccountToken(row('meta'), 'owner')]);
  expect(axios.get).toHaveBeenCalledTimes(1);
  expect(updateAccountTokens).toHaveBeenCalledTimes(1);
});
// ENG-3414 review fixes: the dashboard's strict mode must not change what existing callers see or log.
describe('Meta refresh failure detail for existing callers', () => {
  const failing = () => (axios.get as jest.Mock).mockRejectedValue(Object.assign(new Error('Request failed'), { response: { data: { error: { message: 'graph-detail-xyz', type: 'OAuthException', code: 190 } } } }));
  test('a normal caller keeps the real Meta error in its result and in the log', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    failing();
    const { ensureFreshMetaAdAccountToken } = await import('../services/metaTokenRefresh');
    const result = await ensureFreshMetaAdAccountToken(row('meta'), 'owner');
    expect(result.error).toContain('code 190');
    expect(JSON.stringify(warn.mock.calls)).toContain('code 190');
  });
  test('a strict caller gets only the masked error and a masked log', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    failing();
    const { ensureFreshMetaAdAccountToken } = await import('../services/metaTokenRefresh');
    const result = await ensureFreshMetaAdAccountToken(row('meta'), 'owner', NOW, true);
    expect(result.error).toBe('reauthorization_required');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('graph-detail-xyz');
    expect(JSON.stringify(warn.mock.calls)).toContain('refresh_failed');
  });
  test.each([['strict starts first', true], ['normal starts first', false]])('one shared refresh, each caller sees its own form of the error: %s', async (_name, strictFirst) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    failing();
    const { ensureFreshMetaAdAccountToken } = await import('../services/metaTokenRefresh');
    const strict = () => ensureFreshMetaAdAccountToken(row('meta'), 'owner', NOW, true);
    const normal = () => ensureFreshMetaAdAccountToken(row('meta'), 'owner');
    const [a, b] = strictFirst ? await Promise.all([strict(), normal()]) : (await Promise.all([normal(), strict()])).reverse();
    expect(axios.get).toHaveBeenCalledTimes(1);
    expect(a.error).toBe('reauthorization_required');
    expect(b.error).toContain('code 190');
  });
});
