import { classifyInboundReply, type InboundReplyKind } from "./dripInboundReplyClassifier";
import { sliceSafe, stripUnsafeChars } from "./smartleadSafeText";

/**
 * Reading one Lemlist event: a webhook delivery or a row of `GET /activities` (the poll). Both carry the activity record: `_id` (act_...),
 * `type`, `campaignId`, `leadEmail`/`email`, `createdAt`, and for email events `subject`. Pure.
 *
 * A reply only counts when it is a person's: the shared drip classifier (dripInboundReplyClassifier.ts) is run on what the event carries, so an
 * auto-reply or out-of-office text in the subject or body is not a reply. Lemlist's own out-of-office detection reports `outOfOffice` instead
 * of `emailsReplied`; that type is ignored here. A delivery with no reply text is a person's reply unless its subject says otherwise: Lemlist
 * does not always include the text, and it has already filtered out-of-office replies it recognised.
 */

/** The webhook subscriptions AgentWeb registers (one URL each), and what each means. */
export const LEMLIST_EVENT_TYPES = [
  "emailsReplied",
  "emailsBounced",
  "emailsUnsubscribed",
  "entityUnsubscribed",
  "variableUnsubscribed",
  "emailsInterested",
  "emailsNotInterested",
] as const;
export type LemlistEventType = (typeof LEMLIST_EVENT_TYPES)[number];

export type LemlistEventKind = "reply" | "bounce" | "unsubscribe" | "interested" | "not_interested";

const KIND_OF_TYPE: Record<string, LemlistEventKind> = {
  emailsReplied: "reply",
  emailsBounced: "bounce",
  // The emailsUnsubscribed subscription also delivers apiUnsubscribed and manualUnsubscribed activities.
  emailsUnsubscribed: "unsubscribe",
  apiUnsubscribed: "unsubscribe",
  manualUnsubscribed: "unsubscribe",
  entityUnsubscribed: "unsubscribe",
  variableUnsubscribed: "unsubscribe",
  emailsInterested: "interested",
  emailsNotInterested: "not_interested",
};

export const kindOfLemlistType = (type: unknown): LemlistEventKind | undefined => (typeof type === "string" && Object.prototype.hasOwnProperty.call(KIND_OF_TYPE, type) ? KIND_OF_TYPE[type] : undefined);

export interface LemlistEvent {
  kind: LemlistEventKind;
  /** Lemlist's activity id: the same on every delivery of one event and in the activity history, so the webhook and the poll dedupe together. */
  eventKey: string;
  type: string;
  email: string;
  campaignId?: string;
  campaignName?: string;
  leadId?: string;
  occurredAt?: string;
  subject?: string;
  /** The reply's text when the event carried it: shown in the list owner's alert, never stored on the contact. */
  replyText?: string;
  /** Set for a reply: what the classifier decided. */
  replyClass?: InboundReplyKind;
  /** True when it came from the poll rather than a webhook. */
  polled?: boolean;
}

export type ParseResult = { ok: true; event: LemlistEvent } | { ok: false; reason: string };

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = sliceSafe(stripUnsafeChars(v).trim(), max);
  return t || undefined;
};
const EMAIL = /^[^\s@<>]{1,200}@[^\s@<>]{1,200}\.[^\s@<>]{2,63}$/;
const LEMLIST_ID = /^[A-Za-z]{2,5}_[A-Za-z0-9]{4,40}$/;

/** Plain text from an HTML or text reply body, cut short. */
function replyBody(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const plain = v
    .replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr)>/gi, "\n").replace(/<[^>]{0,2000}>/g, "").replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ").replace(/ *\n[ \n]*/g, "\n");
  return text(plain, 4000);
}

/**
 * @param body the delivery or activity row.
 * @param expectedType the event type the webhook URL was registered for; a body of another kind is not acted on.
 */
export function parseLemlistEvent(body: unknown, opts: { expectedType?: string; polled?: boolean } = {}): ParseResult {
  if (!isObj(body)) return { ok: false, reason: "not_an_object" };
  const type = typeof body.type === "string" ? body.type : "";
  if (type === "outOfOffice") return { ok: false, reason: "out_of_office" };
  const kind = kindOfLemlistType(type);
  if (!kind) return { ok: false, reason: "unhandled_type" };
  if (opts.expectedType !== undefined && kindOfLemlistType(opts.expectedType) !== kind) return { ok: false, reason: "type_mismatch" };
  const eventKey = typeof body._id === "string" && body._id.length <= 80 ? body._id : "";
  if (!eventKey) return { ok: false, reason: "no_event_id" };
  // A reply from someone other than the lead (a colleague answering the thread) is not the lead's reply, and Lemlist strips its campaign.
  if (kind === "reply" && body.isThirdPartyReply === true) return { ok: false, reason: "third_party_reply" };

  const rawEmail = [body.leadEmail, body.email, isObj(body.lead) && isObj(body.lead.variables) ? body.lead.variables.email : undefined, body.value]
    .find(v => typeof v === "string" && EMAIL.test(v.trim()));
  if (typeof rawEmail !== "string") return { ok: false, reason: "no_email" };
  const email = rawEmail.trim().toLowerCase();

  const campaignId = typeof body.campaignId === "string" && LEMLIST_ID.test(body.campaignId) ? body.campaignId : undefined;
  // A campaign event without its campaign cannot be tied to a push; an unsubscribe can (it is account wide).
  if (!campaignId && kind !== "unsubscribe") return { ok: false, reason: "no_campaign" };

  const subject = text(body.subject, 300);
  const event: LemlistEvent = {
    kind,
    eventKey,
    type,
    email,
    ...(campaignId ? { campaignId } : {}),
    ...(text(body.campaignName, 200) ? { campaignName: text(body.campaignName, 200) } : {}),
    ...(typeof body.leadId === "string" && LEMLIST_ID.test(body.leadId) ? { leadId: body.leadId } : {}),
    ...(typeof body.createdAt === "string" && !Number.isNaN(Date.parse(body.createdAt)) ? { occurredAt: new Date(body.createdAt).toISOString() } : {}),
    ...(subject ? { subject } : {}),
    ...(opts.polled ? { polled: true } : {}),
  };

  if (kind === "reply") {
    const bodyText = replyBody(body.text ?? body.textBody ?? body.body ?? body.message ?? body.html);
    const verdict = classifyInboundReply({ from: email, subject: subject ?? "", bodyText: bodyText ?? "" });
    const isPerson = verdict.kind === "human_reply" || (verdict.kind === "unknown" && !bodyText);
    if (!isPerson) return { ok: false, reason: verdict.kind === "unknown" ? "empty_reply" : verdict.kind };
    event.replyClass = verdict.kind;
    if (bodyText) event.replyText = bodyText;
  }
  return { ok: true, event };
}
