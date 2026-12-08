/**
 * ENG-3254: decide whether a scheduled run delivered its work.
 *
 * A run that hit the step cap (terminationReason 'iteration_limit') comes back
 * with success=false even when every required function and keyword was met, so
 * a capped-but-complete run used to be filed as "Scheduled Chat Failed" on
 * every recurrence. It counts as delivered when nothing is missing; the
 * terminationReason stays on the stored run record so the cap is still visible.
 *
 * A session_limit pause is waiting for a person and is never delivered, and a
 * capped run with any miss still fails.
 */
export interface ScheduledRunDeliveryInput {
  success: boolean;
  terminationReason?: 'iteration_limit' | 'session_limit';
  deferredUnresolved?: boolean;
  functionCallMisses?: string[];
  keywordMisses?: string[];
}

export function isScheduledRunDelivered(
  result: ScheduledRunDeliveryInput,
  opts: { linkedInInviteSendRequirementMissed?: boolean } = {},
): boolean {
  if (result.deferredUnresolved || opts.linkedInInviteSendRequirementMissed) return false;
  if (result.success) return true;
  return result.terminationReason === 'iteration_limit'
    && (result.functionCallMisses?.length ?? 1) === 0
    && (result.keywordMisses?.length ?? 1) === 0;
}
