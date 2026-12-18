process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
/**
 * ENG-3333 (ENG-2912.b) write-safety contract matrix, harness from ENG-2303 P3 acceptance (spec: /home/harsha/zoma-build/SPEC.md, "Guarded writes"):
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


const CREATES: Array<[string, any]> = [
  ['CAMPAIGN', { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'C', objective: 'OUTCOME_LEADS', daily_budget: 50 } }],
  ['AD_SET', { entity_type: 'AD_SET', action: 'CREATE', account_id: '111', campaign_id: '900', params: { name: 'S', daily_budget: 20, billing_event: 'IMPRESSIONS', optimization_goal: 'LEAD_GENERATION', targeting: { geo_locations: { countries: ['US'] } } } }],
  ['AD', { entity_type: 'AD', action: 'CREATE', account_id: '111', ad_set_id: '800', params: { name: 'A', creative: { creative_id: '700' } } }],
];

describe('ENG-3333 Meta write-safety invariants (every spend-affecting CREATE)', () => {
  describe.each(CREATES)('%s CREATE', (_entity, args) => {
    it('previews, and the dispatched payload defaults status to PAUSED', async () => {
      const deps = makeDeps();
      const preview: any = await executeMetaToolkitWrite('u1', args, deps);
      expect(preview.status).toBe('PREVIEW');
      expect(deps.dispatch).not.toHaveBeenCalled();
      await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps);
      expect(deps.dispatch).toHaveBeenCalledTimes(1);
      const sent = (deps.dispatch as jest.Mock).mock.calls[0][1];
      expect(sent.params.status).toBe('PAUSED');
    });

    it('refuses status=ACTIVE on create without contacting Meta', async () => {
      const deps = makeDeps();
      await expect(executeMetaToolkitWrite('u1', { ...args, params: { ...args.params, status: 'ACTIVE' } }, deps)).rejects.toBeInstanceOf(MetaToolkitRefusal);
      expect(deps.preview).not.toHaveBeenCalled();
      expect(deps.dispatch).not.toHaveBeenCalled();
    });

    it('missing token: structured refusal, zero dispatch', async () => {
      const deps = makeDeps();
      const res: any = await executeMetaToolkitWrite('u1', { ...args, confirm: true }, deps);
      expect(res).toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
      expect(deps.dispatch).not.toHaveBeenCalled();
    });

    it('mismatched token: structured refusal, zero dispatch', async () => {
      const deps = makeDeps();
      const preview: any = await executeMetaToolkitWrite('u1', args, deps);
      const forged = `${preview.preview_token}x`;
      const res: any = await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: forged }, deps);
      expect(res).toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
      const other: any = await executeMetaToolkitWrite('u2', { ...args, confirm: true, preview_token: preview.preview_token }, deps);
      expect(other).toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
      expect(deps.dispatch).not.toHaveBeenCalled();
    });

    it('expired token (past 15 min TTL): structured refusal, zero dispatch', async () => {
      let now = NOW;
      const deps = makeDeps({ now: () => now });
      const preview: any = await executeMetaToolkitWrite('u1', args, deps);
      now = NOW + 16 * 60 * 1000;
      const res: any = await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token: preview.preview_token }, deps);
      expect(res).toMatchObject({ success: false, status: 'PREVIEW_MISMATCH' });
      expect(deps.dispatch).not.toHaveBeenCalled();
    });
  });
});
