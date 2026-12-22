/**
 * ENG-941 — proof the gate is actually wired into the Meta write path.
 *
 * The pure check lives in metaTrackingPreflight.test.ts and the enforcement logic in
 * metaLaunchGate.test.ts. Neither proves the gate is *reached*: a gate that is never
 * called is indistinguishable from no gate at all, and that is the failure mode this
 * file exists to rule out. Here the gate module is mocked and we assert
 * callMetaMarketingApi consults it — and, crucially, that a blocked launch never
 * reaches the Meta write.
 */
jest.mock('../services/metaLaunchGate', () => ({
  isMetaSpendStartingWrite: jest.fn(),
  runMetaTrackingGate: jest.fn(),
  // Real implementation: it is a pure params reader, and stubbing it would hide whether the
  // write path actually passes a creating ad's destination through to the gate.
  collectPendingDestinations: jest.requireActual('../services/metaLaunchGate').collectPendingDestinations,
  collectPendingCreativeIds: jest.requireActual('../services/metaLaunchGate').collectPendingCreativeIds,
  // Real: this is the signing primitive the override binding rests on. A stub would let the
  // binding test pass against a token nothing actually verified.
  computeTrackingOverrideDigest: jest.requireActual('../services/metaLaunchGate').computeTrackingOverrideDigest,
  // Real: the manifest-consent digest (ENG-1642) — this test file also exercises
  // callMetaMarketingApi's unconfirmed-write path, which now always computes it.
  computeMetaWriteManifestDigest: jest.requireActual('../services/metaLaunchGate').computeMetaWriteManifestDigest,
  trackingOverrideTokenMatches: jest.requireActual('../services/metaLaunchGate').trackingOverrideTokenMatches,
}));

import { AgentModeService } from '../services/agentModeService';
import { metaService } from '../services/metaService';
import { isMetaSpendStartingWrite, runMetaTrackingGate } from '../services/metaLaunchGate';
// ENG-2103 (F2 follow-up): resolveOrCreateSeedAudience moved to
// emma/impl/adsApis.ts as a real export — the spy below was retargeted from
// `service` (the class instance) to this module, since executeAudienceCampaignLaunch
// now reaches it via a same-module self-import that still routes through
// this exports object.
import * as adsApisImpl from '../emma/impl/adsApis';

const ACCOUNT = '409853340719899';
const CAMPAIGN = '120200000000000';

let service: AgentModeService;
let manageCampaignsSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  service = new AgentModeService();
  // Credentials and the downstream write are both out of scope here.
  jest.spyOn(service as any, 'getMetaCredentials').mockResolvedValue({ accountId: ACCOUNT, accessToken: 'tok' });
  manageCampaignsSpy = jest
    .spyOn(service as any, 'manageMetaAdsCampaigns')
    .mockResolvedValue({ success: true, message: 'campaign updated' });
  // ENG-1635/1644 gap 5: params.confirm=true is no longer independently
  // sufficient to reach dispatch — the grant check now always decides. This
  // file is entirely about the ENG-941 tracking gate and override binding,
  // both of which run AFTER authorization and are untouched by gap 5, so
  // stubbing the grant itself (rather than building real approval-deck
  // fixtures per test) keeps every existing assertion exercising exactly
  // what it always did.
  jest.spyOn(service as any, 'claimMetaWriteManifestGrant').mockResolvedValue({ granted: true, digest: 'stub-digest' });
  // ENG-2277/2278/2279/2280: checkMetaBudgetChange is a separate, newer gate
  // that also runs on every CAMPAIGN/AD_SET UPDATE carrying a budget field —
  // several tests below vary daily_budget purely as an arbitrary
  // distinguishing value to prove override-token binding, not to exercise
  // budget-anomaly detection. Out of scope here, same reasoning as the
  // manifest-grant stub above.
  jest.spyOn(service as any, 'checkMetaBudgetChange').mockResolvedValue(undefined);
});

describe('callMetaMarketingApi — ENG-941 gate wiring', () => {
  it('does not reach the Meta write when the gate blocks', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({
      proceed: false,
      blockResult: { success: false, blocked: true, reason: 'tracking_preflight', error: 'Launch blocked: ...' },
    });

    const res: any = await service.callMetaMarketingApi(
      'user-1', 'CAMPAIGN', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, undefined, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect(res).toEqual(expect.objectContaining({ blocked: true, reason: 'tracking_preflight' }));
    expect(manageCampaignsSpy).not.toHaveBeenCalled();
  });

  it('proceeds to the Meta write when the gate passes', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });

    const res: any = await service.callMetaMarketingApi(
      'user-1', 'CAMPAIGN', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, undefined, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect(runMetaTrackingGate).toHaveBeenCalled();
    expect(manageCampaignsSpy).toHaveBeenCalled();
    expect(res).toEqual(expect.objectContaining({ success: true }));
  });

  it('never runs the gate for a write that does not start spend', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(false);

    await service.callMetaMarketingApi(
      'user-1', 'CAMPAIGN', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, undefined, { status: 'PAUSED', confirm: true }, 'sess-1',
    );

    expect(runMetaTrackingGate).not.toHaveBeenCalled();
    expect(manageCampaignsSpy).toHaveBeenCalled();
  });

  it('passes a DISCLOSED override through and strips it before the Meta write', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });

    // The override only counts once it has been through a preview that disclosed it, so the
    // token that preview issued is what makes this call an approved one.
    const preview: any = await service.callMetaMarketingApi(
      'user-1', 'CAMPAIGN', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, undefined,
      { status: 'ACTIVE', override_tracking_check: true }, 'sess-1',
    );
    await service.callMetaMarketingApi(
      'user-1', 'CAMPAIGN', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, undefined,
      { status: 'ACTIVE', override_tracking_check: true, tracking_override_token: preview.tracking_override_token, confirm: true },
      'sess-1',
    );

    // override reached the gate...
    // Last arg is the ad id, scoped only for AD writes — undefined for a campaign write.
    expect(runMetaTrackingGate).toHaveBeenCalledWith(
      expect.anything(), CAMPAIGN, 'CAMPAIGN_UPDATE', true, 'sess-1', {}, undefined, [], [],
      // ENG-3358: the write's scope, so the gate can decide per ad-set optimization goal.
      expect.objectContaining({ entityType: 'CAMPAIGN', action: 'UPDATE', dryRun: false }),
    );
    // ...and never reached Meta, which would reject an unknown field.
    const paramsSent = manageCampaignsSpy.mock.calls[0][4];
    expect(paramsSent).not.toHaveProperty('override_tracking_check');
    expect(paramsSent).not.toHaveProperty('tracking_override_token');
    expect(paramsSent).toEqual(expect.objectContaining({ status: 'ACTIVE' }));
  });

  it('defaults to no override when the flag is absent', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });

    await service.callMetaMarketingApi(
      'user-1', 'CAMPAIGN', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, undefined, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect(runMetaTrackingGate).toHaveBeenCalledWith(
      expect.anything(), CAMPAIGN, 'CAMPAIGN_UPDATE', false, 'sess-1', {}, undefined, [], [],
      expect.objectContaining({ entityType: 'CAMPAIGN', action: 'UPDATE', dryRun: false }),
    );
  });

  it('gates an ad set activation on the same path', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({
      proceed: false,
      blockResult: { success: false, blocked: true, reason: 'tracking_preflight', error: 'blocked' },
    });
    const adSetSpy = jest.spyOn(service as any, 'manageMetaAdsAdSets').mockResolvedValue({ success: true });

    const res: any = await service.callMetaMarketingApi(
      'user-1', 'AD_SET', 'UPDATE', ACCOUNT, CAMPAIGN, 'adset-1', undefined, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect(res).toEqual(expect.objectContaining({ blocked: true }));
    expect(adSetSpy).not.toHaveBeenCalled();
  });
});

/**
 * The ENG-600 named launch flows create their ad set directly rather than going through
 * callMetaMarketingApi, so they need their own hook — without it they are the way around
 * the gate. These assert the hook exists and that a block prevents any audience or ad set
 * from being created.
 */
describe('ENG-600 launch flows — ENG-941 gate wiring', () => {
  let seedSpy: jest.SpyInstance;

  beforeEach(() => {
    seedSpy = jest
      .spyOn(adsApisImpl, 'resolveOrCreateSeedAudience')
      .mockResolvedValue({ audience: { id: 'aud-1', name: 'aud-1' } } as any);
  });

  const run = (adSetParams: any, extra: any = {}) =>
    (service as any).executeAudienceCampaignLaunch(
      'user-1',
      { account_id: ACCOUNT, campaign_id: CAMPAIGN, ad_set_params: adSetParams, session_id: 'sess-1', ...extra },
      'targeted_audience',
      { type: 'csv', csvUrl: 'https://x/y.csv' },
    );

  it('blocks an ACTIVE launch before any audience is created', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({
      proceed: false,
      blockResult: { success: false, blocked: true, reason: 'tracking_preflight', error: 'blocked' },
    });

    const res: any = await run({ status: 'ACTIVE' });

    expect(res).toEqual(expect.objectContaining({ blocked: true, reason: 'tracking_preflight' }));
    expect(seedSpy).not.toHaveBeenCalled();
  });

  it('does not gate a launch whose ad set is not being activated', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(false);
    await run({ status: 'PAUSED' }).catch(() => undefined);
    expect(runMetaTrackingGate).not.toHaveBeenCalled();
  });

  it('passes the campaign, override and session through to the gate', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });

    await run({ status: 'ACTIVE' }, { override_tracking_check: true }).catch(() => undefined);

    // ENG-1909: a 6th arg is now always passed — `buildSandboxFetchHtml(userId)`, which
    // resolves to `undefined` for this test's non-sandbox userId (it short-circuits on
    // `isEvaluationUser` before touching anything else), so the gate call is otherwise
    // unchanged from before that field existed.
    expect(runMetaTrackingGate).toHaveBeenCalledWith(
      expect.anything(), CAMPAIGN, 'TARGETED_AUDIENCE_LAUNCH', true, 'sess-1', { fetchHtml: undefined },
    );
  });
});

it('scopes an AD activation to that ad, so a sibling\'s untracked page cannot block it', async () => {
  (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
  (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });
  jest.spyOn(service as any, 'manageMetaAdsAds').mockResolvedValue({ success: true });

  await service.callMetaMarketingApi(
    'user-1', 'AD', 'UPDATE', ACCOUNT, CAMPAIGN, 'adset-1', 'ad-42', { status: 'ACTIVE', confirm: true }, 'sess-1',
  );

  expect(runMetaTrackingGate).toHaveBeenCalledWith(
    expect.anything(), CAMPAIGN, 'AD_UPDATE', false, 'sess-1', {}, 'ad-42', [], [],
    expect.objectContaining({ entityType: 'AD', action: 'UPDATE', adSetId: 'adset-1', adId: 'ad-42', dryRun: false }),
  );
});

/*
 * Greptile P1, round 3, security ("Confirmed replay can add override"). The preview warns
 * about an override that is present when the preview is built — but the confirmed call is a
 * FRESH call with fresh params, so a model could preview a plain activation, let the user
 * approve that, and then add `override_tracking_check` to the replay. A flag the model can
 * set on the replay is not user-granted, whatever the tool description says.
 *
 * Bound the same way ENG-600's launch confirmation is: the preview issues an HMAC over the
 * exact call it described, and the override only counts when the replay presents that token
 * back. The secret is server-only, so the token cannot be minted by the caller.
 */
describe('override must be bound to the approved preview (ENG-941)', () => {
  const activate = (params: any) =>
    service.callMetaMarketingApi(
      'user-1', 'CAMPAIGN', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, undefined, params, 'sess-1',
    );

  beforeEach(() => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });
  });

  it('refuses an override introduced on the confirmed replay, and re-previews instead of running', async () => {
    const res: any = await activate({ status: 'ACTIVE', override_tracking_check: true, confirm: true });

    expect(res).toEqual(expect.objectContaining({ requiresConfirmation: true, awaitingUserConfirmation: true }));
    expect(runMetaTrackingGate).not.toHaveBeenCalled();
    expect(manageCampaignsSpy).not.toHaveBeenCalled();
  });

  it('discloses the override in that re-preview and issues a token for it', async () => {
    const res: any = await activate({ status: 'ACTIVE', override_tracking_check: true, confirm: true });

    expect(res.summary).toContain('SKIP the tracking pre-flight check');
    expect(typeof res.tracking_override_token).toBe('string');
    expect(res.tracking_override_token.length).toBeGreaterThan(0);
  });

  it('honours the override when the replay presents the token from its own preview', async () => {
    const preview: any = await activate({ status: 'ACTIVE', override_tracking_check: true });
    const res: any = await activate({
      status: 'ACTIVE', override_tracking_check: true, tracking_override_token: preview.tracking_override_token, confirm: true,
    });

    expect(res).toEqual(expect.objectContaining({ success: true }));
    expect((runMetaTrackingGate as jest.Mock).mock.calls[0][3]).toBe(true);
  });

  it('rejects a token minted for a DIFFERENT call — approving one launch does not approve another', async () => {
    const preview: any = await activate({ status: 'ACTIVE', override_tracking_check: true, daily_budget: 500 });
    const res: any = await activate({
      status: 'ACTIVE', override_tracking_check: true, daily_budget: 50000,
      tracking_override_token: preview.tracking_override_token, confirm: true,
    });

    expect(res).toEqual(expect.objectContaining({ requiresConfirmation: true }));
    expect(manageCampaignsSpy).not.toHaveBeenCalled();
  });

  it('rejects a forged token', async () => {
    const res: any = await activate({
      status: 'ACTIVE', override_tracking_check: true, tracking_override_token: 'a'.repeat(64), confirm: true,
    });
    expect(res).toEqual(expect.objectContaining({ requiresConfirmation: true }));
    expect(manageCampaignsSpy).not.toHaveBeenCalled();
  });

  it('leaves an ordinary confirmed activation untouched — no token needed when nothing is being waived', async () => {
    const res: any = await activate({ status: 'ACTIVE', confirm: true });
    expect(res).toEqual(expect.objectContaining({ success: true }));
    expect((runMetaTrackingGate as jest.Mock).mock.calls[0][3]).toBe(false);
  });
});

/*
 * Same hole on the named ENG-600 launch path, closed with the mechanism already there:
 * `preview_token` is an HMAC over the args that define the launch, and the override was
 * simply not among them — so it could be added after the preview without changing the
 * digest. Including it means adding it invalidates the approval, which is the point.
 */
describe('audience launch preview token covers the override (ENG-941)', () => {
  const baseArgs = {
    account_id: ACCOUNT,
    campaign_id: CAMPAIGN,
    audience_name: 'Test audience',
    audience_source: { csv_url: 'https://x/y.csv' },
    ad_set_params: { status: 'ACTIVE' },
  };

  it('produces a different digest once the override is added', () => {
    const without = (service as any).computeAudienceCampaignArgsDigest(baseArgs);
    const with_ = (service as any).computeAudienceCampaignArgsDigest({ ...baseArgs, override_tracking_check: true });
    expect(with_).not.toEqual(without);
  });

  it('is stable for the same args, so a genuine confirmation still matches', () => {
    expect((service as any).computeAudienceCampaignArgsDigest({ ...baseArgs, override_tracking_check: true }))
      .toEqual((service as any).computeAudienceCampaignArgsDigest({ ...baseArgs, override_tracking_check: true }));
  });
});

/*
 * Greptile P1, round 4, security ("Audience override remains undisclosed"). Binding the
 * override into the named launch's preview_token made it un-addable after approval — but
 * the summary the user actually reads never said the tracking check would be skipped, so
 * the approval it binds to was still an uninformed one. Binding without disclosure moves
 * the hole rather than closing it.
 */
describe('audience launch preview discloses the override (ENG-941)', () => {
  const plan = { plannedAction: 'create' as const, sourceSummary: 'a CSV of 120 contacts' };
  const args = {
    account_id: ACCOUNT, campaign_id: CAMPAIGN, audience_name: 'Test audience',
    ad_set_params: { status: 'ACTIVE' },
  };

  it('warns in the summary when the launch waives the tracking check', () => {
    const summary = (service as any).buildAudienceCampaignConfirmationSummary(
      'targeted_audience', { ...args, override_tracking_check: true }, plan,
    );
    expect(summary).toContain('SKIP the tracking pre-flight check');
  });

  it('says nothing about tracking when no waiver is requested', () => {
    const summary = (service as any).buildAudienceCampaignConfirmationSummary('targeted_audience', args, plan);
    expect(summary).not.toContain('SKIP the tracking pre-flight check');
  });
});

/*
 * ENG-1636 — an AD status flip usually arrives with only ad_id, and the gate blocked it
 * with "no campaign was identified" even though Meta carries campaign_id on the ad object
 * (the confirmation summary already resolves it and throws it away). The write path now
 * resolves the parent before consulting the gate; a failed lookup still blocks loudly.
 */
describe('AD activation without campaign_id resolves its parent (ENG-1636)', () => {
  const AD = '120200000000777';

  it('resolves the parent campaign from the ad and hands it to the gate', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });
    const getAdSpy = jest.spyOn(metaService, 'getAdCampaignIdForAccount')
      .mockResolvedValue(CAMPAIGN);
    const adsSpy = jest.spyOn(service as any, 'manageMetaAdsAds').mockResolvedValue({ success: true });

    await service.callMetaMarketingApi(
      'user-1', 'AD', 'UPDATE', ACCOUNT, undefined, undefined, AD, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect(getAdSpy).toHaveBeenCalledWith('tok', ACCOUNT, AD);
    expect((runMetaTrackingGate as jest.Mock).mock.calls[0][1]).toBe(CAMPAIGN);
    expect(adsSpy).toHaveBeenCalled();
  });

  it('falls through with no campaign when the lookup fails — the gate still blocks loudly', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({
      proceed: false,
      blockResult: {
        success: false, blocked: true, reason: 'tracking_preflight',
        error: 'Launch blocked: could not verify Meta tracking because no campaign was identified for this AD_UPDATE.',
      },
    });
    jest.spyOn(metaService, 'getAdCampaignIdForAccount').mockRejectedValue(new Error('Graph read failed'));
    const adsSpy = jest.spyOn(service as any, 'manageMetaAdsAds').mockResolvedValue({ success: true });

    const res: any = await service.callMetaMarketingApi(
      'user-1', 'AD', 'UPDATE', ACCOUNT, undefined, undefined, AD, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect((runMetaTrackingGate as jest.Mock).mock.calls[0][1]).toBeUndefined();
    expect(res).toEqual(expect.objectContaining({ blocked: true, reason: 'tracking_preflight' }));
    expect(adsSpy).not.toHaveBeenCalled();
  });

  it('never resolves when campaign_id is already supplied', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });
    const getAdSpy = jest.spyOn(metaService, 'getAdCampaignIdForAccount')
      .mockResolvedValue('a-different-campaign');
    jest.spyOn(service as any, 'manageMetaAdsAds').mockResolvedValue({ success: true });

    await service.callMetaMarketingApi(
      'user-1', 'AD', 'UPDATE', ACCOUNT, CAMPAIGN, undefined, AD, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect(getAdSpy).not.toHaveBeenCalled();
    expect((runMetaTrackingGate as jest.Mock).mock.calls[0][1]).toBe(CAMPAIGN);
  });
});

/*
 * ENG-01 live run — an AD_SET activation sent with only ad_set_id previewed fine, then the
 * confirmed write was blocked with "no campaign was identified for this AD_SET_UPDATE". The
 * write path now resolves the ad set's parent (account-scoped) exactly as ENG-1636 does for
 * ads. The gate still runs on the resolved campaign; a failed lookup still blocks loudly.
 */
describe('AD_SET activation without campaign_id resolves its parent (ENG-01)', () => {
  const AD_SET = '120200000000555';

  it('resolves the parent campaign from the ad set and hands it to the gate', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });
    const lookup = jest.spyOn(metaService, 'getAdSetCampaignIdForAccount').mockResolvedValue(CAMPAIGN);
    const adSetsSpy = jest.spyOn(service as any, 'manageMetaAdsAdSets').mockResolvedValue({ success: true });

    await service.callMetaMarketingApi(
      'user-1', 'AD_SET', 'UPDATE', ACCOUNT, undefined, AD_SET, undefined, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect(lookup).toHaveBeenCalledWith('tok', ACCOUNT, AD_SET);
    expect((runMetaTrackingGate as jest.Mock).mock.calls[0][1]).toBe(CAMPAIGN);
    expect(adSetsSpy).toHaveBeenCalled();
    // The derived campaign only scopes the gate; it is not injected into the approved write.
    expect(adSetsSpy.mock.calls[0][3]).toBeUndefined();
  });

  it('falls through with no campaign when the lookup fails — the gate still blocks loudly', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({
      proceed: false,
      blockResult: {
        success: false, blocked: true, reason: 'tracking_preflight',
        error: 'Launch blocked: could not verify Meta tracking because no campaign was identified for this AD_SET_UPDATE.',
      },
    });
    jest.spyOn(metaService, 'getAdSetCampaignIdForAccount').mockRejectedValue(new Error('Graph read failed'));
    const adSetsSpy = jest.spyOn(service as any, 'manageMetaAdsAdSets').mockResolvedValue({ success: true });

    const res: any = await service.callMetaMarketingApi(
      'user-1', 'AD_SET', 'UPDATE', ACCOUNT, undefined, AD_SET, undefined, { status: 'ACTIVE', confirm: true }, 'sess-1',
    );

    expect((runMetaTrackingGate as jest.Mock).mock.calls[0][1]).toBeUndefined();
    expect(res).toEqual(expect.objectContaining({ blocked: true, reason: 'tracking_preflight' }));
    expect(adSetsSpy).not.toHaveBeenCalled();
  });

  it('still requires write approval: an unapproved activation never reads the parent or writes', async () => {
    (isMetaSpendStartingWrite as jest.Mock).mockReturnValue(true);
    (runMetaTrackingGate as jest.Mock).mockResolvedValue({ proceed: true });
    (service as any).claimMetaWriteManifestGrant.mockResolvedValue({ granted: false, digest: 'stub-digest' });
    const lookup = jest.spyOn(metaService, 'getAdSetCampaignIdForAccount').mockResolvedValue(CAMPAIGN);
    const adSetsSpy = jest.spyOn(service as any, 'manageMetaAdsAdSets').mockResolvedValue({ success: true });

    await service.callMetaMarketingApi(
      'user-1', 'AD_SET', 'UPDATE', ACCOUNT, undefined, AD_SET, undefined, { status: 'ACTIVE' }, 'sess-1',
    );

    expect(lookup).not.toHaveBeenCalled();
    expect(runMetaTrackingGate).not.toHaveBeenCalled();
    expect(adSetsSpy).not.toHaveBeenCalled();
  });
});

