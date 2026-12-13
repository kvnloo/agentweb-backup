import { connectionOf, fail, lemlistFailure, resolveOrFail, type Fail, type LemlistFailureVerdict, type Resolved, type ResolvedLemlist } from "./lemlistResult";
import type { EnsureHooksResult } from "./lemlistEventRegistration";
import { LemlistApiError } from "./lemlistService";
import { isLooseningReplyChange, LEMLIST_LOOSENING_BLOCKED_MESSAGE } from "./lemlistFlags";
import type {
  LemlistCampaignStats, LemlistCampaignSummary, LemlistMailbox, LemlistReplySettings, LemlistSequenceStep, LemlistTeamSender, ReplyProgress,
} from "./lemlistService";

/**
 * Reading a customer's Lemlist account (campaigns' sequences and numbers, mailboxes), the campaign reply-settings helper, and the webhook sync.
 * Every method resolves the user's own (or a shared) connection and returns either data or a Fail written for the user. All Lemlist calls are
 * injected, so this is tested without the network.
 */
export interface LemlistAccountDeps {
  resolveKey(userId: string, accountId?: string): Promise<ResolvedLemlist>;
  reportFailure(resolved: Resolved, error: unknown): Promise<LemlistFailureVerdict>;
  lemlist: {
    listCampaigns(apiKey: string): Promise<LemlistCampaignSummary[]>;
    getSequences(apiKey: string, campaignId: string): Promise<LemlistSequenceStep[]>;
    getStats(apiKey: string, campaignId: string, range: { startDate: string; endDate: string }): Promise<LemlistCampaignStats>;
    listMailboxes(apiKey: string, campaignId?: string): Promise<LemlistMailbox[]>;
    listTeamSenders(apiKey: string): Promise<LemlistTeamSender[]>;
    getReplySettings(apiKey: string, campaignId: string): Promise<LemlistReplySettings>;
    updateReplySettings(apiKey: string, campaignId: string, change: { campaignProgress?: ReplyProgress; disableOutOfOffice?: boolean }): Promise<LemlistReplySettings>;
  };
  syncWebhooks(resolved: Resolved): Promise<EnsureHooksResult>;
  /** The push kill switch (LEMLIST_PUSH_ENABLED): a change that loosens reply handling needs it, a protective one does not. */
  pushEnabled(): boolean;
  now(): Date;
}

type Connection = ReturnType<typeof connectionOf>;
const STATS_EPOCH = "2015-01-01T00:00:00.000Z";
const MESSAGE_PREVIEW = 600;

/** A step's message as plain text, cut short: enough for a model or a person to see what the step says. */
function preview(message: string | undefined): string | undefined {
  if (!message) return undefined;
  const plain = message.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n").replace(/<[^>]{0,2000}>/g, " ").replace(/&nbsp;/g, " ").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();
  return plain.length > MESSAGE_PREVIEW ? `${plain.slice(0, MESSAGE_PREVIEW - 1)}…` : plain;
}

export class LemlistAccountService {
  constructor(private readonly deps: LemlistAccountDeps) {}

  /** Runs `fn` with the user's key; any Lemlist failure becomes a Fail (and a dead key is flagged). */
  private async withKey<T>(userId: string, accountId: string | undefined, what: string, fn: (r: Resolved) => Promise<T>): Promise<({ ok: true; connection: Connection } & T) | Fail> {
    const resolved = await resolveOrFail(this.deps.resolveKey, userId, accountId);
    if (!("apiKey" in resolved)) return resolved;
    try {
      const data = await fn(resolved);
      return { ok: true, connection: connectionOf(userId, resolved), ...data };
    } catch (error) {
      return lemlistFailure(this.deps.reportFailure, resolved, error, what);
    }
  }

  private async findCampaign(apiKey: string, campaignId: string): Promise<LemlistCampaignSummary | null> {
    return (await this.deps.lemlist.listCampaigns(apiKey)).find(c => c.id === campaignId) ?? null;
  }

  sequences(userId: string, campaignId: string, accountId?: string) {
    return this.withKey(userId, accountId, "the campaign's sequence", async r => {
      const steps = await this.deps.lemlist.getSequences(r.apiKey, campaignId);
      return { campaignId, steps: steps.map(s => ({ index: s.index, type: s.type, delayDays: s.delayDays, ...(s.subject ? { subject: s.subject } : {}), ...(preview(s.message) ? { messagePreview: preview(s.message) } : {}) })) };
    });
  }

  /** The team's email mailboxes (with Lemlist's health codes) and who sends which campaign. */
  mailboxes(userId: string, opts: { campaignId?: string; accountId?: string } = {}) {
    return this.withKey(userId, opts.accountId, "your senders", async r => ({
      mailboxes: await this.deps.lemlist.listMailboxes(r.apiKey, opts.campaignId),
      teamSenders: await this.deps.lemlist.listTeamSenders(r.apiKey),
    }));
  }

  /** A campaign's numbers since it was created. */
  stats(userId: string, campaignId: string, accountId?: string) {
    return this.withKey(userId, accountId, "the campaign's numbers", async r => {
      const campaign = await this.findCampaign(r.apiKey, campaignId);
      if (!campaign) throw new LemlistApiError("campaign not found", 404);
      const range = { startDate: campaign.createdAt ?? STATS_EPOCH, endDate: this.deps.now().toISOString() };
      return { campaign: { id: campaign.id, name: campaign.name, status: campaign.status }, period: range, stats: await this.deps.lemlist.getStats(r.apiKey, campaignId, range) };
    });
  }

  replySettings(userId: string, campaignId: string, accountId?: string) {
    return this.withKey(userId, accountId, "the campaign's settings", async r => ({ campaignId, settings: await this.deps.lemlist.getReplySettings(r.apiKey, campaignId) }));
  }

  /** Changes only `onReplied.campaignProgress` and/or `onReplied.disableOutOfOffice`. The caller is responsible for the user's approval. */
  async updateReplySettings(userId: string, campaignId: string, change: { campaignProgress?: ReplyProgress; disableOutOfOffice?: boolean }, accountId?: string) {
    if (change.campaignProgress === undefined && change.disableOutOfOffice === undefined) return fail(400, "invalid_request", "Say what to change: campaignProgress and/or disableOutOfOffice.");
    if (change.campaignProgress !== undefined && !["continue", "pause", "stop"].includes(change.campaignProgress)) return fail(400, "invalid_request", "campaignProgress must be continue, pause or stop.");
    if (change.disableOutOfOffice !== undefined && typeof change.disableOutOfOffice !== "boolean") return fail(400, "invalid_request", "disableOutOfOffice must be true or false.");
    // Protective changes (stop, pause, detection on) only ever reduce email and are never blocked by the push kill switch; loosening ones (continue, detection off) need it.
    if (isLooseningReplyChange(change) && !this.deps.pushEnabled()) return fail(503, "push_disabled", LEMLIST_LOOSENING_BLOCKED_MESSAGE);
    return this.withKey(userId, accountId, "the campaign's settings", async r => ({ campaignId, settings: await this.deps.lemlist.updateReplySettings(r.apiKey, campaignId, change) }));
  }

  /** The campaign's name and current reply settings, for an approval card. */
  campaignForSettings(userId: string, campaignId: string, accountId?: string) {
    return this.withKey(userId, accountId, "the campaign", async r => {
      const campaign = await this.findCampaign(r.apiKey, campaignId);
      if (!campaign) throw new LemlistApiError("campaign not found", 404);
      return { campaign: { id: campaign.id, name: campaign.name, status: campaign.status }, settings: await this.deps.lemlist.getReplySettings(r.apiKey, campaignId), accountId: r.accountId };
    });
  }

  /** Registers (or repairs) AgentWeb's event webhooks on the team. */
  syncWebhooks(userId: string, accountId?: string) {
    return this.withKey(userId, accountId, "your webhooks", async r => ({ webhooks: await this.deps.syncWebhooks(r) }));
  }
}
