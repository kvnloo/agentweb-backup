/**
 * ENG-3950: a new Meta ad set that the create refuses must be refused before the preview. The preview and the create share
 * applyMetaAdSetCreateRules; the refusals themselves are covered by agentModeService.metaValidation.test.ts.
 */
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { readBackMetaNode } from '../../services/agentMode/metaToolkitSeams';

const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };
const TRAFFIC = { id: '10', name: 'C', status: 'PAUSED', objective: 'OUTCOME_TRAFFIC' };

/** The campaign goes through the real read-back, so a field that it leaves out fails here too. */
function deps(campaign: Record<string, unknown> | null = TRAFFIC) {
  const reader = { listCampaigns: jest.fn(async (_a: string, _t: string, o: { fields?: string[] }) => ({ campaigns: campaign ? [Object.fromEntries(Object.entries(campaign).filter(([k]) => o.fields?.includes(k)))] : [] })), listAdSets: jest.fn(), getAd: jest.fn() };
  return {
    assertReady: jest.fn(async () => undefined),
    listAccounts: jest.fn(async () => [account]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity_type: string, action: string, account_id: string, _c: any, _s: any, _d: any, params: any) => ({
      awaitingUserConfirmation: true, summary: 'Create', metaWriteDispatch: { entity_type, action, account_id, params },
    })),
    dispatch: jest.fn(async () => ({ result: { success: true, message: 'created' }, createdId: '999' })),
    readBack: jest.fn(async (_u: string, _a: string, entity: string, id: string) => (entity === 'CAMPAIGN' ? readBackMetaNode(reader as any, '111', 'tok', entity, id) : { id, status: 'PAUSED' })),
    assertCreativeOwned: jest.fn(),
    spendCeilingPolicy: () => null,
    secret: () => 's',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
  } as unknown as MetaToolkitWriteDeps & Record<string, jest.Mock>;
}

const adSet = (params: Record<string, unknown> = {}) => ({
  entity_type: 'AD_SET', action: 'CREATE', account_id: '111', campaign_id: '10',
  params: { name: 'S', daily_budget: 20, billing_event: 'IMPRESSIONS', optimization_goal: 'LINK_CLICKS', targeting: { geo_locations: { countries: ['US'] } }, ...params },
});
const LIFETIME = { daily_budget: undefined, lifetime_budget: 500, end_time: '2099-03-01T00:00:00-0800' };

describe('ENG-3950 the rules of the ad set create run before the preview', () => {
  it.each([
    ['no budget', { daily_budget: undefined }, 'Either daily_budget or lifetime_budget must be provided'],
    ['a lifetime budget without an end', { ...LIFETIME, end_time: undefined }, 'end_time is required when using a lifetime_budget.'],
    ['an end in the past', { end_time: '2020-01-01T00:00:00-0800' }, 'start_time must be strictly before end_time.'],
    ['a goal that does not fit the objective', { optimization_goal: 'REACH' }, 'Optimization goal "REACH" is not compatible with campaign objective "OUTCOME_TRAFFIC"'],
    ['a cap without a bid', { bid_strategy: 'COST_CAP' }, 'bid_amount is required for COST_CAP strategy.'],
    ['no location', { targeting: { age_min: 20 } }, 'targeting.geo_locations is required and cannot be empty.'],
  ])('refuses %s', async (_what, params, message) => {
    await expect(executeMetaToolkitWrite('u1', adSet(params), deps())).rejects.toThrow(`Not prepared, nothing was sent to Meta: ${message}`);
  });

  it('sends an accepted ad set as it was given, without the defaults the rules fill in', async () => {
    const d = deps();
    const args = adSet({ ...LIFETIME, adset_schedule: [{ start_minute: 0, end_minute: 60, days: [1] }] });
    const { preview_token } = await executeMetaToolkitWrite('u1', args, d) as any;
    await executeMetaToolkitWrite('u1', { ...args, confirm: true, preview_token }, d);
    expect(d.dispatch).toHaveBeenCalledTimes(1);
    expect(jest.mocked(d.dispatch).mock.calls[0][1].params).toEqual({ ...args.params, status: 'PAUSED' });
  });

  it('previews as before when the campaign could not be read', async () => {
    expect(await executeMetaToolkitWrite('u1', adSet({ optimization_goal: 'REACH' }), deps(null))).toMatchObject({ status: 'PREVIEW' });
  });
});
