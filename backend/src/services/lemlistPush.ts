import { createHash, createHmac, timingSafeEqual } from "crypto";
import { isDoNotContact } from "../utils/leadContactStatus";
import { isAcceptableEmail, sanitizeValue } from "./smartleadPayload";
import { buildLemlistMarker, isMarkedForLemlistCampaign, lemlistMarkerKey, type LemlistMarker } from "./lemlistMarkers";
import { connectionOf, fail, lemlistFailure, resolveOrFail, type Fail, type LemlistFailureVerdict, type Resolved, type ResolvedLemlist } from "./lemlistResult";
import { LemlistApiError, type AddLeadOutcome, type LemlistCampaignSummary, type LemlistLeadInput, type LemlistReplySettings } from "./lemlistService";

/**
 * Adding a CRM list's contacts to one of the customer's own Lemlist campaigns. Lemlist sends the emails from the customer's mailboxes with the
 * campaign's own sequence; AgentWeb only adds the contacts. Same safeguards as the Smartlead push, in a smaller shape (no run table):
 *
 *  - PREVIEW, then START with the signed token the preview returned. The token names the exact contacts previewed (at most MAX_COHORT), the
 *    campaign and its status, so a start cannot widen what was shown. It expires after 30 minutes.
 *  - IDEMPOTENT by email: a contact carrying a marker for the campaign is never pushed again (a replayed token pushes nobody new), duplicates
 *    in the list are pushed once, and Lemlist's own "already in this campaign" (409) is recorded as pushed rather than as a failure.
 *  - THE KILL SWITCH (LEMLIST_PUSH_ENABLED) is checked before the start and before every contact, so turning it off stops a push mid-way.
 *  - Do-not-contact, undeliverable and (unless asked) unverified addresses are never pushed, and an opted-out address stops every record with
 *    that address in the list. Lemlist then applies its own unsubscribe list on top.
 *
 * Synchronous on purpose: a cohort is at most MAX_COHORT contacts, which at Lemlist's rate limit is a few seconds.
 */

export const MAX_COHORT = 100;
export const DEFAULT_COHORT = 50;
/** How many contacts of a list a preview reads at most. */
export const MAX_LIST_SCAN = 5000;
export const PUSH_TOKEN_TTL_MS = 30 * 60 * 1000;

type Lead = Record<string, any>;

export interface LemlistPushDeps {
  getList(listId: string): Promise<Lead | null>;
  canEdit(userId: string, list: Lead): Promise<boolean>;
  resolveKey(userId: string, accountId?: string): Promise<ResolvedLemlist>;
  reportFailure(resolved: Extract<ResolvedLemlist, { ok: true }>, error: unknown): Promise<LemlistFailureVerdict>;
  /** Up to `max` leads of a list. */
  readLeads(listId: string, max: number): Promise<Lead[]>;
  readLeadConsistent(listId: string, leadId: string): Promise<Lead | null>;
  writeMarker(listId: string, leadId: string, key: string, marker: LemlistMarker): Promise<void>;
  lemlist: {
    listCampaigns(apiKey: string): Promise<LemlistCampaignSummary[]>;
    getReplySettings(apiKey: string, campaignId: string): Promise<LemlistReplySettings>;
    addLead(apiKey: string, campaignId: string, lead: LemlistLeadInput): Promise<AddLeadOutcome>;
  };
  secret: string;
  enabled(): boolean;
  now(): Date;
}

export type SkipReason = "no_email" | "invalid_email" | "do_not_contact" | "undeliverable" | "unverified" | "already_pushed" | "duplicate" | "unsafe_text";

export interface PushPreview {
  campaign: { id: string; name: string; status: string };
  connection: { accountId: string; name: string; shared: boolean };
  list: { name: string; total: number; eligible: number; scanned: number; skipped: Partial<Record<SkipReason, number>> };
  cohort: { chosen: number; max: number };
  blocks: string[];
  warnings: string[];
  /** The campaign is running: contacts start receiving email as soon as they are added. */
  requiresActiveConfirmation: boolean;
  /** The campaign's emails carry no unsubscribe link and it is running. */
  requiresUnsubscribeAcknowledgement: boolean;
  /** How the campaign treats a reply, as Lemlist reported it (absent when it could not be read). */
  replySettings?: LemlistReplySettings;
  canStart: boolean;
  /** sha256 of the contacts chosen, so an approval can be bound to exactly them. */
  fingerprint: string;
  /** The signed token /start needs. Never shown to a model. */
  token: string;
}

export interface PushArgs {
  listId: string;
  campaignId: string;
  accountId?: string;
  includeUnverified?: boolean;
  cohort?: number;
}

interface TokenPayload {
  v: 1;
  userId: string;
  accountId: string;
  listId: string;
  campaignId: string;
  campaignStatus: string;
  includeUnverified: boolean;
  leadIds: string[];
  requiresActiveConfirmation: boolean;
  requiresUnsubscribeAcknowledgement: boolean;
  exp: number;
}

const sha = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");

const TOKEN_DOMAIN = "lemlist-push:v1:";
function signToken(secret: string, p: TokenPayload): string {
  const body = Buffer.from(JSON.stringify(p), "utf8").toString("base64url");
  return `${body}.${createHmac("sha256", secret).update(TOKEN_DOMAIN + body).digest("base64url")}`;
}
export function verifyLemlistPushToken(secret: string, token: unknown, nowMs: number): TokenPayload | null {
  if (typeof token !== "string" || token.length > 20000) return null;
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(createHmac("sha256", secret).update(TOKEN_DOMAIN + body).digest("base64url"));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as TokenPayload;
    if (p?.v !== 1 || typeof p.userId !== "string" || typeof p.accountId !== "string" || typeof p.listId !== "string" || typeof p.campaignId !== "string") return null;
    if (!Array.isArray(p.leadIds) || p.leadIds.length > MAX_COHORT || p.leadIds.some(i => typeof i !== "string")) return null;
    if (typeof p.exp !== "number" || !(p.exp > nowMs)) return null;
    return p;
  } catch {
    return null;
  }
}

/** The domain of a website value, for Lemlist's companyDomain; empty when it is not a plain web address. */
function domainOf(website: unknown): string {
  if (typeof website !== "string" || !website.trim()) return "";
  try {
    const u = new URL(/^https?:\/\//i.test(website.trim()) ? website.trim() : `https://${website.trim()}`);
    return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) ? u.hostname.replace(/^www\./i, "").toLowerCase() : "";
  } catch {
    return "";
  }
}

/** What is sent to Lemlist for one contact, or why it cannot be sent. */
export function buildLemlistLead(lead: Lead): { ok: true; input: LemlistLeadInput } | { ok: false; reason: SkipReason } {
  const email = typeof lead.email === "string" ? lead.email.trim().toLowerCase() : "";
  if (!email) return { ok: false, reason: "no_email" };
  if (!isAcceptableEmail(email)) return { ok: false, reason: "invalid_email" };
  const input: LemlistLeadInput = { email };
  const fields: Array<[keyof LemlistLeadInput, unknown]> = [
    ["firstName", lead.firstName], ["lastName", lead.lastName], ["companyName", lead.company], ["jobTitle", lead.title],
    ["phone", lead.phone], ["linkedinUrl", lead.linkedin], ["companyDomain", domainOf(lead.website)],
  ];
  for (const [key, raw] of fields) {
    const clean = sanitizeValue(raw);
    // A value with template syntax or markup would reach the customer's email: the contact is left out rather than the value guessed at.
    if (!clean.ok) return { ok: false, reason: "unsafe_text" };
    if (clean.value) input[key] = clean.value;
  }
  if (input.linkedinUrl && !/^https:\/\/([a-z]{2,3}\.)?linkedin\.com\/[^\s"'<>]+$/i.test(input.linkedinUrl)) delete input.linkedinUrl;
  return { ok: true, input };
}

/** Why a lead may not be pushed now, or null. `suppressed` holds addresses opted out anywhere in the list. */
function skipReason(lead: Lead, campaignId: string, includeUnverified: boolean, suppressed: Set<string>): SkipReason | null {
  const email = typeof lead.email === "string" ? lead.email.trim().toLowerCase() : "";
  if (isDoNotContact(lead) || (email && suppressed.has(email))) return "do_not_contact";
  if (isMarkedForLemlistCampaign(lead, campaignId)) return "already_pushed";
  const status = lead.customFields?.email_validation?.status;
  if (status === "undeliverable") return "undeliverable";
  if (status !== "deliverable" && !includeUnverified) return email ? "unverified" : "no_email";
  const built = buildLemlistLead(lead);
  return built.ok ? null : built.reason;
}

const SENDING = new Set(["running"]);
const CLOSED = new Set(["archived", "ended"]);

export class LemlistPushService {
  constructor(private readonly deps: LemlistPushDeps) {}

  private resolve(userId: string, accountId?: string): Promise<Resolved | Fail> {
    return resolveOrFail(this.deps.resolveKey, userId, accountId);
  }

  private lemlistError(resolved: Resolved, error: unknown, what: string): Promise<Fail> {
    return lemlistFailure(this.deps.reportFailure, resolved, error, what);
  }

  /** The list, if this user may push it. */
  async canUseList(userId: string, listId: string): Promise<{ ok: true; listName: string; list: Lead } | Fail> {
    const list = await this.deps.getList(listId);
    if (!list) return fail(404, "list_not_found", "That CRM list was not found.");
    if (!(await this.deps.canEdit(userId, list))) return fail(403, "forbidden", "You cannot push this CRM list: only people who can edit it may.");
    return { ok: true, listName: String(list.name ?? list.listName ?? "Untitled list"), list };
  }

  async campaigns(userId: string, accountId?: string): Promise<{ ok: true; connection: PushPreview["connection"]; campaigns: Array<LemlistCampaignSummary & { canAddLeads: boolean }> } | Fail> {
    const resolved = await this.resolve(userId, accountId);
    if (!("apiKey" in resolved)) return resolved;
    try {
      const campaigns = await this.deps.lemlist.listCampaigns(resolved.apiKey);
      return { ok: true, connection: connectionOf(userId, resolved), campaigns: campaigns.map(c => ({ ...c, canAddLeads: !CLOSED.has(c.status) })) };
    } catch (error) {
      return this.lemlistError(resolved, error, "your campaigns");
    }
  }

  async preview(userId: string, args: PushArgs): Promise<({ ok: true } & { preview: PushPreview }) | Fail> {
    const listCheck = await this.canUseList(userId, args.listId);
    if (!listCheck.ok) return listCheck;
    const resolved = await this.resolve(userId, args.accountId);
    if (!("apiKey" in resolved)) return resolved;

    let campaign: LemlistCampaignSummary | undefined;
    try {
      campaign = (await this.deps.lemlist.listCampaigns(resolved.apiKey)).find(c => c.id === args.campaignId);
    } catch (error) {
      return this.lemlistError(resolved, error, "your campaigns");
    }
    if (!campaign) return fail(404, "campaign_not_found", "That campaign is not in the connected Lemlist account.");

    const blocks: string[] = [];
    const warnings: string[] = [];
    if (CLOSED.has(campaign.status)) blocks.push(`The campaign is ${campaign.status}; contacts cannot be added to it.`);
    if (campaign.hasError) warnings.push("Lemlist reports an error on this campaign (for example no sender). Check it in Lemlist before it can send.");

    let replySettings: LemlistReplySettings | undefined;
    try {
      replySettings = await this.deps.lemlist.getReplySettings(resolved.apiKey, campaign.id);
    } catch {
      warnings.push("The campaign's reply settings could not be read (they need Lemlist Email Pro).");
    }
    if (replySettings?.campaignProgress && replySettings.campaignProgress !== "stop") {
      warnings.push(`When a contact replies, this campaign is set to "${replySettings.campaignProgress}" rather than stop. AgentWeb stops them in your other Lemlist campaigns either way.`);
    }
    if (replySettings?.disableOutOfOffice === true) warnings.push("Lemlist's out-of-office detection is off for this campaign, so an out-of-office reply may stop a contact.");
    const sending = SENDING.has(campaign.status);
    const noUnsubscribe = replySettings?.addUnsubscribeLink === false;
    if (noUnsubscribe) warnings.push("This campaign's emails have no unsubscribe link.");

    const leads = await this.deps.readLeads(args.listId, MAX_LIST_SCAN);
    const includeUnverified = args.includeUnverified === true;
    const suppressed = new Set<string>();
    for (const l of leads) if (isDoNotContact(l) && typeof l.email === "string" && l.email.trim()) suppressed.add(l.email.trim().toLowerCase());
    const skipped: Partial<Record<SkipReason, number>> = {};
    const seen = new Set<string>();
    const eligible: string[] = [];
    for (const lead of leads) {
      if (typeof lead.leadId !== "string") continue;
      let reason = skipReason(lead, campaign.id, includeUnverified, suppressed);
      const email = typeof lead.email === "string" ? lead.email.trim().toLowerCase() : "";
      if (!reason && seen.has(email)) reason = "duplicate";
      if (reason) {
        skipped[reason] = (skipped[reason] ?? 0) + 1;
        continue;
      }
      seen.add(email);
      eligible.push(lead.leadId);
    }
    if (leads.length >= MAX_LIST_SCAN) warnings.push(`Only the first ${MAX_LIST_SCAN.toLocaleString("en-US")} contacts of the list were checked.`);
    if (eligible.length === 0) blocks.push("No contact in this list can be added (see the skipped counts).");

    const requested = args.cohort !== undefined && Number.isSafeInteger(args.cohort) && args.cohort > 0 ? args.cohort : DEFAULT_COHORT;
    const chosen = eligible.slice(0, Math.min(requested, MAX_COHORT));
    const payload: TokenPayload = {
      v: 1, userId, accountId: resolved.accountId, listId: args.listId, campaignId: campaign.id, campaignStatus: campaign.status, includeUnverified,
      leadIds: chosen, requiresActiveConfirmation: sending, requiresUnsubscribeAcknowledgement: sending && noUnsubscribe,
      exp: this.deps.now().getTime() + PUSH_TOKEN_TTL_MS,
    };
    return {
      ok: true,
      preview: {
        campaign: { id: campaign.id, name: campaign.name, status: campaign.status },
        connection: connectionOf(userId, resolved),
        list: { name: listCheck.listName, total: leads.length, eligible: eligible.length, scanned: leads.length, skipped },
        cohort: { chosen: chosen.length, max: MAX_COHORT },
        blocks,
        warnings,
        requiresActiveConfirmation: payload.requiresActiveConfirmation,
        requiresUnsubscribeAcknowledgement: payload.requiresUnsubscribeAcknowledgement,
        ...(replySettings ? { replySettings } : {}),
        canStart: blocks.length === 0 && chosen.length > 0,
        fingerprint: sha({ accountId: resolved.accountId, campaignId: campaign.id, leadIds: chosen }),
        token: signToken(this.deps.secret, payload),
      },
    };
  }

  async start(userId: string, body: { token: unknown; acknowledgements?: { lawfulBasis?: boolean; activeConfirmed?: boolean; noUnsubscribeAccepted?: boolean } }): Promise<
    | { ok: true; added: number; alreadyInCampaign: number; skipped: Partial<Record<SkipReason | "gone", number>>; failed: number; stopped?: "kill_switch" | "key_rejected" | "rate_limited" | "outcome_unknown" }
    | Fail
  > {
    if (!this.deps.enabled()) return fail(503, "push_disabled", "Adding contacts to Lemlist is switched off right now. Nothing was sent.");
    const p = verifyLemlistPushToken(this.deps.secret, body.token, this.deps.now().getTime());
    if (!p || p.userId !== userId) return fail(400, "invalid_token", "This preview has expired or is not valid. Preview again.");
    const ack = body.acknowledgements ?? {};
    if (ack.lawfulBasis !== true) return fail(400, "acknowledgement_required", "Confirm you have a lawful basis to email these contacts.");
    if (p.requiresActiveConfirmation && ack.activeConfirmed !== true) return fail(400, "acknowledgement_required", "Confirm the campaign is already sending.");
    if (p.requiresUnsubscribeAcknowledgement && ack.noUnsubscribeAccepted !== true) return fail(400, "acknowledgement_required", "Confirm the emails have no unsubscribe link.");

    const listCheck = await this.canUseList(userId, p.listId);
    if (!listCheck.ok) return listCheck;
    const resolved = await this.resolve(userId, p.accountId);
    if (!("apiKey" in resolved)) return resolved;
    if (resolved.accountId !== p.accountId) return fail(409, "connection_changed", "The Lemlist connection changed since the preview. Preview again.");

    const out = { added: 0, alreadyInCampaign: 0, skipped: {} as Partial<Record<SkipReason | "gone", number>>, failed: 0 };
    const skip = (r: SkipReason | "gone") => { out.skipped[r] = (out.skipped[r] ?? 0) + 1; };
    const seen = new Set<string>();
    for (const leadId of p.leadIds) {
      if (!this.deps.enabled()) return { ok: true, ...out, stopped: "kill_switch" };
      const lead = await this.deps.readLeadConsistent(p.listId, leadId);
      if (!lead) { skip("gone"); continue; }
      // Re-checked on the fresh record: an opt-out, a new marker or an edit made since the preview wins.
      const reason = skipReason(lead, p.campaignId, p.includeUnverified, new Set());
      const built = buildLemlistLead(lead);
      if (reason || !built.ok) { skip(reason ?? (built.ok ? "invalid_email" : built.reason)); continue; }
      if (seen.has(built.input.email)) { skip("duplicate"); continue; }
      seen.add(built.input.email);
      let result: AddLeadOutcome;
      try {
        result = await this.deps.lemlist.addLead(resolved.apiKey, p.campaignId, built.input);
      } catch (error) {
        if (error instanceof LemlistApiError && error.status === 429) return { ok: true, ...out, stopped: "rate_limited" };
        if (error instanceof LemlistApiError && error.outcomeUnknown) {
          // The contact may or may not be in Lemlist now. Not marked: a later push finds it via Lemlist's 409 and records it then.
          return { ok: true, ...out, failed: out.failed + 1, stopped: "outcome_unknown" };
        }
        if ((await this.deps.reportFailure(resolved, error)) === "key_rejected") return { ok: true, ...out, stopped: "key_rejected" };
        out.failed++;
        continue;
      }
      await this.deps.writeMarker(p.listId, leadId, lemlistMarkerKey(p.campaignId), buildLemlistMarker({
        accountId: p.accountId,
        email: built.input.email,
        ...(result.result === "added" && result.leadId ? { lemlistLeadId: result.leadId } : {}),
        ...(result.result === "already_in_campaign" ? { preexisting: true } : {}),
        now: this.deps.now(),
      }));
      if (result.result === "added") out.added++;
      else out.alreadyInCampaign++;
    }
    return { ok: true, ...out };
  }
}
