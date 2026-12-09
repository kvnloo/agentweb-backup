import { isDoNotContact } from "../utils/leadContactStatus";
import { getLemlistMarker, lemlistMarkersFor } from "./lemlistMarkers";
import type { LemlistEvent } from "./lemlistEvents";
import type { ReplyStopOutcome } from "./lemlistReplyStop";

/**
 * Applies a Lemlist event (a reply, a bounce, an unsubscribe, an interested / not interested mark) to the CRM contacts it is about, and on a
 * real reply stops the lead in the customer's other Lemlist campaigns. All outside access is injected.
 *
 * FINDING THE CONTACT without new storage, as for Smartlead: the global email lookup spans every customer, so a hit is only trusted when the
 * lead carries a Lemlist marker written through THIS connection (`marker.accountId`), for the event's campaign when it names one (an
 * unsubscribe can be account wide and name none). Anything else is skipped: fails closed.
 *
 * REPLAYS DO NOTHING TWICE: the event's Lemlist activity id is stored on the engagement it creates, and an event whose id is already on the
 * contact is skipped. The webhook and the poll see the same id, so they dedupe each other. For an opt-out or a bounce the block is written
 * FIRST and the engagement last: a delivery that fails in between is retried and finishes the job, while a replay of a finished one changes
 * nothing (so a Resubscribe a user made in the CRM afterwards is never undone by a late copy of the old event).
 *
 * THE STOP ON REPLY does not depend on the CRM: the webhook URL proves the connection, and stopping someone who replied only ever reduces email.
 * It is idempotent and best effort; a failure is reported in the outcome and retried by the hourly poll, which sees the same reply again.
 */
type Lead = Record<string, any>;

export interface LemlistEventDeps {
  findLeadsByEmail(email: string): Promise<Lead[]>;
  getList(listId: string): Promise<Lead | null>;
  readLeadConsistent(listId: string, leadId: string): Promise<Lead | null>;
  /** Appends one engagement. Throws an error with `preconditionFailed: true` when `expectedUpdatedAt` no longer matches. */
  addEngagement(listId: string, leadId: string, engagement: { eventType: string; eventData: any; createdAt: string }, opts: { expectedUpdatedAt?: string }): Promise<void>;
  setContactStatus(listId: string, leadId: string, fields: Record<string, unknown>): Promise<void>;
  /** The list owner's alert; best effort. */
  notify(list: Lead, lead: Lead, eventType: string, eventData: any, createdAt: string): Promise<void>;
  /** Stops the lead in this connection's other Lemlist campaigns. Null when the connection's key cannot be used. */
  stopOtherCampaigns(accountId: string, email: string, sourceCampaignId: string): Promise<ReplyStopOutcome | null>;
  now(): Date;
  log(line: string): void;
}

export interface LemlistEventOutcome {
  matched: number;
  changed: number;
  duplicates: number;
  /** Set for a reply: the campaigns the lead was stopped in elsewhere, and any that failed. */
  stoppedElsewhere?: number;
  stopFailures?: number;
}

const EVENT_TYPE: Record<LemlistEvent["kind"], string> = {
  reply: "email.received",
  bounce: "email.bounced",
  unsubscribe: "email.unsubscribed",
  interested: "lemlist.interested",
  not_interested: "lemlist.not_interested",
};

const has = (lead: Lead, key: string): boolean => Array.isArray(lead.engagements) && lead.engagements.some((e: any) => e?.eventData?.lemlistEventKey === key);
const isRace = (e: unknown): boolean => !!e && typeof e === "object" && (e as { preconditionFailed?: boolean }).preconditionFailed === true;

export class LemlistEventService {
  constructor(private readonly deps: LemlistEventDeps) {}

  async handle(ctx: { accountId: string }, event: LemlistEvent): Promise<LemlistEventOutcome> {
    const out: LemlistEventOutcome = { matched: 0, changed: 0, duplicates: 0 };

    if (event.kind === "reply" && event.campaignId) {
      try {
        const stop = await this.deps.stopOtherCampaigns(ctx.accountId, event.email, event.campaignId);
        if (stop) {
          out.stoppedElsewhere = stop.stopped.length;
          out.stopFailures = stop.failed.length;
          for (const f of stop.failed) this.deps.log(`[LemlistEvents] stop-on-reply failed in campaign ${f.campaignId}: ${f.error}`);
        }
      } catch (e) {
        out.stopFailures = (out.stopFailures ?? 0) + 1;
        this.deps.log(`[LemlistEvents] stop-on-reply could not run: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const seen = new Set<string>();
    for (const lead of await this.deps.findLeadsByEmail(event.email)) {
      const id = `${lead?.listId}/${lead?.leadId}`;
      if (!lead?.listId || !lead?.leadId || seen.has(id)) continue;
      seen.add(id);
      const ours = event.campaignId
        ? getLemlistMarker(lead, event.campaignId)?.accountId === ctx.accountId
        : lemlistMarkersFor(lead, ctx.accountId).length > 0;
      if (!ours) continue;
      out.matched++;
      const r = await this.apply(event, lead);
      out.changed += r.changed;
      out.duplicates += r.duplicate;
    }
    return out;
  }

  private async apply(event: LemlistEvent, lead: Lead): Promise<{ changed: number; duplicate: number }> {
    if (has(lead, event.eventKey)) return { changed: 0, duplicate: 1 };
    const now = this.deps.now().toISOString();
    // Never later than our own clock: Lemlist's clock running ahead must not make an old opt-out look newer than a later Resubscribe.
    const at = event.occurredAt && Date.parse(event.occurredAt) < Date.parse(now) ? event.occurredAt : now;
    // No free text in what is stored for a bounce or an opt-out: the CRM scans event data for words like "received" to call a contact engaged.
    const base = { source: "lemlist", lemlistEventKey: event.eventKey, ...(event.campaignId ? { campaignId: event.campaignId } : {}) };
    let changed = 0;

    if (event.kind === "bounce" || event.kind === "unsubscribe") {
      const current = (await this.deps.readLeadConsistent(lead.listId, lead.leadId)) ?? lead;
      if (has(current, event.eventKey)) return { changed: 0, duplicate: 1 };
      if (!isDoNotContact(current)) {
        const bounced = event.kind === "bounce";
        await this.deps.setContactStatus(lead.listId, lead.leadId, {
          contactStatus: bounced ? "do-not-contact" : "unsubscribed",
          contactStatusReason: bounced ? "bounced" : "opted-out",
          contactStatusNote: bounced ? "Bounced in Lemlist" : "Unsubscribed in Lemlist",
          contactStatusUpdatedAt: now,
          contactStatusUpdatedBy: "system",
          unsubscribedFromGroupEmail: true,
          unsubscribedFromGroupEmailAt: now,
        });
        changed++;
      }
      const added = await this.record(current, EVENT_TYPE[event.kind], base, at);
      return added.recorded ? { changed: changed + 1, duplicate: 0 } : { changed, duplicate: 1 };
    }

    const data = event.kind === "reply"
      ? { ...base, ...(event.campaignName ? { campaign: event.campaignName } : {}), ...(event.subject ? { subject: event.subject } : {}), from: event.email }
      : base;
    const added = await this.record(lead, EVENT_TYPE[event.kind], data, at);
    if (!added.recorded) return { changed: 0, duplicate: 1 };
    changed++;
    if (event.kind === "reply") {
      try {
        const list = await this.deps.getList(lead.listId);
        // The reply's own words go to the owner's alert only; what is stored on the contact has no reply text.
        if (list) await this.deps.notify(list, added.lead, "email.received", event.replyText ? { ...data, replyText: event.replyText } : data, at);
      } catch (e) {
        this.deps.log(`[LemlistEvents] reply alert failed for list ${lead.listId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return { changed, duplicate: 0 };
  }

  /** Appends the engagement unless this event is already on the contact; one re-read and retry when another write got in between. */
  private async record(lead: Lead, eventType: string, eventData: Record<string, unknown>, createdAt: string): Promise<{ recorded: boolean; lead: Lead }> {
    let current = lead;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (has(current, String(eventData.lemlistEventKey))) return { recorded: false, lead: current };
      try {
        await this.deps.addEngagement(lead.listId, lead.leadId, { eventType, eventData, createdAt }, { expectedUpdatedAt: typeof current.updatedAt === "string" ? current.updatedAt : undefined });
        return { recorded: true, lead: current };
      } catch (e) {
        if (!isRace(e)) throw e;
        current = (await this.deps.readLeadConsistent(lead.listId, lead.leadId)) ?? current;
      }
    }
    throw new Error("could not record the event after a concurrent write");
  }
}
