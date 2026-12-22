import { createHmac, timingSafeEqual } from "crypto";
import { getJwtSecret } from "../config/jwt";

/**
 * The secret part of the URL AgentWeb gives Lemlist for one event type of one connection:
 *   /api/webhooks/lemlist/<accountId>/<eventType>/<token>
 * The token is an HMAC of the connection and the event type, so it needs no storage, cannot be guessed, and one URL's token says nothing about
 * another's. Lemlist requires each webhook to have its own URL (uniqueness is on targetUrl alone), which is why the type is in the path.
 * The same token is also registered as the webhook's `secret`, which Lemlist echoes in every delivery body; when present it must match too.
 */
const DOMAIN = "lemlist-webhook:v1:";

/**
 * LEMLIST_WEBHOOK_SECRET when set, else the JWT secret. As with Smartlead: without a dedicated secret, rotating the JWT secret changes every
 * token, so every webhook already registered in a customer's Lemlist stops working (a bad token answers 404). Set one before rotating.
 */
export const lemlistWebhookSecret = (): string => process.env.LEMLIST_WEBHOOK_SECRET || getJwtSecret();

const mac = (secret: string, accountId: string, eventType: string): string =>
  createHmac("sha256", secret).update(DOMAIN + JSON.stringify([accountId, eventType])).digest("base64url");

export function signLemlistWebhookToken(secret: string, accountId: string, eventType: string): string {
  return mac(secret, accountId, eventType);
}

/** True only for the exact token made for this connection and event type. Never throws. */
export function verifyLemlistWebhookToken(secret: string, accountId: unknown, eventType: unknown, token: unknown): boolean {
  if (typeof accountId !== "string" || !accountId || typeof eventType !== "string" || !eventType || typeof token !== "string" || !token) return false;
  const expected = Buffer.from(mac(secret, accountId, eventType));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
