/**
 * ENG-3311 (ENG-2850.1): pure aggregator for Emma→Hermes pilot telemetry.
 *
 * Folds a list of pilot events into per-client and per-workType metrics,
 * separating autonomous verified completions from human-assisted ones.
 * No I/O: callers pass events in, get metrics + rejected-event list out.
 */

export const PILOT_WORK_TYPES = ['strategy', 'asset_creation_review', 'reporting', 'debugging'] as const;
export const PILOT_AGENTS = ['yugo', 'hue', 'remy'] as const;
export const PILOT_EVENT_TYPES = ['request_started', 'outcome_verified', 'human_intervened', 'request_failed'] as const;

export type PilotWorkType = (typeof PILOT_WORK_TYPES)[number];
export type PilotAgent = (typeof PILOT_AGENTS)[number];
export type PilotEventType = (typeof PILOT_EVENT_TYPES)[number];

export interface PilotEvent {
  type: PilotEventType;
  requestId: string;
  clientId: string;
  channelId: string;
  agent: PilotAgent;
  workType: PilotWorkType;
  timestampMs: number;
}

export interface RejectedPilotEvent {
  index: number;
  reason: string;
}

export interface PilotMetrics {
  totalRequests: number;
  verifiedCount: number;
  verifiedRate: number;
  failedCount: number;
  humanInterventionCount: number;
  humanInterventionRate: number;
  autonomousVerifiedCount: number;
  humanAssistedVerifiedCount: number;
  medianTimeToCompleteMs: number | null;
  p90TimeToCompleteMs: number | null;
}

export interface PilotTelemetryReport {
  overall: PilotMetrics;
  byClient: Record<string, PilotMetrics>;
  byWorkType: Partial<Record<PilotWorkType, PilotMetrics>>;
  rejected: RejectedPilotEvent[];
}

interface RequestState {
  clientId: string;
  workType: PilotWorkType;
  startedAt: number | null;
  verifiedAt: number | null;
  failed: boolean;
  humanIntervened: boolean;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

function validate(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return 'event is not an object';
  const e = raw as Record<string, unknown>;
  if (!PILOT_EVENT_TYPES.includes(e.type as PilotEventType)) return `unknown event type: ${String(e.type)}`;
  for (const f of ['requestId', 'clientId', 'channelId'] as const) {
    if (!isNonEmptyString(e[f])) return `missing required field: ${f}`;
  }
  if (!PILOT_AGENTS.includes(e.agent as PilotAgent)) return `unknown agent: ${String(e.agent)}`;
  if (!PILOT_WORK_TYPES.includes(e.workType as PilotWorkType)) return `unknown workType: ${String(e.workType)}`;
  if (typeof e.timestampMs !== 'number' || !Number.isFinite(e.timestampMs) || e.timestampMs < 0) {
    return 'invalid timestampMs';
  }
  return null;
}

/** Nearest-rank percentile over a pre-sorted ascending array. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

export function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function computeMetrics(requests: RequestState[]): PilotMetrics {
  const total = requests.length;
  const verified = requests.filter((r) => r.verifiedAt !== null);
  const human = requests.filter((r) => r.humanIntervened).length;
  const durations = verified
    .filter((r) => r.startedAt !== null)
    .map((r) => (r.verifiedAt as number) - (r.startedAt as number))
    .sort((a, b) => a - b);
  return {
    totalRequests: total,
    verifiedCount: verified.length,
    verifiedRate: total === 0 ? 0 : verified.length / total,
    failedCount: requests.filter((r) => r.failed && r.verifiedAt === null).length,
    humanInterventionCount: human,
    humanInterventionRate: total === 0 ? 0 : human / total,
    autonomousVerifiedCount: verified.filter((r) => !r.humanIntervened).length,
    humanAssistedVerifiedCount: verified.filter((r) => r.humanIntervened).length,
    medianTimeToCompleteMs: median(durations),
    p90TimeToCompleteMs: percentile(durations, 90),
  };
}

export function aggregatePilotTelemetry(events: readonly unknown[]): PilotTelemetryReport {
  const rejected: RejectedPilotEvent[] = [];
  const requests = new Map<string, RequestState>();

  (Array.isArray(events) ? events : []).forEach((raw, index) => {
    const reason = validate(raw);
    if (reason) {
      rejected.push({ index, reason });
      return;
    }
    const e = raw as PilotEvent;
    let state = requests.get(e.requestId);
    if (!state) {
      state = { clientId: e.clientId, workType: e.workType, startedAt: null, verifiedAt: null, failed: false, humanIntervened: false };
      requests.set(e.requestId, state);
    } else if (state.clientId !== e.clientId || state.workType !== e.workType) {
      rejected.push({ index, reason: 'clientId/workType conflicts with earlier event for request' });
      return;
    }
    switch (e.type) {
      case 'request_started':
        if (state.startedAt !== null) {
          rejected.push({ index, reason: 'duplicate request_started' });
          return;
        }
        if (state.verifiedAt !== null && e.timestampMs > state.verifiedAt) {
          rejected.push({ index, reason: 'negative duration' });
          return;
        }
        state.startedAt = e.timestampMs;
        break;
      case 'outcome_verified':
        if (state.startedAt !== null && e.timestampMs < state.startedAt) {
          rejected.push({ index, reason: 'negative duration' });
          return;
        }
        if (state.verifiedAt === null) state.verifiedAt = e.timestampMs;
        break;
      case 'human_intervened':
        state.humanIntervened = true;
        break;
      case 'request_failed':
        state.failed = true;
        break;
    }
  });

  const all = [...requests.values()];
  const byClient: Record<string, PilotMetrics> = {};
  for (const clientId of new Set(all.map((r) => r.clientId))) {
    byClient[clientId] = computeMetrics(all.filter((r) => r.clientId === clientId));
  }
  const byWorkType: Partial<Record<PilotWorkType, PilotMetrics>> = {};
  for (const wt of PILOT_WORK_TYPES) {
    const subset = all.filter((r) => r.workType === wt);
    if (subset.length) byWorkType[wt] = computeMetrics(subset);
  }
  return { overall: computeMetrics(all), byClient, byWorkType, rejected };
}
