import { createSignupAttributionFlow } from './signupAttribution';
import { csuiteSink } from './signupAttributionCsuite';

/**
 * The active sign-up attribution flow, and the ONE place that chooses the measurement service. Callers (registration, server start
 * and shutdown) use these three functions and never name a vendor. To change the service, change the sink on the next line.
 */
const flow = createSignupAttributionFlow({ sink: csuiteSink });

export const recordSignupAttribution = flow.recordSignupAttribution;
export const recoverSignupAttribution = flow.recoverSignupAttribution;
export const settleSignupAttribution = flow.settleSignupAttribution;
