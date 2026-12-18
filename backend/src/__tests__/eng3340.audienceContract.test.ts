/**
 * ENG-3340 (ENG-2912.i) — Zoma custom-audience / lookalike / exclusion contract tests.
 * Complements eng2914.metaToolkitAudiences.test.ts with the gaps in the ENG-3340 contract:
 *  - malformed specs (missing account id, empty customer list, bad lookalike ratio/country)
 *    are refused through the executor with a structured MetaToolkitRefusal, before any
 *    write gate or Meta write, never as a raw exception;
 *  - every write action (CREATE, UPDATE, ADD_USERS, REMOVE_USERS, DELETE, EXCLUDE_CUSTOMERS)
 *    previews without writing and refuses confirm without the preview token;
 *  - no live network: global fetch is never touched.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import { executeMetaToolkitAudience, type MetaToolkitAudienceDeps } from '../mcp/metaToolkitAudiences';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';

const account = () => ({
  platform: 'meta',
  account_id: 'act_111',
  config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] },
});

function makeDeps() {
  const audiences: Record<string, any> = {
    '501': { id: '501', name: 'Buyers', subtype: 'CUSTOM', account_id: '111', description: 'old' },
    '502': { id: '502', name: 'Site visitors', subtype: 'WEBSITE', account_id: '111', rule: '{"inclusions":{}}' },
  };
  const adSets: Record<string, any> = {
    '701': { id: '701', name: 'Prospecting', account_id: '111', status: 'PAUSED', effective_status: 'PAUSED', targeting: { geo_locations: { countries: ['US'] } } },
  };
  const graph = jest.fn(async (_u: string, _a: string, method: string, path: string) => {
    if (method === 'GET' && path === '{account}/customaudiences') return { data: Object.values(audiences) };
    if (method === 'GET' && path === '{account}/adsets') return { data: Object.values(adSets) };
    if (method === 'GET' && (audiences[path] || adSets[path])) return JSON.parse(JSON.stringify(audiences[path] ?? adSets[path]));
    throw new Error(`unexpected graph ${method} ${path}`);
  });
  const deps: MetaToolkitAudienceDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([account()]),
    graph: graph as any,
    users: jest.fn(async () => ({ success: true, received: 0 })),
    previewAdSetUpdate: jest.fn(async (_u, accountId, adSetId, params) => ({
      success: true, awaitingUserConfirmation: true, summary: `UPDATE AD_SET ${adSetId}`,
      metaWriteDispatch: { entity_type: 'AD_SET', action: 'UPDATE', account_id: accountId, ad_set_id: adSetId, params },
    })),
    dispatch: jest.fn(async () => ({ result: { success: true } })),
    secret: () => 'test-secret',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
  };
  return { deps, graph };
}

const writes = (graph: jest.Mock) => graph.mock.calls.filter((c) => c[2] !== 'GET');
const noSideEffects = (deps: MetaToolkitAudienceDeps, graph: jest.Mock) => {
  expect(writes(graph)).toHaveLength(0);
  expect(deps.users).not.toHaveBeenCalled();
  expect(deps.dispatch).not.toHaveBeenCalled();
};

let fetchSpy: jest.SpyInstance | undefined;
beforeEach(() => {
  if (typeof (globalThis as any).fetch === 'function') {
    fetchSpy = jest.spyOn(globalThis as any, 'fetch').mockImplementation(() => { throw new Error('live network call attempted'); });
  }
});
afterEach(() => {
  if (fetchSpy) expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy?.mockRestore();
});

describe('ENG-3340 malformed audience specs → structured refusal, nothing sent', () => {
  const lal = (source: any) => ({ account_id: '111', action: 'CREATE', source: { type: 'lookalike', origin_audience_id: '501', country: 'US', ratio_percent: 1, ...source }, params: { name: 'LAL' } });

  it.each([
    ['ratio 0', lal({ ratio_percent: 0 }), /ratio_percent/],
    ['ratio 11', lal({ ratio_percent: 11 }), /ratio_percent/],
    ['fractional ratio', lal({ ratio_percent: 1.5 }), /ratio_percent/],
    ['string ratio', lal({ ratio_percent: 'ten' }), /ratio_percent/],
    ['3-letter country', lal({ country: 'USA' }), /country/],
    ['missing country', lal({ country: undefined }), /country/],
    ['non-numeric origin', lal({ origin_audience_id: 'abc' }), /numeric Meta id/],
    ['empty customer list', { account_id: '111', action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'VIPs', emails: [], phones: [] } }, /None of the supplied/],
    ['all-invalid customer list', { account_id: '111', action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'VIPs', emails: ['nope'] } }, /None of the supplied/],
    ['emails not an array', { account_id: '111', action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'VIPs', emails: 'a@b.com' } }, /must be an array/],
    ['missing name', { account_id: '111', action: 'CREATE', source: { type: 'customer_list' }, params: { emails: ['a@b.com'] } }, /params.name/],
    ['missing source', { account_id: '111', action: 'CREATE', params: { name: 'x' } }, /source.type/],
    ['unknown action', { account_id: '111', action: 'NUKE' }, /action must be one of/],
    ['ADD_USERS with no members', { account_id: '111', action: 'ADD_USERS', audience_id: '501', params: {} }, /Provide params.emails/],
    ['EXCLUDE_CUSTOMERS with no ad sets', { account_id: '111', action: 'EXCLUDE_CUSTOMERS', ad_set_ids: [], params: { emails: ['a@b.com'] } }, /ad_set_ids/],
  ])('%s', async (_label, args, message) => {
    const { deps, graph } = makeDeps();
    const call = executeMetaToolkitAudience('u1', args, deps);
    await expect(call).rejects.toBeInstanceOf(MetaToolkitRefusal);
    await expect(executeMetaToolkitAudience('u1', args, makeDeps().deps)).rejects.toThrow(message);
    noSideEffects(deps, graph);
  });

  it('missing account id: a write is refused before any Meta write', async () => {
    const { deps, graph } = makeDeps();
    await expect(executeMetaToolkitAudience('u1', { action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'VIPs', emails: ['a@b.com'] } }, deps))
      .rejects.toBeInstanceOf(MetaToolkitRefusal);
    noSideEffects(deps, graph);
  });
});

describe('ENG-3340 every audience write is preview + token gated', () => {
  const writeCases: Array<[string, any]> = [
    ['CREATE customer_list', { action: 'CREATE', source: { type: 'customer_list' }, params: { name: 'VIPs', emails: ['vip@shop.com'] } }],
    ['CREATE lookalike', { action: 'CREATE', source: { type: 'lookalike', origin_audience_id: '501', country: 'US', ratio_percent: 2 }, params: { name: 'LAL' } }],
    ['UPDATE', { action: 'UPDATE', audience_id: '501', params: { name: 'Renamed' } }],
    ['ADD_USERS', { action: 'ADD_USERS', audience_id: '501', params: { emails: ['a@b.com'] } }],
    ['REMOVE_USERS', { action: 'REMOVE_USERS', audience_id: '501', params: { emails: ['a@b.com'] } }],
    ['DELETE', { action: 'DELETE', audience_id: '502' }],
    ['EXCLUDE_CUSTOMERS', { action: 'EXCLUDE_CUSTOMERS', ad_set_ids: ['701'], audience_id: '501', params: { emails: ['a@b.com'] } }],
  ];

  it.each(writeCases)('%s: preview writes nothing; confirm without a token is PREVIEW_MISMATCH', async (_label, extra) => {
    const { deps, graph } = makeDeps();
    const args = { account_id: '111', ...extra };
    const preview: any = await executeMetaToolkitAudience('u1', args, deps);
    expect(preview.status).toBe('PREVIEW');
    expect(typeof preview.preview_token).toBe('string');
    const unconfirmed: any = await executeMetaToolkitAudience('u1', { ...args, confirm: true }, deps);
    expect(unconfirmed.status).toBe('PREVIEW_MISMATCH');
    const forged: any = await executeMetaToolkitAudience('u1', { ...args, confirm: true, preview_token: `${preview.preview_token}x` }, deps);
    expect(forged.status).toBe('PREVIEW_MISMATCH');
    noSideEffects(deps, graph);
  });

  it('external callers cannot bypass the gate with params.confirm / client_id', async () => {
    const { deps, graph } = makeDeps();
    await expect(executeMetaToolkitAudience('u1', { account_id: '111', action: 'DELETE', audience_id: '502', client_id: 'c1' }, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    noSideEffects(deps, graph);
  });
});
