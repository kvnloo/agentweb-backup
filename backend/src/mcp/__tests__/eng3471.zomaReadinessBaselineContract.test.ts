/**
 * ENG-3471 (child of ENG-2912): contract tests for the readiness baseline report.
 * Pure: no network and no ad account. Extends eng3325 with the input validation,
 * failure-classification and report-shape edges it leaves open.
 *
 * The mocked first-ad run harness this file also covered was deleted in ENG-3501; the
 * run-isolation cases now go through the live write path in eng3501.
 */
import { buildReadinessBaselineReport, type ReadinessBlocker } from '../zomaReadinessBaseline';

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
