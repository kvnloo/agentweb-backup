/**
 * ENG-3956: four kinds of new Meta ad set got a preview although Meta refuses them after the approval.
 * Meta's answers come from validate_only calls on our own ad account on 2026-12-28 (100/2446167, 100/1885760, 100/1815430, 100/1487793).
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

describe('ENG-3956 website conversions without a promoted object', () => {
  const LEADS = { ...OWN, objective: 'OUTCOME_LEADS' };
  it.each([['none', undefined], ['an empty one', {}]])('are refused before the preview with %s', async (_what, promoted_object) => {
    await expect(run({ daily_budget: 20, optimization_goal: 'OFFSITE_CONVERSIONS', promoted_object }, deps(LEADS))).rejects.toThrow('"OFFSITE_CONVERSIONS" needs a promoted_object');
  });

  it('are previewed with a pixel and an event', async () => {
    expect(await run({ daily_budget: 20, optimization_goal: 'OFFSITE_CONVERSIONS', promoted_object: { pixel_id: '5', custom_event_type: 'LEAD' } }, deps(LEADS))).toMatchObject({ status: 'PREVIEW' });
  });
});

describe('ENG-3956 a daily budget that runs less than 24 hours', () => {
  const at = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['ends too soon', { daily_budget: 20, end_time: at(23) }, OWN],
    ['started days ago but ends too soon', { daily_budget: 20, start_time: at(-72), end_time: at(10) }, OWN],
    ['starts later and ends too soon', { daily_budget: 20, start_time: at(48), end_time: at(60) }, OWN],
    ['uses the daily budget of its campaign', { end_time: at(10) }, CBO],
  ])('is refused before the preview when it %s', async (_what, params, campaign) => {
    await expect(run(params, deps(campaign))).rejects.toThrow('An ad set with a daily budget must run for at least 24 hours');
  });

  /** The wall clock time in `timeZone`, `hours` from now, written without an offset. */
  const local = (hours: number, timeZone: string) => new Date(Date.now() + hours * 3_600_000).toLocaleString('sv-SE', { timeZone }).replace(' ', 'T');
  const inZone = (campaign: Record<string, unknown>, timezone_name: string) =>
    ({ ...deps(campaign), listAccounts: async () => [{ ...account, config: { ...account.config, timezone_name } }] }) as unknown as MetaToolkitWriteDeps;

  // Meta reads a time without an offset in the ad account's time zone; the server's clock must not decide.
  it.each<[string, string, Record<string, unknown>, Record<string, unknown>]>([
    ['an end 28 hours away', 'America/Los_Angeles', { daily_budget: 20, end_time: local(28, 'America/Los_Angeles') }, OWN],
    ['an end 28 hours away on the budget of the campaign', 'America/Los_Angeles', { end_time: local(28, 'America/Los_Angeles') }, CBO],
    ['a start whose end, with an offset, is 26 hours later', 'Asia/Kolkata', { daily_budget: 20, start_time: local(48, 'Asia/Kolkata'), end_time: at(74) }, OWN],
  ])('leaves %s to Meta when the time has no offset (%s account)', async (_what, zone, params, campaign) => {
    expect(await run(params, inZone(campaign, zone))).toMatchObject({ status: 'PREVIEW' });
  });

  it('still refuses an end 10 hours away with the offset of a Los Angeles account', async () => {
    const end_time = new Date(Date.now() + 2 * 3_600_000).toISOString().replace(/\.\d+Z$/, '-08:00');
    await expect(run({ daily_budget: 20, end_time }, inZone(OWN, 'America/Los_Angeles'))).rejects.toThrow('must run for at least 24 hours');
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['a daily budget for more than a day', { daily_budget: 20, end_time: at(26) }, OWN],
    ['a daily budget without an end', { daily_budget: 20 }, OWN],
    ['the lifetime budget of the campaign', { end_time: at(10) }, { ...CBO, daily_budget: '0', lifetime_budget: '50000' }],
  ])('still previews %s', async (_what, params, campaign) => {
    expect(await run(params, deps(campaign))).toMatchObject({ status: 'PREVIEW' });
  });
});
