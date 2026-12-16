import { pathToFileURL } from 'url';
import path from 'path';
import type { SignupAttributionSink } from './signupAttribution';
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
  recordLiveKey(input: { accountId: string; keyId: string; path: 'web' | 'mcp'; origin: 'new'; signupCodeId: string | null }): void;
  deliveryReady(): boolean;
  toolListRead(headers?: Record<string, unknown>): void;
  signupSendsSettled(): Promise<unknown>;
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

export function createCsuiteSink(loadRuntime: () => Promise<CsuiteRuntime> = loadOnce, db: Pick<typeof userDb, 'updateUser' | 'getUserByIdConsistent'> = userDb): SignupAttributionSink {
  let loaded = false;
  const runtime = async (): Promise<CsuiteRuntime> => { const r = await loadRuntime(); loaded = true; return r; };
  return {
    name: 'csuite',
    maxAgeMs: CSUITE_MAX_AGE_MS,
    ready: async () => (await runtime()).deliveryReady(),
    carriedCode: async (input) => (await runtime()).carriedCode(input),
    deliver: async (items) => (await runtime()).deliverSignups(items, async (item, codeId) => {
      try { await db.updateUser(item.accountId, {
        zomaSignupReceipt: { path: item.path === 'mcp' ? 'mcp' : 'web', codeId: safeCodeId(codeId) },
      }, { condition: {
        expression: '#owner = :owner AND attribute_not_exists(#receipt)',
        names: { '#owner': 'userId', '#receipt': 'zomaSignupReceipt' },
        values: { ':owner': item.accountId },
      } }); } catch (error) {
        if ((error as { code?: string })?.code !== 'ConditionalCheckFailedException') throw error;
      }
    }),
    liveKey: async ({ accountId, keyId }) => {
      if (typeof keyId !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(keyId) || /\s|^(?:sk|rk|pk|aw)[-_]|secret|token|bearer/i.test(keyId)) return;
      const user = await db.getUserByIdConsistent(accountId);
      const receipt = user?.zomaSignupReceipt;
      if (user?.userId !== accountId || (receipt?.path !== 'web' && receipt?.path !== 'mcp')) return;
      (await runtime()).recordLiveKey({ accountId, keyId, path: receipt.path, origin: 'new', signupCodeId: safeCodeId(receipt.codeId) });
    },
    settle: async () => { if (loaded) await (await runtime()).signupSendsSettled(); },
    toolListRead: async ({ headers }) => { (await runtime()).toolListRead(headers); },
  };
}

export const csuiteSink = createCsuiteSink();
