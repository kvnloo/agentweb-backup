/** Google issued a token but the adwords scope was not granted. Leaf module so callers can `instanceof` it without loading the Ads service. */
export class GoogleAdsInsufficientScopesError extends Error {
  constructor(public readonly grantedScopes: string[]) {
    super('insufficient_scopes');
  }
}

/** Google Ads error codes (e.g. `NOT_ADS_USER`, `CUSTOMER_NOT_ENABLED`) carried in an axios error's response body. Never throws. */
export function googleAdsErrorCodes(error: unknown): string[] {
  const details = (error as { response?: { data?: { error?: { details?: unknown } } } } | null)?.response?.data?.error?.details;
  if (!Array.isArray(details)) return [];
  return details
    .flatMap((d: { errors?: unknown } | null) => (Array.isArray(d?.errors) ? d.errors : []))
    .flatMap((e: { errorCode?: unknown } | null) => (e?.errorCode && typeof e.errorCode === 'object' ? Object.values(e.errorCode) : []))
    .filter((code): code is string => typeof code === 'string');
}

/** ENG-3622: Google's own code for a refused call, or the connection's code (ETIMEDOUT) when Google never answered. */
export function googleAdsFailureCode(error: unknown): string | undefined {
  const e = error as { response?: unknown; code?: string } | null;
  return googleAdsErrorCodes(error)[0] ?? (e?.response ? undefined : e?.code);
}

/** ENG-3630: why a Google call failed, as the short code and HTTP status a failed Zoma result carries. */
export const googleAdsFailureReason = (error: unknown) => ({
  errorCode: googleAdsFailureCode(error),
  code: (error as { response?: { status?: number } } | null)?.response?.status,
});

/** Google's own sentence about its rate limit ("Too many requests. Retry in 30 seconds."), or ''. */
export function googleAdsLimitText(error: unknown): string {
  const details = (error as { response?: { data?: { error?: { details?: unknown } } } } | null)?.response?.data?.error?.details;
  const message = Array.isArray(details) ? details.flatMap((d: { errors?: unknown } | null) => (Array.isArray(d?.errors) ? d.errors : []))[0]?.message : undefined;
  return typeof message === 'string' ? message.slice(0, 300) : '';
}
