/**
 * ENG-3337: Zoma write-tool read-back verification contract (mocked, zero network).
 *   matching read-back            → CONFIRMED, success.
 *   divergent read-back           → MISMATCH, never success, with the field delta surfaced.
 *   failing / timed-out read-back → UNCONFIRMED, never success, with a structured read-back error.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import { normalizeMetaMoney } from '../services/metaService';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';

const NOW = 1_800_000_000_000;
const PRIOR = { id: '999', status: 'PAUSED', effective_status: 'PAUSED', name: 'Old', daily_budget: '5000' };

function deps(afterWrite: () => Promise<Record<string, any> | null>): MetaToolkitWriteDeps {
  let dispatched = false;
  return {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 't', ad_account_id: '111', granted_scopes: ['ads_management'] } }]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => {
      const out = { ...params };
      if (params.daily_budget !== undefined) out.daily_budget = normalizeMetaMoney(params.daily_budget, 'USD').minorUnits;
      return { params: out, currency: 'USD', confirmation: '' };
    }),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, cid?: string, as?: string, ad?: string, params?: any) => ({
      success: true, awaitingUserConfirmation: true, summary: `${action} ${entity}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: cid, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch: jest.fn(async () => {
      dispatched = true;
      return { result: { success: true, message: 'updated' }, createdId: '999' };
    }) as any,
    readBack: jest.fn(async () => (dispatched ? afterWrite() : PRIOR)),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
  };
}

const BUDGET = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '999', params: { daily_budget: 60 } };
const RENAME = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '999', params: { name: 'New' } };
const CREATE = { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'C', objective: 'OUTCOME_LEADS', daily_budget: 60 } };

async function confirm(d: MetaToolkitWriteDeps, args: any = BUDGET) {
  const p: any = await executeMetaToolkitWrite('u1', args, d);
  expect(p.status).toBe('PREVIEW');
  return executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: p.preview_token }, d) as Promise<any>;
}

describe('ENG-3337 Zoma write read-back contract', () => {
  it.each([
    ['budget UPDATE', BUDGET, { daily_budget: '6000' }],
    ['rename UPDATE', RENAME, { name: 'New' }],
    ['CREATE', CREATE, { status: 'PAUSED', daily_budget: '6000' }],
  ])('%s: a read-back matching every written field is CONFIRMED success', async (_n, args, after) => {
    const r = await confirm(deps(async () => ({ ...PRIOR, ...after })), args);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED', id: '999' });
    expect(r.mismatch).toBeUndefined();
    expect(r.read_back_error).toBeUndefined();
  });

  it.each([
    ['budget UPDATE', BUDGET, { daily_budget: '5000' }, { field: 'daily_budget', requested: 6000, actual: '5000' }],
    ['rename UPDATE', RENAME, { name: 'Stale' }, { field: 'name', requested: 'New', actual: 'Stale' }],
    ['CREATE', CREATE, { status: 'ACTIVE', daily_budget: '6000' }, { field: 'status', requested: 'PAUSED', actual: 'ACTIVE' }],
  ])('%s: a divergent read-back is MISMATCH with the field delta, not a clean success', async (_n, args, after, delta) => {
    const r = await confirm(deps(async () => ({ ...PRIOR, ...after })), args);
    expect(r).toMatchObject({ success: false, verification: 'MISMATCH', mismatch: delta });
    expect(r.message).not.toMatch(/confirmed by read-back/i);
  });

  it.each([
    ['a read-back error', async () => { throw new Error('Meta read failed (#2)'); }, /Meta read failed/],
    ['a read-back timeout', async () => { throw Object.assign(new Error('timeout of 30000ms exceeded'), { code: 'ECONNABORTED' }); }, /timeout/],
    ['an empty read-back', async () => null, /no object/i],
    ['a read-back missing the written field', async () => ({ ...PRIOR, daily_budget: undefined }), /daily_budget/],
  ])('%s is UNCONFIRMED with a structured read-back error, never success', async (_n, after, why) => {
    const r = await confirm(deps(after as any));
    expect(r).toMatchObject({ success: false, verification: 'UNCONFIRMED', id: '999' });
    expect(typeof r.read_back_error).toBe('string');
    expect(r.read_back_error).toMatch(why);
    expect(r.mismatch).toBeUndefined();
    expect(r.message).toMatch(/UNCONFIRMED/);
  });

  it('a read-back failure never re-sends the write', async () => {
    const d = deps(async () => { throw new Error('ETIMEDOUT'); });
    await confirm(d);
    expect((d.dispatch as jest.Mock).mock.calls).toHaveLength(1);
  });
});
