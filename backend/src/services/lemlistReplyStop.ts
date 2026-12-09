import type { EndLeadOutcome, LemlistLeadPlacement } from "./lemlistService";

/**
 * When a lead really replies in one Lemlist campaign, stop them in the customer's OTHER Lemlist campaigns, so the same person is not followed
 * up from a second campaign after answering the first. Pure: the Lemlist calls are injected.
 *
 * For each other campaign the address is a lead in (and still live in), the lead is ended ("Stop lead": its pending steps are dropped). A lead
 * Lemlist cannot end (not launched yet, or a plan below Email Pro) is unsubscribed from that campaign instead (it stays in the campaign, nothing
 * is deleted). The campaign the reply came from is left to the campaign's own "on reply" setting (see the campaign settings helper).
 *
 * Every step is idempotent (an ended lead answers already_ended), so a retried webhook, or the poll finding the same reply, changes nothing.
 */

export interface ReplyStopApi {
  placements(email: string): Promise<LemlistLeadPlacement[]>;
  end(campaignId: string, email: string): Promise<EndLeadOutcome>;
  unsubscribe(campaignId: string, leadId: string): Promise<"unsubscribed" | "not_found">;
}

/** Lead statuses with nothing left to stop. */
const FINISHED = new Set(["done", "ended", "unsubscribed", "notinterested", "interested", "emailsreplied", "replied", "bounced", "emailsbounced"]);

export interface ReplyStopOutcome {
  /** Campaigns the lead was stopped in by this call. */
  stopped: Array<{ campaignId: string; how: "ended" | "unsubscribed" }>;
  /** Campaigns where nothing was needed (already finished, already ended, gone). */
  unchanged: string[];
  /** Campaigns where the stop failed; the caller decides whether a retry is worth it. */
  failed: Array<{ campaignId: string; error: string }>;
}

export async function stopLeadInOtherCampaigns(api: ReplyStopApi, args: { email: string; sourceCampaignId: string }): Promise<ReplyStopOutcome> {
  const out: ReplyStopOutcome = { stopped: [], unchanged: [], failed: [] };
  const placements = await api.placements(args.email);
  const done = new Set<string>();
  for (const p of placements) {
    if (p.campaignId === args.sourceCampaignId || done.has(p.campaignId)) continue;
    done.add(p.campaignId);
    if (FINISHED.has(p.status.toLowerCase())) {
      out.unchanged.push(p.campaignId);
      continue;
    }
    try {
      const ended = await api.end(p.campaignId, args.email);
      if (ended === "ended") out.stopped.push({ campaignId: p.campaignId, how: "ended" });
      else if (ended === "already_ended" || ended === "not_found") out.unchanged.push(p.campaignId);
      else {
        // not_launched or plan_too_low: unsubscribe the lead from this campaign instead.
        const r = await api.unsubscribe(p.campaignId, p.leadId);
        if (r === "unsubscribed") out.stopped.push({ campaignId: p.campaignId, how: "unsubscribed" });
        else out.unchanged.push(p.campaignId);
      }
    } catch (e) {
      out.failed.push({ campaignId: p.campaignId, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}
