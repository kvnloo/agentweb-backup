import { LEMLIST_EVENT_TYPES, parseLemlistEvent } from "./lemlistEvents";
import type { LemlistEventOutcome } from "./lemlistEventService";
import type { LemlistEvent } from "./lemlistEvents";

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
  const minDate = args.since.toISOString();
  const seen = new Set<string>();
  for (const type of LEMLIST_EVENT_TYPES) {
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
        deps.log(`[LemlistPoll] reading ${type} failed: ${e instanceof Error ? e.message : String(e)}`);
        break;
      }
      out.read += rows.length;
      for (const row of rows) {
        const parsed = parseLemlistEvent(row, { polled: true });
        if (!parsed.ok || seen.has(parsed.event.eventKey)) continue;
        seen.add(parsed.event.eventKey);
        try {
          const r = await deps.handle(parsed.event);
          out.handled++;
          out.changed += r.changed;
        } catch (e) {
          out.failed++;
          deps.log(`[LemlistPoll] event ${parsed.event.eventKey} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (rows.length < PAGE) break;
    }
  }
  return out;
}
