import { median, splitPilotOutcomes } from '../pilotOutcomeAttribution';

const rec = (id: string, verifiedOutcome: boolean, durationMs: number, interventions = 0) => ({
  requestId: id,
  accountId: 'gloco',
  verifiedOutcome,
  durationMs,
  humanInterventions: Array.from({ length: interventions }, () => ({ actor: 'harsha', kind: 'slack_reply' })),
});

describe('splitPilotOutcomes', () => {
  it('partitions autonomous, human-assisted and unverified records', () => {
    const r = splitPilotOutcomes([rec('a', true, 100), rec('b', true, 300, 1), rec('c', false, 50), rec('d', false, 70, 2)]);
    expect(r.buckets.autonomous_verified.map((x) => x.requestId)).toEqual(['a']);
    expect(r.buckets.human_assisted_verified.map((x) => x.requestId)).toEqual(['b']);
    expect(r.buckets.unverified_or_failed.map((x) => x.requestId)).toEqual(['c', 'd']);
    expect(r.invalidRecords).toEqual([]);
  });

  it('reports counts, rates and medians separately', () => {
    const r = splitPilotOutcomes([rec('a', true, 100), rec('b', true, 300), rec('c', true, 200), rec('d', true, 1000, 1), rec('e', true, 2000, 1), rec('f', false, 1)]);
    expect(r.summary.validTotal).toBe(6);
    expect(r.summary.autonomous_verified).toEqual({ count: 3, rate: 0.5, medianDurationMs: 200 });
    expect(r.summary.human_assisted_verified).toEqual({ count: 2, rate: 2 / 6, medianDurationMs: 1500 });
    expect(r.summary.unverified_or_failed).toEqual({ count: 1, rate: 1 / 6 });
  });

  it('returns zeroed metrics for empty input', () => {
    const r = splitPilotOutcomes([]);
    expect(r.summary).toEqual({
      validTotal: 0,
      autonomous_verified: { count: 0, rate: 0, medianDurationMs: null },
      human_assisted_verified: { count: 0, rate: 0, medianDurationMs: null },
      unverified_or_failed: { count: 0, rate: 0 },
    });
  });

  it('surfaces malformed records without inflating the autonomous rate', () => {
    const r = splitPilotOutcomes([
      rec('a', true, 100),
      { requestId: 'x', accountId: 'gloco', verifiedOutcome: true, durationMs: 5 }, // missing interventions
      null,
      { ...rec('y', true, 10), durationMs: -1 },
      { ...rec('z', true, 10), humanInterventions: ['oops'] },
    ]);
    expect(r.summary.validTotal).toBe(1);
    expect(r.summary.autonomous_verified.count).toBe(1);
    expect(r.invalidRecords).toEqual([
      { index: 1, errors: ['humanInterventions must be an array'] },
      { index: 2, errors: ['record must be an object'] },
      { index: 3, errors: ['durationMs must be a finite non-negative number'] },
      { index: 4, errors: ['humanInterventions entries must be objects'] },
    ]);
  });

  it('does not mutate input', () => {
    const input = [rec('b', true, 3), rec('a', true, 1)];
    const copy = JSON.parse(JSON.stringify(input));
    splitPilotOutcomes(input);
    expect(input).toEqual(copy);
  });
});

describe('median', () => {
  it('handles empty, odd and even', () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});
