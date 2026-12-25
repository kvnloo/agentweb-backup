/**
 * ENG-3760: a confirm that is sent twice makes one change, one change record and one billed call, and the repeat gets the first
 * answer. Real gateway and tools; Meta, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import { executeMetaToolkitAudience } from '../metaToolkitAudiences';
import { handleMetaToolkitCall } from '../metaToolkitGateway';
import { executeMetaToolkitLifecycle } from '../metaToolkitLifecycle';
import { executeMetaToolkitWrite } from '../metaToolkitWrites';

const ACCOUNTS: any = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const recordUsage = jest.fn();
const recordWrite = jest.fn();
const recordFailure = jest.fn();
const bill = jest.fn();
const sent = jest.fn();
let sendAudience: () => Promise<any>;
let deps: any;

const call = (toolName: string, args: any) => handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args } as any, deps) as Promise<any>;
const settle = () => new Promise((resolve) => setImmediate(resolve));
const counts = () => ({ sent: sent.mock.calls.length, changes: recordWrite.mock.calls.length, usage: recordUsage.mock.calls.length, billed: bill.mock.calls.length, failed: recordFailure.mock.calls.length });
async function confirmer(toolName: string, args: any) {
  const { preview_token } = await call(toolName, args);
  await settle();
  [recordUsage, recordWrite, recordFailure, bill, sent].forEach((m) => m.mockClear());
  return async () => { const answer = await call(toolName, { ...args, confirm: true, preview_token }); await settle(); return answer; };
}

beforeEach(() => {
  [recordUsage, recordWrite, recordFailure].forEach((m) => m.mockReset().mockResolvedValue(true));
  bill.mockReset(); sent.mockReset();
  const shared = { assertReady: async () => undefined, listAccounts: async () => ACCOUNTS, secret: () => 's', now: () => Date.now(), shadowClassify: () => undefined };
  sendAudience = async () => ({ id: '600' });
  const writeDeps: any = {
    ...shared, consumedTokens: new Map(), assertCreativeOwned: async () => undefined, spendCeilingPolicy: () => null,
    previewMoney: async (_u: any, _a: any, params: any) => ({ params, currency: 'USD', confirmation: '' }),
    preview: async (_u: any, entity_type: any, action: any, account_id: any, campaign_id: any, _s: any, _d: any, params: any) => ({ success: true, awaitingUserConfirmation: true, summary: 'x', metaWriteDispatch: { entity_type, action, account_id, campaign_id, params } }),
    dispatch: async () => { sent(); return { result: { success: true } }; }, readBack: async () => ({ id: '999', status: 'PAUSED' }),
  };
  const lifecycleDeps: any = {
    ...shared, consumedTokens: new Map(), recentSpend: async () => 0,
    readNode: async (_u: any, _a: any, _e: any, id: string) => ({ id, name: 'C', status: 'PAUSED', effective_status: 'PAUSED' }),
    copy: async () => { sent(); return { copiedId: `100${sent.mock.calls.length}`, childIds: [] }; },
  };
  const audienceDeps: any = {
    ...shared, consumedTokens: new Map(), users: jest.fn(),
    graph: async (_u: any, _a: any, method: string) => { if (method === 'GET') return { id: '600', name: 'Visitors', account_id: '123' }; sent(); return sendAudience(); },
  };
  deps = {
    validateApiKey: async () => ({ userId: 'u1', keyId: 'k1', scopes: ['tools:read', 'tools:execute'] }), validateOAuthToken: jest.fn(), listAccounts: async () => ACCOUNTS, execute: jest.fn(),
    executeWrite: (u: string, a: any) => executeMetaToolkitWrite(u, a, writeDeps),
    executeLifecycle: (u: string, a: any) => executeMetaToolkitLifecycle(u, a, lifecycleDeps),
    executeAudience: (u: string, a: any) => executeMetaToolkitAudience(u, a, audienceDeps),
    recordUsage, recordFailure, recordWrite, reportBillableCall: bill, assertPublishAllowed: async () => undefined, unavailableToolMessage: () => null,
    now: () => Date.now(), sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  };
});

const AUDIENCE = { action: 'CREATE', source: { type: 'website', pixel_id: '55', retention_days: 30 }, params: { name: 'Visitors' } };
it.each([
  ['a pause', 'meta_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', campaign_id: '999', params: { status: 'PAUSED' } }, '999'],
  ['a copy', 'meta_ads_write', { action: 'COPY', entity_type: 'CAMPAIGN', campaign_id: '999' }, '1001'],
  ['a new audience', 'zoma_custom_audiences', AUDIENCE, '600'],
])('%s confirmed twice', async (_name, tool, args, id) => {
  const confirm = await confirmer(tool, args);
  const once = { sent: 1, changes: 1, usage: 1, billed: 1, failed: 0 };
  const first = await confirm();
  expect(first).toMatchObject({ verification: 'CONFIRMED', id });
  expect(counts()).toEqual(once);
  expect(await confirm()).toMatchObject({ verification: 'CONFIRMED', id, replayed: true });
  expect(counts()).toEqual(once);
});

it('a refused audience is not kept: the repeat asks for a new preview', async () => {
  sendAudience = async () => { throw Object.assign(new Error('Custom Audience Terms not accepted'), { metaError: { code: 200, error_subcode: 1870090 } }); };
  const confirm = await confirmer('zoma_custom_audiences', AUDIENCE);
  expect((await confirm()).status).toBe('TERMS_NOT_ACCEPTED');
  await expect(confirm()).rejects.toThrow('already used');
});
