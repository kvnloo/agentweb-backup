/**
 * ENG-3515: when Meta gives no definite answer to a write (timeout, dropped connection, 5xx, 408) it may
 * still have applied. Audience writes and COPY must say UNCONFIRMED; FAILED invites a retry and a duplicate.
 * The audience tests run the real Graph request and only fake axios, storage and credentials.
 */
const mockAxios = { get: jest.fn(), post: jest.fn(), delete: jest.fn() };
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  return { ...actual, __esModule: true, default: Object.assign(Object.create(actual.default ?? actual), mockAxios), ...mockAxios };
});

import { AgentModeService } from '../services/agentModeService';
import { executeMetaToolkitAudience, type MetaToolkitAudienceDeps } from '../mcp/metaToolkitAudiences';
import { executeMetaToolkitLifecycle, type MetaToolkitLifecycleDeps } from '../mcp/metaToolkitLifecycle';
import { copyMetaNode } from '../services/agentMode/metaToolkitLifecycleGraph';

const httpError = (status: number, error?: Record<string, unknown>) =>
  Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: error ? { error } : '<html>' } });
const timeout = () => Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' });
const UNCLEAR: Array<[string, () => Error]> = [
  ['a timeout', timeout],
  ['an HTML 502', () => httpError(502)],
  ['a 500 with a Meta error body', () => httpError(500, { code: 1, message: 'An unknown error occurred' })],
  ['a 408', () => httpError(408)],
  // ENG-3658: what axios throws when the connection drops or stalls halfway through an answer.
  ['a cut-off answer', () => Object.assign(new Error('stream has been aborted'), { code: 'ERR_BAD_RESPONSE', status: 200, response: { status: 200, data: undefined } })],
];
const refused = () => httpError(400, { code: 100, message: 'Invalid parameter' });

const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_management'] } };
const graph = (...a: any[]) => (AgentModeService.prototype.toolkitMetaGraphRequest as any)
  .call({ getMetaCredentials: async () => ({ accountId: '111', accessToken: 'tok' }) }, ...a);

let nodes: Record<string, any>;
beforeEach(() => {
  nodes = {
    '501': { id: '501', name: 'Buyers', subtype: 'CUSTOM', account_id: '111' },
    '701': { id: '701', name: 'Prospecting', account_id: '111', status: 'ACTIVE', targeting: {} },
  };
  mockAxios.get.mockReset().mockImplementation(async (url: string) => {
    const id = url.split('/').pop()!;
    return { data: nodes[id] ?? { data: [] } };
  });
  mockAxios.post.mockReset().mockResolvedValue({ data: { id: '501', success: true } });
  mockAxios.delete.mockReset().mockResolvedValue({ data: { success: true } });
});

function audienceDeps(over: Partial<MetaToolkitAudienceDeps> = {}): MetaToolkitAudienceDeps {
  return {
    assertReady: async () => undefined,
    listAccounts: async () => [account] as any,
    graph,
    users: async (_u, _a, _i, _s, hashes) => ({ success: true, received: hashes.length }),
    previewAdSetUpdate: async (_u, _a, adSetId, params) => ({ awaitingUserConfirmation: true, metaWriteDispatch: { ad_set_id: adSetId, params } }),
    dispatch: async () => ({ result: { success: true } }),
    secret: () => 'test-secret',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
    shadowClassify: () => undefined,
    ...over,
  };
}
async function confirm(args: any, deps = audienceDeps()) {
  const full = { account_id: '111', ...args };
  const preview: any = await executeMetaToolkitAudience('u1', full, deps);
  expect(preview.status).toBe('PREVIEW');
  return await executeMetaToolkitAudience('u1', { ...full, confirm: true, preview_token: preview.preview_token }, deps) as any;
}
function expectUnconfirmed(r: any) {
  expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  expect(r.status).toBeUndefined();
  expect(r.message).toMatch(/may or may not have been applied\. Do not retry blindly/);
}

const CREATE = { action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'VIPs' } };
const EXCLUDE = { action: 'EXCLUDE_CUSTOMERS', ad_set_ids: ['701'], params: { name: 'Customers', emails: ['a@b.co'] } };
const WRITES: Array<[string, any, 'post' | 'delete']> = [
  ['CREATE', CREATE, 'post'],
  ['UPDATE', { action: 'UPDATE', audience_id: '501', params: { name: 'New' } }, 'post'],
  ['DELETE', { action: 'DELETE', audience_id: '501' }, 'delete'],
  ['EXCLUDE_CUSTOMERS creating its list', EXCLUDE, 'post'],
];

describe('ENG-3515 audience writes', () => {
  describe.each(WRITES)('%s', (_n, args, method) => {
    it.each(UNCLEAR)('%s is UNCONFIRMED and sent once', async (_m, error) => {
      mockAxios[method].mockRejectedValue(error());
      expectUnconfirmed(await confirm(args));
      expect(mockAxios[method]).toHaveBeenCalledTimes(1);
    });

    it('a clear refusal is still FAILED with Meta\'s reason', async () => {
      mockAxios[method].mockRejectedValue(refused());
      const r = await confirm(args);
      expect(r).toMatchObject({ success: false, status: 'FAILED', errorCode: 'meta_100', code: 400 }); // ENG-3635: why, for the failed-call row
      expect(r.verification).toBeUndefined();
      expect(r.message).toContain('Invalid parameter');
    });
  });

  it.each([['CREATE', CREATE], ['EXCLUDE_CUSTOMERS', EXCLUDE]])('%s: a 200 without an audience id is UNCONFIRMED', async (_n, args) => {
    mockAxios.post.mockResolvedValue({ data: '<html>' });
    expectUnconfirmed(await confirm(args));
  });

  it('the message names the audience to look for, and an exclusion says no ad set was changed', async () => {
    mockAxios.post.mockRejectedValue(timeout());
    expect((await confirm(CREATE)).message).toContain('"VIPs"');
    expect((await confirm(EXCLUDE)).message).toContain('no ad set was changed');
  });

  it('terms not accepted still returns the terms link', async () => {
    mockAxios.post.mockRejectedValue(httpError(400, { code: 200, error_subcode: 1870090, message: 'Custom Audience Terms Not Accepted' }));
    expect(await confirm(CREATE)).toMatchObject({ status: 'TERMS_NOT_ACCEPTED' });
  });
});

describe('ENG-3515 audience members and exclusions', () => {
  const lost = { success: false, message: 'Request failed with status code 503', code: 503 };
  const no = { success: false, message: 'Invalid parameter', code: 400 };
  const emails = { emails: ['a@b.co'] };

  it.each(['ADD_USERS', 'REMOVE_USERS'])('%s: no clear answer is UNCONFIRMED, a refusal is FAILED', async (action) => {
    const args = { action, audience_id: '501', params: emails };
    expectUnconfirmed(await confirm(args, audienceDeps({ users: async () => lost })));
    expect(await confirm(args, audienceDeps({ users: async () => no }))).toMatchObject({ status: 'FAILED', message: 'Invalid parameter' });
  });

  it('counts what Meta received and rejected before the answer was lost', async () => {
    const users: any = async (_u: string, _a: string, _i: string, schema: string) =>
      (schema === 'EMAIL' ? { success: true, received: 1, invalid: 1 } : { success: false, message: 'aborted' });
    const r = await confirm({ action: 'ADD_USERS', audience_id: '501', params: { ...emails, phones: ['14155550123'] } }, audienceDeps({ users }));
    expectUnconfirmed(r);
    expect(r.message).toContain('Meta received 1 of 2 identifier(s) before that and rejected 1 of them as invalid');
  });

  it('CREATE with members: does not say they were not added unless Meta refused them', async () => {
    const args = { ...CREATE, params: { name: 'Buyers', ...emails } };
    const unclear = await confirm(args, audienceDeps({ users: async () => lost }));
    expect(unclear).toMatchObject({ verification: 'UNCONFIRMED', id: '501' });
    expect(unclear.message).not.toMatch(/NOT added/);
    const clear = await confirm(args, audienceDeps({ users: async () => no }));
    expect(clear).toMatchObject({ verification: 'MISMATCH' });
    expect(clear.message).toMatch(/Members were NOT added/);
  });

  it('EXCLUDE_CUSTOMERS: an unclear member upload stops before any ad set', async () => {
    const dispatch = jest.fn();
    const r = await confirm(EXCLUDE, audienceDeps({ users: async () => lost, dispatch }));
    expectUnconfirmed(r);
    expect(r.message).toContain('no ad set was changed');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([['applied', true, 'CONFIRMED'], ['not applied', false, 'MISMATCH']])('EXCLUDE_CUSTOMERS: an unclear ad set change that was %s is settled by the read-back', async (_n, applied, verification) => {
    const dispatch = async (_u: string, d: any) => {
      if (applied) nodes['701'].targeting = d.params.targeting;
      return { result: { success: false, error: 'socket hang up' } };
    };
    const r = await confirm(EXCLUDE, audienceDeps({ dispatch }));
    expect(r.verification).toBe(verification);
    expect(r.steps.pop()).toMatchObject({ step: 'exclude', result: 'no_definite_answer', verification });
  });
});

it('EXCLUDE_CUSTOMERS: an unclear ad set change that cannot be read back is not called accepted', async () => {
  const deps = audienceDeps();
  let sent = false;
  deps.dispatch = async () => { sent = true; return { result: { success: false, code: 503 } }; };
  deps.graph = async (...a: any[]) => { if (sent) throw new Error('down'); return graph(...a); };
  const r = await confirm(EXCLUDE, deps);
  expect(r.verification).toBe('UNCONFIRMED');
  expect(r.message).not.toMatch(/accepted/);
});

describe('ENG-3515 COPY', () => {
  async function copy(error: Error) {
    const source = { id: '900', name: 'Launch', status: 'ACTIVE', effective_status: 'ACTIVE' };
    const http = { get: jest.fn(), post: jest.fn().mockRejectedValue(error) };
    const deps = {
      assertReady: async () => undefined,
      listAccounts: async () => [account],
      readNode: async (_u: string, _a: string, _e: string, id: string) => (id === '900' ? source : null),
      recentSpend: async () => 0,
      copy: (_u: string, accountId: string, entity: any, id: string, opts: any) => copyMetaNode({ http, accountId, accessToken: 'tok' }, entity, id, opts),
      secret: () => 'test-secret',
      now: () => 1_800_000_000_000,
      consumedTokens: new Map(),
      shadowClassify: () => undefined,
    } as unknown as MetaToolkitLifecycleDeps;
    const args = { entity_type: 'CAMPAIGN', action: 'COPY', account_id: '111', campaign_id: '900' };
    const preview: any = await executeMetaToolkitLifecycle('u1', args, deps);
    return await executeMetaToolkitLifecycle('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps) as any;
  }

  it.each(UNCLEAR)('%s is UNCONFIRMED', async (_n, error) => {
    const r = await copy(error());
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
    expect(r.message).not.toMatch(/Nothing was changed/);
  });

  it('a clear refusal is still FAILED', async () => {
    expect(await copy(refused())).toMatchObject({ status: 'FAILED', errorCode: 'meta_100', code: 400, message: expect.stringContaining('Nothing was changed') });
  });
});
