/**
 * ENG-3527: a usage row that cannot be saved never hides the result of a call. The ad platform has already
 * applied the change by then, so an error would invite a retry and a duplicate. Everything runs through
 * handleMetaToolkitCall; only the platform executors and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../../services/googleAdsService', () => ({ googleAdsService: {} }));
jest.mock('../../emma/impl/adsCrmApis', () => ({}));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getXAdsCredentials: jest.fn().mockResolvedValue({ consumerKey: 'ck', consumerSecret: 'cs' }),
}));
const mockWrite = jest.fn();
jest.mock('../googleToolkitWrites', () => ({ ...jest.requireActual('../googleToolkitWrites'), executeGoogleToolkitWrite: () => mockWrite() }));
jest.mock('../youtubeAdsToolkitWrites', () => ({ ...jest.requireActual('../youtubeAdsToolkitWrites'), executeYouTubeAdsWrite: () => mockWrite() }));
jest.mock('../xAdsToolkitWrites', () => ({ ...jest.requireActual('../xAdsToolkitWrites'), executeXAdsWrite: () => mockWrite() }));
jest.mock('../linkedInAdsToolkitWrites', () => ({ ...jest.requireActual('../linkedInAdsToolkitWrites'), executeLinkedInAdsWrite: () => mockWrite() }));

import { encryptPassword } from '../../utils/crypto';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';

const NOW = Date.parse('2026-12-22T00:00:00Z');
const CID = '1234567890';
const NOTE = 'failed: this write executed but was not recorded in usage';
const FLAGS = { ZOMA_GOOGLE_ENABLED: 'true', ZOMA_YOUTUBE_ADS_ENABLED: 'true', ZOMA_X_ADS_ENABLED: 'true', ZOMA_LINKEDIN_ADS_ENABLED: 'true' };
const envBefore = { ...process.env };
let logged: jest.SpyInstance;

beforeEach(() => {
  Object.assign(process.env, FLAGS);
  mockWrite.mockReset().mockImplementation(async () => ({ success: true, verification: 'CONFIRMED', id: '900' }));
  logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  process.env = { ...envBefore };
  logged.mockRestore();
});

const accounts = () => [
  { platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't' } },
  { platform: 'google_ads', account_id: CID, config: { customer_id: CID, login_customer_id: CID, refresh_token: 'r', access_token: 'a', currency: 'USD' } },
  { platform: 'x_ads', account_id: 'abc123', config: { account_type: 'x_ads', ad_account_id: 'abc123', currency: 'USD', token_expires_at: 0, access_token: encryptPassword('t', 'u1'), access_token_secret: encryptPassword('s', 'u1') } },
  { platform: 'linkedin_ads', account_id: '5001', config: { account_type: 'ad_account', currency: 'USD', status: 'ACTIVE', access_token: 'l', token_expires_at: NOW + 40 * 86_400_000, scopes: ['r_ads', 'rw_ads'] } },
];

function gateway(over: Partial<Record<keyof MetaToolkitGatewayDeps, unknown>> = {}) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
    validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(accounts()),
    execute: jest.fn().mockResolvedValue({ success: true, data: [{ id: '1' }] }),
    executeWrite: () => mockWrite(),
    executeCreative: () => mockWrite(),
    runBoostTool: () => mockWrite(),
    recordUsage: jest.fn().mockRejectedValue(new Error('usage store down')),
    recordWrite: jest.fn().mockResolvedValue(true),
    recordFailure: jest.fn().mockResolvedValue(true),
    reportBillableCall: jest.fn().mockResolvedValue(true),
    assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
    enrollReportSchedule: jest.fn().mockResolvedValue(null),
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    ...over,
  };
  const call = (toolName: string, args: any): Promise<any> =>
    handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args }, raw as unknown as MetaToolkitGatewayDeps);
  return { raw, call };
}

const WRITES: Array<[string, string, any]> = [
  ['Meta', 'meta_ads_write', { entity_type: 'CAMPAIGN', action: 'CREATE', params: { name: 'x' } }],
  ['Meta boost', 'ads_boost_ig_post', { ig_media_id: '9001' }],
  ['Google Ads', 'google_ads_write', { entity_type: 'CAMPAIGN', action: 'UPDATE', resource_name: `customers/${CID}/campaigns/1`, status: 'PAUSED' }],
  ['YouTube Ads', 'youtube_ads_write', { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_resource_name: `customers/${CID}/campaigns/1`, status: 'PAUSED' }],
  ['X Ads', 'x_ads_write', { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' }],
  ['LinkedIn Ads', 'linkedin_ads_write', { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: '1' }],
];

describe('the usage row cannot be saved', () => {
  it.each(WRITES)('%s: the confirmed change comes back, marked as not recorded, and is sent once', async (_label, tool, args) => {
    const { raw, call } = gateway();
    await expect(call(tool, args)).resolves.toMatchObject({ success: true, verification: 'CONFIRMED', id: '900', metering: NOTE });
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect(raw.recordUsage).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith('[meta-toolkit] usage metering failed:', 'usage store down');
  });

  it('a bulk create marks each creative that reached Meta, not the refused one', async () => {
    mockWrite.mockResolvedValue({ success: true, results: [{ index: 0, verification: 'CONFIRMED' }, { index: 1, success: false, status: 'REFUSED' }] });
    const result = await gateway().call('meta_ads_write', { entity_type: 'AD_CREATIVE', action: 'BULK_CREATE', params: {} });
    expect(result.results).toEqual([{ index: 0, verification: 'CONFIRMED', metering: NOTE }, { index: 1, success: false, status: 'REFUSED' }]);
  });

  it('a read and a preview still answer, without the note', async () => {
    const { call } = gateway();
    await expect(call('meta_ads_read', { entity_type: 'CAMPAIGN', action: 'LIST' })).resolves.toEqual({ success: true, data: [{ id: '1' }] });
    mockWrite.mockResolvedValue({ success: false, status: 'PREVIEW', preview_token: 'v1.x' });
    await expect(call('google_ads_write', WRITES[2][2])).resolves.toEqual({ success: false, status: 'PREVIEW', preview_token: 'v1.x' });
  });
});

describe('the usage row is saved', () => {
  it.each(WRITES)('%s: one usage row and no note', async (_label, tool, args) => {
    const { raw, call } = gateway({ recordUsage: jest.fn().mockResolvedValue(true) });
    expect(await call(tool, args)).not.toHaveProperty('metering');
    expect(raw.recordUsage).toHaveBeenCalledTimes(1);
  });

  it.each(WRITES.filter(([, tool]) => tool !== 'ads_boost_ig_post'))('%s: a refused change leaves no usage row and is not billed', async (_label, tool, args) => {
    mockWrite.mockResolvedValue({ success: false, status: 'FAILED', message: 'refused' });
    const { raw, call } = gateway({ recordUsage: jest.fn().mockResolvedValue(true) });
    await expect(call(tool, args)).resolves.toMatchObject({ status: 'FAILED' });
    expect(raw.recordUsage).not.toHaveBeenCalled();
    expect(raw.reportBillableCall).not.toHaveBeenCalled();
    expect(raw.recordFailure).toHaveBeenCalledTimes(1);
  });
});
