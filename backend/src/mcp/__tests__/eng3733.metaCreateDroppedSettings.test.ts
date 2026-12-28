/**
 * ENG-3733: the preview of a new Meta ad set or ad may only show what is sent to Meta. A spend_cap, a frequency cap and, under a campaign
 * with its own budget, a daily budget were previewed, approved and then dropped.
 */
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { metaService } from '../../services/metaService';

const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };

function deps(campaign: Record<string, unknown> | Error | null = { id: '10' }) {
  return {
    assertReady: jest.fn(async () => undefined),
    listAccounts: jest.fn(async () => [account]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity_type: string, action: string, account_id: string, _c: any, _s: any, _d: any, params: any) => ({
      awaitingUserConfirmation: true, summary: `Create ${JSON.stringify(params)}`, metaWriteDispatch: { entity_type, action, account_id, params },
    })),
    dispatch: jest.fn(),
    readBack: jest.fn(async () => { if (campaign instanceof Error) throw campaign; return campaign; }),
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
const ad = (params: Record<string, unknown> = {}) => ({ entity_type: 'AD', action: 'CREATE', account_id: '111', ad_set_id: '20', params: { name: 'A', creative_id: '5', ...params } });

/** Every setting an ad set create takes, each with a value. */
const ALL_AD_SET = {
  daily_budget: 5, lifetime_budget: 50, bid_strategy: 'COST_CAP', bid_amount: 1, status: 'PAUSED', start_time: '2027-01-05T00:00:00-0800', end_time: '2027-01-31T00:00:00-0800',
  promoted_object: { page_id: '1' }, destination_type: 'WEBSITE', adset_schedule: [{ start_minute: 0, end_minute: 60, days: [1] }], pacing_type: ['day_parting'],
};

describe('ENG-3733 a new ad set or ad with a setting that is never sent', () => {
  it.each([
    ['spend_cap', adSet({ daily_budget: 5, spend_cap: 50 }), 'spend_cap'],
    ['a frequency cap', adSet({ daily_budget: 5, frequency_control_specs: [{ event: 'IMPRESSIONS', interval_days: 7, max_frequency: 2 }] }), 'frequency_control_specs'],
    ['a link on an ad', ad({ link_url: 'https://example.com' }), 'link_url'],
    ['a budget on an ad', ad({ daily_budget: 5 }), 'daily_budget'],
  ])('is refused before the preview: %s', async (_what, args, field) => {
    const d = deps();
    await expect(executeMetaToolkitWrite('u1', args, d)).rejects.toThrow(new RegExp(`${args.entity_type} CREATE via the Meta Toolkit can set only: .*Not allowed: ${field}\\.`));
    expect(d.preview).not.toHaveBeenCalled();
    expect(d.readBack).not.toHaveBeenCalled();
  });

  it('still previews every setting it sends, and ignores empty ones', async () => {
    const d = deps();
    expect(await executeMetaToolkitWrite('u1', adSet({ ...ALL_AD_SET, campaign_objective: 'OUTCOME_TRAFFIC', spend_cap: null, frequency_control_specs: [] }), d)).toMatchObject({ status: 'PREVIEW' });
    expect(await executeMetaToolkitWrite('u1', ad({ status: 'PAUSED', adset_id: '20', link_url: '' }), d)).toMatchObject({ status: 'PREVIEW' });
  });

  it('allows exactly the settings that createAdSet hands to Meta', async () => {
    const refused = await executeMetaToolkitWrite('u1', adSet({ x: 1 }), deps()).catch((e: Error) => e.message);
    const offered = /can set only: (.*)\. Not allowed/.exec(String(refused))![1].split(', ');
    const sent = jest.fn(async (_fields: string[], _params: Record<string, unknown>) => ({ _data: {} }));
    const sdk = jest.requireActual('facebook-nodejs-business-sdk');
    const spy = jest.spyOn(sdk.AdAccount.prototype, 'createAdSet').mockImplementation(sent as any);
    try {
      await metaService.createAdSet('111', 'tok', { ...adSet(ALL_AD_SET).params, campaign_id: '10' } as any);
    } finally {
      spy.mockRestore();
    }
    expect(offered.sort()).toEqual(Object.keys(sent.mock.calls[0][1]).filter((k) => k !== 'campaign_id').sort());
  });
});

describe("ENG-3733 a new ad set's own budget", () => {
  it.each([
    ['daily_budget', { id: '10', daily_budget: '30000' }],
    ['lifetime_budget', { id: '10', lifetime_budget: '90000' }],
  ])('is refused when the campaign has a budget (%s)', async (field, campaign) => {
    const d = deps(campaign);
    await expect(executeMetaToolkitWrite('u1', adSet({ [field]: 5 }), d)).rejects.toThrow(`Campaign 10 has its own budget, which its ad sets share, so a new ad set there can't have ${field}.`);
    expect(d.readBack).toHaveBeenCalledWith('u1', '111', 'CAMPAIGN', '10');
    expect(d.preview).not.toHaveBeenCalled();
  });

  it.each([
    ['the campaign has no budget', { id: '10', daily_budget: '0' }],
    ['the campaign could not be read', new Error('Meta is down')],
  ])('is previewed when %s', async (_what, campaign) => {
    expect(await executeMetaToolkitWrite('u1', adSet({ daily_budget: 5 }), deps(campaign))).toMatchObject({ status: 'PREVIEW' });
  });

  it('a repeat confirm answers with the ad set that was created, also when the campaign got a budget since', async () => {
    const d = deps();
    const args = adSet({ daily_budget: 5 });
    const { preview_token } = await executeMetaToolkitWrite('u1', args, d) as any;
    jest.mocked(d.dispatch).mockResolvedValue({ result: { success: true, message: 'created' }, createdId: '999' });
    jest.mocked(d.readBack).mockImplementation(async (_u: string, _a: string, entity: string) => (entity === 'CAMPAIGN' ? { id: '10' } : { id: '999', status: 'PAUSED', daily_budget: 5 }));
    const first = await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token }, d);
    jest.mocked(d.readBack).mockResolvedValue({ id: '10', daily_budget: '30000' });
    const again = await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token }, d);
    expect(first).toMatchObject({ id: '999' });
    expect(again).toMatchObject({ id: '999' });
    expect(d.dispatch).toHaveBeenCalledTimes(1);
  });

  it('previews an ad set without its own budget under a campaign that has one', async () => {
    const d = deps({ id: '10', daily_budget: '30000', objective: 'OUTCOME_TRAFFIC' });
    expect(await executeMetaToolkitWrite('u1', adSet(), d)).toMatchObject({ status: 'PREVIEW' });
  });
});
