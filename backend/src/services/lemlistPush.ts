import { emailTrust } from "./emailTrust";
import { createHash, createHmac, timingSafeEqual } from "crypto";
import { isDoNotContact } from "../utils/leadContactStatus";
import { isAcceptableEmail, sanitizeValue } from "./smartleadPayload";
import {
  buildLemlistElsewhere, buildLemlistMarker, isHeldByAnotherLemlistCampaign, isMarkedForLemlistCampaign, LEMLIST_ELSEWHERE_KEY, lemlistMarkerKey, lemlistMarkerKeyAvailable, type LemlistElsewhere, type LemlistMarker,
} from "./lemlistMarkers";
import { logSafe, redactEmails } from "./lemlistLogSafe";
import { connectionOf, fail, lemlistFailure, resolveOrFail, type Fail, type LemlistFailureVerdict, type Resolved, type ResolvedLemlist } from "./lemlistResult";
import { LemlistApiError, type AddLeadOutcome, type LemlistCampaignSummary, type LemlistLeadInput, type LemlistReplySettings, type LemlistSequenceStep } from "./lemlistService";
import { OUTREACH_PAUSED_MESSAGE, OUTREACH_PAUSE_UNVERIFIED_MESSAGE } from "./outreachPause";
import { isLemlistLeadField, lemlistFieldFor, readSequenceVariables, type LemlistLeadField } from "./lemlistSequenceVariables";

/**
 * Adding a CRM list's contacts to one of the customer's own Lemlist campaigns. Lemlist sends the emails from the customer's mailboxes with the
 * campaign's own sequence; AgentWeb only adds the contacts. Same safeguards as the Smartlead push, in a smaller shape (no run table):
 *
 *  - PREVIEW, then START with the signed token the preview returned. The token names the exact contacts previewed (at most MAX_COHORT), the
 *    campaign and its status, so a start cannot widen what was shown. It expires after 30 minutes.
 *  - IDEMPOTENT by email: a contact carrying a marker for the campaign is never pushed again (a replayed token pushes nobody new), duplicates
 *    in the list are pushed once, and Lemlist's own "already in this campaign" (409) is recorded as pushed rather than as a failure.
 *  - ONE SEQUENCE AT A TIME: contacts are added with deduplicate=true, so Lemlist refuses one that is already in ANOTHER campaign of the customer's
 *    team (409 LEAD_ALREADY_IN_OTHER_CAMPAIGN). That contact is skipped and counted (`alreadyInOtherCampaign`): not a failure, and no marker, so a
 *    later push can add them once they have left the other campaign. The preview and the approval card say so. It is recorded as held by Lemlist
 *    (LemlistElsewhere), so AgentWeb's own senders do not email them as well.
 *  - HONEST COUNTS: once a start has begun it answers with what reached Lemlist, never with an error. A contact that was added but whose record could not
 *    be written stops the push (nobody else is added unrecorded) and the answer says that AgentWeb's own senders are not blocked for it.
 *  - THE KILL SWITCH (LEMLIST_PUSH_ENABLED) is checked before the start and before every contact, so turning it off stops a push mid-way.
 *  - Do-not-contact, undeliverable and (unless asked) unverified addresses are never pushed, and an opted-out address stops every record with
 *    that address in the list. Lemlist then applies its own unsubscribe list on top.
 *  - NO UNAPPROVED GAPS, as strict as the Smartlead push's sequence check: a misspelled field ({{firstname}}) blocks the push; a variable AgentWeb sends no
 *    value for, or emails that could not be read, need their own acknowledgement, because the email could render blank for every contact.
 *
 * Synchronous on purpose: a cohort is at most MAX_COHORT contacts, which at Lemlist's rate limit is a few seconds.
 */

export const MAX_COHORT = 100;
export const DEFAULT_COHORT = 50;
/** How many contacts of a list a preview reads at most. */
export const MAX_LIST_SCAN = 5000;
export const PUSH_TOKEN_TTL_MS = 30 * 60 * 1000;
/** Said in every preview and on the approval card: Lemlist's own rule (deduplicate=true) that a contact cannot be in two campaigns at once. */
export const OTHER_CAMPAIGN_NOTE = "Contacts this push finds already in another Lemlist campaign are skipped (not added); AgentWeb then stops emailing them from this list.";

type Lead = Record<string, any>;

export interface LemlistPushDeps {
  getList(listId: string): Promise<Lead | null>;
  canEdit(userId: string, list: Lead): Promise<boolean>;
  resolveKey(userId: string, accountId?: string): Promise<ResolvedLemlist>;
  reportFailure(resolved: Extract<ResolvedLemlist, { ok: true }>, error: unknown): Promise<LemlistFailureVerdict>;
  /** Up to `max` leads of a list. */
  readLeads(listId: string, max: number): Promise<Lead[]>;
  readLeadConsistent(listId: string, leadId: string): Promise<Lead | null>;
  /** ENG-3401: of these addresses (lower-cased as given), the people kept out of automated outreach because they replied to it. Throws when it cannot be sure. */
  outreachStopped?(userIds: string[], emails: string[]): Promise<Set<string>>;
  writeMarker(listId: string, leadId: string, key: string, marker: LemlistMarker | LemlistElsewhere): Promise<void>;
  lemlist: {
    listCampaigns(apiKey: string): Promise<LemlistCampaignSummary[]>;
    getReplySettings(apiKey: string, campaignId: string): Promise<LemlistReplySettings>;
    getSequences(apiKey: string, campaignId: string): Promise<LemlistSequenceStep[]>;
    addLead(apiKey: string, campaignId: string, lead: LemlistLeadInput): Promise<AddLeadOutcome>;
  };
  secret: string;
  enabled(): boolean;
  /** ENG-3401: the account-level outreach pause of these users (services/outreachPause). Required, so a service built without it cannot push past a pause. */
  outreachPaused(userIds: string[]): Promise<"outreach_paused" | "outreach_pause_unverified" | null>;
  now(): Date;
}

/** A contact with no value for a variable the campaign's emails use: it would be emailed "Hi ,". */
export type MissingFieldReason = `missing_${LemlistLeadField}`;
export type SkipReason = "no_email" | "invalid_email" | "do_not_contact" | "replied" | "undeliverable" | "unverified" | "already_pushed" | "duplicate" | "unsafe_text" | MissingFieldReason;

export interface PushPreview {
  campaign: { id: string; name: string; status: string };
  connection: { accountId: string; name: string; shared: boolean };
  list: { name: string; total: number; eligible: number; scanned: number; skipped: Partial<Record<SkipReason, number>> };
  cohort: { chosen: number; max: number };
  blocks: string[];
  warnings: string[];
  /** Plain statements about what a push does, always present (the approval card says the same). */
  notes: string[];
  /** What the campaign's emails use, read from its steps; absent when they could not be read. `required` are the lead fields a contact must have (the others are left out as missing_<field>). */
  sequence?: { variables: string[]; required: LemlistLeadField[]; unchecked: string[] };
  /** The campaign is running: contacts start receiving email as soon as they are added, unless `launchWait` says they wait. */
  requiresActiveConfirmation: boolean;
  /** Running campaign whose added contacts may not be emailed until someone launches them in Lemlist. Absent: they are sent to as soon as they are added. */
  launchWait?: LaunchWait;
  /** The campaign's emails carry no unsubscribe link and it is running. */
  requiresUnsubscribeAcknowledgement: boolean;
  /** The emails use a variable AgentWeb sends no value for, or could not be read: they may render with an empty gap for every contact (see warnings). */
  requiresBlankAcknowledgement: boolean;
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
  /** The lead fields the campaign's emails used at the preview: a contact without a value is left out at start too. */
  requiredFields: LemlistLeadField[];
  leadIds: string[];
  requiresActiveConfirmation: boolean;
  requiresUnsubscribeAcknowledgement: boolean;
  requiresBlankAcknowledgement: boolean;
  /** sha256 of the variables with no value that the approval covered. */
  blankHash: string;
  /** What the card said about added contacts waiting for a launch: start refuses if that no longer holds. */
  launchWait?: LaunchWait;
  exp: number;
}

/** Said when a contact reached Lemlist but its record could not be written: without the record nothing in AgentWeb knows the contact is Lemlist's. */
const notRecordedWarning = (more: boolean): string =>
  `1 contact is in the Lemlist campaign but could not be recorded in AgentWeb. AgentWeb's own senders are NOT blocked for that contact, so they could also get AgentWeb email, and their replies, bounces and unsubscribes will not show in the CRM.${more ? " The push stopped there and the contacts after it were not added." : ""} To record that contact, preview and add this list to the same campaign again (Lemlist does not add a contact twice).`;
/** ENG-3401: what the person is told when whether outreach is paused could not be checked part-way through a push (nobody paused it). */
const OUTREACH_PAUSE_UNVERIFIED_STOP_WARNING =
  "AgentWeb could not check whether outreach is paused for this account, so the push stopped part-way to be safe. The counts show what reached Lemlist; the other contacts were not added. Preview and add the list again to add them.";
/** ENG-3401: what the person is told when the account's outreach was paused part-way through a push. */
const OUTREACH_PAUSE_STOP_WARNING =
  "Outreach was paused for this account part-way through, so the push stopped. The counts show what reached Lemlist; the other contacts were not added. Once outreach is resumed, preview and add the list again to add them.";

const READ_FAILED_WARNING =
  "AgentWeb could not read a contact from the list, so the push stopped part-way. The counts show what reached Lemlist; the other contacts were not added. Preview and add the list again to add them.";
const logFailure = (what: string, error: unknown): void =>
  console.error(`[LemlistPush] ${what}: ${logSafe(redactEmails(error instanceof Error ? error.message : String(error)), 300)}`);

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
    if (!Array.isArray(p.requiredFields) || !p.requiredFields.every(isLemlistLeadField)) return null;
    if (typeof p.requiresBlankAcknowledgement !== "boolean" || typeof p.blankHash !== "string") return null;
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

/** Why a lead may not be pushed now, or null. `suppressed` holds addresses opted out anywhere in the list; `stopped`, people who replied to the customer's outreach (ENG-3401). */
function skipReason(lead: Lead, campaignId: string, includeUnverified: boolean, suppressed: Set<string>, required: ReadonlyArray<LemlistLeadField> = [], stopped: Set<string> = new Set()): SkipReason | null {
  const email = typeof lead.email === "string" ? lead.email.trim().toLowerCase() : "";
  if (isDoNotContact(lead) || (email && suppressed.has(email))) return "do_not_contact";
  if (email && stopped.has(email)) return "replied";
  if (isMarkedForLemlistCampaign(lead, campaignId)) return "already_pushed";
  const status = emailTrust(lead); // the result for THIS address
  if (status === "undeliverable") return "undeliverable";
  if (status !== "deliverable" && !includeUnverified) return email ? "unverified" : "no_email";
  const built = buildLemlistLead(lead);
  if (!built.ok) return built.reason;
  // What is sent is what the email renders from: a value the campaign's emails use that the contact does not have (or that was refused as unsafe or malformed) would render empty.
  for (const field of required) if (!built.input[field]) return `missing_${field}`;
  return null;
}

/** What the campaign's emails would do with a pushed contact. `noText`: no step has a subject or a message, so nothing could be checked. */
function analyseSteps(steps: LemlistSequenceStep[]) {
  return { ...readSequenceVariables(steps), noText: !steps.some(s => s.subject?.trim() || s.message?.trim()) };
}
const blankHashOf = (names: string[]): string => sha([...names].sort());
const MAX_NAMES_SHOWN = 10;
const braced = (names: string[]): string => `${names.slice(0, MAX_NAMES_SHOWN).map(n => `{{${n}}}`).join(", ")}${names.length > MAX_NAMES_SHOWN ? ` and ${names.length - MAX_NAMES_SHOWN} more` : ""}`;
const nearMissMessage = (names: string[]): string =>
  `The campaign's emails use ${braced(names)}, which is spelled differently from the field AgentWeb sends (${names.slice(0, MAX_NAMES_SHOWN).map(lemlistFieldFor).join(", ")}) and would render blank. Fix the spelling in Lemlist, then preview again.`;

const SIGNING_UNAVAILABLE = fail(503, "secret_unavailable", "Adding contacts to Lemlist is unavailable right now: the server cannot sign its push records. Nothing was sent.");

const SENDING = new Set(["running"]);

export type LaunchWait = "all" | "some" | "unknown";

/** What Lemlist's auto-launch setting does with a contact added to a running campaign; undefined means it is sent to at once. Not read: "unknown". */
function launchWaitOf(settings: LemlistReplySettings | undefined): LaunchWait | undefined {
  if (settings?.autoReview === undefined) return "unknown";
  if (!settings.autoReview) return "all";
  const takes = settings.autoReviewConditions;
  return takes?.length && !takes.includes("unverified") ? "some" : undefined;
}
const CLOSED = new Set(["archived", "ended"]);

/** ENG-3401: whose stops a push reads: the pusher's and the list owner's. */
const stopReaders = (userId: string, list: Lead): string[] => [...new Set([userId, ...(typeof list.userId === "string" && list.userId ? [list.userId] : [])])];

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
    if (!lemlistMarkerKeyAvailable()) return SIGNING_UNAVAILABLE;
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

    // The variables the campaign's emails use: a contact without a value for one is left out (it would be emailed "Hi ,"). What no contact has a value for,
    // and what could not be checked at all, has to be acknowledged; a misspelled field blocks, as it does for Smartlead.
    let required: LemlistLeadField[] = [];
    let sequence: PushPreview["sequence"];
    let blankFields: string[] = [];
    let notChecked = false;
    try {
      const vars = analyseSteps(await this.deps.lemlist.getSequences(resolved.apiKey, campaign.id));
      if (vars.noText) {
        notChecked = true;
        warnings.push("No email text was found in the campaign's steps, so contacts were NOT checked for the variables they use. Check the campaign in Lemlist.");
      } else {
        required = vars.required;
        blankFields = vars.unchecked;
        sequence = { variables: vars.used, required: vars.required, unchecked: vars.unchecked };
        if (vars.unchecked.length) warnings.push(`The campaign's emails use ${braced(vars.unchecked)}, which AgentWeb does not send: it renders blank for every contact unless Lemlist fills it itself or already holds a value for them.`);
        if (vars.nearMisses.length) blocks.push(nearMissMessage(vars.nearMisses));
      }
    } catch {
      notChecked = true;
      warnings.push("The campaign's emails could not be read, so contacts were NOT checked for the variables they use (an empty first name would make an email start \"Hi ,\"). Check the campaign in Lemlist.");
    }
    const requiresBlankAcknowledgement = notChecked || blankFields.length > 0;

    const leads = await this.deps.readLeads(args.listId, MAX_LIST_SCAN);
    const includeUnverified = args.includeUnverified === true;
    const suppressed = new Set<string>();
    for (const l of leads) if (isDoNotContact(l) && typeof l.email === "string" && l.email.trim()) suppressed.add(l.email.trim().toLowerCase());
    let stopped: Set<string>;
    try {
      // ENG-3401: the pusher's scopes and the list owner's (as group email and the Smartlead run read them).
      stopped = (await this.deps.outreachStopped?.(stopReaders(userId, listCheck.list), leads.map(l => l.email).filter((e): e is string => typeof e === "string" && !!e.trim()))) ?? new Set();
    } catch (error) {
      logFailure("could not check who replied to earlier outreach", error);
      return fail(503, "replied_unverified", "Could not check who has replied to your earlier outreach, so nothing was previewed. Try again in a minute.");
    }
    const skipped: Partial<Record<SkipReason, number>> = {};
    const seen = new Set<string>();
    const eligible: string[] = [];
    for (const lead of leads) {
      if (typeof lead.leadId !== "string") continue;
      let reason = skipReason(lead, campaign.id, includeUnverified, suppressed, required, stopped);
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
    // Contacts Lemlist refused before (held by another campaign) go last, the longest untried first: they are all tried again in turn, but never fill
    // the cohort ahead of new ones.
    const held = new Map<string, string>(leads.filter(l => isHeldByAnotherLemlistCampaign(l)).map(l => [l.leadId, String(l.system[LEMLIST_ELSEWHERE_KEY].seenAt)]));
    const chosen = [...eligible.filter(id => !held.has(id)), ...eligible.filter(id => held.has(id)).sort((a, b) => held.get(a)!.localeCompare(held.get(b)!))]
      .slice(0, Math.min(requested, MAX_COHORT));
    const payload: TokenPayload = {
      v: 1, userId, accountId: resolved.accountId, listId: args.listId, campaignId: campaign.id, campaignStatus: campaign.status, includeUnverified, requiredFields: required,
      leadIds: chosen, requiresActiveConfirmation: sending, requiresUnsubscribeAcknowledgement: sending && noUnsubscribe,
      requiresBlankAcknowledgement, blankHash: blankHashOf(blankFields), ...(sending && launchWaitOf(replySettings) ? { launchWait: launchWaitOf(replySettings) } : {}),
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
        notes: [OTHER_CAMPAIGN_NOTE],
        ...(sequence ? { sequence } : {}),
        requiresActiveConfirmation: payload.requiresActiveConfirmation,
        ...(payload.launchWait ? { launchWait: payload.launchWait } : {}),
        requiresUnsubscribeAcknowledgement: payload.requiresUnsubscribeAcknowledgement,
        requiresBlankAcknowledgement,
        ...(replySettings ? { replySettings } : {}),
        canStart: blocks.length === 0 && chosen.length > 0,
        fingerprint: sha({ accountId: resolved.accountId, campaignId: campaign.id, leadIds: chosen }),
        token: signToken(this.deps.secret, payload),
      },
    };
  }

  async start(userId: string, body: { token: unknown; acknowledgements?: { lawfulBasis?: boolean; activeConfirmed?: boolean; noUnsubscribeAccepted?: boolean; blankFieldsAccepted?: boolean } }): Promise<
    | {
        ok: true; added: number; alreadyInCampaign: number; alreadyInOtherCampaign: number; skipped: Partial<Record<SkipReason | "gone", number>>; failed: number;
        stopped?: "kill_switch" | "key_rejected" | "rate_limited" | "outcome_unknown" | "not_recorded" | "read_failed" | "outreach_paused" | "outreach_pause_unverified";
        /** Of the contacts counted in `added` / `alreadyInCampaign`, how many AgentWeb has no record of: its own senders are NOT blocked for them. */
        notRecorded?: number;
        /** What the person has to be told about a push that stopped on AgentWeb's side. */
        warning?: string;
      }
    | Fail
  > {
    if (!this.deps.enabled()) return fail(503, "push_disabled", "Adding contacts to Lemlist is switched off right now. Nothing was sent.");
    // Before any contact reaches Lemlist: a contact added without a record we can sign would be pushed again, and its events would find no contact.
    if (!lemlistMarkerKeyAvailable()) return SIGNING_UNAVAILABLE;
    const p = verifyLemlistPushToken(this.deps.secret, body.token, this.deps.now().getTime());
    if (!p || p.userId !== userId) return fail(400, "invalid_token", "This preview has expired or is not valid. Preview again.");
    // ENG-3401: the account-level outreach pause (strict: a pause that cannot be checked refuses too). Asked again before every contact below.
    const pausedCode = await this.deps.outreachPaused([userId]);
    if (pausedCode) return fail(pausedCode === "outreach_paused" ? 423 : 503, pausedCode, pausedCode === "outreach_paused" ? OUTREACH_PAUSED_MESSAGE : OUTREACH_PAUSE_UNVERIFIED_MESSAGE);
    const ack = body.acknowledgements ?? {};
    if (ack.lawfulBasis !== true) return fail(400, "acknowledgement_required", "Confirm you have a lawful basis to email these contacts.");
    if (p.requiresActiveConfirmation && ack.activeConfirmed !== true) return fail(400, "acknowledgement_required", "Confirm the campaign is already sending.");
    if (p.requiresUnsubscribeAcknowledgement && ack.noUnsubscribeAccepted !== true) return fail(400, "acknowledgement_required", "Confirm the emails have no unsubscribe link.");
    if (p.requiresBlankAcknowledgement && ack.blankFieldsAccepted !== true) return fail(400, "acknowledgement_required", "Confirm the emails may go out with an empty gap (see the preview's warnings).");

    const listCheck = await this.canUseList(userId, p.listId);
    if (!listCheck.ok) return listCheck;
    const resolved = await this.resolve(userId, p.accountId);
    if (!("apiKey" in resolved)) return resolved;
    if (resolved.accountId !== p.accountId) return fail(409, "connection_changed", "The Lemlist connection changed since the preview. Preview again.");

    // The token is valid for 30 minutes and holds the campaign's status and what the approval had to cover as they were at the preview. A campaign that was paused
    // then and is running now sends the moment contacts are added, which the card never said: look again, and refuse if anything the approval relied on moved.
    let campaign: LemlistCampaignSummary | undefined;
    try {
      campaign = (await this.deps.lemlist.listCampaigns(resolved.apiKey)).find(c => c.id === p.campaignId);
    } catch (error) {
      return this.lemlistError(resolved, error, "your campaigns");
    }
    if (!campaign) return fail(404, "campaign_not_found", "That campaign is no longer in the connected Lemlist account. Nothing was added.");
    let replySettings: LemlistReplySettings | undefined;
    try {
      replySettings = await this.deps.lemlist.getReplySettings(resolved.apiKey, campaign.id);
    } catch {
      replySettings = undefined; // unreadable (plan below Email Pro): the unsubscribe check is skipped; the launch check below refuses if the preview had read it
    }
    const nowSending = SENDING.has(campaign.status);
    const nowNeedsActive = nowSending;
    const nowNeedsUnsubscribe = nowSending && replySettings?.addUnsubscribeLink === false;
    if (campaign.status === p.campaignStatus && nowSending && launchWaitOf(replySettings) !== p.launchWait) {
      return fail(409, "campaign_changed", "The campaign's auto-launch setting changed since the preview, or could not be read again. Nothing was added. Preview again.", { was: p.campaignStatus, now: campaign.status });
    }
    if (campaign.status !== p.campaignStatus || CLOSED.has(campaign.status) || (nowNeedsActive && !p.requiresActiveConfirmation) || (nowNeedsUnsubscribe && !p.requiresUnsubscribeAcknowledgement)) {
      return fail(409, "campaign_changed", `The campaign changed since the preview (it was ${p.campaignStatus}, it is ${campaign.status}${nowNeedsUnsubscribe && !p.requiresUnsubscribeAcknowledgement ? ", and its emails now have no unsubscribe link" : ""}). Nothing was added. Preview again.`, {
        was: p.campaignStatus, now: campaign.status,
      });
    }

    // The emails may have been edited since the preview: a variable the approval did not cover (and no contact was checked for) means preview again.
    try {
      const now = analyseSteps(await this.deps.lemlist.getSequences(resolved.apiKey, p.campaignId));
      const changed = (what: string) => fail(409, "campaign_changed", `The campaign's emails changed since the preview and ${what}. Nothing was added. Preview again.`, { was: p.campaignStatus, now: campaign!.status });
      const added = now.required.filter(f => !p.requiredFields.includes(f));
      if (added.length) return changed(`now use ${braced(added)}, which the contacts were not checked for`);
      if (now.nearMisses.length) return changed(`now use ${braced(now.nearMisses)}, spelled differently from the field AgentWeb sends`);
      if (now.unchecked.length && blankHashOf(now.unchecked) !== p.blankHash) return changed(`now use ${braced(now.unchecked)}, which AgentWeb does not send and the approval did not cover`);
      if (now.noText && !p.requiresBlankAcknowledgement) return changed("no email text can be found in them now");
    } catch {
      // unreadable now: the check made at the preview stands
    }

    const out = { added: 0, alreadyInCampaign: 0, alreadyInOtherCampaign: 0, skipped: {} as Partial<Record<SkipReason | "gone", number>>, failed: 0 };
    const skip = (r: SkipReason | "gone") => { out.skipped[r] = (out.skipped[r] ?? 0) + 1; };
    const seen = new Set<string>();
    for (const [index, leadId] of p.leadIds.entries()) {
      if (!this.deps.enabled()) return { ok: true, ...out, stopped: "kill_switch" };
      if (index > 0) {
        const pausedNow = await this.deps.outreachPaused([userId]);
        if (pausedNow === "outreach_paused") return { ok: true, ...out, stopped: "outreach_paused", warning: OUTREACH_PAUSE_STOP_WARNING };
        if (pausedNow) return { ok: true, ...out, stopped: "outreach_pause_unverified", warning: OUTREACH_PAUSE_UNVERIFIED_STOP_WARNING };
      }
      let lead: Lead | null;
      try {
        lead = await this.deps.readLeadConsistent(p.listId, leadId);
      } catch (error) {
        logFailure(`could not read lead ${logSafe(p.listId)}/${logSafe(leadId)}, push stopped`, error);
        return { ok: true, ...out, stopped: "read_failed", warning: READ_FAILED_WARNING };
      }
      if (!lead) { skip("gone"); continue; }
      // Re-checked on the fresh record: an opt-out, a reply to earlier outreach, a new marker or an edit made since the preview wins.
      let stoppedNow: Set<string>;
      try {
        stoppedNow = (typeof lead.email === "string" && lead.email.trim() && (await this.deps.outreachStopped?.(stopReaders(userId, listCheck.list), [lead.email]))) || new Set();
      } catch (error) {
        logFailure(`could not check whether lead ${logSafe(p.listId)}/${logSafe(leadId)} replied to earlier outreach, push stopped`, error);
        return { ok: true, ...out, stopped: "read_failed", warning: READ_FAILED_WARNING };
      }
      const reason = skipReason(lead, p.campaignId, p.includeUnverified, new Set(), p.requiredFields, stoppedNow);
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
        // Flagging the connection is best effort here: if it fails the counts must still reach the person.
        const verdict = await this.deps.reportFailure(resolved, error).catch(e => logFailure("could not report a Lemlist failure", e));
        if (verdict === "key_rejected") return { ok: true, ...out, stopped: "key_rejected" };
        out.failed++;
        continue;
      }
      // Already in another of the customer's campaigns: skipped on purpose, not marked (the marker means "pushed to THIS campaign"). Lemlist is emailing
      // them there, so it is recorded that AgentWeb's own senders should not. Best effort: nothing was added, so a failed write does not stop the push.
      if (result.result === "already_in_other_campaign") {
        out.alreadyInOtherCampaign++;
        try {
          await this.deps.writeMarker(p.listId, leadId, LEMLIST_ELSEWHERE_KEY, buildLemlistElsewhere({ accountId: p.accountId, email: built.input.email, now: this.deps.now() }));
        } catch (error) {
          logFailure(`lead ${logSafe(p.listId)}/${logSafe(leadId)} is in another Lemlist campaign but could not be recorded`, error);
        }
        continue;
      }
      // The contact is in the campaign from here on, so it is counted whether or not the record can be written.
      if (result.result === "added") out.added++;
      else out.alreadyInCampaign++;
      try {
        await this.deps.writeMarker(p.listId, leadId, lemlistMarkerKey(p.campaignId), buildLemlistMarker({
          campaignId: p.campaignId,
          accountId: p.accountId,
          email: built.input.email,
          ...(result.result === "added" && result.leadId ? { lemlistLeadId: result.leadId } : {}),
          ...(result.result === "already_in_campaign" ? { preexisting: true } : {}),
          now: this.deps.now(),
        }));
      } catch (error) {
        logFailure(`lead ${logSafe(p.listId)}/${logSafe(leadId)} is in campaign ${logSafe(p.campaignId)} but could not be recorded, push stopped`, error);
        return { ok: true, ...out, notRecorded: 1, stopped: "not_recorded", warning: notRecordedWarning(index < p.leadIds.length - 1) };
      }
    }
    return { ok: true, ...out };
  }
}
