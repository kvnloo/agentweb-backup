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
const mockGetAccountById = jest.fn();

jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: jest.fn().mockImplementation(() => ({ setCredentials: jest.fn() })) },
    gmail: jest.fn(() => ({
      users: {
        messages: { send: (...a: any[]) => mockSend(...a), list: (...a: any[]) => mockList(...a) },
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
  crmDb: { getLeadById: jest.fn() },
  userDb: { getUserById: jest.fn() },
}));
jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() },
}));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn() } }));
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
  },
}));

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { crmDb, userDb } from '../services/db';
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
  const { google } = jest.requireMock('googleapis');
  google.auth.OAuth2.mockImplementation(() => ({ setCredentials: jest.fn() }));
  google.gmail.mockImplementation(() => ({
    users: { messages: { send: mockSend, list: mockList }, threads: { get: mockThreadGet } },
  }));
  jest.requireMock('../config/integrations').getGmailConfig.mockResolvedValue({ clientId: 'c', clientSecret: 's' });
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});

  enrollment = {
    enrollmentId: 'e1', sequenceId: 'seq-1', userId: 'user-1', listId: 'list-1', leadId: 'lead-1',
    leadEmail: LEAD, currentStep: 0, status: 'active', enrolledAt: '2026-12-01T00:00:00.000Z',
  };
  db.getAllDueEnrollments.mockImplementation(async () => (enrollment.status === 'active' ? [{ ...enrollment }] : []));
  db.claimEnrollment.mockResolvedValue(true);
  db.releaseEnrollmentClaim.mockResolvedValue(undefined);
  db.snoozeEnrollment.mockResolvedValue(undefined);
  db.completeEnrollment.mockResolvedValue(undefined);
  db.exitEnrollment.mockImplementation(async (_id, reason) => { enrollment.status = 'exited'; enrollment.exitReason = reason; });
  // Stores what the worker records about a delivered send, as the real table would.
  db.advanceEnrollment.mockImplementation(async (...args: any[]) => {
    const [, nextStep, , channel, delivered, emailSend] = args;
    enrollment.currentStep = nextStep;
    if (delivered && channel === 'email') enrollment.lastEmailSentAt = '2026-12-01T10:00:00.500Z';
    if (emailSend) enrollment.emailSends = [...(enrollment.emailSends ?? []), emailSend];
  });
  db.getSequence.mockResolvedValue(sequence() as any);
  (crmDb.getLeadById as jest.Mock).mockResolvedValue({ leadId: 'lead-1', email: LEAD });
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1' }); // mailbox-only: no Resend domain
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  (settingsService.getSetting as jest.Mock).mockResolvedValue({
    settingValue: JSON.stringify({
      senders: [{ id: 'g1', email: MAILBOX, fromName: 'Owner', senderType: 'gmail', connectedAccountId: MAILBOX }],
      defaultSenderId: 'g1',
    }),
  });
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

describe('native mailbox reply stops the sequence (ENG-3401)', () => {
  it('suppresses due step 2 after a direct Gmail reply when the user has no Resend domain', async () => {
    mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [outbound, inbound({}, 'Yes, call me Friday.')] } });

    const stats = await sendStep1ThenRunStep2();

    expect(mockSend).toHaveBeenCalledTimes(1); // step 2 was never sent
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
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
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'engagement');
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

  const bounce = (status: string, diagnostic: string) => ({
    ...inbound({}, ''),
    payload: {
      mimeType: 'multipart/report',
      headers: header({
        From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
        Subject: 'Delivery Status Notification (Failure)',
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

  it('exits as bounced on a hard bounce, even with no reply exit configured', async () => {
    db.getSequence.mockResolvedValue(sequence([]) as any);
    threadWith(bounce('5.1.1', '550-5.1.1 The email account that you tried to reach does not exist.'));
    await sendStep1ThenRunStep2();
    expect(step2Sent()).toBe(false);
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'bounced');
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

    it('does not consult a mailbox when the previous step went out through Resend', async () => {
      (settingsService.getSetting as jest.Mock).mockResolvedValue({
        settingValue: JSON.stringify({ senders: [{ id: 'r1', email: 'hi@acme.com', fromName: 'A' }], defaultSenderId: 'r1' }),
      });
      await processDueEnrollments();
      expect(mockList).not.toHaveBeenCalled();
      expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    });
  });
});
