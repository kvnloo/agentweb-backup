process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
/**
 * ENG-3304 (ENG-2883.1): a failed Meta launch step never reports success.
 *  - a write without a preview is refused (nothing dispatched);
 *  - a write without a payment method is refused;
 *  - new entities are created PAUSED (ACTIVE on create refused);
 *  - ACTIVE needs its own preview + confirm (cannot ride a PAUSED/budget approval);
 *  - money is echoed in the ad account currency (TWD/JPY zero-decimal, USD cents);
 *  - granted ads_management (D4) is required; spend ceiling is enforced;
 *  - a write whose read-back cannot confirm it is UNCONFIRMED, never success.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import { normalizeMetaMoney } from '../services/metaService';
import { executeMetaToolkitWrite, spendCeilingPolicyFromEnv, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { ZomaNotReadyError } from '../mcp/zomaOnboarding';

const NOW = 1_800_000_000_000;
const account = (scopes: unknown = ['ads_read', 'ads_management']) => ({  // 'none' = legacy row with no granted_scopes
  platform: 'meta',
  account_id: 'act_111',
  config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', ...(scopes === 'none' ? {} : { granted_scopes: scopes }) },
});

function makeDeps(over: Partial<MetaToolkitWriteDeps> = {}, currency = 'USD') {
  const MONEY = ['budget_amount', 'daily_budget', 'lifetime_budget'];
  const deps: MetaToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([account()]),
    // Real currency normalizer (the one the writers use), fixed account currency.
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => {
      const out = { ...params };
      const parts: string[] = [];
      for (const f of MONEY) {
        if (params[f] === undefined) continue;
        const m = normalizeMetaMoney(params[f], currency);
        const api = f === 'budget_amount' ? 'daily_budget' : f;
        out[api] = m.minorUnits;
        parts.push(`${api}: ${m.description}`);
      }
      delete out.budget_amount;
      return { params: out, currency, confirmation: ` (money submitted: ${parts.join('; ')})` };
    }),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, c?: string, as?: string, ad?: string, params?: any) => ({
      success: true,
      awaitingUserConfirmation: true,
      summary: `${action} ${entity} on ${accountId}${c ? ` campaign ${c}` : ''}`,
      metaWriteManifestDigest: 'internal-digest',
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, resolvedAccountId: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch: jest.fn().mockResolvedValue({ result: { success: true, message: 'Campaign "X" created successfully' }, createdId: '999' }),
    readBack: jest.fn().mockResolvedValue({ id: '999', status: 'PAUSED', effective_status: 'PAUSED', daily_budget: '5000' }),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    ...over,
  };
  return deps as MetaToolkitWriteDeps & Record<string, jest.Mock>;
}

const createArgs = (params: any = {}) => ({
  entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111',
  params: { name: 'Phoenix Leads', objective: 'OUTCOME_LEADS', daily_budget: 50, ...params },
});

async function previewThenConfirm(deps: MetaToolkitWriteDeps, args: any) {
  const preview: any = await executeMetaToolkitWrite('u1', args, deps);
  expect(preview.status).toBe('PREVIEW');
  return executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps);
}


const failureCases: Array<[string, Partial<MetaToolkitWriteDeps>, RegExp]> = [
  ['Meta 4xx (rejected targeting)', { dispatch: jest.fn().mockResolvedValue({ result: { success: false, error: '(#100) Invalid parameter: targeting', statusCode: 400 } }) }, /targeting/],
  ['Meta rejected creative', { dispatch: jest.fn().mockResolvedValue({ result: { success: false, error: 'Ad creative rejected: image text policy' } }) }, /creative rejected/],
  ['network timeout (dispatch throws)', { dispatch: jest.fn().mockRejectedValue(new Error('ETIMEDOUT')) }, /UNCONFIRMED.*ETIMEDOUT/],
  ['Meta 5xx surfaced as result', { dispatch: jest.fn().mockResolvedValue({ result: { success: false, error: 'Service temporarily unavailable', statusCode: 503 } }) }, /UNCONFIRMED|unavailable/],
  ['partial creation: id returned but read-back fails', { readBack: jest.fn().mockRejectedValue(new Error('read failed')) }, /UNCONFIRMED/],
  ['partial creation: id returned but read-back empty', { readBack: jest.fn().mockResolvedValue(null) }, /UNCONFIRMED/],
];

describe('ENG-3304 failed Meta launches never report success', () => {
  it.each(failureCases)('%s', async (_name, over, reason) => {
    const deps = makeDeps(over);
    // The preview's own read-back must work; only the post-dispatch read-back fails.
    const res: any = await previewThenConfirm(deps, createArgs());
    expect(res.success).not.toBe(true);
    expect(res.verification).not.toBe('CONFIRMED');
    expect(String(res.message)).toMatch(reason);
    expect(String(res.message)).not.toMatch(/confirmed by read-back|created successfully/i);
  });
});
