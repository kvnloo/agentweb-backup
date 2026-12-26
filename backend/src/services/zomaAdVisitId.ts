/**
 * The random visitor ID zomamcp.com adds to the connector URL (`?vid=`), so a sign-up can be matched to the ad visit it came from.
 * Set only for visitors the site may measure (US, no Global Privacy Control). It travels like the tracking code (signupTrackingCode.ts):
 * MCP URL -> 401 challenge -> resource metadata -> /oauth/authorize, or POST /api/zoma/setup -> device record -> /oauth/authorize.
 * From there it rides inside the signed sign-up intent, which the customer portal already hands to registration and to Google.
 */
export const AD_VISIT_PARAM = 'vid';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The ID in lower case if it is a UUID, otherwise undefined. */
export function safeAdVisitId(value: unknown): string | undefined {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined;
}

/** The visitor ID on an MCP URL (the RFC 8707 `resource`), or undefined. */
export function adVisitIdFromResource(resource: unknown): string | undefined {
  if (typeof resource !== 'string') return undefined;
  try {
    return safeAdVisitId(new URL(resource).searchParams.get(AD_VISIT_PARAM) ?? undefined);
  } catch {
    return undefined;
  }
}
