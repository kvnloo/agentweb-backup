/**
 * ENG-3719 — the preview of a new Meta campaign, ad set or ad shows every value in full and doesn't say that
 * something is replaced. The summary comes from the real shared gate (buildMetaWriteConfirmation), which cuts it.
 */
jest.mock('../mcp/zomaOnboarding', () => ({
  ...jest.requireActual('../mcp/zomaOnboarding'),
  assertZomaWriteReady: jest.fn(),
}));

import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../mcp/metaToolkitWrites';
import { agentModeService } from '../services/agentModeService';
import { metaService, normalizeMetaMoney } from '../services/metaService';

const LONG = {
  geo_locations: { countries: ['US', 'CA', 'GB', 'AU', 'NZ', 'IE'], location_types: ['home', 'recent'] },
  age_min: 30, age_max: 50, excluded_custom_audiences: [{ id: '777' }],
  publisher_platforms: ['facebook', 'instagram'], targeting_automation: { advantage_audience: 1 },
};
const SHORT = { geo_locations: { countries: ['US'] } };
const REPLACED = /replaced|replaces|anything not in it is removed/i;

function makeDeps(prior: Record<string, any> | null = null) {
  const deps: MetaToolkitWriteDeps = {
    assertReady: async () => undefined,
    listAccounts: async () => [{ platform: 'meta', account_id: 'act_111', config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', granted_scopes: ['ads_read', 'ads_management'] } }] as any,
    previewMoney: async (_u, _a, params) => {
      const m = normalizeMetaMoney(params.daily_budget, 'USD');
      return { params: { ...params, daily_budget: m.minorUnits }, currency: 'USD', confirmation: ` (money submitted: daily_budget: ${m.description})` };
    },
    preview: async (userId, entity, action, accountId, c, as, ad, params) => ({
      awaitingUserConfirmation: true,
      summary: (await (agentModeService as any).buildMetaWriteConfirmation(userId, entity, action, accountId, c, as, ad, params)).summary,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    }),
    dispatch: jest.fn(),
    readBack: async () => prior,
    assertCreativeOwned: async () => undefined,
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => 1_800_000_000_000,
    consumedTokens: new Map(),
  };
  return deps;
}

const adSet = (params: any) => ({
  entity_type: 'AD_SET', action: 'CREATE', account_id: '111', campaign_id: '9',
  params: { name: 'Leads', optimization_goal: 'LINK_CLICKS', billing_event: 'IMPRESSIONS', ...params },
});

describe('ENG-3719 preview of a Meta CREATE', () => {
  beforeEach(() => {
    jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '111', accessToken: 'tok' } as never);
    jest.spyOn(metaService, 'getCampaign').mockResolvedValue({ id: '9', name: 'Spring' } as never);
    jest.spyOn(metaService, 'getAdSet').mockResolvedValue({ id: '5', name: 'Old' } as never);
    jest.spyOn(metaService, 'getAdAccountCurrency').mockResolvedValue('USD' as never);
  });
  afterEach(() => jest.restoreAllMocks());

  it('shows long targeting in full, and does not say it replaces anything', async () => {
    const preview: any = await executeMetaToolkitWrite('u1', adSet({ targeting: LONG }), makeDeps());
    expect(preview.preview).toContain(`targeting in full: ${JSON.stringify(LONG)}`);
    expect(preview.preview).not.toMatch(REPLACED);
  });

  it('does not repeat a value the summary already shows in full', async () => {
    const preview: any = await executeMetaToolkitWrite('u1', adSet({ targeting: SHORT }), makeDeps());
    expect(preview.preview).toContain(`targeting → ${JSON.stringify(SHORT)}`);
    expect(preview.preview).not.toMatch(/in full/);
    expect(preview.preview).not.toMatch(REPLACED);
  });

  it('does not call an empty value cut off', async () => {
    const preview: any = await executeMetaToolkitWrite('u1', adSet({ targeting: SHORT, destination_type: '' }), makeDeps());
    expect(preview.preview).toContain('destination_type → ');
    expect(preview.preview).not.toMatch(/in full/);
  });

  it('the approval page shows the new budget alone and no replaced targeting', async () => {
    const preview: any = await executeMetaToolkitWrite('u1', adSet({ targeting: LONG, daily_budget: 10 }), makeDeps());
    const row = (label: string) => preview.review.rows.find((r: any) => r.label === label)?.value;
    expect(row('Daily budget')).toBe('$10.00');
    expect(row('Targeting')).toMatch(/^US, CA, GB, AU, NZ, IE; ages 30 to 50/);
    expect(preview.review.notes.join(' ')).not.toMatch(REPLACED);
  });

  it('an UPDATE still says that targeting is replaced, in the preview and on the approval page', async () => {
    const args = { entity_type: 'AD_SET', action: 'UPDATE', account_id: '111', ad_set_id: '5', params: { targeting: LONG } };
    const preview: any = await executeMetaToolkitWrite('u1', args, makeDeps({ id: '5', name: 'Old', status: 'PAUSED', targeting: SHORT }));
    expect(preview.preview).toContain(`- targeting: ${JSON.stringify(SHORT)} → ${JSON.stringify(LONG)}`);
    expect(preview.preview).toContain('Targeting is replaced as a whole');
    expect(preview.preview).not.toMatch(/in full/);
    expect(preview.review.rows).toContainEqual({ label: 'Targeting', value: expect.stringMatching(/^Replaced with: US, CA/) });
    expect(preview.review.notes.join(' ')).toMatch(REPLACED);
  });
});
