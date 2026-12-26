/**
 * ENG-3304 (Google slice): a failed Google launch step never reports success.
 * CAMPAIGN CREATE through executeGoogleToolkitWrite with Google faked behind `dispatch` / `read`:
 * 4xx rejection, 5xx, network/timeout, thrown dispatch, and partial creation (resource name
 * returned, read-back fails or comes back empty/wrong). Each must be success !== true,
 * verification !== CONFIRMED, with an actionable reason in the message.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';

const NOW = Date.parse('2026-12-10T00:00:00Z');
const CID = '1234567890';
const BUDGET = `customers/${CID}/campaignBudgets/55`;
const NEW = `customers/${CID}/campaigns/901`;
const create = { customer_id: CID, entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Black Friday', type: 'SEARCH', budget_resource_name: BUDGET, bidding_strategy: 'TARGET_SPEND' };

type ReadBack = 'throw' | 'null' | 'wrong-status';

function deps(dispatch: GoogleToolkitWriteDeps['dispatch'], readBack?: ReadBack) {
  const budget = { resourceName: BUDGET, name: 'Daily', amountMicros: 20_000_000, explicitlyShared: false, referenceCount: 0 };
  const d: GoogleToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    read: jest.fn(async (_u: string, _c: string, _k: string, rn: string) => {
      if (rn === BUDGET) return { ...budget };
      if (rn === NEW) {
        if (readBack === 'throw') throw new Error('socket hang up');
        if (readBack === 'null') return null;
        if (readBack === 'wrong-status') return { resourceName: NEW, name: create.name, status: 'REMOVED', budget: BUDGET };
      }
      return null;
    }),
    dispatch,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
  };
  return d;
}

async function previewThenConfirm(d: GoogleToolkitWriteDeps): Promise<any> {
  const p: any = await executeGoogleToolkitWrite('u1', create, 'USD', d);
  expect(p.status).toBe('PREVIEW');
  return executeGoogleToolkitWrite('u1', { ...create, confirm: true, preview_token: p.preview_token }, 'USD', d);
}

const notSuccess = (r: any) => {
  expect(r.success).not.toBe(true);
  expect(r.verification).not.toBe('CONFIRMED');
  expect(String(r.message ?? '').length).toBeGreaterThan(0);
};

describe('ENG-3304 Google launch failures never report success', () => {
  it('Google 4xx rejection (bad targeting) is FAILED with the reason', async () => {
    const d = deps(jest.fn().mockResolvedValue({ success: false, code: 400, error: 'INVALID_ARGUMENT: targeting criterion is not valid' }));
    const r = await previewThenConfirm(d);
    notSuccess(r);
    expect(r.status).toBe('FAILED');
    expect(r.failed_step).toBe('CREATE CAMPAIGN');
    expect(r.message).toMatch(/targeting criterion is not valid/);
  });

  it.each([
    ['5xx', { success: false, code: 503, error: 'UNAVAILABLE' }],
    ['network error', { success: false, error: 'socket hang up' }],
    ['timeout', { success: false, error: 'timeout of 30000ms exceeded' }],
  ])('%s is UNCONFIRMED with check-before-retry guidance', async (_label, failure) => {
    const d = deps(jest.fn().mockResolvedValue(failure));
    const r = await previewThenConfirm(d);
    notSuccess(r);
    expect(r.verification).toBe('UNCONFIRMED');
    expect(r.message).toMatch(/Do not retry blindly/);
  });

  it('a throwing dispatch is UNCONFIRMED, not an opaque error', async () => {
    const d = deps(jest.fn().mockRejectedValue(new Error('ECONNRESET')));
    const r = await previewThenConfirm(d);
    notSuccess(r);
    expect(r.verification).toBe('UNCONFIRMED');
  });

  it.each([
    ['read-back throws', 'throw' as const, 'UNCONFIRMED'],
    ['read-back empty', 'null' as const, 'UNCONFIRMED'],
    ['read-back wrong state', 'wrong-status' as const, 'MISMATCH'],
  ])('partial creation (resource returned, %s) is not success', async (_label, readBack, expected) => {
    const d = deps(jest.fn().mockResolvedValue({ success: true, campaignResourceName: NEW }), readBack);
    const r = await previewThenConfirm(d);
    notSuccess(r);
    expect(r.success).toBe(false);
    expect(r.verification).toBe(expected);
  });
});
