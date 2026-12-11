/**
 * ENG-3325 (child of ENG-2879): fresh-account readiness baseline report, pure.
 */
import { buildReadinessBaselineReport } from '../zomaReadinessBaseline';

describe('ENG-3325 buildReadinessBaselineReport', () => {
  it('clean pass with no manual steps is ready with zero counts', () => {
    const r = buildReadinessBaselineReport({
      steps: [
        { step: 'connect_meta', verdict: 'pass' },
        { step: 'select_page', verdict: 'pass' },
        { step: 'launch_first_ad', verdict: 'pass' },
      ],
    });
    expect(r).toEqual({ ready: true, p0Count: 0, p1Count: 0, p2Count: 0, blockers: [] });
  });

  it('mixed P0/P1/P2 failures sort by severity then step order', () => {
    const r = buildReadinessBaselineReport({
      steps: [
        { step: 'connect_meta', verdict: 'fail', severity: 'P2', errorCode: 'rate_limited' },
        { step: 'select_page', verdict: 'fail', severity: 'P1', errorCode: 'page_permission' },
        { step: 'billing', verdict: 'fail', severity: 'P0', errorCode: 'billing_rejected' },
        { step: 'creative', verdict: 'fail', severity: 'P0', errorCode: 'invalid_creative' },
        { step: 'launch_first_ad', verdict: 'pass' },
      ],
    });
    expect(r.ready).toBe(false);
    expect([r.p0Count, r.p1Count, r.p2Count]).toEqual([2, 1, 1]);
    expect(r.blockers.map((b) => [b.severity, b.step, b.errorCode])).toEqual([
      ['P0', 'billing', 'billing_rejected'],
      ['P0', 'creative', 'invalid_creative'],
      ['P1', 'select_page', 'page_permission'],
      ['P2', 'connect_meta', 'rate_limited'],
    ]);
    // deterministic: same input, same output
    expect(buildReadinessBaselineReport({ steps: [] })).toEqual(buildReadinessBaselineReport({ steps: [] }));
  });

  it('manual-step flag makes a pass a blocker and escalates P2 to P1', () => {
    const r = buildReadinessBaselineReport({
      steps: [
        { step: 'connect_meta', verdict: 'pass', manualIntervention: true },
        { step: 'pixel', verdict: 'fail', severity: 'P2', errorCode: 'pixel_missing', manualIntervention: true },
      ],
    });
    expect(r.ready).toBe(false);
    expect(r.blockers).toEqual([
      { severity: 'P1', step: 'connect_meta', stepIndex: 0, errorCode: 'manual_intervention_required', manualIntervention: true },
      { severity: 'P1', step: 'pixel', stepIndex: 1, errorCode: 'pixel_missing', manualIntervention: true },
    ]);
  });

  it.each([
    ['null', null, 'malformed_transcript'],
    ['no steps', {}, 'malformed_transcript'],
    ['steps not array', { steps: 'x' }, 'malformed_transcript'],
    ['empty steps', { steps: [] }, 'empty_transcript'],
  ])('fails closed as P0 for %s', (_n, input, code) => {
    const r = buildReadinessBaselineReport(input);
    expect(r.ready).toBe(false);
    expect(r.p0Count).toBe(1);
    expect(r.blockers[0].errorCode).toBe(code);
  });

  it('partial/malformed steps become P0 without throwing', () => {
    const r = buildReadinessBaselineReport({
      steps: [{ step: 'ok', verdict: 'pass' }, null, { step: 'bad', verdict: 'maybe' }, { verdict: 'fail' }],
    });
    expect(r.ready).toBe(false);
    expect(r.p0Count).toBe(3);
    expect(r.blockers.map((b) => [b.step, b.errorCode])).toEqual([
      ['step_1', 'malformed_step'],
      ['bad', 'malformed_step'],
      ['step_3', 'malformed_step'],
    ]);
  });
});
