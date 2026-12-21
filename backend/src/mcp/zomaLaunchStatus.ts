/**
 * ENG-3330 (child of ENG-2883): Zoma ad creation / submission status accuracy.
 *
 * Pure: given the ordered per-stage results of a launch (campaign -> ad set ->
 * creative -> ad -> submit), classify it as success, partial, or failure and
 * build a status message. A launch is only "success" when every stage returned
 * a 2xx with an id and no platform rejection. Any non-2xx, missing id, or
 * platform rejection names the failed stage and never yields a success message.
 * Malformed input fails closed; this module never throws.
 */

export const LAUNCH_STAGES = ['campaign', 'ad_set', 'creative', 'ad', 'submit'] as const;
export type LaunchStage = (typeof LAUNCH_STAGES)[number];

export interface LaunchStageResult {
  stage: LaunchStage;
  /** HTTP status returned by the platform call. */
  httpStatus?: number;
  /** Id of the created object (not required for `submit`). */
  id?: string | null;
  /** Platform-level rejection (e.g. ad review rejected, error object in a 200 body). */
  rejected?: boolean;
  error?: string | null;
}

export type LaunchOutcome = 'success' | 'partial' | 'failure';

export interface LaunchStatus {
  outcome: LaunchOutcome;
  /** First stage that failed; undefined only on success. */
  failedStage?: LaunchStage;
  /** Ids of objects that were actually created (so partial launches can be cleaned up). */
  createdIds: Partial<Record<LaunchStage, string>>;
  message: string;
}

const STAGE_LABEL: Record<LaunchStage, string> = {
  campaign: 'campaign',
  ad_set: 'ad set',
  creative: 'creative',
  ad: 'ad',
  submit: 'submission',
};

function stageSucceeded(r: LaunchStageResult): boolean {
  const s = r.httpStatus;
  if (typeof s !== 'number' || !Number.isInteger(s) || s < 200 || s > 299) return false;
  if (r.rejected === true) return false;
  if (r.error) return false;
  if (r.stage !== 'submit' && (typeof r.id !== 'string' || r.id.trim() === '')) return false;
  return true;
}

function isStageResult(v: unknown): v is LaunchStageResult {
  return (
    typeof v === 'object' &&
    v !== null &&
    (LAUNCH_STAGES as readonly string[]).includes((v as { stage?: unknown }).stage as string)
  );
}

export function classifyLaunch(results: unknown): LaunchStatus {
  const createdIds: Partial<Record<LaunchStage, string>> = {};
  if (!Array.isArray(results) || results.length === 0 || !results.every(isStageResult)) {
    return {
      outcome: 'failure',
      failedStage: 'campaign',
      createdIds,
      message: 'Launch failed: no valid platform response was received. Nothing was published.',
    };
  }

  const byStage = new Map<LaunchStage, LaunchStageResult>();
  for (const r of results) byStage.set(r.stage, r);

  for (const stage of LAUNCH_STAGES) {
    const r = byStage.get(stage);
    if (r && stageSucceeded(r)) {
      if (typeof r.id === 'string' && r.id.trim()) createdIds[stage] = r.id;
      continue;
    }
    const created = Object.keys(createdIds) as LaunchStage[];
    const reason = !r
      ? 'no response'
      : r.rejected
        ? `rejected by the platform${r.error ? `: ${r.error}` : ''}`
        : r.error
          ? r.error
          : typeof r.httpStatus === 'number' && (r.httpStatus < 200 || r.httpStatus > 299)
            ? `HTTP ${r.httpStatus}`
            : 'no id returned';
    const outcome: LaunchOutcome = created.length > 0 ? 'partial' : 'failure';
    const createdText = created.length
      ? ` Created before the failure: ${created.map((s) => `${STAGE_LABEL[s]} ${createdIds[s]}`).join(', ')}.`
      : '';
    return {
      outcome,
      failedStage: stage,
      createdIds,
      message: `Launch ${outcome === 'partial' ? 'partially failed' : 'failed'} at the ${STAGE_LABEL[stage]} stage (${reason}). The ad is not live.${createdText}`,
    };
  }

  return {
    outcome: 'success',
    createdIds,
    message: `Ad submitted successfully (ad ${createdIds.ad}).`,
  };
}
