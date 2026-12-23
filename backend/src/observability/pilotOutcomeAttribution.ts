/**
 * ENG-3324 (child of ENG-2850): split pilot request outcomes into autonomous
 * harness wins vs human-rescued wins so downstream evals (ENG-2844) never
 * credit the harness with a human-assisted result. Pure; no I/O.
 */

export interface HumanIntervention {
  at?: string;
  actor?: string;
  kind?: string;
}

export interface PilotRequestRecord {
  requestId: string;
  accountId: string;
  verifiedOutcome: boolean;
  durationMs: number;
  humanInterventions: HumanIntervention[];
}

export type AttributionBucket = 'autonomous_verified' | 'human_assisted_verified' | 'unverified_or_failed';

export interface InvalidRecord {
  index: number;
  errors: string[];
}

export interface BucketSummary {
  count: number;
  rate: number;
  medianDurationMs: number | null;
}

export interface PilotAttributionResult {
  buckets: Record<AttributionBucket, PilotRequestRecord[]>;
  invalidRecords: InvalidRecord[];
  summary: {
    validTotal: number;
    autonomous_verified: BucketSummary;
    human_assisted_verified: BucketSummary;
    unverified_or_failed: { count: number; rate: number };
  };
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

export function validatePilotRequestRecord(raw: unknown): { ok: true; value: PilotRequestRecord } | { ok: false; errors: string[] } {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['record must be an object'] };
  }
  const r = raw as Record<string, unknown>;
  const errors: string[] = [];
  if (!isNonEmptyString(r.requestId)) errors.push('requestId must be a non-empty string');
  if (!isNonEmptyString(r.accountId)) errors.push('accountId must be a non-empty string');
  if (typeof r.verifiedOutcome !== 'boolean') errors.push('verifiedOutcome must be a boolean');
  if (typeof r.durationMs !== 'number' || !Number.isFinite(r.durationMs) || r.durationMs < 0) {
    errors.push('durationMs must be a finite non-negative number');
  }
  if (!Array.isArray(r.humanInterventions)) {
    errors.push('humanInterventions must be an array');
  } else if (r.humanInterventions.some((h) => h === null || typeof h !== 'object' || Array.isArray(h))) {
    errors.push('humanInterventions entries must be objects');
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      requestId: r.requestId as string,
      accountId: r.accountId as string,
      verifiedOutcome: r.verifiedOutcome as boolean,
      durationMs: r.durationMs as number,
      humanInterventions: r.humanInterventions as HumanIntervention[],
    },
  };
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function classifyPilotRequest(rec: PilotRequestRecord): AttributionBucket {
  if (!rec.verifiedOutcome) return 'unverified_or_failed';
  return rec.humanInterventions.length > 0 ? 'human_assisted_verified' : 'autonomous_verified';
}

/** Invalid records are excluded from every bucket and every rate denominator. */
export function splitPilotOutcomes(records: unknown[]): PilotAttributionResult {
  const buckets: PilotAttributionResult['buckets'] = {
    autonomous_verified: [],
    human_assisted_verified: [],
    unverified_or_failed: [],
  };
  const invalidRecords: InvalidRecord[] = [];
  (Array.isArray(records) ? records : []).forEach((raw, index) => {
    const v = validatePilotRequestRecord(raw);
    if (!v.ok) invalidRecords.push({ index, errors: v.errors });
    else buckets[classifyPilotRequest(v.value)].push(v.value);
  });
  const validTotal =
    buckets.autonomous_verified.length + buckets.human_assisted_verified.length + buckets.unverified_or_failed.length;
  const rate = (n: number) => (validTotal === 0 ? 0 : n / validTotal);
  const verifiedSummary = (b: PilotRequestRecord[]): BucketSummary => ({
    count: b.length,
    rate: rate(b.length),
    medianDurationMs: median(b.map((r) => r.durationMs)),
  });
  return {
    buckets,
    invalidRecords,
    summary: {
      validTotal,
      autonomous_verified: verifiedSummary(buckets.autonomous_verified),
      human_assisted_verified: verifiedSummary(buckets.human_assisted_verified),
      unverified_or_failed: {
        count: buckets.unverified_or_failed.length,
        rate: rate(buckets.unverified_or_failed.length),
      },
    },
  };
}
