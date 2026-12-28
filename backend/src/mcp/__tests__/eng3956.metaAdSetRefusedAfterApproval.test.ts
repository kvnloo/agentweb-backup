/**
 * ENG-3956: two kinds of new Meta ad set got a preview although Meta refuses them after the approval.
 * Meta's answers come from validate_only calls on our own ad account on 2026-12-28 (100/2446167 and 100/1885760).
 */
import { buildListResult } from '../../services/agentMode/metaListScope';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';

const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };
const OWN = { id: '10', name: 'C', status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' };
const CBO = { ...OWN, daily_budget: '5000', bid_strategy: 'LOWEST_COST_WITHOUT_CAP' };
/** Built by the same helper as the real list, so a renamed field fails here too. */
const list = (g: unknown[], truncated = false) => buildListResult({ payloadKey: 'adSets', payload: g.map((optimization_goal, i) => ({ id: String(i), optimization_goal })), message: '', truncated });
const goals = (...g: unknown[]) => list(g);

function deps(campaign: Record<string, unknown>, read: () => any = () => goals()) {
  return {
    assertReady: jest.fn(async () => undefined),
    listAccounts: jest.fn(async () => [account]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity_type: string, action: string, account_id: string, _c: any, _s: any, _d: any, params: any) => ({
      awaitingUserConfirmation: true, summary: 'Create', metaWriteDispatch: { entity_type, action, account_id, params },
    })),
    dispatch: jest.fn(),
    readBack: jest.fn(async () => campaign),
    listAdSetGoals: jest.fn(async () => read()),
    assertCreativeOwned: jest.fn(),
    spendCeilingPolicy: () => null,
    secret: () => 's',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
  } as unknown as MetaToolkitWriteDeps & Record<string, jest.Mock>;
}

const adSet = (params: Record<string, unknown> = {}) => ({
  entity_type: 'AD_SET', action: 'CREATE', account_id: '111', campaign_id: '10',
  params: { name: 'S', billing_event: 'IMPRESSIONS', optimization_goal: 'LINK_CLICKS', targeting: { geo_locations: { countries: ['US'] } }, ...params },
});
const run = (params: Record<string, unknown>, d: MetaToolkitWriteDeps) => executeMetaToolkitWrite('u1', adSet(params), d);

describe('ENG-3956 a cost cap billed per link click', () => {
  it('is refused before the preview and names the billing event that works', async () => {
    await expect(run({ daily_budget: 20, billing_event: 'LINK_CLICKS', bid_strategy: 'COST_CAP', bid_amount: 2 }, deps(OWN)))
      .rejects.toThrow('Not prepared, nothing was sent to Meta: Meta takes COST_CAP only with billing_event "IMPRESSIONS", not "LINK_CLICKS".');
  });

  it.each([
    ['a cost cap billed by impressions', { bid_strategy: 'COST_CAP', bid_amount: 2 }],
    ['a bid cap billed per link click', { billing_event: 'LINK_CLICKS', bid_strategy: 'LOWEST_COST_WITH_BID_CAP', bid_amount: 2 }],
    ['no cap, billed per link click', { billing_event: 'LINK_CLICKS' }],
  ])('still previews %s', async (_what, params) => {
    expect(await run({ daily_budget: 20, ...params }, deps(OWN))).toMatchObject({ status: 'PREVIEW' });
  });
});

describe('ENG-3956 another goal than the ad sets of a lowest cost campaign with its own budget', () => {
  it('is refused before the preview and names the goal in use', async () => {
    const d = deps(CBO, () => goals('LANDING_PAGE_VIEWS', 'LANDING_PAGE_VIEWS'));
    await expect(run({}, d)).rejects.toThrow('the ad sets in campaign 10 use optimization goal "LANDING_PAGE_VIEWS"');
    expect(d.listAdSetGoals).toHaveBeenCalledWith('u1', '111', '10');
  });

  it('is refused with a lifetime budget too', async () => {
    await expect(run({}, deps({ ...CBO, daily_budget: undefined, lifetime_budget: '50000' }, () => goals('LANDING_PAGE_VIEWS')))).rejects.toThrow('use optimization goal "LANDING_PAGE_VIEWS"');
  });

  it.each<[string, () => any]>([
    ['the same goal', () => goals('LINK_CLICKS')],
    ['no ad sets yet', () => goals()],
    ['ad sets with different goals', () => goals('LANDING_PAGE_VIEWS', 'LINK_CLICKS')],
    ['an ad set without a goal', () => goals('LANDING_PAGE_VIEWS', undefined)],
    ['an incomplete list', () => list(['LANDING_PAGE_VIEWS'], true)],
    ['a failed read', () => ({ success: false, error: 'x' })],
    ['a read that throws', () => { throw new Error('x'); }],
  ])('still previews with %s', async (_what, read) => {
    expect(await run({}, deps(CBO, read))).toMatchObject({ status: 'PREVIEW' });
  });

  it.each([
    ['without its own budget', OWN, { daily_budget: 20 }],
    ['with a bid cap', { ...CBO, bid_strategy: 'LOWEST_COST_WITH_BID_CAP' }, {}],
  ])('does not read the ad sets of a campaign %s', async (_what, campaign, params) => {
    const d = deps(campaign, () => goals('LANDING_PAGE_VIEWS'));
    expect(await run(params, d)).toMatchObject({ status: 'PREVIEW' });
    expect(d.listAdSetGoals).not.toHaveBeenCalled();
  });
});
