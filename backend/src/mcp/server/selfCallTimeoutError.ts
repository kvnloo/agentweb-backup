/**
 * ENG-2840: a self-call stopped waiting for its route. Aborting closes only our side, so the route may still be running: a caller must not
 * read this as "nothing happened". Kept in its own module so tests that replace httpClient still see the real class.
 */
export class SelfCallTimeoutError extends Error {}
