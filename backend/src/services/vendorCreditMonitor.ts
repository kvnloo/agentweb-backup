import type { AxiosInstance } from 'axios';

/**
 * ENG-3401: nobody was told when a paid third-party service ran out of credits. enrich.so (email validation) made its last successful
 * call on Sep 16; from then on every validation failed with "402 credits exhausted", the product logged it and carried on, and three months
 * later a customer's outreach went out unverified. This watches the answers of the clients that are used ONLY with our own keys (enrich.so and
 * Apollo today: each has a dedicated client) and pages the on-call (an email, and the tracked issue) once per vendor per window when one refuses us
 * for credits or rejects our key. It is never installed on the shared default HTTP client: that one also carries calls to customer-supplied URLs
 * with customers' own keys, whose refusals are not ours.
 *
 * It only reads responses: it never changes, retries or delays a call, and nothing here throws into the caller.
 */

export type VendorFailureKind = 'credits' | 'key_rejected' | 'unavailable';

/** One page per vendor and kind per window (per server process): enough to stay visible, not enough to flood. */
export const VENDOR_ALERT_WINDOW_MS = 12 * 60 * 60 * 1000;

const CREDIT_TEXT = new RegExp([
  'insufficient[ _-]?(credits?|balance|funds|quota)',
  'out of credits?',
  'credits? (are |have been |has been )?(exhausted|depleted|used up)',
  'no (remaining )?credits',
  'payment required',
  'quota[ _-]?(has been )?(exceeded|exhausted)',
  'exceeded your (current )?(quota|plan|usage)',
  'billing (hard )?(limit|issue)',
  '(plan|credit) limit (reached|exceeded)',
  '\\btop[ -]up\\b',
].join('|'), 'i');

/** A 429 that says it is about speed ("per minute", "retry after") is a rate limit and clears by itself, whatever else it says. */
const RATE_TEXT = /per (second|minute|hour)|rate[ -]?limit|retry[ -]?after|too many requests|slow down/i;
const KEY_TEXT = /invalid (api )?key|incorrect api key|api key (is )?(invalid|revoked|expired)|unauthori[sz]ed|authentication (failed|required)|invalid authentication/i;

/**
 * What a failed answer says about our account with the vendor. 402 is "payment required" whatever the body says. A 400, 403, 422 or 429 only counts
 * when its text says credits or quota (and a 429 that talks about speed does not). A 401 is a rejected key: on a client dedicated to our own key every
 * 401 is, otherwise only one that says so.
 */
export function classifyVendorFailure(status: number | undefined, text: string, opts: { dedicated?: boolean } = {}): VendorFailureKind | null {
  if (status === 402) return 'credits';
  if ((status === 400 || status === 403 || status === 422 || status === 429) && CREDIT_TEXT.test(text) && !(status === 429 && RATE_TEXT.test(text))) return 'credits';
  if (status === 401 && (opts.dedicated || KEY_TEXT.test(text))) return 'key_rejected';
  return null;
}

interface VendorState { kind: VendorFailureKind; since: number; lastSeen: number; count: number }
const state = new Map<string, VendorState>();

export interface VendorHealth { vendor: string; kind: VendorFailureKind; since: string; lastSeen: string; failures: number }

/** What is wrong right now, for an admin view or a log line. Empty when every vendor we have heard from is answering. */
export function getVendorHealth(): VendorHealth[] {
  return [...state.entries()].map(([vendor, s]) => ({
    vendor, kind: s.kind, since: new Date(s.since).toISOString(), lastSeen: new Date(s.lastSeen).toISOString(), failures: s.count,
  }));
}

export function isVendorUnhealthy(vendor: string): boolean {
  return state.has(vendor);
}

export function __resetVendorCreditMonitorForTests(): void {
  state.clear();
  lastPaged.clear();
}

/** Delivers one page; true when it was handed to a sender. */
type Pager = (input: { subject: string; message: string; context: Record<string, unknown> }) => Promise<boolean>;
let pager: Pager | undefined;
/** Tests only. */
export function __setVendorPagerForTests(fn: Pager | undefined): void { pager = fn; }

/** When each vendor and kind was last paged, per server process. Released when a delivery fails, and when the vendor answers again. */
const lastPaged = new Map<string, number>();

/**
 * The on-call gets an email (sendOncallEmailOnly: production only) AND the tracked issue (sendOncallAlert, which on its own skips the email once an
 * issue is filed). Either one reaching someone counts as delivered.
 */
const defaultPager: Pager = async ({ subject, message, context }) => {
  const { emailService } = await import('./emailService');
  const emailed = await emailService.sendOncallEmailOnly(subject, message).catch(() => false);
  const tracked = await emailService.sendOncallAlert(subject, message, context as Record<string, any>).then(() => true, () => false);
  return emailed || tracked;
};

const copyFor = (vendor: string, kind: VendorFailureKind, status: number | undefined): { subject: string; message: string } => {
  if (kind === 'credits') {
    return { subject: `Vendor out of credits: ${vendor}`, message: `${vendor} is refusing our calls because the account is out of credits or over its plan (HTTP ${status ?? '?'}). Whatever depends on it is silently degraded until the account is topped up.` };
  }
  if (kind === 'key_rejected') {
    return { subject: `Vendor rejected our API key: ${vendor}`, message: `${vendor} is rejecting our API key (HTTP ${status ?? '?'}). Whatever depends on it is silently degraded until the key is fixed.` };
  }
  return { subject: `Vendor not set up on a server: ${vendor}`, message: `${vendor} could not be started on a production server (its key could not be loaded), so nothing that depends on it is working there.` };
};

async function page(vendor: string, kind: VendorFailureKind, status: number | undefined): Promise<void> {
  const key = `${kind}:${vendor}`;
  const now = Date.now();
  const last = lastPaged.get(key);
  if (last !== undefined && now - last < VENDOR_ALERT_WINDOW_MS) return;
  lastPaged.set(key, now); // reserved before the send, so a burst of failures pages once
  const { subject, message } = copyFor(vendor, kind, status);
  let delivered = false;
  try { delivered = await (pager ?? defaultPager)({ subject, message, context: { Vendor: vendor, Kind: kind, 'HTTP status': status ?? 'unknown' } }); } catch { delivered = false; }
  if (!delivered && lastPaged.get(key) === now) lastPaged.delete(key); // nothing reached anyone: the next failure tries again
}

/** A vendor answered in a way that means we cannot use it. Fire-and-forget; never throws. */
export function reportVendorFailure(vendor: string, kind: VendorFailureKind, status?: number): void {
  const now = Date.now();
  const before = state.get(vendor);
  if (before && before.kind === kind) { before.lastSeen = now; before.count += 1; } else state.set(vendor, { kind, since: now, lastSeen: now, count: 1 });
  // The stable marker a log alarm can key off, said once per failure streak.
  if (!before || before.kind !== kind) console.error(`[vendorCredits] ALERT ${vendor} ${kind === 'credits' ? 'out of credits' : kind === 'key_rejected' ? 'rejected our API key' : 'not set up on this server'} (HTTP ${status ?? '?'})`);
  void page(vendor, kind, status).catch((err) => {
    console.warn(`[vendorCredits] could not page for ${vendor}:`, err instanceof Error ? err.message : 'error');
  });
}

/** A vendor answered a real call: if it was marked unhealthy, it has recovered. */
export function recordVendorSuccess(vendor: string): void {
  if (!state.delete(vendor)) return;
  for (const kind of ['credits', 'key_rejected', 'unavailable']) lastPaged.delete(`${kind}:${vendor}`); // running out again later pages again
  console.warn(`[vendorCredits] ${vendor} is answering again`);
}

const installed = new WeakSet<object>();

/** The first 600 characters of an answer's body as text, without serialising a big or binary body. */
const textOf = (err: { response?: { data?: unknown }; message?: string }): string => {
  const data = err.response?.data;
  let body = '';
  if (typeof data === 'string') body = data.slice(0, 600);
  else if (Buffer.isBuffer(data)) body = data.toString('utf8', 0, 600);
  else if (data !== undefined && data !== null && typeof data === 'object') { try { body = JSON.stringify(data).slice(0, 600); } catch { body = ''; } }
  return `${body} ${err.message ?? ''}`;
};

/**
 * Watches every answer on an axios client that is used ONLY with our own key for `vendor`. Safe on a mocked axios with no interceptors (does nothing)
 * and installs at most once per client.
 */
export function installVendorCreditInterceptor(client: Pick<AxiosInstance, 'interceptors'> | undefined, vendor: string): void {
  const use = client?.interceptors?.response?.use;
  if (typeof use !== 'function' || !client || installed.has(client)) return;
  installed.add(client);
  client.interceptors.response.use(
    (response) => {
      try { if (response.status >= 200 && response.status < 300) recordVendorSuccess(vendor); } catch { /* never in the way of a call */ }
      return response;
    },
    (error) => {
      try {
        const status: number | undefined = error?.response?.status;
        const kind = classifyVendorFailure(status, textOf(error), { dedicated: true });
        if (kind) reportVendorFailure(vendor, kind, status);
      } catch { /* never in the way of a call */ }
      return Promise.reject(error);
    },
  );
}
