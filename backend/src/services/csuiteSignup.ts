import { pathToFileURL } from 'url';
import path from 'path';
import { AimSignupOutbox, AIM_SIGNUP_MAX_AGE_MS, type OutboxItem, type SignupOutbox } from './aimSignupOutbox';

/**
 * Zoma sign-ups to C-suite (ENG-3386). A sign-up is written to the outbox first, sent at once, and marked sent only when C-suite
 * accepted it. A deploy or an outage cannot lose it: the recovery job sends what is still pending, and the kit's fixed event id
 * means a record sent twice is stored once on the platform. Registration never waits for any of it.
 */

export type SignupInput = { accountId: string; zoma: boolean; isNew: boolean; code?: unknown; cookies?: string };

/** What aim-signup.mjs offers. */
export interface AimRuntime {
  carriedCode(input: { code?: unknown; cookies?: string }): string | undefined;
  deliverSignups(items: OutboxItem[]): Promise<string[]>;
  deliveryReady(): boolean;
  signupSendsSettled(): Promise<unknown>;
}

// Preserve native ESM import: this backend compiles TypeScript imports to CommonJS require.
const load = new Function('url', 'return import(url)') as (url: string) => Promise<AimRuntime>;

/** A lease on a pending record, long enough for one send; another server can take it after that. */
const LEASE_MS = 5 * 60 * 1000;
/** A record this young is still being delivered by the request that made it. */
const SETTLE_MS = 2 * 60 * 1000;
/** The outbox write must never hold a registration up for long. */
const ENQUEUE_MAX_MS = 1500;

export interface SignupFlowDeps {
  loadRuntime?: () => Promise<AimRuntime>;
  outbox?: SignupOutbox;
  now?: () => number;
  warn?: (line: string) => void;
}

export function createZomaSignupFlow(deps: SignupFlowDeps = {}) {
  let runtime: Promise<AimRuntime> | undefined;
  const loadRuntime = deps.loadRuntime ?? (() => (runtime ??= load(pathToFileURL(path.join(__dirname, '../aim-signup.mjs')).href)));
  let box: SignupOutbox | undefined = deps.outbox;
  const outbox = (): SignupOutbox => (box ??= new AimSignupOutbox());
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const said = new Set<string>();
  // Said once per kind: a failure that repeats must not repeat in the log. No identifiers.
  const sayOnce = (kind: string, line: string): void => { if (!said.has(kind)) { said.add(kind); warn(line); } };

  const withTimeout = <T>(work: Promise<T>, ms: number): Promise<T> => {
    let timer: NodeJS.Timeout;
    return Promise.race([work, new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); })]).finally(() => clearTimeout(timer));
  };

  async function deliver(items: OutboxItem[]): Promise<void> {
    try {
      const accepted = await (await loadRuntime()).deliverSignups(items);
      if (accepted.length) await outbox().markSent(accepted);
    } catch {
      sayOnce('deliver', '[csuite] a sign-up record could not be delivered yet; it stays queued and is retried (sign-up itself is unaffected)');
    }
  }

  /** Called once for each new Zoma account. Resolves when the record is queued; delivery carries on in the background. */
  async function recordZomaSignup(input: SignupInput): Promise<void> {
    try {
      if (input.zoma !== true || input.isNew !== true) return;
      const rt = await loadRuntime();
      const code = rt.carriedCode({ code: input.code, cookies: input.cookies });
      const item: OutboxItem = { accountId: input.accountId, createdAt: new Date(now()).toISOString(), ...(code ? { code } : {}) };
      try {
        await withTimeout(outbox().enqueue(item), ENQUEUE_MAX_MS);
      } catch {
        // No outbox (table missing, slow, denied): still send, as before; only the survival of a deploy is lost for this one.
        sayOnce('enqueue', '[csuite] sign-up outbox unavailable; sign-ups are sent without a queue behind them');
      }
      void deliver([item]);
    } catch {
      // Fail open even when the optional analytics runtime cannot load, but say so once: otherwise every sign-up goes unrecorded in silence.
      sayOnce('load', '[csuite] sign-up tracking could not load; sign-ups are not being recorded (sign-up itself is unaffected)');
    }
  }

  let recovering = false;
  /** One pass over the outbox: gives up on records too old for the kit, takes a lease on the rest and delivers them. */
  async function recoverZomaSignups(): Promise<{ delivered: number; expired: number }> {
    const result = { delivered: 0, expired: 0 };
    if (recovering) return result;
    recovering = true;
    try {
      const rt = await loadRuntime();
      if (!rt.deliveryReady()) return result; // no connection key yet: the records wait
      const claimed: OutboxItem[] = [];
      for (const item of await outbox().due()) {
        const age = now() - Date.parse(item.createdAt);
        if (!Number.isFinite(age)) continue;
        if (age > AIM_SIGNUP_MAX_AGE_MS) {
          await outbox().markExpired(item.accountId);
          result.expired += 1;
          continue;
        }
        if (age < SETTLE_MS) continue;
        if (await outbox().claim(item.accountId, LEASE_MS)) claimed.push(item);
      }
      if (result.expired) warn(`[csuite] ${result.expired} sign-up record(s) could not be delivered within a day and were given up`);
      if (claimed.length) {
        const accepted = await rt.deliverSignups(claimed);
        if (accepted.length) await outbox().markSent(accepted);
        result.delivered = accepted.length;
      }
    } catch {
      sayOnce('recover', '[csuite] the sign-up outbox could not be read; queued records are retried at the next pass');
    } finally {
      recovering = false;
    }
    return result;
  }

  /** Shutdown: lets a record still being sent finish (a few seconds at most). */
  async function settleZomaSignupSends(): Promise<void> {
    try {
      if (runtime || deps.loadRuntime) await (await loadRuntime()).signupSendsSettled();
    } catch { /* shutdown goes on */ }
  }

  return { recordZomaSignup, recoverZomaSignups, settleZomaSignupSends };
}

const flow = createZomaSignupFlow();
export const recordZomaSignup = flow.recordZomaSignup;
export const recoverZomaSignups = flow.recoverZomaSignups;
export const settleZomaSignupSends = flow.settleZomaSignupSends;
