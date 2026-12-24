import { AsyncLocalStorage } from 'node:async_hooks';

/** Zoma's limit for one LinkedIn request, the same as the outside-agent LinkedIn read routes. */
export const ZOMA_LINKEDIN_REQUEST_TIMEOUT_MS = 30_000;

const limit = new AsyncLocalStorage<number>();

/**
 * ENG-3657: every LinkedIn Ads request made while `fn` runs gives up after `timeoutMs`, each request on its own. It covers the
 * creates and updates, which take no bounds. Emma's own calls run outside it and keep having no limit.
 */
export const withLinkedInRequestTimeout = <T>(fn: () => Promise<T>, timeoutMs = ZOMA_LINKEDIN_REQUEST_TIMEOUT_MS): Promise<T> => limit.run(timeoutMs, fn);

export const currentLinkedInRequestTimeout = (): number | undefined => limit.getStore();
