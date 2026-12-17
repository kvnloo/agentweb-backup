import { createSignupAttributionFlow, type SignupAttributionSink } from './signupAttribution';
import { csuiteSink } from './signupAttributionCsuite';

/**
 * The active sign-up attribution flow, and the ONE place that chooses the measurement service. Callers (registration, the MCP tool list, server start
 * and shutdown) use these functions and never name a vendor. To change the service, change the sink on the next line.
 */
const sink: SignupAttributionSink = csuiteSink;
const flow = createSignupAttributionFlow({ sink });

export const recordSignupAttribution = flow.recordSignupAttribution;
export const recordSignupLiveKey = flow.recordSignupLiveKey;
export const recordToolListRead = flow.recordToolListRead;
export const recoverSignupAttribution = flow.recoverSignupAttribution;
export const settleSignupAttribution = flow.settleSignupAttribution;

export const signupPaymentAttribution: Pick<SignupAttributionSink, 'paid' | 'refunded'> & { ready: () => Promise<boolean> } = {
  ready: () => sink.ready(),
  paid: (input) => sink.paid?.(input) ?? Promise.resolve(),
  refunded: (input) => sink.refunded?.(input) ?? Promise.resolve(),
};
