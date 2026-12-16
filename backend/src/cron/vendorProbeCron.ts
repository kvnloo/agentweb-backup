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
import { classifyAxiosFailure, getVendorStateStore, recordVendorSuccess, reportVendorFailure } from '../services/vendorCreditMonitor';

export type ProbeResult = 'ok' | 'refused' | 'error' | 'skipped';

export interface VendorProbeSummary { enrichSo: ProbeResult }

export interface VendorProbeDeps {
  validate?: (email: string) => Promise<unknown>;
  now?: () => number;
}

/** The vendor answered and said something about our account (no credits, key rejected): the answer watcher has reported it, so it is not "not working". */
const isRefusal = (err: unknown): boolean => {
  const e = err as { message?: string } | undefined;
  return classifyAxiosFailure(err, { dedicated: true }) !== null || /status code 402|payment required|insufficient|out of credits/i.test(String(e?.message ?? ''));
};

/**
 * A vendor that fails some other way (down, DNS, our own store) is reported as not working once it has failed every probe for this long. The time of
 * the first failure is kept in the shared store: restarts are frequent (every deploy replaces the process and a probe counter in memory would start
 * again from zero each time). Without a store (tests) it is kept in memory.
 */
const ERROR_AGE_BEFORE_PAGE_MS = 18 * 60 * 60 * 1000;
const FIRST_ERROR_NAME = 'vendor-alert:probe-first-error:enrich.so';
let memFirstErrorAt: number | undefined;
export function __resetVendorProbeForTests(): void { memFirstErrorAt = undefined; }

async function firstErrorAt(now: number): Promise<number> {
  const store = getVendorStateStore();
  if (store) {
    try {
      if (await store.create(FIRST_ERROR_NAME, String(now), 3 * 24 * 3600)) return now;
      const held = Number(await store.read(FIRST_ERROR_NAME));
      if (Number.isFinite(held) && held <= now) return held;
    } catch { /* the shared store is down: fall back to this process's own record */ }
  }
  memFirstErrorAt ??= now;
  return memFirstErrorAt;
}

async function errorsOver(): Promise<void> {
  memFirstErrorAt = undefined;
  const store = getVendorStateStore();
  if (!store) return;
  try { await store.remove(FIRST_ERROR_NAME); } catch { /* it expires */ }
}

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
    await errorsOver();
    return { enrichSo: 'ok' };
  } catch (err) {
    if (isRefusal(err)) { await errorsOver(); return { enrichSo: 'refused' }; }
    console.warn('[vendorProbeCron] enrich.so probe failed:', err instanceof Error ? err.message : 'error');
    if (now() - (await firstErrorAt(now())) >= ERROR_AGE_BEFORE_PAGE_MS) reportVendorFailure('enrich.so', 'unavailable');
    return { enrichSo: 'error' };
  }
}
