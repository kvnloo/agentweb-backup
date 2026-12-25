import { SignupAttributionOutbox, type OutboxItem, type SignupOutbox, type SignupPath } from './signupAttributionOutbox';
import { safeAiSource, safeChoice, safeTrackingCode } from './signupTrackingCode';

/**
 * Reporting sign-ups to an outside measurement service (ENG-3386), without depending on which service it is.
 *
 * A new sign-up is written to the outbox first, sent at once, and marked sent only when the service accepted it. A deploy or an outage
 * cannot lose it: the recovery job sends what is still pending. Registration never waits for any of it.
 *
 * The service is a SINK: a small adapter implementing SignupAttributionSink. This file and the outbox know nothing about any vendor
 * (signupAttribution.boundary.test.ts fails if a vendor's name appears here); which sink is active is chosen in one place,
 * signupAttributionService.ts. To change or remove the service, write or delete a sink there.
 */

export type { SignupPath };
/** `path` is how the person signed up: "mcp" when an MCP client sent them through its connect page, otherwise "web" (the default). */
export type SignupInput = { accountId: string; zoma: boolean; isNew: boolean; code?: unknown; cookies?: string; path?: SignupPath; aiSource?: string; choice?: string };
export type SignupPayment = { accountId: string; paymentId: string; amount: number; currency: string; livemode: boolean; paidAt?: number };
export type SignupRefund = { accountId: string; paymentId: string; refundId: string; amount: number };
export type SignupPaymentResult = void | { ok: boolean };
/** Whole-day totals of one key or connection. `units` is how many of `calls` count toward the plan's monthly allowance. */
export type DailyKeyUsage = { accountId: string; keyId: string; day: string; calls: number; units?: number };
/** Whole-day totals of one tool over every account. `failed` is part of `calls`. */
export type DailyToolUsage = { tool: string; day: string; calls: number; failed: number };
/** `firstDevice`: a device setup, reported only the first time for an account. */
export type SignupConnection = { accountId: string; keyId: string; firstDevice?: boolean };
export type AgentPageRead = { kind: 'agent' | 'docs'; page: string; headers?: Record<string, unknown> };
export type SignupSubscriptionEnd = { accountId: string; subscriptionId: string; monthlyAmount: number; currency: string; livemode: boolean };

/** What the flow needs from a measurement service. Every method must be safe to call at any time and must not throw into registration. */
export interface SignupAttributionSink {
  /** Short name, for logs. */
  readonly name: string;
  /** The oldest sign-up the service still takes. A record still pending after this is given up, not retried. */
  readonly maxAgeMs: number;
  /** True when the service is set up. Until then records wait in the outbox. */
  ready(): Promise<boolean>;
  /** The tracking code a sign-up carried, in the service's own format, from the request body or the cookies; undefined when there is none. */
  carriedCode(input: { code?: unknown; cookies?: string }): Promise<string | undefined>;
  /** Sends the records. Returns the account ids the service has accepted; anything not returned stays queued and is offered again. */
  deliver(items: OutboxItem[]): Promise<string[]>;
  /** Shutdown: lets sends still running finish (a few seconds at most). */
  settle(): Promise<void>;
  /** Resolves true when the key was reported; false when there was nothing to report (not a Zoma account, secrets not set, enough keys already reported). */
  liveKey?(input: { accountId: string; keyId: string }): Promise<boolean | void>;
  /** A client read the MCP server's tool list. Optional: a service that does not count reads leaves it out. The service may skip a read
   *  it has just counted; the tool list is never changed by it. `headers` are the request's, for a service's own connection test. */
  toolListRead?(input: { headers?: Record<string, unknown> }): Promise<void>;
  /** A page written for AI agents was read. Resolves the text to add to the end of the page (it carries a new tracking code), or ''. */
  pageRead?(input: AgentPageRead): Promise<string>;
  /** A user authorized a connection for the first time. Never called for a token refresh. */
  connection?(input: SignupConnection): Promise<boolean | void>;
  /** An account reached a step in the product. The service stores one row for each account and name. */
  milestone?(input: { accountId: string; name: string }): Promise<void>;
  paid?(input: SignupPayment): Promise<SignupPaymentResult>;
  refunded?(input: SignupRefund): Promise<SignupPaymentResult>;
  subscriptionEnded?(input: SignupSubscriptionEnd): Promise<SignupPaymentResult>;
  /** Whole UTC-day count for one verified database key, not a delta. */
  usage?(input: DailyKeyUsage): Promise<void>;
  /** Whole UTC-day count for one tool, not a delta. */
  toolUsage?(input: DailyToolUsage): Promise<void>;
  /** After a day's usage rows were queued: write and send them now (not on the kit's hourly timer, which dies with the instance on a deploy). */
  usageDone?(): Promise<void>;
  /** False when no usage could be recorded (kit off, connection key or secrets missing): the job then does nothing and claims nothing. */
  usageReady?(): Promise<boolean>;
}

/** A lease on a pending record, long enough for one send; another server can take it after that. */
const LEASE_MS = 5 * 60 * 1000;
/** A record this young is still being delivered by the request that made it. */
const SETTLE_MS = 2 * 60 * 1000;
/** The outbox write must never hold a registration up for long. */
const ENQUEUE_MAX_MS = 1500;
/** One recovery pass, at most: shorter than the lease on a record. */
const PASS_MAX_MS = 4 * 60 * 1000;
/** Shutdown waits this long for records still being queued or sent. */
const SETTLE_SHUTDOWN_MS = 3000;

export interface SignupFlowDeps {
  sink: SignupAttributionSink;
  outbox?: SignupOutbox;
  now?: () => number;
  warn?: (line: string) => void;
  /** Off switch, read at each call. The default reads SIGNUP_ATTRIBUTION_ENABLED, on unless set to false or 0. */
  enabled?: () => boolean;
}

export const signupAttributionEnabled = (): boolean => !['false', '0', 'off'].includes(String(process.env.SIGNUP_ATTRIBUTION_ENABLED ?? '').trim().toLowerCase());

export function createSignupAttributionFlow(deps: SignupFlowDeps) {
  const { sink } = deps;
  let box: SignupOutbox | undefined = deps.outbox;
  const outbox = (): SignupOutbox => (box ??= new SignupAttributionOutbox());
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const enabled = deps.enabled ?? signupAttributionEnabled;
  const said = new Set<string>();
  // Said once per kind until that kind works again: a failure that repeats must not repeat in the log. The error's code, never an id.
  const sayOnce = (kind: string, line: string, err?: unknown): void => {
    if (said.has(kind)) return;
    said.add(kind);
    const code = err as { code?: unknown; name?: unknown } | undefined;
    const why = typeof code?.code === 'string' ? code.code : typeof code?.name === 'string' ? code.name : '';
    warn(`[signup-attribution:${sink.name}] ${line}${why ? ` (${why})` : ''}`);
  };
  const worked = (kind: string): void => { said.delete(kind); };
  // What shutdown waits for: the queueing and the sending of records still in flight.
  const inflight = new Set<Promise<unknown>>();
  const track = <T>(work: Promise<T>): Promise<T> => { inflight.add(work); void work.finally(() => inflight.delete(work)).catch(() => undefined); return work; };

  const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> => {
    let timer: NodeJS.Timeout;
    const late = new Promise<T>((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), ms); });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };

  /** Only ids that were offered count as accepted: a sink cannot mark a record it was not given. */
  const offered = (items: OutboxItem[], accepted: string[]): string[] => {
    const ids = new Set(items.map((i) => i.accountId));
    return accepted.filter((id) => ids.has(id));
  };

  /** Writes down what the service accepted. A failure here leaves the record pending: it is sent again, which the service stores once. */
  async function mark(accepted: string[]): Promise<void> {
    if (!accepted.length) return;
    try {
      await outbox().markSent(accepted);
      worked('mark');
    } catch (e) {
      sayOnce('mark', 'a sign-up record was delivered but could not be marked sent; it will be sent again, harmlessly', e);
    }
  }

  async function deliver(items: OutboxItem[]): Promise<void> {
    let accepted: string[];
    try {
      accepted = offered(items, await sink.deliver(items));
      worked('deliver');
    } catch (e) {
      sayOnce('deliver', 'a sign-up record could not be sent yet; it stays queued and is retried (sign-up itself is unaffected)', e);
      return;
    }
    await mark(accepted);
  }

  /** Called once for each new Zoma account. Resolves when the record is queued; sending carries on in the background. */
  async function recordSignupAttribution(input: SignupInput): Promise<void> {
    try {
      if (!enabled() || input.zoma !== true || input.isNew !== true) return;
      const createdAt = new Date(now()).toISOString();
      const choice = safeChoice(input.choice);
      let item: OutboxItem = { accountId: input.accountId, createdAt, ...(input.path === 'mcp' ? { path: 'mcp' as const } : {}), ...(safeAiSource(input.aiSource) ? { aiSource: input.aiSource } : {}), ...(choice ? { choice } : {}) };
      // Everything from here is tracked, so that shutdown waits for it; the caller does not wait for the sending.
      const queued = track((async () => {
        try {
          const code = await sink.carriedCode({ code: input.code, cookies: input.cookies });
          worked('load');
          if (code) item = { ...item, code };
        } catch (e) {
          // The sink cannot start (not installed, would not load): the sign-up is still queued for a later pass, with the code it brought in
          // its request if that is a safe token (one carried only in a cookie is lost).
          const brought = safeTrackingCode(input.code);
          if (brought) item = { ...item, code: brought };
          sayOnce('load', 'sign-up attribution could not start; sign-ups are queued but not sent yet (sign-up itself is unaffected)', e);
        }
        try {
          await withTimeout(outbox().enqueue(item), ENQUEUE_MAX_MS);
          worked('enqueue');
        } catch (e) {
          // No outbox (table missing, slow, denied): still send, as before; only the survival of a deploy is lost for this one.
          sayOnce('enqueue', 'the outbox is unavailable; sign-ups are sent without a queue behind them', e);
        }
      })());
      track(queued.then(() => deliver([item]))).catch(() => undefined);
      await queued;
    } catch (e) {
      // Fail open, but say so once: otherwise a sign-up goes unreported in silence.
      sayOnce('record', 'a sign-up could not be reported (sign-up itself is unaffected)', e);
    }
  }

  /** Called when a client reads the MCP tool list. Never waits on anything that matters and never throws into the request. */
  async function recordToolListRead(headers?: Record<string, unknown>): Promise<void> {
    try {
      if (!enabled() || !sink.toolListRead) return;
      await sink.toolListRead({ headers });
      worked('toolList');
    } catch (e) {
      sayOnce('toolList', 'a tool list read could not be reported (the tool list itself is unaffected)', e);
    }
  }

  /** Called when a page for AI agents is served. The answer is added to the page; '' whenever anything is off, so the page is always served. */
  async function recordAgentPageRead(input: AgentPageRead): Promise<string> {
    try {
      if (!enabled() || !sink.pageRead) return '';
      const text = await sink.pageRead(input);
      worked('pageRead');
      return typeof text === 'string' ? text : '';
    } catch (e) {
      sayOnce('pageRead', 'a page read could not be reported (the page itself is unaffected)', e);
      return '';
    }
  }

  async function recordSignupLiveKey(input: { accountId: string; keyId: string }): Promise<void> {
    try {
      if (!enabled() || !sink.liveKey) return;
      // Only a key that was really reported clears the say-once flag: a skipped one (not Zoma, no secrets) must not re-arm a warning that is said once.
      if ((await track(sink.liveKey(input))) === true) worked('liveKey');
    } catch (error) {
      const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'Error';
      sayOnce('liveKey', 'a key issuance could not be reported (key issuance itself is unaffected)', { name });
    }
  }

  /** Reports something that happened once; best effort, tracked so shutdown waits for it, and said once by error name when it fails. */
  async function reportOnce(kind: string, line: string, run: () => Promise<unknown> | undefined): Promise<void> {
    try {
      if (!enabled()) return;
      const work = run();
      if (work) await track(work);
      worked(kind);
    } catch (error) {
      const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(error.name) ? error.name : 'Error';
      sayOnce(kind, line, { name });
    }
  }

  const recordSignupConnection = (input: SignupConnection): Promise<void> =>
    reportOnce('connection', 'a new connection could not be reported (the connection itself is unaffected)', () => sink.connection?.(input));
  const recordSignupMilestone = (input: { accountId: string; name: string }): Promise<void> =>
    reportOnce('milestone', 'a milestone could not be reported (the product itself is unaffected)', () => sink.milestone?.(input));

  let recovering = false;
  /** One pass over the outbox: gives up on records too old for the service, takes a lease on the rest and delivers them. */
  async function recoverSignupAttribution(): Promise<{ delivered: number; expired: number }> {
    const result = { delivered: 0, expired: 0 };
    if (!enabled() || recovering) return result;
    recovering = true;
    try {
      // Shorter than the lease: a pass that hangs (a stuck disk or request) is let go, and the next pass can run.
      await withTimeout(pass(result), PASS_MAX_MS);
    } catch (e) {
      sayOnce('recover', 'the outbox could not be read or sent; queued records are retried at the next pass', e);
    } finally {
      recovering = false;
    }
    return result;
  }

  async function pass(result: { delivered: number; expired: number }): Promise<void> {
    // Not ready (no key yet, or the sink cannot start): records wait, but one that is too old is still given up and logged.
    let ready = false;
    try {
      ready = await sink.ready();
      worked('ready');
    } catch (e) {
      sayOnce('ready', 'sign-up attribution is not ready; queued records wait (sign-up itself is unaffected)', e);
    }
    const claimed: OutboxItem[] = [];
    for (const item of await outbox().due()) {
      const age = now() - Date.parse(item.createdAt);
      if (!Number.isFinite(age)) continue;
      if (age > sink.maxAgeMs) {
        await outbox().markExpired(item.accountId);
        result.expired += 1;
        continue;
      }
      if (!ready || age < SETTLE_MS) continue;
      if (await outbox().claim(item.accountId, LEASE_MS)) claimed.push(item);
    }
    if (result.expired) warn(`[signup-attribution:${sink.name}] ${result.expired} sign-up record(s) could not be delivered in time and were given up`);
    if (claimed.length) {
      const accepted = offered(claimed, await sink.deliver(claimed));
      await mark(accepted);
      result.delivered = accepted.length;
    }
    worked('recover');
  }

  /** Shutdown: lets a record still being queued or sent finish (a few seconds at most). */
  async function settleSignupAttribution(): Promise<void> {
    try {
      await withTimeout(Promise.allSettled([...inflight]), SETTLE_SHUTDOWN_MS).catch(() => undefined);
      await sink.settle();
    } catch { /* shutdown goes on */ }
  }

  return { recordSignupAttribution, recordAgentPageRead, recordSignupConnection, recordSignupMilestone, recordSignupLiveKey, recordToolListRead, recoverSignupAttribution, settleSignupAttribution };
}
