/**
 * ENG-3664: a Google, YouTube, X or LinkedIn change that gets no definite answer stays UNCONFIRMED, and its write row says
 * why (a short code and the HTTP status), never the platform's text. Runs through handleMetaToolkitCall and the real write
 * tools; only HTTP, logins and stores are fake.
 */
process.env.ZOMA_X_ADS_ENABLED = 'true';
process.env.ZOMA_GOOGLE_ENABLED = 'true';
process.env.ZOMA_YOUTUBE_ADS_ENABLED = 'true';
process.env.ZOMA_LINKEDIN_ADS_ENABLED = 'true';
jest.mock('axios', () => Object.assign(jest.fn(), jest.requireActual('axios')));
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountConfig: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../../services/googleAdsService', () => ({
  googleAdsService: { getAccountCredentials: jest.fn().mockResolvedValue({ accessToken: 'a', loginCustomerId: '1' }), queryReporting: jest.fn(), batchMutate: jest.fn(), updateCampaign: jest.fn() },
}));
jest.mock('../zomaOnboarding', () => ({ ...jest.requireActual('../zomaOnboarding'), assertZomaWriteReady: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../utils/crypto', () => ({ ...jest.requireActual('../../utils/crypto'), decryptPassword: (password: string) => ({ password }) }));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getXAdsCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
}));

import axios from 'axios';
import { googleAdsService } from '../../services/googleAdsService';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const ACCOUNTS = [
  { platform: 'x_ads', account_id: 'x1', userId: 'u1', config: { ad_account_id: 'x1', access_token: 't', access_token_secret: 's', currency: 'USD' } },
  { platform: 'google_ads', account_id: '123', userId: 'u1', config: { customer_id: '123', access_token: 'a', refresh_token: 'r', currency: 'USD' } },
  { platform: 'linkedin_ads', account_id: '77', userId: 'u1', config: { account_type: 'ad_account', access_token: 'a', currency: 'USD', token_expires_at: Date.now() + 9e9 } },
];
const google = googleAdsService as unknown as Record<string, jest.Mock>;
const realFetch = global.fetch;
let live: string; // the campaign's status at the platform
beforeEach(() => { live = 'on'; });
afterEach(() => { global.fetch = realFetch; });

type Failure = { status?: number; code?: string } | null; // null: the change goes through
const thrown = (f: NonNullable<Failure>) => Object.assign(new Error(f.code ? 'Summer sale: timeout of 30000ms exceeded' : 'Summer sale'), f.code ? { code: f.code } : {}, f.status ? { response: { status: f.status, data: { message: 'Summer sale' } } } : {});

/** Each platform answers reads normally, and the change as `failure` says. */
const PLATFORMS: Record<string, { tool: string; args: Record<string, unknown>; answer: (failure: Failure) => void }> = {
  x_ads: {
    tool: 'x_ads_write', args: { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' },
    answer: (failure) => {
      global.fetch = jest.fn().mockImplementation(async (_url: string, init: any) => {
        if (init?.method === 'PUT') {
          if (failure && !failure.status) throw thrown(failure);
          if (failure) return new Response(JSON.stringify({ errors: [{ message: 'Summer sale' }] }), { status: failure.status });
          live = 'paused';
        }
        return new Response(JSON.stringify({ data: { id: 'c1', name: 'Summer sale', entity_status: live === 'on' ? 'ACTIVE' : 'PAUSED' } }), { status: 200 });
      }) as any;
    },
  },
  linkedin_ads: {
    tool: 'linkedin_ads_write', args: { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '5' },
    answer: (failure) => {
      (axios as unknown as jest.Mock).mockImplementation(async (config: any) => {
        if (String(config.method).toUpperCase() !== 'GET') {
          if (failure) throw thrown(failure);
          live = 'paused';
        }
        return { status: 200, headers: {}, data: { id: 5, name: 'Summer sale', status: live === 'on' ? 'ACTIVE' : 'PAUSED' } };
      });
    },
  },
  youtube: {
    tool: 'youtube_ads_write', args: { customer_id: '123', entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: 'customers/123/campaigns/5', status: 'PAUSED' },
    answer: (failure) => {
      google.queryReporting.mockImplementation(async () => [{ campaign: { id: '5', resourceName: 'customers/123/campaigns/5', name: 'Summer sale', status: live === 'on' ? 'ENABLED' : 'PAUSED', advertisingChannelType: 'DEMAND_GEN' } }]);
      google.batchMutate.mockImplementation(async () => { if (failure) throw thrown(failure); live = 'paused'; return true; });
    },
  },
  google_ads: {
    tool: 'google_ads_write', args: { customer_id: '123', entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: 'customers/123/campaigns/5', status: 'PAUSED' },
    answer: (failure) => {
      google.queryReporting.mockImplementation(async () => [{ campaign: { id: '5', resourceName: 'customers/123/campaigns/5', name: 'Summer sale', status: live === 'on' ? 'ENABLED' : 'PAUSED', advertisingChannelType: 'SEARCH' } }]);
      google.updateCampaign.mockImplementation(async () => { if (failure) throw thrown(failure); live = 'paused'; return true; });
    },
  },
};

async function change(platform: string, failure: Failure) {
  const { tool, args, answer } = PLATFORMS[platform];
  answer(failure);
  const recordWrite = jest.fn().mockResolvedValue(true);
  const recordFailure = jest.fn().mockResolvedValue(true);
  const reportBillableCall = jest.fn().mockResolvedValue(undefined);
  const validateApiKey = jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' });
  const deps = {
    validateApiKey, validateOAuthToken: jest.fn(), listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: jest.fn(),
    recordUsage: jest.fn().mockResolvedValue(true), recordWrite, recordFailure, reportBillableCall,
    now: () => Date.now(), sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const call = (extra = {}) => handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName: tool, args: { ...args, ...extra } }, deps) as Promise<any>;
  const { preview_token } = await call();
  await new Promise((r) => setImmediate(r));
  reportBillableCall.mockClear();
  const answered = await call({ confirm: true, preview_token });
  await new Promise((r) => setImmediate(r));
  // As before: metered once, one write row, no failed-call row.
  expect(reportBillableCall).toHaveBeenCalledTimes(1);
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordWrite).toHaveBeenCalledTimes(1);
  const row = recordWrite.mock.calls[0][0];
  expect(JSON.stringify(row)).not.toContain('Summer');
  return { answered, row };
}

it.each([
  ['x_ads', { code: 'ECONNRESET' }, 'no_response', undefined],
  ['x_ads', { status: 503 }, undefined, 503],
  ['linkedin_ads', { code: 'ECONNRESET' }, 'outcome_unknown', undefined],
  ['linkedin_ads', { status: 503 }, 'outcome_unknown', 503],
  ['youtube', { code: 'ETIMEDOUT' }, 'ETIMEDOUT', undefined],
  ['youtube', { status: 503 }, undefined, 503],
  ['google_ads', { code: 'ETIMEDOUT' }, 'ETIMEDOUT', undefined],
  ['google_ads', { status: 503 }, undefined, 503],
] as Array<[string, Failure, string | undefined, number | undefined]>)('%s: the write row says why a change is UNCONFIRMED (%j)', async (platform, failure, errorCode, httpStatus) => {
  const { answered, row } = await change(platform, failure);
  expect(answered).toMatchObject({ success: false, verification: 'UNCONFIRMED', message: expect.stringContaining('definite answer') });
  expect([row.verification, row.errorCode, row.httpStatus]).toEqual(['UNCONFIRMED', errorCode, httpStatus]);
});

it.each(Object.keys(PLATFORMS))('%s: a confirmed change has no reason', async (platform) => {
  const { answered, row } = await change(platform, null);
  expect(answered.verification).toBe('CONFIRMED');
  expect(row).not.toHaveProperty('errorCode');
  expect(row).not.toHaveProperty('httpStatus');
});
