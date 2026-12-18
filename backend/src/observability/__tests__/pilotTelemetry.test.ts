import { aggregatePilotTelemetry, median, percentile, PilotEvent } from '../pilotTelemetry';

const ev = (o: Partial<PilotEvent> & Pick<PilotEvent, 'type' | 'requestId' | 'timestampMs'>): PilotEvent => ({
  clientId: 'gloco',
  channelId: 'C1',
  agent: 'yugo',
  workType: 'reporting',
  ...o,
});

const run = (id: string, start: number, end: number, extra: Partial<PilotEvent> = {}, human = false): PilotEvent[] => [
  ev({ type: 'request_started', requestId: id, timestampMs: start, ...extra }),
  ...(human ? [ev({ type: 'human_intervened', requestId: id, timestampMs: start + 1, ...extra })] : []),
  ev({ type: 'outcome_verified', requestId: id, timestampMs: end, ...extra }),
];

describe('ENG-3311 pilot telemetry aggregator', () => {
  it('empty input yields zeroed metrics and no rejections', () => {
    const r = aggregatePilotTelemetry([]);
    expect(r.overall).toMatchObject({ totalRequests: 0, verifiedRate: 0, humanInterventionRate: 0, medianTimeToCompleteMs: null, p90TimeToCompleteMs: null });
    expect(r.byClient).toEqual({});
    expect(r.rejected).toEqual([]);
  });

  it('autonomous-only runs: all verified, zero intervention', () => {
    const r = aggregatePilotTelemetry([...run('a', 0, 100), ...run('b', 0, 300)]);
    expect(r.overall).toMatchObject({ totalRequests: 2, verifiedCount: 2, verifiedRate: 1, humanInterventionCount: 0, autonomousVerifiedCount: 2, humanAssistedVerifiedCount: 0, medianTimeToCompleteMs: 200 });
  });

  it('mixed human-intervened runs split per client and workType', () => {
    const r = aggregatePilotTelemetry([
      ...run('a', 0, 100),
      ...run('b', 0, 200, { clientId: 'neurrea', workType: 'strategy', agent: 'hue' }, true),
      ev({ type: 'request_started', requestId: 'c', timestampMs: 0, clientId: 'neurrea', workType: 'debugging' }),
      ev({ type: 'request_failed', requestId: 'c', timestampMs: 50, clientId: 'neurrea', workType: 'debugging' }),
    ]);
    expect(r.overall).toMatchObject({ totalRequests: 3, verifiedCount: 2, failedCount: 1, humanInterventionCount: 1, autonomousVerifiedCount: 1, humanAssistedVerifiedCount: 1 });
    expect(r.overall.humanInterventionRate).toBeCloseTo(1 / 3);
    expect(r.byClient.gloco).toMatchObject({ totalRequests: 1, humanInterventionCount: 0 });
    expect(r.byClient.neurrea).toMatchObject({ totalRequests: 2, verifiedCount: 1, verifiedRate: 0.5, humanInterventionRate: 0.5 });
    expect(r.byWorkType.strategy).toMatchObject({ humanAssistedVerifiedCount: 1, medianTimeToCompleteMs: 200 });
    expect(r.byWorkType.asset_creation_review).toBeUndefined();
  });

  it('median and p90 edge cases (nearest-rank)', () => {
    expect(median([])).toBeNull();
    expect(median([5])).toBe(5);
    expect(median([1, 3])).toBe(2);
    expect(percentile([7], 90)).toBe(7);
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(percentile(ten, 90)).toBe(9);
    expect(percentile([...ten, 11], 90)).toBe(10);
    const events = ten.flatMap((d, i) => run(`r${i}`, 1000, 1000 + d * 10));
    expect(aggregatePilotTelemetry(events).overall).toMatchObject({ medianTimeToCompleteMs: 55, p90TimeToCompleteMs: 90 });
  });

  it('flags malformed events deterministically without throwing', () => {
    const bad: unknown[] = [
      null,
      { ...ev({ type: 'request_started', requestId: 'x', timestampMs: 1 }), clientId: '' },
      { ...ev({ type: 'request_started', requestId: 'x', timestampMs: 1 }), workType: 'sales' },
      { ...ev({ type: 'request_started', requestId: 'x', timestampMs: 1 }), agent: 'emma' },
      { ...ev({ type: 'request_started', requestId: 'x', timestampMs: 1 }), type: 'nope' },
      { ...ev({ type: 'request_started', requestId: 'x', timestampMs: 1 }), timestampMs: Number.NaN },
      ev({ type: 'request_started', requestId: 'n', timestampMs: 500 }),
      ev({ type: 'outcome_verified', requestId: 'n', timestampMs: 100 }),
    ];
    const go = () => aggregatePilotTelemetry(bad);
    expect(go).not.toThrow();
    const r = go();
    expect(r.rejected.map((x) => x.index)).toEqual([0, 1, 2, 3, 4, 5, 7]);
    expect(r.rejected[1].reason).toBe('missing required field: clientId');
    expect(r.rejected[2].reason).toBe('unknown workType: sales');
    expect(r.rejected[6].reason).toBe('negative duration');
    expect(r).toEqual(go());
    expect(r.overall).toMatchObject({ totalRequests: 1, verifiedCount: 0 });
  });
});
