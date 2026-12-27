/**
 * ENG-3401 — a lead who replies to a drip step sent from a connected Gmail/Outlook mailbox kept
 * receiving the sequence. Reply exits were read only from Resend events, and a mailbox-only user
 * has no Resend domain, so the check was skipped entirely.
 *
 * Runs the REAL worker, sendAsSender and gmailService. Only the Google client and storage are faked.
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

const GOOGLE_AUTH = 'mx.google.com; dkim=pass header.i=@googlemail.com header.s=20230601 header.b=abc; spf=pass smtp.mailfrom=mailer-daemon@googlemail.com';
const bounce = (status: string, diagnostic: string, forged = false, replayedTo?: string) => ({
  ...inbound({}, ''),
  payload: {
    mimeType: 'multipart/report',
    headers: header({
      ...(forged ? {} : { 'Authentication-Results': GOOGLE_AUTH }), // the first header: the one Google's own server added
      From: forged ? 'Mail Delivery Subsystem <postmaster@attacker.example>' : 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      Subject: 'Delivery Status Notification (Failure)',
      To: replayedTo ?? MAILBOX, // a genuine notice is addressed to the sender of the email it is about
      'Content-Type': 'multipart/report; report-type=delivery-status',
      'X-Failed-Recipients': LEAD,
    }),
    parts: [
      { mimeType: 'text/plain', body: { data: b64('Your message was not delivered.') } },
      {
        mimeType: 'message/delivery-status',
        parts: [{ mimeType: 'text/plain', body: { data: b64(`Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: ${status}\nDiagnostic-Code: smtp; ${diagnostic}`) } }],
      },
      { mimeType: 'message/rfc822', parts: [{ mimeType: 'text/plain', body: { data: b64('user unknown spam 5.1.1') } }] },
    ],
  },
});

describe('native mailbox reply stops the sequence (ENG-3401)', () => {
  it('suppresses due step 2 after a direct Gmail reply when the user has no Resend domain', async () => {
    mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, inbound({}, 'Yes, call me Friday.')] } });

    const stats = await sendStep1ThenRunStep2();

    expect(mockSend).toHaveBeenCalledTimes(1); // step 2 was never sent
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    expect(stats).toMatchObject({ sent: 0, exited: 1 });
  });

  it('control: sends step 2 when nobody replied', async () => {
    await sendStep1ThenRunStep2();

    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });

  const threadWith = (...messages: any[]) => mockThreadGet.mockResolvedValue({ data: { messages: [outbound, ...messages] } });
  const step2Sent = () => mockSend.mock.calls.length === 2;

  it('records the exact Gmail ids and reads that thread as the sequence owner', async () => {
    await sendStep1ThenRunStep2();

    expect(enrollment.emailSends[0]).toEqual({
      provider: 'gmail', accountId: MAILBOX, messageId: 'gm-1', threadId: 'th-1', to: LEAD,
    });
    expect(mockThreadGet).toHaveBeenCalledWith({ userId: 'me', id: 'th-1', format: 'full' });
    expect(mockGetAccountById.mock.calls.every(([account, user]) => account === MAILBOX && user === 'user-1')).toBe(true);
  });

  it.each([
    ['Auto-Submitted header', { 'Auto-Submitted': 'auto-replied' }, 'I will get back to you.'],
    ['out-of-office subject', { Subject: 'Automatic reply: Step 1' }, 'Back on Monday.'],
  ])('keeps sending after an auto-reply (%s)', async (_n, headers, body) => {
    threadWith(inbound(headers, body));
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(true);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });

  it('still exits when a human reply follows an auto-reply', async () => {
    threadWith(inbound({ 'Auto-Submitted': 'auto-replied' }, 'Away.'), inbound({}, 'Back now, interested.'));
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(false);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  });

  it("ignores the owner's own follow-up in the thread", async () => {
    threadWith(inbound({ From: MAILBOX }, 'Just bumping this.', { labelIds: ['SENT'] }));
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(true);
  });

  it('does not exit on a reply when the sequence has no reply exit', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    threadWith(inbound({}, 'Yes please.'));
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(true);
  });

  it.each([
    ['revoked access', () => mockThreadGet.mockRejectedValue(Object.assign(new Error('insufficient scope'), { response: { status: 403 } }))],
    ['deleted thread', () => mockThreadGet.mockRejectedValue(Object.assign(new Error('not found'), { response: { status: 404 } }))],
    ['empty response', () => mockThreadGet.mockResolvedValue({ data: {} })],
    ['disconnected mailbox', () => mockGetAccountById.mockResolvedValue(null)],
  ])('defers without sending, exiting or advancing on %s', async (_n, breakIt) => {
    await processDueEnrollments();
    breakIt();
    const before = Date.now();

    const stats = await processDueEnrollments();

    expect(step2Sent()).toBe(false);
    expect(stats).toMatchObject({ sent: 0, exited: 0, errors: 1 });
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(enrollment.currentStep).toBe(1);
    const [id, retryAt] = db.snoozeEnrollment.mock.calls[0];
    expect(id).toBe('e1');
    expect(Date.parse(retryAt)).toBeGreaterThan(before);
    expect(db.releaseEnrollmentClaim).not.toHaveBeenCalled(); // would retry every tick
  });

  it('exits as bounced on a hard bounce, even with no reply exit configured', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.'));
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(false);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
  });

  it('a hard bounce also marks every lead of that address do-not-contact (so a re-import or a new enrollment cannot send to it again)', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }, { listId: 'list-2' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockImplementation(async (listId: string) => ({ leadId: listId === 'list-1' ? 'lead-1' : 'lead-9', email: LEAD }));
    (crmDb.updateLead as jest.Mock).mockResolvedValue(undefined);
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
    expect(crmDb.getLeadListsByUserId).toHaveBeenCalledWith('user-1');
    expect(crmDb.updateLead).toHaveBeenCalledTimes(2); // the enrolled row once, the other list once
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-1', 'lead-1', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusUpdatedBy: 'system', contactStatusNote: expect.stringContaining(LEAD) }));
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-2', 'lead-9', expect.objectContaining({ contactStatus: 'do-not-contact' }));
  });

  it('a bounce on a teammate\'s shared list marks the enrolled row and the lists of the list\'s owner, not only the sequence owner\'s', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    enrollment.listId = 'list-t';
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-t', userId: 'user-2' });
    (crmDb.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
    (crmDb.getLeadListsByUserId as jest.Mock).mockImplementation(async (owner: string) => (owner === 'user-1' ? [{ listId: 'list-1' }] : [{ listId: 'list-t' }, { listId: 'list-3' }]));
    (crmDb.getLeadByEmail as jest.Mock).mockImplementation(async (listId: string) => (listId === 'list-1' ? null : { leadId: listId === 'list-t' ? 'lead-1' : 'lead-3', email: LEAD }));
    (crmDb.updateLead as jest.Mock).mockResolvedValue(undefined);
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
    expect(crmDb.getLeadListsByUserId).toHaveBeenCalledWith('user-2');
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-t', 'lead-1', expect.objectContaining({ contactStatus: 'do-not-contact' }));
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-3', 'lead-3', expect.objectContaining({ contactStatus: 'do-not-contact' }));
    expect(crmDb.updateLead).toHaveBeenCalledTimes(2);
  });

  it('the bounce still ends the enrollment when marking the lead fails every time, after three attempts', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockRejectedValue(new Error('dynamo down'));
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
    expect(crmDb.getLeadListsByUserId).toHaveBeenCalledTimes(3);
  });

  it('a throttled write is retried and the address ends up marked', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([]);
    (crmDb.updateLead as jest.Mock).mockRejectedValueOnce(new Error('throttled')).mockResolvedValue(undefined);
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.'));
    await sendStep1ThenRunStep2();
    expect(crmDb.updateLead).toHaveBeenCalledTimes(2); // first attempt failed, second marked the enrolled row
  });

  it('a notice anyone could have written (not Gmail\'s own) can end the enrollment but never writes the lead off', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.', true));
    await sendStep1ThenRunStep2();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('a genuine Google notice that was addressed to someone else and sent on unchanged (a replay) can end the enrollment but never writes the lead off', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.', false, 'eve@other.example'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('a lead the bounce monitor already wrote off exits its enrollment as bounced, not unsubscribed', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD, contactStatus: 'do-not-contact', contactStatusReason: 'bounced' });
    await processDueEnrollments();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('a bounce that reads like a dead address only from its words still stops the enrollment but does not write the lead off', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
    threadWith(bounce('5.0.0', 'smtp; 550 user unknown'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('a lead\'s reply and a policy rejection mark nobody do-not-contact, even when a matching lead exists', async () => {
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
    // a real reply: the enrollment exits as engagement, nobody is marked
    threadWith(inbound({}, 'Yes, call me Friday.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    // a policy rejection: nothing exits, nobody is marked
    jest.clearAllMocks();
    enrollment = { ...enrollment, status: 'active', currentStep: 0, emailSends: undefined, exitReason: undefined };
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
    threadWith(bounce('5.7.1', '550-5.7.1 Our system has detected that this message is likely unsolicited mail.'));
    await sendStep1ThenRunStep2();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('does not treat a policy rejection as a dead address', async () => {
    threadWith(bounce('5.7.1', '550-5.7.1 Our system has detected that this message is likely unsolicited mail.'));
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(step2Sent()).toBe(true);
  });

  it('defers on a bounce it cannot classify', async () => {
    threadWith(bounce('5.0.0', 'smtp; failure'));
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(false);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
  });

  describe('replies the sent message\'s own thread cannot show', () => {
    it('stops on a reply that changed the subject and so started a new Gmail conversation', async () => {
      mockList.mockResolvedValue({ data: { messages: [{ id: 'gm-9', threadId: 'th-9' }] } });
      mockMessageGet.mockResolvedValue({ data: inbound({ Subject: 'Re: [EXTERNAL] Step 1', 'In-Reply-To': '<out-1@mail.gmail.com>' }, 'Yes please.', { id: 'gm-9', threadId: 'th-9' }) });

      await sendStep1ThenRunStep2();

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
      expect(mockList.mock.calls[0][0].q).toBe(`from:${LEAD} after:${Math.floor(Date.parse('2026-12-01T00:00:00.000Z') / 1000)} -in:sent -in:drafts -in:spam`);
      expect(mockList.mock.calls[0][0].includeSpamTrash).toBe(true); // a message the owner deleted unread-then-trashed is still the lead answering
    });

    it('does not stop on an automatic answer from the lead in a new conversation', async () => {
      mockList.mockResolvedValue({ data: { messages: [{ id: 'gm-9', threadId: 'th-9' }] } });
      mockMessageGet.mockResolvedValue({ data: inbound({ Subject: 'Automatic reply: hello', 'Auto-Submitted': 'auto-replied' }, 'Away.', { id: 'gm-9', threadId: 'th-9' }) });
      await sendStep1ThenRunStep2();
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });

    it('defers, and sends nothing, when the search itself fails', async () => {
      mockList.mockRejectedValue(new Error('quota'));
      await sendStep1ThenRunStep2();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(db.snoozeEnrollment).toHaveBeenCalled();
    });

    it('never searches with an address that could carry search operators', async () => {
      Object.assign(enrollment, { leadEmail: 'a b@x.com) OR (from:boss@y.com' });
      (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: 'a b@x.com) OR (from:boss@y.com' });
      await processDueEnrollments();
      expect(mockList).not.toHaveBeenCalled();
    });
  });

  it('a human reply to a step whose subject contains an out-of-office phrase still stops the sequence', async () => {
    const subject = "Never miss a call when you're out of the office";
    db.getSequence.mockResolvedValue({ ...sequence(), steps: [1, 2, 3].map((n) => ({ stepId: `s${n}`, stepNumber: n, delayDays: 0, channel: 'email', subject, bodyHtml: '<p>hello</p>' })) } as any);
    mockThreadGet.mockResolvedValue({ data: { messages: [{ ...outbound, payload: { ...outbound.payload, headers: header({ From: MAILBOX, To: LEAD, Subject: subject, 'Message-ID': '<out-1@mail.gmail.com>' }) } }, inbound({ Subject: `Re: ${subject}` }, 'Yes, call me Friday.')] } });
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  });

  describe('an email that went to an address since corrected', () => {
    it('still stops the sequence when the lead replied to it (they may have answered "use my other address")', async () => {
      await processDueEnrollments(); // step 1 goes to lead@contractor.com
      (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: 'lead.new@contractor.com' }); // the owner corrected the address
      mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, inbound({}, 'Please use lead.new@contractor.com from now on')] } });
      const stats = await processDueEnrollments();
      expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
      expect(stats.exited).toBe(1);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it("does not read a bounce of the old address as the corrected address's", async () => {
      await processDueEnrollments();
      (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: 'lead.new@contractor.com' });
      mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, {
        id: 'gm-3', threadId: 'th-1', labelIds: ['INBOX'], internalDate: String(Date.parse('2026-12-02T10:00:00Z')),
        payload: { mimeType: 'text/plain', headers: header({ From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', Subject: 'Delivery Status Notification (Failure)', 'X-Failed-Recipients': LEAD }), body: { data: b64('550 5.1.1 The email account that you tried to reach does not exist') } },
      }] } });
      await processDueEnrollments();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });
  });

  it('a delivery-status message ending in a run of blanks after Final-Recipient cannot stall the worker (a lead controls what their reply carries)', async () => {
    await processDueEnrollments();
    const evil = `Reporting-MTA: dns; x\n\nFinal-Recipient:${' '.repeat(300_000)}`;
    mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, {
      id: 'gm-9', threadId: 'th-1', labelIds: ['INBOX'], internalDate: String(Date.parse('2026-12-02T10:00:00Z')),
      payload: { mimeType: 'multipart/report', headers: header({ From: LEAD, Subject: 'Re: Step 1', 'In-Reply-To': '<out-1@mail.gmail.com>', 'Content-Type': 'multipart/report; report-type=delivery-status' }),
        parts: [{ mimeType: 'message/delivery-status', headers: [], body: { data: b64(evil) } }] },
    }] } });
    const started = Date.now();
    await processDueEnrollments();
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('reading a hostile HTML reply with tens of thousands of unclosed tags does not stall the worker', async () => {
    const hostile = { ...inbound({}, ''), payload: { mimeType: 'text/html', headers: header({ From: `Lead <${LEAD}>`, Subject: 'Re: Step 1', 'In-Reply-To': '<out-1@mail.gmail.com>' }), body: { data: b64(`${'<blockquote>'.repeat(60000)}${'<!--'.repeat(30000)}yes`) } } };
    mockThreadGet.mockResolvedValue({ data: { messages: [outbound, hostile] } });
    const started = Date.now();
    await sendStep1ThenRunStep2();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  });

  describe('enrollments already in flight, with no recorded ids', () => {
    beforeEach(() => Object.assign(enrollment, { currentStep: 1, lastEmailSentAt: '2026-12-01T10:00:00.500Z' }));

    it("is not guessed at: a hand-written note to the lead, and the lead's answer to it, do not end the sequence", async () => {
      // The owner wrote the lead by hand in the same minutes; the lead answered THAT note. The mailbox holds a thread the sequence never sent.
      mockList.mockResolvedValue({ data: { messages: [{ id: 'hand-1', threadId: 'th-hand' }] } });
      mockThreadGet.mockResolvedValue({ data: { messages: [{ ...outbound, id: 'hand-1', threadId: 'th-hand' }, inbound({}, 'Thanks for the note.', { threadId: 'th-hand' })] } });

      await processDueEnrollments();

      expect(mockList).not.toHaveBeenCalled();
      expect(mockThreadGet).not.toHaveBeenCalled();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(db.snoozeEnrollment).not.toHaveBeenCalled();
      expect(mockSend).toHaveBeenCalledTimes(1); // the due step goes out as it did before ENG-3401
    });

  });

  it('does not consult a mailbox for an email that went out through Resend', async () => {
    Object.assign(enrollment, { currentStep: 1, lastEmailSentAt: '2026-12-01T10:00:00.500Z', emailSends: [{ provider: 'resend', messageId: 'r1', to: LEAD }] });
    await processDueEnrollments();
    expect(mockThreadGet).not.toHaveBeenCalled();
    expect(mockList).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  describe('a mailbox that cannot be read', () => {
    const unreadable = () => mockThreadGet.mockRejectedValue(new Error('Requested entity was not found.')); // a failure of this read (not of the account, not an outage that ends by itself)
    const sendStep1 = async () => { await processDueEnrollments(); expect(mockSend).toHaveBeenCalledTimes(1); };

    // ENG-3401 B1-M changed these on purpose (design v2.4, PR 2): a message that cannot be read used to feed a 72-hour streak and then end the enrollment as
    // 'manual', silently; it is now held as message_unreadable (visible, retried, the owner told after a day) and never ended by time.
    const held = () => db.snoozeEnrollment.mock.calls[db.snoozeEnrollment.mock.calls.length - 1];
    const minutesUntil = (iso: unknown) => (Date.parse(iso as string) - Date.now()) / 60_000;

    it('a message that cannot be read is held as message_unreadable / thread_missing and looked at again in half an hour, nothing sent', async () => {
      await sendStep1();
      unreadable();
      await processDueEnrollments();
      const [id, retryAt, streak, reason, unread, guard, hold] = held();
      expect([id, streak, reason, unread]).toEqual(['e1', undefined, 'message_unreadable', 'mailbox']);
      expect(guard).toEqual(expect.objectContaining({ claimedAt: expect.any(String) })); // ENG-3261: under this pass's claim
      // B2 (intended change): the hold also names the sent email it is about, so the owner can continue past exactly that one.
      expect(hold).toEqual({ detail: 'thread_missing', account: { provider: 'gmail', accountId: MAILBOX, label: MAILBOX }, send: { sendKey: expect.stringMatching(/^gmail\|owner@gmail\.com\|/) } });
      expect(minutesUntil(retryAt)).toBeGreaterThan(29);
      expect(minutesUntil(retryAt)).toBeLessThan(31);
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(db.noteMailboxHold).toHaveBeenCalledWith('seq-1', `message|gmail|${MAILBOX}`, { since: expect.any(String), label: MAILBOX });
    });

    it('is never ended by time: an old streak from before B1-M, or a hold of 30 days, still only holds it', async () => {
      await sendStep1();
      unreadable();
      enrollment.mailDeferredSince = new Date(Date.now() - 73 * 3600_000).toISOString(); // past the old 72-hour give-up
      enrollment.mailDeferredAt = new Date(Date.now() - 30 * 60_000).toISOString();
      let stats = await processDueEnrollments();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(stats.exited).toBe(0);
      expect(held()[3]).toBe('message_unreadable');
      Object.assign(enrollment, { heldReason: 'message_unreadable', heldAt: new Date(Date.now() - 30 * 24 * 3600_000).toISOString(), holdStartedAt: new Date(Date.now() - 30 * 24 * 3600_000).toISOString() });
      delete enrollment.mailDeferredSince; delete enrollment.mailDeferredAt;
      stats = await processDueEnrollments();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(stats.exited).toBe(0);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('a message hold older than a day is looked at every six hours, not every half hour', async () => {
      await sendStep1();
      unreadable();
      Object.assign(enrollment, { heldReason: 'message_unreadable', heldAt: new Date(Date.now() - 25 * 3600_000).toISOString() });
      await processDueEnrollments();
      expect(minutesUntil(held()[1])).toBeGreaterThan(5.9 * 60);
      // under a day: half an hour
      Object.assign(enrollment, { heldAt: new Date(Date.now() - 23 * 3600_000).toISOString() });
      await processDueEnrollments();
      expect(minutesUntil(held()[1])).toBeLessThan(31);
      // a day held for ANOTHER reason does not count: the message clock starts with this reason
      Object.assign(enrollment, { heldReason: 'mailbox_busy', heldAt: new Date(Date.now() - 50 * 3600_000).toISOString() });
      await processDueEnrollments();
      expect(minutesUntil(held()[1])).toBeLessThan(31);
    });

    it.each(['invalid_grant', 'Request had insufficient authentication scopes (403)', 'Microsoft Graph request failed (HTTP 403): Access is denied. Check credentials and try again.', 'Microsoft Graph 401 Unauthorized'])(
      'a mailbox the account cannot reach (%s) is held mailbox_disconnected, waits for a reconnect and is NEVER given up on', async (problem) => {
        await sendStep1();
        mockThreadGet.mockRejectedValue(new Error(problem));
        enrollment.mailDeferredSince = new Date(Date.now() - 500 * 3600_000).toISOString(); // far past the give-up age
        const stats = await processDueEnrollments();
        expect(db.exitEnrollment).not.toHaveBeenCalled();
        expect(stats.exited).toBe(0);
        const [, retryAt] = db.snoozeEnrollment.mock.calls[0];
        expect(Date.parse(retryAt as string) - Date.now()).toBeGreaterThan(5 * 3600_000); // looked at again in about six hours, not every tick
        expect(db.snoozeEnrollment.mock.calls[0][3]).toBe('mailbox_disconnected');
        expect(mockSend).toHaveBeenCalledTimes(1);
      });

    it('a provider outage that lasts longer than the give-up window never ends the enrollment (503 / rate limit / timeout end by themselves)', async () => {
      await sendStep1();
      for (const message of ['Backend Error 503', 'rateLimitExceeded', 'mailbox read timed out']) {
        db.exitEnrollment.mockClear();
        mockThreadGet.mockRejectedValue(new Error(message));
        enrollment.mailDeferredSince = new Date(Date.now() - 100 * 3600_000).toISOString();
        enrollment.mailDeferredAt = new Date(Date.now() - 30 * 60_000).toISOString();
        await processDueEnrollments();
        expect(db.exitEnrollment).not.toHaveBeenCalled();
      }
    });

    it("one user's failing mailbox does not freeze another user's enrollment that uses the same address; a failing first thread does not hide the reply in the second", async () => {
      const { __resetNativeMailOutagesForTests } = require('../services/dripNativeMailCheck');
      __resetNativeMailOutagesForTests();
      await sendStep1();
      enrollment.emailSends = [enrollment.emailSends[0], { ...enrollment.emailSends[0], messageId: 'gm-b', threadId: 'thread-b' }];
      mockThreadGet.mockImplementation(async (arg: any) => {
        if (arg.id === enrollment.emailSends[0].threadId) throw Object.assign(new Error('Backend Error'), { response: { status: 500 } });
        return { data: { messages: [] } };
      });
      await processDueEnrollments();
      // both threads were attempted for this enrollment (the first failure did not stop the second read)
      expect(mockThreadGet.mock.calls.map((c: any) => c[0].id)).toEqual(expect.arrayContaining(['thread-b']));
      // another owner of the same address is not held up by it
      const { checkNativeMailbox } = require('../services/dripNativeMailCheck');
      mockGetAccountById.mockClear();
      await checkNativeMailbox({ ...enrollment, userId: 'someone-else' }, sequence() as any).catch(() => undefined);
      expect(mockGetAccountById.mock.calls.some((c: any[]) => c[1] === 'someone-else')).toBe(true); // it was not skipped for the other owner's failure
    });

    it('after one failed or timed-out read of a mailbox the same pass does not read it again for every other enrollment', async () => {
      await sendStep1();
      mockThreadGet.mockRejectedValue(Object.assign(new Error('The service is currently unavailable.'), { response: { status: 503 } }));
      await processDueEnrollments();
      const readsAfterFirst = mockThreadGet.mock.calls.length;
      expect(readsAfterFirst).toBeGreaterThan(0);
      await processDueEnrollments();
      expect(mockThreadGet.mock.calls.length).toBe(readsAfterFirst); // the mailbox is left alone for a couple of minutes
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });

    it('an error with an EMPTY message (a 503 with no body) is a failed read, never "nothing wrong": the step is not sent', async () => {
      await sendStep1();
      mockThreadGet.mockRejectedValue(new Error(''));
      mockSend.mockClear();
      await processDueEnrollments();
      expect(mockSend).not.toHaveBeenCalled();
      expect(db.snoozeEnrollment).toHaveBeenCalled();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });

    it.each([
      ['Gmail 503 with its real message', () => Object.assign(new Error('The service is currently unavailable.'), { response: { status: 503 } })],
      ['Gmail 500', () => Object.assign(new Error('Internal error encountered.'), { code: 500 })],
      ['Gmail 403 rate limit (the reason is only in errors[])', () => Object.assign(new Error('User Rate Limit Exceeded'), { response: { status: 403 }, errors: [{ reason: 'userRateLimitExceeded' }] })],
      ['Gmail quota wrapper', () => Object.assign(new Error('Gmail quota exceeded. Please try again in a moment.'), {})],
      ['Graph throttling', () => new Error('Microsoft Graph is throttling this mailbox. Try again shortly.')],
    ])('never sends and never gives up on %s', async (_label, make) => {
      await sendStep1();
      mockThreadGet.mockRejectedValue(make());
      enrollment.mailDeferredSince = new Date(Date.now() - 100 * 3600_000).toISOString();
      enrollment.mailDeferredAt = new Date(Date.now() - 30 * 60_000).toISOString();
      mockSend.mockClear();
      await processDueEnrollments();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
      expect(db.snoozeEnrollment).toHaveBeenCalled();
    });

    it('one send from a disconnected mailbox makes the enrollment wait, whatever the last read said (account-level wins over the order of the failures)', async () => {
      await sendStep1();
      enrollment.emailSends = [...enrollment.emailSends, { ...enrollment.emailSends[0], messageId: 'gm-b', accountId: 'other@gmail.com' }];
      mockThreadGet.mockRejectedValue(new Error('socket hang up'));
      mockGetAccountById.mockImplementation(async () => null); // every mailbox lookup says "not connected"
      enrollment.mailDeferredSince = new Date(Date.now() - 100 * 3600_000).toISOString();
      enrollment.mailDeferredAt = new Date(Date.now() - 30 * 60_000).toISOString();
      await processDueEnrollments();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });

    it('a message that was deleted (a 404 on ONE thread) is not an account problem: held message_unreadable, half an hour, not the six-hour account wait', async () => {
      await sendStep1();
      mockThreadGet.mockRejectedValue(Object.assign(new Error('Requested entity was not found.'), { response: { status: 404 } }));
      await processDueEnrollments();
      expect(held()[3]).toBe('message_unreadable');
      expect(held()[6]).toMatchObject({ detail: 'thread_missing' });
      expect(minutesUntil(held()[1])).toBeLessThan(31);
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });

    it('a mailbox that cannot be read at all (words only: "invalid_grant") is held mailbox_disconnected/regex with its address (the portal says why), looked at in six hours', async () => {
      await sendStep1();
      mockThreadGet.mockRejectedValue(new Error('invalid_grant'));
      mockSend.mockClear();
      await processDueEnrollments();
      expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
      const [id, retryAt, streak, reason] = db.snoozeEnrollment.mock.calls[0];
      expect([id, streak, reason]).toEqual(['e1', undefined, 'mailbox_disconnected']); // a hold, not a streak
      // ENG-3261: written only while this pass still holds the enrollment.
      expect(db.snoozeEnrollment.mock.calls[0].slice(4)).toEqual(['mailbox', { step: 1, claimedAt: expect.any(String) }, { detail: 'regex', account: { provider: 'gmail', accountId: MAILBOX, label: MAILBOX } }]);
      expect(Date.parse(retryAt as string) - Date.now()).toBeGreaterThan(5 * 3600_000);
      expect(mockSend).not.toHaveBeenCalled();
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });

    it('the label is the address on the connected-account record; when that cannot be read, "your connected mailbox", never the raw account id', async () => {
      await sendStep1();
      let read = false;
      mockThreadGet.mockImplementation(async () => { read = true; throw Object.assign(new Error('Unauthorized'), { response: { status: 401 } }); });
      enrollment.emailSends = [{ ...enrollment.emailSends[0], accountId: 'AAMkAGI2TG93AAA=' }]; // an opaque Outlook-style id
      // The mailbox read finds the account; the label lookup after it fails.
      mockGetAccountById.mockImplementation(async () => {
        if (read) throw new Error('dynamo down');
        return { config: { access_token: 't', token_expires_at: Date.now() + 3_600_000, granted_scopes: ['gmail.send', 'gmail.readonly'] } };
      });
      await processDueEnrollments();
      expect(held()[6]).toMatchObject({ account: { provider: 'gmail', accountId: 'AAMkAGI2TG93AAA=', label: 'your connected mailbox' } });
      expect(db.noteMailboxHold).toHaveBeenCalledWith('seq-1', 'disconnected|gmail|AAMkAGI2TG93AAA=', { since: expect.any(String), label: 'your connected mailbox' });
    });

    it('a legacy mailbox_unreadable hold (written before B1-M) is rewritten by the next hold with the new reason, from now', async () => {
      await sendStep1();
      unreadable();
      Object.assign(enrollment, { heldReason: 'mailbox_unreadable', heldAt: new Date(Date.now() - 200 * 3600_000).toISOString() });
      await processDueEnrollments();
      expect(held()[3]).toBe('message_unreadable');
      expect(minutesUntil(held()[1])).toBeLessThan(31); // its clock starts with the new reason: not the six-hour wait of a message held over a day
      expect(db.exitEnrollment).not.toHaveBeenCalled();
    });

    it('a pass that read the mailbox and then could not read our record of replies holds it as reply_record_unavailable (keeping the profile streak); a later unreadable message is held as such, never ended', async () => {
      // The real snoozeEnrollment writes, against an in-memory table that evaluates them as DynamoDB does; each pass reads the row back.
      let real!: typeof dripSequenceDb;
      let fake: any;
      jest.isolateModules(() => {
        const { InMemoryDynamo } = jest.requireActual('./helpers/inMemoryDynamo');
        fake = new InMemoryDynamo({ 'AW-SequenceEnrollments': { hash: 'enrollmentId' }, 'Dev-AW-SequenceEnrollments': { hash: 'enrollmentId' } });
        jest.doMock('aws-sdk', () => {
          const sdk = { DynamoDB: { DocumentClient: fake.documentClient }, config: { update: jest.fn() } };
          return { __esModule: true, default: sdk, ...sdk };
        });
        real = jest.requireActual('../services/dripSequenceDb').dripSequenceDb;
      });
      const TABLE = process.env.NODE_ENV === 'development' ? 'Dev-AW-SequenceEnrollments' : 'AW-SequenceEnrollments';
      const stored = () => fake.items(TABLE).find((r: any) => r.enrollmentId === 'e1');
      const T = Date.now();
      const iso = (ms: number) => new Date(T + ms).toISOString();
      const H = 3600_000;
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], now: T });
      try {
        await sendStep1();
        // An old mailbox streak (before B1-M) and a profile streak.
        fake.seed(TABLE, { ...enrollment, mailDeferredSince: iso(-70 * H), mailDeferredAt: iso(-0.5 * H), profileCheckDeferredSince: iso(-5 * H), profileCheckDeferredAt: iso(-1 * H) });
        db.getAllDueEnrollments.mockImplementation(async () => (stored().status === 'active' ? [{ ...stored() }] : []));
        db.snoozeEnrollment.mockImplementation((...a: any[]) => (real.snoozeEnrollment as any)(...a));
        db.exitEnrollment.mockImplementation(async () => { fake.seed(TABLE, { ...stored(), status: 'exited' }); return true; });
        db.claimEnrollment.mockImplementation(async (_id: string, _by: string, _stale?: number, _step?: number, claimAt?: string) => { fake.seed(TABLE, { ...stored(), claimedAt: claimAt }); return true; });

        // Pass A, 30 minutes on: the mailbox is read (nothing new in the thread), then the reply-stop check fails.
        jest.setSystemTime(T + 0.5 * H);
        const stop = jest.spyOn(require('../services/outreachStop'), 'isEnrollmentStopped').mockRejectedValue(Object.assign(new Error('throttled'), { name: 'ThrottlingException' }));
        await processDueEnrollments();
        expect(db.snoozeEnrollment).toHaveBeenLastCalledWith('e1', expect.any(String), undefined, 'reply_record_unavailable', 'mailbox', expect.objectContaining({ claimedAt: expect.any(String) }), { keepProfileStreak: true });
        expect(stored()).toMatchObject({ heldReason: 'reply_record_unavailable', heldAt: iso(0.5 * H), holdStartedAt: iso(0.5 * H), profileCheckDeferredSince: iso(-5 * H) });
        expect(stored()).not.toHaveProperty('mailDeferredSince'); // the mailbox WAS read: the old streak is over
        expect(db.noteMailboxHold).toHaveBeenLastCalledWith('seq-1', 'reply_record_unavailable|-|-', { since: iso(0.5 * H), label: 'your connected mailbox' });
        stop.mockRestore();

        // Pass B, 30 minutes later: one message cannot be read. Held for that from now (heldAt); the run of holds goes on (holdStartedAt).
        jest.setSystemTime(T + 1 * H);
        unreadable();
        await processDueEnrollments();
        expect(stored()).toMatchObject({ status: 'active', heldReason: 'message_unreadable', heldAt: iso(1 * H), holdStartedAt: iso(0.5 * H), heldDetail: 'thread_missing' });
        expect(stored()).not.toHaveProperty('profileCheckDeferredSince'); // a mailbox hold ends every streak

        // Pass C, 75 hours later: still unreadable. Held; nothing sent, nothing ended.
        jest.setSystemTime(T + 76 * H);
        await processDueEnrollments();
        expect(db.exitEnrollment).not.toHaveBeenCalled();
        expect(stored()).toMatchObject({ status: 'active', heldReason: 'message_unreadable', heldAt: iso(1 * H), holdStartedAt: iso(0.5 * H) });
        expect(mockSend).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('when the mailbox can be read again the held step goes out (advancing it clears the hold)', async () => {
      await sendStep1();
      Object.assign(enrollment, { heldReason: 'mailbox_unreadable', heldAt: new Date(Date.now() - 200 * 3600_000).toISOString() });
      db.advanceEnrollment.mockClear();
      await processDueEnrollments();
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(db.advanceEnrollment).toHaveBeenCalledTimes(1);
      expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    });

    it('a failed read of the lead record sends nothing and exits nothing: it is not a reason to guess which address the lead is reached at', async () => {
      await sendStep1();
      (crmDb.getLeadById as jest.Mock).mockRejectedValue(new Error('dynamo'));
      const stats = await processDueEnrollments();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(db.exitEnrollment).not.toHaveBeenCalled();
      expect(stats.errors).toBe(1);
      expect(db.releaseEnrollmentClaim).toHaveBeenCalled();
    });
  });

  it('a second pass that starts while the first is running does nothing', async () => {
    let release!: () => void;
    db.getAllDueEnrollments.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([{ ...enrollment }] as any); }));
    const first = processDueEnrollments();
    const second = await processDueEnrollments();
    expect(second).toEqual({ processed: 0, sent: 0, skipped: 0, exited: 0, errors: 0 });
    expect(db.getAllDueEnrollments).toHaveBeenCalledTimes(1);
    release();
    await first;
    expect(mockSend).toHaveBeenCalledTimes(1);
  });
});

describe('a reply that asks to unsubscribe (ENG-3401, setting reply_opt_out_mode)', () => {
  const AUTH = 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b; spf=pass smtp.mailfrom=lead@contractor.com; dmarc=pass (p=NONE) header.from=contractor.com';
  const replyWith = (body: string, headers: Record<string, string> = {}) =>
    mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, inbound({ 'Authentication-Results': AUTH, ...headers }, body)] } });
  const setMode = (settingValue: string | null) => (settingsService.getSettingConsistent as jest.Mock).mockImplementation(async (name: string) =>
    (name !== 'reply_opt_out_mode' ? settingsService.getSetting(name) : settingValue === null ? null : { settingValue }));
  const marked = () => (crmDb.updateLead as jest.Mock).mock.calls.map((c) => [c[0], c[1], c[2].contactStatus, c[2].contactStatusReason]);
  beforeEach(() => {
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (listId: string, leadId: string) => ({ listId, leadId, email: LEAD }));
    (crmDb.getLeadListById as jest.Mock).mockImplementation(async (listId: string) => ({ listId, userId: listId === 'theirs' ? 'another-customer' : 'user-1' })); // whose a row is: its list's owner
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'list-1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
    (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([{ listId: 'list-1', leadId: 'lead-1', userId: 'user-1' }, { listId: 'list-2', leadId: 'lead-9', userId: 'user-1' }, { listId: 'theirs', leadId: 'x', userId: 'another-customer' }]);
    setMode('mark');
  });

  it('mark: the person is marked do-not-contact on every row of ours (never another customer\'s) and the enrollment ends as unsubscribed', async () => {
    replyWith('Please remove me from your list.\n\nOn Dec 1, 2026, Owner <owner@gmail.com> wrote:\n> hello');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(marked()).toEqual([['list-1', 'lead-1', 'do-not-contact', 'opted-out'], ['list-2', 'lead-9', 'do-not-contact', 'opted-out']]);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
  });

  it('mark: it also stops a sequence that is not set to end on a reply', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    replyWith('Unsubscribe');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
  });

  it.each([['detect', 'detect'], ['off', 'off'], ['never set', null], ['a typo', 'marc']])('mode %s: exactly as before (ends as a reply, or goes on when the sequence does not end on replies), nobody marked', async (_n, mode) => {
    setMode(mode);
    replyWith('Unsubscribe');
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    expect(crmDb.updateLead).not.toHaveBeenCalled();

    enrollment = { ...enrollment, status: 'active', currentStep: 0, emailSends: undefined, lastEmailSentAt: undefined };
    db.exitEnrollment.mockClear(); mockSend.mockClear();
    db.getSequence.mockResolvedValue(sequence([]) as any);
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it.each([
    ['an ordinary reply', 'Yes, call me Friday.', {}], ['an unclear one', 'How do I unsubscribe my patients?', {}], ['a forged sender', 'Unsubscribe', { 'Authentication-Results': AUTH.replace('dmarc=pass', 'dmarc=fail') }],
    ['no citation of our email', 'Unsubscribe', { 'In-Reply-To': '<someone-else@x>' }],
  ])('mark: %s ends the enrollment as a reply and marks nobody', async (_n, body, headers) => {
    replyWith(body, headers);
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('mark: another person in the conversation who asks to be removed does not get the lead marked', async () => {
    replyWith('Unsubscribe', { From: 'boss@contractor.com' });
    await sendStep1ThenRunStep2();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
  });

  it('mark, replies stop outreach: a do-not-contact write that keeps failing is tried three times; the person is then kept out as "not interested" and the enrollment ends', async () => {
    (settingsService.getSettingConsistent as jest.Mock).mockImplementation(async (name: string) =>
      (name === 'reply_opt_out_mode' || name === 'reply_stops_outreach_mode' ? { settingValue: 'mark' } : settingsService.getSetting(name)));
    (crmDb.updateLead as jest.Mock).mockRejectedValue(new Error('throttled'));
    replyWith('Unsubscribe');
    await sendStep1ThenRunStep2();
    expect((crmDb.updateLead as jest.Mock).mock.calls.filter((c) => c[0] === 'list-2')).toHaveLength(3);
    // ENG-3401 review: before, this ended as 'unsubscribed' with nothing recorded anywhere, so every other sequence and agent could still write to them
    expect(await jest.requireActual('../services/outreachStopStore').getStop('user:user-1', LEAD)).toMatchObject({ kind: 'asked_to_stop', replyId: 'gm-2' }); // B1-S: a request to stop (was not_interested)
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  });

  it.each(['detect', 'off'])('mark, replies stop outreach %s: a do-not-contact write that keeps failing ends the enrollment as before, and nothing else is written', async (stopMode) => {
    (settingsService.getSettingConsistent as jest.Mock).mockImplementation(async (name: string) =>
      (name === 'reply_opt_out_mode' ? { settingValue: 'mark' } : name === 'reply_stops_outreach_mode' ? { settingValue: stopMode } : settingsService.getSetting(name)));
    (crmDb.updateLead as jest.Mock).mockRejectedValue(new Error('throttled'));
    replyWith('Unsubscribe');
    await sendStep1ThenRunStep2();
    expect((crmDb.updateLead as jest.Mock).mock.calls.filter((c) => c[0] === 'list-2')).toHaveLength(3);
    expect(await jest.requireActual('../services/outreachStopStore').getStop('user:user-1', LEAD)).toBeNull();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
  });
});

describe('a reply to the sequence keeps the person out of all outreach (ENG-3401, setting reply_stops_outreach_mode)', () => {
  const AUTH = 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b; spf=pass smtp.mailfrom=lead@contractor.com; dmarc=pass (p=NONE) header.from=contractor.com';
  const replyWith = (body: string, headers: Record<string, string> = {}) => mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, inbound({ 'Authentication-Results': AUTH, ...headers }, body)] } });
  const REPLIED_AT = '2026-12-02T10:00:00.000Z';
  const SCOPE = 'user:user-1'; // the owner has no organisation
  const { setOutreachStoreClient, getStop, markStop, resumeStop } = jest.requireActual('../services/outreachStopStore');
  const { resetReplyStopModeCache, expireReplyStopModeCache } = jest.requireActual('../services/replyOptOutMode');
  const { fakeOutreachStoreClient } = jest.requireActual('../services/__tests__/helpers/fakeOutreachStoreClient');
  let store: any;
  let lead: any;
  const setModes = (stop: string | null | Error, optOut = 'mark') => {
    if (stop instanceof Error) expireReplyStopModeCache(); else resetReplyStopModeCache(); // an outage keeps the last good value
    (settingsService.getSettingConsistent as jest.Mock).mockImplementation(async (name: string) => {
      if (name === 'reply_opt_out_mode') return { settingValue: optOut };
      if (name !== 'reply_stops_outreach_mode') return settingsService.getSetting(name);
      if (stop instanceof Error) throw stop;
      return stop === null ? null : { settingValue: stop };
    });
  };
  const write = () => (crmDb as any).setLeadOutreachStop as jest.Mock;
  beforeEach(() => {
    store = fakeOutreachStoreClient();
    setOutreachStoreClient(store);
    lead = { listId: 'list-1', leadId: 'lead-1', userId: 'user-1', email: LEAD };
    (crmDb as any).setLeadOutreachStop = jest.fn().mockImplementation(async (_r: any, stop: any) => { lead.outreachStop = stop; return true; });
    (crmDb.getLeadById as jest.Mock).mockImplementation(async () => ({ ...lead }));
    (crmDb.getLeadListById as jest.Mock).mockResolvedValue({ listId: 'list-1', userId: 'user-1' });
    (crmDb.getLeadListsByUserId as jest.Mock).mockResolvedValue([]);
    (crmDb.findAllLeadsByEmail as jest.Mock).mockImplementation(async () => [{ ...lead }]);
    // B1-S r2: a write lands on the lead the worker reads next, as the real table does (a mock that forgets the patch hides a hold that the next pass cannot read through)
    (crmDb.updateLead as jest.Mock).mockImplementation(async (_listId: string, _leadId: string, patch: any) => { Object.assign(lead, patch); return { ...lead }; });
    setModes('mark');
  });
  afterEach(() => { setOutreachStoreClient(null); resetReplyStopModeCache(); });

  it.each([['with', ['replied']], ['without', [] as string[]]])('mark: a sequence %s "stop on reply" ends; the stop is the address\'s row and the contact shows a copy', async (_n, onReply) => {
    db.getSequence.mockResolvedValue(sequence(onReply) as any);
    replyWith('Call me Friday');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ at: REPLIED_AT, kind: 'replied', replyId: 'gm-2' });
    expect(lead.outreachStop).toEqual({ at: REPLIED_AT, kind: 'replied' });
    // B1-S test 6: a sequence that ends on a reply ends by its own setting (as before, now with the cause `reply`); one that does not ends by the reply rule
    if (onReply.length) expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    else expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, { cause: 'reply_rule', at: expect.any(String), stopAt: REPLIED_AT, stopKind: 'replied', channel: 'gmail' });
  });

  it('ENG-3401 B1-S test 1: a "stop" answer while the opt-out reader is detect keeps them out as asked_to_stop; the rule exit carries its cause and the row where the reply came from', async () => {
    setModes('mark', 'detect');
    db.getSequence.mockResolvedValue(sequence([]) as any);
    replyWith('Please stop emailing me.');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(crmDb.updateLead).not.toHaveBeenCalled(); // not do-not-contact: that reader only detects
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ at: REPLIED_AT, kind: 'asked_to_stop', replyId: 'gm-2', channel: 'gmail', repliedToUserId: 'user-1', answeredEnrollmentId: 'e1', classifierVersion: 'v2-2026-12' });
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, { cause: 'reply_rule', at: expect.any(String), stopAt: REPLIED_AT, stopKind: 'asked_to_stop', channel: 'gmail' });
  });

  it('ENG-3401 B1-S r1 A1: "please stop" with both readers at mark: do-not-contact is written and the organisation also holds the stop as asked_to_stop, so a teammate\'s enrollment of the same address is refused; with the stop setting at detect, no row', async () => {
    const { isEnrollmentStopped } = jest.requireActual('../services/outreachStop');
    const teammate = { enrollmentId: 'e-mate', userId: 'mate', listId: 'list-mate' };
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => ({ userId: id, ...(id === 'stranger' ? {} : { orgId: 'org-x' }) })); // the owner and a teammate share an organisation
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-1' }, { userId: 'mate' }]);
    db.getSequence.mockResolvedValue(sequence([]) as any);
    replyWith('Please stop emailing me.');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((crmDb.updateLead as jest.Mock).mock.calls[0][2]).toMatchObject({ contactStatus: 'do-not-contact', contactStatusReason: 'opted-out' }); // the owner's rows only
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
    expect(await getStop('org:org-x', LEAD)).toMatchObject({ at: REPLIED_AT, kind: 'asked_to_stop', replyId: 'gm-2', channel: 'gmail', repliedToUserId: 'user-1', answeredEnrollmentId: 'e1', classifierVersion: 'v2-2026-12' });
    expect(await isEnrollmentStopped(teammate, { email: LEAD })).toBe(true); // a copy of the same person in the teammate's list is not emailed either
    expect(await isEnrollmentStopped({ ...teammate, userId: 'stranger', listId: undefined }, { email: LEAD })).toBe(false); // another organisation's is not touched

    // replies stopping nobody (detect): do-not-contact as before, and no stop row and no history
    store = fakeOutreachStoreClient(); setOutreachStoreClient(store);
    setModes('detect', 'mark');
    (crmDb.updateLead as jest.Mock).mockClear(); db.exitEnrollment.mockClear(); mockSend.mockClear();
    for (const k of Object.keys(lead)) if (/^contactStatus|^unsubscribedFromGroupEmail/.test(k)) delete lead[k]; // a fresh lead: the first part marked it do-not-contact
    enrollment = { ...enrollment, status: 'active', currentStep: 0, emailSends: undefined, lastEmailSentAt: undefined };
    await sendStep1ThenRunStep2();
    expect((crmDb.updateLead as jest.Mock).mock.calls[0][2]).toMatchObject({ contactStatus: 'do-not-contact' });
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
    expect(await getStop('org:org-x', LEAD)).toBeNull();
    expect([...store.items.keys()].filter((k: string) => /^outreach-(stop|stop-audit|scope)#/.test(k))).toEqual([]);
  });

  it('ENG-3401 B1-S r2: "please stop", mark, the stop row cannot be written once: nothing more is sent and the lead stays active (no do-not-contact yet); the next pass reads the reply again, writes asked_to_stop, THEN do-not-contact', async () => {
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => ({ userId: id, orgId: 'org-x' }));
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-1' }, { userId: 'mate' }]);
    // what the stop store holds at the moment do-not-contact is written: the stop row must already be there
    const stopWhenDncWritten: unknown[] = [];
    (crmDb.updateLead as jest.Mock).mockImplementation(async (_l: string, _id: string, patch: any) => { stopWhenDncWritten.push(await getStop('org:org-x', LEAD)); Object.assign(lead, patch); return { ...lead }; });
    db.getSequence.mockResolvedValue(sequence([]) as any);
    replyWith('Please stop emailing me.');
    await processDueEnrollments(); // step 1
    store.fail.put = { code: 'InternalServerError', times: 1 };
    await processDueEnrollments(); // step 2 comes due: the stop row cannot be written
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
    expect(crmDb.updateLead).not.toHaveBeenCalled(); // do-not-contact is not written before the stop row: otherwise the next pass would end the enrollment without reading the reply again
    expect(lead.contactStatus).toBeUndefined();
    expect(await getStop('org:org-x', LEAD)).toBeNull();
    await processDueEnrollments(); // the next pass reads the reply again (the real flow: the lead is still active)
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await getStop('org:org-x', LEAD)).toMatchObject({ kind: 'asked_to_stop', replyId: 'gm-2' });
    expect(lead.contactStatus).toBe('do-not-contact');
    expect(stopWhenDncWritten.length).toBeGreaterThan(0);
    expect(stopWhenDncWritten.every((row) => !!row && (row as any).kind === 'asked_to_stop')).toBe(true);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
    // the teammate's copy of the same person is refused as well
    expect(await jest.requireActual('../services/outreachStop').isEnrollmentStopped({ enrollmentId: 'e-mate', userId: 'mate', listId: 'list-mate' }, { email: LEAD })).toBe(true);
  }, 15_000);

  it('ENG-3401 B1-S r2: "please stop", mark, the stop row written but do-not-contact keeps failing: the stop row alone keeps them out and the enrollment leaves as engagement with its cause', async () => {
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => ({ userId: id, orgId: 'org-x' }));
    (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'user-1' }, { userId: 'mate' }]);
    db.getSequence.mockResolvedValue(sequence([]) as any);
    replyWith('Please stop emailing me.');
    await processDueEnrollments(); // step 1
    expect(mockSend).toHaveBeenCalledTimes(1);
    (crmDb.updateLead as jest.Mock).mockRejectedValue(new Error('throttled'));
    await processDueEnrollments(); // step 2 comes due
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect((crmDb.updateLead as jest.Mock).mock.calls.length).toBeGreaterThanOrEqual(3); // do-not-contact was tried three times
    expect(await getStop('org:org-x', LEAD)).toMatchObject({ kind: 'asked_to_stop', replyId: 'gm-2' });
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, { cause: 'reply_rule', at: expect.any(String), stopAt: REPLIED_AT, stopKind: 'asked_to_stop', channel: 'gmail' });
  }, 15_000);

  it.each(['detect', 'off'])('ENG-3401 B1-S: with replies stopping nobody (%s), a reply writes no stop row and the exit carries only the cause `reply`', async (mode) => {
    setModes(mode, 'detect');
    db.getSequence.mockResolvedValue(sequence(['replied']) as any);
    replyWith('Please stop emailing me.');
    await sendStep1ThenRunStep2();
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    expect([...store.items.keys()].filter((k: string) => /^outreach-(stop|stop-audit|scope)#/.test(k))).toEqual([]); // no stop row, no history (only the outreach send record)
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, { cause: 'reply', at: expect.any(String), channel: 'gmail' }); // no stop kind: no stop was written
    expect(db.exitEnrollment.mock.calls.every((c: any[]) => c.length === 5 && c[4]?.cause === 'reply')).toBe(true);
  });

  it('ENG-3401 AR edge case 7: mark: "I\'m out of the office, but interested" is a reply the stop rule records (no machine label, no header)', async () => {
    replyWith("I'm out of the office until Jan 5, but yes, interested.");
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ at: REPLIED_AT, kind: 'replied', replyId: 'gm-2' });
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  });

  // ENG-3401 AR R3: the stop rule decides "automatic" on machine evidence only (headers, a mail program's subject prefix); the body is never read for it.
  const HUMAN_PHRASINGS = [
    "Auto-reply: I'm not interested.",
    "Automatic reply. Please remove me.",
    "Auto reply: Please take me off your list",
    "This is an automated email. Please stop.",
    "Auto-response: don't email me again",
    "Autoreply - Not today.",
    "Automatic reply: Interested! Call me",
    "Auto-reply: Hi Ana, sounds good",
    "Automatic reply: who is this",
    "Is this an auto-reply bot?",
    "Not interested. Is this an auto-reply bot?",
    "Please stop these auto-response emails",
    "This is an automated email, right? Remove me.",
    "Auto-response: no thanks",
    "Autoreply.\nJust kidding, call me Monday.",
    "Auto reply - nope, I am a human. Not interested.",
    "This is an automated message?? not interested",
  ];
  // None of these is a clear request to unsubscribe (the opt-out reader calls them "none" or "unclear"), so each records a stop row and nothing more.
  it.each(HUMAN_PHRASINGS)('ENG-3401 AR R3: mark: %j is a reply: a stop row is recorded, and no do-not-contact', async (body) => {
    replyWith(body);
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ at: REPLIED_AT, kind: 'replied', replyId: 'gm-2' });
    expect((crmDb.updateLead as jest.Mock).mock.calls.some((c) => c[2]?.contactStatus === 'do-not-contact')).toBe(false);
  });

  it.each([
    'Re: Out of office? Your phones are not', 'Re: Automated reply tools that sound human', 'RE: Auto-reply templates for sales', 'Re: Out of office until Monday - interested though',
  ])('ENG-3401 AR R4: mark: a reply titled %j ends the sequence and records a stop row', async (subject) => {
    replyWith('Not interested.', { Subject: subject });
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ at: REPLIED_AT, replyId: 'gm-2' });
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  });

  it('ENG-3401 AR R3: mark: a body-only automatic reply (no header, no mail-program subject) records the stop: the agreed safe failure', async () => {
    replyWith('Automatic reply: I am out of the office until Monday.');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ at: REPLIED_AT, replyId: 'gm-2' });
  });

  it.each([
    ['a Gmail vacation reply (Auto-Submitted: auto-replied, a plain "Re:" subject)', { 'Auto-Submitted': 'auto-replied' }],
    ['an Outlook automatic reply ("Automatic reply:" subject and Auto-Submitted)', { Subject: 'Automatic reply: Step 1', 'Auto-Submitted': 'auto-generated', 'X-Auto-Response-Suppress': 'All' }],
    ['an Outlook automatic reply known only by its subject', { Subject: 'Automatic reply: Step 1' }],
  ])('ENG-3401 AR R3: mark: %s records no stop', async (_n, headers) => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    replyWith('I am out of the office until Monday. Not interested? Please stop.', headers);
    await sendStep1ThenRunStep2();
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    expect(mockSend).toHaveBeenCalledTimes(2);
  });

  it('mark: a bare "stop" is do-not-contact', async () => {
    replyWith('Stop');
    await sendStep1ThenRunStep2();
    expect((crmDb.updateLead as jest.Mock).mock.calls[0][2]).toMatchObject({ contactStatus: 'do-not-contact', contactStatusReason: 'opted-out' });
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
  });

  it('mark: a request to stop whose do-not-contact cannot be written keeps them out as "not interested"; when that fails too, nothing is sent and it is read again', async () => {
    (crmDb.updateLead as jest.Mock).mockRejectedValue(new Error('throttled'));
    replyWith('Stop');
    await processDueEnrollments(); // step 1
    store.fail.put = { code: 'InternalServerError', times: 1 };
    await processDueEnrollments(); // step 2 comes due: the reply is read
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    await processDueEnrollments(); // the next pass
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(await getStop(SCOPE, LEAD)).toMatchObject({ kind: 'asked_to_stop', replyId: 'gm-2' }); // B1-S: a request to stop (was not_interested)
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
  }, 15_000);

  it.each([['detect', 'detect'], ['off', 'off'], ['never set', null]])('%s: exactly as before, with and without "stop on reply"', async (_n, mode) => {
    setModes(mode);
    replyWith('Call me Friday');
    await sendStep1ThenRunStep2();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    enrollment = { ...enrollment, status: 'active', currentStep: 0, emailSends: undefined, lastEmailSentAt: undefined };
    db.exitEnrollment.mockClear(); mockSend.mockClear();
    db.getSequence.mockResolvedValue(sequence([]) as any);
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    expect(write()).not.toHaveBeenCalled();
  });

  it('mark: a stop that cannot be written makes the sequence wait, and nothing is sent; the logs blame the outreach store, not the mailbox, and it is counted', async () => {
    const { nativeStopWriteFailures } = require('../services/dripNativeMailCheck');
    const before = nativeStopWriteFailures();
    db.getSequence.mockResolvedValue(sequence([]) as any);
    store.fail.put = { code: 'InternalServerError', times: 99 };
    replyWith('Call me Friday');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
    expect(nativeStopWriteFailures()).toBe(before + 1);
    const logs = (['log', 'warn', 'error'] as const).flatMap((m) => (console[m] as jest.Mock).mock.calls.flat().map(String)).join('\n');
    expect(logs).toContain('could not be recorded in the outreach store'); // B1-M: the worker's own line is now the hold's
    expect(logs).toContain('as reply_record_unavailable');
    expect(logs).not.toContain('mailbox not verifiable');
    expect(logs).not.toContain('Could not verify replies and bounces in the sending mailbox');
  });

  it('mark: a stop that cannot be written is never followed by an exit without it: a hard bounce in the next sent email of the enrollment does not end it; it waits', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    store.fail.put = { code: 'InternalServerError', times: 99 };
    replyWith('Call me Friday');
    await processDueEnrollments(); // step 1 goes out
    // A second email of this enrollment, in another thread, that bounced hard: on its own it would end the enrollment as bounced.
    enrollment.emailSends = [enrollment.emailSends[0], { ...enrollment.emailSends[0], messageId: 'gm-b', threadId: 'th-b' }];
    const th1 = { data: { id: 'th-1', messages: [outbound, inbound({ 'Authentication-Results': AUTH }, 'Call me Friday')] } };
    mockThreadGet.mockImplementation(async (arg: any) => (arg.id === 'th-b' ? { data: { id: 'th-b', messages: [{ ...outbound, id: 'gm-b', threadId: 'th-b' }, bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.')] } } : th1));
    await processDueEnrollments();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('mark: a forged sender, a colleague, an absence notice, a reply to another email, and one that only cites ours further back stop nobody', async () => {
    for (const headers of [
      { 'Authentication-Results': AUTH.replace('dmarc=pass', 'dmarc=fail') }, { From: 'boss@contractor.com' }, { Subject: 'Abwesenheitsnotiz: Step 1' }, { 'In-Reply-To': '<other@x>' },
      { 'In-Reply-To': '<other@x>', References: '<out-1@mail.gmail.com> <other@x>' },
    ] as Array<Record<string, string>>) {
      enrollment = { ...enrollment, status: 'active', currentStep: 0, emailSends: undefined, lastEmailSentAt: undefined };
      mockSend.mockClear();
      replyWith('ok', headers);
      await sendStep1ThenRunStep2();
    }
    expect(await getStop(SCOPE, LEAD)).toBeNull();
    expect(write()).not.toHaveBeenCalled();
  });

  it('mark: after a person brought them back, the old reply does not end a sequence that goes on after replies', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    await markStop(SCOPE, LEAD, { at: REPLIED_AT, kind: 'replied', replyId: 'gm-2' });
    await resumeStop(await getStop(SCOPE, LEAD, true), 'p');
    replyWith('Call me Friday');
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(write()).not.toHaveBeenCalled();
  });

  it('mark: a reply to other outreach ends this sequence before its first email, with no lead row marked at all; a form post afterwards does not bring them back', async () => {
    await markStop(SCOPE, LEAD, { at: '2026-11-30T00:00:00.000Z', kind: 'replied', replyId: 'x' });
    await processDueEnrollments();
    expect(mockSend).not.toHaveBeenCalled();
    // B1-S test 6: a reply to other outreach is the rule's exit: always its cause, in the same write
    const ruleCause = { cause: 'reply_rule', at: expect.any(String), stopAt: '2026-11-30T00:00:00.000Z', stopKind: 'replied' };
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'replied', undefined, undefined, ruleCause);
    enrollment = { ...enrollment, status: 'active', autoEnrolled: true, enrolledAt: '2026-12-01T00:00:00.000Z' }; // anybody can post a form with their address
    db.exitEnrollment.mockClear();
    await processDueEnrollments();
    expect(mockSend).not.toHaveBeenCalled();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'replied', undefined, undefined, ruleCause);
  });

  it('mark: when the stop cannot be read the step waits half an hour; with the setting unreadable after mark only somebody stopped is stopped', async () => {
    store.fail.batchGet = { code: 'InternalServerError', times: 1 };
    await processDueEnrollments();
    expect(mockSend).not.toHaveBeenCalled();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    const wait = Date.parse(db.snoozeEnrollment.mock.calls[0][1]) - Date.now();
    expect(wait).toBeGreaterThan(25 * 60_000);
    expect(wait).toBeLessThan(35 * 60_000);

    setModes(new Error('settings down'));
    await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(1);
    await markStop(SCOPE, LEAD, { at: REPLIED_AT, kind: 'replied', replyId: 'gm-2' });
    await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'replied', undefined, undefined, expect.objectContaining({ cause: 'reply_rule', stopKind: 'replied' })); // B1-S: also in unknown mode
  });

  it('with the setting unreadable and never read as mark (detect before), nobody is kept out: as before this setting', async () => {
    setModes('detect');
    await markStop(SCOPE, LEAD, { at: REPLIED_AT, kind: 'replied', replyId: 'gm-2' });
    await processDueEnrollments();
    setModes(new Error('settings down'));
    await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(db.exitEnrollment).not.toHaveBeenCalledWith('e1', 'replied');
  });

  it('what a sequence sends is recorded as outreach by the id Gmail gave it, and nothing is added to the message', async () => {
    await processDueEnrollments();
    expect(Buffer.from(mockSend.mock.calls[0][0].requestBody.raw, 'base64url').toString()).not.toMatch(/X-Send-Ref/i);
    await new Promise((r) => setImmediate(r)); // the record is detached from the send
    expect([...store.items.values()]).toEqual([expect.objectContaining({ pk: `outreach-sent#${encodeURIComponent(MAILBOX)}#gm-1`, userId: 'user-1', recipients: [expect.stringMatching(/^[0-9a-f]{64}$/)] })]);
    expect(JSON.stringify([...store.items.values()])).not.toContain(LEAD); // the lead's address is kept only as a keyed digest
  });

  it('a send whose record cannot be written still counts as sent (it went out), and the failure is logged and counted', async () => {
    const { outreachRecordFailures, resetOutreachRecordFailures } = jest.requireActual('../services/outreachStopStore');
    resetOutreachRecordFailures();
    store.fail.put = { code: 'InternalServerError', times: 1 };
    await processDueEnrollments();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.advanceEnrollment).toHaveBeenCalled();
    expect((console.warn as jest.Mock).mock.calls.map((c) => String(c[0])).join(' ')).toContain('could not record an outreach send');
    expect(outreachRecordFailures()).toBe(1);
  });
});

// ENG-3401 B1-M (design v2.4, PR 2 tests 3, 7, 9, 10): which failure decides the hold, through the real mailbox check.
describe('B1-M: which failure decides the hold', () => {
  const held = (id: string) => db.snoozeEnrollment.mock.calls.filter((c) => c[0] === id).pop();
  const status = (s: number, msg = `status ${s}`) => Object.assign(new Error(msg), { response: { status: s } });
  /** e1 after step 1 went out (the real send), plus a copy of it as another enrollment of the same mailbox. */
  const afterStep1 = async () => {
    await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(1);
    db.snoozeEnrollment.mockClear();
    mockSend.mockClear();
    return { e1: { ...enrollment }, e2: { ...enrollment, enrollmentId: 'e2' } };
  };
  const due = (...rows: any[]) => db.getAllDueEnrollments.mockResolvedValue(rows.map((r) => ({ ...r })));
  let clock: jest.SpyInstance | undefined;
  const later = (ms: number) => { const at = Date.now() + ms; clock = jest.spyOn(Date, 'now').mockReturnValue(at); };
  afterEach(() => { clock?.mockRestore(); clock = undefined; });

  it('a send recorded without its mailbox account is about that message (message|gmail|-); the other enrollments of the mailbox are still read (test 7)', async () => {
    const { e1, e2 } = await afterStep1();
    const { accountId: _drop, ...noAccount } = e1.emailSends[0];
    due({ ...e1, emailSends: [noAccount] }, e2);
    await processDueEnrollments();
    expect(held('e1')!.slice(3)).toEqual(['message_unreadable', 'mailbox', expect.anything(), { detail: 'send_record_incomplete' }]);
    expect(db.noteMailboxHold).toHaveBeenCalledWith('seq-1', 'message|gmail|-', { since: expect.any(String), label: 'your connected mailbox' });
    expect(mockThreadGet).toHaveBeenCalledTimes(1); // e2's thread (step 1 read nothing): the incomplete record skipped no sibling
    expect(held('e2')).toBeUndefined();
    expect(mockSend).toHaveBeenCalledTimes(1); // e2 read fine and went on
  });

  it.each([
    ['a deleted thread and a revoked mailbox', status(404, 'Requested entity was not found.'), status(401, 'Unauthorized'), 'mailbox_disconnected'],
    ['a revoked mailbox and a deleted thread (order does not matter)', status(401, 'Unauthorized'), status(404, 'Requested entity was not found.'), 'mailbox_disconnected'],
    ['a deleted thread and a busy provider', status(404, 'Requested entity was not found.'), status(503, 'Backend Error'), 'mailbox_busy'],
    ['an unknown error and a deleted thread', new Error('something odd'), status(404, 'Requested entity was not found.'), 'mailbox_unknown_error'],
  ])('two sends failing on one enrollment (%s): the priority rule picks the hold (test 9)', async (_n, first, second, reason) => {
    const { e1 } = await afterStep1();
    const send2 = { ...e1.emailSends[0], messageId: 'gm-9', threadId: 'th-9' };
    due({ ...e1, emailSends: [e1.emailSends[0], send2] });
    mockThreadGet.mockImplementation(async (p: any) => { throw p.id === 'th-9' ? second : first; });
    await processDueEnrollments();
    expect(held('e1')![3]).toBe(reason);
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });

  it.each([
    ['busy (a 503)', status(503, 'Backend Error'), 'mailbox_busy', undefined],
    ['disconnected (a 401)', status(401, 'Unauthorized'), 'mailbox_disconnected', 'revoked'],
  ])('a sibling read within 2 minutes of an account-wide failure is held for the same class, without reading (test 10): %s', async (_n, err, reason, detail) => {
    const { e1, e2 } = await afterStep1();
    due(e1);
    mockThreadGet.mockRejectedValue(err);
    await processDueEnrollments();
    expect(held('e1')![3]).toBe(reason);
    const reads = mockThreadGet.mock.calls.length;
    due(e2);
    later(60_000); // a minute later
    await processDueEnrollments();
    expect(mockThreadGet).toHaveBeenCalledTimes(reads);
    expect(held('e2')![3]).toBe(reason);
    // B2 (intended change): a busy hold carries its back-off count (the first busy look: 1).
    expect(held('e2')![6]).toEqual({ ...(detail ? { detail } : {}), account: { provider: 'gmail', accountId: MAILBOX, label: MAILBOX }, ...(reason === 'mailbox_busy' ? { busyCount: 1 } : {}) });
  });

  it('after the 2 minutes the sibling is read again', async () => {
    const { e1, e2 } = await afterStep1();
    due(e1);
    mockThreadGet.mockRejectedValue(status(503, 'Backend Error'));
    await processDueEnrollments();
    mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound] } });
    due({ ...e2, currentStep: 3 }); // past the last step: read, then completed (a send at a moved clock would leave pacing state for later tests)
    later(3 * 60_000);
    await processDueEnrollments();
    expect(mockThreadGet).toHaveBeenCalledTimes(2);
    expect(held('e2')).toBeUndefined();
    expect(db.completeEnrollment).toHaveBeenCalledWith('e2', 'completed', 'completed', 'email', false);
  });

  // B2 (intended change): busy backs off from half an hour (30 min·2^n, ±20 %, at most 6 h) instead of a flat 6 hours.
  it("a 429 that is still a 429 after Gmail's own retry is busy, looked at in half an hour the first time (test 3; B2 back-off)", async () => {
    const { e1 } = await afterStep1();
    due(e1);
    mockThreadGet.mockRejectedValue(status(429, 'Too Many Requests'));
    await processDueEnrollments();
    expect(mockThreadGet).toHaveBeenCalledTimes(2); // the read and Gmail's one retry
    const [, retryAt, , reason] = held('e1')!;
    expect(reason).toBe('mailbox_busy');
    const minutes = (Date.parse(retryAt as string) - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThanOrEqual(24);
    expect(minutes).toBeLessThanOrEqual(36);
    expect(held('e1')![6]).toMatchObject({ busyCount: 1 });
  });
});

describe('a follow-up is a real Gmail reply in the thread, and a reply to it still stops the sequence (CAN-SPAM)', () => {
  const rawOf = (call: any[]) => Buffer.from(call[0].requestBody.raw, 'base64url').toString();
  const headerOf = (raw: string, name: string) => new RegExp(`^${name}: (.*)$`, 'mi').exec(raw.split('\r\n\r\n')[0])?.[1];
  const outbound2 = {
    ...outbound, id: 'gm-3', internalDate: String(Date.parse('2026-12-03T10:00:00Z')),
    payload: { ...outbound.payload, headers: header({ From: MAILBOX, To: LEAD, Subject: 'Re: Step 1', 'Message-ID': '<out-2@mail.gmail.com>', 'In-Reply-To': '<out-1@mail.gmail.com>' }) },
  };
  /** Steps 2 and 3 have no subject of their own: they follow up in step 1's thread. */
  const followUpSequence = () => ({ ...sequence(), steps: sequence().steps.map((s) => (s.stepNumber === 1 ? s : { ...s, subject: '' })) });
  /** What getReplyThread reads of the previous send (format metadata, Message-ID/References/Subject). */
  const metadataOf = (msg: any) => ({ data: { id: msg.id, threadId: msg.threadId, payload: { headers: msg.payload.headers } } });

  beforeEach(() => {
    db.getSequence.mockResolvedValue(followUpSequence() as any);
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => metadataOf(id === 'gm-3' ? outbound2 : outbound));
    mockSend.mockResolvedValueOnce({ data: { id: 'gm-1', threadId: 'th-1' } }).mockResolvedValueOnce({ data: { id: 'gm-3', threadId: 'th-1' } });
  });

  it('step 2 goes into step 1\'s thread with In-Reply-To, References and "Re: <step 1 subject>"', async () => {
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(2);
    const [, second] = mockSend.mock.calls;
    expect(second[0].requestBody.threadId).toBe('th-1');
    const raw = rawOf(second);
    expect(headerOf(raw, 'Subject')).toBe('Re: Step 1');
    expect(headerOf(raw, 'In-Reply-To')).toBe('<out-1@mail.gmail.com>');
    expect(headerOf(raw, 'References')).toBe('<out-1@mail.gmail.com>');
    expect(mockMessageGet).toHaveBeenCalledWith(expect.objectContaining({ id: 'gm-1', format: 'metadata', metadataHeaders: ['Message-ID', 'References', 'Subject'] }), expect.anything());
    expect(enrollment.emailSends[1]).toEqual({ provider: 'gmail', accountId: MAILBOX, messageId: 'gm-3', threadId: 'th-1', to: LEAD });
  });

  it('the lead answers the threaded step 2: step 3 is never sent and the enrollment ends as engagement', async () => {
    await sendStep1ThenRunStep2();
    expect(mockSend).toHaveBeenCalledTimes(2);
    mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, outbound2, { ...inbound({ 'In-Reply-To': '<out-2@mail.gmail.com>', Subject: 'Re: Step 1' }, 'Sure, Tuesday works.'), id: 'gm-4', internalDate: String(Date.parse('2026-12-04T10:00:00Z')) }] } });
    const stats = await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement', undefined, undefined, expect.objectContaining({ cause: 'reply' }));
    expect(stats).toMatchObject({ sent: 0, exited: 1 });
  });

  it('the previous email is gone (404): step 2 goes as a new email with step 1\'s subject, never "Re:"', async () => {
    mockMessageGet.mockRejectedValue(Object.assign(new Error('Requested entity was not found.'), { code: 404 }));
    await sendStep1ThenRunStep2();
    const raw = rawOf(mockSend.mock.calls[1]);
    expect(mockSend.mock.calls[1][0].requestBody.threadId).toBeUndefined();
    expect(headerOf(raw, 'Subject')).toBe('Step 1');
    expect(headerOf(raw, 'In-Reply-To')).toBeUndefined();
  });

  it('step 3 answers step 2: In-Reply-To is step 2\'s Message-ID and References carry the whole chain; one read per follow-up', async () => {
    mockSend.mockReset()
      .mockResolvedValueOnce({ data: { id: 'gm-1', threadId: 'th-1' } })
      .mockResolvedValueOnce({ data: { id: 'gm-3', threadId: 'th-1' } })
      .mockResolvedValueOnce({ data: { id: 'gm-5', threadId: 'th-1' } });
    const step2Meta = { ...outbound2, payload: { ...outbound2.payload, headers: header({ Subject: 'Re: Step 1', 'Message-ID': '<out-2@mail.gmail.com>', References: '<out-1@mail.gmail.com>' }) } };
    mockMessageGet.mockImplementation(async ({ id }: { id: string }) => metadataOf(id === 'gm-3' ? step2Meta : outbound));
    mockThreadGet.mockImplementation(async () => ({ data: { id: 'th-1', messages: [outbound, outbound2] } }));
    await sendStep1ThenRunStep2();
    mockMessageGet.mockClear();
    await processDueEnrollments();
    expect(mockSend).toHaveBeenCalledTimes(3);
    const raw = rawOf(mockSend.mock.calls[2]);
    expect(headerOf(raw, 'Subject')).toBe('Re: Step 1');
    expect(headerOf(raw, 'In-Reply-To')).toBe('<out-2@mail.gmail.com>');
    expect(headerOf(raw, 'References')).toBe('<out-1@mail.gmail.com> <out-2@mail.gmail.com>');
    const threadReads = mockMessageGet.mock.calls.filter((c) => (c[0].metadataHeaders ?? []).includes('References'));
    expect(threadReads.map((c) => c[0].id)).toEqual(['gm-3']); // the previous send only, and the send itself reads nothing more
  });

  it('a step with a subject of its own starting "Re:" is sent as a new email without it', async () => {
    db.getSequence.mockResolvedValue({ ...sequence(), steps: sequence().steps.map((s) => (s.stepNumber === 2 ? { ...s, subject: 'Re: Something else' } : s)) } as any);
    await sendStep1ThenRunStep2();
    const raw = rawOf(mockSend.mock.calls[1]);
    expect(headerOf(raw, 'Subject')).toBe('Something else');
    expect(headerOf(raw, 'In-Reply-To')).toBeUndefined();
  });
});
