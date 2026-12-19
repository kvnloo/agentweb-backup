/**
 * ENG-3325 (child of ENG-2879): Zoma fresh-account readiness baseline report.
 *
 * Pure: turns a structured fresh-account first-ad run transcript (step verdicts +
 * failure classifications) into a deterministic report that groups blockers by
 * severity P0 -> P1 -> P2, then step order. Malformed or partial input fails closed
 * as a P0 blocker instead of throwing.
 */

export type ReadinessSeverity = 'P0' | 'P1' | 'P2';
export type StepVerdict = 'pass' | 'fail' | 'skipped';

export interface ReadinessStepInput {
  step: string;
  verdict: StepVerdict;
  /** Structured failure classification (e.g. from metaReadFailureResult). */
  errorCode?: string;
  severity?: ReadinessSeverity;
  manualIntervention?: boolean;
}

export interface ReadinessTranscript {
  steps: ReadinessStepInput[];
}

export interface ReadinessBlocker {
  severity: ReadinessSeverity;
  step: string;
  stepIndex: number;
  errorCode: string;
  manualIntervention: boolean;
}

export interface ReadinessBaselineReport {
  ready: boolean;
  p0Count: number;
  p1Count: number;
  p2Count: number;
  blockers: ReadinessBlocker[];
}

const SEVERITY_ORDER: Record<ReadinessSeverity, number> = { P0: 0, P1: 1, P2: 2 };
const VERDICTS: ReadonlySet<string> = new Set(['pass', 'fail', 'skipped']);

const isSeverity = (v: unknown): v is ReadinessSeverity =>
  v === 'P0' || v === 'P1' || v === 'P2';

function malformed(stepIndex: number, step: string, errorCode: string): ReadinessBlocker {
  return { severity: 'P0', step, stepIndex, errorCode, manualIntervention: false };
}

function classifyStep(raw: unknown, index: number): ReadinessBlocker | null {
  if (!raw || typeof raw !== 'object') {
    return malformed(index, `step_${index}`, 'malformed_step');
  }
  const s = raw as Record<string, unknown>;
  const step = typeof s.step === 'string' && s.step.trim() ? s.step : `step_${index}`;
  if (step !== s.step || typeof s.verdict !== 'string' || !VERDICTS.has(s.verdict)) {
    return malformed(index, step, 'malformed_step');
  }
  const manual = s.manualIntervention === true;
  const errorCode =
    typeof s.errorCode === 'string' && s.errorCode.trim() ? s.errorCode : undefined;

  if (s.verdict === 'pass' && !manual) return null;

  if (s.verdict === 'pass') {
    // Passed only with a human in the loop: not fresh-account ready.
    return {
      severity: isSeverity(s.severity) ? s.severity : 'P1',
      step,
      stepIndex: index,
      errorCode: errorCode ?? 'manual_intervention_required',
      manualIntervention: true,
    };
  }

  // fail / skipped. Manual intervention escalates a P2 to P1.
  let severity: ReadinessSeverity = isSeverity(s.severity)
    ? s.severity
    : s.verdict === 'fail'
      ? 'P0'
      : 'P1';
  if (manual && severity === 'P2') severity = 'P1';
  return {
    severity,
    step,
    stepIndex: index,
    errorCode: errorCode ?? (s.verdict === 'skipped' ? 'step_skipped' : 'unclassified_failure'),
    manualIntervention: manual,
  };
}

export function buildReadinessBaselineReport(input: unknown): ReadinessBaselineReport {
  const blockers: ReadinessBlocker[] = [];
  const steps = (input as ReadinessTranscript | null | undefined)?.steps;

  if (!Array.isArray(steps)) {
    blockers.push(malformed(0, 'transcript', 'malformed_transcript'));
  } else if (steps.length === 0) {
    blockers.push(malformed(0, 'transcript', 'empty_transcript'));
  } else {
    // Index loop, not forEach: forEach skips holes, so a sparse array would read as ready.
    for (let i = 0; i < steps.length; i++) {
      const b = classifyStep(steps[i], i);
      if (b) blockers.push(b);
    }
  }

  blockers.sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.stepIndex - b.stepIndex,
  );
  const count = (sev: ReadinessSeverity) => blockers.filter((b) => b.severity === sev).length;
  return {
    ready: blockers.length === 0,
    p0Count: count('P0'),
    p1Count: count('P1'),
    p2Count: count('P2'),
    blockers,
  };
}
