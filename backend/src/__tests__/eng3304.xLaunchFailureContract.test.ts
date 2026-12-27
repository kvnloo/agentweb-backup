/**
 * ENG-3304 (X slice): a failed X launch step never reports success.
 * CAMPAIGN CREATE through executeXAdsWrite with X faked behind `request` / `listAll`:
 * 4xx rejection, 5xx, network/timeout, and partial creation (id returned, read-back fails
 * or comes back empty). Each must be success !== true, verification !== CONFIRMED, with an
 * actionable reason in the message.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  assertZomaWriteReady: jest.fn(),
  ZomaNotReadyError: class ZomaNotReadyError extends Error {},
}));

import { executeXAdsWrite, type XAdsWriteDeps } from '../mcp/xAdsToolkitWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { XAdsApiError } from '../services/xAdsClient';

const NOW = Date.parse('2026-12-10T00:00:00Z');
const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' } };
const FI = { id: 'fi1', entity_status: 'ACTIVE', currency: 'USD', funded_amount_local_micro: 1 };
const args = { entity_type: 'CAMPAIGN', action: 'CREATE', name: 'Black Friday', funding_instrument_id: 'fi1' };

type Mode = { post?: () => never; readBack?: 'throw' | '404' | 'empty' };

function deps(mode: Mode) {
  let created = false;
  const request = jest.fn(async ({ method = 'GET', path }: any) => {
    if (method === 'GET' && path === '/accounts/acc1/funding_instruments/fi1') return { data: { ...FI } };
    if (method === 'POST' && path === '/accounts/acc1/campaigns') {
      if (mode.post) mode.post();
      created = true;
      return { data: { id: 'new1' } };
    }
    if (method === 'GET' && path === '/accounts/acc1/campaigns/new1' && created) {
      if (mode.readBack === 'throw') throw new XAdsApiError('X Ads API 0: network timeout', 0);
      if (mode.readBack === '404') throw new XAdsApiError('X Ads API 404: NOT_FOUND', 404);
      if (mode.readBack === 'empty') return { data: null };
    }
    throw new Error(`unexpected ${method} ${path}`);
  });
  const d: XAdsWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    request: request as any,
    listAll: jest.fn(async ({ path }: any) => (path.endsWith('funding_instruments') ? [FI] : [])) as any,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
  };
  return { d, request };
}

async function previewThenConfirm(d: XAdsWriteDeps) {
  const preview: any = await executeXAdsWrite('u1', args, session, 'USD', d);
  expect(preview.status).toBe('PREVIEW');
  return executeXAdsWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, session, 'USD', d);
}

describe('ENG-3304 X launch failures never report success', () => {
  it('X 4xx rejection is refused with the reason, nothing reported as created', async () => {
    const { d } = deps({ post: () => { throw new XAdsApiError('X Ads API 400: INVALID_TARGETING_CRITERIA', 400); } });
    const err = await previewThenConfirm(d).catch((e) => e);
    expect(err).toBeInstanceOf(MetaToolkitRefusal);
    expect(err.message).toMatch(/rejected.*INVALID_TARGETING_CRITERIA/);
  });

  it.each([
    ['5xx', 503],
    ['network timeout', 0],
    ['request timeout', 408],
  ])('%s is UNCONFIRMED with re-read guidance, never success', async (_label, status) => {
    const { d } = deps({ post: () => { throw new XAdsApiError(`X Ads API ${status}: upstream`, status); } });
    const res: any = await previewThenConfirm(d);
    expect(res.success).not.toBe(true);
    expect(res.verification).not.toBe('CONFIRMED');
    expect(res.verification).toBe('UNCONFIRMED');
    expect(res.message).toMatch(/re-read with x_ads_read before retrying/);
  });

  it.each([
    ['read-back throws', 'throw' as const, 'UNCONFIRMED'],
    ['read-back 404', '404' as const, 'MISMATCH'],
    ['read-back empty', 'empty' as const, 'UNCONFIRMED'], // ENG-3566: no object in the answer is a failed read
  ])('partial creation (id returned, %s) is not success', async (_label, readBack, expected) => {
    const { d } = deps({ readBack });
    const res: any = await previewThenConfirm(d);
    expect(res.id).toBe('new1');
    expect(res.success).toBe(false);
    expect(res.verification).toBe(expected);
    expect(res.message).toMatch(/read-back did not confirm it.*Re-read with x_ads_read/);
  });
});
