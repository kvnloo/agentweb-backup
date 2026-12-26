import { createSignupAttributionFlow, signupAttributionEnabled, type SignupAttributionSink } from './signupAttribution';
import { csuiteSink } from './signupAttributionCsuite';

/**
 * The active sign-up attribution flow, and the ONE place that chooses the measurement service. Callers (registration, the MCP tool list, server start
 * and shutdown) use these functions and never name a vendor. To change the service, change the sink on the next line.
 */
const sink: SignupAttributionSink = csuiteSink;
const flow = createSignupAttributionFlow({ sink });

export const recordSignupAttribution = flow.recordSignupAttribution;
export const recordSignupLiveKey = flow.recordSignupLiveKey;
export const recordSignupConnection = flow.recordSignupConnection;
export const recordSignupMilestone = flow.recordSignupMilestone;
export const recordAgentPageRead = flow.recordAgentPageRead;
export const recordToolListRead = flow.recordToolListRead;
export const recoverSignupAttribution = flow.recoverSignupAttribution;
export const settleSignupAttribution = flow.settleSignupAttribution;

export const signupPaymentAttribution: Pick<SignupAttributionSink, 'paid' | 'refunded' | 'subscriptionEnded'> & { ready: () => Promise<boolean> } = {
  ready: () => sink.ready(),
  paid: (input) => sink.paid?.(input) ?? Promise.resolve(),
  refunded: (input) => sink.refunded?.(input) ?? Promise.resolve(),
  subscriptionEnded: (input) => sink.subscriptionEnded?.(input) ?? Promise.resolve(),
};

const settledUsageDays = new Set<string>();
const queuedUsageDays = new Set<string>();
export type DailyUsageOutcome = 'not_ready' | 'not_due' | 'settled' | 'claimed_elsewhere' | 'done';

/**
 * Reports the previous UTC day's key usage. Safe to call as often as you like, from every instance: it does something only inside the window after 00:05 UTC, only when the kit can
 * record usage, and only for the instance that holds the day's lease (a conditional write). A run that fails leaves the lease to run out (ten minutes), after which the next check, here or on
 * another instance, takes the day over: a deploy or a failed read at 00:05 therefore still delivers the day, up to six hours late. Rows already written by a failed run are sent again
 * and not queued twice.
 */
export async function recordPreviousDayKeyUsage(now: Date = new Date()): Promise<DailyUsageOutcome> {
  if (!signupAttributionEnabled() || !sink.usage || !sink.usageReady || !sink.usageDone) return 'not_ready';
  const { usageDayDue, reportZomaDailyUsage, claimUsageDay, finishUsageDay } = await import('./zomaDailyUsage');
  const due = usageDayDue(now);
  if (!due) return 'not_due';
  if (settledUsageDays.has(due.day)) return 'settled';
  if (!(await sink.usageReady())) return 'not_ready';
  const owner = await claimUsageDay(due.day, now.getTime());
  if (!owner) return 'claimed_elsewhere'; // not remembered: if the holder fails, its lease runs out and a later check takes the day
  try {
    if (!queuedUsageDays.has(due.day)) {
      if ((await reportZomaDailyUsage(now, sink)) > 0) queuedUsageDays.add(due.day);
    }
    if (queuedUsageDays.has(due.day)) await sink.usageDone();
  } catch (error) {
    if ((error as { requeue?: boolean } | null)?.requeue) queuedUsageDays.delete(due.day); // the kit lost the queued rows: queue them again
    throw error;
  }
  queuedUsageDays.delete(due.day);
  rememberDay(due.day);
  // Marking the day delivered is what stops another instance taking it over once the lease runs out (and sending the whole day again): a few quick tries, then said by error name.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try { await finishUsageDay(due.day, owner); break; }
    catch (error) {
      if (attempt === 3) console.warn('[zoma-daily-usage] could not mark the day delivered:', error instanceof Error ? error.name : 'UnknownError');
      else await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }
  return 'done';
}
const rememberDay = (day: string) => { if (settledUsageDays.size >= 30) settledUsageDays.clear(); settledUsageDays.add(day); };
