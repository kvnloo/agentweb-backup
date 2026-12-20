/**
 * ENG-3401, Opslane run 3286 on #4636: an Outlook "Read:" receipt whose body is Outlook's reply divider, the quoted header block and our mail
 * (nothing typed) must not end the sequence as a reply. Runs the REAL worker, dripNativeMailCheck, gmailService (message parts, HTML to text) and the
 * shared classifier; only the Google client and storage are faked. The messages are shaped as the Gmail API returns them: multipart/alternative with a
 * text/plain and a text/html part (base64url), or an HTML part alone, with the headers a receiving Gmail adds.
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
import { htmlReplyToText } from '../services/gmailService';
import { ownText } from '../services/dripInboundReplyClassifier';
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
const OUR_SUBJECT = 'Out of office: who covers your calls?';
const DIVIDER = '_'.repeat(32);

/** The thread as Gmail returns it: our sent mail, then the lead's message (INBOX) with the parts given. */
const receipt = (parts: Array<{ mimeType: string; text: string }>, headers: Record<string, string> = {}, subject = `Read: ${OUR_SUBJECT}`) => ({
  id: 'gm-2', threadId: 'th-1', labelIds: ['INBOX', 'UNREAD'], snippet: 'Your message was read',
  internalDate: String(Date.parse('2026-12-02T10:00:00Z')),
  payload: {
    mimeType: parts.length > 1 ? 'multipart/alternative' : parts[0].mimeType,
    headers: header({
      From: `Lead <${LEAD}>`, To: MAILBOX, Subject: subject, 'In-Reply-To': '<out-1@mail.gmail.com>', References: '<out-1@mail.gmail.com>',
      'Message-ID': '<rcpt-1@outlook.example>', 'Content-Type': parts.length > 1 ? 'multipart/alternative; boundary="b1"' : `${parts[0].mimeType}; charset="utf-8"`,
      'X-MS-Has-Attach': '', 'X-Auto-Response-Suppress': 'DR, RN, NRN, OOF, AutoReply', ...headers,
    }),
    ...(parts.length > 1
      ? { parts: parts.map((p) => ({ mimeType: p.mimeType, body: { data: b64(p.text) } })) }
      : { body: { data: b64(parts[0].text) } }),
  },
});

const ourMail = {
  id: 'gm-1', threadId: 'th-1', labelIds: ['SENT'], internalDate: String(Date.parse('2026-12-01T10:00:00Z')),
  payload: { mimeType: 'text/html', headers: header({ From: MAILBOX, To: LEAD, Subject: OUR_SUBJECT, 'Message-ID': '<out-1@mail.gmail.com>' }), body: { data: b64('<p>Hi Ana, are you the right person for calls?</p>') } },
};
const OUR_MAIL_TEXT = 'Hi Ana,\r\n\r\nWhen nobody picks up, who covers your calls?\r\n\r\nManan';
const HEADER_BLOCK = `From: Manan Varma <${MAILBOX}>\r\nSent: Saturday, December 20, 2026 9:00 AM\r\nTo: Lead <${LEAD}>\r\nSubject: ${OUR_SUBJECT}`;

const run = async (message: any) => {
  mockThreadGet.mockResolvedValue({ data: { id: 'th-1', messages: [ourMail, message] } });
  await processDueEnrollments(); // step 1 goes out
  expect(mockSend).toHaveBeenCalledTimes(1);
  await processDueEnrollments(); // step 2 comes due: the mailbox is read first
  return { exited: db.exitEnrollment.mock.calls.map((c) => c[1]), step2Sent: mockSend.mock.calls.length === 2, log: (console.log as jest.Mock).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('dripNativeMailCheck')) };
};

const MAILBOX_FROM = `Manan Varma <${MAILBOX}>`;
const SENT_AT = 'Saturday, December 20, 2026 9:00 AM';
const htmlPage = (inner: string) => `<html><head><style>p.MsoNormal{margin:0}</style></head><body>${inner}<div><p>Hi Ana,</p><p>When nobody picks up, who covers your calls?</p></div></body></html>`;
/** The header block as an HTML table, one cell per label and per value. */
const table = (cells: (label: string, value: string) => string) => `<table>${cells('From:', MAILBOX_FROM.replace('<', '&lt;').replace('>', '&gt;'))}${cells('Sent:', SENT_AT)}${cells('To:', 'Lead')}${cells('Subject:', OUR_SUBJECT)}</table>`;

describe('an Outlook "Read:" receipt (divider, quoted header block, our mail, nothing typed) keeps the sequence going, through the real drip pass', () => {
  describe('the lead\'s mail has a text/plain part AND a text/html part (multipart/alternative)', () => {
    const htmlTable = htmlPage(`<div>${DIVIDER}</div>${table((l, v) => `<tr><td>${l}</td><td>${v}</td></tr>`)}`);
    it.each([
      ['"Label: value" lines (Outlook\'s own plain text)', `${DIVIDER}\r\n${HEADER_BLOCK}\r\n\r\n${OUR_MAIL_TEXT}`],
      ['each label alone on its line, the value on the next (a table written out as text)', `${DIVIDER}\r\nFrom:\r\nManan Varma <${MAILBOX}>\r\nSent:\r\n${SENT_AT}\r\nTo:\r\nLead\r\nSubject:\r\n${OUR_SUBJECT}\r\n\r\n${OUR_MAIL_TEXT}`],
      ['bold labels with the value on the next line', `${DIVIDER}\r\n**From:**\r\nManan Varma <${MAILBOX}>\r\n**Sent:**\r\n${SENT_AT}\r\n\r\n${OUR_MAIL_TEXT}`],
      ['label and value run together ("From:Manan Varma")', `${DIVIDER}\r\nFrom:Manan Varma <${MAILBOX}>\r\nSent:${SENT_AT}\r\nTo:Lead\r\nSubject:${OUR_SUBJECT}\r\n\r\n${OUR_MAIL_TEXT}`],
      ['the whole block on one line (a converter joined the lines)', `${DIVIDER} From: Manan Varma <${MAILBOX}> Sent: ${SENT_AT} To: Lead Subject: ${OUR_SUBJECT} Hi Ana, When nobody picks up, who covers your calls?`],
      ['a blank line under the divider and a header block that starts with "Sent:"', `\r\n${DIVIDER}\r\n\r\nSent:\r\n${SENT_AT}\r\nFrom:\r\nManan\r\n\r\n${OUR_MAIL_TEXT}`],
    ])('%s', async (_n, plain) => {
      expect(await run(receipt([{ mimeType: 'text/plain', text: plain }, { mimeType: 'text/html', text: htmlTable }]))).toMatchObject({ exited: [], step2Sent: true });
    });

    it('a text/plain part that is only blank falls back to the HTML part, read the same way', async () => {
      expect(await run(receipt([{ mimeType: 'text/plain', text: ' \r\n' }, { mimeType: 'text/html', text: htmlTable }]))).toMatchObject({ exited: [], step2Sent: true });
    });
  });

  describe('the lead\'s mail is HTML only, the header block a table', () => {
    it.each([
      ['a row per label and value, two cells', table((l, v) => `<tr><td>${l}</td><td>${v}</td></tr>`)],
      ['a row per label and a row per value (the value is on the next line of text)', table((l, v) => `<tr><td>${l}</td></tr><tr><td>${v}</td></tr>`)],
      ['a div in every cell', table((l, v) => `<tr><td><div>${l}</div></td><td><div>${v}</div></td></tr>`)],
      ['bold labels', table((l, v) => `<tr><td><b>${l}</b></td><td>${v}</td></tr>`)],
      ['the labels and values in separate paragraphs of one cell', table((l, v) => `<tr><td><p>${l}</p><p>${v}</p></td></tr>`)],
    ])('%s', async (_n, block) => {
      expect(await run(receipt([{ mimeType: 'text/html', text: htmlPage(`<div>${DIVIDER}</div>${block}`) }]))).toMatchObject({ exited: [], step2Sent: true });
    });

    it('the header block as bold labels and line breaks (what Outlook on the web writes) as before', async () => {
      const block = `<div id="divRplyFwdMsg"><b>From:</b> Manan Varma &lt;${MAILBOX}&gt;<br><b>Sent:</b> ${SENT_AT}<br><b>To:</b> Lead<br><b>Subject:</b> ${OUR_SUBJECT}</div>`;
      expect(await run(receipt([{ mimeType: 'text/html', text: htmlPage(`<div>${DIVIDER}</div>${block}`) }]))).toMatchObject({ exited: [], step2Sent: true });
    });
  });

  describe('controls: a person\'s words still end the sequence', () => {
    const tableHtml = htmlPage(`<div>${DIVIDER}</div>${table((l, v) => `<tr><td>${l}</td><td>${v}</td></tr>`)}`);
    it('words typed above the divider and the header block, in the plain part', async () => {
      const plain = `Thanks, interested\r\n\r\n${DIVIDER}\r\nFrom:\r\nManan Varma\r\nSent:\r\n${SENT_AT}\r\n\r\n${OUR_MAIL_TEXT}`;
      const r = await run(receipt([{ mimeType: 'text/plain', text: plain }, { mimeType: 'text/html', text: tableHtml }], {}, `Re: ${OUR_SUBJECT}`));
      expect(r).toMatchObject({ exited: ['engagement'], step2Sent: false });
    });
    it('words typed above the divider, in an HTML-only mail with a table', async () => {
      const html = htmlPage(`<div>Thanks, interested</div><div>${DIVIDER}</div>${table((l, v) => `<tr><td>${l}</td><td>${v}</td></tr>`)}`);
      expect(await run(receipt([{ mimeType: 'text/html', text: html }], {}, `Re: ${OUR_SUBJECT}`))).toMatchObject({ exited: ['engagement'], step2Sent: false });
    });
    it('a "Read:" subject with words typed above the divider is the person answering', async () => {
      const plain = `Thanks, interested\r\n\r\n${DIVIDER}\r\nFrom:\r\nManan Varma\r\n\r\n${OUR_MAIL_TEXT}`;
      expect(await run(receipt([{ mimeType: 'text/plain', text: plain }]))).toMatchObject({ exited: ['engagement'], step2Sent: false });
    });
    it('a row of underscores typed as a signature separator, with no header block under it, is the person\'s text', async () => {
      const plain = `Yes, call me Tuesday.\r\n\r\n${DIVIDER}\r\nManan Varma\r\nCEO, Acme\r\nTel 555 0100`;
      expect(await run(receipt([{ mimeType: 'text/plain', text: plain }]))).toMatchObject({ exited: ['engagement'], step2Sent: false });
    });
  });
});

describe('an HTML-only Outlook mail has an <hr> where the plain text has the divider: the header block starts the body', () => {
  const HR = '<hr style="display:inline-block;width:98%" tabindex="-1">';
  const labelled = `<div id="divRplyFwdMsg" dir="ltr"><font face="Calibri, sans-serif" style="font-size:11pt"><b>From:</b> Manan Varma &lt;${MAILBOX}&gt;<br><b>Sent:</b> ${SENT_AT}<br><b>To:</b> Lead<br><b>Subject:</b> ${OUR_SUBJECT}</font><div>&nbsp;</div></div>`;
  const tableBare = `<table><tr><td><b>From:</b></td></tr><tr><td>Manan Varma</td></tr><tr><td><b>Sent:</b></td></tr><tr><td>${SENT_AT}</td></tr><tr><td><b>To:</b></td></tr><tr><td>Lead</td></tr><tr><td><b>Subject:</b></td></tr><tr><td>${OUR_SUBJECT}</td></tr></table>`;
  const tableCells = `<table><tr><td>From:</td><td>Manan Varma</td></tr><tr><td>Sent:</td><td>${SENT_AT}</td></tr><tr><td>To:</td><td>Lead</td></tr><tr><td>Subject:</td><td>${OUR_SUBJECT}</td></tr></table>`;

  it.each([
    ['labels and values on one line each', `${HR}${labelled}`],
    ['a no-break-space paragraph above the rule', `<div>&nbsp;</div>${HR}${labelled}`],
    ['each label alone, the value in the row under it', `${HR}${tableBare}`],
    ['a table of two cells per row', `${HR}${tableCells}`],
  ])('a "Read:" receipt, %s, does not end the sequence', async (_n, top) => {
    const html = htmlPage(top);
    expect(ownText(htmlReplyToText(html))).toBe('');
    expect(await run(receipt([{ mimeType: 'text/html', text: html }]))).toMatchObject({ exited: [], step2Sent: true });
  });

  it.each([
    ['labels and values on one line each', `${HR}${labelled}`],
    ['each label alone, the value in the row under it', `${HR}${tableBare}`],
  ])('"Yes please" above the rule and the header block (%s) is the person answering, and those are their words', async (_n, rest) => {
    const html = htmlPage(`<div>Yes please</div>${rest}`);
    expect(ownText(htmlReplyToText(html))).toBe('Yes please');
    expect(await run(receipt([{ mimeType: 'text/html', text: html }], {}, `RE: ${OUR_SUBJECT}`))).toMatchObject({ exited: ['engagement'], step2Sent: false });
  });

  it.each([
    ['RE:', `RE: ${OUR_SUBJECT}`],
    ['Read:', `Read: ${OUR_SUBJECT}`],
  ])('a one-line "From: Ana — yes let\'s talk" message with a %s subject is the person answering', async (_n, subject) => {
    const html = '<html><body><div>From: Ana — yes let\'s talk</div></body></html>';
    expect(ownText(htmlReplyToText(html))).toBe('From: Ana — yes let\'s talk');
    expect(await run(receipt([{ mimeType: 'text/html', text: html }], {}, subject))).toMatchObject({ exited: ['engagement'], step2Sent: false });
  });
});

