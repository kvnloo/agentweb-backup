/**
 * ENG-3401 — a lead's reply that Gmail filed in Spam was never seen by the drip worker: the mailbox search for the lead's mail excluded Spam, and the sent conversation
 * (read 1) does not hold a reply that changed the subject. The search now lists Spam, and a Spam message found ONLY by that search counts as a reply for the sequence's own
 * exit on a reply when it is proven (answers the exact email this enrollment sent, written by the lead's own address, authenticated for the lead's domain, and not a bounce,
 * an automatic reply or a receipt). Everything else is read exactly as before.
 *
 * Runs the REAL worker, dripNativeMailCheck, gmailService and the stop rule. Only the Google client and storage are faked.
 */

const mockSend = jest.fn();
const mockThreadGet = jest.fn();
const mockList = jest.fn();
const mockMessageGet = jest.fn();
const mockGetAccountById = jest.fn();

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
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
    // ENG-3401 B1-M: the problem noted on the sequence, and the owner email about it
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
import { crmDb, orgDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { settingsService } from '../services/settingsService';

const db = dripSequenceDb as jest.Mocked<typeof dripSequenceDb>;
const LEAD = 'lead@contractor.com';
const MAILBOX = 'owner@gmail.com';

const b64 = (s: string) => Buffer.from(s).toString('base64url');
const header = (h: Record<string, string>) => Object.entries(h).map(([name, value]) => ({ name, value }));

const outbound = {
  id: 'gm-1',
  threadId: 'th-1',
  labelIds: ['SENT'],
  internalDate: String(Date.parse('2026-12-01T10:00:00Z')),
  payload: {
    mimeType: 'text/html',
    headers: header({ From: MAILBOX, To: LEAD, Subject: 'Step 1', 'Message-ID': '<out-1@mail.gmail.com>' }),
    body: { data: b64('<p>hello</p>') },
  },
};
const inbound = (headers: Record<string, string>, body: string, extra: Record<string, unknown> = {}) => ({
  id: 'gm-2',
  threadId: 'th-1',
  labelIds: ['INBOX'],
  internalDate: String(Date.parse('2026-12-02T10:00:00Z')),
  payload: {
    mimeType: 'text/plain',
    headers: header({ From: `Lead <${LEAD}>`, Subject: 'Re: Step 1', 'In-Reply-To': '<out-1@mail.gmail.com>', ...headers }),
    body: { data: b64(body) },
  },
  ...extra,
});

let enrollment: any;
const sequence = (onEmailEngagement: string[] = ['replied']) => ({
  sequenceId: 'seq-1',
  userId: 'user-1',
  status: 'active',
  exitConditions: { onEmailEngagement, onUnsubscribe: true },
  steps: [1, 2, 3].map((n) => ({
    stepId: `s${n}`, stepNumber: n, delayDays: 0, channel: 'email', subject: `Step ${n}`, bodyHtml: '<p>hello</p>',
  })),
});

beforeEach(() => {
  jest.resetAllMocks();
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([]); // ENG-3401: the address lookup before a step finds no other lead
  // ENG-3401: the do-not-contact guard reads list owners in one batch; answered from the getLeadListById mock each test sets.
  (crmDb.getLeadListOwners as jest.Mock).mockImplementation(async (ids: string[]) => new Map(await Promise.all(ids.map(async (id) => [id, ((await crmDb.getLeadListById(id)) as any)?.userId || undefined] as const))));
  require('../services/dripNativeMailCheck').__resetNativeMailOutagesForTests();
  // ENG-3401: an outreach send is recorded in the outreach store, and the reply-stop setting is kept a minute: an in-memory table, and a fresh read per test.
  jest.requireActual('../services/outreachStopStore').setOutreachStoreClient(jest.requireActual('../services/__tests__/helpers/fakeOutreachStoreClient').fakeOutreachStoreClient());
  jest.requireActual('../services/replyOptOutMode').resetReplyStopModeCache();
  const { google } = jest.requireMock('googleapis');
  google.auth.OAuth2.mockImplementation(() => ({ setCredentials: jest.fn() }));
  google.gmail.mockImplementation(() => ({
    users: { messages: { send: mockSend, list: mockList, get: mockMessageGet }, threads: { get: mockThreadGet } },
  }));
  jest.requireMock('../config/integrations').getGmailConfig.mockResolvedValue({ clientId: 'c', clientSecret: 's' });
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});

  enrollment = {
    enrollmentId: 'e1', sequenceId: 'seq-1', userId: 'user-1', listId: 'list-1', leadId: 'lead-1',
    leadEmail: LEAD, currentStep: 0, status: 'active', enrolledAt: '2026-12-01T00:00:00.000Z',
  };
  db.getAllDueEnrollments.mockImplementation(async () => (enrollment.status === 'active' ? [{ ...enrollment }] : []));
  db.claimEnrollment.mockResolvedValue(true);
  db.renewEnrollmentClaim.mockResolvedValue(true); // ENG-3261: this pass still holds the enrollment right before its send
  db.releaseEnrollmentClaim.mockResolvedValue(undefined);
  db.snoozeEnrollment.mockResolvedValue(true);
  db.completeEnrollment.mockResolvedValue(true);
  db.exitEnrollment.mockImplementation(async (_id, reason) => { enrollment.status = 'exited'; enrollment.exitReason = reason; return true; });
  // Stores what the worker records about a delivered send, as the real table would.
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
    settingValue: JSON.stringify({
      senders: [{ id: 'g1', email: MAILBOX, fromName: 'Owner', senderType: 'gmail', connectedAccountId: MAILBOX }],
      defaultSenderId: 'g1',
    }),
  });
  // the sender settings read the same either way; the reply mode has no stored value (= detect)
  (settingsService.getSettingConsistent as jest.Mock).mockImplementation(async (name: string) => (name === 'reply_opt_out_mode' ? null : settingsService.getSetting(name)));
  mockGetAccountById.mockImplementation(async (accountId: string, userId: string, platform: string) =>
    accountId === MAILBOX && userId === 'user-1' && platform === 'gmail'
      ? { config: { email: MAILBOX, access_token: 't', token_expires_at: Date.now() + 3_600_000, granted_scopes: ['gmail.send', 'gmail.readonly'] } }
      : null);
  mockSend.mockResolvedValue({ data: { id: 'gm-1', threadId: 'th-1' } });
  mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound] } });
  mockList.mockResolvedValue({ data: {} });
});

afterEach(() => jest.restoreAllMocks());

/** Step 1 goes out through Gmail, then step 2 comes due. */
async function sendStep1ThenRunStep2() {
  await processDueEnrollments();
  expect(mockSend).toHaveBeenCalledTimes(1);
  return processDueEnrollments();
}

// ── What the search finds ──────────────────────────────────────────────────

const AUTH = 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b; spf=pass smtp.mailfrom=lead@contractor.com; dmarc=pass (p=NONE) header.from=contractor.com';
const OUR_ID = 'out-1@mail.gmail.com';
const SENT_AT_S = Math.floor(Date.parse('2026-12-01T00:00:00.000Z') / 1000);

/** A message of the mailbox as Gmail returns it from a search (and from a conversation), written by the lead unless `headers` says otherwise. A `null` header is left out. */
const mail = (labelIds: string[], headers: Record<string, string | null> = {}, body = 'Yes, call me Friday.', extra: { id?: string; more?: [string, string][]; at?: string } = {}) => {
  const all: Record<string, string | null> = {
    From: `Lead <${LEAD}>`, To: MAILBOX, Subject: 'Re: [EXTERNAL] Step 1', 'In-Reply-To': `<${OUR_ID}>`, 'Authentication-Results': AUTH, ...headers,
  };
  return {
    id: extra.id ?? 'gm-9',
    threadId: 'th-9',
    labelIds,
    internalDate: String(Date.parse(extra.at ?? '2026-12-02T10:00:00Z')),
    payload: {
      mimeType: 'text/plain',
      headers: [...header(Object.fromEntries(Object.entries(all).filter(([, v]) => v !== null) as [string, string][])), ...(extra.more ?? []).map(([name, value]) => ({ name, value }))],
      body: { data: b64(body) },
    },
  };
};
const spam = (headers: Record<string, string | null> = {}, body?: string, extra?: { id?: string; more?: [string, string][]; at?: string }) => mail(['SPAM'], headers, body, extra);

/** The search for the lead's mail returns these (the sent conversation holds only our email). */
const searchFinds = (...messages: any[]) => {
  mockList.mockResolvedValue({ data: { messages: messages.map((m) => ({ id: m.id, threadId: m.threadId })) } });
  mockMessageGet.mockImplementation(async ({ id }: { id: string }) => ({ data: messages.find((m) => m.id === id) }));
};
const threadWith = (...messages: any[]) => mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, ...messages] } });
const step2Sent = () => mockSend.mock.calls.length === 2;
const logged = () => (console.log as jest.Mock).mock.calls.map((c) => c.join(' ')).join('\n');

describe('a proven reply in Gmail Spam ends the enrollment (ENG-3401)', () => {
  it('a) searches Spam too: the query drops -in:spam only, and still reads Trash', async () => {
    searchFinds(spam());
    await sendStep1ThenRunStep2();
    expect(mockList.mock.calls[0][0].q).toBe(`from:${LEAD} after:${SENT_AT_S} -in:sent -in:drafts`);
    expect(mockList.mock.calls[0][0]).toMatchObject({ maxResults: 10, includeSpamTrash: true });
  });

  it('a) a reply from the lead in Spam that answers our email and passes the lead\'s authentication ends the enrollment, with nothing sent and nothing else written', async () => {
    searchFinds(spam());
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement'); // as a reply in the inbox ends it: no cause, no stop row
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(await jest.requireActual('../services/outreachStopStore').getStop('user:user-1', LEAD)).toBeNull();
    // one count line, with Gmail ids only: never an address or any of the text
    expect(logged()).toContain('spamRepliesCounted=1 (gm-9) spamRepliesIgnored=0');
    expect(logged()).not.toContain(LEAD);
    expect(logged()).not.toContain('Friday');
  });

  it('a) an image-only reply (nothing readable of its own) counts too: stopping is the safe reading, as in the inbox', async () => {
    searchFinds(spam({}, ''));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
  });

  it('b) a Spam message that cites our email but is not written by the lead is ignored (a forwarder, a second address, a forged From)', async () => {
    for (const from of ['Boss <boss@contractor.com>', `"x<${LEAD}>"@evil.example`]) {
      searchFinds(spam({ From: from }));
      await sendStep1ThenRunStep2();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(step2Sent()).toBe(true);
      expect(logged()).toContain('spamRepliesCounted=0 spamRepliesIgnored=1 (gm-9)');
      enrollment = { ...enrollment, status: 'active', currentStep: 0, emailSends: undefined, lastEmailSentAt: undefined }; mockSend.mockClear(); // the next sender, from the start
    }
  });

  it('b) two From headers: no known sender, ignored', async () => {
    searchFinds(spam({}, undefined, { more: [['From', 'eve@evil.example']] }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it.each([
    ['dmarc fails', { 'Authentication-Results': AUTH.replace('dmarc=pass', 'dmarc=fail') }],
    ['dmarc passes for another domain', { 'Authentication-Results': AUTH.replace('header.from=contractor.com', 'header.from=evil.example') }],
    ['no authentication result at all', { 'Authentication-Results': null }],
    ['an authentication result the receiving server did not write', { 'Authentication-Results': 'forged' }],
  ])('c) a Spam message from the lead that cites our email is ignored when %s (an unauthenticated real reply stays missed, as today)', async (_n, headers) => {
    searchFinds(spam(headers));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
    expect(logged()).toContain('spamRepliesCounted=0 spamRepliesIgnored=1 (gm-9)');
  });

  it.each([
    ['an older email', { 'In-Reply-To': '<out-0@mail.gmail.com>' }],
    ['a longer id that contains ours', { 'In-Reply-To': `<x${OUR_ID}>` }],
    ['an id that has ours as its start', { 'In-Reply-To': `<${OUR_ID}.evil.example>` }],
    ['another email, with ours only in References', { 'In-Reply-To': '<other@x>', References: `<${OUR_ID}> <other@x>` }],
    ['no email at all', { 'In-Reply-To': null }],
    ['ours only in a header that is not In-Reply-To or References', { 'In-Reply-To': null, 'X-Original-Message-ID': `<${OUR_ID}>` }],
  ])('d) a Spam message from the lead that answers %s, not ours, is ignored', async (_n, headers) => {
    searchFinds(spam(headers));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it.each([
    ['an Auto-Submitted header', { 'Auto-Submitted': 'auto-replied' }, 'I will get back to you.'],
    ['an Automatic reply: subject', { Subject: 'Automatic reply: Step 1' }, 'Back on Monday.'],
    ['an Out of Office: subject', { Subject: 'Out of Office: Step 1' }, 'Back on Monday.'],
    ['a read receipt subject with no words of their own', { Subject: 'Read: Step 1' }, ''],
  ])('e) a Spam auto-reply or receipt that answers our email (%s) is ignored', async (_n, headers, body) => {
    searchFinds(spam(headers, body));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('e) a person\'s own words that begin like an out-of-office note are a reply (the same reading as in the inbox)', async () => {
    searchFinds(spam({ Subject: 'Re: Out of office until Monday - interested though' }, 'Interested. Call me next week.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
  });

  it.each([
    ['a mail-daemon notice', { From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', Subject: 'Delivery Status Notification (Failure)', 'X-Failed-Recipients': LEAD }],
    ['the lead\'s own address with a delivery report on it', { 'Content-Type': 'multipart/report; report-type=delivery-status', Subject: 'Delivery Status Notification (Failure)' }],
    ['a postmaster notice', { From: 'postmaster@contractor.com', Subject: 'Undeliverable: Step 1' }],
  ])('f) a Spam message that looks like a bounce (%s) is ignored: no exit, no bounce, nobody marked do-not-contact', async (_n, headers) => {
    searchFinds(spam(headers, 'Your message was not delivered. Final-Recipient: rfc822; lead@contractor.com\nAction: failed\nStatus: 5.1.1'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('i) a Spam message of ours (a copy in the mailbox of what we sent) is ignored', async () => {
    searchFinds(spam({ From: MAILBOX }, 'Just bumping this.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('j) a reply with no In-Reply-To follows the LAST id of its References, as answeredMessageId reads it', async () => {
    searchFinds(spam({ 'In-Reply-To': null, References: `<root@x> <${OUR_ID}>` }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
  });

  it('j) ... and not an earlier id of it: a reply further down a longer conversation answers something else', async () => {
    searchFinds(spam({ 'In-Reply-To': null, References: `<${OUR_ID}> <later@x>` }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('j) an In-Reply-To wins over References: a reply that answers another email but lists ours in References is ignored', async () => {
    searchFinds(spam({ 'In-Reply-To': '<other@x>', References: `<${OUR_ID}> <other@x>` }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });

  it('c) a sender-written Authentication-Results BELOW Google\'s is never read: only the first header counts (Google says fail, the forged one says pass)', async () => {
    searchFinds(spam({ 'Authentication-Results': AUTH.replace('dmarc=pass', 'dmarc=fail') }, undefined, { more: [['Authentication-Results', AUTH]] }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
    expect(logged()).toContain('spamRepliesCounted=0 spamRepliesIgnored=1 (gm-9)');
  });

  it.each([
    ['DKIM alone, signed by the lead\'s own domain', 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b'],
    ['SPF alone, with the lead\'s own address as the envelope sender', 'mx.google.com; spf=pass smtp.mailfrom=lead@contractor.com'],
  ])('c) with no DMARC result, %s is a proof on the Spam path too (the DKIM and SPF rules of optOutReply, unchanged)', async (_n, authenticationResults) => {
    searchFinds(spam({ 'Authentication-Results': authenticationResults }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['DKIM alone, signed by another domain', 'mx.google.com; dkim=pass header.i=@evil.example header.s=s header.b=b'],
    ['DKIM alone, that failed', 'mx.google.com; dkim=fail header.i=@contractor.com header.s=s header.b=b'],
    ['SPF alone, for another domain', 'mx.google.com; spf=pass smtp.mailfrom=lead@evil.example'],
    ['SPF alone, that failed', 'mx.google.com; spf=fail smtp.mailfrom=lead@contractor.com'],
  ])('c) ... but %s is not', async (_n, authenticationResults) => {
    searchFinds(spam({ 'Authentication-Results': authenticationResults }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('b) a quoted display name that holds the lead\'s address in front of another real address is not the lead (a display name makes no sender)', async () => {
    searchFinds(spam({ From: `"${LEAD}" <eve@evil.example>` }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
    expect(logged()).toContain('spamRepliesCounted=0 spamRepliesIgnored=1 (gm-9)');
  });

  it.each([
    ['<ours> <x>: the first id is ours', `<${OUR_ID}> <x@x>`, true],
    ['<x> <ours>: the first id is another email, ours is only further down', `<x@x> <${OUR_ID}>`, false],
  ])('d) an In-Reply-To with several ids answers the FIRST of them (%s)', async (_n, inReplyTo, exits) => {
    searchFinds(spam({ 'In-Reply-To': inReplyTo }));
    await sendStep1ThenRunStep2();
    if (exits) expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    else { expect(db.exitEnrollment).not.toHaveBeenCalled(); expect(step2Sent()).toBe(true); }
  });

  it('d) a Message-ID that differs from ours only in case is not ours: the match is exact and case-sensitive, and a reply that quotes our id differently stays missed, as today', async () => {
    searchFinds(spam({ 'In-Reply-To': `<${OUR_ID.toUpperCase()}>` }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('l) a sequence that does not end on a reply keeps going: the proven reply is counted in the log and does nothing else', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    searchFinds(spam());
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(logged()).toContain('spamRepliesCounted=1 (gm-9)');
  });

  it('l) a sequence whose reply exit is for another event keeps going too', async () => {
    db.getSequence.mockResolvedValue(sequence(['clicked']) as any);
    searchFinds(spam());
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('the reply that answers the email of THIS send ends it, whichever step it was: each send is read with its own Message-ID', async () => {
    const outbound3 = { ...outbound, id: 'gm-3', threadId: 'th-3', payload: { ...outbound.payload, headers: header({ From: MAILBOX, To: LEAD, Subject: 'Step 2', 'Message-ID': '<out-3@mail.gmail.com>' }) } };
    const twoSends = async (cites: string) => {
      mockSend.mockReset();
      mockSend.mockResolvedValueOnce({ data: { id: 'gm-1', threadId: 'th-1' } }).mockResolvedValueOnce({ data: { id: 'gm-3', threadId: 'th-3' } });
      mockThreadGet.mockImplementation(async ({ id }: { id: string }) => ({ data: { id, messages: [id === 'th-1' ? outbound : outbound3] } }));
      searchFinds(spam({ 'In-Reply-To': `<${cites}>` }));
      enrollment = { ...enrollment, status: 'active', currentStep: 0, emailSends: undefined, lastEmailSentAt: undefined }; db.exitEnrollment.mockClear();
      await processDueEnrollments(); // step 1 (the search finds the reply in Spam already, but nothing is recorded yet: the first pass sends)
      await processDueEnrollments(); // step 2
    };
    // the reply answers step 1's email: the pass for send #1 counts it (so step 2 is never sent)
    await twoSends(OUR_ID);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    expect(mockSend).toHaveBeenCalledTimes(1);
    // it answers neither
    await twoSends('out-9@mail.gmail.com');
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(2);
    // it answers step 2's email: send #1's pass ignores it, send #2's pass counts it
    db.exitEnrollment.mockClear();
    mockThreadGet.mockImplementation(async ({ id }: { id: string }) => ({ data: { id, messages: [id === 'th-1' ? outbound : outbound3] } }));
    searchFinds(spam({ 'In-Reply-To': '<out-3@mail.gmail.com>' }));
    await processDueEnrollments();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    expect(logged()).toContain('send #1: spamRepliesCounted=0 spamRepliesIgnored=1 (gm-9)');
    expect(logged()).toContain('send #2: spamRepliesCounted=1 (gm-9) spamRepliesIgnored=0');
  });
});

describe('what is read as before (ENG-3401: nothing that counted as a reply, or did not, changes)', () => {
  it('g) a Spam message in the sent conversation counts exactly as on main: with no proof at all (no authentication, no citation)', async () => {
    threadWith(mail(['SPAM'], { 'Authentication-Results': null, 'In-Reply-To': null }, 'Yes please.', { id: 'gm-2' }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(logged()).not.toContain('spamReplies'); // nothing was found only by the search
  });

  it('g) ... and when the search lists the same message too, it is the conversation\'s: counted once, not held to the search proof', async () => {
    const m = mail(['SPAM'], { 'Authentication-Results': null }, 'Yes please.', { id: 'gm-2' });
    threadWith(m);
    searchFinds(m);
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    expect(logged()).not.toContain('spamReplies');
  });

  it('g) a Spam auto-reply in the sent conversation is still not a reply (as on main)', async () => {
    threadWith(mail(['SPAM'], { 'Auto-Submitted': 'auto-replied' }, 'Away.', { id: 'gm-2' }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it.each([
    ['an inbox reply that cites our email, with no authentication result', mail(['INBOX'], { 'Authentication-Results': null }), true, undefined],
    ['an inbox reply from the lead that changed the subject and cites nothing (a fresh "please stop")', mail(['INBOX'], { 'In-Reply-To': null, 'Authentication-Results': null }, 'Please stop emailing me.'), true, undefined],
    ['an inbox reply from the lead that answers some other email, of an enrollment that began before send ids were kept (the legacy rule: it still counts)', mail(['INBOX'], { 'In-Reply-To': '<other@x>', 'Authentication-Results': null }), true, undefined],
    ['an inbox reply from the lead that answers some other email (a newsletter, another sequence), of a recent enrollment', mail(['INBOX'], { 'In-Reply-To': '<other@x>', 'Authentication-Results': null }), false, '2026-12-18T00:00:00.000Z'],
    ['an inbox auto-reply', mail(['INBOX'], { 'Auto-Submitted': 'auto-replied' }, 'Away.'), false, undefined],
    ['an inbox message with a list header', mail(['INBOX'], { 'In-Reply-To': null, 'List-Unsubscribe': '<mailto:x@y>' }, 'News.'), false, '2026-12-18T00:00:00.000Z'],
  ])('h) a search result outside Spam counts exactly as on main: %s', async (_n, message, exits, enrolledAt) => {
    if (enrolledAt) { enrollment.enrolledAt = enrolledAt; db.getSequence.mockResolvedValue({ ...sequence(), allowUnvalidated: true } as any); } // a recent enrollment: the address-validation gate (ENG-3401) is for another suite
    searchFinds(message);
    await sendStep1ThenRunStep2();
    if (exits) expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    else { expect(db.exitEnrollment).not.toHaveBeenCalled(); expect(step2Sent()).toBe(true); }
    expect(logged()).not.toContain('spamReplies'); // the Spam rules were not asked
  });

  it('i) a message in Trash counts exactly as on main (the owner deleting a reply unread is still the lead answering): with no authentication result', async () => {
    searchFinds(mail(['TRASH'], { 'Authentication-Results': null }));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    expect(logged()).not.toContain('spamReplies');
  });

  it('i) ... and a Trash auto-reply does not', async () => {
    searchFinds(mail(['TRASH'], { 'Auto-Submitted': 'auto-replied' }, 'Away.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });

  it('a lead who never wrote, or wrote only mail that is not a reply, still gets step 2 (control)', async () => {
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(true);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });
});

/** reply_opt_out_mode and reply_stops_outreach_mode at mark, and the lead known in the CRM (so a request to stop writes do-not-contact and the stop row). */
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

describe('the stop rule and the opt-out reader still ignore Spam (ENG-3401, reply_stops_outreach_mode and reply_opt_out_mode at mark)', () => {
  const { getStop } = jest.requireActual('../services/outreachStopStore');
  const SCOPE = 'user:user-1';
  beforeEach(useMarkMode);

  it('control: the same request to stop, as an inbox reply of the conversation, marks the lead and writes the stop (so the setup below would show a write)', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    threadWith(mail(['INBOX'], {}, 'Please stop emailing me.', { id: 'gm-2' }));
    await sendStep1ThenRunStep2();
    expect(crmDb.updateLead).toHaveBeenCalled();
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ kind: 'asked_to_stop', replyId: 'gm-2' });
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
  });

  it('a proven Spam reply that asks to stop marks nobody and writes no stop; a sequence set to end on a reply ends as a plain reply, with no cause', async () => {
    searchFinds(spam({}, 'Please stop emailing me.'));
    await sendStep1ThenRunStep2();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    expect(db.exitEnrollment).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement'); // exactly two arguments: no reply_rule cause
  });

  it('a proven Spam reply that asks to stop does not end a sequence that is not set to end on a reply (a stop would have; Spam is not read for one)', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    searchFinds(spam({}, 'Please stop emailing me.'));
    await sendStep1ThenRunStep2();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('the opt-out reader (the inbox sweep) and provenOptOutReply keep rejecting a Spam reply', async () => {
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
    const result = await sweepGmailOptOuts('user-1', MAILBOX, provider, { after: new Date('2026-12-01T00:00:00Z'), mode: 'mark', stopMode: 'mark', seen: new Set<string>() });
    expect(result).toMatchObject({ scanned: 1, replies: 0, optOuts: 0, flagged: 0 });
    expect(provider.getSentRecipients).not.toHaveBeenCalled();
    expect(provider.getInboundMessage).not.toHaveBeenCalled();
    const sent = { id: 'gm-1', isCorrelatedSend: true, fromMailbox: true, from: MAILBOX, subject: 'Step 1', labelIds: ['SENT'], toHeaders: [LEAD], headers: { 'message-id': `<${OUR_ID}>` }, bodyText: '' };
    expect(provenOptOutReply([sent as any, reply as any], LEAD, Date.parse('2026-12-01T00:00:00Z'))).toBeNull();
    expect(provenOptOutReply([sent as any, { ...reply, labelIds: ['INBOX'] } as any], LEAD, Date.parse('2026-12-01T00:00:00Z'))).toMatchObject({ address: LEAD }); // control: the same mail outside Spam is read
  });
});

/**
 * The rule these pin: a proven reply in Spam may only ADD an exit where main has none. It never replaces or pre-empts an outcome main produces for the same enrollment, whichever send it
 * sits on: the Spam search result is only noted while the sends are read, and decided after all of them (and after every exit, bounce and hold main would have produced).
 * Each case runs with the Spam message and without it (what main sees) and expects the same outcome.
 */
describe('a proven Spam reply only adds an exit where main has none: every later send is read first (ENG-3401)', () => {
  const { getStop } = jest.requireActual('../services/outreachStopStore');
  const SCOPE = 'user:user-1';
  const OUT2_ID = 'out-3@mail.gmail.com';
  const LATER = '2026-12-19T10:00:00Z';
  const GOOGLE_AUTH = 'mx.google.com; dkim=pass header.i=@googlemail.com header.s=20230601 header.b=abc; spf=pass smtp.mailfrom=mailer-daemon@googlemail.com';
  const sentMessage = (id: string, threadId: string, subject: string, messageId: string, iso: string) =>
    ({ ...outbound, id, threadId, internalDate: String(Date.parse(iso)), payload: { ...outbound.payload, headers: header({ From: MAILBOX, To: LEAD, Subject: subject, 'Message-ID': `<${messageId}>` }) } });
  const out1 = sentMessage('gm-1', 'th-1', 'Step 1', OUR_ID, '2026-12-18T10:00:00Z');
  const out2 = sentMessage('gm-3', 'th-3', 'Step 2', OUT2_ID, '2026-12-18T11:00:00Z');
  /** A proven Spam reply to step 1's email, or to step 2's. */
  const spamToStep1 = () => spam({}, undefined, { id: 'gm-s1', at: LATER });
  const spamToStep2 = () => spam({ 'In-Reply-To': `<${OUT2_ID}>` }, undefined, { id: 'gm-s2', at: LATER });
  /** The lead's inbox reply asking to stop, to step 1's email or to step 2's. */
  const stopToStep = (id: string, answers: string) => mail(['INBOX'], { 'In-Reply-To': `<${answers}>` }, 'Please stop emailing me.', { id, at: LATER });
  /** A hard bounce of step 2's email, in its own conversation. */
  const bounceOfStep2 = () => ({
    id: 'gm-b2', threadId: 'th-3', labelIds: ['INBOX'], internalDate: String(Date.parse('2026-12-18T12:00:00Z')),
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
  let threads: Record<string, any[]>;

  beforeEach(() => {
    useMarkMode();
    enrollment.enrolledAt = '2026-12-18T00:00:00.000Z'; // after the day send ids were kept: a reply that answers another send's email is not this send's reply
    db.getSequence.mockResolvedValue({ ...sequence(), allowUnvalidated: true } as any);
    threads = { 'th-1': [out1], 'th-3': [out2] };
    mockThreadGet.mockImplementation(async ({ id }: { id: string }) => {
      if (!threads[id]) throw new Error('Requested entity was not found.');
      return { data: { id, messages: threads[id] } };
    });
    mockSend.mockReset();
    mockSend.mockResolvedValueOnce({ data: { id: 'gm-1', threadId: 'th-1' } }).mockResolvedValueOnce({ data: { id: 'gm-3', threadId: 'th-3' } }).mockResolvedValue({ data: { id: 'gm-5', threadId: 'th-5' } });
  });

  /** Steps 1 and 2 go out; the next pass (step 3 due) is the one that reads both sends. */
  async function bothStepsSent() {
    await processDueEnrollments();
    await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  }
  const expectUnsubscribed = async (replyId: string) => {
    expect(db.exitEnrollment).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
    expect(crmDb.updateLead).toHaveBeenCalled(); // do-not-contact
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ kind: 'asked_to_stop', replyId });
    expect(mockSend).toHaveBeenCalledTimes(2);
  };
  const lastHold = () => db.snoozeEnrollment.mock.calls[db.snoozeEnrollment.mock.calls.length - 1];

  it.each([[true], [false]])('a proven Spam reply to step 1 and the lead\'s inbox "Please stop emailing me." to step 2 (Spam message present: %s): unsubscribed, marked do-not-contact, asked_to_stop written', async (withSpam) => {
    await bothStepsSent();
    searchFinds(...(withSpam ? [spamToStep1()] : []), stopToStep('gm-i2', OUT2_ID));
    await processDueEnrollments();
    await expectUnsubscribed('gm-i2');
    if (withSpam) expect(logged()).toContain('send #1: spamRepliesCounted=1 (gm-s1)'); // it was read, and counted, and then outranked
  });

  it.each([[true], [false]])('... and the other way round: the lead\'s inbox "stop" to step 1, a proven Spam reply to step 2 (Spam message present: %s): unsubscribed, the same', async (withSpam) => {
    await bothStepsSent();
    searchFinds(stopToStep('gm-i1', OUR_ID), ...(withSpam ? [spamToStep2()] : []));
    await processDueEnrollments();
    await expectUnsubscribed('gm-i1');
  });

  it.each([[true], [false]])('a proven Spam reply to step 1 and a hard bounce of step 2 (Spam message present: %s): bounced, as main', async (withSpam) => {
    await bothStepsSent();
    threads['th-3'] = [out2, bounceOfStep2()];
    searchFinds(...(withSpam ? [spamToStep1()] : []));
    await processDueEnrollments();
    expect(db.exitEnrollment).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it.each([[true], [false]])('a proven Spam reply to step 1 and a read of step 2 that must be held (Spam message present: %s): held, no exit, nothing sent, nobody marked, as main', async (withSpam) => {
    await bothStepsSent();
    delete threads['th-3']; // Gmail cannot find step 2's conversation
    searchFinds(...(withSpam ? [spamToStep1()] : []));
    await processDueEnrollments();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
    expect(lastHold()[3]).toBe('message_unreadable');
  });

  it.each([[true], [false]])('a proven Spam reply to step 1 and a request to stop on step 2 that cannot be recorded (Spam message present: %s): held until it can be, no exit, as main', async (withSpam) => {
    await bothStepsSent();
    const client = jest.requireActual('../services/__tests__/helpers/fakeOutreachStoreClient').fakeOutreachStoreClient();
    jest.requireActual('../services/outreachStopStore').setOutreachStoreClient(client);
    client.fail.put = { code: 'ProvisionedThroughputExceededException', times: 99 };
    client.fail.update = { code: 'ProvisionedThroughputExceededException', times: 99 };
    searchFinds(...(withSpam ? [spamToStep1()] : []), stopToStep('gm-i2', OUT2_ID));
    await processDueEnrollments();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
    expect(lastHold()[3]).toBe('reply_record_unavailable');
  });

  it('control: the same Spam reply to step 1 with nothing else on step 2 ends the enrollment as a reply (the exit it adds where main has none)', async () => {
    await bothStepsSent();
    searchFinds(spamToStep1());
    await processDueEnrollments();
    expect(db.exitEnrollment).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    expect(mockSend).toHaveBeenCalledTimes(2);
  });
});

describe('a failed read of Spam holds the enrollment, never ends it and never sends (ENG-3401)', () => {
  const news = (id: string, labels: string[]) => ({ data: mail(labels, { From: 'News <news@other.example>', 'In-Reply-To': null, 'Authentication-Results': null }, 'weekly news', { id }) });
  const refs = (ids: string[]) => ({ data: { messages: ids.map((id) => ({ id, threadId: `t-${id}` })) } });

  it('the search outside Spam that runs when the ten newest are full and hold Spam fails: held, no exit, no step 2, and the pass does not throw', async () => {
    const ids = ['gm-s0', ...Array.from({ length: 9 }, (_, i) => `gm-i${i}`)];
    mockList.mockResolvedValueOnce(refs(ids)).mockRejectedValueOnce(new Error('backend error'));
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => news(id, id.startsWith('gm-s') ? ['SPAM'] : ['INBOX']));
    await sendStep1ThenRunStep2();
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(mockList.mock.calls[1][0].q).toContain('-in:spam');
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('a Spam message that Gmail purged between the list and the read: held, no exit, no step 2, and the pass does not throw', async () => {
    mockList.mockResolvedValue(refs(['gm-s0', 'gm-i0']));
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => {
      if (id === 'gm-s0') throw new Error('Requested entity was not found.');
      return news(id, ['INBOX']);
    });
    await sendStep1ThenRunStep2();
    expect(mockMessageGet).toHaveBeenCalledWith(expect.objectContaining({ id: 'gm-s0' }));
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });
});

describe('gmailService.findInboundFrom: Spam is listed, and never crowds out what was listed before (ENG-3401)', () => {
  const { gmailService } = jest.requireActual('../services/gmailService');
  const refs = (ids: string[]) => ({ data: { messages: ids.map((id) => ({ id, threadId: `t-${id}` })) } });
  const labelled = (id: string) => ({ data: mail(id.startsWith('s') ? ['SPAM'] : ['INBOX'], {}, 'x', { id }) });
  const find = () => gmailService.findInboundFrom('user-1', MAILBOX, { from: LEAD, after: new Date('2026-12-01T00:00:00.000Z') });
  const ten = (prefix: string) => Array.from({ length: 10 }, (_, i) => `${prefix}${i}`);

  it('with fewer than ten results, one list call and one read per message; the query has no -in:spam', async () => {
    mockList.mockResolvedValue(refs(['s1', 'i1']));
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => labelled(id));
    const out = await find();
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(mockList.mock.calls[0][0]).toMatchObject({ userId: 'me', q: `from:${LEAD} after:${SENT_AT_S} -in:sent -in:drafts`, maxResults: 10, includeSpamTrash: true });
    expect(out.map((m: any) => m.id)).toEqual(['s1', 'i1']);
    expect(out[0].labelIds).toContain('SPAM');
  });

  it('a full list with Spam in it: the search outside Spam (what was read before) is read as well, and what is listed twice is read once', async () => {
    mockList.mockResolvedValueOnce(refs([...ten('s').slice(0, 8), 'i0', 'i1'])).mockResolvedValueOnce(refs(['i0', 'i1', 'i2', 'i3']));
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => labelled(id));
    const out = await find();
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(mockList.mock.calls[1][0]).toMatchObject({ q: `from:${LEAD} after:${SENT_AT_S} -in:sent -in:drafts -in:spam`, maxResults: 10, includeSpamTrash: true });
    expect(out.map((m: any) => m.id)).toEqual([...ten('s').slice(0, 8), 'i0', 'i1', 'i2', 'i3']);
    expect(mockMessageGet).toHaveBeenCalledTimes(12);
  });

  it('a list that says there is more (a next page token) with Spam in it is treated as full', async () => {
    mockList.mockResolvedValueOnce({ data: { messages: [{ id: 's1', threadId: 't' }], nextPageToken: 'more' } }).mockResolvedValueOnce(refs(['i1']));
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => labelled(id));
    expect((await find()).map((m: any) => m.id)).toEqual(['s1', 'i1']);
    expect(mockList).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a full list with no Spam in it (the search outside Spam would return the same ten)', ten('i')],
    ['a list that is not full', ['s1', 's2', 'i1']],
  ])('%s: no second search', async (_n, ids) => {
    mockList.mockResolvedValue(refs(ids));
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => labelled(id));
    expect(await find()).toHaveLength(ids.length);
    expect(mockList).toHaveBeenCalledTimes(1);
  });

  it('an address that could carry a search operator is not searched at all', async () => {
    expect(await gmailService.findInboundFrom('user-1', MAILBOX, { from: 'a b@x.com in:spam', after: new Date() })).toEqual([]);
    expect(mockList).not.toHaveBeenCalled();
  });
});
