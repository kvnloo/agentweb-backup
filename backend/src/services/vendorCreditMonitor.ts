import type { AxiosInstance } from 'axios';

/**
 * ENG-3401: nobody was told when a paid third-party service ran out of credits. enrich.so (email validation) made its last successful
 * call on Sep 16; from then on every validation failed with "402 credits exhausted", the product logged it and carried on, and three months
 * later a customer's outreach went out unverified. This watches the answers of the platform's own vendors (the ones paid from our account,
 * never a customer's own connection) and pages the on-call email once per vendor per window when one refuses us for credits or rejects our key.
 *
 * It only reads responses: it never changes, retries or delays a call, and nothing here throws into the caller.
 */

export type VendorFailureKind = 'credits' | 'key_rejected';

/** Hosts of the vendors we pay for. A customer's own HubSpot, Smartlead or Google connection is not in this list on purpose. */
const VENDOR_HOSTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\.)enrich\.so$/i, 'enrich.so'],
  [/(^|\.)apollo\.io$/i, 'apollo'],
  [/(^|\.)twilio\.com$/i, 'twilio'],
  [/(^|\.)resend\.com$/i, 'resend'],
  [/(^|\.)elevenlabs\.io$/i, 'elevenlabs'],
  [/(^|\.)openrouter\.ai$/i, 'openrouter'],
  [/(^|\.)2captcha\.com$/i, '2captcha'],
];

/** One page per vendor and kind per window: enough to stay visible, not enough to flood. */
export const VENDOR_ALERT_WINDOW_MS = 12 * 60 * 60 * 1000;

const CREDIT_TEXT = new RegExp([
  'insufficient[ _-]?(credits?|balance|funds)',
  'out of credits?',
  'credits? (are |have been |has been )?(exhausted|depleted|used up)',
  'no (remaining )?credits',
  'payment required',
  'quota (has been )?(exceeded|exhausted)',
  'exceeded your (current )?(quota|plan|usage)',
  'billing (hard )?(limit|issue)',
  '(plan|usage|credit) limit (reached|exceeded)',
  'top[ -]?up',
].join('|'), 'i');

const KEY_TEXT = /invalid (api )?key|incorrect api key|api key (is )?(invalid|revoked|expired)|unauthori[sz]ed|authentication (failed|required)|invalid authentication/i;

/** The vendor a request URL belongs to, or null when it is not one of ours. */
export function vendorForUrl(url: string | undefined): string | null {
  if (!url) return null;
  let host: string;
  try { host = new URL(url).hostname; } catch { return null; }
  for (const [pattern, name] of VENDOR_HOSTS) if (pattern.test(host)) return name;
  return null;
}

/**
 * What a failed answer says about our account with the vendor. 402 is "payment required" whatever the body says. A 400, 403 or 429 only
 * counts when its text says credits or quota (a plain 429 is a rate limit, which clears by itself). A 401 counts as a rejected key.
 */
export function classifyVendorFailure(status: number | undefined, text: string): VendorFailureKind | null {
  if (status === 402) return 'credits';
  if ((status === 400 || status === 403 || status === 429) && CREDIT_TEXT.test(text)) return 'credits';
  if (status === 401 && KEY_TEXT.test(text)) return 'key_rejected';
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
}

type Pager = (input: { subject: string; message: string; dedupeKey: string; dedupeWindowMs: number; context?: Record<string, unknown> }) => Promise<unknown>;
let pager: Pager | undefined;
/** Tests only. */
export function __setVendorPagerForTests(fn: Pager | undefined): void { pager = fn; }

async function page(vendor: string, kind: VendorFailureKind, status: number | undefined): Promise<void> {
  const subject = kind === 'credits' ? `Vendor out of credits: ${vendor}` : `Vendor rejected our API key: ${vendor}`;
  const message = kind === 'credits'
    ? `${vendor} is refusing our calls because the account is out of credits or over its plan (HTTP ${status ?? '?'}). Whatever depends on it is silently degraded until the account is topped up.`
    : `${vendor} is rejecting our API key (HTTP ${status ?? '?'}). Whatever depends on it is silently degraded until the key is fixed.`;
  const send: Pager = pager ?? (async (input) => (await import('../utils/agentModeAlerts')).sendAgentModeOncallAlert(input));
  await send({ subject, message, dedupeKey: `vendor_${kind}:${vendor}`, dedupeWindowMs: VENDOR_ALERT_WINDOW_MS, context: { Vendor: vendor, Kind: kind, 'HTTP status': status ?? 'unknown' } });
}

/** A vendor answered in a way that means we cannot use it. Fire-and-forget; never throws. */
export function reportVendorFailure(vendor: string, kind: VendorFailureKind, status?: number): void {
  const now = Date.now();
  const before = state.get(vendor);
  if (before && before.kind === kind) { before.lastSeen = now; before.count += 1; } else state.set(vendor, { kind, since: now, lastSeen: now, count: 1 });
  // The stable marker a log alarm can key off, said once per failure streak and again on every page.
  if (!before || before.kind !== kind) console.error(`[vendorCredits] ALERT ${vendor} ${kind === 'credits' ? 'out of credits' : 'rejected our API key'} (HTTP ${status ?? '?'})`);
  void page(vendor, kind, status).catch((err) => {
    console.warn(`[vendorCredits] could not page for ${vendor}:`, err instanceof Error ? err.message : 'error');
  });
}

/** A vendor answered a real call: if it was marked unhealthy, it has recovered. */
export function recordVendorSuccess(vendor: string): void {
  if (!state.delete(vendor)) return;
  console.warn(`[vendorCredits] ${vendor} is answering again`);
}

const installed = new WeakSet<object>();

const urlOf = (config: { url?: string; baseURL?: string } | undefined): string | undefined => {
  if (!config?.url) return config?.baseURL;
  try { return new URL(config.url, config.baseURL).toString(); } catch { return config.url; }
};

const textOf = (err: { response?: { data?: unknown }; message?: string }): string => {
  const data = err.response?.data;
  const body = typeof data === 'string' ? data : data === undefined ? '' : (() => { try { return JSON.stringify(data); } catch { return ''; } })();
  return `${body.slice(0, 600)} ${err.message ?? ''}`;
};

/**
 * Watches every answer on an axios client. Pass `vendor` for a client dedicated to one vendor; otherwise the vendor is read from the request's host
 * and calls to any other host are ignored. Safe on a mocked axios with no interceptors (does nothing) and installs at most once per client.
 */
export function installVendorCreditInterceptor(client: Pick<AxiosInstance, 'interceptors'> | undefined, vendor?: string): void {
  const use = client?.interceptors?.response?.use;
  if (typeof use !== 'function' || !client || installed.has(client)) return;
  installed.add(client);
  client.interceptors.response.use(
    (response) => {
      try {
        const v = vendor ?? vendorForUrl(urlOf(response?.config));
        if (v && response.status >= 200 && response.status < 300) recordVendorSuccess(v);
      } catch { /* never in the way of a call */ }
      return response;
    },
    (error) => {
      try {
        const v = vendor ?? vendorForUrl(urlOf(error?.config));
        if (v) {
          const status: number | undefined = error?.response?.status;
          const kind = classifyVendorFailure(status, textOf(error));
          if (kind) reportVendorFailure(v, kind, status);
        }
      } catch { /* never in the way of a call */ }
      return Promise.reject(error);
    },
  );
}
