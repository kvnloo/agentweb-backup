/**
 * ENG-3645: a Meta change that gets no definite answer stays UNCONFIRMED, and its write row says why (a short code and
 * Meta's HTTP status), never Meta's text. Runs through handleMetaToolkitCall and the real write tool; Meta is fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import { recordMcpWriteExecuted } from '../../services/mcpUsageEventsService';
import { unansweredChangeReason } from '../../utils/metaErrorDetail';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';

const NOW = Date.parse('2026-12-24T00:00:00Z');
const accounts = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];

/** Previews and confirms a pause; `dispatch` is Meta's side of the confirm. */
async function pause(dispatch: () => Promise<any>) {
  const write = {
    assertReady: async () => undefined, listAccounts: async () => accounts,
    preview: async (_u: string, entity_type: string, action: string, account_id: string, campaign_id: string, _s: string, _a: string, params: any) => ({
      success: true, awaitingUserConfirmation: true, summary: 'Pause', metaWriteDispatch: { entity_type, action, account_id, campaign_id, params },
    }),
    dispatch, readBack: async () => ({ id: '5', status: 'PAUSED' }),
    assertCreativeOwned: async () => undefined, spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => NOW, consumedTokens: new Map(),
  } as unknown as MetaToolkitWriteDeps;
  const recordWrite = jest.fn().mockResolvedValue(true);
  const recordFailure = jest.fn().mockResolvedValue(true);
  const reportBillableCall = jest.fn().mockResolvedValue(undefined);
  const validateApiKey = jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' });
  const deps = {
    validateApiKey, validateOAuthToken: jest.fn(), listAccounts: jest.fn().mockResolvedValue(accounts),
    execute: jest.fn(), executeWrite: (userId: string, args: any) => executeMetaToolkitWrite(userId, args, write),
    recordUsage: jest.fn().mockResolvedValue(true), recordWrite, recordFailure, reportBillableCall,
    now: () => NOW, sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  const args = { entity_type: 'CAMPAIGN', action: 'UPDATE', campaign_id: '5', params: { status: 'PAUSED' } };
  const call = (extra = {}) => handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName: 'meta_ads_write', args: { ...args, ...extra } }, deps) as Promise<any>;
  const { preview_token } = await call();
  await new Promise((r) => setImmediate(r));
  reportBillableCall.mockClear();
  const answer = await call({ confirm: true, preview_token });
  await new Promise((r) => setImmediate(r));
  // As before: metered once, one write row, no failed-call row.
  expect(reportBillableCall).toHaveBeenCalledTimes(1);
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordWrite).toHaveBeenCalledTimes(1);
  const row = recordWrite.mock.calls[0][0];
  expect(JSON.stringify(row)).not.toContain('Summer');
  return { answer, row };
}

const failed = (result: Record<string, unknown>) => async () => ({ result: { success: false, ...result } });

it.each([
  ['a thrown timeout', async () => { throw Object.assign(new Error('Summer sale'), { code: 'ECONNABORTED' }); }, 'timeout', undefined],
  ['a timeout that Emma only has as text', failed({ error: 'Summer sale: timeout of 30000ms exceeded' }), 'timeout', undefined],
  ['a dropped connection that Emma only has as text', failed({ error: 'Summer sale: socket hang up' }), 'network_error', undefined],
  ["an SDK call without an answer, which doesn't say how it ended", failed({ error: 'Summer sale: The request was made but no response was received' }), 'no_response', undefined],
  ['an HTTP 408 from Meta', failed({ error: 'Summer sale', code: 408 }), 'timeout', 408],
  ['a server error from Meta', failed({ error: 'Summer sale', code: 500 }), 'upstream_5xx', 500],
  ['our own database timing out', async () => { throw Object.assign(new Error('Summer sale: Connection timed out after 120000ms'), { code: 'TimeoutError', name: 'TimeoutError' }); }, undefined, undefined],
  ['an error without a known cause', async () => { throw new Error('Summer sale'); }, undefined, undefined],
])('records why a change is UNCONFIRMED: %s', async (_label, dispatch, errorCode, httpStatus) => {
  const { answer, row } = await pause(dispatch as () => Promise<any>);
  expect(answer).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  expect(answer.message).toMatch(/^UNCONFIRMED: the UPDATE CAMPAIGN request failed without a definite answer from Meta \(Summer sale/);
  expect([row.verification, row.errorCode, row.httpStatus]).toEqual(['UNCONFIRMED', errorCode, httpStatus]);
});

it('records no reason for a confirmed change', async () => {
  const { answer, row } = await pause(async () => ({ result: { success: true } }));
  expect(answer.verification).toBe('CONFIRMED');
  expect([row.errorCode, row.httpStatus]).toEqual([undefined, undefined]);
});

it('saves the reason on the write row', async () => {
  const put = jest.fn();
  await recordMcpWriteExecuted({ userId: 'u1', toolName: 'meta_ads_write', entityType: 'CAMPAIGN', action: 'UPDATE', verification: 'UNCONFIRMED', errorCode: 'upstream_5xx', httpStatus: 500 }, { put } as any);
  expect(put.mock.calls[0][0].dimensions).toMatchObject({ verification: 'UNCONFIRMED', errorCode: 'upstream_5xx', httpStatus: 500 });
});

it.each([
  ['a Graph helper error without an answer', { noAnswer: 'network_error', outcomeUnknown: true }, { errorCode: 'network_error' }],
  ['a Graph helper error with a 503', { status: 503, outcomeUnknown: true }, { errorCode: 'upstream_5xx', code: 503 }],
])('reads %s', (_label, error, expected) => {
  expect(unansweredChangeReason(error)).toEqual(expected);
});
