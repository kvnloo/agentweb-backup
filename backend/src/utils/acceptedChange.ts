import { AsyncLocalStorage } from 'async_hooks';

/**
 * ENG-3449: whether an ad platform accepted a change during a call. A step after it (reading the change back) can still
 * fail with a rate limit, and that failure looks the same as a refused change. Noted where the request is sent.
 */
interface Scope { accepted: boolean; outer?: Scope }
const scopes = new AsyncLocalStorage<Scope>();

export function noteChangeAccepted(): void {
  for (let scope = scopes.getStore(); scope; scope = scope.outer) scope.accepted = true;
}

/** Runs `run`; `accepted()` says whether a change was accepted inside it so far, also after an error. */
export function watchChanges<T>(run: (accepted: () => boolean) => Promise<T>): Promise<T> {
  const scope: Scope = { accepted: false, outer: scopes.getStore() };
  return scopes.run(scope, () => run(() => scope.accepted));
}
