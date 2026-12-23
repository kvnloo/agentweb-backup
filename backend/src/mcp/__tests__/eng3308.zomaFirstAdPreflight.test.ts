process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'eng-3308-test-secret';
/**
 * ENG-3308 (child of ENG-2879): fresh-account first-ad progression, mock-only.
 *   unlinked account -> connected with missing prerequisites -> valid preflight -> first-ad preview/confirm.
 *  1. each stage runs through the real readiness + write gate with mocked upstreams (no network).
 *  2. each missing prerequisite is a structured, non-500 refusal/guidance naming what is missing and the next action.
 *  3. preview never dispatches; the first confirmed CREATE is PAUSED and never an activation.
 */
jest.mock('../../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: {} }));
jest.mock('../../services/journeyTracking', () => ({ aliasJourney: jest.fn(), anonymousSetupId: (id: string) => id, trackJourney: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), noteSignup: jest.fn(), zomaMilestone: jest.fn() }));

import { assertZomaWriteReady, getZomaReadiness, type ZomaOnboardingDeps } from '../zomaOnboarding';
import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { MetaToolkitRefusal } from '../metaToolkitErrors';

const NOW = 1_800_000_000_000;
const CONNECT = 'https://www.facebook.com/v25.0/dialog/oauth?state=s';
const CARD = 'https://checkout.stripe.test/setup';

const metaAccount = (over: any = {}) => ({
  platform: 'meta',
  account_id: 'act_111',
  account_name: 'Fresh Co',
  config: { account_type: 'ad_account', access_token: 'tok', ad_account_id: '111', currency: 'USD', granted_scopes: ['ads_read', 'ads_management'], ...over },
});

interface World { accounts: any[]; card: boolean; experience: string | null }

function onboardingDeps(w: World): ZomaOnboardingDeps & Record<string, jest.Mock> {
  return {
    getUser: jest.fn(async () => ({ userId: 'u1', email: 'new@fresh.co', zomaAdsExperience: w.experience })),
    listAccounts: jest.fn(async () => w.accounts),
    findLiveCustomerId: jest.fn().mockResolvedValue('cus_1'),
    createCustomerForUser: jest.fn().mockResolvedValue('cus_1'),
    resolvePaymentMethod: jest.fn(async () => ({ hasPaymentMethod: w.card })),
    createPaymentMethodSetupSession: jest.fn().mockResolvedValue({ url: CARD }),
    buildMetaConnectUrl: jest.fn().mockResolvedValue(CONNECT),
    googleEnabled: () => false,
    xAdsEnabled: () => false,
    linkedInAdsEnabled: () => false,
    pagesUrl: () => 'https://api.agentweb.test',
    now: () => NOW,
    getUsage: jest.fn(),
  } as any;
}

function writeDeps(w: World): MetaToolkitWriteDeps & { dispatch: jest.MockedFunction<MetaToolkitWriteDeps['dispatch']> } {
  const od = onboardingDeps(w);
  return {
    assertReady: jest.fn((userId: string) => assertZomaWriteReady(userId, od)),
    listAccounts: jest.fn(async () => w.accounts),
    previewMoney: jest.fn(async (_u: string, _a: string, params: any) => ({ params, currency: 'USD', confirmation: '' })),
    preview: jest.fn(async (_u: string, entity: string, action: string, accountId: string, c?: string, as?: string, ad?: string, params?: any) => ({
      success: true,
      awaitingUserConfirmation: true,
      summary: `${action} ${entity} on ${accountId}`,
      metaWriteDispatch: { entity_type: entity, action, account_id: accountId, resolvedAccountId: accountId, campaign_id: c, ad_set_id: as, ad_id: ad, params },
    })),
    dispatch: jest.fn<ReturnType<MetaToolkitWriteDeps['dispatch']>, Parameters<MetaToolkitWriteDeps['dispatch']>>()
      .mockResolvedValue({ result: { success: true, message: 'created' }, createdId: '999' }),
    readBack: jest.fn().mockResolvedValue({ id: '999', status: 'PAUSED', effective_status: 'PAUSED', name: 'First Ad Campaign', objective: 'OUTCOME_TRAFFIC' }),
    assertCreativeOwned: jest.fn().mockResolvedValue(undefined),
    connectLink: jest.fn().mockResolvedValue(CONNECT),
    shadowClassify: jest.fn(),
    spendCeilingPolicy: () => null,
    secret: () => 'eng-3308-secret',
    now: () => NOW,
    consumedTokens: new Map(),
  };
}

const firstCampaign = { entity_type: 'CAMPAIGN', action: 'CREATE', account_id: '111', params: { name: 'First Ad Campaign', objective: 'OUTCOME_TRAFFIC' } };

const fetchSpy = jest.fn(() => { throw new Error('live network call attempted'); });
beforeAll(() => { (global as any).fetch = fetchSpy; });
afterEach(() => expect(fetchSpy).not.toHaveBeenCalled());

async function refusal(p: Promise<unknown>): Promise<MetaToolkitRefusal> {
  const err = await p.then(() => null, (e) => e);
  expect(err).toBeInstanceOf(MetaToolkitRefusal); // a typed refusal, never a raw 500-class error
  return err;
}

describe('ENG-3308 fresh-account first-ad progression (mock-only)', () => {
  it('stage 1 unlinked: readiness names Meta connect + card with links; a write is refused, nothing dispatched', async () => {
    const w: World = { accounts: [], card: false, experience: 'runs_ads' };
    const r = await getZomaReadiness('u1', onboardingDeps(w));
    expect(r.writes_enabled).toBe(false);
    expect(r.meta).toMatchObject({ ready: false, link: CONNECT });
    expect(r.payment).toMatchObject({ ready: false, link: CARD });
    expect(r.next_step).toEqual(expect.any(String));
    expect(r.blocker).toBeNull();

    const d = writeDeps(w);
    const e = await refusal(executeMetaToolkitWrite('u1', firstCampaign, d));
    expect(e.message).toMatch(/payment method/i);
    expect(e.message).toMatch(/zoma_status/);
    expect(d.preview).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('stage 2a card on file but no ad account: refusal names the missing connection and the next action', async () => {
    const w: World = { accounts: [], card: true, experience: 'runs_ads' };
    const r = await getZomaReadiness('u1', onboardingDeps(w));
    expect(r.payment.ready).toBe(true);
    expect(r.meta).toMatchObject({ ready: false, link: CONNECT });
    const d = writeDeps(w);
    const e = await refusal(executeMetaToolkitWrite('u1', firstCampaign, d));
    expect(e.message).toMatch(/No usable .* is connected/);
    expect(e.message).toMatch(/zoma_status for the connect link/);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('stage 2b connected without ads_management: reconnect guidance, write refused before preview', async () => {
    const w: World = { accounts: [metaAccount({ granted_scopes: ['ads_read'] })], card: true, experience: 'runs_ads' };
    const r = await getZomaReadiness('u1', onboardingDeps(w));
    expect(r.writes_enabled).toBe(false);
    expect(r.meta).toMatchObject({ ready: true, reason: 'meta_reconnect_for_changes', reconnect_account_ids: ['111'], link: CONNECT });
    expect(r.next_step).toContain(CONNECT);
    const d = writeDeps(w);
    await refusal(executeMetaToolkitWrite('u1', firstCampaign, d));
    expect(d.preview).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('stage 2c connected without a usable Facebook Page: structured blocker; first AD create refused with a fix link', async () => {
    const w: World = { accounts: [metaAccount({ has_meta_pages: false, meta_page_count: 0, accessible_page_ids: [] })], card: true, experience: 'runs_ads' };
    const r = await getZomaReadiness('u1', onboardingDeps(w));
    expect(r.blocker).toMatchObject({ type: 'meta_page_access', reason: 'no_page_exists', account_ids: ['111'], link: CONNECT });
    expect(r.next_step).toEqual(expect.stringContaining('Create a Facebook Page'));
    const d = writeDeps(w);
    const ad = { entity_type: 'AD', action: 'CREATE', account_id: '111', ad_set_id: '55', params: { name: 'First ad', creative_id: '77' } };
    await refusal(executeMetaToolkitWrite('u1', ad, d));
    expect(d.preview).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('stage 3 valid preflight: readiness is clear and writes are enabled', async () => {
    const w: World = { accounts: [metaAccount({ has_meta_pages: true })], card: true, experience: 'runs_ads' };
    const r = await getZomaReadiness('u1', onboardingDeps(w));
    expect(r).toMatchObject({ writes_enabled: true, blocker: null, next_step: null });
    expect(r.meta).toMatchObject({ ready: true });
    expect(r.meta).not.toHaveProperty('reason');
    await expect(assertZomaWriteReady('u1', onboardingDeps(w))).resolves.toBeUndefined();
  });

  it('stage 4 first-ad preview never dispatches; confirm creates PAUSED and never activates', async () => {
    const w: World = { accounts: [metaAccount({ has_meta_pages: true })], card: true, experience: 'runs_ads' };
    const d = writeDeps(w);
    const preview: any = await executeMetaToolkitWrite('u1', firstCampaign, d);
    expect(preview.status).toBe('PREVIEW');
    expect(preview.preview_token).toEqual(expect.any(String));
    expect(d.dispatch).not.toHaveBeenCalled();

    const done: any = await executeMetaToolkitWrite('u1', { ...firstCampaign, confirm: true, preview_token: preview.preview_token }, d);
    expect(done.success).toBe(true);
    expect(d.dispatch).toHaveBeenCalledTimes(1);
    const sent = d.dispatch.mock.calls[0][1];
    expect(sent.action).toBe('CREATE');
    expect(sent.params?.status).not.toBe('ACTIVE');
    for (const [, call] of d.dispatch.mock.calls) expect(call.action === 'UPDATE' && call.params?.status === 'ACTIVE').toBe(false);
  });

  it('stage 4 guard: an ACTIVE status on the first create is refused, nothing dispatched', async () => {
    const w: World = { accounts: [metaAccount({ has_meta_pages: true })], card: true, experience: 'runs_ads' };
    const d = writeDeps(w);
    const active = { ...firstCampaign, params: { ...firstCampaign.params, status: 'ACTIVE' } };
    const err = await executeMetaToolkitWrite('u1', active, d).then(() => null, (e) => e);
    expect(err).toBeTruthy();
    expect(err).not.toBeInstanceOf(TypeError);
    expect(d.dispatch).not.toHaveBeenCalled();
  });
});
