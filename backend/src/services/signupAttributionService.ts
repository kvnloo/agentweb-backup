import { createSignupAttributionFlow, signupAttributionEnabled } from './signupAttribution';
import { csuiteSink } from './signupAttributionCsuite';

/**
 * The active sign-up attribution flow, and the ONE place that chooses the measurement service. Callers (registration, the MCP tool list, server start
 * and shutdown) use these functions and never name a vendor. To change the service, change the sink on the next line.
 */
const flow = createSignupAttributionFlow({ sink: csuiteSink });

export const recordSignupAttribution = flow.recordSignupAttribution;
export const recordToolListRead = flow.recordToolListRead;
export const recoverSignupAttribution = flow.recoverSignupAttribution;
export const settleSignupAttribution = flow.settleSignupAttribution;

export async function recordPreviousDayKeyUsage(now: Date): Promise<void> {
  if (!signupAttributionEnabled() || !csuiteSink.usage || !(await csuiteSink.ready())) return;
  const { reportZomaDailyUsage } = await import('./zomaDailyUsage');
  await reportZomaDailyUsage(now, csuiteSink);
}
