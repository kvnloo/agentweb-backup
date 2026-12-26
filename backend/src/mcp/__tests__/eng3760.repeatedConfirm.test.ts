/**
 * ENG-3760: a confirm that is sent twice makes one change, one change record and one billed call, and the repeat gets the first
 * answer. Real gateway and tools; Meta, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import { executeMetaToolkitAudience } from '../metaToolkitAudiences';
import { executeMetaToolkitCreative } from '../metaToolkitCreatives';
import { handleMetaToolkitCall } from '../metaToolkitGateway';
import { executeMetaToolkitLifecycle } from '../metaToolkitLifecycle';
import { runMetaExperimentWriteTool } from '../metaToolkitExperimentWrites';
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
    readNode: async (_u: any, _a: any, _e: any, id: string) => ({ id, name: 'C', status: status[id] ?? 'PAUSED' }),
    archive: async (_u: any, _a: any, _e: any, id: string) => { sent(); status[id] = 'ARCHIVED'; },
    remove: async (_u: any, _a: any, _e: any, id: string) => { sent(); status[id] = 'DELETED'; },
    copy: async () => { sent(); return { copiedId: `100${sent.mock.calls.length}`, childIds: [] }; },
  };
  // Meta lists a new study at once, so its campaigns count as taken when the confirm is repeated.
  const studies: any[] = [];
  const experimentDeps: any = {
    ...shared, consumedTokens: new Map(), tokenOutcomes: new Map(),
    graph: async (_u: any, _a: any, method: string, path: string, params: any) => {
      if (method === 'GET') return path === 'act_123/ad_studies' ? { data: studies } : studies.find((s) => s.id === path) ?? { id: path, account_id: '123' };
      sent();
      const cells = JSON.parse(params.cells).map((c: any) => ({ ...c, campaigns: { data: c.campaigns.map((id: string) => ({ id })) } }));
      const at = (seconds: string) => new Date(Number(seconds) * 1000).toISOString();
      studies.push({ id: '77', name: params.name, type: params.type, start_time: at(params.start_time), end_time: at(params.end_time), cells: { data: cells } });
      return { id: '77' };
    },
  };
  const audienceDeps: any = {
    ...shared, consumedTokens: new Map(), users: jest.fn(),
    graph: async (_u: any, _a: any, method: string) => { if (method === 'GET') return { id: '600', name: 'Visitors', account_id: '123' }; sent(); return sendAudience(); },
  };
  const status: Record<string, string> = {};
  deps = {
    validateApiKey: async () => ({ userId: 'u1', keyId: 'k1', scopes: ['tools:read', 'tools:execute'] }), validateOAuthToken: jest.fn(), listAccounts: async () => ACCOUNTS, execute: jest.fn(),
    executeWrite: (u: string, a: any) => executeMetaToolkitWrite(u, a, writeDeps),
    executeLifecycle: (u: string, a: any) => executeMetaToolkitLifecycle(u, a, lifecycleDeps),
    runExperimentWriteTool: (name: any, u: string, account: string, a: any) => runMetaExperimentWriteTool(name, u, account, a, experimentDeps),
    executeAudience: (u: string, a: any) => executeMetaToolkitAudience(u, a, audienceDeps),
    recordUsage, recordFailure, recordWrite, reportBillableCall: bill, assertPublishAllowed: async () => undefined, unavailableToolMessage: () => null,
    now: () => Date.now(), sleep: async () => undefined, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  };
});

const AUDIENCE = { action: 'CREATE', source: { type: 'website', pixel_id: '55', retention_days: 30 }, params: { name: 'Visitors' } };
const AB_TEST = {
  name: 'Copy test', end_time: Math.floor(Date.now() / 1000) + 10 * 86400,
  cells: [{ name: 'A', treatment_percentage: 50, campaign_ids: ['11'] }, { name: 'B', treatment_percentage: 50, campaign_ids: ['22'] }],
};
it.each([
  ['a pause', 'meta_ads_write', { action: 'UPDATE', entity_type: 'CAMPAIGN', campaign_id: '999', params: { status: 'PAUSED' } }, '999'],
  ['a copy', 'meta_ads_write', { action: 'COPY', entity_type: 'CAMPAIGN', campaign_id: '999' }, '1001'],
  ['an archive', 'meta_ads_delete', { action: 'ARCHIVE', entity_type: 'CAMPAIGN', campaign_id: '999' }, '999'],
  ['a delete', 'meta_ads_delete', { action: 'DELETE', entity_type: 'CAMPAIGN', campaign_id: '999' }, '999'],
  ['a new audience', 'zoma_custom_audiences', AUDIENCE, '600'],
  ['a new A/B test', 'ads_experiment_abtest_create_test', AB_TEST, '77'],
])('%s confirmed twice', async (_name, tool, args, id) => {
  const confirm = await confirmer(tool, args);
  const once = { sent: 1, changes: 1, usage: 1, billed: 1, failed: 0 };
  const first = await confirm();
  expect(first).toMatchObject({ verification: 'CONFIRMED', id });
  expect(counts()).toEqual(once);
  expect(await confirm()).toMatchObject({ verification: 'CONFIRMED', id, replayed: true, note: expect.stringContaining('the current state was not read') });
  expect(counts()).toEqual(once);
});

it('a refused audience is not kept: the repeat asks for a new preview', async () => {
  sendAudience = async () => { throw Object.assign(new Error('Custom Audience Terms not accepted'), { metaError: { code: 200, error_subcode: 1870090 } }); };
  const confirm = await confirmer('zoma_custom_audiences', AUDIENCE);
  expect((await confirm()).status).toBe('TERMS_NOT_ACCEPTED');
  await expect(confirm()).rejects.toThrow('already used');
});

it('the stored answer is only for the same login repeating the same call', async () => {
  const args = { action: 'ARCHIVE', entity_type: 'CAMPAIGN', campaign_id: '999' };
  const { preview_token } = await call('meta_ads_delete', args);
  const confirm = { ...args, confirm: true, preview_token };
  expect(await call('meta_ads_delete', confirm)).toMatchObject({ verification: 'CONFIRMED' });
  const other = await call('meta_ads_delete', { ...confirm, campaign_id: '888' });
  expect(other).toMatchObject({ status: 'PREVIEW_MISMATCH' });
  deps.validateApiKey = async () => ({ userId: 'u2', keyId: 'k2', scopes: ['tools:read', 'tools:execute'] });
  expect((await call('meta_ads_delete', confirm)).replayed).toBeUndefined();
  expect(sent).toHaveBeenCalledTimes(1);
});

describe('a call that ignores its preview_token', () => {
  const CHECK = { action: 'UPLOAD_VIDEO', entity_type: 'AD_CREATIVE', params: { video_id: '55' }, confirm: true };
  const ARCHIVE = { action: 'ARCHIVE', entity_type: 'CAMPAIGN', campaign_id: '999' };
  let video: string;
  beforeEach(() => {
    video = 'processing';
    const creativeDeps: any = { assertReady: async () => undefined, listAccounts: async () => ACCOUNTS, bucket: () => 'b', videoStatus: async () => ({ status: video, thumbnail_url: 'https://t/x.jpg' }), sleep: async () => undefined, now: () => Date.now(), videoWaitMs: 0 };
    deps.executeCreative = (u: string, a: any) => executeMetaToolkitCreative(u, a, creativeDeps);
  });

  it.each([['an unused token', false], ['the token of a finished change', true]])('a video check with %s looks again each time', async (_name, used) => {
    const { preview_token } = await call('meta_ads_delete', ARCHIVE);
    if (used) await call('meta_ads_delete', { ...ARCHIVE, confirm: true, preview_token });
    expect((await call('meta_ads_write', { ...CHECK, preview_token })).video_status).toBe('processing');
    video = 'ready';
    const second = await call('meta_ads_write', { ...CHECK, preview_token });
    expect(second.video_status).toBe('ready');
    expect(second.replayed).toBeUndefined();
  });

  it('a made-up token stores nothing and leaves the stored answers of other logins', async () => {
    const confirm = await confirmer('meta_ads_delete', ARCHIVE);
    await confirm();
    const { validateApiKey } = deps;
    deps.validateApiKey = async () => ({ userId: 'u2', keyId: 'k2', scopes: ['tools:read', 'tools:execute'] });
    await call('meta_ads_write', { ...CHECK, preview_token: 'v1.99999999999999.x' });
    deps.validateApiKey = validateApiKey;
    await settle();
    bill.mockClear();
    expect((await confirm()).replayed).toBe(true);
    expect(bill).not.toHaveBeenCalled();
    expect(deps.confirmedChanges.size).toBe(1);
  });
});
