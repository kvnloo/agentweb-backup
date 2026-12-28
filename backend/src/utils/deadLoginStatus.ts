/**
 * Platforms where `config.needs_reconnect` means THE CREDENTIAL IS DEAD, with the text the account lists show.
 * The one list behind Settings, the org's shared accounts and isTokenValid, so they cannot disagree (ENG-3506).
 *
 * The key is not used consistently, so this cannot be a blanket check:
 *  - attio         — set ONLY for a 403 registering the webhook, i.e. a missing `webhook:read-write` scope
 *                    (attioWebhookSubscription.ts). The token is fine and CRM reads/writes still work; treating it
 *                    as dead would tell Emma a usable account is broken. It would be better served by its own key.
 *  - unipile       — its status comes from Unipile's own API.
 *  - calendarTools — returns `needs_reconnect` on a TOOL RESULT and never writes it to config.
 */
const DEAD_LOGIN_MESSAGE: Readonly<Record<string, string>> = {
  twitter: 'Reconnect required — X revoked the token',
  hubspot: 'Reconnect required — HubSpot revoked the token',
  luma: 'Reconnect required — Luma rejected the API key',
  smartlead: 'Reconnect required — Smartlead rejected the API key',
  lemlist: 'Reconnect required — Lemlist rejected the API key',
  google_ads: 'Disconnected — please reconnect',
  linkedin_ads: 'Disconnected — please reconnect',
  meta: 'Disconnected — please reconnect',
};

/** The row status of a connection whose login the platform refused; undefined when this does not decide it. */
export function describeDeadLogin(
  account: { platform?: string; config?: unknown } | null | undefined,
): { status: 'disconnected'; expiry_message: string } | undefined {
  const message = DEAD_LOGIN_MESSAGE[account?.platform ?? ''];
  if (!message || !(account?.config as { needs_reconnect?: boolean } | undefined)?.needs_reconnect) return undefined;
  return { status: 'disconnected', expiry_message: message };
}
