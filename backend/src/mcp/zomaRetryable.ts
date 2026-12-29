/**
 * ENG-3449: `retryable: true` on a call an ad platform refused for its rate limit, when nothing was changed.
 * A change that was made in part, or whose outcome is unknown, never gets it: trying again could make it twice.
 */
import { failedCallReason } from './zomaWriteGuard';
import type { MetaToolkitRefusal } from './metaToolkitErrors';

export interface RetryMarker { retryable: true; retry_after_seconds?: number }

const RATE_LIMIT_CODES = new Set(['rate_limit', 'rate_limited', 'RESOURCE_EXHAUSTED', 'RESOURCE_TEMPORARILY_EXHAUSTED']);

/** The wait named in the text: "Retry in 30 seconds" (Google), "Wait about 60 seconds" (LinkedIn). */
function secondsIn(text: unknown): number | undefined {
  const seconds = Number(/\b(?:retry in|wait about) (\d{1,6}) seconds?\b/i.exec(String(text ?? ''))?.[1]);
  return seconds > 0 ? seconds : undefined;
}

const marker = (text: unknown): RetryMarker => {
  const seconds = secondsIn(text);
  return { retryable: true, ...(seconds ? { retry_after_seconds: seconds } : {}) };
};

/** A failed result with the marker, when it is a rate limit and nothing was changed. Any other result is returned as it is. */
export function withRetryMarker(result: any): any {
  if (!result || typeof result !== 'object' || result.success !== false || result.retryable !== undefined) return result;
  // A verification is a verdict on a change that was sent. Meta's limit (`rate_limited`) was judged where it happened (metaToolkitBackoff.ts).
  if (result.verification !== undefined || result.rate_limited === true) return result;
  const { errorCode, httpStatus } = failedCallReason(result);
  if (httpStatus !== 429 && !(errorCode && RATE_LIMIT_CODES.has(errorCode))) return result;
  return { ...result, ...marker(result.message ?? result.error), ...(result.retry_after_seconds ? { retry_after_seconds: result.retry_after_seconds } : {}) };
}

/** The same for a refusal, which is thrown. */
export function refusalRetryMarker(refusal: MetaToolkitRefusal): RetryMarker | undefined {
  return refusal.failure?.code === 429 && !refusal.failure.partial ? marker(refusal.message) : undefined;
}

/** What to do next. A confirm used up its preview_token, so it starts again from a preview. */
export function retryNextStep(retry: RetryMarker, args: any): string {
  const wait = `This was refused because of a rate limit, and nothing was changed. Wait ${retry.retry_after_seconds ? `${retry.retry_after_seconds} seconds` : 'about a minute'}`;
  return args?.confirm === true
    ? `${wait}, then call again without confirm for a new preview, and confirm it only after the user approves it. Do not retry in a loop.`
    : `${wait}, then try once more. Do not retry in a loop.`;
}

/** A change that was sent to Meta and answered with its rate limit: it may have been made, so look before trying again. */
export function limitedChangeNextStep(seconds?: number): string {
  return `Wait ${seconds ? `${seconds} seconds` : 'about a minute'}, then read the object, or list the campaigns, ad sets or ads for something new, to see whether the change was made. Only if it was not, call again without confirm for a new preview. Do not retry in a loop.`;
}
