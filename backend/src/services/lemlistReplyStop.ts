import type { LemlistLeadPlacement, PauseLeadOutcome } from "./lemlistService";
import { logSafe } from "./lemlistLogSafe";

/**
 * When a lead really replies in one Lemlist campaign, stop them in the customer's OTHER Lemlist campaigns, so the same person is not followed
 * up from a second campaign after answering the first. Pure: the Lemlist calls are injected.
 *
 * Each other campaign the address is a lead in, and is still live in, gets a PAUSE of that placement: the lead's pending steps stop and nothing is
 * deleted, so a person who was paused by mistake (an out-of-office the filters did not recognise) can be resumed in Lemlist with one click, which
 * an "end" could never be (it cannot be undone and deletes the lead's opportunities). A placement that has not launched yet (review, scanning)
 * is sending nothing, so it is left alone. The campaign the reply came from is left to the campaign's own "on reply" setting.
 *
 * Every step is idempotent: a paused lead is "finished" for the next pass, so a retried webhook, or the poll finding the same reply, changes nothing.
 * A pause Lemlist refuses is a FAILURE (the lead is still being emailed), reported to the caller, never swallowed.
 */

export interface ReplyStopApi {
  placements(email: string): Promise<LemlistLeadPlacement[]>;
  pause(campaignId: string, leadId: string): Promise<PauseLeadOutcome>;
}

/** Placement statuses with nothing left to stop (the last one: already stopped by an earlier pass). Compared in lower case. */
const FINISHED = new Set(["done", "ended", "unsubscribed", "notinterested", "interested", "emailsreplied", "replied", "bounced", "emailsbounced", "paused"]);
/** Placements that have not launched: nothing is being sent to them. */
const NOT_LAUNCHED = new Set(["review", "scanning"]);

export interface ReplyStopOutcome {
  /** How many placements of the lead Lemlist listed (the source campaign's included). */
  placements: number;
  /** Campaigns the lead was paused in by this call. */
  stopped: Array<{ campaignId: string; how: "paused" }>;
  /** Campaigns where nothing was needed (already finished or paused, not launched, gone). */
  unchanged: string[];
  /** Campaigns where the pause failed; the caller reports it and the stop is retried. */
  failed: Array<{ campaignId: string; error: string; status?: number }>;
  /**
   * Placements Lemlist LISTED a moment ago and then answered 404 for when asked to pause them. Counted as unchanged (nothing is known to be sending),
   * but it should not happen: it may mean the wrong id is being sent, so it is reported here and logged as a warning.
   */
  suspicious404: Array<{ campaignId: string; leadId: string }>;
}

export async function stopLeadInOtherCampaigns(api: ReplyStopApi, args: { email: string; sourceCampaignId: string }, warn?: (line: string) => void): Promise<ReplyStopOutcome> {
  const out: ReplyStopOutcome = { placements: 0, stopped: [], unchanged: [], failed: [], suspicious404: [] };
  const placements = await api.placements(args.email);
  out.placements = placements.length;
  const done = new Set<string>();
  for (const p of placements) {
    if (p.campaignId === args.sourceCampaignId || done.has(p.campaignId)) continue;
    done.add(p.campaignId);
    const status = p.status.toLowerCase();
    if (FINISHED.has(status) || NOT_LAUNCHED.has(status)) {
      out.unchanged.push(p.campaignId);
      continue;
    }
    try {
      const paused = await api.pause(p.campaignId, p.leadId);
      if (paused === "paused") out.stopped.push({ campaignId: p.campaignId, how: "paused" });
      else {
        out.unchanged.push(p.campaignId); // not_found (the lead is gone) or not_launched: nothing is being sent
        if (paused === "not_found") {
          out.suspicious404.push({ campaignId: p.campaignId, leadId: p.leadId });
          warn?.(`[LemlistReplyStop] pause answered 404 for a placement Lemlist had just listed (campaign ${logSafe(p.campaignId)}, lead ${logSafe(p.leadId)}); counted as unchanged, check the lead id used`);
        }
      }
    } catch (e) {
      const status = (e as { status?: unknown } | null)?.status;
      out.failed.push({ campaignId: p.campaignId, error: e instanceof Error ? e.message : String(e), ...(typeof status === "number" ? { status } : {}) });
    }
  }
  return out;
}
