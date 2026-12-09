/**
 * The two switches of the Lemlist integration. Both are read on every call and are OFF unless set to exactly "true".
 *
 * LEMLIST_INTEGRATION_ENABLED: the whole integration (routes answer 404, Emma and MCP tools refuse, the poll does nothing). Off by default:
 * the integration ships dark and is turned on per environment.
 *
 * LEMLIST_PUSH_ENABLED: the kill switch for adding contacts to a customer's Lemlist campaign, the one action that leads to email being sent.
 * Like SMARTLEAD_PUSH_ENABLED it does NOT stop opt-outs, bounces or the stop-on-reply: those only ever reduce email, so they keep working
 * whenever the integration itself is on.
 */
export const lemlistEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.LEMLIST_INTEGRATION_ENABLED === "true";

export const lemlistPushEnabled = (env: Record<string, string | undefined> = process.env): boolean => lemlistEnabled(env) && env.LEMLIST_PUSH_ENABLED === "true";

export const LEMLIST_DISABLED_MESSAGE = "The Lemlist integration is not enabled for this workspace.";
