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

  it('the preview never hands the model the signed token, and passes on the notes the preview carries', async () => {
    push.preview.mockResolvedValue(preview({ notes: ['Contacts that are already in another Lemlist campaign are skipped: they are not added a second time.'] }));
    const r = await run('preview_lemlist_push', { listId: 'l1', campaignId: C });
    expect(JSON.stringify(r)).not.toContain('SIGNED-TOKEN');
    expect(r.preview.notes).toEqual(['Contacts that are already in another Lemlist campaign are skipped: they are not added a second time.']);
    expect(r.preview).toMatchObject({ canStart: true, list: { eligible: 8 } });
  });

  it('start halts on an approval card first and adds nothing', async () => {
    const r = await run('start_lemlist_push', { listId: 'l1', campaignId: C, confirm: true });
    expect(r).toMatchObject({ awaitingUserConfirmation: true, type: 'ask_user_question' });
    expect(r.questionDeckPayload[0].kind.startsWith(LEMLIST_APPROVAL_KIND_PREFIX)).toBe(true);
    expect(r.questionDeckPayload[0].question).toMatch(/Add 8 contacts from "KeenSight targets"/);
    expect(r.questionDeckPayload[0].question).toMatch(/already in another Lemlist campaign are skipped, and AgentWeb then stops emailing them from this list/);
    expect(push.start).not.toHaveBeenCalled();
  });

  it('contacts that will wait for a launch: the card, the preview and the start result all say so', async () => {
    push.preview.mockResolvedValue(preview({ requiresActiveConfirmation: true, launchWait: 'all', campaign: { id: C, name: 'Q1', status: 'running' } }));
    const seen = await run('preview_lemlist_push', { listId: 'l1', campaignId: C });
    expect(seen.preview.launchNote).toMatch(/NOT emailed until someone launches them/);
    const card = await run('start_lemlist_push', { listId: 'l1', campaignId: C });
    expect(card.questionDeckPayload[0].question).toMatch(/auto-launch is off: the contacts you add wait in Lemlist, unsent/);
    approve(card);
    expect((await run('start_lemlist_push', { listId: 'l1', campaignId: C })).launchNote).toMatch(/NOT emailed until someone launches them/);
  });

  it('an approval given while contacts would wait does not start a push once they would be sent at once', async () => {
    const running = { requiresActiveConfirmation: true, campaign: { id: C, name: 'Q1', status: 'running' } };
    push.preview.mockResolvedValue(preview({ ...running, launchWait: 'all' }));
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }));
    push.preview.mockResolvedValue(preview(running));
    expect((await run('start_lemlist_push', { listId: 'l1', campaignId: C })).awaitingUserConfirmation).toBe(true);
    expect(push.start).not.toHaveBeenCalled();
  });

  it('the card says how many contacts are left out for a missing variable (from the preview) and which one', async () => {
    push.preview.mockResolvedValue(preview({ list: { name: 'L', total: 12, eligible: 8, scanned: 12, skipped: { missing_firstName: 3, do_not_contact: 1 } } }));
    const r = await run('start_lemlist_push', { listId: 'l1', campaignId: C });
    const q = r.questionDeckPayload[0].question;
    expect(q).toContain("3 contacts are left out because they have no firstName and the campaign's emails use {{firstName}}");
    expect(q).not.toMatch(/do_not_contact/);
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

  it('after approval, a push that stopped on our side is reported with its counts and the warning, not as an error', async () => {
    const warning = '1 contact is in the Lemlist campaign but could not be recorded in AgentWeb.';
    push.start.mockResolvedValue({ ok: true, added: 3, alreadyInCampaign: 0, skipped: {}, failed: 0, notRecorded: 1, stopped: 'not_recorded', warning });
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }));
    expect(await run('start_lemlist_push', { listId: 'l1', campaignId: C })).toMatchObject({ success: true, added: 3, notRecorded: 1, stopped: 'not_recorded', warning });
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

  it('the card repeats the preview\'s warnings and the other reasons contacts are left out, and approving it accepts an empty gap', async () => {
    const warning = 'The campaign\'s emails use {{icebreaker}}, which AgentWeb does not send: it renders blank for every contact.';
    push.preview.mockResolvedValue(preview({ requiresBlankAcknowledgement: true, warnings: [warning], list: { name: 'L', total: 12, eligible: 8, scanned: 12, skipped: { unverified: 4 } } }));
    const card = await run('start_lemlist_push', { listId: 'l1', campaignId: C });
    const q = card.questionDeckPayload[0].question;
    expect(q).toContain(`Warning: ${warning}`);
    expect(q).toContain('Left out of this list: 4 with an email address that is not verified.');
    expect(q).toContain('EMPTY GAP');
    approve(card);
    await run('start_lemlist_push', { listId: 'l1', campaignId: C });
    expect(push.start.mock.calls[0][1].acknowledgements).toEqual({ lawfulBasis: true, blankFieldsAccepted: true });
  });

  it('an approval given before the emails gained a blank field does not cover it: a new card is shown and nothing is added', async () => {
    approve(await run('start_lemlist_push', { listId: 'l1', campaignId: C }));
    push.preview.mockResolvedValue(preview({ requiresBlankAcknowledgement: true, warnings: ['The campaign\'s emails use {{icebreaker}}.'] }));
    expect((await run('start_lemlist_push', { listId: 'l1', campaignId: C })).awaitingUserConfirmation).toBe(true);
    expect(push.start).not.toHaveBeenCalled();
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
    account.campaignForSettings.mockResolvedValue({ ok: true, campaign: { id: C, name: 'Q1' }, settings: { campaignProgress: 'continue' }, accountId: 'lemlist-owner', connection: { accountId: 'lemlist-owner', name: 'Lemlist (KeenSight)', shared: false } });
    account.updateReplySettings.mockResolvedValue({ ok: true, settings: { campaignProgress: 'stop' } });
    const halt = await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop', disableOutOfOffice: false });
    expect(halt.questionDeckPayload[0].question).toMatch(/stop the contact in this campaign/);
    expect(halt.questionDeckPayload[0].question).toContain('in your Lemlist account "Lemlist (KeenSight)"');
    expect(account.updateReplySettings).not.toHaveBeenCalled();
    approve(halt);
    expect(await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop', disableOutOfOffice: false })).toMatchObject({ success: true, settings: { campaignProgress: 'stop' } });
    expect(account.updateReplySettings).toHaveBeenCalledWith('owner', C, { campaignProgress: 'stop', disableOutOfOffice: false }, 'lemlist-owner');
  });

  describe('reply settings and the push kill switch (LEMLIST_PUSH_ENABLED)', () => {
    const connection = { accountId: 'lemlist-owner', name: 'Lemlist (KeenSight)', shared: false };
    beforeEach(() => {
      delete process.env.LEMLIST_PUSH_ENABLED;
      account.campaignForSettings.mockResolvedValue({ ok: true, campaign: { id: C, name: 'Q1' }, settings: { campaignProgress: 'continue' }, accountId: 'lemlist-owner', connection });
      account.updateReplySettings.mockResolvedValue({ ok: true, settings: { campaignProgress: 'stop' } });
    });
    afterEach(() => { delete process.env.LEMLIST_PUSH_ENABLED; });

    it.each([
      ['stop', { campaignProgress: 'stop' }],
      ['pause', { campaignProgress: 'pause' }],
      ['detection on', { disableOutOfOffice: false }],
      ['stop with detection on', { campaignProgress: 'stop', disableOutOfOffice: false }],
    ])('a protective change (%s) is offered, approved and made with the kill switch OFF: stopping a contact who replied must never wait for it', async (_n, change) => {
      const halt = await run('update_lemlist_campaign_reply_settings', { campaignId: C, ...change });
      expect(halt.awaitingUserConfirmation).toBe(true);
      approve(halt);
      expect(await run('update_lemlist_campaign_reply_settings', { campaignId: C, ...change })).toMatchObject({ success: true });
      expect(account.updateReplySettings).toHaveBeenCalledWith('owner', C, change, 'lemlist-owner');
    });

    it.each([
      ['continue', { campaignProgress: 'continue' }],
      ['detection off', { disableOutOfOffice: true }],
      ['stop but detection off', { campaignProgress: 'stop', disableOutOfOffice: true }],
      ['continue with detection on', { campaignProgress: 'continue', disableOutOfOffice: false }],
    ])('a loosening change (%s) is refused with the kill switch OFF, before any card is shown and before Lemlist is asked anything', async (_n, change) => {
      await expect(run('update_lemlist_campaign_reply_settings', { campaignId: C, ...change })).rejects.toThrow(/switched off right now.*Making replies stop a contact is still allowed/);
      expect(account.campaignForSettings).not.toHaveBeenCalled();
      expect(account.updateReplySettings).not.toHaveBeenCalled();
      expect(chatbotDb.claimMetaWriteManifestDigest).not.toHaveBeenCalled();
    });

    it('a loosening change is offered and made once the kill switch is ON', async () => {
      process.env.LEMLIST_PUSH_ENABLED = 'true';
      const halt = await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'continue' });
      expect(halt.awaitingUserConfirmation).toBe(true);
      approve(halt);
      expect(await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'continue' })).toMatchObject({ success: true });
      expect(account.updateReplySettings).toHaveBeenCalledWith('owner', C, { campaignProgress: 'continue' }, 'lemlist-owner');
    });

    it('the kill switch needs the integration flag too (push enabled alone is not enough)', async () => {
      delete process.env.LEMLIST_INTEGRATION_ENABLED;
      process.env.LEMLIST_PUSH_ENABLED = 'true';
      await expect(run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop' })).rejects.toThrow(/not enabled/);
    });

    it("the card names the Lemlist account being changed, and says it when it is a teammate's shared one", async () => {
      const own = await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop' });
      expect(own.questionDeckPayload[0].question).toContain('in your Lemlist account "Lemlist (KeenSight)"');
      account.campaignForSettings.mockResolvedValue({ ok: true, campaign: { id: C, name: 'Q1' }, settings: {}, accountId: 'lemlist-mate', connection: { accountId: 'lemlist-mate', name: 'Team Lemlist', shared: true } });
      const shared = await run('update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'pause' });
      expect(shared.questionDeckPayload[0].question).toContain("in a teammate's shared Lemlist account \"Team Lemlist\"");
    });
  });

  it('each of the eight tools refuses on its own while the flag is off, before it touches a service, a session or the approval gate', async () => {
    delete process.env.LEMLIST_INTEGRATION_ENABLED;
    const calls: Array<[string, Record<string, unknown>]> = [
      ['list_lemlist_campaigns', {}],
      ['get_lemlist_campaign_sequence', { campaignId: C }],
      ['list_lemlist_senders', {}],
      ['get_lemlist_campaign_stats', { campaignId: C }],
      ['get_lemlist_campaign_reply_settings', { campaignId: C }],
      ['update_lemlist_campaign_reply_settings', { campaignId: C, campaignProgress: 'stop' }],
      ['preview_lemlist_push', { listId: 'l1', campaignId: C }],
      ['start_lemlist_push', { listId: 'l1', campaignId: C }],
    ];
    // the table covers every registered Lemlist tool, so a ninth one cannot be added without a refusal test
    expect(calls.map(([name]) => name).sort()).toEqual([...handlers.keys()].filter(n => n.includes('lemlist')).sort());
    for (const [name, args] of calls) {
      await expect(run(name, args)).rejects.toThrow(/not enabled/);
    }
    for (const f of [...Object.values(push), ...Object.values(account), chatbotDb.getChatSession, chatbotDb.claimMetaWriteManifestDigest]) expect(f).not.toHaveBeenCalled();
  });

});
