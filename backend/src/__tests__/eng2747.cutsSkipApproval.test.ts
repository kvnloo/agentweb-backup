/**
 * Databricks stage 2: a change that provably cannot raise spend needs no browser approval (Manan, 2026-12-21: the
 * link + code flow is too much friction; Harsha's Dec 16 condition covers increases and activation only). The tool
 * decides at preview time from the amount it read; the gateway then hands the agent the code for that one preview.
 * Anything it cannot prove (unread amount, bids, schedules, turning on) keeps the link.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { spendCannotRise } from '../mcp/zomaSpendDirection';
import { approvalCode, approvalCodeMatches, withDatabricksApprovalLink } from '../mcp/zomaDatabricksApproval';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { executeMetaToolkitWrite, metaWriteToCampaignChanges, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { googleWriteToCampaignChanges } from '../mcp/googleToolkitWrites';
import { xWriteToCampaignChanges } from '../mcp/xAdsToolkitWrites';
import { linkedInWriteToCampaignChanges } from '../mcp/linkedInAdsToolkitWrites';
import { getJwtSecret } from '../config/jwt';
import { normalizeMetaMoney } from '../services/metaService';

const k = (...kinds: string[]) => kinds.map((kind) => ({ kind }));

describe('spendCannotRise', () => {
  it('is true only for a proven budget cut, alone or with spend-neutral edits', () => {
    expect(spendCannotRise(k('budget_decrease'), ['daily_budget'])).toBe(true);
    expect(spendCannotRise(k('budget_decrease', 'pause'), ['daily_budget', 'status'])).toBe(true);
    expect(spendCannotRise(k('budget_decrease', 'creative_copy_edit'), ['daily_budget', 'name'])).toBe(true);
    expect(spendCannotRise(k('budget_decrease'), ['budget_resource_name', 'amount'])).toBe(true);
  });

  it('is false for anything that can raise spend or is not a cut', () => {
    expect(spendCannotRise([], [])).toBe(false);
    expect(spendCannotRise(k('budget_increase'), ['daily_budget'])).toBe(false);
    expect(spendCannotRise(k('budget_decrease', 'budget_increase'), ['daily_budget', 'lifetime_budget'])).toBe(false);
    expect(spendCannotRise(k('budget_decrease', 'bid_adjustment'), ['daily_budget', 'bid_amount'])).toBe(false);
    expect(spendCannotRise(k('budget_decrease', 'activation'), ['daily_budget', 'status'])).toBe(false);
    expect(spendCannotRise(k('budget_decrease', 'unknown_kind'), ['daily_budget'])).toBe(false);
    // Pausing alone needs no approval anyway; this function only answers for cuts.
    expect(spendCannotRise(k('pause'), ['status'])).toBe(false);
    // A spend-bearing field the classifier did not report (a schedule, a bid) is never waved through.
    expect(spendCannotRise(k('budget_decrease'), ['daily_budget', 'start_time'])).toBe(false);
    expect(spendCannotRise(k('budget_decrease'), ['daily_budget', 'unit_cost'])).toBe(false);
    expect(spendCannotRise(k('budget_decrease'), ['daily_budget', 'cpc_bid'])).toBe(false);
  });
});

describe('each provider proves a cut only from the amount it read', () => {
  it('Meta', () => {
    const cut = (params: Record<string, unknown>, prior: Record<string, unknown> | null) =>
      spendCannotRise(metaWriteToCampaignChanges('u1', '1', 'CAMPAIGN', 'UPDATE', '5', params, prior), Object.keys(params));
    expect(cut({ daily_budget: 3000 }, { daily_budget: '3100' })).toBe(true);
    expect(cut({ daily_budget: 3000, status: 'PAUSED' }, { daily_budget: '3100' })).toBe(true);
    expect(cut({ daily_budget: 3200 }, { daily_budget: '3100' })).toBe(false);
    expect(cut({ daily_budget: 3000 }, null)).toBe(false);
    expect(cut({ daily_budget: 3000 }, { daily_budget: null })).toBe(false);
    expect(cut({ daily_budget: 3000, status: 'ACTIVE' }, { daily_budget: '3100' })).toBe(false);
    expect(cut({ daily_budget: 3000, bid_amount: 500 }, { daily_budget: '3100' })).toBe(false);
    expect(cut({ daily_budget: 3000, end_time: '2027-01-01T00:00:00Z' }, { daily_budget: '3100' })).toBe(false);
  });

  it('Google', () => {
    const v = (budgetMicros: number) => ({ target: { kind: 'campaign_budget', resourceName: 'customers/1/campaignBudgets/2' }, budgetMicros }) as any;
    const cut = (micros: number, prior: unknown) =>
      spendCannotRise(googleWriteToCampaignChanges('u1', '1', 'BUDGET', 'UPDATE', v(micros), prior), ['budget_resource_name', 'amount']);
    expect(cut(10_000_000, { amountMicros: 12_000_000 })).toBe(true);
    expect(cut(14_000_000, { amountMicros: 12_000_000 })).toBe(false);
    expect(cut(10_000_000, null)).toBe(false);
  });

  it('X', () => {
    const v = (fields: Record<string, string | number>) => ({ op: 'CAMPAIGN UPDATE', target: { kind: 'campaign', id: 'c1' }, fields });
    const cut = (fields: Record<string, string | number>, prior: unknown, keys: string[]) =>
      spendCannotRise(xWriteToCampaignChanges('u1', 'a1', v(fields), prior), keys);
    expect(cut({ daily_budget_amount_local_micro: 5_000_000 }, { daily_budget_amount_local_micro: 8_000_000 }, ['daily_budget'])).toBe(true);
    expect(cut({ daily_budget_amount_local_micro: 9_000_000 }, { daily_budget_amount_local_micro: 8_000_000 }, ['daily_budget'])).toBe(false);
    expect(cut({ daily_budget_amount_local_micro: 5_000_000 }, null, ['daily_budget'])).toBe(false);
    expect(cut({ daily_budget_amount_local_micro: 5_000_000, entity_status: 'ACTIVE' }, { daily_budget_amount_local_micro: 8_000_000 }, ['daily_budget', 'entity_status'])).toBe(false);
  });

  it('LinkedIn, including a schedule change that is not in the shaped params', () => {
    const v = { action: 'UPDATE', target: { kind: 'campaign', id: '9' }, dailyMicros: 20_000_000, params: { daily_budget_amount: '20.00', daily_budget_currency: 'USD' } };
    const prior = { dailyBudget: { amount: '30.00' } };
    expect(spendCannotRise(linkedInWriteToCampaignChanges('u1', 'a', v, prior), ['daily_budget'])).toBe(true);
    expect(spendCannotRise(linkedInWriteToCampaignChanges('u1', 'a', v, prior), ['daily_budget', 'start_time'])).toBe(false);
    expect(spendCannotRise(linkedInWriteToCampaignChanges('u1', 'a', { ...v, dailyMicros: 40_000_000 }, prior), ['daily_budget'])).toBe(false);
    expect(spendCannotRise(linkedInWriteToCampaignChanges('u1', 'a', v, null), ['daily_budget'])).toBe(false);
  });
});

describe('meta_ads_write marks a previewed cut (internal, never shown to an agent)', () => {
  function deps(currentMinor: string | undefined) {
    return {
      assertReady: jest.fn().mockResolvedValue(undefined),
      listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', account_name: 'Acme Ads', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }]),
      previewMoney: jest.fn(async (_u: string, _a: string, params: any) => {
        const m = normalizeMetaMoney(params.daily_budget, 'USD');
        return { params: { ...params, daily_budget: m.minorUnits }, currency: 'USD', confirmation: ` (money submitted: daily_budget: ${m.description})` };
      }),
      preview: jest.fn(async () => ({ success: true, awaitingUserConfirmation: true, summary: 'UPDATE campaign.', metaWriteDispatch: {} })),
      dispatch: jest.fn(),
      readBack: jest.fn().mockResolvedValue({ id: '5', name: 'Spring sale', status: 'PAUSED', daily_budget: currentMinor, bid_strategy: 'LOWEST_COST_WITHOUT_CAP' }),
      assertCreativeOwned: jest.fn(),
      spendCeilingPolicy: () => null,
      secret: () => 'test-secret',
      now: () => Date.parse('2026-12-21T10:00:00Z'),
      consumedTokens: new Map(),
    } as unknown as MetaToolkitWriteDeps;
  }
  const update = (major: number) => ({ entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '5', params: { daily_budget: major } });

  it('$31 → $30 is a cut; $30 → $31 and an unreadable current amount are not', async () => {
    expect(((await executeMetaToolkitWrite('u1', update(30), deps('3100'))) as any).spend_cannot_rise).toBe(true);
    expect(((await executeMetaToolkitWrite('u1', update(31), deps('3000'))) as any).spend_cannot_rise).toBeUndefined();
    expect(((await executeMetaToolkitWrite('u1', update(30), deps(undefined))) as any).spend_cannot_rise).toBeUndefined();
  });
});

describe('the gateway on Databricks', () => {
  const DATABRICKS_REDIRECT = 'https://dbc-519ea225-682e.cloud.databricks.com/login/oauth/http.html';
  const token = `v1.${Date.parse('2026-11-12T00:15:00Z')}.mac`;
  const cutArgs = { action: 'UPDATE', entity_type: 'CAMPAIGN', account_id: '123', campaign_id: '1', params: { daily_budget: 30 } };

  function deps(preview: Record<string, unknown>) {
    return {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }),
      validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'u1', clientId: 'c1' }),
      listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x' } }]),
      recordUsage: jest.fn().mockResolvedValue(undefined),
      recordWrite: jest.fn().mockResolvedValue(undefined),
      now: () => Date.parse('2026-11-12T00:00:00Z'),
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
      executeWrite: jest.fn().mockResolvedValue(preview),
      assertPublishAllowed: jest.fn().mockResolvedValue(undefined),
      getOAuthClientRedirectUris: jest.fn().mockResolvedValue([DATABRICKS_REDIRECT]),
    } as unknown as MetaToolkitGatewayDeps;
  }

  it('gives the agent the code for a previewed cut (no link), and that code lets the confirm run', async () => {
    const d = deps({ status: 'PREVIEW', preview: 'Lower the daily budget', preview_token: token, spend_cannot_rise: true, review: { title: 'x', rows: [], notes: [] } });
    const result: any = await handleMetaToolkitCall({ authorization: 'Bearer oauth_fixture', toolName: 'meta_ads_write', args: cutArgs }, d);
    expect(result.approval_required).toBe(false);
    expect(result.approval_url).toBeUndefined();
    expect(approvalCodeMatches(getJwtSecret(), 'u1', token, result.approval_code)).toBe(true);
    expect(result.next_step).toMatch(/explicitly approves/);
    expect(result.spend_cannot_rise).toBeUndefined();
    expect(result.review).toBeUndefined();

    await handleMetaToolkitCall(
      { authorization: 'Bearer oauth_fixture', toolName: 'meta_ads_write', args: { ...cutArgs, confirm: true, preview_token: token, approval_code: result.approval_code } },
      d,
    );
    expect((d as any).executeWrite).toHaveBeenLastCalledWith('u1', expect.objectContaining({ confirm: true, preview_token: token }));
    expect(JSON.stringify((d as any).executeWrite.mock.calls.at(-1))).not.toContain('approval_code');
  });

  it('keeps the browser link for anything not marked as a cut', async () => {
    const result: any = await handleMetaToolkitCall(
      { authorization: 'Bearer oauth_fixture', toolName: 'meta_ads_write', args: { ...cutArgs, params: { daily_budget: 31 } } },
      deps({ status: 'PREVIEW', preview: 'Raise the daily budget', preview_token: token }),
    );
    expect(result.approval_required).toBe(true);
    expect(result.approval_url).toMatch(/\/api\/zoma\/approve\?d=/);
    expect(result.approval_code).toBeUndefined();
  });

  it('only the exact previewed cut: the code is bound to that preview token', () => {
    const r: any = withDatabricksApprovalLink({ status: 'PREVIEW', preview_token: token, spend_cannot_rise: true }, 'u1', 'meta_ads_write', {
      now: () => 0, backendUrl: () => 'https://api.example.test', secret: () => 's',
    });
    expect(r.approval_code).toBe(approvalCode('s', 'u1', token));
    expect(approvalCodeMatches('s', 'u1', `${token}x`, r.approval_code)).toBe(false);
    expect(approvalCodeMatches('s', 'u2', token, r.approval_code)).toBe(false);
  });
});
