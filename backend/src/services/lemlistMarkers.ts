/**
 * The per-lead record of a Lemlist push. Same storage as the Smartlead markers (smartleadMarkers.ts): the CRM lead's `system` sidecar, under a
 * FLAT key per campaign, `system.lemlist_<campaignId>` (crmDb.setLeadFields sets whole top-level `system` keys, so a nested map would overwrite
 * earlier campaigns). A lead carrying a live marker for a campaign is never pushed to it again (idempotency), and the marker is what proves to
 * the event webhook that a contact was pushed through THIS Lemlist connection (the email index spans every customer).
 */

export interface LemlistMarker {
  pushedAt: string;
  /** The AgentWeb connection id (`lemlist-<userId>`) the lead was pushed through. Events from another connection never touch this lead. */
  accountId: string;
  /** Lemlist's lead id (lea_...), when Lemlist returned one. */
  lemlistLeadId?: string;
  /** The address that was pushed (lower case). */
  email: string;
  /** `pushed`: added by AgentWeb, or found already in the campaign (`preexisting`). `released`: a list editor cleared it. */
  state: "pushed" | "released";
  /** Lemlist already had this address in the campaign when we pushed (409): nothing was created, the lead is still treated as pushed. */
  preexisting?: boolean;
}

const PREFIX = "lemlist_";

export const lemlistMarkerKey = (campaignId: string): string => `${PREFIX}${campaignId}`;

const isMarker = (value: unknown): value is LemlistMarker =>
  !!value && typeof value === "object" && typeof (value as LemlistMarker).state === "string" && typeof (value as LemlistMarker).accountId === "string";

type WithSystem = { system?: Record<string, unknown> } | null | undefined;

export function getLemlistMarker(lead: WithSystem, campaignId: string): LemlistMarker | undefined {
  const value = lead?.system?.[lemlistMarkerKey(campaignId)];
  return isMarker(value) ? value : undefined;
}

/** True when this lead must not be pushed to this campaign again. A released marker no longer counts. */
export function isMarkedForLemlistCampaign(lead: WithSystem, campaignId: string): boolean {
  const marker = getLemlistMarker(lead, campaignId);
  return !!marker && marker.state !== "released";
}

/** Every Lemlist marker a lead carries that was written through this connection. */
export function lemlistMarkersFor(lead: WithSystem, accountId: string): Array<{ campaignId: string; marker: LemlistMarker }> {
  const system = lead?.system;
  if (!system) return [];
  const out: Array<{ campaignId: string; marker: LemlistMarker }> = [];
  for (const key of Object.keys(system)) {
    const value = system[key];
    if (key.startsWith(PREFIX) && isMarker(value) && value.accountId === accountId) out.push({ campaignId: key.slice(PREFIX.length), marker: value });
  }
  return out;
}

export function buildLemlistMarker(input: { accountId: string; email: string; lemlistLeadId?: string; preexisting?: boolean; now?: Date }): LemlistMarker {
  return {
    pushedAt: (input.now ?? new Date()).toISOString(),
    accountId: input.accountId,
    email: input.email.trim().toLowerCase(),
    ...(input.lemlistLeadId ? { lemlistLeadId: input.lemlistLeadId } : {}),
    ...(input.preexisting ? { preexisting: true } : {}),
    state: "pushed",
  };
}
