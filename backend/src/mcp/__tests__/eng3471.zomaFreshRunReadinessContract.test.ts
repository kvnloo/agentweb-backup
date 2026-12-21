/**
 * ENG-3471 (child of ENG-2912): contract tests for the mocked fresh-account
 * first-ad run harness and the readiness baseline report. Mocks only: every
 * upstream call is an injected jest.fn, no network and no ad account.
 *
 * Extends eng3325 / eng3327 (happy path, multi-run isolation) with the input
 * validation, failure-classification and report-shape edges those leave open.
 */
import {
  FIRST_AD_STEPS,
  runFreshAccountFirstAd,
  runFreshAccountSeries,
  type FirstAdRunDeps,
  type FreshAccountFixture,
  type RunState,
} from '../zomaFreshAccountRunHarness';
import { buildReadinessBaselineReport, type ReadinessBlocker } from '../zomaReadinessBaseline';

const NOW = 1_800_000_000_000;

const goodRow = (over: Record<string, unknown> = {}) => ({
  platform: 'meta',
  account_id: 'act_1',
  config: { access_token: 'tok', token_expires_at: NOW + 60_000, granted_scopes: ['ads_management'], ad_account_id: 'ad_1', ...over },
});

const fixture = (over: Partial<FreshAccountFixture> = {}): FreshAccountFixture => ({
  runId: 'run-1',
  userId: 'user-1',
  platform: 'meta',
  accounts: [goodRow()],
  ...over,
});

function mockDeps(over: Partial<FirstAdRunDeps> = {}) {
  const calls: Array<{ call: string; state: RunState }> = [];
  const deps = {
    now: jest.fn(() => NOW),
    createCampaign: jest.fn(async (s: Readonly<RunState>) => {
      calls.push({ call: 'createCampaign', state: { ...s } });
      return 'camp-1';
    }),
    createAd: jest.fn(async (s: Readonly<RunState>) => {
      calls.push({ call: 'createAd', state: { ...s } });
      return 'adid-1';
    }),
    submitForReview: jest.fn(async (s: Readonly<RunState>) => {
      calls.push({ call: 'submitForReview', state: { ...s } });
    }),
    ...over,
  };
  return { deps, calls };
}

const verdicts = (steps: Array<{ step: string; verdict: string }>) => steps.map((s) => [s.step, s.verdict]);

describe('ENG-3471 runFreshAccountFirstAd', () => {
  afterEach(() => jest.restoreAllMocks());

  it('runs the four first-ad steps in order and hands each one the ids produced so far', async () => {
    const { deps, calls } = mockDeps();
    const r = await runFreshAccountFirstAd(fixture(), deps);

    expect(FIRST_AD_STEPS).toEqual(['connection_preflight', 'create_campaign', 'create_ad', 'submit_for_review']);
    expect(r.steps).toEqual(FIRST_AD_STEPS.map((step) => ({ step, verdict: 'pass' })));
    expect(calls).toEqual([
      { call: 'createCampaign', state: { runId: 'run-1', userId: 'user-1', adAccountId: 'ad_1' } },
      { call: 'createAd', state: { runId: 'run-1', userId: 'user-1', adAccountId: 'ad_1', campaignId: 'camp-1' } },
      { call: 'submitForReview', state: { runId: 'run-1', userId: 'user-1', adAccountId: 'ad_1', campaignId: 'camp-1', adId: 'adid-1' } },
    ]);
    expect(r).toEqual({
      runId: 'run-1',
      passed: true,
      state: { runId: 'run-1', userId: 'user-1', adAccountId: 'ad_1', campaignId: 'camp-1', adId: 'adid-1' },
      steps: r.steps,
      report: { ready: true, p0Count: 0, p1Count: 0, p2Count: 0, blockers: [] },
    });
    for (const fn of [deps.createCampaign, deps.createAd, deps.submitForReview]) expect(fn).toHaveBeenCalledTimes(1);
  });

  it('gives each dependency a copy of the state, so a dependency cannot rewrite the run', async () => {
    const { deps } = mockDeps({
      createCampaign: jest.fn(async (s: Readonly<RunState>) => {
        (s as RunState).userId = 'someone-else';
        (s as RunState).adAccountId = 'ad_other';
        return 'camp-1';
      }),
    });
    const r = await runFreshAccountFirstAd(fixture(), deps);
    expect(r.state).toMatchObject({ userId: 'user-1', adAccountId: 'ad_1', campaignId: 'camp-1' });
    expect(deps.createAd).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-1', adAccountId: 'ad_1' }));
  });

  it('does not modify the fixture it was given', async () => {
    const f = fixture();
    const before = JSON.parse(JSON.stringify(f));
    Object.freeze(f);
    Object.freeze(f.accounts);
    await runFreshAccountFirstAd(f, mockDeps().deps);
    expect(f).toEqual(before);
  });

  it.each([
    ['no accounts', [], 'missing_connection'],
    ['accounts not a list', 'nope', 'invalid_input'],
    ['accounts null', null, 'invalid_input'],
    ['only another platform connected', [{ ...goodRow(), platform: 'google' }], 'missing_connection'],
    ['row without config', [{ platform: 'meta' }], 'invalid_input'],
    ['revoked', [goodRow({ revoked: true })], 'token_revoked'],
    ['no token', [goodRow({ access_token: '' })], 'token_revoked'],
    ['expired, no refresh token', [goodRow({ token_expires_at: NOW })], 'token_expired'],
    ['ads scope not granted', [goodRow({ granted_scopes: ['email'] })], 'missing_ads_scope'],
    ['no ad account', [goodRow({ ad_account_id: undefined })], 'no_ad_account'],
  ])('refuses at preflight when %s, before any upstream write', async (_name, accounts, reason) => {
    const { deps } = mockDeps();
    const r = await runFreshAccountFirstAd(fixture({ accounts: accounts as unknown[] }), deps);

    expect(r.passed).toBe(false);
    expect(r.steps).toEqual([
      { step: 'connection_preflight', verdict: 'fail', errorCode: reason, severity: 'P0' },
      { step: 'create_campaign', verdict: 'skipped' },
      { step: 'create_ad', verdict: 'skipped' },
      { step: 'submit_for_review', verdict: 'skipped' },
    ]);
    expect(r.state).toEqual({ runId: 'run-1', userId: 'user-1' });
    expect([r.report.ready, r.report.p0Count, r.report.p1Count, r.report.p2Count]).toEqual([false, 1, 3, 0]);
    expect(r.report.blockers[0]).toEqual({ severity: 'P0', step: 'connection_preflight', stepIndex: 0, errorCode: reason, manualIntervention: false });
    expect(r.report.blockers.slice(1).map((b) => b.errorCode)).toEqual(['step_skipped', 'step_skipped', 'step_skipped']);
    for (const fn of [deps.createCampaign, deps.createAd, deps.submitForReview]) expect(fn).not.toHaveBeenCalled();
  });

  it('refuses a platform it does not know, even when that platform has a healthy-looking row', async () => {
    const { deps } = mockDeps();
    const r = await runFreshAccountFirstAd(
      fixture({ platform: 'tiktok' as never, accounts: [{ ...goodRow(), platform: 'tiktok' }] }),
      deps,
    );
    expect(r.passed).toBe(false);
    expect(r.steps[0]).toEqual({ step: 'connection_preflight', verdict: 'fail', errorCode: 'invalid_input', severity: 'P0' });
    expect(deps.createCampaign).not.toHaveBeenCalled();
  });

  it('reads the clock from deps.now for the expiry check', async () => {
    const accounts = [goodRow({ token_expires_at: NOW + 1 })];
    const live = await runFreshAccountFirstAd(fixture({ accounts }), mockDeps({ now: () => NOW }).deps);
    const expired = await runFreshAccountFirstAd(fixture({ accounts }), mockDeps({ now: () => NOW + 1 }).deps);
    expect(live.passed).toBe(true);
    expect(expired.steps[0]).toMatchObject({ verdict: 'fail', errorCode: 'token_expired' });
  });

  it('falls back to Date.now when no clock is injected', async () => {
    const accounts = [goodRow({ token_expires_at: NOW + 1 })];
    const { deps } = mockDeps();
    delete (deps as Partial<typeof deps>).now;
    const spy = jest.spyOn(Date, 'now').mockReturnValue(NOW + 5);
    const r = await runFreshAccountFirstAd(fixture({ accounts }), deps);
    expect(spy).toHaveBeenCalled();
    expect(r.steps[0]).toMatchObject({ verdict: 'fail', errorCode: 'token_expired' });
  });

  const failures: Array<[string, () => never | Promise<never>, (step: string) => string]> = [
    ['an error with a string code', () => Promise.reject(Object.assign(new Error('upstream 400'), { code: 'upstream_rejected' })), () => 'upstream_rejected'],
    ['a synchronous throw', () => { throw Object.assign(new Error('boom'), { code: 'sync_threw' }); }, () => 'sync_threw'],
    ['an error with no code', () => Promise.reject(new Error('boom')), (s) => `${s}_failed`],
    ['a numeric code', () => Promise.reject(Object.assign(new Error('boom'), { code: 500 })), (s) => `${s}_failed`],
    ['a thrown string', () => Promise.reject('boom'), (s) => `${s}_failed`],
    ['a thrown null', () => Promise.reject(null), (s) => `${s}_failed`],
    ['a thrown undefined', () => Promise.reject(undefined), (s) => `${s}_failed`],
  ];
  const stepDeps = [
    ['create_campaign', 'createCampaign'],
    ['create_ad', 'createAd'],
    ['submit_for_review', 'submitForReview'],
  ] as const;

  describe.each(stepDeps)('when %s fails', (stepName, depName) => {
    it.each(failures)('with %s: one P0 failure, later steps skipped, earlier ids kept', async (_name, thrower, expectedCode) => {
      const { deps } = mockDeps({ [depName]: jest.fn(thrower) } as Partial<FirstAdRunDeps>);
      const r = await runFreshAccountFirstAd(fixture(), deps);
      const idx = FIRST_AD_STEPS.indexOf(stepName);

      expect(r.passed).toBe(false);
      expect(verdicts(r.steps)).toEqual(FIRST_AD_STEPS.map((s, i) => [s, i < idx ? 'pass' : i === idx ? 'fail' : 'skipped']));
      expect(r.steps[idx]).toEqual({ step: stepName, verdict: 'fail', errorCode: expectedCode(stepName), severity: 'P0' });
      // The summary never carries the upstream message, only the code.
      expect(JSON.stringify(r)).not.toContain('boom');
      expect(JSON.stringify(r)).not.toContain('upstream 400');

      expect(r.state).toEqual({
        runId: 'run-1',
        userId: 'user-1',
        adAccountId: 'ad_1',
        ...(idx > 1 ? { campaignId: 'camp-1' } : {}),
        ...(idx > 2 ? { adId: 'adid-1' } : {}),
      });
      expect(r.report.ready).toBe(false);
      expect(r.report.p0Count).toBe(1);
      expect(r.report.p1Count).toBe(FIRST_AD_STEPS.length - 1 - idx);
      stepDeps.forEach(([laterStep, laterDep]) => {
        const called = FIRST_AD_STEPS.indexOf(laterStep) <= idx ? 1 : 0;
        expect(deps[laterDep]).toHaveBeenCalledTimes(called);
      });
    });
  });

  it('gives the same summary for the same fixture and the same mocked failure', async () => {
    const run = () =>
      runFreshAccountFirstAd(
        fixture(),
        mockDeps({ createAd: jest.fn(() => Promise.reject(Object.assign(new Error('x'), { code: 'ad_rejected' }))) }).deps,
      );
    expect(await run()).toEqual(await run());
  });
});

describe('ENG-3471 runFreshAccountSeries', () => {
  it('returns an empty list for no fixtures and calls nothing', async () => {
    const { deps } = mockDeps();
    expect(await runFreshAccountSeries([], deps)).toEqual([]);
    expect(deps.createCampaign).not.toHaveBeenCalled();
  });

  it('finishes one run before starting the next and returns results in fixture order', async () => {
    const events: string[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const { deps } = mockDeps({
      createCampaign: jest.fn(async (s: Readonly<RunState>) => {
        events.push(`start:${s.runId}`);
        await tick();
        return `camp-${s.runId}`;
      }),
      submitForReview: jest.fn(async (s: Readonly<RunState>) => {
        await tick();
        events.push(`end:${s.runId}`);
      }),
    });
    const results = await runFreshAccountSeries(['a', 'b', 'c'].map((runId) => fixture({ runId })), deps);
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
    expect(results.map((r) => r.runId)).toEqual(['a', 'b', 'c']);
  });

  it('keeps going after a failed run and reports each run on its own', async () => {
    const { deps } = mockDeps();
    const results = await runFreshAccountSeries(
      [fixture({ runId: 'a', accounts: [] }), fixture({ runId: 'b' }), fixture({ runId: 'c', accounts: 'bad' as never })],
      deps,
    );
    expect(results.map((r) => [r.runId, r.passed])).toEqual([['a', false], ['b', true], ['c', false]]);
    expect(deps.createCampaign).toHaveBeenCalledTimes(1);
    expect(results[1].state.campaignId).toBe('camp-1');
    expect(results[2].state).toEqual({ runId: 'c', userId: 'user-1' });
  });
});

describe('ENG-3471 buildReadinessBaselineReport', () => {
  const p0 = (step: string, stepIndex: number, errorCode: string): ReadinessBlocker => ({ severity: 'P0', step, stepIndex, errorCode, manualIntervention: false });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['a string', 'steps'],
    ['a bare array', [{ step: 'a', verdict: 'pass' }]],
    ['steps null', { steps: null }],
    ['steps an object with a length', { steps: { length: 1, 0: { step: 'a', verdict: 'pass' } } }],
    ['steps a string', { steps: 'pass' }],
  ])('reports a single P0 malformed_transcript for %s', (_name, input) => {
    expect(buildReadinessBaselineReport(input)).toEqual({
      ready: false,
      p0Count: 1,
      p1Count: 0,
      p2Count: 0,
      blockers: [p0('transcript', 0, 'malformed_transcript')],
    });
  });

  it('reports an empty transcript as a P0 blocker, never as ready', () => {
    expect(buildReadinessBaselineReport({ steps: [] })).toEqual({
      ready: false,
      p0Count: 1,
      p1Count: 0,
      p2Count: 0,
      blockers: [p0('transcript', 0, 'empty_transcript')],
    });
  });

  it.each([
    ['null', null, 'step_1'],
    ['undefined', undefined, 'step_1'],
    ['a number', 7, 'step_1'],
    ['a string', 'pass', 'step_1'],
    ['an array', ['a', 'pass'], 'step_1'],
    ['an empty object', {}, 'step_1'],
    ['no step name', { verdict: 'pass' }, 'step_1'],
    ['an empty step name', { step: '', verdict: 'pass' }, 'step_1'],
    ['a blank step name', { step: '   ', verdict: 'pass' }, 'step_1'],
    ['a numeric step name', { step: 3, verdict: 'pass' }, 'step_1'],
    ['no verdict', { step: 'named' }, 'named'],
    ['an unknown verdict', { step: 'named', verdict: 'maybe' }, 'named'],
    ['a verdict in the wrong case', { step: 'named', verdict: 'PASS' }, 'named'],
    ['a boolean verdict', { step: 'named', verdict: true }, 'named'],
  ])('turns a step that is %s into a P0 malformed_step and never counts it as a pass', (_name, raw, label) => {
    const r = buildReadinessBaselineReport({ steps: [{ step: 'ok', verdict: 'pass' }, raw] });
    expect(r).toEqual({ ready: false, p0Count: 1, p1Count: 0, p2Count: 0, blockers: [p0(label, 1, 'malformed_step')] });
  });

  it('ignores severity, error code and a non-boolean manual flag on a clean pass', () => {
    const r = buildReadinessBaselineReport({
      steps: [
        { step: 'a', verdict: 'pass', severity: 'P0', errorCode: 'leftover' },
        { step: 'b', verdict: 'pass', manualIntervention: 'true' },
        { step: 'c', verdict: 'pass', manualIntervention: 1 },
      ],
    });
    expect(r).toEqual({ ready: true, p0Count: 0, p1Count: 0, p2Count: 0, blockers: [] });
  });

  it.each([
    ['fail', undefined, undefined, 'P0', 'unclassified_failure'],
    ['skipped', undefined, undefined, 'P1', 'step_skipped'],
    ['fail', 'P1', 'page_permission', 'P1', 'page_permission'],
    ['fail', 'P2', 'rate_limited', 'P2', 'rate_limited'],
    ['skipped', 'P0', 'blocked_upstream', 'P0', 'blocked_upstream'],
    ['skipped', 'P2', undefined, 'P2', 'step_skipped'],
    ['fail', 'p1', '', 'P0', 'unclassified_failure'],
    ['fail', 'P3', '   ', 'P0', 'unclassified_failure'],
    ['fail', 1, 404, 'P0', 'unclassified_failure'],
    ['skipped', 'critical', null, 'P1', 'step_skipped'],
  ])('classifies %s with severity %p and code %p as %s / %s', (verdict, severity, errorCode, wantSeverity, wantCode) => {
    const r = buildReadinessBaselineReport({ steps: [{ step: 's', verdict, severity, errorCode }] });
    expect(r.ready).toBe(false);
    expect(r.blockers).toEqual([{ severity: wantSeverity, step: 's', stepIndex: 0, errorCode: wantCode, manualIntervention: false }]);
  });

  it.each([
    ['fail', 'P2', 'P1'],
    ['skipped', 'P2', 'P1'],
    ['fail', 'P1', 'P1'],
    ['fail', 'P0', 'P0'],
    ['fail', undefined, 'P0'],
    ['skipped', undefined, 'P1'],
  ])('a %s that needed a human at severity %p is reported at %s', (verdict, severity, want) => {
    const r = buildReadinessBaselineReport({ steps: [{ step: 's', verdict, severity, manualIntervention: true }] });
    expect(r.blockers).toEqual([expect.objectContaining({ severity: want, manualIntervention: true })]);
  });

  it('a pass that needed a human is a blocker: P1 unless a severity is given', () => {
    const r = buildReadinessBaselineReport({
      steps: [
        { step: 'a', verdict: 'pass', manualIntervention: true },
        { step: 'b', verdict: 'pass', manualIntervention: true, severity: 'P0', errorCode: 'needs_2fa' },
        { step: 'c', verdict: 'pass', manualIntervention: true, severity: 'nonsense' },
      ],
    });
    expect(r.ready).toBe(false);
    expect(r.blockers).toEqual([
      { severity: 'P0', step: 'b', stepIndex: 1, errorCode: 'needs_2fa', manualIntervention: true },
      { severity: 'P1', step: 'a', stepIndex: 0, errorCode: 'manual_intervention_required', manualIntervention: true },
      { severity: 'P1', step: 'c', stepIndex: 2, errorCode: 'manual_intervention_required', manualIntervention: true },
    ]);
  });

  it('orders blockers P0, P1, P2, then by position; counts add up; positions are the original ones', () => {
    const steps = [
      { step: 's0', verdict: 'fail', severity: 'P2' },
      { step: 's1', verdict: 'skipped' },
      { step: 's2', verdict: 'pass' },
      null,
      { step: 's4', verdict: 'fail', severity: 'P1' },
      { step: 's5', verdict: 'fail' },
      { step: 's6', verdict: 'skipped', severity: 'P2' },
      { step: 's5', verdict: 'fail' },
    ];
    const r = buildReadinessBaselineReport({ steps });
    expect(r.blockers.map((b) => [b.severity, b.step, b.stepIndex])).toEqual([
      ['P0', 'step_3', 3],
      ['P0', 's5', 5],
      ['P0', 's5', 7],
      ['P1', 's1', 1],
      ['P1', 's4', 4],
      ['P2', 's0', 0],
      ['P2', 's6', 6],
    ]);
    expect([r.p0Count, r.p1Count, r.p2Count]).toEqual([3, 2, 2]);
    expect(r.p0Count + r.p1Count + r.p2Count).toBe(r.blockers.length);
    expect(r.ready).toBe(false);
  });

  it('is deterministic and leaves its input untouched', () => {
    const input = {
      steps: [
        { step: 'a', verdict: 'fail', severity: 'P2', manualIntervention: true },
        { step: 'b', verdict: 'skipped' },
        { step: 'c', verdict: 'pass' },
      ],
    };
    const before = JSON.parse(JSON.stringify(input));
    input.steps.forEach((s) => Object.freeze(s));
    Object.freeze(input.steps);
    Object.freeze(input);
    const first = buildReadinessBaselineReport(input);
    expect(buildReadinessBaselineReport(input)).toEqual(first);
    expect(input).toEqual(before);
  });

  it('treats holes in a sparse steps array as malformed steps, not as passes', () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [{ step: 'a', verdict: 'pass' }, , { step: 'c', verdict: 'pass' }];
    expect(buildReadinessBaselineReport({ steps: sparse })).toEqual({
      ready: false, p0Count: 1, p1Count: 0, p2Count: 0, blockers: [p0('step_1', 1, 'malformed_step')],
    });
    const allHoles = buildReadinessBaselineReport({ steps: new Array(3) });
    expect(allHoles.ready).toBe(false);
    expect(allHoles.blockers.map((b) => [b.step, b.errorCode])).toEqual([
      ['step_0', 'malformed_step'], ['step_1', 'malformed_step'], ['step_2', 'malformed_step'],
    ]);
  });

  it('ignores extra top-level fields: only steps decide readiness', () => {
    const r = buildReadinessBaselineReport({ ready: true, blockers: [], steps: [{ step: 'a', verdict: 'fail' }] });
    expect(r.ready).toBe(false);
    expect(r.p0Count).toBe(1);
  });
});
