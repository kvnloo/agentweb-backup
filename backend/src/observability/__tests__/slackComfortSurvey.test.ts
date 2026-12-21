import {
  aggregateSlackComfort,
  parseSlackComfortResponse,
  SlackComfortResponse,
} from '../slackComfortSurvey';

const valid = {
  accountId: 'gloco',
  respondentId: 'u1',
  recordedAt: '2026-12-10T16:00:00Z',
  ratings: { strategy: 4, asset_creation_review: 2, reporting: 5, debugging: 3 },
};

const ok = (payload: unknown): SlackComfortResponse => {
  const r = parseSlackComfortResponse(payload);
  if (!r.ok) throw new Error(r.errors.join('; '));
  return r.value;
};

describe('parseSlackComfortResponse', () => {
  it('accepts a complete payload', () => {
    expect(ok(valid)).toEqual(valid);
  });

  it.each([null, 'x', 3, []])('rejects non-object %p', (p) => {
    expect(parseSlackComfortResponse(p)).toEqual({ ok: false, errors: ['payload must be an object'] });
  });

  it('rejects missing required fields deterministically', () => {
    expect(parseSlackComfortResponse({ accountId: ' ' })).toEqual({
      ok: false,
      errors: ['accountId is required', 'respondentId is required', 'recordedAt is required', 'ratings is required'],
    });
  });

  it('rejects unknown work types, out-of-range, non-integer and missing ratings', () => {
    const r = parseSlackComfortResponse({
      ...valid,
      recordedAt: 'yesterday',
      ratings: { strategy: 0, asset_creation_review: 2.5, reporting: 6, zeta: 3, alpha: 1 },
    });
    expect(r).toEqual({
      ok: false,
      errors: [
        'recordedAt must be an ISO-8601 timestamp',
        'unknown work type: alpha',
        'unknown work type: zeta',
        'ratings.strategy must be an integer 1-5',
        'ratings.asset_creation_review must be an integer 1-5',
        'ratings.reporting must be an integer 1-5',
        'ratings.debugging is required',
      ],
    });
  });
});

describe('aggregateSlackComfort', () => {
  it('rolls up per account and overall per work type without mutating input', () => {
    const rows = [
      ok(valid),
      ok({ ...valid, respondentId: 'u2', ratings: { strategy: 2, asset_creation_review: 4, reporting: 5, debugging: 1 } }),
      ok({ ...valid, accountId: 'neurrea', respondentId: 'u3', ratings: { strategy: 5, asset_creation_review: 5, reporting: 1, debugging: 5 } }),
    ];
    const snapshot = JSON.parse(JSON.stringify(rows));
    const agg = aggregateSlackComfort(rows);

    expect(rows).toEqual(snapshot);
    expect(Object.keys(agg.byAccount)).toEqual(['gloco', 'neurrea']);
    expect(agg.byAccount.gloco.responses).toBe(2);
    expect(agg.byAccount.gloco.byWorkType.strategy).toEqual({ count: 2, mean: 3, min: 2, max: 4 });
    expect(agg.byAccount.neurrea.byWorkType.reporting).toEqual({ count: 1, mean: 1, min: 1, max: 1 });
    expect(agg.overall.responses).toBe(3);
    expect(agg.overall.byWorkType.debugging).toEqual({ count: 3, mean: 3, min: 1, max: 5 });
    expect(agg.overall.byWorkType.asset_creation_review.mean).toBe(3.67);
  });

  it('returns empty summaries for no responses', () => {
    const agg = aggregateSlackComfort([]);
    expect(agg.byAccount).toEqual({});
    expect(agg.overall.byWorkType.strategy).toEqual({ count: 0, mean: null, min: null, max: null });
  });
});
