process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  const actual = jest.requireActual('../mcp/zomaOnboarding');
  return { ...actual, assertZomaWriteReady: jest.fn() };
});

import { executeMetaToolkitWrite, metaWriteToCampaignChanges, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';

const NOW = 1_800_000_000_000;
const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };

function makeDeps(over: Partial<MetaToolkitWriteDeps> = {}) {
  const deps: MetaToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([account]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => {
      const out = { ...params };
      if (params.daily_budget !== undefined) out.daily_budget = Math.round(params.daily_budget * 100);
      return { params: out, currency: 'USD', confirmation: '' };
    }),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, c?: string, as?: string, ad?: string, params?: any) => ({
      success: true, awaitingUserConfirmation: true, summary: `${action} ${entity}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, resolvedAccountId: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch: jest.fn().mockResolvedValue({ result: { success: true }, createdId: '999' }),
    readBack: jest.fn().mockResolvedValue({ id: '999', status: 'PAUSED', daily_budget: '5000', bid_strategy: 'LOWEST_COST_WITH_BID_CAP' }),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    ...over,
  };
  return deps;
}
const upd = (params: any) => ({ entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '999', params });

describe('ENG-3267 shadow risk classification on Meta write previews', () => {
  it('maps UPDATE fields to change kinds; unreadable prior budget counts as increase', () => {
    const kinds = (p: any, prior: any = { daily_budget: '5000' }) => metaWriteToCampaignChanges('u1', '111', 'AD_SET', 'UPDATE', '9', p, prior).map((c) => `${c.kind}:${c.field}`);
    expect(kinds({ status: 'PAUSED' })).toEqual(['pause:status']);
    expect(kinds({ status: 'ACTIVE' })).toEqual(['activation:status']);
    expect(kinds({ daily_budget: 4000 })).toEqual(['budget_decrease:daily_budget']);
    expect(kinds({ daily_budget: 6000 })).toEqual(['budget_increase:daily_budget']);
    expect(kinds({ daily_budget: 4000 }, null)).toEqual(['budget_increase:daily_budget']);
    expect(kinds({ bid_amount: 100, bid_strategy: 'COST_CAP' })).toEqual(['bid_adjustment:bid_amount', 'bid_adjustment:bid_strategy']);
    expect(kinds({ targeting: {} })).toEqual(['targeting:targeting']);
    expect(kinds({ creative_id: '1', name: 'x' })).toEqual(['creative_copy_edit:creative_id', 'creative_copy_edit:name']);
    expect(kinds({ end_time: '2027-01-01' })).toEqual(['activation:end_time']);
    expect(metaWriteToCampaignChanges('u1', '111', 'CAMPAIGN', 'CREATE', undefined, { daily_budget: 1 }, null)).toEqual([]);
  });

  it('classifies on PREVIEW with the response unchanged, and never on confirm', async () => {
    const shadowClassify = jest.fn();
    const plain: any = await executeMetaToolkitWrite('u1', upd({ daily_budget: 80 }), makeDeps());
    const deps = makeDeps({ shadowClassify });
    const preview: any = await executeMetaToolkitWrite('u1', upd({ daily_budget: 80 }), deps);
    expect(preview).toEqual(plain);
    expect(shadowClassify).toHaveBeenCalledTimes(1);
    const [change, c] = shadowClassify.mock.calls[0];
    expect(change).toMatchObject({ provider: 'meta', kind: 'budget_increase', field: 'daily_budget', value: 8000, objectId: '111:CAMPAIGN:999' });
    expect(c.decision).not.toBe('execute');
    shadowClassify.mockClear();
    await executeMetaToolkitWrite('u1', { ...upd({ daily_budget: 80 }), confirm: true, preview_token: preview.preview_token }, deps);
    expect(shadowClassify).not.toHaveBeenCalled();
  });

  it('a throwing or rejecting classifier never breaks the preview, per change', async () => {
    const seen: string[] = [];
    const shadowClassify = jest.fn((ch: any) => {
      seen.push(ch.field);
      if (ch.field === 'status') throw new Error('boom');
      return Promise.reject(new Error('async boom'));
    });
    const res: any = await executeMetaToolkitWrite('u1', upd({ status: 'PAUSED', name: 'Renamed' }), makeDeps({ shadowClassify }));
    expect(res.status).toBe('PREVIEW');
    expect(seen).toEqual(['status', 'name']);
  });
});
