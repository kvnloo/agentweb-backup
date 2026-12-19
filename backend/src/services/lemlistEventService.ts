import { isDoNotContact } from "../utils/leadContactStatus";
import { lemlistMarkersFor } from "./lemlistMarkers";
import { verifyReplyAgainstInbox, replyForAlert, type LemlistEvent } from "./lemlistEvents";
import type { ReplyStopOutcome } from "./lemlistReplyStop";
import type { LemlistInboxMessage } from "./lemlistService";
import { logSafe, redactEmails } from "./lemlistLogSafe";
import { settledState, type SettledEntry, type SettledState } from "./lemlistSettledEvents";

/** What the event service may ask Lemlist for a reply, once the connection's key has been found. Both throw when Lemlist cannot be asked. */
export interface ReplyGuardApi {
  /** The out-of-office activities Lemlist logged for this lead between two times, raw (the caller compares their own timestamps). */
  outOfOfficeActivities(leadId: string, minDate: Date, maxDate: Date): Promise<Record<string, unknown>[]>;
  /** Pauses the lead in this connection's other campaigns. */
  stopOtherCampaigns(email: string, sourceCampaignId: string): Promise<ReplyStopOutcome>;
  /** The messages of one contact's thread (Lemlist's inbox): how a polled reply, which carries no subject and no text, is read back. */
  inboxMessages(contactId: string): Promise<LemlistInboxMessage[]>;
}
export type ReplyGuard = { status: "ok"; api: ReplyGuardApi } | { status: "unavailable"; reason: string };

/** The in-memory record of replies whose stop completed: how many, and for how long. */
export const DONE_MAX = 5000;
export const DONE_TTL_MS = 3 * 60 * 60 * 1000;
/** How far from the reply (either side) an out-of-office activity may be dated and still be the same message. Lemlist logs one a little late, never hours. */
export const OOO_WINDOW_MS = 5 * 60 * 1000;

/** True when one of the activities is dated within the window of the reply. A row with no parseable `createdAt` is not trusted to match. */
export function outOfOfficeNear(rows: Record<string, unknown>[], replyAtMs: number): boolean {
  return rows.some(r => {
    const at = typeof r.createdAt === "number" ? r.createdAt : typeof r.createdAt === "string" ? Date.parse(r.createdAt) : Number.NaN;
    return Number.isFinite(at) && Math.abs(at - replyAtMs) <= OOO_WINDOW_MS;
  });
}

/**
 * Applies a Lemlist event (a reply, a bounce, an unsubscribe, an interested / not interested mark) to the CRM contacts it is about, and on a
 * real reply stops the lead in the customer's other Lemlist campaigns. All outside access is injected.
 *
 * FINDING THE CONTACT without new storage, as for Smartlead: the global email lookup spans every customer, so a hit is only trusted when the
 * lead carries a validly SIGNED Lemlist marker written through THIS connection (lemlistMarkers.ts: anyone who can edit a CRM list can write an
 * unsigned one, so an unsigned marker counts as none). How much that marker has to say depends on the event:
 *   - an unsubscribe or a bounce is a fact about the address, with no message text: ANY signed marker of this connection is enough, so a contact
 *     pushed only to campaign B is still the contact whose opt-out arrives for campaign A;
 *   - a reply (and an interested / not interested mark) is about a campaign and a reply's text goes to the list owner's alert. On the connection
 *     owner's own lists any marker still matches (a person's reply is a fact about them). On anyone else's list (a teammate using a shared
 *     connection) the marker must be for THIS event's campaign, or they would read a reply to a campaign they never pushed to.
 * Anything else is skipped: fails closed.
 *
 * REPLAYS DO NOTHING TWICE: the event's Lemlist activity id is stored on the engagement it creates, and an event whose id is already on the
 * contact is skipped. The webhook and the poll see the same id, so they dedupe each other. For an opt-out or a bounce the block is written
 * FIRST and the engagement last: a delivery that fails in between is retried and finishes the job, while a replay of a finished one changes
 * nothing (so a Resubscribe a user made in the CRM afterwards is never undone by a late copy of the old event).
 *
 * THE STOP ON REPLY (customer requirement 1: a sequence must stop when a lead really replies) does not depend on the CRM: the webhook URL proves
 * the connection, and pausing someone who replied only ever reduces email. For a reply that passed the auto-reply filter (lemlistEvents.ts):
 *   1. Out-of-office cross-check: ONE call to Lemlist's activity log for an out-of-office of this lead dated within five minutes of the reply
 *      (requirement 2: an out-of-office must not count). The call asks for minDate = reply - 5 min and maxDate = reply + 5 min, and the rows'
 *      own dates are compared again here (an out-of-office from last week must never swallow a real reply). If there is one, the reply is ignored
 *      entirely: no pause, no CRM engagement, no alert. A reply with no timestamp is not cross-checked. If the call itself fails the stop goes ahead
 *      (a pause is reversible) and a warning is logged.
 *   2. The lead is paused in the customer's other campaigns (lemlistReplyStop.ts). Idempotent on Lemlist's side.
 *   3. A reply whose pause completed with ZERO failures is remembered as DONE (per process, bounded, three hours) so a replay, or the poll finding
 *      the same reply, does not call Lemlist again. A reply whose pause FAILED is not remembered, so the next delivery or poll pass tries again.
 *      A reply that was IGNORED (an auto-reply by its words, an out-of-office by the cross-check or the inbox, a quoted-only or third-party
 *      reply) is remembered as IGNORED in the same map and never counted later: the hourly poll reads the same activity back from
 *      GET /activities, which has no subject and no text, so without this memory a reply the webhook rightly dropped would be counted by the poll.
 *   3b. A POLLED reply (no subject, no text) is verified before it is counted: the contact's thread is read (GET /inbox/{contactId}), the reply
 *      message nearest the activity is run through the same wording filter, and an auto-reply is ignored. If the thread cannot be read, or holds no
 *      usable message, the reply is COUNTED (Lemlist itself classified it as a reply; a pause can be undone, a lost reply cannot) and which path
 *      was taken is logged.
 *   4. Failures are NOT swallowed: they are logged at error level (campaign ids only, no email, no key) and returned in the outcome (stopFailures,
 *      keyUnavailable), which makes the webhook answer 5xx so that Lemlist may retry. The CRM engagement and the owner's alert are still recorded,
 *      exactly once, because they are idempotent by the activity id.
 */
type Lead = Record<string, any>;

export interface LemlistEventDeps {
  findLeadsByEmail(email: string): Promise<Lead[]>;
  getList(listId: string): Promise<Lead | null>;
  /** The user who owns a connection id, or null when the id is not one of ours. */
  connectionOwner(accountId: string): string | null;
  readLeadConsistent(listId: string, leadId: string): Promise<Lead | null>;
  /** Appends one engagement. Throws an error with `preconditionFailed: true` when `expectedUpdatedAt` no longer matches. */
  addEngagement(listId: string, leadId: string, engagement: { eventType: string; eventData: any; createdAt: string }, opts: { expectedUpdatedAt?: string }): Promise<void>;
  setContactStatus(listId: string, leadId: string, fields: Record<string, unknown>): Promise<void>;
  /** The list owner's alert; best effort. */
  notify(list: Lead, lead: Lead, eventType: string, eventData: any, createdAt: string): Promise<void>;
  /** Does this connection still exist? A delivery for one that was removed (its webhooks outlive it until cleaned up) is acknowledged and ignored. */
  connectionKnown(accountId: string): Promise<boolean>;
  /** What a reply may ask of Lemlist for this connection: its key found and wrapped, or why it cannot be used. */
  replyGuard(accountId: string): Promise<ReplyGuard>;
  /**
   * The replies this connection has settled, as stored on its record (lemlistSettledEvents.ts): read when a reply is not in this process's memory, so a restart
   * or another instance does not decide it again. Optional: without it only this process's memory is used. A failure is a warning and the reply is handled as new.
   */
  settledEvents?(accountId: string): Promise<SettledEntry[]>;
  /** Adds settled replies to that stored record (a union, written with a precondition). Optional. Called in the background; a failure is a warning, never an error for the delivery. */
  persistSettled?(accountId: string, entries: SettledEntry[]): Promise<void>;
  now(): Date;
  log(line: string): void;
  /** Warnings and errors; each falls back to `log`. Errors are the stop that failed, which a person has to hear about. */
  logWarn?(line: string): void;
  logError?(line: string): void;
}

export interface LemlistEventOutcome {
  matched: number;
  changed: number;
  duplicates: number;
  /** Set for a reply: the campaigns the lead was stopped in elsewhere, and any that failed. */
  stoppedElsewhere?: number;
  stopFailures?: number;
  /** Set for a reply that was stopped here: what was read and done, by campaign id (the route logs it). */
  stopDetail?: { placements: number; paused: string[]; unchanged: string[]; failed: string[]; suspicious404: string[] };
  /** Set for a reply when the connection's key could not be used, so the lead was NOT stopped in other campaigns. */
  keyUnavailable?: true;
  /** Set when the event was acknowledged without being acted on. */
  ignored?: "unknown_connection" | "no_campaign" | "lemlist_out_of_office" | "lemlist_auto_reply" | "previously_ignored";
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
  /**
   * Replies already settled: `account|eventKey` -> what was decided and when to forget it. "done": counted and stopped with no failure.
   * "ignored": dropped as an auto-reply or out-of-office. Insertion order is expiry order.
   */
  private readonly done = new Map<string, { until: number; state: "done" | "ignored" }>();

  constructor(private readonly deps: LemlistEventDeps) {}

  private warn(line: string): void { (this.deps.logWarn ?? this.deps.log)(line); }
  private error(line: string): void { (this.deps.logError ?? this.deps.log)(line); }
  /** Failures that no retry can cure (HTTP 402 or 403 on a pause) repeat on every delivery and every hourly pass: said once per connection, campaign and status. */
  private readonly saidOnce = new Set<string>();
  private errorOnce(key: string, line: string): void {
    if (this.saidOnce.has(key)) return;
    if (this.saidOnce.size >= 500) this.saidOnce.clear();
    this.saidOnce.add(key);
    this.error(line);
  }

  private settled(key: string): "done" | "ignored" | undefined {
    const entry = this.done.get(key);
    if (!entry) return undefined;
    if (entry.until > this.deps.now().getTime()) return entry.state;
    this.done.delete(key);
    return undefined;
  }

  /** Remembers a decision in this process; `persist` also queues it for the connection's stored record (not for one that was just read from it). */
  private settle(accountId: string, eventKey: string, state: SettledState, persist = true): void {
    const key = `${accountId}|${eventKey}`;
    const now = this.deps.now().getTime();
    const same = this.settled(key) === state;
    for (const [k, entry] of this.done) {
      if (entry.until > now) break; // expiry order: the rest are still valid
      this.done.delete(k);
    }
    while (this.done.size >= DONE_MAX) this.done.delete(this.done.keys().next().value as string);
    this.done.delete(key);
    this.done.set(key, { until: now + DONE_TTL_MS, state });
    if (persist && !same) this.persistLater(accountId, { k: eventKey, o: state, t: now });
  }

  /** What is already decided about this reply: this process's memory first, then the connection's stored record (and what it holds is remembered here). */
  private async decided(accountId: string, eventKey: string): Promise<SettledState | undefined> {
    const known = this.settled(`${accountId}|${eventKey}`);
    if (known || !this.deps.settledEvents) return known;
    try {
      const stored = settledState(await this.deps.settledEvents(accountId), eventKey);
      if (stored) this.settle(accountId, eventKey, stored, false);
      return stored;
    } catch (e) {
      this.warn(`[LemlistEvents] reply ${logSafe(eventKey)}: the stored record of settled replies could not be read, handling it as new: ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
      return undefined;
    }
  }

  /** Entries waiting to be written, by connection, and the write in progress. Writes are batched and run in the background: they never delay or fail a delivery. */
  private readonly pending = new Map<string, Map<string, SettledEntry>>();
  private flushing: Promise<void> | null = null;

  private persistLater(accountId: string, entry: SettledEntry): void {
    if (!this.deps.persistSettled) return;
    const queue = this.pending.get(accountId) ?? new Map<string, SettledEntry>();
    queue.set(entry.k, entry);
    this.pending.set(accountId, queue);
    if (this.flushing) return;
    this.flushing = (async () => {
      await Promise.resolve(); // entries added in the same tick go out in one write
      try {
        while (this.pending.size > 0) {
          const [id, queued] = this.pending.entries().next().value as [string, Map<string, SettledEntry>];
          this.pending.delete(id);
          try {
            await this.deps.persistSettled!(id, [...queued.values()]);
          } catch (e) {
            this.warn(`[LemlistEvents] could not store ${queued.size} settled repl${queued.size === 1 ? "y" : "ies"} on the record of ${logSafe(id)}; they are remembered in this process only: ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
          }
        }
      } finally {
        this.flushing = null;
      }
    })();
  }

  /** Resolves when every queued write has finished (tests, and a clean shutdown). */
  async flushSettled(): Promise<void> {
    while (this.flushing) await this.flushing;
  }

  /** A reply that was dropped before it got here (the webhook's wording filter): remembered, so the poll reading the same activity does not count it. */
  rememberIgnored(accountId: string, eventKey: string): void {
    this.settle(accountId, eventKey, "ignored");
  }

  async handle(ctx: { accountId: string }, event: LemlistEvent): Promise<LemlistEventOutcome> {
    const out: LemlistEventOutcome = { matched: 0, changed: 0, duplicates: 0 };

    if (!(await this.deps.connectionKnown(ctx.accountId))) {
      this.deps.log(`[LemlistEvents] ignored=unknown_connection kind=${event.kind}`);
      return { ...out, ignored: "unknown_connection" };
    }

    if (event.kind === "reply") {
      if (!event.campaignId) {
        // A reply with no campaign (a colleague answering the thread, a thread Lemlist cannot place) cannot be tied to a push, and stops nothing.
        this.deps.log(`[LemlistEvents] reply ${logSafe(event.eventKey)} ignored=no_campaign`);
        return { ...out, ignored: "no_campaign" };
      }
      const prior = await this.decided(ctx.accountId, event.eventKey);
      if (prior === "ignored") {
        this.deps.log(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${event.campaignId}) ignored=previously_ignored`);
        return { ...out, ignored: "previously_ignored" };
      }
      if ((await this.guardReply(ctx.accountId, event, event.campaignId, out, prior)) === "ignore") return out;
    }

    const seen = new Set<string>();
    const aboutTheAddress = event.kind === "bounce" || event.kind === "unsubscribe";
    for (const lead of await this.deps.findLeadsByEmail(event.email)) {
      const id = `${lead?.listId}/${lead?.leadId}`;
      if (!lead?.listId || !lead?.leadId || seen.has(id)) continue;
      seen.add(id);
      // Ours when the lead carries a validly signed marker of this connection; for anything but an address fact on someone else's list, one
      // for this campaign (see the file header).
      const markers = lemlistMarkersFor(lead, ctx.accountId);
      if (markers.length === 0) continue;
      if (!aboutTheAddress && !markers.some(m => m.campaignId === event.campaignId) && !(await this.isOwnersList(ctx.accountId, lead.listId))) continue;
      out.matched++;
      const r = await this.apply(event, lead);
      out.changed += r.changed;
      out.duplicates += r.duplicate;
    }
    return out;
  }

  private async isOwnersList(accountId: string, listId: string): Promise<boolean> {
    const owner = this.deps.connectionOwner(accountId);
    return !!owner && (await this.deps.getList(listId))?.userId === owner;
  }

  /** The out-of-office cross-check, then the stop in the other campaigns. Records its findings in `out`. "ignore": the reply was an out-of-office. */
  private async guardReply(accountId: string, event: LemlistEvent, campaignId: string, out: LemlistEventOutcome, prior: SettledState | undefined): Promise<"go" | "ignore"> {
    if (prior === "done") return "go"; // stopped by an earlier delivery of this reply (here or on another instance): Lemlist is not asked again

    const guard = await this.deps.replyGuard(accountId);
    if (guard.status !== "ok") {
      out.keyUnavailable = true;
      this.error(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}): the connection's key is unavailable (${guard.reason}); the lead was NOT stopped in other campaigns and will be tried again`);
      return "go";
    }

    const replyAt = event.occurredAt ? Date.parse(event.occurredAt) : undefined;

    // A reply with no text of its own has not been read by the wording filter (a polled row has no subject and no text; a webhook delivery carries the contact
    // id but often no text): read it back from the contact's thread first, whichever way it arrived.
    if (!event.replyText) {
      const via = event.polled ? "polled" : "delivered";
      if (!event.contactId) {
        this.deps.log(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}): ${via}, no contact id, counted without reading the thread (path=no_contact_id)`);
      } else {
        try {
          const { verdict, raw } = verifyReplyAgainstInbox(await guard.api.inboxMessages(event.contactId), replyAt);
          if (raw) event.replyWords = replyForAlert(raw) ?? ""; // the delivery carried no words: the alert quotes what the thread holds
          if (verdict === "auto_reply") {
            this.deps.log(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}) ignored=lemlist_auto_reply (path=inbox_auto_reply)`);
            out.ignored = "lemlist_auto_reply";
            this.settle(accountId, event.eventKey, "ignored");
            return "ignore";
          }
          this.deps.log(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}): ${via}, ${verdict === "real" ? "read back from the thread, a person's reply (path=inbox_real)" : "no usable message in the thread, counted (path=inbox_unusable)"}`);
        } catch (e) {
          this.warn(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}): ${via}, the thread could not be read, counted (path=inbox_failed): ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
        }
      }
    }

    if (event.leadId && replyAt !== undefined) {
      try {
        if (outOfOfficeNear(await guard.api.outOfOfficeActivities(event.leadId, new Date(replyAt - OOO_WINDOW_MS), new Date(replyAt + OOO_WINDOW_MS)), replyAt)) {
          this.deps.log(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}) ignored=lemlist_out_of_office`);
          out.ignored = "lemlist_out_of_office";
          this.settle(accountId, event.eventKey, "ignored");
          return "ignore";
        }
      } catch (e) {
        this.warn(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}): could not check Lemlist for an out-of-office, stopping the lead anyway (a pause can be undone): ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
      }
    }

    try {
      const stop = await guard.api.stopOtherCampaigns(event.email, campaignId);
      out.stoppedElsewhere = stop.stopped.length;
      out.stopFailures = stop.failed.length;
      out.stopDetail = { placements: stop.placements, paused: stop.stopped.map(x => x.campaignId), unchanged: stop.unchanged, failed: stop.failed.map(x => x.campaignId), suspicious404: stop.suspicious404.map(x => x.campaignId) };
      for (const f of stop.failed) {
        if (f.status === 402 || f.status === 403) this.errorOnce(`${accountId}|${logSafe(f.campaignId)}|${f.status}`, `[LemlistEvents] stop-on-reply FAILED in campaign ${logSafe(f.campaignId)} with HTTP ${f.status}: Lemlist refuses to pause this lead (the plan or the key's permissions), so a retry cannot help; the same failure is not logged again`);
        else this.error(`[LemlistEvents] reply ${logSafe(event.eventKey)}: stop-on-reply FAILED in campaign ${logSafe(f.campaignId)}: ${logSafe(redactEmails(f.error), 300)}`);
      }
      if (stop.failed.length > 0) {
        // Not remembered as done: the next delivery or poll pass tries again.
      } else if (stop.placements === 0) {
        // Lemlist listed NO placement for this address, not even the campaign the reply came from: it is more likely that its index has not caught up with a
        // reply it only just logged than that the lead is in no campaign at all. Not remembered as done, so the poll finds it again within its lookback.
        this.warn(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}): Lemlist listed no campaign for this lead, so nothing was stopped; not marked as done, it will be tried again`);
      } else {
        this.settle(accountId, event.eventKey, "done");
      }
    } catch (e) {
      out.stopFailures = (out.stopFailures ?? 0) + 1;
      this.error(`[LemlistEvents] reply ${logSafe(event.eventKey)} (campaign ${campaignId}): stop-on-reply FAILED, the lead's other campaigns could not be read or paused: ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
    }
    return "go";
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
        const words = event.replyWords ?? replyForAlert(event.replyText);
        if (list) await this.deps.notify(list, added.lead, "email.received", words ? { ...data, replyText: words } : data, at);
      } catch (e) {
        this.deps.log(`[LemlistEvents] reply alert failed for list ${lead.listId}: ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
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
