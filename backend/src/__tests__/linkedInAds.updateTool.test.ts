/**
 * LinkedIn replaces a whole run schedule on update. Changing one half through the tool must keep the
 * other: a new start alone would otherwise drop the end date and let the ads run on. Stubbed HTTP only.
 */
const mockAxiosFn = jest.fn();
jest.mock('axios', () => {
  const fn = (...args: any[]) => mockAxiosFn(...args);
  (fn as any).post = jest.fn();
  (fn as any).get = jest.fn();
  (fn as any).create = jest.fn().mockReturnValue(fn);
  (fn as any).interceptors = { request: { use: jest.fn() }, response: { use: jest.fn() } };
  (fn as any).isAxiosError = () => false;
  return { __esModule: true, default: fn };
});
jest.mock('../mcp/client/mcpClientService', () => ({
  McpClientService: jest.fn().mockImplementation(() => ({ isReady: jest.fn().mockReturnValue(true) })),
}));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../config/integrations', () => ({
  INTEGRATION_CONFIG: {
    linkedinAds: { apiVersion: '202603', tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken' },
  },
  getLinkedInAdsConfig: jest.fn().mockResolvedValue({ clientId: 'c', clientSecret: 's', tokenUrl: 'u' }),
}));
jest.mock('../services/connectedAccountsDb', () => ({
  updateAccountTokens: jest.fn(),
  getAccountsWithOwnerIncludingOrgShared: jest.fn(async (userId: string) => [{
    userId,
    platform: 'linkedin_ads',
    account_id: '556450004',
    config: { account_type: 'ad_account', access_token: 'tok', token_expires_at: Date.now() + 3_600_000 },
  }]),
}));

import { AgentModeService } from '../services/agentModeService';

let stored: Record<string, any>;
/** An epoch-millisecond time, offset from a fixed moment. */
const at = (offset: number) => 1_800_000_000_000 + offset;
const methods = () => mockAxiosFn.mock.calls.map((c) => c[0].method);
const posted = () => mockAxiosFn.mock.calls.map((c) => c[0]).find((c) => c.method === 'POST')?.data.patch.$set;

beforeEach(() => {
  stored = { runSchedule: { start: at(1000), end: at(5000) } };
  mockAxiosFn.mockReset();
  mockAxiosFn.mockImplementation(async (config: any) => {
    if (config.method === 'POST') {
      stored = { ...stored, ...config.data.patch.$set };
      return { data: '', headers: {}, status: 204 };
    }
    return { data: stored, headers: {}, status: 200 };
  });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

const call = (entity: 'CAMPAIGN_GROUP' | 'CAMPAIGN' | 'CREATIVE', params: any): Promise<any> =>
  new AgentModeService().callLinkedInMarketingApi('user-1', entity, 'UPDATE', '556450004', params);

const ENTITIES = [['CAMPAIGN_GROUP', 'campaign_group_id'], ['CAMPAIGN', 'campaign_id']] as const;

describe.each(ENTITIES)('%s UPDATE keeps the half of the run schedule that is not changing', (entity, idKey) => {
  it('a new start keeps the end', async () => {
    const res = await call(entity, { [idKey]: '7', runSchedule: { start: at(2000) } });
    expect(posted()).toEqual({ runSchedule: { start: at(2000), end: at(5000) } });
    expect(res.success).not.toBe(false);
  });

  it('a new end keeps the start', async () => {
    const res = await call(entity, { [idKey]: '7', run_schedule_end: at(9000) });
    expect(posted()).toEqual({ runSchedule: { start: at(1000), end: at(9000) } });
    expect(res.success).not.toBe(false);
  });

  it('both halves given are sent without reading first', async () => {
    await call(entity, { [idKey]: '7', runSchedule: { start: at(2000), end: at(3000) } });
    expect(methods()[0]).toBe('POST');
  });

  it('a start after the stored end sends nothing', async () => {
    const res = await call(entity, { [idKey]: '7', run_schedule_start: at(6000) });
    expect(res).toMatchObject({ success: false, errorType: 'invalid_update' });
    expect(methods()).toEqual(['GET']);
  });

  it('a time in epoch seconds is refused for its units, not for its order', async () => {
    const res = await call(entity, { [idKey]: '7', run_schedule_end: 1_900_000_000 });
    expect(res).toMatchObject({ success: false, errorType: 'invalid_update', refusedBeforeWrite: true });
    expect(res.error).toContain('epoch milliseconds');
    expect(posted()).toBeUndefined();
  });

  it('a start repeated in a second, oddly written spelling still keeps the end', async () => {
    await call(entity, { [idKey]: '7', runSchedule: { start: at(2000) }, run_schedule_start: ` ${at(2000)}.0` });
    expect(posted()).toEqual({ runSchedule: { start: at(2000), end: at(5000) } });
  });

  it('an answer with no schedule in it sends nothing', async () => {
    stored = {};
    await expect(call(entity, { [idKey]: '7', run_schedule_start: at(2000) })).rejects.toThrow('Nothing was sent');
    expect(methods()).toEqual(['GET']);
  });

  it('a null half is refused as a null, without reading', async () => {
    const res = await call(entity, { [idKey]: '7', runSchedule: { start: at(6000), end: null } });
    expect(res.error).toContain('null cannot remove');
    expect(mockAxiosFn).not.toHaveBeenCalled();
  });

  it('the account already being written to may be repeated inside params; another may not', async () => {
    await call(entity, { [idKey]: '7', account_id: 'urn:li:sponsoredAccount:556450004', name: 'n' });
    expect(posted()).toEqual({ name: 'n' });
    mockAxiosFn.mockClear();
    const res = await call(entity, { [idKey]: '7', account_id: '999', name: 'n' });
    expect(res).toMatchObject({ success: false, errorType: 'invalid_update', fields: ['account_id'] });
    expect(mockAxiosFn).not.toHaveBeenCalled();
  });

  it('a schedule that cannot be read sends nothing', async () => {
    mockAxiosFn.mockRejectedValue(new Error('LinkedIn is down'));
    await expect(call(entity, { [idKey]: '7', run_schedule_start: at(2000) })).rejects.toThrow('Nothing was sent');
    expect(methods()).toEqual(['GET']);
  });
});

describe('CREATIVE UPDATE', () => {
  it('refuses anything besides the status, which would otherwise be dropped', async () => {
    const res = await call('CREATIVE', { creative_id: '1', status: 'PAUSED', headline: 'new' });
    expect(res).toMatchObject({ success: false, refusedBeforeWrite: true, errorType: 'invalid_update', fields: ['headline'] });
    // `blocked` is what the portal shows as a refused launch.
    expect(res.blocked).toBeUndefined();
    expect(mockAxiosFn).not.toHaveBeenCalled();
  });
});
