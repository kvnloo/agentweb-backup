/**
 * ENG-3978: a leads campaign takes an ad set for link clicks or landing page views without a pixel. Nothing measures its leads
 * then, so the preview says so before the user approves. The ad set stays allowed.
 */
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { readBackMetaNode } from '../../services/agentMode/metaToolkitSeams';

const account = { platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } };
const LEADS = { id: '10', name: 'C', status: 'PAUSED', objective: 'OUTCOME_LEADS' };

/** The campaign goes through the real read-back, so a field that it leaves out fails here too. */
function deps(campaign: Record<string, unknown> | null = LEADS) {
  const reader = { listCampaigns: jest.fn(async (_a: string, _t: string, o: { fields?: string[] }) => ({ campaigns: campaign ? [Object.fromEntries(Object.entries(campaign).filter(([k]) => o.fields?.includes(k)))] : [] })), listAdSets: jest.fn(), getAd: jest.fn() };
  return {
    assertReady: jest.fn(async () => undefined),
    listAccounts: jest.fn(async () => [account]),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity_type: string, action: string, account_id: string, _c: any, _s: any, _d: any, params: any) => ({
      awaitingUserConfirmation: true, summary: 'Create', metaWriteDispatch: { entity_type, action, account_id, params },
    })),
    dispatch: jest.fn(async () => ({ result: { success: true, message: 'created' }, createdId: '999' })),
    readBack: jest.fn(async (_u: string, _a: string, entity: string, id: string) => (entity === 'CAMPAIGN' ? readBackMetaNode(reader as any, '111', 'tok', entity, id) : { id, status: 'PAUSED', daily_budget: 20 })),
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
const WARNING = "This ad set is in a leads campaign but has no pixel, so the leads from its ads won't be measured.";
const shown = async (params: Record<string, unknown> = {}, campaign: Record<string, unknown> | null = LEADS) => {
  const answer = await executeMetaToolkitWrite('u1', adSet(params), deps(campaign)) as any;
  expect(answer.status).toBe('PREVIEW');
  return JSON.stringify(answer);
};

describe('ENG-3978 a leads ad set without a pixel', () => {
  it.each(['LINK_CLICKS', 'LANDING_PAGE_VIEWS'])('%s: the preview warns that leads are not measured', async (optimization_goal) => {
    expect(await shown({ optimization_goal })).toContain(WARNING);
  });

  it('also warns when promoted_object names something else than a pixel', async () => {
    expect(await shown({ promoted_object: { page_id: '7' } })).toContain(WARNING);
  });

  it('puts the warning on the approval page too', async () => {
    const answer = await executeMetaToolkitWrite('u1', adSet(), deps()) as any;
    const { preview: _preview, ...rest } = answer;
    expect(JSON.stringify(rest)).toContain(WARNING);
  });

  it('is still created after the approval, with what was sent', async () => {
    const d = deps();
    const { preview_token } = await executeMetaToolkitWrite('u1', adSet(), d) as any;
    expect(await executeMetaToolkitWrite('u1', { ...adSet(), confirm: true, preview_token }, d)).toMatchObject({ success: true });
    expect(d.dispatch).toHaveBeenCalledTimes(1);
    expect(jest.mocked(d.dispatch).mock.calls[0][1].params).toEqual({ ...adSet().params, status: 'PAUSED' });
  });

  it('an approval of a preview without the warning (campaign unreadable) does not count once the campaign is readable', async () => {
    const { preview_token } = await executeMetaToolkitWrite('u1', adSet(), deps(null)) as any;
    const d = deps();
    const answer = await executeMetaToolkitWrite('u1', { ...adSet(), confirm: true, preview_token }, d) as any;
    expect(answer.status).toBe('PREVIEW_MISMATCH');
    expect(answer.preview).toContain(WARNING);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['a pixel', { promoted_object: { pixel_id: '5', custom_event_type: 'LEAD' } }, LEADS],
    ['a custom conversion', { promoted_object: { custom_conversion_id: '6' } }, LEADS],
    ['a traffic campaign', {}, { ...LEADS, objective: 'OUTCOME_TRAFFIC' }],
    ['a campaign that could not be read', {}, null],
  ])('no warning with %s', async (_what, params, campaign) => {
    expect(await shown(params, campaign)).not.toContain('measured');
  });
});
