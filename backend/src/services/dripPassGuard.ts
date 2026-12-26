/**
 * ENG-3261: where a worker pass judged an enrollment, and whether the row is still there. Kept apart from dripSequenceDb (type imports only) so the worker
 * and the connection-request step share one definition with the table's own condition (dripSequenceDb's `passCondition`), whatever a test fakes.
 */
import type { EnrollmentPassGuard, SequenceEnrollment } from './dripSequenceDb';

/**
 * Where this pass judged the enrollment: the step it works and the claim it took (stamped on its copy when claimed). A LinkedIn step's writes land only while
 * the row is still active at that step, so a pass that outlived its claim never pulls back a step another server moved on.
 * A wait, snooze, release, hold note or pass-over also needs the claim to be still this pass's: another server that took it over decides that step now. The
 * record of a step that went out, or may have (moved on or completed, and its final note), does not: it is never lost to a later claim (a step whose send
 * was not recorded would be sent again).
 */
export function passGuard(enrollment: Pick<SequenceEnrollment, 'currentStep' | 'claimedAt'>, withClaim = true): EnrollmentPassGuard {
  return { step: enrollment.currentStep, ...(withClaim && enrollment.claimedAt ? { claimedAt: enrollment.claimedAt } : {}) };
}

/** The guard's condition, judged on a row read consistently: active, at the guard's step and (when it names one) under its claim. */
export function rowHoldsPass(row: Pick<SequenceEnrollment, 'status' | 'currentStep' | 'claimedAt'> | null | undefined, guard: EnrollmentPassGuard): boolean {
  return !!row && row.status === 'active' && row.currentStep === guard.step && (!guard.claimedAt || row.claimedAt === guard.claimedAt);
}

/**
 * ENG-3261: right before a send, this pass no longer holds the enrollment (its claim was taken over after the stale window, or the row moved on or ended):
 * nothing is sent and nothing is written. The server that holds the claim, or moved the row, decides the step; a refused guarded write would land nowhere
 * either (the condition is the same), so none is tried.
 */
export class PassNotHeldError extends Error {
  constructor(readonly enrollmentId: string, readonly what: string) {
    super(`Enrollment ${enrollmentId}: this pass no longer holds it; its ${what} is not sent, and nothing is written`);
    this.name = 'PassNotHeldError';
  }
}
