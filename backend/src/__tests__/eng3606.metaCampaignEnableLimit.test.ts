/** ENG-3606: turning on a Meta campaign checks the spend limit, as turning on an ad set does. */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';

const LIMIT = { maxDailyBudget: 50000, maxChangeRatio: 2 };
const args = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '111', campaign_id: '9', params: { status: 'ACTIVE' } };

function setup(campaign: Record<string, any> | null, adSets: any[] | Error = [], over: Partial<MetaToolkitWriteDeps> = {}, truncated = false) {
  const state = { campaign: campaign && { id: '9', status: 'PAUSED', ...campaign }, adSets };
  const dispatch = jest.fn(async () => {
    state.campaign!.status = 'ACTIVE';
    return { success: true, result: { success: true } };
  });
  const listAdSets = jest.fn(async () => {
    if (state.adSets instanceof Error) throw state.adSets;
    return { adSets: state.adSets.map((s) => ({ ...s })), truncated };
  });
  const deps: MetaToolkitWriteDeps = {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_management'] } }]),
    previewMoney: jest.fn(),
    preview: jest.fn().mockResolvedValue({ awaitingUserConfirmation: true, summary: 'Enable', metaWriteDispatch: {} }),
    dispatch,
    readBack: jest.fn(async () => (state.campaign ? { ...state.campaign } : null)),
    listAdSets,
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    spendCeilingPolicy: () => LIMIT,
    secret: () => 'test-secret',
    now: () => 1800000000000,
    consumedTokens: new Map<string, number>(),
    ...over,
  };
  const run = (extra = {}) => executeMetaToolkitWrite('u', { ...args, ...extra }, deps) as Promise<any>;
  const confirm = async () => run({ confirm: true, preview_token: (await run()).preview_token });
  return { state, dispatch, listAdSets, run, confirm };
}

describe('ENG-3606 Meta campaign enable and the spend limit', () => {
  it('refuses a campaign whose own daily budget is over the limit', async () => {
    const f = setup({ daily_budget: '500000' });
    await expect(f.run()).rejects.toThrow(/Enabling this campaign .*exceeds this account's max daily budget/);
    await expect(f.run({ confirm: true })).rejects.toThrow(/exceeds/);
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('a wrong id is reported as not found, not as a budget that could not be read (ENG-3830)', async () => {
    const f = setup(null, [], { readEntity: async () => null });
    await expect(f.run()).rejects.toThrow('CAMPAIGN 9 was not found in ad account 111. Nothing was changed.');
  });

  it('refuses when a running ad set is over the limit, and names it', async () => {
    const f = setup({ daily_budget: '0' }, [{ id: '1', name: 'Small', status: 'ACTIVE', daily_budget: '1000' }, { id: '2', name: 'Big', status: 'ACTIVE', daily_budget: '60000' }]);
    await expect(f.run()).rejects.toThrow(/ad set "Big" \(2\).*exceeds/);
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('checks each budget on its own and ignores ad sets that are not running', async () => {
    const f = setup({}, [
      { id: '1', status: 'ACTIVE', daily_budget: '40000' }, { id: '2', status: 'ACTIVE', daily_budget: '40000' },
      { id: '3', status: 'PAUSED', daily_budget: '900000' }, { id: '4', status: 'ACTIVE', daily_budget: '0' },
    ]);
    await expect(f.confirm()).resolves.toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(f.dispatch).toHaveBeenCalledTimes(1);
  });

  it('turns on a campaign within the limit without reading its ad sets', async () => {
    const f = setup({ daily_budget: '50000' });
    await expect(f.confirm()).resolves.toMatchObject({ success: true });
    expect(f.listAdSets).not.toHaveBeenCalled();
  });

  it('still allows a campaign with only a lifetime budget', async () => {
    await expect(setup({ lifetime_budget: '900000' }).confirm()).resolves.toMatchObject({ success: true });
  });

  it.each([
    ['the campaign', setup(null)],
    ['its ad sets', setup({}, new Error('Meta 500'))],
    ['all of its ad sets', setup({}, [], {}, true)],
  ])('refuses when %s cannot be read', async (_what, f) => {
    await expect(f.run()).rejects.toThrow(/could not be evaluated/);
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('checks again at confirm, and a budget changed after the preview needs a new one', async () => {
    const f = setup({}, [{ id: '1', status: 'ACTIVE', daily_budget: '1000' }]);
    const { preview_token } = await f.run();
    (f.state.adSets as any[])[0].daily_budget = '2000';
    await expect(f.run({ confirm: true, preview_token })).resolves.toMatchObject({ status: 'PREVIEW_MISMATCH' });
    (f.state.adSets as any[])[0].daily_budget = '60000';
    await expect(f.run({ confirm: true, preview_token })).rejects.toThrow(/exceeds/);
    expect(f.dispatch).not.toHaveBeenCalled();
  });

  it('changes nothing without a limit, or when the campaign is paused', async () => {
    const none = setup({ daily_budget: '500000' }, [], { spendCeilingPolicy: () => null });
    await expect(none.confirm()).resolves.toMatchObject({ success: true });
    const pause = setup({ daily_budget: '500000', status: 'ACTIVE' });
    await expect(pause.run({ params: { status: 'PAUSED' } })).resolves.toMatchObject({ status: 'PREVIEW' });
    expect(none.listAdSets).not.toHaveBeenCalled();
    expect(pause.listAdSets).not.toHaveBeenCalled();
  });
});
