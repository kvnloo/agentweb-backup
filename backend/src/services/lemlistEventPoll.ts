import { LEMLIST_EVENT_TYPES, parseLemlistEvent } from "./lemlistEvents";
import type { LemlistEventOutcome } from "./lemlistEventService";
import type { LemlistEvent } from "./lemlistEvents";
import { logSafe, redactEmails } from "./lemlistLogSafe";

/**
 * The polling fallback behind the Lemlist webhooks: reads the team's recent activities (`GET /activities`) of every type we subscribe to and
 * hands each one to the same event handler the webhook uses. The activity id is the event key on both paths, so an event the webhook already
 * applied is a duplicate here, and a missed one (our endpoint was down, a webhook was disabled) still lands. Pure: everything is injected.
 *
 * The window overlaps the previous run (the caller passes `since`), so nothing is missed at the edges; the handler's dedupe makes that free.
 */

export interface PollDeps {
  listActivities(type: string, minDate: string, offset: number, limit: number): Promise<Record<string, unknown>[]>;
  handle(event: LemlistEvent): Promise<LemlistEventOutcome>;
  log(line: string): void;
  /** Failures (a read that failed, an event that could not be handled, a reply that could not be stopped); falls back to `log`. */
  error?(line: string): void;
}

export interface AccountPollResult {
  read: number;
  handled: number;
  changed: number;
  failed: number;
}

const PAGE = 100;
/** At most this many pages per type and run: a backlog larger than that is picked up by the next runs. */
const MAX_PAGES = 10;

export async function pollLemlistAccount(deps: PollDeps, args: { since: Date }): Promise<AccountPollResult> {
  const out: AccountPollResult = { read: 0, handled: 0, changed: 0, failed: 0 };
  const fail = (line: string): void => (deps.error ?? deps.log)(line);
  const minDate = args.since.toISOString();
  const seen = new Set<string>();
  for (const type of LEMLIST_EVENT_TYPES) {
    let pagesRead = 0;
    let lastPageFull = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      let rows: Record<string, unknown>[];
      try {
        rows = await deps.listActivities(type, minDate, page * PAGE, PAGE);
      } catch (e) {
        // A rejected key fails every type: hand it up so the caller can probe and flag the key.
        const status = (e as { status?: unknown } | null)?.status;
        if (status === 401 || status === 403) throw e;
        // One type Lemlist refuses (or a blip) must not cost the other types their pass; the next run reads the window again.
        out.failed++;
        fail(`[LemlistPoll] reading ${type} failed: ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
        break;
      }
      pagesRead++;
      lastPageFull = rows.length >= PAGE;
      out.read += rows.length;
      for (const row of rows) {
        const parsed = parseLemlistEvent(row, { polled: true });
        if (!parsed.ok || seen.has(parsed.event.eventKey)) continue;
        seen.add(parsed.event.eventKey);
        try {
          const r = await deps.handle(parsed.event);
          out.handled++;
          out.changed += r.changed;
          // The reply is recorded in the CRM, but the lead could not be stopped in the customer's other campaigns: counted, and the next run (the
          // window overlaps) tries the stop again. The event service has already logged which campaigns, at error level.
          if ((r.stopFailures ?? 0) > 0 || r.keyUnavailable) {
            out.failed++;
            fail(`[LemlistPoll] reply ${logSafe(parsed.event.eventKey)}: the lead was not stopped in all other campaigns (failed=${r.stopFailures ?? 0}${r.keyUnavailable ? ", key unavailable" : ""}); the next run tries again`);
          }
        } catch (e) {
          out.failed++;
          fail(`[LemlistPoll] event ${logSafe(parsed.event.eventKey)} failed: ${logSafe(redactEmails(e instanceof Error ? e.message : String(e)), 300)}`);
        }
      }
      if (!lastPageFull) break;
    }
    // Every one of the MAX_PAGES pages was full: there may be more activities in the window than were read. Said out loud, because the next run reads
    // the same window (so an unread reply is retried), but a backlog bigger than the cap would otherwise be dropped without a trace.
    if (pagesRead === MAX_PAGES && lastPageFull) deps.log(`[LemlistPoll] ${type}: read the maximum ${MAX_PAGES * PAGE} activities (${MAX_PAGES} pages) in the window; older ones in it were not read this run`);
  }
  return out;
}
