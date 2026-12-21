process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
/**
 * ENG-3347 (child of ENG-2912) contract tests, pure/mocked — zero live Meta calls.
 *  1. Post-launch edits (ENG-2913): bids, bid strategy, targeting, schedule, creative swap, ad copy (name)
 *     need a zomaWriteGuard preview + single-use token, and report CONFIRMED / MISMATCH / UNCONFIRMED
 *     from the read-back.
 *  2. Diagnostics (ENG-2921): activity log, error explainer, help articles make zero write calls and
 *     refuse invalid input with a structured MetaToolkitRefusal or a structured failure result.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { executeActivityLogRead, explainMetaError } from '../mcp/metaToolkitDiagnostics';
import { getMetaHelpArticles } from '../mcp/metaToolkitHelp';

const NOW = 1_800_000_000_000;
const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };

function makeDeps(prior: Record<string, any>, after: Record<string, any> | null | Error) {
  let dispatched = false;
  const deps: MetaToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([account]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params: { ...params }, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, c?: string, as?: string, ad?: string, params?: any) => ({
      success: true, awaitingUserConfirmation: true, summary: `${action} ${entity}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, resolvedAccountId: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch: jest.fn(async () => { dispatched = true; return { result: { success: true, message: 'updated' } }; }),
    readBack: jest.fn(async () => {
      if (!dispatched) return prior;
      if (after instanceof Error) throw after;
      return after;
    }),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
  };
  return deps as MetaToolkitWriteDeps & Record<string, jest.Mock>;
}

const adSet = (params: any) => ({ entity_type: 'AD_SET', action: 'UPDATE', account_id: '111', ad_set_id: '222', params });
const ad = (params: any) => ({ entity_type: 'AD', action: 'UPDATE', account_id: '111', ad_id: '333', params });
const campaign = (params: any) => ({ entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '444', params });

const SILENT = jest.spyOn(console, 'info').mockImplementation(() => undefined);
afterAll(() => SILENT.mockRestore());

const PRIOR = {
  id: 'x', status: 'PAUSED', bid_strategy: 'LOWEST_COST_WITH_BID_CAP', bid_amount: '100', name: 'Old name', creative_id: '1',
  start_time: '2027-01-01T00:00:00+0000', end_time: '2027-02-01T00:00:00+0000', targeting: { geo_locations: { countries: ['US'] } },
};

// One case per post-launch edit kind: args, requested field/value, the value Meta should echo on read-back.
const EDITS: Array<[string, any, string, unknown]> = [
  ['bid amount', adSet({ bid_amount: 250 }), 'bid_amount', '250'],
  ['ad set bid strategy', adSet({ bid_strategy: 'COST_CAP' }), 'bid_strategy', 'COST_CAP'],
  ['campaign bid strategy', campaign({ bid_strategy: 'COST_CAP' }), 'bid_strategy', 'COST_CAP'],
  ['targeting', adSet({ targeting: { geo_locations: { countries: ['CA'] } } }), 'targeting', { geo_locations: { countries: ['CA'], location_types: ['home'] } }],
  ['schedule', adSet({ end_time: '2027-03-01T00:00:00+00:00' }), 'end_time', '2027-03-01T00:00:00+0000'],
  ['creative swap', ad({ creative_id: '777' }), 'creative_id', '777'],
  ['ad copy (name)', ad({ name: 'New copy' }), 'name', 'New copy'],
];

async function confirm(deps: MetaToolkitWriteDeps, args: any) {
  const preview: any = await executeMetaToolkitWrite('u1', args, deps);
  expect(preview.status).toBe('PREVIEW');
  expect(typeof preview.preview_token).toBe('string');
  expect(deps.dispatch).not.toHaveBeenCalled();
  return executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps) as Promise<any>;
}

describe('ENG-3347 post-launch edits: zomaWriteGuard preview+token and read-back verdicts', () => {
  it.each(EDITS)('%s: confirm without a preview token is refused and nothing is dispatched', async (_n, args) => {
    const deps = makeDeps(PRIOR, PRIOR);
    // The guard answers a missing/forged token with a fresh PREVIEW_MISMATCH preview, never a write.
    for (const extra of [{}, { preview_token: 'forged' }]) {
      const res: any = await executeMetaToolkitWrite('u1', { ...args, confirm: true, ...extra }, deps);
      expect(res).toEqual(expect.objectContaining({ success: false, status: 'PREVIEW_MISMATCH', preview_token: expect.any(String) }));
      expect(res.verification).toBeUndefined();
    }
    expect(deps.dispatch).not.toHaveBeenCalled();
  });

  it.each(EDITS)('%s: read-back echoing the request is CONFIRMED', async (_n, args, field, echoed) => {
    const deps = makeDeps(PRIOR, { ...PRIOR, [field]: echoed });
    const res = await confirm(deps, args);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
    expect(res.verification).toBe('CONFIRMED');
    expect(res.success).toBe(true);
  });

  it.each(EDITS)('%s: read-back diverging is MISMATCH naming the field, never success', async (_n, args, field) => {
    const diverged = field === 'targeting' ? { geo_locations: { countries: ['MX'] } } : field === 'end_time' ? '2030-01-01T00:00:00+0000' : field === 'bid_amount' ? '1' : 'OTHER';
    const deps = makeDeps(PRIOR, { ...PRIOR, [field]: diverged });
    const res = await confirm(deps, args);
    expect(res.verification).toBe('MISMATCH');
    expect(res.success).toBe(false);
    expect(String(res.mismatch?.field)).toContain(field);
  });

  it.each(EDITS)('%s: unreadable read-back is UNCONFIRMED, never success', async (_n, args) => {
    const deps = makeDeps(PRIOR, null);
    const res = await confirm(deps, args);
    expect(res.verification).toBe('UNCONFIRMED');
    expect(res.success).toBe(false);
  });

  it('a preview token is single-use: a second confirm does not dispatch again', async () => {
    const deps = makeDeps(PRIOR, { ...PRIOR, name: 'New copy' });
    const args = ad({ name: 'New copy' });
    const preview: any = await executeMetaToolkitWrite('u1', args, deps);
    await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps);
    await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps).catch(() => undefined);
    expect(deps.dispatch).toHaveBeenCalledTimes(1);
  });

  it('a token cannot be reused for changed arguments', async () => {
    const deps = makeDeps(PRIOR, PRIOR);
    const preview: any = await executeMetaToolkitWrite('u1', adSet({ bid_amount: 250 }), deps);
    const res: any = await executeMetaToolkitWrite('u1', { ...adSet({ bid_amount: 999 }), confirm: true, preview_token: preview.preview_token }, deps);
    expect(res).toEqual(expect.objectContaining({ success: false, status: 'PREVIEW_MISMATCH' }));
    expect(deps.dispatch).not.toHaveBeenCalled();
  });
});

describe('ENG-3347 read-only diagnostics: zero writes, structured errors', () => {
  const graph = () => ({ get: jest.fn().mockResolvedValue({ data: { data: [{ event_type: 'update_ad_set_bid_amount' }], paging: { cursors: { after: 'c' }, next: 'https://graph/next?access_token=SECRET' } } }), post: jest.fn(), delete: jest.fn() });
  const creds = { accountId: 'act_111', accessToken: 'tok' };

  it('activity log issues only a GET on the activities edge and strips token-bearing paging URLs', async () => {
    const g = graph();
    const res: any = await executeActivityLogRead({ limit: 10 }, creds, g as any);
    expect(g.get).toHaveBeenCalledTimes(1);
    expect(g.get.mock.calls[0][0]).toMatch(/\/act_111\/activities$/);
    expect(g.post).not.toHaveBeenCalled();
    expect(g.delete).not.toHaveBeenCalled();
    expect(JSON.stringify(res)).not.toContain('SECRET');
    expect(res.paging.has_next).toBe(true);
  });

  it.each([
    [{ limit: 0 }], [{ limit: 101 }], [{ since: 'yesterday' }], [{ bogus: 1 }],
    [{ since: '2027-02-01', until: '2027-01-01' }],
  ])('activity log refuses invalid input %j without calling Meta', async (args) => {
    const g = graph();
    await expect(executeActivityLogRead(args, creds, g as any)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    expect(g.get).not.toHaveBeenCalled();
  });

  it('activity log returns a structured failure (not a throw) when Meta refuses', async () => {
    const g = { get: jest.fn().mockRejectedValue(Object.assign(new Error('boom'), { response: { status: 500, data: { error: { message: 'Service unavailable', code: 2 } } } })) };
    const res: any = await executeActivityLogRead({}, creds, g as any);
    expect(res).toEqual(expect.objectContaining({ success: false, message: expect.any(String), errorType: expect.any(String) }));
  });

  it('error explainer is pure and returns a structured explanation for known and unknown codes', () => {
    expect(explainMetaError({ code: '17' })).toEqual(expect.objectContaining({ code: '17', known: expect.any(Boolean), meaning: expect.any(String), action: expect.any(String) }));
    expect(explainMetaError({ code: '999999' })).toEqual(expect.objectContaining({ code: '999999', known: false }));
  });

  it.each([[{}], [{ code: 'abc' }], [{ code: '17', message: 5 }], [{ code: '17', extra: 1 }]])('error explainer refuses invalid input %j', (args) => {
    expect(() => explainMetaError(args)).toThrow(MetaToolkitRefusal);
  });

  it('help articles: known topic returns curated articles, unknown returns found=false, no invented URL', () => {
    const unknown = getMetaHelpArticles({ topic: 'definitely not a topic' });
    expect(unknown).toEqual(expect.objectContaining({ found: false, articles: [] }));
    const all = getMetaHelpArticles({ code: '17' });
    for (const a of all.articles) expect(a.url).toMatch(/^https:\/\//);
  });

  it.each([[{}], [{ topic: '' }], [{ code: 'x1' }], [{ bogus: 'y' }], [{ topic: 7 as any }]])('help articles refuse invalid input %j', (args) => {
    expect(() => getMetaHelpArticles(args)).toThrow(MetaToolkitRefusal);
  });
});
