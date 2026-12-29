/**
 * ENG-3674: a Meta call that ends in the rate limit is not billed, also when the handler went on and returned an ordinary
 * preview or report. A change that Meta accepted stays billed when only the check afterwards is rate limited. Real gateway,
 * write tool and backoff; Meta's answers, the change itself, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import axios from 'axios';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { executeMetaToolkitLifecycle } from '../metaToolkitLifecycle';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { metaService } from '../../services/metaService';

const GRAPH = 'https://graph.facebook.com/v23.0/999';
const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const PAUSE = { action: 'UPDATE', entity_type: 'CAMPAIGN', campaign_id: '999', params: { status: 'PAUSED' } };
const LIMIT = 'Meta rate limited this call. Estimated time to regain access: 1 minute(s). Retry later.';
const realAdapter = axios.defaults.adapter;

const recordFailure = jest.fn();
const recordUsage = jest.fn();
const recordWrite = jest.fn();
const reportBillableCall = jest.fn();
let limited = false;
let status = 'ACTIVE';
let writeDeps: MetaToolkitWriteDeps;
let deps: MetaToolkitGatewayDeps;

const call = (toolName: string, args: Record<string, unknown>) =>
  handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName, args } as any, deps) as Promise<any>;
const settle = () => new Promise((resolve) => setImmediate(resolve));
const expectNotBilled = async (httpStatus: number) => {
  await settle();
  expect(recordFailure.mock.calls.map(([r]) => [r.errorCode, r.httpStatus])).toEqual([['rate_limit', httpStatus]]);
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
};
const expectBilledOnce = async () => {
  await settle();
  expect(recordFailure).not.toHaveBeenCalled();
  expect(recordUsage).toHaveBeenCalledTimes(1);
  expect(reportBillableCall).toHaveBeenCalledTimes(1);
};
/** A read the handler can do without: it goes on when Meta limits it. */
const optionalRead = () => axios.get(GRAPH).catch(() => null);
/** A change that Meta accepts, then a limited read. */
const changeThenLimitedRead = async () => { limited = false; await axios.post(GRAPH, {}); limited = true; await optionalRead(); };

let limitStatus = 400;
beforeEach(() => {
  jest.clearAllMocks();
  limited = false;
  limitStatus = 400;
  status = 'ACTIVE';
  axios.defaults.adapter = async (config: any) => {
    const code = limited ? limitStatus : 200;
    const data = limited ? { error: { code: 17, message: 'User request limit reached' } } : { id: '999', name: 'C', status, effective_status: status };
    const response = { status: code, data, headers: {}, config, statusText: '' } as any;
    if (code >= 400) throw Object.assign(new Error(`Request failed with status code ${code}`), { config, response, isAxiosError: true });
    return response;
  };
  writeDeps = {
    assertReady: async () => undefined, listAccounts: async () => ACCOUNTS as any,
    previewMoney: async (_u, _a, params) => ({ params, currency: 'USD', confirmation: '' }),
    preview: async (_u, entity, action, accountId, campaign_id, _s, _d, params) => ({
      success: true, awaitingUserConfirmation: true, summary: `${action} ${entity}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id, params },
    }),
    dispatch: async () => { await axios.post(GRAPH, {}); status = 'PAUSED'; return { result: { success: true, message: 'updated' } }; },
    readBack: async () => (await axios.get(GRAPH)).data,
    assertCreativeOwned: async () => undefined, spendCeilingPolicy: () => null, secret: () => 'test-secret', now: () => Date.now(), consumedTokens: new Map() as any,
  };
  deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', scopes: ['tools:read', 'tools:execute'] }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    executeWrite: (userId: string, args: any) => executeMetaToolkitWrite(userId, args, writeDeps),
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), recordWrite: recordWrite.mockResolvedValue(true),
    reportBillableCall, assertPublishAllowed: async () => undefined, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
});
afterEach(() => { axios.defaults.adapter = realAdapter; });

it.each([400, 429])('a preview that Meta limits with HTTP %i is not billed and leaves the reason', async (http) => {
  limited = true;
  limitStatus = http;
  const answer = await call('meta_ads_write', PAUSE);
  expect(answer).toMatchObject({ success: false, rate_limited: true, message: LIMIT });
  await expectNotBilled(http);
  expect(recordWrite).not.toHaveBeenCalled();
});

it('a normal preview is billed', async () => {
  expect((await call('meta_ads_write', PAUSE)).status).toBe('PREVIEW');
  await expectBilledOnce();
});

it('a change Meta accepted stays UNCONFIRMED and billed when the check afterwards is limited', async () => {
  const { preview_token } = await call('meta_ads_write', PAUSE);
  await settle();
  jest.clearAllMocks();
  const { dispatch } = writeDeps;
  writeDeps.dispatch = async (u, d) => { const sent = await dispatch(u, d); limited = true; return sent; };
  const answer = await call('meta_ads_write', { ...PAUSE, confirm: true, preview_token });
  expect(answer.message).toContain('the read-back could not confirm it');
  expect(recordWrite.mock.calls.map(([w]) => w.verification)).toEqual(['UNCONFIRMED']);
  await expectBilledOnce();
});

it('a confirmed change that Meta limits at the read before it is not billed: nothing was sent', async () => {
  const { preview_token } = await call('meta_ads_write', PAUSE);
  await settle();
  jest.clearAllMocks();
  writeDeps.dispatch = async () => { limited = true; await axios.get(GRAPH); throw new Error('not reached'); };
  expect(await call('meta_ads_write', { ...PAUSE, confirm: true, preview_token })).toMatchObject({ rate_limited: true, message: LIMIT });
  await expectNotBilled(400);
});

describe.each(['ARCHIVE', 'DELETE'])('a confirmed %s', (action) => {
  const args = { action, entity_type: 'CAMPAIGN', campaign_id: '999' };
  const confirmWith = async (change: () => Promise<void>) => {
    const lifecycleDeps = {
      assertReady: async () => undefined, listAccounts: async () => ACCOUNTS as any,
      readNode: async () => (await axios.get(GRAPH)).data, recentSpend: async () => 0,
      archive: change, remove: change, copy: async () => ({ childIds: [] }),
      secret: () => 'test-secret', now: () => Date.now(), consumedTokens: new Map(), shadowClassify: () => undefined,
    };
    deps.executeLifecycle = (userId, a) => executeMetaToolkitLifecycle(userId, a, lifecycleDeps);
    const { preview_token } = await call('meta_ads_delete', args);
    await settle();
    jest.clearAllMocks();
    return call('meta_ads_delete', { ...args, confirm: true, preview_token });
  };

  it('that Meta refuses for the limit is not billed and leaves no executed change', async () => {
    expect(await confirmWith(async () => { limited = true; await axios.post(GRAPH, {}); })).toMatchObject({ success: false, rate_limited: true });
    await expectNotBilled(400);
    expect(recordWrite).not.toHaveBeenCalled();
  });
  it('that Meta accepted stays billed when the check afterwards is limited', async () => {
    expect(await confirmWith(async () => { await axios.post(GRAPH, {}); limited = true; })).toMatchObject({ verification: 'UNCONFIRMED' });
    await expectBilledOnce();
  });
  it('without a clear answer from Meta stays UNCONFIRMED and billed', async () => {
    await confirmWith(async () => { await axios.post(GRAPH, {}); limited = true; throw new Error('socket hang up'); });
    expect(recordWrite.mock.calls.map(([w]) => w.verification)).toEqual(['UNCONFIRMED']);
    await expectBilledOnce();
  });
});

// Meta's SDK keeps the HTTP status on the error and only Meta's error body in `response`, so these go through the real metaService.
describe.each([['CAMPAIGN', 'campaign_id', 'Campaign'], ['AD_SET', 'ad_set_id', 'AdSet'], ['AD', 'ad_id', 'Ad']])('through Meta\'s SDK, a confirmed change of a %s', (entity_type, idField, name) => {
  const confirmAnswered = async (action: string, http: number, code: number) => {
    const sdk = metaService as any;
    let answered = false;
    axios.defaults.adapter = async (config: any) => {
      const isChange = config.method !== 'get';
      if (isChange) answered = true;
      const refusal = isChange ? { http, code } : answered ? { http: 400, code: 17 } : undefined;
      const data = refusal ? { error: { code: refusal.code, message: 'Meta error' } } : { id: '999', name: 'C', status: 'ACTIVE', account_id: '123' };
      const response = { status: refusal?.http ?? 200, data, headers: {}, config, statusText: '' } as any;
      if (refusal) throw Object.assign(new Error('Request failed'), { config, response, isAxiosError: true });
      return response;
    };
    const lifecycleDeps = {
      assertReady: async () => undefined, listAccounts: async () => ACCOUNTS as any,
      readNode: async () => (await axios.get(GRAPH)).data, recentSpend: async () => 0,
      archive: () => sdk[`update${name}`]('t', '999', { status: 'ARCHIVED' }, '123'), remove: () => sdk[`delete${name}`]('t', '999', '123'),
      copy: async () => ({ childIds: [] }), secret: () => 'test-secret', now: () => Date.now(), consumedTokens: new Map(), shadowClassify: () => undefined,
    };
    deps.executeLifecycle = (userId, a) => executeMetaToolkitLifecycle(userId, a, lifecycleDeps);
    const args = { action, entity_type, [idField]: '999' };
    const { preview_token } = await call('meta_ads_delete', args);
    await settle();
    jest.clearAllMocks();
    await call('meta_ads_delete', { ...args, confirm: true, preview_token });
    expect(answered).toBe(true);
  };

  it.each([['ARCHIVE', 500], ['DELETE', 500], ['ARCHIVE', 408]])('%s answered with HTTP %i may have applied: UNCONFIRMED and billed', async (action, http) => {
    await confirmAnswered(action, http, 2);
    expect(recordWrite.mock.calls.map(([w]) => w.verification)).toEqual(['UNCONFIRMED']);
    await expectBilledOnce();
  });
  it.each(['ARCHIVE', 'DELETE'])('%s that Meta refuses for the limit is not billed', async (action) => {
    await confirmAnswered(action, 400, 17);
    expect(recordWrite).not.toHaveBeenCalled();
    await expectNotBilled(400);
  });
});

it('several creatives, one of them created, stay billed when Meta limits the rest', async () => {
  deps.executeCreative = async () => { await changeThenLimitedRead(); return { success: true, results: [{ success: true, verification: 'CONFIRMED', id: '1' }, { success: false, status: 'FAILED' }] }; };
  await call('meta_ads_write', { action: 'BULK_CREATE', entity_type: 'AD_CREATIVE', params: { creatives: [{}, {}] } });
  expect(recordWrite).toHaveBeenCalledTimes(1);
  await expectBilledOnce();
});

describe('a boost', () => {
  const boost = (result: any, before = optionalRead) => { deps.runBoostTool = (async () => { await before(); return result; }) as any; return call('ads_boost_ig_post', {}); };
  it('preview that Meta limits is not billed', async () => {
    limited = true;
    await boost({ status: 'PREVIEW', success: false, preview_token: 'p' });
    await expectNotBilled(400);
  });
  it('that Meta accepted stays billed when the check afterwards is limited', async () => {
    await boost({ success: false, verification: 'UNCONFIRMED', id: '1' }, changeThenLimitedRead as any);
    await expectBilledOnce();
  });
});

it('a report that ends in the limit is not billed', async () => {
  limited = true;
  deps.runAdsReport = async () => { await optionalRead(); return { rows: [] }; };
  expect((await call('zoma_ads_report', {})).message).toBe(LIMIT);
  await expectNotBilled(400);
});
