/** ENG-3261: the 15-minute LinkedIn reply watch: who is watched, what a reply does, and that it does it once. The store keeps the table's promises in memory. */
jest.mock('../services/settingsService', () => ({ settingsService: { getSettingConsistent: jest.fn() } }));
jest.mock('../services/db', () => ({ crmDb: { getLeadListById: jest.fn(), getLeadById: jest.fn() } }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { addLinkedInMessageEvent: jest.fn() } }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: { notifyLeadListOwnerIfConfigured: jest.fn() } }));
jest.mock('../utils/instanceState', () => ({ isCronEnabled: jest.fn() }));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({ resolveLinkedInAccountForWrite: jest.fn() }));
jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: { probeAccountSession: jest.fn(), getMessagesWithContact: jest.fn(), getMessagesInChat: jest.fn(), listRecentChats: jest.fn(), getAccountMemberId: jest.fn(), listUserOwnedUnipileAccountIds: jest.fn() },
}));
jest.mock('../services/dripSequenceDb', () => ({ dripSequenceDb: {} }));

import { runLinkedInReplyWatch } from '../cron/linkedInReplyWatchCron';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { settingsService } from '../services/settingsService';
import { crmDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { leadListAlertService } from '../services/leadListAlertService';
import { isCronEnabled } from '../utils/instanceState';
import { resolveLinkedInAccountForWrite } from '../services/agentMode/linkedInDailyVolumeGate';
import { buildSmartleadReplyAlertEmail, replyAlertProduct, smartleadReplyHeadline } from '../services/smartleadReplyAlertEmail';

const db = dripSequenceDb as any;
const li = linkedInOutreachService as any;
const alert = leadListAlertService.notifyLeadListOwnerIfConfigured as jest.Mock;
const event = emailEventsDb.addLinkedInMessageEvent as jest.Mock;
const ago = (days: number) => new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();

let rows: Record<string, any>; let sequences: any[]; let alertClaims: Record<string, number>; let messages: any[]; let chats: any[]; let n = 0;
const row = (over: any = {}) => ({
  enrollmentId: 'e1', sequenceId: 's1', userId: 'user-1', listId: 'list-1', leadId: 'lead-1', status: 'active', currentStep: 1, enrolledAt: ago(5), nextSendAt: ago(0),
  lastLinkedInSentAt: ago(2), linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada', linkedInSenderMemberId: 'me', ...over,
});
const sequence = (over: any = {}) => ({ sequenceId: 's1', userId: 'user-1', name: 'S', status: 'active', exitConditions: { onLinkedInReply: true }, steps: [{ channel: 'linkedin', linkedInAction: 'invite' }], ...over });

beforeEach(() => {
  jest.resetAllMocks();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  rows = { e1: row() };
  sequences = [sequence()];
  alertClaims = {};
  messages = [{ id: 'm', provider_id: 'pm1', is_sender: 0, sender_id: 'prov-ada', text: 'Yes, call me', timestamp: ago(0.1) }];
  chats = [{ id: 'chat-1', attendee_provider_id: 'prov-ada', timestamp: `${ago(0.1)}#${n++}`, type: 0 }, { id: 'chat-2', attendee_provider_id: 'a-friend', timestamp: ago(0.1), type: 0 }];
  Object.assign(db, {
    getSequencesThatInvite: jest.fn(async () => sequences),
    listWatchedLinkedInEnrollments: jest.fn(async (id: string) => Object.values(rows).filter((r: any) => r.sequenceId === id).map((r: any) => ({ ...r }))),
    getEnrollment: jest.fn(async (id: string) => rows[id]),
    exitEnrollment: jest.fn(async (id: string, why: string) => { rows[id].status = `exited:${why}`; }),
    claimLinkedInReplyAlert: jest.fn(async (u: string, p: string) => { if (alertClaims[`${u}#${p}`]) return false; alertClaims[`${u}#${p}`] = 1; return true; }),
    releaseLinkedInReplyAlert: jest.fn(async (u: string, p: string) => { delete alertClaims[`${u}#${p}`]; }),
    markLinkedInReply: jest.fn(async (id: string, at: string) => { rows[id].linkedInReplyAt = at; }),
  });
  (settingsService.getSettingConsistent as jest.Mock).mockResolvedValue(null);
  (isCronEnabled as jest.Mock).mockReturnValue(true);
  (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue({ ownerUserId: 'user-1' });
  (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1', name: 'Leads' });
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => ({ leadId: id, firstName: 'Ada', linkedin: 'https://www.linkedin.com/in/Ada/' }));
  li.probeAccountSession.mockResolvedValue('connected');
  li.listRecentChats.mockImplementation(async () => chats);
  li.getMessagesWithContact.mockImplementation(async () => messages);
  li.getMessagesInChat.mockImplementation(async (_id: string, type?: number) => messages.map((m) => ({ chat_type: type, ...m })));
});
afterEach(() => jest.restoreAllMocks());

it('a reply ends the enrollment, is on the timeline once, and the owner is told once, over several runs', async () => {
  expect(await runLinkedInReplyWatch()).toMatchObject({ accounts: 1, replies: 1, alerts: 1, failed: 0 });
  await runLinkedInReplyWatch();
  expect(rows.e1.status).toBe('exited:engagement');
  // Recorded as a reply on LinkedIn (exitCause), so the reply digest never mistakes it for an open or a click.
  expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, { cause: 'reply', at: expect.any(String), channel: 'linkedin' });
  expect(event).toHaveBeenCalledTimes(1);
  expect(event.mock.calls[0][0]).toMatchObject({ eventId: 'linkedin_msg_pm1', emailDomain: 'linkedin-list-1', leadEmail: 'https://www.linkedin.com/in/ada/', eventType: 'linkedin.message.received', text: 'Yes, call me' });
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0].slice(2, 4)).toEqual(['email.received', { source: 'linkedin', replyText: 'Yes, call me', campaign: 'S' }]);
});

it.each([
  ['completed', true],
  ['exited', false],
  ['unsubscribed', false],
  ['bounced', false],
])('a reply after the sequence ended (%s): told, "finished" only when every step was done; the enrollment is left as it is', async (status, finished) => {
  rows.e1.status = status;
  sequences[0].status = 'archived';
  await runLinkedInReplyWatch();
  expect(db.exitEnrollment).not.toHaveBeenCalled();
  expect(alert).toHaveBeenCalledTimes(1);
  expect(alert.mock.calls[0][3]).toEqual({ source: 'linkedin', replyText: 'Yes, call me', campaign: 'S', ...(finished ? { sequenceEnded: true } : {}) });
});

it('a run that stopped the sequence and failed before the alert: the next run still says "stopped"', async () => {
  rows.e1 = row({ status: 'exited', exitReason: 'engagement' });
  await runLinkedInReplyWatch();
  expect(alert.mock.calls[0][3]).not.toHaveProperty('sequenceEnded');
});

it('the conversation that moved is read directly, by its id', async () => {
  await runLinkedInReplyWatch();
  expect(li.getMessagesInChat).toHaveBeenCalledWith('chat-1', 0);
  expect(li.getMessagesWithContact).not.toHaveBeenCalled();
});

it('several messages, and the same person in two sequences: both stop, one alert', async () => {
  messages.push({ ...messages[0], provider_id: 'pm2', timestamp: ago(0.05) });
  sequences.push(sequence({ sequenceId: 's2' }));
  rows.e2 = row({ enrollmentId: 'e2', sequenceId: 's2', enrolledAt: ago(1) });
  await runLinkedInReplyWatch();
  expect([rows.e1.status, rows.e2.status]).toEqual(['exited:engagement', 'exited:engagement']);
  expect(alert).toHaveBeenCalledTimes(1);
});

it('the same person in two customers\' accounts: each owner is told of their own conversation', async () => {
  sequences.push(sequence({ sequenceId: 's2', userId: 'user-2' }));
  rows.e2 = row({ enrollmentId: 'e2', sequenceId: 's2', userId: 'user-2', linkedInAccountId: 'own-2' });
  await runLinkedInReplyWatch();
  expect(li.listRecentChats.mock.calls.map((c: any[]) => c[0]).sort()).toEqual(['own-1', 'own-2']);
  expect(alert).toHaveBeenCalledTimes(2);
});

it('a file without text is a reply; the alert has no words to quote', async () => {
  messages[0].text = null;
  await runLinkedInReplyWatch();
  expect(alert.mock.calls[0][3]).toEqual({ source: 'linkedin', replyText: undefined, campaign: 'S' });
});

it('an alert that fails is tried again by the next run; nothing is lost and nothing is doubled', async () => {
  alert.mockRejectedValueOnce(new Error('mail server down'));
  expect((await runLinkedInReplyWatch()).failed).toBe(1);
  expect(rows.e1.linkedInReplyAt).toBeUndefined();
  await runLinkedInReplyWatch(); await runLinkedInReplyWatch();
  expect(alert).toHaveBeenCalledTimes(2);
  expect(rows.e1.linkedInReplyAt).toBeDefined();
});

it.each(['getEnrollment', 'exitEnrollment', 'claimLinkedInReplyAlert', 'markLinkedInReply'])('%s fails once: the next run finishes, still one alert', async (m) => {
  db[m].mockRejectedValueOnce(new Error('table down'));
  await runLinkedInReplyWatch(); await runLinkedInReplyWatch();
  expect(alert).toHaveBeenCalledTimes(1);
  expect(rows.e1).toMatchObject({ status: 'exited:engagement', linkedInReplyAt: expect.any(String) });
});

it.each([
  ['our own note', { is_sender: 1, sender_id: 'me' }],
  ['our own message reported as inbound', { sender_id: 'me' }],
  ['somebody else, in a conversation whose type is not given', { sender_id: 'prov-other', chat_type: undefined }],
  ['a group the lead is in', { chat_type: 1 }],
])('%s is not a reply', async (_n, over) => {
  messages = [{ ...messages[0], ...over }];
  await runLinkedInReplyWatch();
  expect(rows.e1.status).toBe('active');
  expect(alert).not.toHaveBeenCalled();
});

it('a conversation that moved without a reply (our own note) is read once, not every run', async () => {
  messages = [{ ...messages[0], is_sender: 1, sender_id: 'me' }];
  await runLinkedInReplyWatch(); await runLinkedInReplyWatch();
  expect(li.getMessagesInChat).toHaveBeenCalledTimes(1);
  expect(rows.e1.status).toBe('active');
});

it.each([
  ['the owner chose not to stop at a LinkedIn reply', () => { sequences[0].exitConditions.onLinkedInReply = false; }],
  ['written to more than 30 days ago', () => { rows.e1.lastLinkedInSentAt = ago(31); }],
  ['nobody was written to', () => { delete rows.e1.linkedInAccountId; }],
  ['switched off', () => (settingsService.getSettingConsistent as jest.Mock).mockResolvedValue({ settingValue: 'off' })],
  ['a setting with a typo', () => (settingsService.getSettingConsistent as jest.Mock).mockResolvedValue({ settingValue: 'onn' })],
  ['a setting that cannot be read', () => (settingsService.getSettingConsistent as jest.Mock).mockRejectedValue(new Error('down'))],
  ['the server is shutting down', () => (isCronEnabled as jest.Mock).mockReturnValue(false)],
  ['the account is signed out', () => li.probeAccountSession.mockResolvedValue('disconnected')],
])('%s: LinkedIn conversations are not read', async (_n, arrange) => {
  arrange();
  li.listUserOwnedUnipileAccountIds.mockResolvedValue([]);
  await runLinkedInReplyWatch();
  expect(li.listRecentChats).not.toHaveBeenCalled();
  expect(alert).not.toHaveBeenCalled();
});

it.each([
  ['a day ago: watched', 1, true],
  ['31 days ago: no longer watched', 31, false],
])('passed over as already connected long after the enrolment, the step ran %s (counted from then, not from the enrolment)', async (_n, days, read) => {
  delete rows.e1.lastLinkedInSentAt;
  rows.e1.enrolledAt = ago(40);
  rows.e1.linkedInWatchFrom = ago(days as number);
  if (!read) li.listUserOwnedUnipileAccountIds.mockResolvedValue([]);
  await runLinkedInReplyWatch();
  if (read) expect(li.listRecentChats).toHaveBeenCalled(); else expect(li.listRecentChats).not.toHaveBeenCalled();
});

it('one account that fails does not stop the next one', async () => {
  sequences.push(sequence({ sequenceId: 's2', userId: 'user-2' }));
  rows.e2 = row({ enrollmentId: 'e2', sequenceId: 's2', userId: 'user-2', linkedInAccountId: 'own-2' });
  li.listRecentChats.mockImplementation(async (id: string) => { if (id === 'own-1') throw new Error('502'); return chats; });
  expect(await runLinkedInReplyWatch()).toMatchObject({ accounts: 2, alerts: 1, failed: 1 });
});

it('the contact was deleted since: nobody to tell about, and it is not looked at for ever', async () => {
  (crmDb.getLeadById as jest.Mock).mockResolvedValue(null);
  await runLinkedInReplyWatch();
  expect(alert).not.toHaveBeenCalled();
  expect(rows.e1.linkedInReplyAt).toBeDefined();
});

describe('the words the owner reads', () => {
  it('a LinkedIn reply', () => {
    expect(replyAlertProduct('email.received', { source: 'linkedin' })).toBe('LinkedIn');
    const mail = buildSmartleadReplyAlertEmail({ product: 'LinkedIn', leadName: 'Ada Lovelace', leadEmail: 'ada@engines.io', listName: 'Leads', campaignName: 'Spring outreach', replyText: 'Yes <b>call</b> me', receivedAt: '2026-12-20T10:00:00Z' });
    expect(mail.subject).toBe('A new lead "Ada Lovelace" replied to you on LinkedIn');
    expect(mail.text).toContain('"Ada Lovelace" (ada@engines.io) replied to you on LinkedIn.');
    expect(mail.text).toContain('This sequence has stopped for this contact. Open LinkedIn to answer.');
    expect(mail.text).toContain('Sequence: Spring outreach');
    expect(mail.text).not.toMatch(/campaign|inbox/i);
    expect(mail.html).not.toContain('<b>call</b>');
    expect(buildSmartleadReplyAlertEmail({ product: 'LinkedIn', leadName: '', listName: 'Leads' }).text).toContain('This sequence has stopped for this contact. Open LinkedIn to read the reply and answer.');
  });
  it('a LinkedIn reply after the sequence had ended for the contact', () => {
    const ended = { product: 'LinkedIn' as const, leadName: 'Ada', listName: 'Leads', sequenceEnded: true };
    expect(buildSmartleadReplyAlertEmail({ ...ended, replyText: 'Hi' }).text).toContain('This contact has finished this sequence. Open LinkedIn to answer.');
    expect(buildSmartleadReplyAlertEmail(ended).text).toContain('This contact has finished this sequence. Open LinkedIn to read the reply and answer.');
    expect(buildSmartleadReplyAlertEmail(ended).text).not.toContain('stopped');
  });
  it('the other products read as before', () => {
    expect(smartleadReplyHeadline('Ada', '')).toBe('A new lead "Ada" replied to your campaign');
    const mail = buildSmartleadReplyAlertEmail({ product: 'Lemlist', leadName: 'Ada', listName: 'L', replyText: 'x' });
    expect(mail.text).toContain('"Ada" replied to an email sent from your Lemlist campaign.');
    expect(mail.text).toContain('Lemlist keeps the full thread. Open your Lemlist inbox to answer.');
  });
});

it('one member-id lookup per account in one run, however many people it reads', async () => {
  rows.e2 = row({ enrollmentId: 'e2', leadId: 'lead-2', linkedInProviderId: 'a-friend' });
  li.getAccountMemberId.mockResolvedValue('ACoAAMe00000000000000000000000000000001');
  await runLinkedInReplyWatch();
  expect(li.getMessagesInChat).toHaveBeenCalledTimes(2);
  expect(li.getAccountMemberId.mock.calls.filter((c: any[]) => c[0] === 'own-1')).toHaveLength(1);
});
