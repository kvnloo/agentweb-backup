/**
 * ENG-3401: a lead's reply that Gmail filed in Spam was never seen by the drip worker (the mailbox check searches `-in:spam`, and the sent conversation does not
 * hold a reply that changed the subject), so the sequence kept writing to someone who had answered.
 *
 * The fix is a LAST-MOMENT, FAIL-OPEN VETO (dripSpamReplyCheck), isolated from the mailbox check: asked only right before a Gmail step that main would send goes
 * out (inside sendAsSender, after the pause re-check and the daily-limit reservation), only when the sequence ends on a reply. A proven Spam reply ends the
 * enrollment as `engagement` instead of sending; anything else (nothing found, not proven, an error, a timeout) sends exactly as main sends.
 *
 * Runs the REAL worker, dripNativeMailCheck, dripSpamReplyCheck, sendAsSender, gmailService and the stop rule. Only the Google client and storage are faked.
 */

const mockSend = jest.fn();
const mockThreadGet = jest.fn();
const mockList = jest.fn();
const mockMessageGet = jest.fn();
const mockGetAccountById = jest.fn();
const mockFindLinkedInReply = jest.fn();

jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../services/dripLinkedInReply', () => ({ ...jest.requireActual('../services/dripLinkedInReply'), findLinkedInReply: (...a: any[]) => mockFindLinkedInReply(...a) }));
jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: jest.fn().mockImplementation(() => ({ setCredentials: jest.fn() })) },
    gmail: jest.fn(() => ({
      users: {
        messages: { send: (...a: any[]) => mockSend(...a), list: (...a: any[]) => mockList(...a), get: (...a: any[]) => mockMessageGet(...a) },
        threads: { get: (...a: any[]) => mockThreadGet(...a) },
      },
    })),
  },
}));
jest.mock('../config/integrations', () => ({
  getGmailConfig: jest.fn().mockResolvedValue({ clientId: 'c', clientSecret: 's', redirectUri: 'r' }),
  getOutlookConfig: jest.fn(),
}));
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountById: (...a: any[]) => mockGetAccountById(...a),
  updateAccountTokens: jest.fn(),
  getAccountsWithOwnerIncludingOrgShared: jest.fn(),
}));
jest.mock('../services/senderUsageTrackerFactory', () => ({ senderUsageTracker: { reserveSend: jest.fn() } }));
jest.mock('../services/sentMessageShadow', () => ({ recordSuccessfulSend: jest.fn() }));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/linkedInOutreachService', () => ({ linkedInOutreachService: {} }));
jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn(), getLeadListById: jest.fn(), canOrgMemberAccessList: jest.fn(), getLeadListsByUserId: jest.fn(), getLeadByEmail: jest.fn(), updateLead: jest.fn(), findAllLeadsByEmail: jest.fn(), getLeadListOwners: jest.fn() },
  userDb: { getUserById: jest.fn() },
  orgDb: { getOrgMembers: jest.fn() },
}));
jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() },
}));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), getSettingConsistent: jest.fn() } }));
jest.mock('../services/dripSequenceDb', () => ({
  dripSequenceDb: {
    getAllDueEnrollments: jest.fn(),
    getSequence: jest.fn(),
    exitEnrollment: jest.fn(),
    completeEnrollment: jest.fn(),
    advanceEnrollment: jest.fn(),
    snoozeEnrollment: jest.fn(),
    claimEnrollment: jest.fn(),
    releaseEnrollmentClaim: jest.fn(),
    renewEnrollmentClaim: jest.fn(),
    noteMailboxHold: jest.fn(),
    clearMailboxHold: jest.fn(),
    claimOwnerMailboxHoldEmail: jest.fn(),
    markOwnerMailboxHoldTold: jest.fn(),
    markMailboxHoldsTold: jest.fn(),
    listActiveEnrollmentsForHoldCheck: jest.fn(),
  },
}));
jest.mock('../utils/agentModeAlerts', () => ({ sendAgentModeOncallAlert: jest.fn() }));

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { crmDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { settingsService } from '../services/settingsService';
/** The spam check's own metadata reads: not the follow-up's read of the previous send it replies to (sequenceFollowUpThread: Message-ID, References, Subject). */
const spamCheckReads = () => mockMessageGet.mock.calls.filter((c) => c[0].format === 'metadata' && !(c[0].metadataHeaders ?? []).includes('References'));
import * as spamCheck from '../services/dripSpamReplyCheck';

const db = dripSequenceDb as jest.Mocked<typeof dripSequenceDb>;
const LEAD = 'lead@contractor.com';
const MAILBOX = 'owner@gmail.com';
const SCOPE = 'user:user-1';
const AUTH = 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b; spf=pass smtp.mailfrom=lead@contractor.com; dmarc=pass (p=NONE) header.from=contractor.com';
const OUR_ID = 'out-1@mail.gmail.com';
const OUT2_ID = 'out-3@mail.gmail.com';
const ENROLLED = '2026-12-01T00:00:00.000Z';
const ENROLLED_S = Math.floor(Date.parse(ENROLLED) / 1000);
const MAIN_QUERY = `from:${LEAD} after:${ENROLLED_S} -in:sent -in:drafts -in:spam`;
const SPAM_QUERY = `in:spam from:${LEAD} after:${ENROLLED_S}`;

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const header = (h: Record<string, string>) => Object.entries(h).map(([name, value]) => ({ name, value }));
const sentMessage = (id: string, threadId: string, subject: string, messageId: string) => ({
  id, threadId, labelIds: ['SENT'], internalDate: String(Date.parse(id === 'gm-1' ? '2026-12-18T10:00:00Z' : '2026-12-18T11:00:00Z')),
  payload: { mimeType: 'text/html', headers: header({ From: MAILBOX, To: LEAD, Subject: subject, 'Message-ID': `<${messageId}>` }), body: { data: b64('<p>hello</p>') } },
});
const out1 = sentMessage('gm-1', 'th-1', 'Step 1', OUR_ID);
const out2 = sentMessage('gm-3', 'th-3', 'Step 2', OUT2_ID);

/** A message as Gmail returns it, written by the lead unless `headers` says otherwise. A `null` header is left out. */
const mail = (labelIds: string[], headers: Record<string, string | null> = {}, body = 'Yes, call me Friday.', extra: { id?: string; more?: [string, string][]; threadId?: string } = {}) => {
  const all: Record<string, string | null> = {
    From: `Lead <${LEAD}>`, To: MAILBOX, Subject: 'Re: [EXTERNAL] Step 1', 'In-Reply-To': `<${OUR_ID}>`, 'Authentication-Results': AUTH, ...headers,
  };
  return {
    id: extra.id ?? 'gm-9',
    threadId: extra.threadId ?? 'th-9',
    labelIds,
    internalDate: String(Date.parse('2026-12-19T10:00:00Z')), // after every send and enrollment of this file
    payload: {
      mimeType: 'text/plain',
      headers: [...header(Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null) as [string, string][])), ...(extra.more ?? []).map(([name, value]) => ({ name, value }))],
      body: { data: b64(body) },
    },
  };
};
const spam = (headers: Record<string, string | null> = {}, body?: string, extra?: { id?: string; more?: [string, string][] }) => mail(['SPAM'], headers, body, extra);

// The mailbox: what Spam holds (listed only by the in:spam query), what main's search finds (outside Spam), each sent conversation, and every message by id.
let spamBox: any[];
let inboxFinds: any[];
let threads: Record<string, any[]>;
const byId = () => new Map<string, any>([out1, out2, ...spamBox, ...inboxFinds, ...Object.values(threads).flat()].map((m) => [m.id, m]));
const metadataOnly = (m: any) => ({ ...m, payload: { mimeType: m.payload.mimeType, headers: m.payload.headers } }); // format metadata: headers, no body
const isSpamQuery = (q: string) => q.startsWith('in:spam ');
const spamCalls = () => mockList.mock.calls.filter((c) => isSpamQuery(c[0].q));
const mainCalls = () => mockList.mock.calls.filter((c) => !isSpamQuery(c[0].q));
const logged = () => [console.log, console.warn, console.error].flatMap((f) => (f as jest.Mock).mock.calls.map((c) => c.map(String).join(' '))).join('\n');

let enrollment: any;
const sequence = (over: Record<string, unknown> = {}, onEmailEngagement: string[] = ['replied']) => ({
  sequenceId: 'seq-1',
  userId: 'user-1',
  status: 'active',
  exitConditions: { onEmailEngagement, onUnsubscribe: true },
  steps: [1, 2, 3].map((n) => ({ stepId: `s${n}`, stepNumber: n, delayDays: 0, channel: 'email', subject: `Step ${n}`, bodyHtml: '<p>hello</p>' })),
  ...over,
});

function setup() {
  jest.resetAllMocks();
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([]);
  (crmDb.getLeadListOwners as jest.Mock).mockImplementation(async (ids: string[]) => new Map(await Promise.all(ids.map(async (id) => [id, ((await crmDb.getLeadListById(id)) as any)?.userId || undefined] as const))));
  require('../services/dripNativeMailCheck').__resetNativeMailOutagesForTests();
  jest.requireActual('../services/outreachStopStore').setOutreachStoreClient(jest.requireActual('../services/__tests__/helpers/fakeOutreachStoreClient').fakeOutreachStoreClient());
  jest.requireActual('../services/replyOptOutMode').resetReplyStopModeCache();
  jest.requireMock('../services/outreachPause').assertOutreachNotPaused.mockImplementation(async () => undefined);
  const { google } = jest.requireMock('googleapis');
  google.auth.OAuth2.mockImplementation(() => ({ setCredentials: jest.fn() }));
  google.gmail.mockImplementation(() => ({ users: { messages: { send: mockSend, list: mockList, get: mockMessageGet }, threads: { get: mockThreadGet } } }));
  jest.requireMock('../config/integrations').getGmailConfig.mockResolvedValue({ clientId: 'c', clientSecret: 's' });
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});

  enrollment = { enrollmentId: 'e1', sequenceId: 'seq-1', userId: 'user-1', listId: 'list-1', leadId: 'lead-1', leadEmail: LEAD, currentStep: 0, status: 'active', enrolledAt: ENROLLED };
  db.getAllDueEnrollments.mockImplementation(async () => (enrollment.status === 'active' ? [{ ...enrollment }] : []));
  db.claimEnrollment.mockResolvedValue(true);
  db.renewEnrollmentClaim.mockResolvedValue(true);
  db.releaseEnrollmentClaim.mockResolvedValue(undefined);
  db.snoozeEnrollment.mockResolvedValue(true);
  db.completeEnrollment.mockResolvedValue(true);
  db.exitEnrollment.mockImplementation(async (_id, reason) => { enrollment.status = 'exited'; enrollment.exitReason = reason; return true; });
  db.advanceEnrollment.mockImplementation(async (...args: any[]) => {
    const [, nextStep, , channel, delivered, emailSend] = args;
    enrollment.currentStep = nextStep;
    if (delivered && channel === 'email') enrollment.lastEmailSentAt = '2026-12-01T10:00:00.500Z';
    if (emailSend) enrollment.emailSends = [...(enrollment.emailSends ?? []), emailSend];
    return true;
  });
  db.getSequence.mockResolvedValue(sequence() as any);
  db.noteMailboxHold.mockResolvedValue('new');
  db.clearMailboxHold.mockResolvedValue(undefined);
  db.claimOwnerMailboxHoldEmail.mockResolvedValue(null);
  db.markOwnerMailboxHoldTold.mockResolvedValue(undefined);
  db.markMailboxHoldsTold.mockResolvedValue(undefined);
  db.listActiveEnrollmentsForHoldCheck.mockResolvedValue({ items: [], complete: true });
  (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1' }); // mailbox-only: no Resend domain
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  (settingsService.getSetting as jest.Mock).mockResolvedValue({
    settingValue: JSON.stringify({ senders: [{ id: 'g1', email: MAILBOX, fromName: 'Owner', senderType: 'gmail', connectedAccountId: MAILBOX }], defaultSenderId: 'g1' }),
  });
  (settingsService.getSettingConsistent as jest.Mock).mockImplementation(async (name: string) => (name === 'reply_opt_out_mode' ? null : settingsService.getSetting(name)));
  mockGetAccountById.mockImplementation(async (accountId: string, userId: string, platform: string) =>
    accountId === MAILBOX && userId === 'user-1' && platform === 'gmail'
      ? { config: { email: MAILBOX, access_token: 't', token_expires_at: Date.now() + 3_600_000, granted_scopes: ['gmail.send', 'gmail.readonly'] } }
      : null);
  mockSend.mockResolvedValueOnce({ data: { id: 'gm-1', threadId: 'th-1' } }).mockResolvedValueOnce({ data: { id: 'gm-3', threadId: 'th-3' } }).mockResolvedValue({ data: { id: 'gm-5', threadId: 'th-5' } });
  spamBox = [];
  inboxFinds = [];
  threads = { 'th-1': [out1], 'th-3': [out2] };
  mockThreadGet.mockImplementation(async ({ id }: { id: string }) => {
    if (!threads[id]) throw new Error('Requested entity was not found.');
    return { data: { id, messages: threads[id] } };
  });
  mockList.mockImplementation(async ({ q }: { q: string }) => ({ data: { messages: (isSpamQuery(q) ? spamBox : inboxFinds).map((m) => ({ id: m.id, threadId: m.threadId })) } }));
  mockMessageGet.mockImplementation(async ({ id, format }: { id: string; format?: string }) => {
    const m = byId().get(id);
    if (!m) throw new Error('Requested entity was not found.');
    return { data: format === 'metadata' ? metadataOnly(m) : m };
  });
}

beforeEach(setup);
afterEach(() => jest.restoreAllMocks());

/** Pass 1 sends step 1 (nothing set up yet); the call records are cleared so what follows is pass 2's alone. */
async function step1Sent() {
  await processDueEnrollments();
  expect(mockSend).toHaveBeenCalledTimes(1);
  for (const m of [db.exitEnrollment, db.snoozeEnrollment, db.advanceEnrollment, db.completeEnrollment, db.releaseEnrollmentClaim, mockList, mockMessageGet, crmDb.updateLead as jest.Mock]) m.mockClear();
}
const step2Sent = () => mockSend.mock.calls.length === 2;

// ── 1. The proven Spam reply ends the enrollment right before the send ─────────────────────────────

describe('a proven reply in Gmail Spam stops the next step right before it goes out (ENG-3401)', () => {
  it('ends the enrollment as engagement, sends nothing, writes nothing else; logs Gmail ids only', async () => {
    await step1Sent();
    spamBox = [spam()];
    await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, { cause: 'reply', at: expect.any(String), channel: 'gmail' }); // the cause reply only: no note, no stop
    expect(db.advanceEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(await jest.requireActual('../services/outreachStopStore').getStop(SCOPE, LEAD)).toBeNull();
    expect(logged()).toContain('spamReplyProven=gm-9 answers=gm-1');
    expect(logged()).toContain('engagement (replied_in_spam)');
    expect(logged()).not.toContain(LEAD);
    expect(logged()).not.toContain('Friday');
  });

  it('its own Gmail calls: one in:spam list (cap 10, Spam included), metadata reads of the Spam message and of our send; main\'s search is unchanged (-in:spam)', async () => {
    await step1Sent();
    spamBox = [spam()];
    await processDueEnrollments();
    expect(mainCalls().map((c) => c[0].q)).toEqual([MAIN_QUERY]);
    expect(spamCalls()).toHaveLength(1);
    expect(spamCalls()[0][0]).toEqual({ userId: 'me', q: SPAM_QUERY, maxResults: 10, includeSpamTrash: true });
    const metadataReads = spamCheckReads().map((c) => c[0].id).sort();
    expect(metadataReads).toEqual(['gm-1', 'gm-9']);
    // the Spam check runs after main's reads of this pass (the conversation and main's search)
    expect(mockList.mock.invocationCallOrder[mockList.mock.calls.findIndex((c) => isSpamQuery(c[0].q))]).toBeGreaterThan(mockThreadGet.mock.invocationCallOrder[0]);
  });

  it('nothing in Spam: one list call, no message read, step 2 sent exactly as main', async () => {
    await step1Sent();
    await processDueEnrollments();
    expect(step2Sent()).toBe(true);
    expect(spamCalls()).toHaveLength(1);
    expect(spamCheckReads()).toHaveLength(0);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });
});

// ── 2. The proof ───────────────────────────────────────────────────────────────────────────────────

describe('the proof a Spam message must carry (ENG-3401)', () => {
  it.each<[string, Record<string, string | null>, string | undefined, [string, string][] | undefined, boolean]>([
    ['answers our exact Message-ID, the lead\'s own From, authenticated', {}, undefined, undefined, true],
    ['image-only (no words; headers only are read anyway)', {}, '', undefined, true],
    ['answers an id we never sent', { 'In-Reply-To': '<out-0@mail.gmail.com>' }, undefined, undefined, false],
    ['answers a longer id that contains ours', { 'In-Reply-To': `<x${OUR_ID}>` }, undefined, undefined, false],
    ['answers an id that has ours as its start', { 'In-Reply-To': `<${OUR_ID}.evil.example>` }, undefined, undefined, false],
    ['answers our id in another case', { 'In-Reply-To': `<${OUR_ID.toUpperCase()}>` }, undefined, undefined, false],
    ['In-Reply-To with several ids, ours first', { 'In-Reply-To': `<${OUR_ID}> <x@x>` }, undefined, undefined, true],
    ['In-Reply-To with several ids, ours not first', { 'In-Reply-To': `<x@x> <${OUR_ID}>` }, undefined, undefined, false],
    ['no In-Reply-To, ours LAST in References', { 'In-Reply-To': null, References: `<root@x> <${OUR_ID}>` }, undefined, undefined, true],
    ['no In-Reply-To, ours not last in References', { 'In-Reply-To': null, References: `<${OUR_ID}> <later@x>` }, undefined, undefined, false],
    ['In-Reply-To another email, ours in References', { 'In-Reply-To': '<other@x>', References: `<${OUR_ID}> <other@x>` }, undefined, undefined, false],
    ['answers nothing', { 'In-Reply-To': null }, undefined, undefined, false],
    ['ours only in a header that is not In-Reply-To or References', { 'In-Reply-To': null, 'X-Original-Message-ID': `<${OUR_ID}>` }, undefined, undefined, false],
    ['From someone else at the lead\'s domain', { From: 'Boss <boss@contractor.com>' }, undefined, undefined, false],
    ['From a quoted local part carrying the lead', { From: `"x<${LEAD}>"@evil.example` }, undefined, undefined, false],
    ['a display name holding the lead\'s address in front of another address', { From: `"${LEAD}" <eve@evil.example>` }, undefined, undefined, false],
    ['two addresses in one From', { From: `${LEAD}, eve@evil.example` }, undefined, undefined, false],
    ['two From headers', {}, undefined, [['From', 'eve@evil.example']], false],
    ['From our own mailbox', { From: MAILBOX }, undefined, undefined, false],
    ['DMARC fails', { 'Authentication-Results': AUTH.replace('dmarc=pass', 'dmarc=fail') }, undefined, undefined, false],
    ['DMARC passes for another domain', { 'Authentication-Results': AUTH.replace('header.from=contractor.com', 'header.from=evil.example') }, undefined, undefined, false],
    ['no Authentication-Results', { 'Authentication-Results': null }, undefined, undefined, false],
    ['an Authentication-Results Google did not write', { 'Authentication-Results': 'forged' }, undefined, undefined, false],
    ['Google says fail, a sender-written pass below it', { 'Authentication-Results': AUTH.replace('dmarc=pass', 'dmarc=fail') }, undefined, [['Authentication-Results', AUTH]], false],
    ['DKIM alone, the lead\'s own domain', { 'Authentication-Results': 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b' }, undefined, undefined, true],
    ['SPF alone, the lead\'s own address as envelope sender', { 'Authentication-Results': 'mx.google.com; spf=pass smtp.mailfrom=lead@contractor.com' }, undefined, undefined, true],
    ['DKIM alone, another domain', { 'Authentication-Results': 'mx.google.com; dkim=pass header.i=@evil.example header.s=s header.b=b' }, undefined, undefined, false],
    ['DKIM alone, failed', { 'Authentication-Results': 'mx.google.com; dkim=fail header.i=@contractor.com header.s=s header.b=b' }, undefined, undefined, false],
    ['SPF alone, another domain', { 'Authentication-Results': 'mx.google.com; spf=pass smtp.mailfrom=lead@evil.example' }, undefined, undefined, false],
    ['SPF alone, failed', { 'Authentication-Results': 'mx.google.com; spf=fail smtp.mailfrom=lead@contractor.com' }, undefined, undefined, false],
    ['an Auto-Submitted header', { 'Auto-Submitted': 'auto-replied' }, 'I will get back to you.', undefined, false],
    ['an Automatic reply: subject', { Subject: 'Automatic reply: Step 1' }, 'Back on Monday.', undefined, false],
    ['an Out of Office: subject', { Subject: 'Out of Office: Step 1' }, 'Back on Monday.', undefined, false],
    ['a read receipt subject', { Subject: 'Read: Step 1' }, '', undefined, false],
    ['a person\'s subject that only begins like an out-of-office note', { Subject: 'Re: Out of office until Monday - interested though' }, 'Interested.', undefined, true],
    ['a mail-daemon notice', { From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', Subject: 'Delivery Status Notification (Failure)', 'X-Failed-Recipients': LEAD }, 'Status: 5.1.1', undefined, false],
    ['the lead\'s own address with a delivery report on it', { 'Content-Type': 'multipart/report; report-type=delivery-status', Subject: 'Delivery Status Notification (Failure)' }, 'Status: 5.1.1', undefined, false],
    ['a postmaster notice', { From: 'postmaster@contractor.com', Subject: 'Undeliverable: Step 1' }, 'Status: 5.1.1', undefined, false],
  ])('%s -> proven: %s', async (_n, headers, body, more, proven) => {
    await step1Sent();
    spamBox = [spam(headers, body, more ? { more } : undefined)];
    await processDueEnrollments();
    expect(spamCalls()).toHaveLength(1);
    if (proven) {
      expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
      expect(mockSend).toHaveBeenCalledTimes(1);
    } else {
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(step2Sent()).toBe(true);
      expect(logged()).toContain('spamListed=1 (gm-9) proven=0');
    }
    expect(crmDb.updateLead).not.toHaveBeenCalled(); // a Spam message never marks anyone, bounce look-alikes included
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
  });

  it('with two recorded sends, a reply to the OLDER one (also ours) is proof; a reply to neither is not', async () => {
    await step1Sent();
    await processDueEnrollments(); // step 2 (nothing in Spam yet)
    expect(mockSend).toHaveBeenCalledTimes(2);
    spamBox = [spam({ 'In-Reply-To': `<${OUR_ID}>` })];
    await processDueEnrollments(); // step 3 is due
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(logged()).toContain('answers=gm-1');
  });

  it('... and a reply to neither recorded send is not', async () => {
    await step1Sent();
    await processDueEnrollments();
    spamBox = [spam({ 'In-Reply-To': '<out-9@mail.gmail.com>' })];
    await processDueEnrollments();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(3);
  });

  it('provenSpamReply (pure) never throws on a malformed message', () => {
    expect(spamCheck.provenSpamReply({ id: 'x', labelIds: ['SPAM'] } as any, [{ messageId: OUR_ID, subject: 'Step 1', to: LEAD }])).toBeNull();
    expect(spamCheck.provenSpamReply(null as any, [])).toBeNull();
  });
});

// ── 3. Asked only right before a send ──────────────────────────────────────────────────────────────

describe('no Spam call unless a Gmail step of a sequence that ends on a reply is about to be sent (ENG-3401)', () => {
  it.each([
    ['the sequence does not end on a reply', () => db.getSequence.mockResolvedValue(sequence({}, []) as any)],
    ['the sequence ends on another engagement only', () => db.getSequence.mockResolvedValue(sequence({}, ['clicked']) as any)],
  ])('%s: no Spam call, step 2 sent', async (_n, arrange) => {
    arrange();
    await step1Sent();
    spamBox = [spam()];
    await processDueEnrollments();
    expect(spamCalls()).toHaveLength(0);
    expect(step2Sent()).toBe(true);
  });

  it('an Outlook sender: no Gmail Spam call', async () => {
    await step1Sent();
    (settingsService.getSetting as jest.Mock).mockResolvedValue({
      settingValue: JSON.stringify({ senders: [{ id: 'o1', email: 'o@corp.com', fromName: 'O', senderType: 'outlook', connectedAccountId: 'o@corp.com' }], defaultSenderId: 'o1' }),
    });
    spamBox = [spam()];
    await processDueEnrollments().catch(() => undefined);
    expect(spamCalls()).toHaveLength(0);
  });

  it('an enrollment with no recorded Gmail send (step 1 is about to go out): the check reads nothing', async () => {
    spamBox = [spam()];
    await processDueEnrollments();
    expect(spamCalls()).toHaveLength(0);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});

// ── 4. Main's outcomes are untouched: the matrix ───────────────────────────────────────────────────

/** reply_opt_out_mode and reply_stops_outreach_mode at mark, and the lead known in the CRM. */
function useMarkMode() {
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (listId: string, leadId: string) => ({ listId, leadId, email: LEAD }));
  (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
  (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }]);
  (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([{ listId: 'list-1', leadId: 'lead-1', userId: 'user-1' }]);
  (crmDb.updateLead as jest.Mock).mockResolvedValue(undefined);
  (settingsService.getSettingConsistent as jest.Mock).mockImplementation(async (name: string) =>
    (name === 'reply_opt_out_mode' || name === 'reply_stops_outreach_mode' ? { settingValue: 'mark' } : settingsService.getSetting(name)));
}

const GOOGLE_AUTH = 'mx.google.com; dkim=pass header.i=@googlemail.com header.s=20230601 header.b=abc; spf=pass smtp.mailfrom=mailer-daemon@googlemail.com';
const hardBounceOfStep1 = () => ({
  id: 'gm-b1', threadId: 'th-1', labelIds: ['INBOX'], internalDate: String(Date.parse('2026-12-18T12:00:00Z')),
  payload: {
    mimeType: 'multipart/report',
    headers: header({
      'Authentication-Results': GOOGLE_AUTH, From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', Subject: 'Delivery Status Notification (Failure)', To: MAILBOX,
      'Content-Type': 'multipart/report; report-type=delivery-status', 'X-Failed-Recipients': LEAD,
    }),
    parts: [
      { mimeType: 'text/plain', body: { data: b64('Your message was not delivered.') } },
      { mimeType: 'message/delivery-status', parts: [{ mimeType: 'text/plain', body: { data: b64(`Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does not exist.`) } }] },
      { mimeType: 'message/rfc822', parts: [{ mimeType: 'text/plain', body: { data: b64('user unknown spam 5.1.1') } }] },
    ],
  },
});

/** A recent enrollment (send ids kept; a reply to another email is not this send's), outside the address-validation gate (another suite). */
const recentEnrollment = () => { enrollment.enrolledAt = '2026-12-18T00:00:00.000Z'; db.getSequence.mockResolvedValue({ ...sequence(), allowUnvalidated: true } as any); };

type Scenario = { name: string; pre?: () => void; arrange: () => void | Promise<void>; main: { exits: Array<[string, string | null]>; hold: string | null | undefined; sent: boolean; marked?: boolean; stop?: string | null } };
const scenarios: Scenario[] = [
  { name: 'an inbox reply in the conversation (engagement)', arrange: () => { threads['th-1'] = [out1, mail(['INBOX'], {}, 'Sure.', { id: 'gm-2', threadId: 'th-1' })]; }, main: { exits: [['engagement', 'reply']], hold: undefined, sent: false } },
  { name: 'an inbox reply found only by main\'s search (engagement)', arrange: () => { inboxFinds = [mail(['INBOX'], {}, 'Sure.', { id: 'gm-2' })]; }, main: { exits: [['engagement', 'reply']], hold: undefined, sent: false } },
  { name: 'r1: an inbox "please stop" (mark mode): unsubscribed, do-not-contact, asked_to_stop', pre: () => { useMarkMode(); recentEnrollment(); }, arrange: () => { threads['th-1'] = [out1, mail(['INBOX'], {}, 'Please stop emailing me.', { id: 'gm-2', threadId: 'th-1' })]; }, main: { exits: [['unsubscribed', null]], hold: undefined, sent: false, marked: true, stop: 'asked_to_stop' } },
  { name: 'a hard bounce of step 1 (bounced)', arrange: () => { threads['th-1'] = [out1, hardBounceOfStep1()]; }, main: { exits: [['bounced', null]], hold: undefined, sent: false } },
  { name: 'step 1\'s conversation cannot be read (held)', arrange: () => { delete threads['th-1']; }, main: { exits: [], hold: 'message_unreadable', sent: false } },
  { name: 'r2: a do-not-contact lead, onUnsubscribe off (unsubscribed at send time)', arrange: () => {
    db.getSequence.mockResolvedValue({ ...sequence(), exitConditions: { onEmailEngagement: ['replied'], onUnsubscribe: false } } as any);
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD, contactStatus: 'do-not-contact' });
  }, main: { exits: [['unsubscribed', null]], hold: undefined, sent: false } },
  { name: 'r2: the reply rule (the lead replied to other outreach): replied, cause reply_rule', arrange: () => {
    jest.spyOn(jest.requireActual('../services/outreachStop'), 'isEnrollmentStopped').mockImplementation(async (_e: any, _l: any, _s: any, found: any) => { found?.({ kind: 'replied', at: '2026-12-02T00:00:00Z', channel: 'gmail' }); return true; });
  }, main: { exits: [['replied', 'reply_rule']], hold: undefined, sent: false } },
  { name: 'r2: the reply record cannot be read (held, reply_record_unavailable)', arrange: () => {
    jest.spyOn(jest.requireActual('../services/outreachStop'), 'isEnrollmentStopped').mockRejectedValue(Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }));
  }, main: { exits: [], hold: 'any', sent: false } },
  { name: 'r2: the LinkedIn reply check cannot read the account (held)', arrange: () => {
    db.getSequence.mockResolvedValue({ ...sequence(), exitConditions: { onEmailEngagement: ['replied'], onUnsubscribe: true, onLinkedInReply: true } } as any);
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD, linkedin: 'https://www.linkedin.com/in/lead-person' });
    const { LinkedInReplyUnreadableError } = jest.requireActual('../services/dripLinkedInReply');
    mockFindLinkedInReply.mockRejectedValue(new LinkedInReplyUnreadableError('account busy', true));
  }, main: { exits: [], hold: 'any', sent: false } },
  { name: 'r2: a LinkedIn reply (engagement)', arrange: () => {
    db.getSequence.mockResolvedValue({ ...sequence(), exitConditions: { onEmailEngagement: ['replied'], onUnsubscribe: true, onLinkedInReply: true } } as any);
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD, linkedin: 'https://www.linkedin.com/in/lead-person' });
    mockFindLinkedInReply.mockResolvedValue(true);
  }, main: { exits: [['engagement', 'reply']], hold: undefined, sent: false } },
  { name: 'r2: the enrollment condition no longer holds (manual)', arrange: () => {
    db.getSequence.mockResolvedValue({ ...sequence(), enrollmentCondition: { field: 'title', operator: 'exists' } } as any);
  }, main: { exits: [['manual', null]], hold: undefined, sent: false } },
  { name: 'r2: send-time do-not-contact on another lead with the same address (unsubscribed)', arrange: () => {
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-2', userId: 'user-1' });
    (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([{ listId: 'list-2', leadId: 'lead-9', userId: 'user-1', email: LEAD, contactStatus: 'do-not-contact' }]);
  }, main: { exits: [['unsubscribed', null]], hold: undefined, sent: false } },
  { name: 'the outreach pause, re-checked inside sendAsSender (held)', arrange: () => {
    const { OutreachPausedError } = jest.requireActual('../services/outreachPause');
    jest.requireMock('../services/outreachPause').assertOutreachNotPaused.mockImplementation(async (_ids: unknown, who: string) => { if (who !== 'sequence') throw new OutreachPausedError(String(who)); });
  }, main: { exits: [], hold: 'keep_hold', sent: false } },
  { name: 'the mailbox daily limit is used up (held to midnight)', arrange: () => {
    jest.spyOn(jest.requireActual('../services/directSendCap'), 'reserveMailboxSends').mockResolvedValue({ ok: false, reason: 'limit', limit: 1, mailbox: MAILBOX, needed: 1, counterId: 'c1' });
  }, main: { exits: [], hold: 'any', sent: false } },
  { name: 'the lead has no address any more (the step is skipped, not sent)', arrange: () => {
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: '' });
  }, main: { exits: [], hold: undefined, sent: false } },
];

describe('the same input with and without the Spam check gives main\'s outcome whenever main produces one (ENG-3401)', () => {
  const { getStop } = jest.requireActual('../services/outreachStopStore');
  async function run(arrange: Scenario['arrange'], withCheck: boolean, pre?: () => void) {
    setup();
    pre?.();
    await step1Sent();
    await arrange();
    spamBox = [spam()]; // a proven Spam reply sits in the mailbox either way; "without" is what main sees: the check never answers
    if (!withCheck) jest.spyOn(spamCheck, 'findProvenSpamReply').mockResolvedValue(null);
    await processDueEnrollments().catch(() => undefined);
    const result = {
      exits: db.exitEnrollment.mock.calls.map((c) => [c[1], (c[4] as any)?.cause ?? null]),
      holds: db.snoozeEnrollment.mock.calls.map((c) => c[2] ?? c[3] ?? null),
      sent: mockSend.mock.calls.length === 2,
      marked: (crmDb.updateLead as jest.Mock).mock.calls.length > 0,
      stop: (await getStop(SCOPE, LEAD))?.kind ?? null,
      advanced: db.advanceEnrollment.mock.calls.map((c) => [c[1], c[4]]),
      spamCalls: spamCalls().length,
    };
    jest.restoreAllMocks(); // the spies of this run (the next run sets up afresh)
    return result;
  }

  it.each(scenarios.map((s) => [s.name, s] as const))('%s', async (_n, s) => {
    const withCheck = await run(s.arrange, true, s.pre);
    const without = await run(s.arrange, false, s.pre);
    expect(withCheck).toEqual(without);
    expect(withCheck.exits).toEqual(s.main.exits);
    expect(withCheck.sent).toBe(s.main.sent);
    if (s.main.hold === undefined) expect(withCheck.holds).toEqual([]);
    else if (s.main.hold === 'any') expect(withCheck.holds).toHaveLength(1);
    else expect(withCheck.holds).toEqual([s.main.hold]);
    expect(withCheck.marked).toBe(!!s.main.marked);
    expect(withCheck.stop).toBe(s.main.stop ?? null);
    expect(withCheck.spamCalls).toBe(0); // main produced an outcome before any send: Spam was never read
  });

  it('control: where main SENDS step 2, the check is the one difference (engagement instead of the send)', async () => {
    const withCheck = await run(() => undefined, true);
    const without = await run(() => undefined, false);
    expect(without).toMatchObject({ exits: [], holds: [], sent: true, marked: false, stop: null });
    expect(withCheck).toMatchObject({ exits: [['engagement', 'reply']], holds: [], sent: false, marked: false, stop: null, spamCalls: 1 });
  });
});

describe('r1 with two sends: a Spam reply to step 1 and the lead\'s inbox "Please stop emailing me." to step 2 (ENG-3401)', () => {
  it.each([[true], [false]])('Spam message present: %s -> unsubscribed, do-not-contact, asked_to_stop, as main', async (withSpam) => {
    useMarkMode();
    recentEnrollment();
    await step1Sent();
    await processDueEnrollments(); // step 2
    expect(mockSend).toHaveBeenCalledTimes(2);
    db.exitEnrollment.mockClear(); mockList.mockClear();
    spamBox = withSpam ? [spam({}, undefined, { id: 'gm-s1' })] : [];
    inboxFinds = [mail(['INBOX'], { 'In-Reply-To': `<${OUT2_ID}>` }, 'Please stop emailing me.', { id: 'gm-i2' })];
    await processDueEnrollments();
    expect(db.exitEnrollment).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
    expect(crmDb.updateLead).toHaveBeenCalled();
    expect(await jest.requireActual('../services/outreachStopStore').getStop(SCOPE, LEAD)).toMatchObject({ kind: 'asked_to_stop', replyId: 'gm-i2' });
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(spamCalls()).toHaveLength(0);
  });
});

// ── 5. Fail-open: errors and timeouts never change main's outcome ─────────────────────────────────

describe('a failed or slow Spam read sends exactly as main: no hold, no mailbox marked down (ENG-3401)', () => {
  /** After the failing pass, step 3 is read normally on the next pass: the mailbox was not marked down (main reads the conversation again, no hold). */
  async function nextPassReadsNormally() {
    mockThreadGet.mockClear(); db.snoozeEnrollment.mockClear();
    spamBox = [];
    mockList.mockImplementation(async ({ q }: { q: string }) => ({ data: { messages: (isSpamQuery(q) ? spamBox : inboxFinds).map((m) => ({ id: m.id, threadId: m.threadId })) } }));
    await processDueEnrollments();
    expect(mockThreadGet).toHaveBeenCalled();
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(3);
  }

  it.each([
    ['the Spam list fails', () => mockList.mockImplementation(async ({ q }: { q: string }) => {
      if (isSpamQuery(q)) throw Object.assign(new Error(`backend error for ${LEAD}`), { response: { status: 500 } });
      return { data: { messages: inboxFinds.map((m) => ({ id: m.id, threadId: m.threadId })) } };
    })],
    ['the Spam list is rate limited (429)', () => mockList.mockImplementation(async ({ q }: { q: string }) => {
      if (isSpamQuery(q)) throw Object.assign(new Error('quota'), { response: { status: 429 } });
      return { data: { messages: inboxFinds.map((m) => ({ id: m.id, threadId: m.threadId })) } };
    })],
    ['the Spam message was purged between the list and the read', () => {
      spamBox = [spam()];
      const real = mockMessageGet.getMockImplementation()!;
      mockMessageGet.mockImplementation(async (a: any) => { if (a.id === 'gm-9') throw new Error('Requested entity was not found.'); return real(a); });
    }],
    ['the read of our own send fails', () => {
      spamBox = [spam()];
      const real = mockMessageGet.getMockImplementation()!;
      mockMessageGet.mockImplementation(async (a: any) => { if (a.id === 'gm-1' && a.format === 'metadata') throw new Error('backend error'); return real(a); });
    }],
  ])('%s: step 2 sent, no exit, no hold, no throw; the address never logged', async (_n, arrange) => {
    await step1Sent();
    arrange();
    await processDueEnrollments();
    expect(step2Sent()).toBe(true);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    expect(db.releaseEnrollmentClaim).not.toHaveBeenCalled();
    expect(logged()).toContain('Spam check failed');
    expect(logged()).not.toContain(LEAD);
    await nextPassReadsNormally();
  });

  it('the Spam list never answers: after the check\'s own 10 s deadline step 2 is sent, no hold, mailbox not marked down', async () => {
    await step1Sent();
    mockList.mockImplementation(async ({ q }: { q: string }) => {
      if (isSpamQuery(q)) return new Promise(() => undefined); // hangs
      return { data: { messages: inboxFinds.map((m) => ({ id: m.id, threadId: m.threadId })) } };
    });
    const started = Date.now();
    await processDueEnrollments();
    expect(Date.now() - started).toBeGreaterThanOrEqual(spamCheck.SPAM_REPLY_CHECK_TIMEOUT_MS - 50);
    expect(Date.now() - started).toBeLessThan(spamCheck.SPAM_REPLY_CHECK_TIMEOUT_MS + 5000);
    expect(step2Sent()).toBe(true);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    expect(logged()).toContain('Spam check timed out');
    await nextPassReadsNormally();
  }, 30_000);

  it('findProvenSpamReply with a mailbox that throws synchronously or rejects returns null and never throws', async () => {
    const e = { enrollmentId: 'e1', userId: 'user-1', enrolledAt: ENROLLED, emailSends: [{ provider: 'gmail', accountId: MAILBOX, messageId: 'gm-1', to: LEAD }] } as any;
    const boom = { listSpamFrom: () => { throw new Error('sync'); }, getMessageHeaders: jest.fn() } as any;
    await expect(spamCheck.findProvenSpamReply(e, { mailbox: boom })).resolves.toBeNull();
    const reject = { listSpamFrom: jest.fn().mockRejectedValue(new Error('x')), getMessageHeaders: jest.fn() } as any;
    await expect(spamCheck.findProvenSpamReply(e, { mailbox: reject })).resolves.toBeNull();
    const slow = { listSpamFrom: () => new Promise(() => undefined), getMessageHeaders: jest.fn() } as any;
    await expect(spamCheck.findProvenSpamReply(e, { mailbox: slow, timeoutMs: 20 })).resolves.toBeNull();
  });
});

// ── 6. Nothing else reads Spam ─────────────────────────────────────────────────────────────────────

describe('the stop rule, do-not-contact and the opt-out readers still ignore Spam (ENG-3401)', () => {
  it('a proven Spam reply that asks to stop (mark mode) marks nobody and writes no stop; a sequence ending on a reply ends as a plain reply', async () => {
    useMarkMode();
    await step1Sent();
    spamBox = [spam({}, 'Please stop emailing me.')];
    await processDueEnrollments();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(await jest.requireActual('../services/outreachStopStore').getStop(SCOPE, LEAD)).toBeNull();
    expect(db.exitEnrollment).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  });

  it('the opt-out sweep and provenOptOutReply keep rejecting a Spam reply', async () => {
    const { sweepGmailOptOuts } = jest.requireActual('../services/gmailOptOutSweep');
    const { provenOptOutReply } = jest.requireActual('../services/dripNativeMailCheck');
    const reply = {
      id: 'r1', isCorrelatedSend: false, fromMailbox: false, from: `Lead <${LEAD}>`, fromHeaders: [`Lead <${LEAD}>`], subject: 'Re: Step 1', labelIds: ['SPAM'], authenticationResults: AUTH,
      headers: { 'in-reply-to': `<${OUR_ID}>` }, bodyText: 'Unsubscribe', receivedAt: '2026-12-02T10:00:00Z',
    };
    const provider = {
      listInboundHeaders: jest.fn().mockResolvedValue([reply]),
      getInboundMessage: jest.fn().mockResolvedValue(reply),
      getSentRecipients: jest.fn().mockResolvedValue({ recipients: [LEAD], subject: 'Step 1', from: MAILBOX, id: 'gm-1' }),
    };
    const result = await sweepGmailOptOuts('user-1', MAILBOX, provider, { after: new Date(ENROLLED), mode: 'mark', stopMode: 'mark', seen: new Set<string>() });
    expect(result).toMatchObject({ scanned: 1, replies: 0, optOuts: 0, flagged: 0 });
    const sent = { id: 'gm-1', isCorrelatedSend: true, fromMailbox: true, from: MAILBOX, subject: 'Step 1', labelIds: ['SENT'], toHeaders: [LEAD], headers: { 'message-id': `<${OUR_ID}>` }, bodyText: '' };
    expect(provenOptOutReply([sent as any, reply as any], LEAD, Date.parse(ENROLLED))).toBeNull();
    expect(provenOptOutReply([sent as any, { ...reply, labelIds: ['INBOX'] } as any], LEAD, Date.parse(ENROLLED))).toMatchObject({ address: LEAD });
  });
});

// ── 7. The Gmail reads and the send hook on their own ──────────────────────────────────────────────

describe('gmailService.listSpamFrom / getMessageHeaders (ENG-3401)', () => {
  const { gmailService } = jest.requireActual('../services/gmailService');
  const refs = (ids: string[]) => ({ data: { messages: ids.map((id) => ({ id, threadId: `t-${id}` })) } });

  it('one in:spam list (Spam included, at most 10) and metadata reads only; no retry on failure', async () => {
    spamBox = Array.from({ length: 12 }, (_, i) => spam({}, 'x', { id: `s${i}` }));
    mockList.mockResolvedValueOnce(refs(spamBox.map((m) => m.id)));
    const out = await gmailService.listSpamFrom('user-1', MAILBOX, { from: LEAD, after: new Date(ENROLLED), max: 50 });
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(mockList.mock.calls[0][0]).toEqual({ userId: 'me', q: SPAM_QUERY, maxResults: 10, includeSpamTrash: true });
    expect(out).toHaveLength(10);
    expect(mockMessageGet.mock.calls.every((c) => c[0].format === 'metadata')).toBe(true);
    expect(out[0].bodyText).toBe('');
    mockList.mockReset();
    mockList.mockRejectedValue(Object.assign(new Error('q'), { response: { status: 429 } }));
    await expect(gmailService.listSpamFrom('user-1', MAILBOX, { from: LEAD, after: new Date(ENROLLED), max: 10 })).rejects.toThrow();
    expect(mockList).toHaveBeenCalledTimes(1);
  });

  it('an address that could carry a search operator is not searched; an aborted signal stops further reads', async () => {
    expect(await gmailService.listSpamFrom('user-1', MAILBOX, { from: 'a b@x.com in:inbox', after: new Date(), max: 10 })).toEqual([]);
    expect(mockList).not.toHaveBeenCalled();
    const c = new AbortController(); c.abort();
    await expect(gmailService.listSpamFrom('user-1', MAILBOX, { from: LEAD, after: new Date(), max: 10 }, c.signal)).rejects.toThrow('aborted');
    expect(mockList).not.toHaveBeenCalled();
  });

  it('getMessageHeaders reads one message as metadata', async () => {
    const m = await gmailService.getMessageHeaders('user-1', MAILBOX, 'gm-1');
    expect(mockMessageGet).toHaveBeenCalledWith({ userId: 'me', id: 'gm-1', format: 'metadata' });
    expect(m.headers['message-id']).toBe(`<${OUR_ID}>`);
  });
});

describe('sendAsSender vetoBeforeDispatch (ENG-3401)', () => {
  const { sendAsSender, SendVetoedError } = jest.requireActual('../services/sendAsSender');
  const sender = { id: 'g1', email: MAILBOX, fromName: 'Owner', senderProvider: 'gmail', connectedAccountId: MAILBOX };
  const params = { to: LEAD, subject: 's', html: '<p>x</p>' };

  it('true stops the send before Gmail is called; false, a rejection or a synchronous throw sends', async () => {
    await expect(sendAsSender('user-1', sender, { ...params, vetoBeforeDispatch: async () => true })).rejects.toBeInstanceOf(SendVetoedError);
    expect(mockSend).not.toHaveBeenCalled();
    for (const veto of [async () => false, async () => { throw new Error('x'); }, () => { throw new Error('sync'); }]) {
      await sendAsSender('user-1', sender, { ...params, vetoBeforeDispatch: veto as any });
    }
    expect(mockSend).toHaveBeenCalledTimes(3);
  });
});
