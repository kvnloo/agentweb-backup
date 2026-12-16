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

/** One page per vendor and kind per window, across server processes: enough to stay visible, not enough to flood. */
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
const RATE_TEXT = /per[ _-]?(second|minute|hour)s?|\/\s?(s|secs?|mins?|minutes?|hours?)\b|rate[ _-]?limit|retry[ _-]?after|too many requests|slow down/i;
const KEY_TEXT = /invalid[ _-](api[ _-]?)?key|incorrect[ _-]api[ _-]?key|api[ _-]?key (is )?(invalid|revoked|expired)|unauthori[sz]ed|authentication (failed|required)|invalid authentication/i;
/** What a 403 says when it is our key that was refused (a plain 'unauthorized' on a 403 is a plan restriction, not a dead key). */
const KEY_403_TEXT = /invalid[ _-](api[ _-]?)?key|incorrect[ _-]api[ _-]?key|api[ _-]?key (is )?(invalid|revoked|expired)/i;

/**
 * What a failed answer says about our account with the vendor. 402 is "payment required" whatever the body says. A 400, 403, 422 or 429 only counts
 * when its text says credits or quota (and a 429 that talks about speed does not). A 401 is a rejected key: on a client dedicated to our own key every
 * 401 is, otherwise only one that says so.
 */
export function classifyVendorFailure(status: number | undefined, text: string, opts: { dedicated?: boolean } = {}): VendorFailureKind | null {
  if (status === 402) return 'credits';
  if ((status === 400 || status === 403 || status === 422 || status === 429) && CREDIT_TEXT.test(text) && !(status === 429 && RATE_TEXT.test(text))) return 'credits';
  if (status === 401 && (opts.dedicated || KEY_TEXT.test(text))) return 'key_rejected';
  if (status === 403 && KEY_403_TEXT.test(text)) return 'key_rejected';
  return null;
}

interface VendorState { kind: VendorFailureKind; since: number; lastSeen: number; count: number; status?: number }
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
  lastFailed.clear();
  for (const t of rechecks.values()) clearTimeout(t);
  rechecks.clear();
  claimStore = undefined;
}

/** Delivers one page; true when it was handed to a sender. */
type Pager = (input: { subject: string; message: string; context: Record<string, unknown> }) => Promise<boolean>;
let pager: Pager | undefined;
/** Tests only. */
export function __setVendorPagerForTests(fn: Pager | undefined): void { pager = fn; }

/** When each vendor and kind was last paged, per server process. Released when a delivery fails. */
const lastPaged = new Map<string, number>();
/** A failed delivery is not tried again for this long, so an outage of our own mail does not hit the services on every failing call. */
const RETRY_AFTER_FAILED_MS = 10 * 60 * 1000;
const lastFailed = new Map<string, number>();

/**
 * What the processes share. A deploy replaces every server process, and the probe asks 2 minutes after each start, so a window kept only in memory
 * would page again on every deploy of a standing outage. The default is the AW-Settings table (no new table): a row per vendor and kind holding the
 * time of the page, created only if absent so two processes cannot both page, and taken over once it is older than the window (the table's expiry is lazy).
 */
export interface VendorStateStore {
  /** Creates the row only if there is none. True when this call created it. */
  create(name: string, value: string, ttlSeconds: number): Promise<boolean>;
  read(name: string): Promise<string | null>;
  /** Replaces the row only if it still holds `expected`. True when it did. */
  swap(name: string, next: string, expected: string, ttlSeconds: number): Promise<boolean>;
  /** Removes the row when it still holds `expected` (or whatever it holds when `expected` is left out). */
  remove(name: string, expected?: string): Promise<void>;
}

const settingsStore: VendorStateStore = {
  async create(name, value, ttlSeconds) {
    const { settingsService } = await import('./settingsService');
    return settingsService.setSettingIfAbsent(name, value, 'Vendor alert state (ENG-3401)', 'system', Math.floor(Date.now() / 1000) + ttlSeconds);
  },
  async read(name) {
    const { settingsService } = await import('./settingsService');
    return (await settingsService.getSettingConsistent(name))?.settingValue ?? null;
  },
  async swap(name, next, expected, ttlSeconds) {
    const { settingsService } = await import('./settingsService');
    try {
      await settingsService.setSettingIfValueMatches(name, next, expected, 'Vendor alert state (ENG-3401)', 'system', Math.floor(Date.now() / 1000) + ttlSeconds);
      return true;
    } catch (err: any) {
      if (err?.code === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  },
  async remove(name, expected) {
    const { settingsService } = await import('./settingsService');
    if (expected !== undefined) await settingsService.deleteSettingIfValueMatches(name, expected).catch(() => undefined);
    else await settingsService.deleteSetting(name);
  },
};

let claimStore: VendorStateStore | undefined;
/** Tests only. */
export function __setVendorStateStoreForTests(store: VendorStateStore | undefined): void { claimStore = store; }
/**
 * The shared store: the AW-Settings table in production, and its Dev- table in development (the prefix settingsService itself uses for exactly those two
 * values of NODE_ENV). Nowhere else: a box with NODE_ENV unset or "staging" would read and write production's rows. None under jest unless a test supplies one.
 */
export function getVendorStateStore(): VendorStateStore | undefined {
  if (claimStore) return claimStore;
  return process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'development' ? settingsStore : undefined;
}

/**
 * A claim is a lease first: it holds the window for only 15 minutes (the row is written as if the page were 15 minutes short of a full window old),
 * and is made a full-window page only once the delivery succeeded. A process that dies between claiming and sending (every deploy ends processes, and a
 * page is not awaited by the shutdown) then leaves a row that expires in minutes, not a 12-hour silence with nobody told.
 */
const CLAIM_LEASE_MS = 15 * 60 * 1000;

interface Claim {
  ok: boolean;
  /** What this call wrote, to confirm or release it (absent without a store). */
  mine?: string;
  /** Not ok because another process holds a LEASE (it may still die without paging), as opposed to a full-window page. Only a lease is worth looking at again. */
  leased?: boolean;
}

const isLease = (held: string | null): boolean => held === null || held.includes('.');

/**
 * May this process page? ok when no process has paged for `name` inside the window (this call then holds the lease), not ok when one has or holds it.
 * When the shared store cannot be reached the answer is ok: one extra page is better than none.
 */
async function claimPage(name: string, now: number): Promise<Claim> {
  const store = getVendorStateStore();
  if (!store) return { ok: true };
  const ttl = Math.ceil(VENDOR_ALERT_WINDOW_MS / 1000) + 3600;
  // A nonce after the time: two processes claiming in the same millisecond must not read each other's lease as their own.
  const mine = `${now - VENDOR_ALERT_WINDOW_MS + CLAIM_LEASE_MS}.${Math.floor(Math.random() * 1e9)}`;
  try {
    if (await store.create(name, mine, ttl)) return { ok: true, mine };
    let held = await store.read(name);
    if (held === mine) return { ok: true, mine }; // our own write, seen again after an SDK retry
    const at = held === null ? NaN : Number(held);
    if (Number.isFinite(at) && now - at < VENDOR_ALERT_WINDOW_MS) return { ok: false, leased: isLease(held) };
    // An unreadable or stale row (the table never expires them): take it over, once.
    if (held === null ? await store.create(name, mine, ttl) : await store.swap(name, mine, held, ttl)) return { ok: true, mine };
    held = await store.read(name); // a lost answer to a write that landed looks like a lost race: look before giving up
    return held === mine ? { ok: true, mine } : { ok: false, leased: isLease(held) };
  } catch (err) {
    console.warn('[vendorCredits] could not reach the shared page record:', err instanceof Error ? err.message : 'error');
    return { ok: true, mine }; // confirm and release are both conditional on `mine`, so this is safe even if nothing was written
  }
}

/** The page was delivered: the lease becomes a full-window page. */
async function confirmPage(name: string, claim: Claim, now: number): Promise<void> {
  const store = getVendorStateStore();
  if (!store || claim.mine === undefined) return;
  try {
    if (!(await store.swap(name, String(now), claim.mine, Math.ceil(VENDOR_ALERT_WINDOW_MS / 1000) + 3600))) console.warn(`[vendorCredits] the page claim for ${name} was replaced or never written before it could be confirmed (a send that outlasted its 15-minute lease, or a store that was down): one more page may follow`);
  } catch { /* the lease then runs out and the window is the process's own */ }
}

/** Nothing was delivered: give the claim back, unless another process has replaced it. */
async function releasePage(name: string, claim: Claim): Promise<void> {
  const store = getVendorStateStore();
  if (!store || claim.mine === undefined) return;
  try { await store.remove(name, claim.mine); } catch { /* the lease runs out in minutes */ }
}

/**
 * The on-call gets the tracked issue (sendOncallAlert) AND an email: sendOncallAlert on its own skips the email once an issue is filed, and emails
 * only when filing fails. Only an email counts as delivered; where none could be sent (not production, or the mail layer down) it is not.
 */
const defaultPager: Pager = async ({ subject, message, context }) => {
  const { emailService } = await import('./emailService');
  const tracked = await emailService.sendOncallAlert(subject, message, context as Record<string, any>).catch(() => 'failed' as const);
  if (tracked === 'emailed') return true; // the issue could not be filed, so the alert itself emailed the on-call: nothing more to send
  // Only an email counts as delivered: filing can succeed without anyone being told (it joins an open issue by title and may add no comment).
  return emailService.sendOncallEmailOnly(subject, message).catch(() => false);
};

const copyFor = (vendor: string, kind: VendorFailureKind, status: number | undefined): { subject: string; message: string } => {
  if (kind === 'credits') {
    return { subject: `Vendor out of credits: ${vendor}`, message: `${vendor} is refusing our calls because the account is out of credits or over its plan (HTTP ${status ?? '?'}). Whatever depends on it is silently degraded until the account is topped up.` };
  }
  if (kind === 'key_rejected') {
    return { subject: `Vendor rejected our API key: ${vendor}`, message: `${vendor} is rejecting our API key (HTTP ${status ?? '?'}). Whatever depends on it is silently degraded until the key is fixed.` };
  }
  return { subject: `Vendor not working on a server: ${vendor}`, message: `${vendor} is not working on a production server (it did not start, or its health check keeps failing), so nothing that depends on it is working there. Check the server log for the reason.` };
};

/**
 * Looking again needs a reason to look: with no failing call (a vendor nobody calls) nothing would. One timer per vendor and kind, which does not keep the
 * process alive, asks again if the vendor is still marked as failing.
 */
const rechecks = new Map<string, NodeJS.Timeout>();
/** A timer only asks again about a vendor that has failed within this long: a vendor nobody has called for an hour is not paged about by a timer. */
const RECHECK_FAILURE_MAX_AGE_MS = 60 * 60 * 1000;
/** A page whose delivery failed (our own mail down) is retried for longer: nobody has been told yet, and a vendor with no probe has no other trigger. */
const RECHECK_UNDELIVERED_MAX_AGE_MS = 6 * 60 * 60 * 1000;
function recheckLater(vendor: string, kind: VendorFailureKind, delayMs: number, maxAgeMs: number = RECHECK_FAILURE_MAX_AGE_MS): void {
  const key = `${kind}:${vendor}`;
  clearTimeout(rechecks.get(key)); // the latest wait wins: an earlier timer would fire inside the ten-minute hold that a later failure set, and be spent
  const timer = setTimeout(() => {
    rechecks.delete(key);
    const failing = state.get(vendor);
    if (failing && failing.kind === kind && Date.now() - failing.lastSeen < maxAgeMs) void page(vendor, kind, failing.status).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  rechecks.set(key, timer);
}

async function page(vendor: string, kind: VendorFailureKind, status: number | undefined): Promise<void> {
  const key = `${kind}:${vendor}`;
  const now = Date.now();
  const last = lastPaged.get(key);
  // One page per vendor and kind per window. A vendor that answers some calls and refuses others (a few credits left, dear calls refused) does not
  // reopen it: that is one incident, and a flood of emails for it would teach the on-call to ignore them.
  if (last !== undefined && now - last < VENDOR_ALERT_WINDOW_MS) return;
  const failedAt = lastFailed.get(key);
  if (failedAt !== undefined && now - failedAt < RETRY_AFTER_FAILED_MS) return;
  lastPaged.set(key, now); // reserved before any await, so a burst of failures pages once
  const name = `vendor-alert:page:${key}`;
  const claim = await claimPage(name, now);
  if (!claim.ok) { // another process paged, or holds the lease: look again once its lease could have run out (it may end without a page), not after a whole window
    if (lastPaged.get(key) === now) lastPaged.delete(key);
    lastFailed.set(key, now);
    if (claim.leased) recheckLater(vendor, kind, CLAIM_LEASE_MS + 60 * 1000);
    return;
  }
  const { subject, message } = copyFor(vendor, kind, status);
  let delivered = false;
  try { delivered = await (pager ?? defaultPager)({ subject, message, context: { Vendor: vendor, Kind: kind, 'HTTP status': status ?? 'unknown' } }); } catch { delivered = false; }
  if (!delivered) {
    if (lastPaged.get(key) === now) lastPaged.delete(key); // nothing reached anyone: not a page
    lastFailed.set(key, now);
    recheckLater(vendor, kind, RETRY_AFTER_FAILED_MS + 1000, RECHECK_UNDELIVERED_MAX_AGE_MS);
    await releasePage(name, claim);
  } else {
    lastFailed.delete(key);
    await confirmPage(name, claim, now); // stamped with the time of the claim, so the next page falls due a full window after it, not after the send
  }
}

/** A vendor answered in a way that means we cannot use it. Fire-and-forget; never throws. */
export function reportVendorFailure(vendor: string, kind: VendorFailureKind, status?: number): void {
  const now = Date.now();
  const before = state.get(vendor);
  if (before && before.kind === kind) { before.lastSeen = now; before.count += 1; if (status !== undefined) before.status = status; } else state.set(vendor, { kind, since: now, lastSeen: now, count: 1, status });
  // The stable marker a log alarm can key off, said once per failure streak.
  if (!before || before.kind !== kind) console.error(`[vendorCredits] ALERT ${vendor} ${kind === 'credits' ? 'out of credits' : kind === 'key_rejected' ? 'rejected our API key' : 'not working on this server'} (HTTP ${status ?? '?'})`);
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

/** What an axios error says about our account with a vendor that is called only with our own key (null when it says nothing about it). */
export function classifyAxiosFailure(err: unknown, opts: { dedicated?: boolean } = {}): VendorFailureKind | null {
  try {
    const e = err as { response?: { status?: number; data?: unknown }; message?: string } | undefined;
    return e ? classifyVendorFailure(e.response?.status, textOf(e), opts) : null;
  } catch { return null; }
}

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
        const kind = classifyAxiosFailure(error, { dedicated: true });
        if (kind) reportVendorFailure(vendor, kind, status);
      } catch { /* never in the way of a call */ }
      return Promise.reject(error);
    },
  );
}
