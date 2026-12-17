import { pathToFileURL } from 'url';
import path from 'path';
import type { SignupAttributionSink, SignupPayment, SignupRefund, SignupPaymentResult } from './signupAttribution';
import type { OutboxItem } from './signupAttributionOutbox';

/**
 * The C-suite adapter: the one place that knows how to reach C-suite's tracking kit (backend/src/aim, vendored, with its wrapper
 * aim-signup.mjs). Everything else sees a SignupAttributionSink. Delete this file, and the line that uses it in
 * signupAttributionService.ts, to stop reporting to C-suite; nothing else changes.
 */

/** What aim-signup.mjs offers. */
export interface CsuiteRuntime {
  carriedCode(input: { code?: unknown; cookies?: string }): string | undefined;
  deliverSignups(items: OutboxItem[]): Promise<string[]>;
  deliveryReady(): boolean;
  toolListRead(headers?: Record<string, unknown>): void;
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

export function createCsuiteSink(loadRuntime: () => Promise<CsuiteRuntime> = loadOnce): SignupAttributionSink {
  let loaded = false;
  const runtime = async (): Promise<CsuiteRuntime> => { const r = await loadRuntime(); loaded = true; return r; };
  return {
    name: 'csuite',
    maxAgeMs: CSUITE_MAX_AGE_MS,
    ready: async () => (await runtime()).deliveryReady(),
    carriedCode: async (input) => (await runtime()).carriedCode(input),
    deliver: async (items) => (await runtime()).deliverSignups(items),
    settle: async () => { if (loaded) await (await runtime()).signupSendsSettled(); },
    toolListRead: async ({ headers }) => { (await runtime()).toolListRead(headers); },
    paid: async (input) => (await runtime()).paid?.(input),
    refunded: async (input) => (await runtime()).refunded?.(input),
  };
}

export const csuiteSink = createCsuiteSink();
