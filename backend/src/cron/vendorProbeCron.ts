/**
 * ENG-3401: a vendor that nobody calls cannot tell us it has run out of credits. enrich.so (email validation) was dead for three months
 * and the only sign was an error line that appears when somebody happens to validate an address. This asks once every few hours, with a
 * real call, so the on-call is paged within hours of a vendor refusing us, whether or not a customer is using it that day.
 *
 * The probe uses a unique address under our own domain each time, so the vendor's answer is never served from the cache, and it costs a
 * validation credit or nothing (a refusal costs nothing). The refusal itself is reported by the vendor client's answer watcher
 * (services/vendorCreditMonitor.ts); this job only makes sure a call is made, and says when the vendor answers again.
 */

import { getEnrichSoService } from '../services/enrichSoService';
import { recordVendorSuccess, reportVendorFailure } from '../services/vendorCreditMonitor';

export type ProbeResult = 'ok' | 'refused' | 'error' | 'skipped';

export interface VendorProbeSummary { enrichSo: ProbeResult }

export interface VendorProbeDeps {
  validate?: (email: string) => Promise<unknown>;
  now?: () => number;
}

const isRefusal = (err: unknown): boolean => {
  const e = err as { response?: { status?: number }; message?: string } | undefined;
  return e?.response?.status === 402 || /status code 402|payment required|insufficient|out of credits/i.test(String(e?.message ?? ''));
};

/** Consecutive probes that failed some other way (the vendor down, DNS, our own store): after this many (about a day) the on-call is told. */
const ERRORS_BEFORE_PAGE = 4;
let consecutiveErrors = 0;
export function __resetVendorProbeForTests(): void { consecutiveErrors = 0; }

export async function runVendorProbe(deps: VendorProbeDeps = {}): Promise<VendorProbeSummary> {
  const now = deps.now ?? Date.now;
  let validate = deps.validate;
  if (!validate) {
    let svc;
    try { svc = getEnrichSoService(); } catch {
      // Not set up on this server. On production that means its key could not be loaded and nothing is being validated: say so, once per window.
      if (process.env.NODE_ENV === 'production') reportVendorFailure('enrich.so', 'unavailable');
      return { enrichSo: 'skipped' };
    }
    validate = (email) => svc.validateEmail(email, {});
  }
  try {
    await validate(`credit-probe-${now()}@agentweb.pro`);
    recordVendorSuccess('enrich.so');
    consecutiveErrors = 0;
    return { enrichSo: 'ok' };
  } catch (err) {
    if (isRefusal(err)) { consecutiveErrors = 0; return { enrichSo: 'refused' }; }
    console.warn('[vendorProbeCron] enrich.so probe failed:', err instanceof Error ? err.message : 'error');
    if (++consecutiveErrors >= ERRORS_BEFORE_PAGE) reportVendorFailure('enrich.so', 'unavailable');
    return { enrichSo: 'error' };
  }
}
