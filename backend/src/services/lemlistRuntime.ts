import { crmDb } from "./db";
import { canDestructiveCrmList } from "./crmAccessControl";
import { leadListAlertService } from "./leadListAlertService";
import { getJwtSecret } from "../config/jwt";
import { publicBaseUrl } from "./smartleadEventRegistration";
import { ownerOfLemlistAccountId, reportLemlistFailure, resolveLemlist } from "./lemlistConnection";
import { lemlistEnabled, lemlistPushEnabled } from "./lemlistFlags";
import { lemlistWebhookSecret } from "./lemlistWebhookToken";
import { ensureLemlistWebhooks, removeLemlistWebhooks, type HookApi } from "./lemlistEventRegistration";
import { LemlistPushService } from "./lemlistPush";
import { LemlistAccountService } from "./lemlistAccount";
import { LemlistEventService } from "./lemlistEventService";
import { pollLemlistAccount, type AccountPollResult } from "./lemlistEventPoll";
import { stopLeadInOtherCampaigns } from "./lemlistReplyStop";
import {
  addHook, addLeadToCampaign, deleteHook, endLeadInCampaign, getCampaignReplySettings, getCampaignSequences, getCampaignStats, getLeadPlacements,
  listActivities, listCampaigns, listHooks, listMailboxes, listTeamSenders, scrubLemlistSecrets, unsubscribeLeadFromCampaign, updateCampaignReplySettings,
} from "./lemlistService";

/**
 * The real dependencies of the Lemlist integration, built once per process. Kept apart from the services so they are tested without the
 * database layer or the network.
 */

export const realHookApi: HookApi = {
  list: apiKey => listHooks(apiKey, { maxRetries: 1 }),
  add: (apiKey, input) => addHook(apiKey, input, { maxRetries: 1 }),
  del: (apiKey, hookId) => deleteHook(apiKey, hookId, { maxRetries: 1 }),
};

const LEADS_PAGE = 500;

let push: LemlistPushService | null = null;
export function getLemlistPushService(): LemlistPushService {
  if (push) return push;
  push = new LemlistPushService({
    getList: async listId => ((await crmDb.getLeadListById(listId)) as Record<string, any> | null) ?? null,
    canEdit: (userId, list) => canDestructiveCrmList(userId, list),
    resolveKey: resolveLemlist,
    reportFailure: reportLemlistFailure,
    readLeads: async (listId, max) => {
      const out: Record<string, any>[] = [];
      let after: { listId: string; leadId: string } | undefined;
      while (out.length < max) {
        const page = await crmDb.getLeadsByListId(listId, Math.min(LEADS_PAGE, max - out.length), after);
        const items = page.items as Record<string, any>[];
        out.push(...items);
        const last = items[items.length - 1];
        if (!page.hasMore || !last?.leadId) break;
        after = { listId, leadId: last.leadId };
      }
      return out;
    },
    readLeadConsistent: async (listId, leadId) => ((await crmDb.getLeadById(listId, leadId, { consistentRead: true })) as Record<string, any> | null) ?? null,
    writeMarker: async (listId, leadId, key, marker) => {
      await crmDb.setLeadFields(listId, leadId, { system: { [key]: marker } });
    },
    lemlist: {
      listCampaigns: apiKey => listCampaigns(apiKey, { maxRetries: 1 }),
      getReplySettings: (apiKey, id) => getCampaignReplySettings(apiKey, id, { maxRetries: 1 }),
      addLead: (apiKey, id, lead) => addLeadToCampaign(apiKey, id, lead, { maxRetries: 2 }),
    },
    secret: getJwtSecret(),
    enabled: () => lemlistPushEnabled(),
    now: () => new Date(),
  });
  return push;
}

let account: LemlistAccountService | null = null;
export function getLemlistAccountService(): LemlistAccountService {
  if (account) return account;
  account = new LemlistAccountService({
    resolveKey: resolveLemlist,
    reportFailure: reportLemlistFailure,
    lemlist: {
      listCampaigns: apiKey => listCampaigns(apiKey, { maxRetries: 1 }),
      getSequences: (apiKey, id) => getCampaignSequences(apiKey, id, { maxRetries: 1 }),
      getStats: (apiKey, id, range) => getCampaignStats(apiKey, id, range, { maxRetries: 1 }),
      listMailboxes: (apiKey, campaignId) => listMailboxes(apiKey, { campaignId, maxRetries: 1 }),
      listTeamSenders: apiKey => listTeamSenders(apiKey, { maxRetries: 1 }),
      getReplySettings: (apiKey, id) => getCampaignReplySettings(apiKey, id, { maxRetries: 1 }),
      updateReplySettings: (apiKey, id, change) => updateCampaignReplySettings(apiKey, id, change, { maxRetries: 1 }),
    },
    syncWebhooks: r => ensureLemlistWebhooks(realHookApi, { apiKey: r.apiKey, accountId: r.accountId, baseUrl: publicBaseUrl(), secret: lemlistWebhookSecret() }),
    now: () => new Date(),
  });
  return account;
}

/** The key of a connection named in a webhook URL: the owner's own connection, looked up fresh. Null when it is gone or unusable. */
async function keyForAccount(accountId: string): Promise<string | null> {
  const owner = ownerOfLemlistAccountId(accountId);
  if (!owner) return null;
  const r = await resolveLemlist(owner, accountId);
  return r.ok ? r.apiKey : null;
}

let events: LemlistEventService | null = null;
export function getLemlistEventService(): LemlistEventService {
  if (events) return events;
  events = new LemlistEventService({
    findLeadsByEmail: async email => (await crmDb.findAllLeadsByEmail(email)) as Record<string, any>[],
    getList: async listId => ((await crmDb.getLeadListById(listId)) as Record<string, any> | null) ?? null,
    readLeadConsistent: async (listId, leadId) => ((await crmDb.getLeadById(listId, leadId, { consistentRead: true })) as Record<string, any> | null) ?? null,
    addEngagement: async (listId, leadId, engagement, opts) => {
      await crmDb.addLeadEngagement(listId, leadId, engagement, opts);
    },
    setContactStatus: async (listId, leadId, fields) => {
      await crmDb.updateLead(listId, leadId, fields as any);
    },
    notify: async (list, lead, eventType, eventData, createdAt) => {
      await leadListAlertService.notifyLeadListOwnerIfConfigured(list, lead, eventType, eventData, createdAt);
    },
    stopOtherCampaigns: async (accountId, email, sourceCampaignId) => {
      const apiKey = await keyForAccount(accountId);
      if (!apiKey) return null;
      return stopLeadInOtherCampaigns({
        placements: e => getLeadPlacements(apiKey, e, { maxRetries: 2 }),
        end: (campaignId, e) => endLeadInCampaign(apiKey, campaignId, e, { maxRetries: 2 }),
        unsubscribe: (campaignId, leadId) => unsubscribeLeadFromCampaign(apiKey, campaignId, leadId, { maxRetries: 2 }),
      }, { email, sourceCampaignId });
    },
    now: () => new Date(),
    log: line => console.log(line),
  });
  return events;
}

/** Every Lemlist connection on record: the owner and the connection id. One scan of users with connected accounts, as the HubSpot lookup does. */
async function listLemlistConnections(): Promise<Array<{ ownerUserId: string; accountId: string }>> {
  const { userDb } = await import("./db");
  const users = await userDb.scanWithFilter("attribute_exists(connected_accounts)", {});
  const out: Array<{ ownerUserId: string; accountId: string }> = [];
  for (const user of users as Array<Record<string, any>>) {
    if (!user || typeof user.userId !== "string" || !Array.isArray(user.connected_accounts)) continue;
    for (const a of user.connected_accounts) {
      if (a?.platform === "lemlist" && typeof a.account_id === "string") out.push({ ownerUserId: user.userId, accountId: a.account_id });
    }
  }
  return out;
}

/** How far back each poll reads: two hours for an hourly job, so a slow or skipped run loses nothing. */
export const POLL_LOOKBACK_MS = 2 * 60 * 60 * 1000;

/**
 * The hourly poll behind the webhooks. Runs only while the integration is on, but NOT behind the push kill switch: opt-outs and the stop on
 * reply only ever reduce email. One connection failing does not stop the others. Never throws.
 */
export async function pollLemlistEvents(): Promise<{ connections: number; results: AccountPollResult[] } | null> {
  if (!lemlistEnabled()) return null;
  try {
    const connections = await listLemlistConnections();
    const results: AccountPollResult[] = [];
    const since = new Date(Date.now() - POLL_LOOKBACK_MS);
    for (const c of connections) {
      const r = await resolveLemlist(c.ownerUserId, c.accountId);
      if (!r.ok) continue;
      try {
        results.push(await pollLemlistAccount({
          listActivities: (type, minDate, offset, limit) => listActivities(r.apiKey, { type, minDate, offset, limit }, { maxRetries: 2 }),
          handle: event => getLemlistEventService().handle({ accountId: c.accountId }, event),
          log: line => console.log(line),
        }, { since }));
      } catch (error) {
        await reportLemlistFailure(r, error).catch(() => undefined);
        console.error(`[LemlistPoll] connection ${c.accountId} failed: ${scrubLemlistSecrets(error instanceof Error ? error.message : String(error), r.apiKey)}`);
      }
    }
    return { connections: connections.length, results };
  } catch (error) {
    console.error(`[LemlistPoll] poll error: ${scrubLemlistSecrets(error instanceof Error ? error.message : String(error))}`);
    return null;
  }
}

/**
 * Before a Lemlist connection is removed: read its key while it is still stored, and return the cleanup that takes AgentWeb's webhooks off the
 * team. Best effort; never throws.
 */
export async function prepareLemlistWebhookCleanup(userId: string, accountId: string): Promise<{ run(): Promise<void> } | null> {
  try {
    const r = await resolveLemlist(userId, accountId);
    const baseUrl = publicBaseUrl();
    if (!r.ok || !baseUrl || r.ownerUserId !== userId) return null;
    return {
      run: async () => {
        try {
          await removeLemlistWebhooks(realHookApi, { apiKey: r.apiKey, accountId, baseUrl });
        } catch (error) {
          console.warn(`[Lemlist] could not remove webhooks for ${accountId}: ${scrubLemlistSecrets(error instanceof Error ? error.message : String(error), r.apiKey)}`);
        }
      },
    };
  } catch {
    return null;
  }
}
