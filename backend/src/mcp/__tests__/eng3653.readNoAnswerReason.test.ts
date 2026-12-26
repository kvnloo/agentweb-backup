/**
 * ENG-3653: a Meta ads read whose handler returns a failed result still records that Meta never answered.
 * Runs through handleMetaToolkitCall, the registry and the real handlers; only the network, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import axios from 'axios';
import { agentModeService } from '../../services/agentModeService';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read'] } }];
const SDK_TEXT = 'The request was made but no response was received';
const INSIGHTS = { object_type: 'account', fields: ['spend'], date_preset: 'last_7d' };
const realAdapter = axios.defaults.adapter;
let credentials: jest.SpyInstance;
beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  credentials = jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
});
afterEach(() => { axios.defaults.adapter = realAdapter; jest.restoreAllMocks(); });

async function call(toolName: string, args: Record<string, unknown>, execute: unknown = executeMetaToolkitCall) {
  const recordFailure = jest.fn().mockResolvedValue(true);
  const recordUsage = jest.fn();
  const reportBillableCall = jest.fn();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), listAccounts: jest.fn().mockResolvedValue(ACCOUNTS),
    execute, recordUsage, recordFailure, reportBillableCall, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const answer: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args }, deps);
  await new Promise((r) => setImmediate(r));
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
  expect(recordFailure).toHaveBeenCalledTimes(1);
  const [row] = recordFailure.mock.calls[0];
  return { answer, reason: [row.errorCode, row.httpStatus] };
}
const failed = (result: Record<string, unknown>) => call('meta_ads_read', { action: 'LIST', entity_type: 'CAMPAIGN' }, jest.fn().mockResolvedValue({ success: false, ...result }));

it.each(['CAMPAIGN', 'AD_SET', 'AD', 'PAGE'])('LIST %s: no answer inside Meta\'s SDK is recorded as no_response', async (entity_type) => {
  axios.defaults.adapter = (async (config: any) => { throw Object.assign(new Error('socket hang up'), { config, request: {}, code: 'ECONNRESET', isAxiosError: true }); }) as any;
  const { answer, reason } = await call('meta_ads_read', { action: 'LIST', entity_type });
  expect(reason).toEqual(['no_response', undefined]);
  expect(answer).toMatchObject({ success: false, error: SDK_TEXT });
});

it.each([['ECONNRESET', 'network_error'], ['ECONNABORTED', 'timeout']])('insights: %s is recorded as %s, with the same message', async (code, expected) => {
  axios.defaults.adapter = (async (config: any) => { throw Object.assign(new Error('no answer'), { config, code, isAxiosError: true }); }) as any;
  const { answer, reason } = await call('call_meta_ads_insights_api', INSIGHTS);
  expect(reason).toEqual([expected, undefined]);
  expect(answer).toMatchObject({ success: false, error: 'no answer' });
});

it('insights: a timeout of our own database is not recorded as Meta not answering', async () => {
  credentials.mockRejectedValue(Object.assign(new Error('Connection timed out after 1000ms'), { code: 'TimeoutError' }));
  expect((await call('call_meta_ads_insights_api', INSIGHTS)).reason).toEqual([undefined, undefined]);
});

it.each([
  [{ error: 'timeout of 30000ms exceeded' }, 'timeout'],
  [{ error: 'fetch failed', errorType: 'api' }, 'network_error'],
  [{ error: SDK_TEXT, errorClass: 'upstream_rejected' }, 'no_response'],
  [{ error: 'Connection timed out after 1000ms' }, undefined],
  [{ error: 'Unsupported field', errorClass: 'upstream_rejected', code: 400 }, 'upstream_rejected'],
  [{ error: SDK_TEXT, errorClass: 'upstream_5xx', code: 503 }, 'upstream_5xx'],
])('a failed result %j is recorded as %s', async (result, expected) => {
  expect((await failed(result)).reason[0]).toBe(expected);
});
