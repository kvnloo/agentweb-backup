// Emma's Lemlist tools: reads change nothing; starting a push and changing a campaign's reply handling run only after the person in the chat
// approved a product-built card, the model never holds the signed token, and everything is dark while the integration flag is off.
type Tool = { name: string; execute: (args: unknown, context: unknown) => Promise<Record<string, any>> };
const handlers = new Map<string, Tool>();
jest.mock('../emma/registry', () => ({ emmaToolRegistry: { register: (tool: Tool) => handlers.set(tool.name, tool) } }));
jest.mock('../services/chatbotService', () => ({ chatbotDb: { getChatSession: jest.fn(), claimMetaWriteManifestDigest: jest.fn() } }));
const push = { campaigns: jest.fn(), preview: jest.fn(), start: jest.fn(), canUseList: jest.fn() };
const account = { sequences: jest.fn(), mailboxes: jest.fn(), stats: jest.fn(), replySettings: jest.fn(), updateReplySettings: jest.fn(), campaignForSettings: jest.fn() };
jest.mock('../services/lemlistRuntime', () => ({ getLemlistPushService: () => push, getLemlistAccountService: () => account }));

import { chatbotDb } from '../services/chatbotService';
import { deckHalt, deckReply, type DeckMessage } from './helpers/approvalDeckHistory';
import '../emma/lemlistTools';
import { LEMLIST_APPROVAL_KIND_PREFIX } from '../services/lemlistApprovalGate';

const SESSION = 'sess-1';
const C = 'cam_abcd1234';
const ctx = (extra: Record<string, unknown> = {}) => ({ userId: 'owner', sessionId: SESSION, ...extra });
const run = (name: string, args: unknown, context: unknown = ctx()) => handlers.get(name)!.execute(args, context);

type FakeSession = { sessionType?: string; consumedMetaWriteManifestDigests: Record<string, string>; messages: DeckMessage[] };
let sessions: Map<string, FakeSession>;
let decks: number;
const sessionOf = (id: string) => { if (!sessions.has(id)) sessions.set(id, { sessionType: 'chat', consumedMetaWriteManifestDigests: {}, messages: [] }); return sessions.get(id)!; };
function approve(halt: any, verdict = 'approve', answeredBy: 'user' | 'delegation' = 'user') {
  const item = halt.questionDeckPayload[0];
  const deckId = `deck-${++decks}`;
  sessionOf(SESSION).messages.push(deckHalt(item.kind, deckId, item.question));
  sessionOf(SESSION).messages.push(deckReply(deckId, verdict, answeredBy, new Date().toISOString()));
}

const preview = (over: Record<string, unknown> = {}) => ({
  ok: true,
  preview: {
    campaign: { id: C, name: 'Q1', status: 'draft' }, connection: { accountId: 'lemlist-owner', name: 'Lemlist', shared: false },
    list: { name: 'L', total: 10, eligible: 8, scanned: 10, skipped: {} }, cohort: { chosen: 8, max: 100 }, blocks: [], warnings: [],
    requiresActiveConfirmation: false, requiresUnsubscribeAcknowledgement: false, canStart: true, fingerprint: 'fp-1', token: 'SIGNED-TOKEN', ...over,
  },
});

beforeEach(() => {
  process.env.LEMLIST_INTEGRATION_ENABLED = 'true';
  sessions = new Map();
  decks = 0;
  (chatbotDb.getChatSession as jest.Mock).mockImplementation(async (id: string) => JSON.parse(JSON.stringify(sessionOf(id))));
  (chatbotDb.claimMetaWriteManifestDigest as jest.Mock).mockImplementation(async (id: string, key: string) => {
    const map = sessionOf(id).consumedMetaWriteManifestDigests;
    if (key in map) return false;
    map[key] = 'x';
    return true;
  });
  for (const f of [...Object.values(push), ...Object.values(account)]) (f as jest.Mock).mockReset();
  push.canUseList.mockResolvedValue({ ok: true, listName: 'KeenSight targets' });
  push.preview.mockResolvedValue(preview());
  push.start.mockResolvedValue({ ok: true, added: 8, alreadyInCampaign: 0, skipped: {}, failed: 0 });
});
afterEach(() => { delete process.env.LEMLIST_INTEGRATION_ENABLED; });

describe("Emma's Lemlist tools", () => {
  it('registers the read tools and the two approved actions', () => {
    for (const n of ['list_lemlist_campaigns', 'get_lemlist_campaign_sequence', 'list_lemlist_senders', 'get_lemlist_campaign_stats', 'get_lemlist_campaign_reply_settings', 'update_lemlist_campaign_reply_settings', 'preview_lemlist_push', 'start_lemlist_push']) {
      expect(handlers.has(n)).toBe(true);
    }
  });

  it('reads go straight to the service with the user and arguments, and surface a refusal as the tool error', async () => {
    push.campaigns.mockResolvedValueOnce({ ok: true, connection: { name: 'Lemlist' }, campaigns: [{ id: C }] });
    expect(await run('list_lemlist_campaigns', {})).toEqual({ success: true, lemlistAccount: { name: 'Lemlist' }, campaigns: [{ id: C }] });
    account.stats.mockResolvedValueOnce({ ok: false, message: 'No Lemlist account is connected.' });
    await expect(run('get_lemlist_campaign_stats', { campaignId: C })).rejects.toThrow('No Lemlist account is connected.');
    await expect(run('get_lemlist_campaign_sequence', { campaignId: 'nope' })).rejects.toThrow(/campaignId/);
  });

  it('the preview never hands the model the signed token', async () => {
    const r = await run('preview_lemlist_push', { listId: 'l1', campaignId: C });
    expect(JSON.stringify(r)).not.toContain('SIGNED-TOKEN');
    expect(r.preview).toMatchObject({ canStart: true, list: { eligible: 8 } });
  });

  it('start halts on an approval card first and adds nothing', async () => {
    const r = await run('start_lemlist_push', { listId: 'l1', campaignId: C, confirm: true });
    expect(r).toMatchObject({ awaitingUserConfirmation: true, type: 'ask_user_question' });
    expect(r.questionDeckPayload[0].kind.startsWith(LEMLIST_APPROVAL_KIND_PREFIX)).toBe(true);
    expect(r.questionDeckPayload[0].question).toMatch(/Add 8 contacts from "KeenSight targets"/);
    expect(push.start).not.toHaveBeenCalled();
  });

  it('after the person approves, it starts with the token the tool previewed itself, exactly once', async () => {
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }));
    const r = await run('start_lemlist_push', { listId: 'l1', campaignId: C });
    expect(r).toMatchObject({ success: true, added: 8 });
    expect(push.start).toHaveBeenCalledWith('owner', { token: 'SIGNED-TOKEN', acknowledgements: { lawfulBasis: true } });
    // the approval is single use
    const again = await run('start_lemlist_push', { listId: 'l1', campaignId: C });
    expect(again.awaitingUserConfirmation).toBe(true);
    expect(push.start).toHaveBeenCalledTimes(1);
  });

  it('an approval stops matching when what the card showed changed', async () => {
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }));
    push.preview.mockResolvedValue(preview({ fingerprint: 'fp-2', cohort: { chosen: 9, max: 100 } }));
    expect((await run('start_lemlist_push', { listId: 'l1', campaignId: C })).awaitingUserConfirmation).toBe(true);
    expect(push.start).not.toHaveBeenCalled();
  });

  it('a decline or a delegated answer never approves', async () => {
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }), 'decline');
    expect((await run('start_lemlist_push', { listId: 'l1', campaignId: C })).awaitingUserConfirmation).toBe(true);
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }), 'approve', 'delegation');
    expect((await run('start_lemlist_push', { listId: 'l1', campaignId: C })).awaitingUserConfirmation).toBe(true);
    expect(push.start).not.toHaveBeenCalled();
  });

  it('passes the confirmations the card stood in for (running campaign, no unsubscribe link)', async () => {
    push.preview.mockResolvedValue(preview({ requiresActiveConfirmation: true, requiresUnsubscribeAcknowledgement: true, campaign: { id: C, name: 'Q1', status: 'running' } }));
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }));
    await run('start_lemlist_push', { listId: 'l1', campaignId: C });
    expect(push.start.mock.calls[0][1].acknowledgements).toEqual({ lawfulBasis: true, activeConfirmed: true, noUnsubscribeAccepted: true });
  });

  it('refuses unattended, scheduled and delegated runs before previewing', async () => {
    await expect(run('start_lemlist_push', { listId: 'l1', campaignId: C }, ctx({ isUnattendedRun: true }))).rejects.toThrow(/interactive chat/);
    await expect(run('start_lemlist_push', { listId: 'l1', campaignId: C }, ctx({ isDelegatedAccess: true }))).rejects.toThrow(/on their behalf/);
    sessionOf(SESSION).sessionType = 'scheduled';
    await expect(run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop' })).rejects.toThrow(/scheduled/);
    expect(push.preview).not.toHaveBeenCalled();
  });

  it('a blocked preview never asks', async () => {
    push.preview.mockResolvedValue(preview({ canStart: false, blocks: ['archived'] }));
    expect(await run('start_lemlist_push', { listId: 'l1', campaignId: C })).toMatchObject({ success: false, started: false });
  });

  it('settings: card first, then only the reply fields change, on the connection the card named', async () => {
    account.campaignForSettings.mockResolvedValue({ ok: true, campaign: { id: C, name: 'Q1' }, settings: { campaignProgress: 'continue' }, accountId: 'lemlist-owner' });
    account.updateReplySettings.mockResolvedValue({ ok: true, settings: { campaignProgress: 'stop' } });
    const halt = await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop', disableOutOfOffice: false });
    expect(halt.questionDeckPayload[0].question).toMatch(/stop the contact in this campaign/);
    expect(account.updateReplySettings).not.toHaveBeenCalled();
    approve(halt);
    expect(await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop', disableOutOfOffice: false })).toMatchObject({ success: true, settings: { campaignProgress: 'stop' } });
    expect(account.updateReplySettings).toHaveBeenCalledWith('owner', C, { campaignProgress: 'stop', disableOutOfOffice: false }, 'lemlist-owner');
  });

  it('every tool is dark while the integration flag is off', async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    await expect(run('list_lemlist_campaigns', {})).rejects.toThrow(/not enabled/);
    await expect(run('start_lemlist_push', { listId: 'l1', campaignId: C })).rejects.toThrow(/not enabled/);
    expect(push.campaigns).not.toHaveBeenCalled();
  });
});
