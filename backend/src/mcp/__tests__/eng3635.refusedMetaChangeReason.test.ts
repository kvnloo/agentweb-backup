/**
 * ENG-3635: a Meta change that Meta refuses leaves one failed-call row with a short code and Meta's HTTP status, never
 * Meta's text. The change runs through handleMetaToolkitCall and the real write tool; the Meta call and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import { describeMetaError, metaFailureReason } from '../../utils/metaErrorDetail';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';

const NOW = Date.parse('2026-12-24T00:00:00Z');
const accounts = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];

/** Previews and confirms a pause; Meta answers the confirm with `result`. */
async function pause(result: Record<string, unknown>) {
  const write = {
    assertReady: async () => undefined, listAccounts: async () => accounts,
    preview: async (_u: string, entity_type: string, action: string, account_id: string, campaign_id: string, _s: string, _a: string, params: any) => ({
      success: true, awaitingUserConfirmation: true, summary: 'Pause', metaWriteDispatch: { entity_type, action, account_id, campaign_id, params },
    }),
    dispatch: async () => ({ result: { success: false, ...result } }),
    readBack: async () => ({ id: '5', status: 'ACTIVE' }),
    assertCreativeOwned: async () => undefined, spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => NOW, consumedTokens: new Map(),
  } as unknown as MetaToolkitWriteDeps;
  const recordFailure = jest.fn().mockResolvedValue(true);
  const recordUsage = jest.fn();
  const reportBillableCall = jest.fn();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(), listAccounts: jest.fn().mockResolvedValue(accounts),
    execute: jest.fn(), executeWrite: (userId: string, args: any) => executeMetaToolkitWrite(userId, args, write), recordUsage, recordFailure, reportBillableCall,
    now: () => NOW, sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const args = { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: '5', params: { status: 'PAUSED' } };
  const call = (extra = {}) => handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName: 'meta_ads_write', args: { ...args, ...extra } }, deps) as Promise<any>;
  const preview = await call();
  expect(preview.status).toBe('PREVIEW');
  await new Promise((r) => setImmediate(r));
  [recordUsage, recordFailure, reportBillableCall].forEach((f) => f.mockClear());
  const answer = await call({ confirm: true, preview_token: preview.preview_token });
  await new Promise((r) => setImmediate(r));
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
  expect(recordFailure).toHaveBeenCalledTimes(1);
  const row = recordFailure.mock.calls[0][0];
  expect(JSON.stringify(row)).not.toContain('Summer');
  return { answer, row: [row.errorCode, row.httpStatus] };
}

/** The `error` line Emma's handler writes for a refused change. */
const line = (code: number) => describeMetaError({ structuredError: { code, error_subcode: 1885183, message: 'Summer sale is not allowed' } });

it.each([
  ['an invalid value', { error: line(100), code: 400 }, ['meta_100', 400]],
  ['a missing permission', { error: line(200), code: 403 }, ['auth', 403]],
  ['a rate limit', { error: line(80004), code: 400 }, ['rate_limit', 400]],
  ['a number that could be an id', { error: line(2446), code: 400 }, ['upstream_rejected', 400]],
  ['only a status', { error: 'Summer sale', code: 400 }, ['upstream_rejected', 400]],
  ['a stop by our own tracking check', { error: 'Summer sale', blocked: true, reason: 'tracking_preflight' }, ['tracking_preflight', undefined]],
  ['a problem Meta never saw', { error: 'Summer sale' }, [undefined, undefined]],
])('records %s', async (_label, result, expected) => {
  const { answer, row } = await pause(result);
  expect(row).toEqual(expected);
  expect(answer).toMatchObject({ status: 'FAILED', message: result.error });
});

it.each([
  ['an axios error', { response: { status: 400, data: { error: { code: 100, message: 'Summer sale' } } } }, { errorCode: 'meta_100', code: 400 }],
  ['a re-thrown Meta error', { metaError: { code: 190, message: 'Summer sale' }, status: 401 }, { errorCode: 'auth', code: 401 }],
  ['a re-thrown Meta error without a status', { metaError: { code: 100, message: 'Summer sale' } }, { errorCode: 'meta_100' }],
  ['an error that is not from Meta', new Error('Summer sale'), {}],
])('reads %s', (_label, error, expected) => {
  expect(metaFailureReason(error)).toEqual(expected);
});
