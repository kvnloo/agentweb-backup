import { createHmac, timingSafeEqual } from "crypto";
import { lemlistEnabled } from "./lemlistFlags";
import { lemlistEnv } from "./lemlistSettings";
import { lemlistWebhookSecret } from "./lemlistWebhookToken";
import { logSafe } from "./lemlistLogSafe";
import { LEMLIST_ID } from "./lemlistService";

/**
 * The per-lead record of a Lemlist push. Same storage as the Smartlead markers (smartleadMarkers.ts): the CRM lead's `system` sidecar, under a
 * FLAT key per campaign, `system.lemlist_<campaignId>` (crmDb.setLeadFields sets whole top-level `system` keys, so a nested map would overwrite
 * earlier campaigns). A lead carrying a live marker for a campaign is never pushed to it again (idempotency), and the marker is what proves to
 * the event webhook that a contact was pushed through THIS Lemlist connection (the email index spans every customer).
 *
 * SIGNED, because the sidecar is NOT trusted storage: any user who can edit a CRM list can write any `system` key of their own leads through
 * PUT /api/crm/lists/:list/leads/:lead, so a marker with no proof could be forged. The attack: tenant A adds a lead with the address of one of
 * tenant B's contacts and writes a marker naming B's connection; when B's webhook delivers that contact's reply, A's lead "matches", and A's list
 * receives B's reply text and alert. So every marker carries `sig`, an HMAC-SHA256 over exactly what the event matching relies on (connection,
 * campaign, address, Lemlist lead id, state, time), keyed with a key derived from the server secret. A marker without a valid signature is treated
 * as ABSENT everywhere it is read: it neither stops a push (the lead is simply not "already pushed") nor lets an event find the lead. If the server
 * secret cannot be read nothing can be verified, so NO marker is trusted and pushes refuse (fail closed).
 */

export interface LemlistMarker {
  pushedAt: string;
  /** The AgentWeb connection id (`lemlist-<userId>`) the lead was pushed through. Events from another connection never touch this lead. */
  accountId: string;
  /** Lemlist's lead id (lea_...), when Lemlist returned one. */
  lemlistLeadId?: string;
  /** The address that was pushed (lower case). */
  email: string;
  /** `pushed`: added by AgentWeb, or found already in the campaign (`preexisting`). `released`: cleared on purpose (re-signed by the server). */
  state: "pushed" | "released";
  /** Lemlist already had this address in the campaign when we pushed (409): nothing was created, the lead is still treated as pushed. */
  preexisting?: boolean;
  /** HMAC-SHA256 (hex) over the fields above and the campaign id (a JSON array), see `markerSignaturePayload`. Absent or wrong: the marker does not count. */
  sig?: string;
}

const PREFIX = "lemlist_";
const KEY_LABEL = "lemlist-marker-key-v1";

export const lemlistMarkerKey = (campaignId: string): string => `${PREFIX}${campaignId}`;

/** The server secret could not be read, so no marker can be signed or checked. */
export class LemlistMarkerKeyUnavailableError extends Error {
  constructor() {
    super("The server secret needed to sign Lemlist push records is unavailable");
    this.name = "LemlistMarkerKeyUnavailableError";
  }
}

/**
 * The secret the marker key is derived from: LEMLIST_MARKER_SECRET when set, else the webhook secret chain (LEMLIST_WEBHOOK_SECRET, else the JWT secret).
 * Rotating the webhook secret is the documented answer to a leaked webhook URL, and it must NOT invalidate the markers: every marker would stop counting,
 * and opt-outs and bounces would stop reaching the contacts that were pushed. So LEMLIST_MARKER_SECRET is set to the CURRENT secret's value before the
 * webhook secret is ever rotated (see dev/pending/lemlist-integration-mvp.md), and from then on the two move independently.
 */
export function lemlistMarkerSecret(): string {
  const dedicated = lemlistEnv().LEMLIST_MARKER_SECRET;
  return dedicated ? dedicated : lemlistWebhookSecret();
}

/** The one line to log as an error at startup when the integration is on and the markers have no secret of their own; null when there is nothing to say. */
export function lemlistMarkerSecretWarning(env: Record<string, string | undefined> = lemlistEnv()): string | null {
  if (!lemlistEnabled(env) || env.LEMLIST_MARKER_SECRET) return null;
  return "[Lemlist] LEMLIST_MARKER_SECRET is not set: Lemlist push markers will be orphaned if the webhook or JWT secret ever rotates (set it to the current secret's value before rotating).";
}

/** The marker key: a key derived from the marker secret under its own label, so it differs from the key of the webhook tokens. Throws when the secret cannot be read. */
function markerKey(): Buffer {
  let secret: string;
  try {
    secret = lemlistMarkerSecret();
  } catch {
    throw new LemlistMarkerKeyUnavailableError();
  }
  if (!secret) throw new LemlistMarkerKeyUnavailableError();
  return createHmac("sha256", secret).update(KEY_LABEL).digest();
}

/** True when markers can be signed and checked right now. A push checks this first. */
export function lemlistMarkerKeyAvailable(): boolean {
  try {
    markerKey();
    return true;
  } catch {
    return false;
  }
}

/**
 * Exactly what is signed: a JSON array, so no field can run into the next whatever characters it holds (the first version joined the fields with "|", so
 * an account id with a "|" in it could shift a field). The campaign id comes from the marker's storage key, so a marker copied to another campaign's key fails.
 */
function markerSignaturePayload(campaignId: string, m: Pick<LemlistMarker, "accountId" | "email" | "lemlistLeadId" | "state" | "pushedAt">): string {
  return JSON.stringify(["lemlist-marker-v1", m.accountId, campaignId, m.email, m.lemlistLeadId ?? "", m.state, m.pushedAt]);
}

function signature(campaignId: string, m: Pick<LemlistMarker, "accountId" | "email" | "lemlistLeadId" | "state" | "pushedAt">): string {
  return createHmac("sha256", markerKey()).update(markerSignaturePayload(campaignId, m)).digest("hex");
}

const HEX_SHA256 = /^[0-9a-f]{64}$/;

/** True only for a marker whose signature matches what the server would have written for this campaign. Never throws; no key, no trust. */
export function verifyLemlistMarker(campaignId: string, marker: LemlistMarker): boolean {
  try {
    if (typeof marker.sig !== "string" || !HEX_SHA256.test(marker.sig)) return false;
    if (typeof marker.pushedAt !== "string" || typeof marker.email !== "string") return false;
    if (marker.lemlistLeadId !== undefined && (typeof marker.lemlistLeadId !== "string" || !LEMLIST_ID.test(marker.lemlistLeadId))) return false;
    if (marker.state !== "pushed" && marker.state !== "released") return false;
    const expected = Buffer.from(signature(campaignId, marker), "hex");
    const given = Buffer.from(marker.sig, "hex");
    return expected.length === given.length && timingSafeEqual(expected, given);
  } catch {
    return false;
  }
}

const isMarker = (value: unknown): value is LemlistMarker =>
  !!value && typeof value === "object" && typeof (value as LemlistMarker).state === "string" && typeof (value as LemlistMarker).accountId === "string";

type WithSystem = { listId?: unknown; leadId?: unknown; email?: unknown; system?: Record<string, unknown> } | null | undefined;

// One warning per lead, not per read: an unsigned marker is read on every event and every preview. Ids only, no address, no marker content.
const WARNED_MAX = 5000;
const warned = new Set<string>();
function warnIgnored(lead: WithSystem, campaignId: string): void {
  const id = lead && typeof lead.leadId === "string" ? `${typeof lead.listId === "string" ? lead.listId : "?"}/${lead.leadId}` : null;
  if (!id || warned.has(id)) return;
  if (warned.size >= WARNED_MAX) warned.clear();
  warned.add(id);
  // The campaign id is the tail of a `system` key a list editor can name anything: made safe before it reaches the log.
  console.warn(`[LemlistMarkers] ignored a Lemlist marker with no valid signature on lead ${logSafe(id)} (campaign ${logSafe(campaignId)})`);
}

/**
 * A signed marker belongs to the address it was written for. A valid marker copied onto ANOTHER lead (a list editor can write any `system` key of
 * any of their leads) must not count there: it would block that lead from being pushed, or make the webhook treat it as the pushed contact.
 */
const addressOf = (lead: WithSystem): string => (lead && typeof (lead as { email?: unknown }).email === "string" ? ((lead as { email: string }).email.trim().toLowerCase()) : "");

/** The marker of this lead for this campaign, or undefined when there is none, it is not validly signed, or it was written for another address. */
export function getLemlistMarker(lead: WithSystem, campaignId: string): LemlistMarker | undefined {
  const value = lead?.system?.[lemlistMarkerKey(campaignId)];
  if (!isMarker(value)) return undefined;
  if (!verifyLemlistMarker(campaignId, value) || value.email !== addressOf(lead)) {
    warnIgnored(lead, campaignId);
    return undefined;
  }
  return value;
}

/** True when this lead must not be pushed to this campaign again. A released marker no longer counts, and neither does an unsigned one. */
export function isMarkedForLemlistCampaign(lead: WithSystem, campaignId: string): boolean {
  const marker = getLemlistMarker(lead, campaignId);
  return !!marker && marker.state !== "released";
}

/**
 * True when the lead is in a Lemlist campaign, so AgentWeb's own senders (group email, drip, auto-send, Emma) leave it to Lemlist: the same rule as
 * isPushedToSmartlead, whichever connection pushed it and whether or not the integration is switched on, except that ONLY a validly signed marker written
 * for this address counts (a list editor can write any `system` key, and must not be able to stop AgentWeb's mail with one). A released marker no longer
 * counts. With no server secret nothing can be verified, so nothing counts. Deliberately NOT part of `isDoNotContact` (see isPushedToSmartlead).
 * A contact Lemlist refused because it is already in another of the customer's campaigns counts too (see LemlistElsewhere): Lemlist is emailing it.
 */
export function isPushedToLemlist(lead: WithSystem): boolean {
  return isHeldByAnotherLemlistCampaign(lead)
    || Object.keys(lead?.system ?? {}).some(key => key.startsWith(PREFIX) && isMarkedForLemlistCampaign(lead, key.slice(PREFIX.length)));
}

/**
 * Lemlist refused the contact at a push because it is already in another of the customer's campaigns (409, deduplicate=true). NOT a marker of a push: it
 * never stops a later push (the contact can be added once it has left the other campaign) and no event reads it. Its one job is to keep AgentWeb's own
 * senders off an address Lemlist already holds. Signed like a marker, for one address, under a key outside the marker prefix.
 */
export interface LemlistElsewhere {
  seenAt: string;
  accountId: string;
  email: string;
  sig?: string;
}

export const LEMLIST_ELSEWHERE_KEY = "lemlistElsewhere";

const elsewhereSignature = (m: Pick<LemlistElsewhere, "accountId" | "email" | "seenAt">): string =>
  createHmac("sha256", markerKey()).update(JSON.stringify(["lemlist-elsewhere-v1", m.accountId, m.email, m.seenAt])).digest("hex");

export function buildLemlistElsewhere(input: { accountId: string; email: string; now?: Date }): LemlistElsewhere {
  const record = { seenAt: (input.now ?? new Date()).toISOString(), accountId: input.accountId, email: input.email.trim().toLowerCase() };
  return { ...record, sig: elsewhereSignature(record) };
}

export function isHeldByAnotherLemlistCampaign(lead: WithSystem): boolean {
  const value = lead?.system?.[LEMLIST_ELSEWHERE_KEY] as LemlistElsewhere | undefined;
  if (!value || typeof value.sig !== "string" || !HEX_SHA256.test(value.sig) || value.email !== addressOf(lead)) return false;
  try {
    return timingSafeEqual(Buffer.from(elsewhereSignature(value), "hex"), Buffer.from(value.sig, "hex"));
  } catch {
    return false;
  }
}

/** Every validly signed Lemlist marker a lead carries that was written through this connection. */
export function lemlistMarkersFor(lead: WithSystem, accountId: string): Array<{ campaignId: string; marker: LemlistMarker }> {
  const system = lead?.system;
  if (!system) return [];
  const out: Array<{ campaignId: string; marker: LemlistMarker }> = [];
  for (const key of Object.keys(system)) {
    const value = system[key];
    if (!key.startsWith(PREFIX) || !isMarker(value) || value.accountId !== accountId) continue;
    const campaignId = key.slice(PREFIX.length);
    if (verifyLemlistMarker(campaignId, value) && value.email === addressOf(lead)) out.push({ campaignId, marker: value });
    else warnIgnored(lead, campaignId);
  }
  return out;
}

/** Builds and SIGNS a marker. Throws LemlistMarkerKeyUnavailableError when the server secret cannot be read. */
export function buildLemlistMarker(input: { campaignId: string; accountId: string; email: string; lemlistLeadId?: string; preexisting?: boolean; state?: "pushed" | "released"; now?: Date }): LemlistMarker {
  const marker: Omit<LemlistMarker, "sig"> = {
    pushedAt: (input.now ?? new Date()).toISOString(),
    accountId: input.accountId,
    email: input.email.trim().toLowerCase(),
    // Only a real Lemlist id is recorded (and signed): anything else is left out rather than trusted.
    ...(input.lemlistLeadId && LEMLIST_ID.test(input.lemlistLeadId) ? { lemlistLeadId: input.lemlistLeadId } : {}),
    ...(input.preexisting ? { preexisting: true } : {}),
    state: input.state ?? "pushed",
  };
  return { ...marker, sig: signature(input.campaignId, marker) };
}
