/**
 * ENG-3327 (child of ENG-2879): fresh-account multi-run stability & cross-run isolation, mock-only.
 *  1. >=3 consecutive runs with distinct fixtures all pass with identical step verdicts and no leakage.
 *  2. A mid-flight failure in run #2 is reported honestly; run #3 still passes with no stale run-#2 state.
 */
import { runFreshAccountSeries, FIRST_AD_STEPS, type FirstAdRunDeps, type FreshAccountFixture, type RunState } from '../zomaFreshAccountRunHarness';

const NOW = 1_800_000_000_000;

const fixture = (n: number): FreshAccountFixture => ({
  runId: `run-${n}`,
  userId: `user-${n}`,
  platform: 'meta',
  accounts: [
    {
      platform: 'meta',
      account_id: `act_${n}`,
      config: { access_token: `tok-${n}`, token_expires_at: NOW + 60_000, granted_scopes: ['ads_management'], ad_account_id: `ad_${n}` },
    },
  ],
});

function mockDeps(failOn?: { runId: string; step: 'createAd' | 'submitForReview' }) {
  const seen: Array<{ call: string; state: RunState }> = [];
  const maybeFail = (call: 'createAd' | 'submitForReview', s: Readonly<RunState>) => {
    if (failOn && failOn.runId === s.runId && failOn.step === call) throw Object.assign(new Error('upstream 400'), { code: `${call}_rejected` });
  };
  const deps: FirstAdRunDeps = {
    now: () => NOW,
    createCampaign: jest.fn(async (s) => {
      seen.push({ call: 'createCampaign', state: { ...s } });
      return `camp-${s.runId}`;
    }),
    createAd: jest.fn(async (s) => {
      seen.push({ call: 'createAd', state: { ...s } });
      maybeFail('createAd', s);
      return `ad-${s.runId}`;
    }),
    submitForReview: jest.fn(async (s) => {
      seen.push({ call: 'submitForReview', state: { ...s } });
      maybeFail('submitForReview', s);
    }),
  };
  return { deps, seen };
}

const expectNoLeak = (seen: Array<{ state: RunState }>) => {
  for (const { state } of seen) {
    const n = state.runId.split('-')[1];
    expect(state.userId).toBe(`user-${n}`);
    expect(state.adAccountId).toBe(`ad_${n}`);
    if (state.campaignId) expect(state.campaignId).toBe(`camp-run-${n}`);
    if (state.adId) expect(state.adId).toBe(`ad-run-${n}`);
  }
};

describe('ENG-3327 fresh-account multi-run stability', () => {
  it('AC1: 3 consecutive runs all pass with identical step verdicts and zero cross-run leakage', async () => {
    const { deps, seen } = mockDeps();
    const results = await runFreshAccountSeries([1, 2, 3].map(fixture), deps);

    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(r.passed).toBe(true);
      expect(r.report.ready).toBe(true);
      expect(r.steps.map((s) => [s.step, s.verdict])).toEqual(FIRST_AD_STEPS.map((s) => [s, 'pass']));
    }
    const verdicts = results.map((r) => JSON.stringify(r.steps));
    expect(new Set(verdicts).size).toBe(1);
    expect(new Set(results.map((r) => r.state.adId)).size).toBe(3);
    expectNoLeak(seen);
  });

  it.each(['createAd', 'submitForReview'] as const)('AC2: run #2 fails mid-flight at %s; run #3 still passes cleanly', async (step) => {
    const { deps, seen } = mockDeps({ runId: 'run-2', step });
    const [r1, r2, r3] = await runFreshAccountSeries([1, 2, 3].map(fixture), deps);

    expect(r1.passed).toBe(true);
    expect(r2.passed).toBe(false);
    expect(r2.report.ready).toBe(false);
    const failed = r2.steps.find((s) => s.verdict === 'fail');
    expect(failed?.errorCode).toBe(`${step}_rejected`);
    // Steps after the failure are skipped, never reported as passes.
    const idx = r2.steps.indexOf(failed!);
    expect(r2.steps.slice(idx + 1).every((s) => s.verdict === 'skipped')).toBe(true);

    expect(r3.passed).toBe(true);
    expect(r3.steps).toEqual(r1.steps);
    expect(r3.state).toEqual({ runId: 'run-3', userId: 'user-3', adAccountId: 'ad_3', campaignId: 'camp-run-3', adId: 'ad-run-3' });
    expectNoLeak(seen);
  });

  it('a run with a broken connection fails at preflight and never calls upstream writes', async () => {
    const { deps } = mockDeps();
    const bad = { ...fixture(9), accounts: [] };
    const [r] = await runFreshAccountSeries([bad], deps);
    expect(r.passed).toBe(false);
    expect(r.steps[0]).toMatchObject({ step: 'connection_preflight', verdict: 'fail', errorCode: 'missing_connection' });
    expect(deps.createCampaign).not.toHaveBeenCalled();
  });
});
