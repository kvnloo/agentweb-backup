import axios from "axios";
import { createHash } from "crypto";

/**
 * The Lemlist REST client (Lemlist integration MVP). Every call goes through lemlistRequest, so that:
 *  - auth is HTTP Basic with an EMPTY username and the API key as the password (Lemlist's documented scheme, not Bearer);
 *  - we self-throttle per key below Lemlist's limit of 20 requests per 2 seconds (the limit is per API key);
 *  - a 429 is retried with backoff, honouring Retry-After (seconds);
 *  - the key never appears in a thrown error or a log line.
 *
 * Shapes are from developer.lemlist.com (read 2026-12-09). Every reader projects only the fields we use and accepts the
 * variants the docs show; a reply that is not the shape we asked for throws LemlistUnexpectedResponseError, never "ok".
 */

const DEFAULT_BASE_URL = "https://api.lemlist.com/api";
// A test environment may point at a local stub. Honoured only when NODE_ENV is explicitly development or test, so an unset
// NODE_ENV (a real deployment) can never redirect customer keys.
const BASE_URL =
  (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") && process.env.LEMLIST_API_BASE_URL
    ? process.env.LEMLIST_API_BASE_URL.replace(/\/+$/, "")
    : DEFAULT_BASE_URL;

// ─── Shared request client ──────────────────────────────────────────────

export interface LemlistClientOptions {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Requests allowed per window, per key. Lemlist allows 20 per 2 s; we stay a little under. */
  requestsPerWindow: number;
  windowMs: number;
  timeoutMs: number;
}

const DEFAULT_CLIENT_OPTIONS: LemlistClientOptions = {
  maxRetries: 4,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  requestsPerWindow: 18,
  windowMs: 2000,
  timeoutMs: 15000,
};

let clientOptions: LemlistClientOptions = { ...DEFAULT_CLIENT_OPTIONS };
let sleepFn: (ms: number) => Promise<void> = ms => new Promise(r => setTimeout(r, ms));
let randomFn: () => number = Math.random;
let nowFn: () => number = Date.now;
// Keyed by a hash so the key itself is never held as a map key or logged. One customer's traffic never delays another's.
const nextSlotAtByKey = new Map<string, number>();
const THROTTLE_PRUNE_ABOVE = 1000;
const throttleKeyId = (apiKey: string) => createHash("sha256").update(apiKey).digest("hex").slice(0, 16);

/** Test seam: override timing/randomness and client options. Resets throttle state. */
export function __configureLemlistClient(overrides: {
  options?: Partial<LemlistClientOptions>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
} = {}): void {
  clientOptions = { ...DEFAULT_CLIENT_OPTIONS, ...(overrides.options || {}) };
  sleepFn = overrides.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  randomFn = overrides.random || Math.random;
  nowFn = overrides.now || Date.now;
  nextSlotAtByKey.clear();
}

/** Remove the key (raw or as the Basic credential) from any string. */
export function scrubLemlistSecrets(text: string, apiKey?: string): string {
  let out = String(text ?? "").replace(/(Basic\s+)[A-Za-z0-9+/=]+/gi, "$1[REDACTED]");
  if (apiKey) {
    out = out.split(apiKey).join("[REDACTED]");
    out = out.split(basicCredential(apiKey)).join("[REDACTED]");
  }
  return out;
}

const basicCredential = (apiKey: string): string => Buffer.from(`:${apiKey}`, "utf8").toString("base64");

/** Evenly spaced slots: one request every windowMs / requestsPerWindow per key. */
async function acquireThrottleSlot(apiKey: string): Promise<void> {
  const { requestsPerWindow, windowMs } = clientOptions;
  if (!requestsPerWindow || requestsPerWindow <= 0) return;
  const interval = windowMs / requestsPerWindow;
  const now = nowFn();
  if (nextSlotAtByKey.size > THROTTLE_PRUNE_ABOVE) {
    for (const [id, at] of nextSlotAtByKey) if (at <= now) nextSlotAtByKey.delete(id);
  }
  const id = throttleKeyId(apiKey);
  const slot = Math.max(now, nextSlotAtByKey.get(id) ?? 0);
  nextSlotAtByKey.set(id, slot + interval);
  const wait = slot - now;
  if (wait > 0) await sleepFn(wait);
}

function retryDelayMs(attempt: number, retryAfterHeader: unknown): number {
  const retryAfter = Number(retryAfterHeader);
  if (Number.isFinite(retryAfter) && retryAfter > 0) return Math.min(retryAfter * 1000, clientOptions.maxDelayMs);
  const cap = Math.min(clientOptions.baseDelayMs * 2 ** attempt, clientOptions.maxDelayMs);
  return Math.floor(randomFn() * cap); // full jitter
}

export class LemlistApiError extends Error {
  /**
   * `outcomeUnknown`: a write may have been applied although the call failed (no HTTP answer, or a 5xx on a non-GET). A caller must
   * not report such a write as "failed" nor blindly resend it. A 429 is never unknown: a rate-limited request did nothing.
   * `code`: Lemlist's machine-readable error code when the body carried one (e.g. LEAD_ALREADY_IN_CAMPAIGN).
   */
  constructor(message: string, public readonly status?: number, public readonly outcomeUnknown: boolean = false, public readonly code?: string) {
    super(message);
    this.name = "LemlistApiError";
  }
}

/** A 2xx whose body is not what we asked for. */
export class LemlistUnexpectedResponseError extends LemlistApiError {
  constructor(message: string) {
    super(message, undefined, true);
    this.name = "LemlistUnexpectedResponseError";
  }
}

export type LemlistMethod = "GET" | "POST" | "PATCH" | "DELETE";

export async function lemlistRequest<T>(
  apiKey: string,
  method: LemlistMethod,
  path: string,
  opts: { params?: Record<string, unknown>; data?: unknown; maxRetries?: number } = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? clientOptions.maxRetries;
  for (let attempt = 0; ; attempt++) {
    await acquireThrottleSlot(apiKey);
    try {
      const response = await axios.request<T>({
        method,
        url: `${BASE_URL}${path}`,
        params: opts.params,
        data: opts.data,
        headers: { Authorization: `Basic ${basicCredential(apiKey)}`, ...(opts.data !== undefined ? { "Content-Type": "application/json" } : {}) },
        timeout: clientOptions.timeoutMs,
      });
      return response.data;
    } catch (caught: unknown) {
      const error = caught as { message?: string; response?: { status?: number; headers?: Record<string, unknown>; data?: unknown } };
      const status: number | undefined = error?.response?.status;
      if (status === 429 && attempt < maxRetries) {
        await sleepFn(retryDelayMs(attempt, error?.response?.headers?.["retry-after"]));
        continue;
      }
      const body = error?.response?.data;
      const code = body && typeof body === "object" && typeof (body as { code?: unknown }).code === "string" ? String((body as { code: string }).code).slice(0, 80) : undefined;
      const bodyError = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? String((body as { error: string }).error).slice(0, 200) : typeof body === "string" ? body.slice(0, 200) : "";
      throw new LemlistApiError(
        scrubLemlistSecrets(`Lemlist ${method} ${path} failed${status ? ` (${status})` : ""}: ${error?.message || "request failed"}${bodyError ? ` - ${bodyError}` : ""}`, apiKey),
        status,
        method !== "GET" && (status === undefined || status >= 500),
        code ?? (/already in (this|the) campaign/i.test(bodyError) ? "LEAD_ALREADY_IN_CAMPAIGN" : undefined),
      );
    }
  }
}

// ─── Small readers ──────────────────────────────────────────────────────

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v));
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : 0);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Lemlist ids are prefixed tokens (cam_..., lea_..., hoo_...). Anything else is refused before it reaches a URL. */
export const LEMLIST_ID = /^[A-Za-z]{2,5}_[A-Za-z0-9]{4,40}$/;

export function assertLemlistId(id: unknown, what: string): string {
  if (typeof id !== "string" || !LEMLIST_ID.test(id)) throw new LemlistApiError(`A Lemlist ${what} id is required`);
  return id;
}

function normalizeEmail(email: unknown): string {
  const address = str(email).trim().toLowerCase();
  if (!address || address.length > 254 || !address.includes("@") || /[\s/?#]/.test(address)) throw new LemlistApiError("A valid email address is required");
  return address;
}

// ─── Team (connection check) ────────────────────────────────────────────

export interface LemlistTeam {
  id: string;
  name: string;
}

/** The team behind a key. Also the key check on connect: a rejected key throws a LemlistApiError carrying 401. */
export async function getTeam(apiKey: string, opts: { maxRetries?: number } = {}): Promise<LemlistTeam> {
  const data = await lemlistRequest<unknown>(apiKey, "GET", "/team", { maxRetries: opts.maxRetries });
  if (!isObj(data) || typeof data._id !== "string") throw new LemlistUnexpectedResponseError("Lemlist GET /team returned an unexpected response");
  return { id: data._id, name: str(data.name) };
}

// ─── Campaigns ──────────────────────────────────────────────────────────

export interface LemlistCampaignSummary {
  id: string;
  name: string;
  /** running, draft, archived, ended, paused, errors (lower case as sent). */
  status: string;
  hasError: boolean;
  createdAt?: string;
}

const CAMPAIGNS_PAGE = 100;
const CAMPAIGNS_MAX_PAGES = 20;

/** Every campaign of the team (paged 100 at a time, at most 2,000). Rows without a usable id are dropped. */
export async function listCampaigns(apiKey: string, opts: { maxRetries?: number; status?: string } = {}): Promise<LemlistCampaignSummary[]> {
  const out: LemlistCampaignSummary[] = [];
  const seen = new Set<string>();
  for (let page = 0; page < CAMPAIGNS_MAX_PAGES; page++) {
    const data = await lemlistRequest<unknown>(apiKey, "GET", "/campaigns", {
      params: { version: "v2", limit: CAMPAIGNS_PAGE, offset: page * CAMPAIGNS_PAGE, sortBy: "createdAt", sortOrder: "desc", ...(opts.status ? { status: opts.status } : {}) },
      maxRetries: opts.maxRetries,
    });
    const rows = Array.isArray(data) ? data : isObj(data) && Array.isArray(data.campaigns) ? data.campaigns : undefined;
    if (!rows) throw new LemlistUnexpectedResponseError("Lemlist GET /campaigns returned an unexpected response");
    const before = seen.size;
    for (const row of rows as unknown[]) {
      if (!isObj(row) || typeof row._id !== "string" || !LEMLIST_ID.test(row._id) || seen.has(row._id)) continue;
      seen.add(row._id);
      out.push({ id: row._id, name: str(row.name), status: str(row.status).toLowerCase(), hasError: row.hasError === true, ...(typeof row.createdAt === "string" ? { createdAt: row.createdAt } : {}) });
    }
    if (rows.length < CAMPAIGNS_PAGE || seen.size === before) break;
  }
  return out;
}

export interface LemlistSequenceStep {
  sequenceId: string;
  index: number;
  type: string;
  delayDays: number;
  subject?: string;
  /** The step's message as written in Lemlist (may be HTML). */
  message?: string;
}

/** A campaign's sequences flattened into ordered steps. The reply is an object keyed by sequence id, each holding `steps`. */
export async function getCampaignSequences(apiKey: string, campaignId: string, opts: { maxRetries?: number } = {}): Promise<LemlistSequenceStep[]> {
  assertLemlistId(campaignId, "campaign");
  const data = await lemlistRequest<unknown>(apiKey, "GET", `/campaigns/${campaignId}/sequences`, { maxRetries: opts.maxRetries });
  if (!isObj(data)) throw new LemlistUnexpectedResponseError("Lemlist GET /campaigns/{id}/sequences returned an unexpected response");
  const steps: LemlistSequenceStep[] = [];
  for (const [sequenceId, seq] of Object.entries(data)) {
    const rows = isObj(seq) && Array.isArray(seq.steps) ? seq.steps : [];
    for (const row of rows as unknown[]) {
      if (!isObj(row)) continue;
      steps.push({
        sequenceId: str(row.sequenceId) || sequenceId,
        index: num(row.index),
        type: str(row.type) || "email",
        delayDays: num(row.delay),
        ...(typeof row.subject === "string" ? { subject: row.subject } : {}),
        ...(typeof row.message === "string" ? { message: row.message } : {}),
      });
    }
  }
  return steps.sort((a, b) => a.index - b.index);
}

export interface LemlistCampaignStats {
  leads: number;
  leadsLaunched: number;
  leadsReached: number;
  leadsOpened: number;
  leadsAnswered: number;
  leadsInterested: number;
  leadsNotInterested: number;
  leadsUnsubscribed: number;
  messagesSent: number;
  messagesBounced: number;
  delivered: number;
  opened: number;
  clicked: number;
  replied: number;
  meetingBooked: number;
}

/** A campaign's numbers over a period (Lemlist requires both dates). */
export async function getCampaignStats(apiKey: string, campaignId: string, range: { startDate: string; endDate: string }, opts: { maxRetries?: number } = {}): Promise<LemlistCampaignStats> {
  assertLemlistId(campaignId, "campaign");
  const data = await lemlistRequest<unknown>(apiKey, "GET", `/v2/campaigns/${campaignId}/stats`, { params: { startDate: range.startDate, endDate: range.endDate }, maxRetries: opts.maxRetries });
  if (!isObj(data)) throw new LemlistUnexpectedResponseError("Lemlist GET /v2/campaigns/{id}/stats returned an unexpected response");
  return {
    leads: num(data.nbLeads),
    leadsLaunched: num(data.nbLeadsLaunched),
    leadsReached: num(data.nbLeadsReached),
    leadsOpened: num(data.nbLeadsOpened),
    leadsAnswered: num(data.nbLeadsAnswered),
    leadsInterested: num(data.nbLeadsInterested),
    leadsNotInterested: num(data.nbLeadsNotInterested),
    leadsUnsubscribed: num(data.nbLeadsUnsubscribed),
    messagesSent: num(data.messagesSent),
    messagesBounced: num(data.messagesBounced),
    delivered: num(data.delivered),
    opened: num(data.opened),
    clicked: num(data.clicked),
    replied: num(data.replied),
    meetingBooked: num(data.meetingBooked),
  };
}

// ─── Campaign settings (reply / out-of-office handling) ─────────────────

export type ReplyProgress = "continue" | "pause" | "stop";

export interface LemlistReplySettings {
  /** What happens to a lead in this campaign when they reply. */
  campaignProgress?: ReplyProgress;
  /** True when Lemlist's own out-of-office detection is OFF for the campaign. */
  disableOutOfOffice?: boolean;
  /** Whether the campaign's emails carry an unsubscribe link. */
  addUnsubscribeLink?: boolean;
}

function readReplySettings(data: unknown): LemlistReplySettings {
  if (!isObj(data)) throw new LemlistUnexpectedResponseError("Lemlist campaign settings returned an unexpected response");
  const onReplied = isObj(data.onReplied) ? data.onReplied : {};
  const general = isObj(data.general) ? data.general : {};
  const progress = str(onReplied.campaignProgress);
  return {
    ...(progress === "continue" || progress === "pause" || progress === "stop" ? { campaignProgress: progress } : {}),
    ...(typeof onReplied.disableOutOfOffice === "boolean" ? { disableOutOfOffice: onReplied.disableOutOfOffice } : {}),
    ...(typeof general.addUnsubscribeLink === "boolean" ? { addUnsubscribeLink: general.addUnsubscribeLink } : {}),
  };
}

export async function getCampaignReplySettings(apiKey: string, campaignId: string, opts: { maxRetries?: number } = {}): Promise<LemlistReplySettings> {
  assertLemlistId(campaignId, "campaign");
  return readReplySettings(await lemlistRequest<unknown>(apiKey, "GET", `/campaigns/${campaignId}/settings`, { maxRetries: opts.maxRetries }));
}

/** Changes ONLY the reply handling of a campaign (PATCH sends nothing else). Returns the settings as Lemlist now has them. Needs Lemlist Email Pro. */
export async function updateCampaignReplySettings(
  apiKey: string,
  campaignId: string,
  change: { campaignProgress?: ReplyProgress; disableOutOfOffice?: boolean },
  opts: { maxRetries?: number } = {},
): Promise<LemlistReplySettings> {
  assertLemlistId(campaignId, "campaign");
  const onReplied: Record<string, unknown> = {};
  if (change.campaignProgress !== undefined) {
    if (!["continue", "pause", "stop"].includes(change.campaignProgress)) throw new LemlistApiError("campaignProgress must be continue, pause or stop");
    onReplied.campaignProgress = change.campaignProgress;
  }
  if (change.disableOutOfOffice !== undefined) {
    if (typeof change.disableOutOfOffice !== "boolean") throw new LemlistApiError("disableOutOfOffice must be true or false");
    onReplied.disableOutOfOffice = change.disableOutOfOffice;
  }
  if (Object.keys(onReplied).length === 0) throw new LemlistApiError("Nothing to change");
  return readReplySettings(await lemlistRequest<unknown>(apiKey, "PATCH", `/campaigns/${campaignId}/settings`, { data: { onReplied }, maxRetries: opts.maxRetries }));
}

// ─── Senders / mailboxes ────────────────────────────────────────────────

export interface LemlistMailbox {
  /** The Lemlist user who owns the mailbox. */
  userId: string;
  userName: string;
  /** The channel id (usm_...) and the address it sends from. */
  channelId: string;
  email: string;
  esp?: string;
  /** Lemlist's own health diagnostics for this mailbox (codes only). */
  issues: string[];
  /** Only with a campaign: whether the campaign's sender pool uses it. */
  inPool?: boolean;
}

/** The email mailboxes the team can send from (`GET /senders`), optionally as one campaign's pool sees them. Non-email channels are left out. */
export async function listMailboxes(apiKey: string, opts: { campaignId?: string; maxRetries?: number } = {}): Promise<LemlistMailbox[]> {
  if (opts.campaignId !== undefined) assertLemlistId(opts.campaignId, "campaign");
  const data = await lemlistRequest<unknown>(apiKey, "GET", "/senders", { params: opts.campaignId ? { campaignId: opts.campaignId } : undefined, maxRetries: opts.maxRetries });
  const senders = isObj(data) && isObj(data.data) && Array.isArray(data.data.senders) ? data.data.senders : undefined;
  if (!senders) throw new LemlistUnexpectedResponseError("Lemlist GET /senders returned an unexpected response");
  const out: LemlistMailbox[] = [];
  for (const s of senders as unknown[]) {
    if (!isObj(s)) continue;
    for (const c of (Array.isArray(s.channels) ? s.channels : []) as unknown[]) {
      if (!isObj(c) || c.type !== "email") continue;
      out.push({
        userId: str(s.userId),
        userName: str(s.name),
        channelId: str(c.id),
        email: str(c.label).toLowerCase(),
        ...(typeof c.esp === "string" ? { esp: c.esp } : {}),
        issues: (Array.isArray(c.diagnostics) ? c.diagnostics : []).filter(isObj).map(d => str(d.code)).filter(Boolean),
        ...(typeof c.inPool === "boolean" ? { inPool: c.inPool } : {}),
      });
    }
  }
  return out;
}

export interface LemlistTeamSender {
  userId: string;
  campaigns: Array<{ id: string; name: string; status: string }>;
}

/** Which team member sends which campaigns (`GET /team/senders`). */
export async function listTeamSenders(apiKey: string, opts: { maxRetries?: number } = {}): Promise<LemlistTeamSender[]> {
  const data = await lemlistRequest<unknown>(apiKey, "GET", "/team/senders", { maxRetries: opts.maxRetries });
  if (!Array.isArray(data)) throw new LemlistUnexpectedResponseError("Lemlist GET /team/senders returned an unexpected response");
  return (data as unknown[]).filter(isObj).map(s => ({
    userId: str(s.userId),
    campaigns: (Array.isArray(s.campaigns) ? s.campaigns : []).filter(isObj).map(c => ({ id: str(c._id), name: str(c.name), status: str(c.status).toLowerCase() })),
  }));
}

// ─── Leads ──────────────────────────────────────────────────────────────

export interface LemlistLeadInput {
  email: string;
  firstName?: string;
  lastName?: string;
  companyName?: string;
  jobTitle?: string;
  phone?: string;
  linkedinUrl?: string;
  companyDomain?: string;
}

export type AddLeadOutcome = { result: "added"; leadId?: string } | { result: "already_in_campaign" };

/**
 * Creates the lead in the campaign (`POST /campaigns/{id}/leads/`). Lemlist never updates an existing lead here: one already in the
 * campaign is refused (409 LEAD_ALREADY_IN_CAMPAIGN, 400 with the same message before 2026-12-01), which we report as
 * `already_in_campaign` so a resend after a lost answer is safe. Enrichment options are never turned on (they cost the customer credits).
 */
export async function addLeadToCampaign(apiKey: string, campaignId: string, lead: LemlistLeadInput, opts: { maxRetries?: number } = {}): Promise<AddLeadOutcome> {
  assertLemlistId(campaignId, "campaign");
  const body: Record<string, string> = { email: normalizeEmail(lead.email) };
  for (const key of ["firstName", "lastName", "companyName", "jobTitle", "phone", "linkedinUrl", "companyDomain"] as const) {
    const v = lead[key];
    if (typeof v === "string" && v.trim()) body[key] = v.trim();
  }
  try {
    const data = await lemlistRequest<unknown>(apiKey, "POST", `/campaigns/${campaignId}/leads/`, { data: body, params: { deduplicate: false }, maxRetries: opts.maxRetries });
    if (!isObj(data)) throw new LemlistUnexpectedResponseError("Lemlist POST /campaigns/{id}/leads/ returned an unexpected response");
    return { result: "added", ...(typeof data._id === "string" ? { leadId: data._id } : {}) };
  } catch (error) {
    if (error instanceof LemlistApiError && error.code === "LEAD_ALREADY_IN_CAMPAIGN" && (error.status === 409 || error.status === 400)) return { result: "already_in_campaign" };
    throw error;
  }
}

export interface LemlistLeadPlacement {
  leadId: string;
  campaignId: string;
  campaignName: string;
  /** review, scanning, running, paused, done, interested, notInterested, unsubscribed... (as sent). */
  status: string;
}

/** Every campaign this address is a lead in (`GET /leads/{email}?version=v2`). An unknown address is an empty list, not an error. */
export async function getLeadPlacements(apiKey: string, email: string, opts: { maxRetries?: number } = {}): Promise<LemlistLeadPlacement[]> {
  const address = normalizeEmail(email);
  let data: unknown;
  try {
    data = await lemlistRequest<unknown>(apiKey, "GET", `/leads/${encodeURIComponent(address)}`, { params: { version: "v2" }, maxRetries: opts.maxRetries });
  } catch (error) {
    if (error instanceof LemlistApiError && error.status === 404) return [];
    throw error;
  }
  const rows = Array.isArray(data) ? data : isObj(data) ? [data] : undefined;
  if (!rows) throw new LemlistUnexpectedResponseError("Lemlist GET /leads/{email} returned an unexpected response");
  const out: LemlistLeadPlacement[] = [];
  for (const row of rows as unknown[]) {
    if (!isObj(row) || typeof row._id !== "string") continue;
    const campaign = isObj(row.campaign) ? row.campaign : {};
    const campaignId = str(campaign.id || row.campaignId);
    if (!campaignId) continue;
    out.push({ leadId: row._id, campaignId, campaignName: str(campaign.name), status: str(row.status || row.state) });
  }
  return out;
}

export type EndLeadOutcome = "ended" | "already_ended" | "not_launched" | "not_found" | "plan_too_low";

/** "Stop lead" in one campaign (`POST /leads/end/{email}?campaignId=`). Cannot be undone. Needs Email Pro (402 below it). */
export async function endLeadInCampaign(apiKey: string, campaignId: string, email: string, opts: { maxRetries?: number } = {}): Promise<EndLeadOutcome> {
  assertLemlistId(campaignId, "campaign");
  const address = normalizeEmail(email);
  try {
    const data = await lemlistRequest<unknown>(apiKey, "POST", `/leads/end/${encodeURIComponent(address)}`, { params: { campaignId }, maxRetries: opts.maxRetries });
    const status = isObj(data) && isObj(data.data) ? str(data.data.status) : "";
    if (status === "ended" || status === "already_ended") return status;
    throw new LemlistUnexpectedResponseError("Lemlist POST /leads/end returned an unexpected response");
  } catch (error) {
    if (error instanceof LemlistApiError && error.status === 409) return "not_launched";
    if (error instanceof LemlistApiError && error.status === 404) return "not_found";
    if (error instanceof LemlistApiError && error.status === 402) return "plan_too_low";
    throw error;
  }
}

/** Unsubscribes a lead from ONE campaign (`DELETE /campaigns/{id}/leads/{leadId}` without `action=remove`, so nothing is deleted). */
export async function unsubscribeLeadFromCampaign(apiKey: string, campaignId: string, leadId: string, opts: { maxRetries?: number } = {}): Promise<"unsubscribed" | "not_found"> {
  assertLemlistId(campaignId, "campaign");
  assertLemlistId(leadId, "lead");
  try {
    await lemlistRequest<unknown>(apiKey, "DELETE", `/campaigns/${campaignId}/leads/${leadId}`, { maxRetries: opts.maxRetries });
    return "unsubscribed";
  } catch (error) {
    if (error instanceof LemlistApiError && error.status === 404) return "not_found";
    throw error;
  }
}

// ─── Webhooks ───────────────────────────────────────────────────────────

export interface LemlistHook {
  id: string;
  targetUrl: string;
  type?: string;
  campaignId?: string;
}

export async function listHooks(apiKey: string, opts: { maxRetries?: number } = {}): Promise<LemlistHook[]> {
  const data = await lemlistRequest<unknown>(apiKey, "GET", "/hooks", { maxRetries: opts.maxRetries });
  if (!Array.isArray(data)) throw new LemlistUnexpectedResponseError("Lemlist GET /hooks returned an unexpected response");
  return (data as unknown[]).filter(isObj).filter(h => typeof h._id === "string").map(h => ({
    id: str(h._id),
    targetUrl: str(h.targetUrl),
    ...(typeof h.type === "string" ? { type: h.type } : {}),
    ...(typeof h.campaignId === "string" ? { campaignId: h.campaignId } : {}),
  }));
}

/** Creates a team-wide webhook for one event type. `secret` is echoed back by Lemlist in every delivery body. */
export async function addHook(apiKey: string, input: { targetUrl: string; type: string; secret?: string }, opts: { maxRetries?: number } = {}): Promise<LemlistHook> {
  const data = await lemlistRequest<unknown>(apiKey, "POST", "/hooks", { data: { targetUrl: input.targetUrl, type: input.type, ...(input.secret ? { secret: input.secret } : {}) }, maxRetries: opts.maxRetries });
  if (!isObj(data) || typeof data._id !== "string") throw new LemlistUnexpectedResponseError("Lemlist POST /hooks returned an unexpected response");
  return { id: data._id, targetUrl: str(data.targetUrl), ...(typeof data.type === "string" ? { type: data.type } : {}) };
}

export async function deleteHook(apiKey: string, hookId: string, opts: { maxRetries?: number } = {}): Promise<void> {
  assertLemlistId(hookId, "webhook");
  try {
    await lemlistRequest<unknown>(apiKey, "DELETE", `/hooks/${hookId}`, { maxRetries: opts.maxRetries });
  } catch (error) {
    if (error instanceof LemlistApiError && error.status === 404) return; // already gone
    throw error;
  }
}

// ─── Activities (the polling fallback) ──────────────────────────────────

/** One page of the team's activity history (`GET /activities?version=v2`), newest first, raw: lemlistEvents.ts parses each row. */
export async function listActivities(
  apiKey: string,
  query: { type: string; minDate: string; offset?: number; limit?: number },
  opts: { maxRetries?: number } = {},
): Promise<Record<string, unknown>[]> {
  const data = await lemlistRequest<unknown>(apiKey, "GET", "/activities", {
    params: { version: "v2", type: query.type, minDate: query.minDate, offset: query.offset ?? 0, limit: Math.min(Math.max(query.limit ?? 100, 1), 100) },
    maxRetries: opts.maxRetries,
  });
  if (!Array.isArray(data)) throw new LemlistUnexpectedResponseError("Lemlist GET /activities returned an unexpected response");
  return (data as unknown[]).filter(isObj);
}
