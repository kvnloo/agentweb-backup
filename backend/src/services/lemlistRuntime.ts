import { outreachPauseCode } from "./outreachPause";
import { crmDb } from "./db";
import { canDestructiveCrmList } from "./crmAccessControl";
import { leadListAlertService } from "./leadListAlertService";
import { getJwtSecret } from "../config/jwt";
import { publicBaseUrl } from "./smartleadEventRegistration";
import { lemlistConnectionExists, ownerOfLemlistAccountId, readLemlistSettledEvents, reportLemlistFailure, resolveLemlist, writeLemlistSettledEvents } from "./lemlistConnection";
import { lemlistEnabled, lemlistPushEnabled } from "./lemlistFlags";
import { lemlistWebhookSecret } from "./lemlistWebhookToken";
import { logSafe } from "./lemlistLogSafe";
import { cronJobRegistry } from "../utils/cronJobRegistry";
import { ensureLemlistWebhooks, removeLemlistWebhooks, type HookApi } from "./lemlistEventRegistration";
import { LemlistPushService } from "./lemlistPush";
import { stoppedEmails } from "./outreachStop";
import { LemlistAccountService } from "./lemlistAccount";
import { LemlistEventService } from "./lemlistEventService";
import { pollLemlistAccount, type AccountPollResult } from "./lemlistEventPoll";
import { stopLeadInOtherCampaigns } from "./lemlistReplyStop";
import {
  addHook, addLeadToCampaign, deleteHook, getCampaignReplySettings, getCampaignSequences, getCampaignStats, getContactMessages, getLeadPlacements, getOutOfOfficeActivities,
  listActivities, listCampaigns, listHooks, listMailboxes, listTeamSenders, pauseLeadInCampaign, scrubLemlistSecrets, updateCampaignReplySettings,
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
    outreachStopped: stoppedEmails,
    writeMarker: async (listId, leadId, key, marker) => {
      await crmDb.setLeadFields(listId, leadId, { system: { [key]: marker } });
    },
    lemlist: {
      listCampaigns: apiKey => listCampaigns(apiKey, { maxRetries: 1 }),
      getReplySettings: (apiKey, id) => getCampaignReplySettings(apiKey, id, { maxRetries: 1 }),
      getSequences: (apiKey, id) => getCampaignSequences(apiKey, id, { maxRetries: 1 }),
      addLead: (apiKey, id, lead) => addLeadToCampaign(apiKey, id, lead, { maxRetries: 2 }),
    },
    secret: getJwtSecret(),
    enabled: () => lemlistPushEnabled(),
    outreachPaused: outreachPauseCode,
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
    pushEnabled: () => lemlistPushEnabled(),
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
    connectionOwner: ownerOfLemlistAccountId,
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
    connectionKnown: async accountId => {
      const owner = ownerOfLemlistAccountId(accountId);
      return owner ? lemlistConnectionExists(owner, accountId) : false;
    },
    settledEvents: async accountId => {
      const owner = ownerOfLemlistAccountId(accountId);
      return owner ? readLemlistSettledEvents(owner, accountId) : [];
    },
    // Tracked, so a shutdown waits for a write in progress; the service runs it in the background and logs a failure.
    persistSettled: (accountId, entries) => {
      const owner = ownerOfLemlistAccountId(accountId);
      return owner ? cronJobRegistry.track("LemlistSettledEvents", writeLemlistSettledEvents(owner, accountId, entries, Date.now())) : Promise.resolve();
    },
    replyGuard: async accountId => {
      const owner = ownerOfLemlistAccountId(accountId);
      if (!owner) return { status: "unavailable", reason: "not_connected" };
      const r = await resolveLemlist(owner, accountId);
      if (!r.ok) return { status: "unavailable", reason: r.reason };
      // A rejected key is probed and flagged by the connection layer, then the failure goes on to the caller.
      const flagged = async <T>(call: () => Promise<T>): Promise<T> => {
        try {
          return await call();
        } catch (error) {
          await reportLemlistFailure(r, error).catch(() => undefined);
          throw error;
        }
      };
      return {
        status: "ok",
        api: {
          inboxMessages: contactId => flagged(() => getContactMessages(r.apiKey, contactId, { maxRetries: 1 })),
          outOfOfficeActivities: (leadId, minDate, maxDate) => flagged(() => getOutOfOfficeActivities(r.apiKey, { leadId, minDate: minDate.toISOString(), maxDate: maxDate.toISOString() }, { maxRetries: 1 })),
          // Each Lemlist call is wrapped, not the whole stop: a refused pause is collected as a failure by stopLeadInOtherCampaigns and never reaches here.
          stopOtherCampaigns: (email, sourceCampaignId) => stopLeadInOtherCampaigns({
            placements: e => flagged(() => getLeadPlacements(r.apiKey, e, { maxRetries: 2 })),
            pause: (campaignId, leadId) => flagged(() => pauseLeadInCampaign(r.apiKey, leadId, campaignId, { maxRetries: 2 })),
          }, { email, sourceCampaignId }, line => console.warn(line)),
        },
      };
    },
    now: () => new Date(),
    log: line => console.log(line),
    logWarn: line => console.warn(line),
    logError: line => console.error(line),
  });
  return events;
}

/** Every Lemlist connection on record: the owner and the connection id. One scan of users with connected accounts, as the HubSpot lookup does. */
async function listLemlistConnections(): Promise<Array<{ ownerUserId: string; accountId: string }>> {
  const { userDb } = await import("./db");
  // There is no index on connected accounts by platform (connectedAccountsDb.ts says so, and the other crons that need one scan the users the same way), and
  // Smartlead's poll finds its work in its own run table, which has no Lemlist counterpart. So it is one scan an hour, and what it costs is logged.
  const startedAt = Date.now();
  const users = await userDb.scanWithFilter("attribute_exists(connected_accounts)", {});
  const out: Array<{ ownerUserId: string; accountId: string }> = [];
  for (const user of users as Array<Record<string, any>>) {
    if (!user || typeof user.userId !== "string" || !Array.isArray(user.connected_accounts)) continue;
    for (const a of user.connected_accounts) {
      if (a?.platform === "lemlist" && typeof a.account_id === "string") out.push({ ownerUserId: user.userId, accountId: a.account_id });
    }
  }
  console.log(`[LemlistPoll] connection scan: ${(users as unknown[]).length} users read in ${Date.now() - startedAt} ms, ${out.length} Lemlist connections`);
  return out;
}

/**
 * Before each connection is polled: put its webhooks right. Lemlist switches a webhook off for good when its address ever answered 404 or 410 (for
 * example during a deploy or while the integration flag was off), and nothing else would notice; the poll alone only catches the events one hour
 * late. A failure here (Lemlist down, a rejected key, no public address) is logged and never stops the poll or the cron.
 */
async function selfHealWebhooks(r: Extract<Awaited<ReturnType<typeof resolveLemlist>>, { ok: true }>): Promise<void> {
  try {
    const sync = await ensureLemlistWebhooks(realHookApi, { apiKey: r.apiKey, accountId: r.accountId, baseUrl: publicBaseUrl(), secret: lemlistWebhookSecret() });
    if (sync.created.length || sync.removed || sync.repaired) {
      console.log(`[LemlistPoll] webhooks of ${r.accountId} put right: created=${sync.created.length} repaired=${sync.repaired} removed=${sync.removed}`);
    }
  } catch (error) {
    await reportLemlistFailure(r, error).catch(() => undefined);
    console.error(`[LemlistPoll] could not check the webhooks of ${r.accountId}: ${scrubLemlistSecrets(error instanceof Error ? error.message : String(error), r.apiKey)}`);
  }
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
      if (!r.ok) {
        // Not polled this hour: nothing of this connection's is read (so no reply is stopped, no opt-out recorded) until its key works again.
        console.warn(`[LemlistPoll] skipped connection ${logSafe(c.accountId)}: its key cannot be used (${r.reason})`);
        continue;
      }
      await selfHealWebhooks(r);
      try {
        results.push(await pollLemlistAccount({
          listActivities: (type, minDate, offset, limit) => listActivities(r.apiKey, { type, minDate, offset, limit }, { maxRetries: 2 }),
          handle: event => getLemlistEventService().handle({ accountId: c.accountId }, event),
          log: line => console.log(line),
          error: line => console.error(line),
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

/** How long, in total, a disconnect waits for AgentWeb's webhooks to come off the customer's Lemlist team before it removes the stored connection anyway. */
export const DISCONNECT_CLEANUP_WAIT_MS = 10_000;

/**
 * Takes AgentWeb's webhooks off the customer's Lemlist team as part of removing a connection, and WAITS for it so that it normally finishes before the stored
 * record is deleted. One clock of DISCONNECT_CLEANUP_WAIT_MS covers EVERYTHING: reading the key (which probes Lemlist when the key was flagged as rejected)
 * and removing the webhooks. The key is read first, while the connection is still stored, and used for the whole cleanup. After the wait the caller removes
 * the record whatever happened: on a timeout the cleanup carries on in the background and a warning names the connection; a webhook that survives and fires
 * later reaches the receiver, which answers 200 and ignores events of a connection that no longer exists. Never throws. "skipped": nothing to remove (no
 * key, no public address, not the caller's own connection).
 */
export async function removeLemlistWebhooksBeforeDisconnect(userId: string, accountId: string, timeoutMs: number = DISCONNECT_CLEANUP_WAIT_MS): Promise<"done" | "timeout" | "skipped"> {
  const work = prepareLemlistWebhookCleanup(userId, accountId).then(async cleanup => {
    if (!cleanup) return "skipped" as const;
    await cleanup.run();
    return "done" as const;
  });
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<"timeout">(resolve => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
  try {
    const outcome = await Promise.race([work, waited]);
    if (outcome === "timeout") {
      console.warn(`[Lemlist] removing the webhooks of ${logSafe(accountId)} did not finish within ${Math.round(timeoutMs / 1000)}s; the connection is removed anyway and the cleanup carries on`);
      void cronJobRegistry.track("LemlistWebhookCleanup", work);
    }
    return outcome;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
