import { LemlistApiError } from "./lemlistService";
import { cardText } from "./smartleadPushApprovalGate";

export interface LemlistCandidate {
  accountId: string;
  ownerUserId: string;
  accountName?: string;
}

/** A user's usable Lemlist key, or why there is none (lemlistConnection.ts resolves it). */
export type ResolvedLemlist =
  | { ok: true; apiKey: string; ownerUserId: string; accountId: string; accountName: string; teamId?: string }
  | { ok: false; reason: "not_connected" | "key_unreadable" | "key_rejected"; message: string }
  | { ok: false; reason: "choose"; message: string; candidates: LemlistCandidate[] };

export type LemlistFailureVerdict = "key_rejected" | "forbidden_resource" | "transient_auth_error" | "not_an_auth_error";

/** The refusal every Lemlist service method returns: an HTTP status, a code, and a message written for the user. */
export type Fail = { ok: false; status: number; code: string; message: string; details?: unknown };
export type Resolved = Extract<ResolvedLemlist, { ok: true }>;

export const fail = (status: number, code: string, message: string, details?: unknown): Fail => ({ ok: false, status, code, message, ...(details !== undefined ? { details } : {}) });

/** The user's Lemlist key, or the refusal to show them. Several possible connections list them so the caller can choose. */
export async function resolveOrFail(resolveKey: (userId: string, accountId?: string) => Promise<ResolvedLemlist>, userId: string, accountId?: string): Promise<Resolved | Fail> {
  const r = await resolveKey(userId, accountId);
  if (r.ok) return r;
  if (r.reason === "choose") return fail(409, "choose_connection", r.message, r.candidates.map(c => ({ accountId: c.accountId, accountName: c.accountName === undefined ? undefined : lemlistDisplayName(c.accountName), shared: c.ownerUserId !== userId })));
  return fail(r.reason === "not_connected" ? 404 : 422, r.reason, r.message);
}

export const isFail = (v: unknown): v is Fail => !!v && typeof v === "object" && (v as { ok?: unknown }).ok === false;

/** Turns a failed Lemlist call into the refusal to show, after checking (and if needed flagging) the key. */
export async function lemlistFailure(
  reportFailure: (resolved: Resolved, error: unknown) => Promise<LemlistFailureVerdict>,
  resolved: Resolved,
  error: unknown,
  what: string,
): Promise<Fail> {
  const verdict = await reportFailure(resolved, error);
  if (verdict === "key_rejected") return fail(422, "key_rejected", "Lemlist rejected the saved API key. Replace it in Settings, Login Credentials.");
  if (verdict === "forbidden_resource") return fail(403, "forbidden", `Lemlist refused access to ${what} for this API key.`);
  if (error instanceof LemlistApiError && error.status === 429) return fail(429, "rate_limited", "Lemlist is rate-limiting requests. Try again in a minute.");
  if (error instanceof LemlistApiError && error.status === 402) return fail(402, "plan_required", `Reading ${what} needs a higher Lemlist plan (Email Pro).`);
  if (error instanceof LemlistApiError && error.status === 404) return fail(404, "not_found", `Lemlist could not find ${what}.`);
  return fail(502, "lemlist_error", `Could not reach Lemlist to read ${what}. Try again shortly.`);
}

/**
 * A connection or team name as it is shown or echoed (cards, previews, connection lists, tool errors). The name comes from Lemlist's team name, which a team owner types
 * freely: markup, line breaks, direction overrides and any length. Made safe once, here: tags and the characters that start one are removed, control and direction
 * characters become a space, and it is cut at `max` characters (60 by default), as the card text is.
 */
export function lemlistDisplayName(value: unknown, max = 60): string {
  const plain = String(value ?? "").replace(/<[^<>]{0,500}>/g, " ").replace(/[<>{}]/g, " ");
  return cardText(plain, max);
}

export const connectionOf = (userId: string, r: Resolved) => ({ accountId: r.accountId, name: lemlistDisplayName(r.accountName), shared: r.ownerUserId !== userId });
