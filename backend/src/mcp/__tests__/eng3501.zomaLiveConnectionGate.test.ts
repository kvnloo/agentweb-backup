/**
 * ENG-3501: connection cases that used to be proven only on modules production never called
 * (ENG-3326 / 3327 / 3329), run here against the live gate and the live Meta write executor.
 *
 *  - X Ads: every unusable connection is refused by assertZomaWriteReady and shown by
 *    getZomaReadiness as not ready with a connect link; a valid one passes.
 *  - Three fresh accounts launch one after another through executeMetaToolkitWrite with the
 *    real gate and shared token stores: a failure in run 2 does not touch run 3.
 *
 * Covered elsewhere, not repeated: Meta and Google connection cases (eng3320), Meta
 * ads_management refusals (eng2303.metaToolkitWrites), Google consent without the Ads
 * permission, which is refused before any row is saved (googleAdsAuth), and partial or rejected
 * launches (eng3304 for Meta, Google and X; eng3331 for each Meta stage).
 */
delete process.env.ZOMA_REQUIRE_PAYMENT_METHOD;
jest.mock('../../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../../services/stripeService', () => ({ stripeService: {} }));
jest.mock('../../services/metaConnectUrl', () => ({ buildMetaConnectUrl: jest.fn() }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));

import { executeMetaToolkitWrite, type MetaToolkitWriteDeps } from '../metaToolkitWrites';
import { assertZomaWriteReady, getZomaReadiness, ZomaNotReadyError, type ZomaOnboardingDeps } from '../zomaOnboarding';
import { InMemoryConsumedTokenStore } from '../zomaWriteGuard';

const NOW = 1_800_000_000_000;
const X_LINK = 'https://api.example/api/oauth/x-ads/start?t=abc';

const fetchSpy = jest.fn(() => { throw new Error('live network call attempted'); });
const originalFetch = global.fetch;
beforeAll(() => { (global as any).fetch = fetchSpy; });
afterEach(() => expect(fetchSpy).not.toHaveBeenCalled());
afterAll(() => { global.fetch = originalFetch; });

function onboardingDeps(accountsOf: (userId: string) => unknown[]): ZomaOnboardingDeps {
  return {
    getUser: jest.fn(async (userId: string) => ({ userId, email: `${userId}@fresh.co`, zomaAdsExperience: 'runs_ads' })),
    listAccounts: jest.fn(async (userId: string) => accountsOf(userId)),
    findLiveCustomerId: jest.fn(),
    createCustomerForUser: jest.fn(),
    resolvePaymentMethod: jest.fn(),
    createPaymentMethodSetupSession: jest.fn(),
    buildMetaConnectUrl: jest.fn(async () => 'https://facebook.example/connect'),
    buildXAdsConnectUrl: jest.fn(async () => X_LINK),
    googleEnabled: () => false,
    xAdsEnabled: () => true,
    linkedInAdsEnabled: () => false,
    pagesUrl: () => 'https://api.agentweb.test',
    now: () => NOW,
    getUsage: jest.fn(),
  } as any;
}

describe('ENG-3501 X Ads connection gate', () => {
  const xRow = (over: Record<string, unknown> = {}) => ({
    platform: 'x_ads',
    account_id: 'acc1',
    account_name: 'Acme on X',
    config: { ad_account_id: 'acc1', access_token: 'x-token', access_token_secret: 'x-secret', token_expires_at: 0, currency: 'USD', ...over },
  });
  const metaRow = { platform: 'meta', account_id: 'act_1', config: { account_type: 'ad_account', ad_account_id: '1', access_token: 'm' } };

  const unusable: Array<[string, unknown[]]> = [
    ['no connection at all', []],
    ['only a Meta connection', [metaRow]],
    ['access marked as needing a reconnect', [xRow({ needs_reconnect: true })]],
    ['the access token is missing', [xRow({ access_token: '' })]],
    ['the access token secret is missing', [xRow({ access_token_secret: undefined })]],
    ['no ad account on the connection', [xRow({ ad_account_id: undefined })]],
  ];

  it.each(unusable)('%s: not ready, connect link offered, change refused', async (_name, accounts) => {
    const deps = onboardingDeps(() => accounts);
    const r = await getZomaReadiness('u1', deps);
    expect(r.x_ads).toEqual({ available: true, ready: false, accounts: [], writes_enabled: false, link: X_LINK });

    const error = await assertZomaWriteReady('u1', deps, 'x_ads').then(() => null, (e: Error) => e);
    expect(error).toBeInstanceOf(ZomaNotReadyError);
    expect(error!.message).toBe('No usable X Ads account is connected, so no change was made. Run zoma_status for the connect link.');
  });

  it('a valid connection passes, and an old expiry date does not matter: X user tokens do not expire', async () => {
    const deps = onboardingDeps(() => [xRow({ token_expires_at: NOW - 1 })]);
    const r = await getZomaReadiness('u1', deps);
    expect(r.x_ads).toMatchObject({ ready: true, writes_enabled: true, accounts: [{ account_id: 'acc1', currency: 'USD' }] });
    await expect(assertZomaWriteReady('u1', deps, 'x_ads')).resolves.toBeUndefined();
  });
});

describe('ENG-3501 three fresh accounts in a row through the live write path (was ENG-3327)', () => {
  type Step = 'CAMPAIGN' | 'AD_SET';
  const metaRow = (n: string) => ({
    platform: 'meta', account_id: `act_${n}`,
    config: { account_type: 'ad_account', access_token: `tok-${n}`, ad_account_id: n, granted_scopes: ['ads_management'], has_meta_pages: true },
  });
  const accountOf = (userId: string) => userId.replace('user-', '');

  function world(failOn?: { userId: string; step: Step }) {
    const created = new Map<string, Record<string, unknown>>();
    const gate = onboardingDeps((userId) => [metaRow(accountOf(userId))]);
    const dispatch = jest.fn(async (userId: string, args: any) => {
      expect(args.account_id).toBe(accountOf(userId));
      if (failOn?.userId === userId && failOn.step === args.entity_type) {
        return { result: { success: false, error: 'Invalid targeting', code: 400 } };
      }
      if (args.entity_type === 'AD_SET') expect(created.get(args.campaign_id)).toMatchObject({ owner: userId });
      const id = `${args.entity_type}-${accountOf(userId)}`;
      created.set(id, { id, owner: userId, ...args.params, status: 'PAUSED', effective_status: 'PAUSED' });
      return { result: { success: true, message: 'accepted' }, createdId: id };
    });
    const unused = jest.fn((): never => { throw new Error('unexpected dependency'); });
    const deps: MetaToolkitWriteDeps = {
      assertReady: (userId) => assertZomaWriteReady(userId, gate),
      listAccounts: gate.listAccounts,
      previewMoney: jest.fn(async (_u, _a, params) => ({ params, currency: 'USD', confirmation: '' })),
      preview: jest.fn(async (_u, entity, action, accountId, campaignId, adSetId, adId, params) => ({
        awaitingUserConfirmation: true, summary: `${action} ${entity}`,
        metaWriteDispatch: { entity_type: entity, action, account_id: accountId, campaign_id: campaignId, ad_set_id: adSetId, ad_id: adId, params },
      })),
      dispatch,
      readBack: jest.fn(async (userId, _a, _e, id) => {
        const row = created.get(id);
        return row?.owner === userId ? row : null;
      }),
      assertCreativeOwned: unused, connectLink: unused, conversionLookup: unused,
      spendCeilingPolicy: () => null, secret: () => 'eng3501-secret', now: () => NOW, shadowClassify: jest.fn(),
      // Shared by every run, as in one production process.
      consumedTokens: new InMemoryConsumedTokenStore(), tokenOutcomes: new Map(),
    };
    return { deps, dispatch };
  }

  async function run(userId: string, deps: MetaToolkitWriteDeps) {
    const account_id = accountOf(userId);
    const write = async (args: Record<string, unknown>): Promise<any> => {
      const preview: any = await executeMetaToolkitWrite(userId, args, deps);
      expect(preview.status).toBe('PREVIEW');
      return executeMetaToolkitWrite(userId, { ...args, confirm: true, preview_token: preview.preview_token }, deps);
    };
    // Every run sends the same names, so only the account separates them.
    const campaign = await write({ entity_type: 'CAMPAIGN', action: 'CREATE', account_id, params: { name: 'First ad', objective: 'OUTCOME_TRAFFIC' } });
    if (!campaign.success) return [campaign];
    const adSet = await write({
      entity_type: 'AD_SET', action: 'CREATE', account_id, campaign_id: campaign.id,
      params: { name: 'First audience', daily_budget: 20, billing_event: 'IMPRESSIONS', optimization_goal: 'LINK_CLICKS', targeting: { geo_locations: { countries: ['US'] } } },
    });
    return [campaign, adSet];
  }

  const expectClean = (results: any[], n: string) => {
    expect(results.map((r) => [r.success, r.verification, r.id])).toEqual([
      [true, 'CONFIRMED', `CAMPAIGN-${n}`],
      [true, 'CONFIRMED', `AD_SET-${n}`],
    ]);
  };

  it('all three runs confirm their own objects', async () => {
    const { deps, dispatch } = world();
    for (const n of ['101', '102', '103']) expectClean(await run(`user-${n}`, deps), n);
    expect(dispatch).toHaveBeenCalledTimes(6);
  });

  it.each<[Step, number]>([['CAMPAIGN', 5], ['AD_SET', 6]])(
    'run 2 rejected at %s names that step and is not a success; run 3 is unaffected',
    async (step, sent) => {
      const { deps, dispatch } = world({ userId: 'user-102', step });
      expectClean(await run('user-101', deps), '101');
      const failed = (await run('user-102', deps)).pop();
      expect(failed).toEqual({ status: 'FAILED', success: false, failed_step: `CREATE ${step}`, message: 'Invalid targeting', errorCode: 'upstream_rejected', code: 400 });
      expectClean(await run('user-103', deps), '103');
      expect(dispatch).toHaveBeenCalledTimes(sent);
    },
  );
});
