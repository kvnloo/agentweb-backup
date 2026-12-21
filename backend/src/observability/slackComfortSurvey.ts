/**
 * ENG-3322 (child of ENG-2850): per-work-type Slack comfort survey.
 *
 * Pure schema validation + aggregation for pilot users' answers to
 * "how comfortable are you doing <work type> in Slack?". No I/O.
 */

export const SLACK_COMFORT_WORK_TYPES = [
  'strategy',
  'asset_creation_review',
  'reporting',
  'debugging',
] as const;

export type SlackComfortWorkType = (typeof SLACK_COMFORT_WORK_TYPES)[number];

export const SLACK_COMFORT_MIN = 1;
export const SLACK_COMFORT_MAX = 5;

export interface SlackComfortResponse {
  accountId: string;
  respondentId: string;
  /** ISO-8601 timestamp. */
  recordedAt: string;
  ratings: Record<SlackComfortWorkType, number>;
}

export type SlackComfortValidation =
  | { ok: true; value: SlackComfortResponse }
  | { ok: false; errors: string[] };

const isNonBlankString = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** Validate an untrusted payload. Fails closed; errors are deterministic and ordered. */
export function parseSlackComfortResponse(input: unknown): SlackComfortValidation {
  const errors: string[] = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['payload must be an object'] };
  }
  const p = input as Record<string, unknown>;

  for (const field of ['accountId', 'respondentId', 'recordedAt'] as const) {
    if (!isNonBlankString(p[field])) errors.push(`${field} is required`);
  }
  if (
    isNonBlankString(p.recordedAt) &&
    (!ISO_RE.test(p.recordedAt) || Number.isNaN(Date.parse(p.recordedAt)))
  ) {
    errors.push('recordedAt must be an ISO-8601 timestamp');
  }

  const ratings = p.ratings;
  if (ratings === null || typeof ratings !== 'object' || Array.isArray(ratings)) {
    errors.push('ratings is required');
  } else {
    const r = ratings as Record<string, unknown>;
    const known = new Set<string>(SLACK_COMFORT_WORK_TYPES);
    for (const key of Object.keys(r).sort()) {
      if (!known.has(key)) errors.push(`unknown work type: ${key}`);
    }
    for (const wt of SLACK_COMFORT_WORK_TYPES) {
      const v = r[wt];
      if (v === undefined) {
        errors.push(`ratings.${wt} is required`);
      } else if (
        typeof v !== 'number' ||
        !Number.isInteger(v) ||
        v < SLACK_COMFORT_MIN ||
        v > SLACK_COMFORT_MAX
      ) {
        errors.push(
          `ratings.${wt} must be an integer ${SLACK_COMFORT_MIN}-${SLACK_COMFORT_MAX}`,
        );
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  const r = ratings as Record<SlackComfortWorkType, number>;
  return {
    ok: true,
    value: {
      accountId: (p.accountId as string).trim(),
      respondentId: (p.respondentId as string).trim(),
      recordedAt: p.recordedAt as string,
      ratings: Object.fromEntries(
        SLACK_COMFORT_WORK_TYPES.map((wt) => [wt, r[wt]]),
      ) as Record<SlackComfortWorkType, number>,
    },
  };
}

export interface WorkTypeSummary {
  count: number;
  mean: number | null;
  min: number | null;
  max: number | null;
}

export interface ComfortSummary {
  responses: number;
  byWorkType: Record<SlackComfortWorkType, WorkTypeSummary>;
}

export interface SlackComfortAggregate {
  overall: ComfortSummary;
  byAccount: Record<string, ComfortSummary>;
}

function summarize(rows: readonly SlackComfortResponse[]): ComfortSummary {
  const byWorkType = {} as Record<SlackComfortWorkType, WorkTypeSummary>;
  for (const wt of SLACK_COMFORT_WORK_TYPES) {
    const vals = rows.map((row) => row.ratings[wt]);
    byWorkType[wt] =
      vals.length === 0
        ? { count: 0, mean: null, min: null, max: null }
        : {
            count: vals.length,
            mean: Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100,
            min: Math.min(...vals),
            max: Math.max(...vals),
          };
  }
  return { responses: rows.length, byWorkType };
}

/** Aggregate validated responses per account and overall. Does not mutate input. */
export function aggregateSlackComfort(
  responses: readonly SlackComfortResponse[],
): SlackComfortAggregate {
  const groups = new Map<string, SlackComfortResponse[]>();
  for (const row of responses) {
    const list = groups.get(row.accountId);
    if (list) list.push(row);
    else groups.set(row.accountId, [row]);
  }
  const byAccount: Record<string, ComfortSummary> = {};
  for (const accountId of [...groups.keys()].sort()) {
    byAccount[accountId] = summarize(groups.get(accountId)!);
  }
  return { overall: summarize(responses), byAccount };
}
