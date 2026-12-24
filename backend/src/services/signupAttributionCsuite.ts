import { pathToFileURL } from 'url';
import path from 'path';
import type { AgentPageRead, DailyKeyUsage, DailyToolUsage, SignupAttributionSink, SignupPayment, SignupRefund, SignupPaymentResult, SignupSubscriptionEnd } from './signupAttribution';
import { userDb } from './db';
import type { OutboxItem } from './signupAttributionOutbox';

/**
 * The C-suite adapter: the one place that knows how to reach C-suite's tracking kit (backend/src/aim, vendored, with its wrapper
 * aim-signup.mjs). Everything else sees a SignupAttributionSink. Delete this file, and the line that uses it in
 * signupAttributionService.ts, to stop reporting to C-suite; nothing else changes.
 */

/** What aim-signup.mjs offers. */
export interface CsuiteRuntime {
  carriedCode(input: { code?: unknown; cookies?: string }): string | undefined;
  deliverSignups(items: OutboxItem[], keep: (item: OutboxItem, codeId: unknown) => Promise<void>): Promise<string[]>;
  recordLiveKey(input: { accountId: string; keyId: string; path: 'web' | 'mcp'; origin: 'new' | 'existing'; signupCodeId: string | null }): void | Promise<void>;
  liveKeyReady?(): boolean;
  deliveryReady(): boolean;
  toolListRead(headers?: Record<string, unknown>): void;
  pageRead?(input: AgentPageRead): string;
  recordDailyKeyUsage?(input: DailyKeyUsage): void;
  recordDailyToolUsage?(input: DailyToolUsage): void;
  recordMilestone?(input: { accountId: string; name: string }): Promise<void>;
  subscriptionEnded?(input: SignupSubscriptionEnd): Promise<SignupPaymentResult>;
  finishDailyKeyUsage?(): Promise<void>;
  usageReady?(): boolean;
  signupSendsSettled(): Promise<unknown>;
  paid?(input: SignupPayment): Promise<SignupPaymentResult>;
  refunded?(input: SignupRefund): Promise<SignupPaymentResult>;
}

// Preserve native ESM import: this backend compiles TypeScript imports to CommonJS require.
const load = new Function('url', 'return import(url)') as (url: string) => Promise<CsuiteRuntime>;

/** The kit refuses a sign-up older than 24 hours; a record is given up an hour before that. */
const CSUITE_MAX_AGE_MS = 23 * 3600 * 1000;

/**
 * Runs `start` once and keeps the result. A start that failed is not remembered: the next call tries again. (Node may itself remember a
 * module that threw while loading; then only a restart helps, and sign-ups wait in the queue until then.)
 */
export function startOnceUnlessItFails<T>(start: () => Promise<T>): () => Promise<T> {
  let started: Promise<T> | undefined;
  return () => {
    if (!started) {
      const mine = start();
      started = mine;
      mine.catch(() => { if (started === mine) started = undefined; });
    }
    return started;
  };
}

const loadOnce = startOnceUnlessItFails(() => load(pathToFileURL(path.join(__dirname, '../aim-signup.mjs')).href));

const safeCodeId = (value: unknown): string | null =>
  typeof value === 'string' && value.length === 18 && /^c_[0-9a-f]{16}$/.test(value) ? value : null;

/** At most this many of an account's API keys are reported: the count measures who gets a key, and a loop of mints must not move it. */
export const LIVE_KEY_REPORT_CAP = 5;
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ClaimField = 'zomaFirstConnectionReportedAt' | 'zomaDeviceConnectionReportedAt';
const CONNECTION_ATTEMPTS = 3;

export function createCsuiteSink(loadRuntime: () => Promise<CsuiteRuntime> = loadOnce, db: Pick<typeof userDb, 'updateUser' | 'getUserByIdConsistent'> = userDb): SignupAttributionSink {
  let loaded = false;
  let saidReceipt = false;
  const runtime = async (): Promise<CsuiteRuntime> => { const r = await loadRuntime(); loaded = true; return r; };
  /** Write-once receipt for a new Zoma account. Best effort: the sign-up report never waits on it and never fails because of it. A row that is not readable yet (the user index is eventually consistent) is tried again briefly. */
  const keepReceipt = async (item: OutboxItem, codeId: unknown): Promise<void> => {
    for (let attempt = 0; ; attempt++) {
      try {
        await db.updateUser(item.accountId, {
          zomaSignupReceipt: { path: item.path === 'mcp' ? 'mcp' : 'web', codeId: safeCodeId(codeId) },
        }, { condition: {
          expression: '#owner = :owner AND attribute_not_exists(#receipt)',
          names: { '#owner': 'userId', '#receipt': 'zomaSignupReceipt' },
          values: { ':owner': item.accountId },
        } });
        return;
      } catch (error) {
        if ((error as { code?: string })?.code === 'ConditionalCheckFailedException') return; // a receipt is already there
        const notReadableYet = error instanceof Error && /not found/i.test(error.message);
        if (notReadableYet && attempt < 2) { await pause(300 * (attempt + 1)); continue; }
        if (!saidReceipt) { saidReceipt = true; console.warn('[csuite] a sign-up receipt could not be kept (sign-up reporting is unaffected; later key reports for that account are skipped)'); }
        return;
      }
    }
  };
  return {
    name: 'csuite',
    maxAgeMs: CSUITE_MAX_AGE_MS,
    ready: async () => (await runtime()).deliveryReady(),
    carriedCode: async (input) => (await runtime()).carriedCode(input),
    deliver: async (items) => (await runtime()).deliverSignups(items, keepReceipt),
    liveKey: async ({ accountId, keyId }) => {
      if (typeof keyId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(keyId) || /\s|^(?:sk|rk|pk|aw)[-_]|secret|token|bearer/i.test(keyId)) return false;
      const rt = await runtime();
      if (!rt.liveKeyReady?.()) return false; // kit off or its secrets not set: nothing could be recorded, so no database read and no warning
      const user = await db.getUserByIdConsistent(accountId);
      const receipt = user?.zomaSignupReceipt;
      if (user?.userId !== accountId || (receipt?.path !== 'web' && receipt?.path !== 'mcp')) return false; // not a Zoma sign-up of ours
      const reported = Number.isSafeInteger(user.zomaLiveKeysReported) ? (user.zomaLiveKeysReported as number) : 0;
      if (reported >= LIVE_KEY_REPORT_CAP) return false;
      // Claim the slot first, on the count that was read: a loop of mints, or two at once, cannot report more than the cap.
      try {
        await db.updateUser(accountId, { zomaLiveKeysReported: reported + 1 }, { condition: {
          expression: '#owner = :owner AND (attribute_not_exists(#n) OR #n = :n)',
          names: { '#owner': 'userId', '#n': 'zomaLiveKeysReported' },
          values: { ':owner': accountId, ':n': reported },
        } });
      } catch (error) {
        if ((error as { code?: string })?.code === 'ConditionalCheckFailedException') return false;
        throw error;
      }
      await rt.recordLiveKey({ accountId, keyId, path: receipt.path, origin: 'new', signupCodeId: safeCodeId(receipt.codeId) });
      return true;
    },
    connection: async ({ accountId, keyId, firstDevice }) => {
      const rt = await runtime();
      if (!rt.liveKeyReady?.()) return false;
      const user = await db.getUserByIdConsistent(accountId);
      if (user?.userId !== accountId) return false;
      const receipt = user.zomaSignupReceipt;
      const signedUpHere = receipt?.path === 'web' || receipt?.path === 'mcp';
      const claimed: ClaimField[] = [];
      // Conditional writes, so two connections at once cannot both be the first. Given back below when the report fails.
      const claim = async (field: ClaimField): Promise<boolean> => {
        try {
          await db.updateUser(accountId, { [field]: new Date().toISOString() }, { condition: {
            expression: '#owner = :owner AND attribute_not_exists(#claim)',
            names: { '#owner': 'userId', '#claim': field },
            values: { ':owner': accountId },
          } });
          claimed.push(field);
          return true;
        } catch (error) {
          if ((error as { code?: string })?.code !== 'ConditionalCheckFailedException') throw error;
          return false;
        }
      };
      if (firstDevice && !(await claim('zomaDeviceConnectionReportedAt'))) return false;
      try {
        // "new" is a new account's first connection.
        const first = signedUpHere && (await claim('zomaFirstConnectionReportedAt'));
        const row = { accountId, keyId, path: 'mcp' as const, origin: first ? 'new' as const : 'existing' as const, signupCodeId: signedUpHere ? safeCodeId(receipt?.codeId) : null };
        for (let attempt = 1; ; attempt++) {
          try { await rt.recordLiveKey(row); return true; }
          catch (error) {
            if (attempt >= CONNECTION_ATTEMPTS) throw error;
            await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
          }
        }
      } catch (error) {
        if (claimed.length) await db.updateUser(accountId, Object.fromEntries(claimed.map((field) => [field, null])));
        throw error;
      }
    },
    milestone: async (input) => { await (await runtime()).recordMilestone?.(input); },
    settle: async () => { if (loaded) await (await runtime()).signupSendsSettled(); },
    pageRead: async (input) => (await runtime()).pageRead?.(input) ?? '',
    toolListRead: async ({ headers }) => { (await runtime()).toolListRead(headers); },
    paid: async (input) => (await runtime()).paid?.(input),
    refunded: async (input) => (await runtime()).refunded?.(input),
    subscriptionEnded: async (input) => (await runtime()).subscriptionEnded?.(input),
    toolUsage: async (input) => { (await runtime()).recordDailyToolUsage?.(input); },
    usage: async (input) => { (await runtime()).recordDailyKeyUsage?.(input); },
    usageDone: async () => { await (await runtime()).finishDailyKeyUsage?.(); },
    usageReady: async () => (await runtime()).usageReady?.() === true,
  };
}

export const csuiteSink = createCsuiteSink();
