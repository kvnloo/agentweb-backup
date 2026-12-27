import { emmaToolRegistry } from './registry';
import type { ToolContext } from './orgCaller';
import { getLemlistAccountService, getLemlistPushService } from '../services/lemlistRuntime';
import * as gate from '../services/lemlistApprovalGate';
import { isLooseningReplyChange, LEMLIST_DISABLED_MESSAGE, LEMLIST_LOOSENING_BLOCKED_MESSAGE, lemlistEnabled, lemlistPushEnabled } from '../services/lemlistFlags';
import {
  LAUNCH_NOTES, lemlistCampaignArg, lemlistPreviewSummary, lemlistPushArgs, onlyKeys, optionalAccountId, replySettingsChangeArg, unwrapLemlist,
} from '../services/lemlistToolShared';

/**
 * Emma's Lemlist tools, over the SAME services as the REST routes, with the same safeguards as the Smartlead tools (emma/smartleadPushTools.ts):
 *
 *  - Reads (campaigns, sequences, mailboxes, numbers, reply settings, a push preview) change nothing.
 *  - Starting a push and changing a campaign's reply handling run only after the person in the chat clicked "approve" on a card worded by the
 *    product from live values (lemlistApprovalGate.ts). The model never sees the signed preview token; the tool previews itself on both calls,
 *    and the approval is bound to exactly what the card showed. Unattended, scheduled and delegated runs are refused.
 *  - Everything refuses while LEMLIST_INTEGRATION_ENABLED is off; a push also needs the kill switch LEMLIST_PUSH_ENABLED.
 */

function userIdOf(context: ToolContext): string {
  const id = context?.userId || context?.agentUserId;
  if (typeof id !== 'string' || !id.trim()) throw new Error('Authentication required');
  return id;
}

function ensureEnabled(): void {
  if (!lemlistEnabled()) throw new Error(LEMLIST_DISABLED_MESSAGE);
}

const ACCOUNT_ID = { type: 'string', description: "Which Lemlist connection to use, only when more than one is available (the error lists them); by default the user's own, else the one a teammate shared." };
const CAMPAIGN_ID = { type: 'string', description: "The id of one of the user's Lemlist campaigns, such as cam_AbC123 (from list_lemlist_campaigns)." };

async function attendedSession(context: ToolContext) {
  const sessionId = typeof context?.sessionId === 'string' ? context.sessionId : undefined;
  const { chatbotDb } = await import('../services/chatbotService');
  const session = sessionId ? await chatbotDb.getChatSession(sessionId, true).catch(() => null) : null;
  const attended = gate.checkAttended({
    unattended: context?.isUnattendedRun === true,
    delegated: context?.isDelegatedAccess === true || context?.isDelegatedAdmin === true,
    sessionId,
    session,
  });
  if (!attended.allowed) throw new Error(attended.reason);
  return { attended, chatbotDb };
}

/** The approval card (a halt) unless the user already approved this exact action in this chat; then the approval is claimed (single use). */
async function requireApproval(p: {
  context: ToolContext;
  action: gate.LemlistApprovalAction;
  digestFor: (sessionId: string) => string;
  question: (kind: string) => ReturnType<typeof gate.buildPushQuestion>;
}): Promise<Record<string, unknown> | undefined> {
  const { attended, chatbotDb } = await attendedSession(p.context);
  const { sessionId, session } = attended;
  const digest = p.digestFor(sessionId);
  const consumedKinds = new Set(Object.keys(session.consumedMetaWriteManifestDigests ?? {})
    .filter(k => k.startsWith(gate.LEMLIST_CONSUMED_KEY_PREFIX)).map(k => k.slice(gate.LEMLIST_CONSUMED_KEY_PREFIX.length)));
  const found = gate.findApproval(session.messages, gate.approvalKindPrefix(p.action, digest), Date.now(), consumedKinds);
  if (found.status === 'none') {
    const question = p.question(gate.newApprovalKind(p.action, digest));
    return {
      success: true,
      awaitingUserConfirmation: true,
      type: 'ask_user_question',
      sessionId,
      questionDeckPayload: [question],
      confirmationPrompt: question.question,
      summary: question.question,
      message: 'Nothing was done yet. The run stops here until the user answers the card. After they approve, call this tool again with the same arguments; do not ask them in text.',
    };
  }
  if (!(await chatbotDb.claimMetaWriteManifestDigest(sessionId, gate.consumedKeyOf(found.kind)))) {
    throw new Error('This approval was already used. Nothing was done; ask again to get a new approval card.');
  }
  return undefined;
}

emmaToolRegistry.register({
  name: 'list_lemlist_campaigns',
  definition: {
    name: 'list_lemlist_campaigns',
    description: "List the campaigns in the user's own connected Lemlist account, with their status and whether contacts can be added. Lemlist sends the emails from the customer's own mailboxes; the user builds and starts campaigns in Lemlist. Read only.",
    inputSchema: { type: 'object', properties: { accountId: ACCOUNT_ID }, additionalProperties: false },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const a = onlyKeys(args, ['accountId']);
    const { campaigns, connection } = unwrapLemlist(await getLemlistPushService().campaigns(userIdOf(context), optionalAccountId(a.accountId)));
    return { success: true, lemlistAccount: connection, campaigns };
  },
});

emmaToolRegistry.register({
  name: 'get_lemlist_campaign_sequence',
  definition: {
    name: 'get_lemlist_campaign_sequence',
    description: "The steps of one of the user's Lemlist campaigns: each step's type, delay, subject and the start of its message. Read only.",
    inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, required: ['campaignId'], additionalProperties: false },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const r = unwrapLemlist(await getLemlistAccountService().sequences(userIdOf(context), lemlistCampaignArg(a.campaignId), optionalAccountId(a.accountId)));
    return { success: true, lemlistAccount: r.connection, campaignId: r.campaignId, steps: r.steps };
  },
});

emmaToolRegistry.register({
  name: 'list_lemlist_senders',
  definition: {
    name: 'list_lemlist_senders',
    description: "The email mailboxes the user's Lemlist team sends from (with Lemlist's own health issues per mailbox), and which team member sends which campaign. Give campaignId to see which mailboxes that campaign's sender pool uses. Read only.",
    inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, additionalProperties: false },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const r = unwrapLemlist(await getLemlistAccountService().mailboxes(userIdOf(context), { ...(a.campaignId !== undefined ? { campaignId: lemlistCampaignArg(a.campaignId) } : {}), accountId: optionalAccountId(a.accountId) }));
    return { success: true, lemlistAccount: r.connection, mailboxes: r.mailboxes, teamSenders: r.teamSenders };
  },
});

emmaToolRegistry.register({
  name: 'get_lemlist_campaign_stats',
  definition: {
    name: 'get_lemlist_campaign_stats',
    description: "How one of the user's Lemlist campaigns is doing since it was created, as Lemlist counts it: leads, leads reached, messages sent, delivered, opened, clicked, replied, bounced, unsubscribed, interested, meetings booked. Read only. Lemlist's counts can lag a few minutes behind a recent push or send.",
    inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, required: ['campaignId'], additionalProperties: false },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const r = unwrapLemlist(await getLemlistAccountService().stats(userIdOf(context), lemlistCampaignArg(a.campaignId), optionalAccountId(a.accountId)));
    return { success: true, lemlistAccount: r.connection, campaign: r.campaign, period: r.period, stats: r.stats };
  },
});

emmaToolRegistry.register({
  name: 'get_lemlist_campaign_reply_settings',
  definition: {
    name: 'get_lemlist_campaign_reply_settings',
    description: "How one of the user's Lemlist campaigns handles replies: what happens to a contact who replies (continue, pause or stop), whether Lemlist's out-of-office detection is on, whether the emails carry an unsubscribe link, and whether added contacts launch by themselves (autoReview false: they wait). Read only.",
    inputSchema: { type: 'object', properties: { campaignId: CAMPAIGN_ID, accountId: ACCOUNT_ID }, required: ['campaignId'], additionalProperties: false },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const a = onlyKeys(args, ['campaignId', 'accountId']);
    const r = unwrapLemlist(await getLemlistAccountService().replySettings(userIdOf(context), lemlistCampaignArg(a.campaignId), optionalAccountId(a.accountId)));
    return { success: true, lemlistAccount: r.connection, campaignId: r.campaignId, settings: r.settings };
  },
});

emmaToolRegistry.register({
  name: 'update_lemlist_campaign_reply_settings',
  definition: {
    name: 'update_lemlist_campaign_reply_settings',
    description: "Change how one of the user's Lemlist campaigns handles replies: campaignProgress (what happens to a contact who replies: stop is recommended, so nobody is followed up after answering) and/or disableOutOfOffice (false keeps Lemlist's out-of-office detection on, so an out-of-office reply does not stop a contact). Nothing else is changed. The user approves on a card: this tool first stops and shows it, and changes nothing until the user clicks approve; then call it again with the same arguments.",
    inputSchema: {
      type: 'object',
      properties: {
        campaignId: CAMPAIGN_ID,
        campaignProgress: { type: 'string', enum: ['continue', 'pause', 'stop'] },
        disableOutOfOffice: { type: 'boolean' },
        accountId: ACCOUNT_ID,
        confirm: { type: 'boolean', description: 'Ignored. The user approves on the approval card, not through this argument.' },
      },
      required: ['campaignId'],
      additionalProperties: false,
    },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const a = onlyKeys(args, ['campaignId', 'campaignProgress', 'disableOutOfOffice', 'accountId', 'confirm']);
    const campaignId = lemlistCampaignArg(a.campaignId);
    const change = replySettingsChangeArg(a);
    const accountId = optionalAccountId(a.accountId);
    const userId = userIdOf(context);
    await attendedSession(context);
    // Said before any card: a change that loosens reply handling needs the push kill switch on (a protective one never does).
    if (isLooseningReplyChange(change) && !lemlistPushEnabled()) throw new Error(LEMLIST_LOOSENING_BLOCKED_MESSAGE);
    const svc = getLemlistAccountService();
    const current = unwrapLemlist(await svc.campaignForSettings(userId, campaignId, accountId));
    const halt = await requireApproval({
      context,
      action: 'settings',
      digestFor: sessionId => gate.computeSettingsDigest({ userId, sessionId, accountId: current.accountId, campaignId, ...change }),
      question: kind => gate.buildSettingsQuestion({ kind, campaignName: current.campaign.name, ...change, current: current.settings, connection: { name: current.connection.name, shared: current.connection.shared } }),
    });
    if (halt) return halt;
    const r = unwrapLemlist(await svc.updateReplySettings(userId, campaignId, change, current.accountId));
    return { success: true, campaignId, settings: r.settings };
  },
});

const PUSH_PROPERTIES = {
  listId: { type: 'string', description: 'The CRM list to push (its id from get_lead_lists).' },
  campaignId: CAMPAIGN_ID,
  accountId: ACCOUNT_ID,
  includeUnverified: { type: 'boolean', description: 'Also push contacts whose email is not verified. Default false; do not turn this on unless the user asks.' },
  cohort: { type: 'number', description: 'How many contacts to add now (default 50, at most 100 per push).' },
} as const;

emmaToolRegistry.register({
  name: 'preview_lemlist_push',
  definition: {
    name: 'preview_lemlist_push',
    description: "Check what adding a CRM list's contacts to one of the user's Lemlist campaigns would do, without changing anything: how many contacts can be added, why others are skipped (no email, unverified, do not contact, already pushed, duplicate; contacts already in another Lemlist campaign are skipped when they are added), and the campaign's warnings and blocks (reply handling, unsubscribe link, merge variables that would render empty). Always do this before start_lemlist_push, and tell the user the numbers.",
    inputSchema: { type: 'object', properties: PUSH_PROPERTIES, required: ['listId', 'campaignId'], additionalProperties: false },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const { preview } = unwrapLemlist(await getLemlistPushService().preview(userIdOf(context), lemlistPushArgs(args)));
    return { success: true, preview: lemlistPreviewSummary(preview) };
  },
});

emmaToolRegistry.register({
  name: 'start_lemlist_push',
  definition: {
    name: 'start_lemlist_push',
    description: "Add contacts from a CRM list to one of the user's Lemlist campaigns. Lemlist then emails them from the customer's own mailboxes (in a running campaign they may wait there for a manual launch; the result says so); this only adds the contacts. Real people are emailed, so the user approves on a card built from the live numbers: this tool first stops and shows that card, and adds nothing until the user clicks approve. Then call it again with the same arguments (it previews again; if anything changed, a new card is shown). Run preview_lemlist_push first. Contacts already pushed to the campaign are never added twice, contacts already in another Lemlist campaign are skipped (the result counts them as alreadyInOtherCampaign), and contacts with no value for a variable the campaign's emails use are left out (skipped as missing_<field>).",
    inputSchema: {
      type: 'object',
      properties: { ...PUSH_PROPERTIES, confirm: { type: 'boolean', description: 'Ignored. The user approves on the approval card, not through this argument.' } },
      required: ['listId', 'campaignId'],
      additionalProperties: false,
    },
  },
  execute: async (args: unknown, context?: ToolContext) => {
    ensureEnabled();
    const p = lemlistPushArgs(args);
    const userId = userIdOf(context);
    const svc = getLemlistPushService();
    await attendedSession(context);
    const { listName } = unwrapLemlist(await svc.canUseList(userId, p.listId));
    const { preview } = unwrapLemlist(await svc.preview(userId, p));
    if (!preview.canStart) return { success: false, started: false, message: 'Nothing was added: the preview found something to fix first.', preview: lemlistPreviewSummary(preview) };
    const halt = await requireApproval({
      context,
      action: 'push',
      digestFor: sessionId => gate.computePushDigest({
        userId, sessionId, listId: p.listId, campaignId: p.campaignId, campaignStatus: preview.campaign.status, fingerprint: preview.fingerprint, cohort: preview.cohort.chosen,
        includeUnverified: p.includeUnverified, requiresActiveConfirmation: preview.requiresActiveConfirmation, requiresUnsubscribeAcknowledgement: preview.requiresUnsubscribeAcknowledgement,
        requiresBlankAcknowledgement: preview.requiresBlankAcknowledgement, warnings: preview.warnings, launchWait: preview.launchWait,
      }),
      question: kind => gate.buildPushQuestion({
        kind, listName, campaignName: preview.campaign.name, campaignStatus: preview.campaign.status, cohort: preview.cohort.chosen, eligible: preview.list.eligible, listTotal: preview.list.total,
        includeUnverified: p.includeUnverified, requiresActiveConfirmation: preview.requiresActiveConfirmation, requiresUnsubscribeAcknowledgement: preview.requiresUnsubscribeAcknowledgement,
        connection: { name: preview.connection.name, shared: preview.connection.shared },
        skipped: preview.list.skipped, warnings: preview.warnings, requiresBlankAcknowledgement: preview.requiresBlankAcknowledgement, launchWait: preview.launchWait,
      }),
    });
    if (halt) return halt;
    const result = unwrapLemlist(await svc.start(userId, {
      token: preview.token,
      acknowledgements: { lawfulBasis: true, ...(preview.requiresActiveConfirmation ? { activeConfirmed: true } : {}), ...(preview.requiresUnsubscribeAcknowledgement ? { noUnsubscribeAccepted: true } : {}), ...(preview.requiresBlankAcknowledgement ? { blankFieldsAccepted: true } : {}) },
    }));
    const { ok: _ok, ...outcome } = result;
    return { success: true, campaign: preview.campaign, ...outcome, ...(preview.launchWait ? { launchNote: LAUNCH_NOTES[preview.launchWait] } : {}) };
  },
});
