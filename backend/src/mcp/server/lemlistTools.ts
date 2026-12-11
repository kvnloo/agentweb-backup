/**
 * Lemlist tools for outside agents over MCP, on the user's OWN Lemlist connection. Same names and checks as Emma's tools (emma/lemlistTools.ts,
 * helpers in services/lemlistToolShared.ts), over the same REST routes the portal uses (routes/lemlist.ts), so the per-user rate limits and the
 * feature flag apply unchanged.
 *
 * Read only (`lemlist:read`): campaigns, a campaign's sequence, numbers and reply settings, the team's mailboxes, and a push preview. An agent
 * may NOT add contacts or change a campaign: those change what the customer's Lemlist sends, so a person approves them (in Emma's chat, on a
 * product-built card); the routes refuse self-calls for them too, and the preview never returns the signed token.
 *
 * Only `aw_` keys that explicitly hold the scope may call these (`apiKeyOnly`).
 */
import { mcpToolRegistry } from './registry';
import { mcpFetch } from './httpClient';
import { ctx, jsonResult } from './toolHelpers';
import { API_KEY_SCOPE_LEMLIST_READ } from './apiKeyScopes';
import { withConnectionChoices } from './smartleadTools';
import { lemlistCampaignArg, lemlistPreviewSummary, lemlistPushArgs, onlyKeys, optionalAccountId } from '../../services/lemlistToolShared';
import { redactEmails } from '../../services/lemlistLogSafe';

const BASE = '/api/lemlist';

/** The tools an outside agent never gets: each changes what the customer's Lemlist sends. */
export const LEMLIST_TOOLS_NOT_ON_MCP = ['start_lemlist_push', 'update_lemlist_campaign_reply_settings'] as const;

const ACCOUNT_ID = { type: 'string', description: "Which Lemlist connection to use, only when more than one is available (the error lists them); by default the user's own, else the one a teammate shared." };
const CAMPAIGN_ID = { type: 'string', description: "The id of one of the user's Lemlist campaigns, such as cam_AbC123 (from list_lemlist_campaigns)." };

function register(p: { name: string; description: string; inputSchema: Record<string, unknown>; run: (args: unknown, context: any) => Promise<unknown> }) {
  mcpToolRegistry.register({
    name: p.name,
    readOnly: true,
    requiredScope: API_KEY_SCOPE_LEMLIST_READ,
    apiKeyOnly: true,
    requiresUserAccount: true,
    definition: { name: p.name, description: p.description, inputSchema: p.inputSchema },
    execute: async (args: any, context: any) => {
      const audit = (outcome: 'ok' | 'error', error?: string) =>
        console.info(JSON.stringify({ event: 'mcp_lemlist', tool: p.name, userId: context?.userId, apiKeyId: context?.apiKeyId, external: context?.externalMcp === true, outcome, ...(error ? { error } : {}) }));
      try {
        // Several connections: the route lists them in `details`; name them so the agent can pass accountId.
        const result = await p.run(args, context).catch((err: any) => { throw withConnectionChoices(err); });
        audit('ok');
        return jsonResult(result);
      } catch (err: any) {
        audit('error', redactEmails(String(err?.message ?? err)).slice(0, 300));
        throw err;
      }
    },
  });
}

const accountQuery = (accountId: string | undefined) => (accountId ? { queryParams: { accountId } } : {});

register({
  name: 'list_lemlist_campaigns',
  description: "List the campaigns in the user's own connected Lemlist account, with their status and whether contacts can be added. Read only. Lemlist does the sending; AgentWeb never sends these emails.",
  inputSchema: { type: 'object', properties: { accountId: ACCOUNT_ID }, additionalProperties: false },
  run: async (args, context) => {
    const a = onlyKeys(args, ['accountId']);
    const data = await mcpFetch({ method: 'GET', path: `${BASE}/campaigns`, context: ctx(context), ...accountQuery(optionalAccountId(a.accountId)) });
    return { lemlistAccount: data?.connection, campaigns: data?.campaigns ?? [] };
  },
});

register({
  name: 'get_lemlist_campaign_sequence',
  description: "The steps of one of the user's Lemlist campaigns: type, delay, subject and the start of each message. Read only.",
  inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, required: ['campaignId'], additionalProperties: false },
  run: async (args, context) => {
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const data = await mcpFetch({ method: 'GET', path: `${BASE}/campaigns/${lemlistCampaignArg(a.campaignId)}/sequences`, context: ctx(context), ...accountQuery(optionalAccountId(a.accountId)) });
    return { lemlistAccount: data?.connection, campaignId: data?.campaignId, steps: data?.steps ?? [] };
  },
});

register({
  name: 'list_lemlist_senders',
  description: "The email mailboxes the user's Lemlist team sends from (with Lemlist's health issues) and which team member sends which campaign. Give campaignId to see that campaign's sender pool. Read only.",
  inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, additionalProperties: false },
  run: async (args, context) => {
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const accountId = optionalAccountId(a.accountId);
    const queryParams: Record<string, string> = { ...(accountId ? { accountId } : {}), ...(a.campaignId !== undefined ? { campaignId: lemlistCampaignArg(a.campaignId) } : {}) };
    const data = await mcpFetch({ method: 'GET', path: `${BASE}/senders`, context: ctx(context), ...(Object.keys(queryParams).length ? { queryParams } : {}) });
    return { lemlistAccount: data?.connection, mailboxes: data?.mailboxes ?? [], teamSenders: data?.teamSenders ?? [] };
  },
});

register({
  name: 'get_lemlist_campaign_stats',
  description: "How one of the user's Lemlist campaigns is doing since it was created, as Lemlist counts it (leads, sent, delivered, opened, clicked, replied, bounced, unsubscribed, interested, meetings). Read only; counts can lag a few minutes.",
  inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, required: ['campaignId'], additionalProperties: false },
  run: async (args, context) => {
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const data = await mcpFetch({ method: 'GET', path: `${BASE}/campaigns/${lemlistCampaignArg(a.campaignId)}/stats`, context: ctx(context), ...accountQuery(optionalAccountId(a.accountId)) });
    return { lemlistAccount: data?.connection, campaign: data?.campaign, period: data?.period, stats: data?.stats };
  },
});

register({
  name: 'get_lemlist_campaign_reply_settings',
  description: "How one of the user's Lemlist campaigns handles replies (continue, pause or stop the contact), whether out-of-office detection is on, and whether the emails carry an unsubscribe link. Read only.",
  inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, required: ['campaignId'], additionalProperties: false },
  run: async (args, context) => {
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const data = await mcpFetch({ method: 'GET', path: `${BASE}/campaigns/${lemlistCampaignArg(a.campaignId)}/settings`, context: ctx(context), ...accountQuery(optionalAccountId(a.accountId)) });
    return { lemlistAccount: data?.connection, campaignId: data?.campaignId, settings: data?.settings };
  },
});

register({
  name: 'preview_lemlist_push',
  description: "Check what adding a CRM list's contacts to one of the user's Lemlist campaigns would do, without changing anything: how many can be added, why others are skipped, and the campaign's warnings. Read only. Adding the contacts is done by the account owner (in Emma's chat), not over MCP.",
  inputSchema: {
    type: 'object',
    properties: {
      listId: { type: 'string', description: 'The CRM list (from list_lead_lists).' },
      campaignId: CAMPAIGN_ID,
      accountId: ACCOUNT_ID,
      includeUnverified: { type: 'boolean' },
      cohort: { type: 'number' },
    },
    required: ['listId', 'campaignId'],
    additionalProperties: false,
  },
  run: async (args, context) => {
    const p = lemlistPushArgs(args);
    const data = await mcpFetch({ method: 'POST', path: `${BASE}/push/preview`, context: ctx(context), body: { ...p } });
    return { preview: lemlistPreviewSummary(data?.preview ?? {}) };
  },
});
