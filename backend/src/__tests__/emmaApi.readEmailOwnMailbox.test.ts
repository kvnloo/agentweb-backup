/**
 * POST /api/emma/email with `own_mailbox_only` (set by the external-MCP
 * read_email tool): a teammate's org-shared mailbox is refused server-side,
 * the caller's own mailbox is served, and the internal path (no flag) is
 * unchanged.
 */
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const USERS: Record<string, any> = {
  'caller-1': { userId: 'caller-1', email: 'caller@example.com', isAdmin: false, roles: ['customer'] },
};

const mockStopped = jest.fn().mockResolvedValue([]);
jest.mock('../services/outreachStop', () => ({ stoppedRecipients: (...a: any[]) => mockStopped(...a) }));
const mockRecord = jest.fn();
jest.mock('../services/sentMessageShadow', () => ({ recordSuccessfulSend: (...a: any[]) => mockRecord(...a) }));
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn(async (id: string) => USERS[id] ?? null) },
}));
jest.mock('../services/tokenUsageService', () => ({
  checkTokenUsage: jest.fn().mockResolvedValue({
    allowed: true, warning: false, used: 0, allowance: null, bonus: 0,
    effectiveAllowance: null, percentUsed: 0, month: '2026-10',
  }),
}));
const mockGetChatSession = jest.fn();
jest.mock('../services/chatbotService', () => ({ chatbotDb: { getChatSession: (...a: any[]) => mockGetChatSession(...a) } }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

const mockListEmails = jest.fn();
const mockSendEmail = jest.fn();
const mockResolveEmailAccount = jest.fn();
jest.mock('../services/emailProviderService', () => ({
  bootstrapEmailProviders: jest.fn().mockResolvedValue(undefined),
  resolveEmailAccount: (...args: any[]) => mockResolveEmailAccount(...args),
  withAccessGuard: (_u: any, _r: any, _o: any, read: () => any) => read(),
}));

const mockBlockedRecipients = jest.fn().mockResolvedValue([]);
const mockRecipientTrust = jest.fn().mockResolvedValue([]);
jest.mock('../services/senderDomainAge', () => ({ youngSenderWarning: jest.fn().mockResolvedValue(null) }));
jest.mock('../services/contactGuard', () => ({
  blockedRecipients: (...a: any[]) => mockBlockedRecipients(...a),
  blockedMessage: (b: string[]) => `Not sent: ${b.join(', ')} is marked do-not-contact`,
  contactCheckFailureMessage: (e: any) => (/could not be read/.test(String(e?.message)) ? 'UNREADABLE' : /Too many recipients/.test(String(e?.message)) ? 'TOOMANY' : 'Not sent: could not check do-not-contact'),
  unreadableRecipientError: 'UNREADABLE',
  tooManyRecipientsError: 'TOOMANY',
  recipientTrust: (...a: any[]) => mockRecipientTrust(...a), // by default no recipient is a lead of ours: the outreach gate has nothing to look at
}));

const mockUnsubscribeForDirectSend = jest.fn<Promise<{ body: string; headers?: Record<string, string> }>, any[]>(async (i: any) => ({ body: i.body }));
jest.mock('../services/directSendUnsubscribe', () => ({ unsubscribeForDirectSend: (...a: any[]) => mockUnsubscribeForDirectSend(...a) }));
const mockReserveDirectSend = jest.fn().mockResolvedValue(null);
jest.mock('../services/directSendCap', () => ({ reserveDirectSend: (...a: any[]) => mockReserveDirectSend(...a) }));

import emmaApiRoutes from '../routes/emmaApi';

const SECRET = 'read-email-own-mailbox-secret';
const PROVIDER = { listEmails: mockListEmails, sendEmail: mockSendEmail };
const accountOwnedBy = (ownerUserId: string) => ({ platform: 'gmail', provider: PROVIDER, accountId: 'acct-1', ownerUserId });

let app: express.Application;
const token = () => jwt.sign({ userId: 'caller-1', email: 'caller@example.com', isAdmin: false }, SECRET, { expiresIn: 300 });
const post = (body: Record<string, unknown>) =>
  request(app).post('/api/emma/email').set('Authorization', `Bearer ${token()}`).send(body);

beforeAll(() => {
  process.env.JWT_SECRET = SECRET;
  app = express();
  app.use(express.json());
  app.use('/api/emma', emmaApiRoutes);
});
afterAll(() => { delete process.env.JWT_SECRET; });
beforeEach(() => {
  jest.clearAllMocks();
  mockListEmails.mockResolvedValue([{ id: 'm1' }]);
});

describe('POST /api/emma/email send and do-not-contact (ENG-673)', () => {
  it('refuses with 409 and never calls the provider when a recipient is do-not-contact', async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockBlockedRecipients.mockResolvedValueOnce(['blocked@example.com']);
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'blocked@example.com', subject: 's', body: 'b' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual(expect.objectContaining({ code: 'do_not_contact', blocked: ['blocked@example.com'] }));
    expect(mockBlockedRecipients).toHaveBeenCalledWith(['caller-1', 'caller-1'], 'blocked@example.com', undefined, undefined);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('refuses with 503 and sends nothing when the do-not-contact check fails', async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockBlockedRecipients.mockRejectedValueOnce(new Error('dynamo down'));
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'ok@example.com', subject: 's', body: 'b' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('do_not_contact_unverified');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('refuses with 422 and its own code when a recipient cannot be read safely (a retry cannot fix it), and tells the caller what to change', async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockBlockedRecipients.mockRejectedValueOnce(new Error('Recipient "dead@le\uFE0Fad.com" could not be read safely'));
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'dead@le\uFE0Fad.com', subject: 's', body: 'b' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ code: 'recipient_unreadable', message: 'UNREADABLE' });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('refuses with 422 and its own code when there are more than 1,000 recipients (not a failed check to retry)', async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockBlockedRecipients.mockRejectedValueOnce(new Error('Too many recipients to check against do-not-contact'));
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'a@example.com', subject: 's', body: 'b' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ code: 'too_many_recipients', message: 'TOOMANY' });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('still sends when nobody is blocked', async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockSendEmail.mockResolvedValue({ messageId: 'm9', threadId: 't9' });
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'ok@example.com', subject: 's', body: 'b' });
    expect(res.status).toBe(200);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/emma/email send and the outreach gate (ENG-3401)', () => {
  const sendBody = (extra: Record<string, unknown> = {}) => ({ account_id: 'acct-1', action: 'send', to: 'lead@practice.com', subject: 's', body: 'b', ...extra });
  beforeEach(() => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockSendEmail.mockResolvedValue({ messageId: 'm1', threadId: 't1' });
    mockSendEmail.mockClear();
    mockRecipientTrust.mockReset().mockResolvedValue([]);
  });

  it('refuses with 409 an address validation found undeliverable, even with the acknowledgement', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'undeliverable' }]);
    const res = await post(sendBody({ acknowledge_unverified: true }));
    expect(res.status).toBe(409);
    expect(res.body).toEqual(expect.objectContaining({ code: 'undeliverable', undeliverable: ['lead@practice.com'] }));
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('looks up the caller and the owner, and every recipient: to, cc and bcc', async () => {
    await post(sendBody({ cc: 'c@practice.com', bcc: 'b@practice.com' }));
    expect(mockRecipientTrust).toHaveBeenCalledWith(['caller-1', 'caller-1'], 'lead@practice.com', 'c@practice.com', 'b@practice.com');
  });

  it('asks with 428 and the numbers before sending to an unverified lead', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'unvalidated' }]);
    const res = await post(sendBody());
    expect(res.status).toBe(428);
    expect(res.body).toEqual(expect.objectContaining({ code: 'needs_confirmation', unvalidated: 1 }));
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('sends once acknowledge_unverified is true', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'unvalidated' }]);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res = await post(sendBody({ acknowledge_unverified: true }));
    expect(res.status).toBe(200);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('checks a reply like any other send (an earlier message id says nothing about who this one goes to)', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'undeliverable' }]);
    const res = await post(sendBody({ reply_to_message_id: 'm0', acknowledge_unverified: true }));
    expect(res.status).toBe(409);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('refuses with 503 and sends nothing when the validation lookup fails', async () => {
    mockRecipientTrust.mockRejectedValue(new Error('dynamo down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await post(sendBody());
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('email_validation_unverified');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe('POST /api/emma/email own_mailbox_only', () => {
  it('refuses a teammate-shared mailbox for external read_email and never calls the provider', async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('teammate-9'));
    const res = await post({ account_id: 'acct-1', action: 'list', own_mailbox_only: true });
    expect(res.status).toBe(403);
    expect(mockListEmails).not.toHaveBeenCalled();
  });

  it("serves the caller's own mailbox for external read_email", async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    const res = await post({ account_id: 'acct-1', action: 'list', own_mailbox_only: true });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ emails: [{ id: 'm1' }], count: 1 });
  });

  it('leaves the internal path (no flag) unchanged: teammate-shared read still served', async () => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('teammate-9'));
    const res = await post({ account_id: 'acct-1', action: 'list' });
    expect(res.status).toBe(200);
    expect(mockListEmails).toHaveBeenCalledWith('teammate-9', 'acct-1', 'INBOX', 20);
  });

  it('rejects a get with more than 50 message_ids before calling the provider', async () => {
    const mockGetEmails = jest.fn().mockResolvedValue([]);
    mockResolveEmailAccount.mockResolvedValue({ ...accountOwnedBy('caller-1'), provider: { ...PROVIDER, getEmails: mockGetEmails } });
    const ids = Array.from({ length: 51 }, (_, i) => `m${i}`);
    const res = await post({ account_id: 'acct-1', action: 'get', message_ids: ids, own_mailbox_only: true });
    expect(res.status).toBe(400);
    expect(mockGetEmails).not.toHaveBeenCalled();

    const ok = await post({ account_id: 'acct-1', action: 'get', message_ids: ids.slice(0, 50), own_mailbox_only: true });
    expect(ok.status).toBe(200);
    expect(mockGetEmails).toHaveBeenCalledTimes(1);
  });
});

describe('POST /api/emma/email send and the mailbox daily limit (ENG-3401)', () => {
  beforeEach(() => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockSendEmail.mockResolvedValue({ messageId: 'm1', threadId: 't1' });
    mockBlockedRecipients.mockResolvedValue([]); mockRecipientTrust.mockResolvedValue([]); mockReserveDirectSend.mockResolvedValue(null); mockUnsubscribeForDirectSend.mockImplementation(async (i: any) => ({ body: i.body })); // earlier tests leave failing implementations behind
  });
  it('a paused mailbox answers 429 with its own code and the provider is never called', async () => {
    mockReserveDirectSend.mockResolvedValueOnce({ status: 429, code: 'mailbox_daily_limit', message: 'Not sent: sending from acct-1 is paused' });
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' });
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ code: 'mailbox_daily_limit', message: 'Not sent: sending from acct-1 is paused' });
    expect(mockReserveDirectSend).toHaveBeenCalledWith('caller-1', 'acct-1', ['x@y.com', undefined, undefined]);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('a limit that cannot be checked answers 503 and sends nothing', async () => {
    mockReserveDirectSend.mockResolvedValueOnce({ status: 503, code: 'mailbox_limit_unverified', message: 'Not sent: could not check' });
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' });
    expect(res.status).toBe(503);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('a send refused by do-not-contact never uses a slot', async () => {
    mockBlockedRecipients.mockResolvedValueOnce(['x@y.com']);
    await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' });
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
  });
  it('a send the outreach gate refuses (428 or 409) never uses a slot', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'x@y.com', trust: 'unvalidated' }]);
    expect((await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' })).status).toBe(428);
    mockRecipientTrust.mockResolvedValue([{ address: 'x@y.com', trust: 'undeliverable' }]);
    expect((await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' })).status).toBe(409);
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('the body and List-Unsubscribe headers the helper prepares are what the provider sends', async () => {
    mockUnsubscribeForDirectSend.mockResolvedValueOnce({ body: '<p>Hi</p><a href="https://x">Unsubscribe</a>', headers: { 'List-Unsubscribe': '<https://y>' } });
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: '<p>Hi</p>', is_html: true });
    expect(res.status).toBe(200);
    expect(mockUnsubscribeForDirectSend).toHaveBeenCalledWith(expect.objectContaining({ to: 'x@y.com', body: '<p>Hi</p>', isHtml: true }));
    expect(mockSendEmail).toHaveBeenCalledWith('caller-1', 'acct-1', expect.objectContaining({ body: '<p>Hi</p><a href="https://x">Unsubscribe</a>', headers: { 'List-Unsubscribe': '<https://y>' } }));
  });
  it('a link that cannot be prepared answers 503 before any slot is used', async () => {
    mockUnsubscribeForDirectSend.mockRejectedValueOnce(new Error('dynamo'));
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('unsubscribe_unavailable');
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('an allowed send goes out after the slot is reserved', async () => {
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' });
    expect(res.status).toBe(200);
    expect(mockReserveDirectSend).toHaveBeenCalledTimes(1);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });
});


describe('acknowledge_unverified is a person\'s yes', () => {
  const send = (claims: Record<string, unknown>, session?: string) => {
    const signed = jwt.sign({ userId: 'caller-1', email: 'caller@example.com', isAdmin: false, ...claims }, SECRET, { expiresIn: 300 });
    const req = request(app).post('/api/emma/email').set('Authorization', `Bearer ${signed}`);
    if (session) req.set('X-AgentWeb-Session', session);
    return req.send({ action: 'send', account_id: 'acct-1', to: 'lead@x.com', subject: 's', body: 'b', acknowledge_unverified: true });
  };
  beforeEach(() => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@x.com', trust: 'unvalidated' }]);
    mockSendEmail.mockResolvedValue({ messageId: 'm1' });
    mockGetChatSession.mockImplementation(async (id: string) => {
      if (id === 'unreadable') throw new Error('throttled');
      return ({ chat: { userId: 'caller-1', sessionType: 'regular' }, old: { userId: 'caller-1' }, run: { userId: 'caller-1', sessionType: 'scheduled' }, mail: { userId: 'caller-1', sessionType: 'emma-email' }, image: { userId: 'caller-1', sessionType: 'image-generation', pageIdentifier: 'agent-mode' }, video: { userId: 'caller-1', sessionType: 'video-generation', pageIdentifier: 'agent-mode' }, report: { userId: 'caller-1', sessionType: 'report_generation', pageIdentifier: 'agent-mode' }, reportRun: { userId: 'caller-1', sessionType: 'report_generation' }, mirror: { userId: 'caller-1', sessionType: 'image-generation', pageIdentifier: 'onboarding-ad-image' }, other: { userId: 'caller-2' } } as any)[id] ?? null;
    });
  });
  afterEach(() => { mockRecipientTrust.mockResolvedValue([]); });

  it.each([['no session named', undefined], ['a scheduled run', 'run'], ['a run answering an email', 'mail'], ['a report the server made by itself', 'reportRun'], ['an image session nobody opened', 'mirror'], ["another user's session", 'other'], ['an unknown session', 'nope'], ['a session that cannot be read', 'unreadable']])(
    "is not taken from an agent's call with %s", async (_n, session) => {
      const res = await send({ _svc: true }, session);
      expect(res.status).toBe(428);
      expect(res.body.message).toContain('There is no user in this run to ask');
      expect(mockSendEmail).not.toHaveBeenCalled();
    });

  it.each([['an agent in an ordinary chat', { _svc: true }, 'chat'], ['an agent in a chat with no recorded type', { _svc: true }, 'old'], ['an agent in an image session a person opened', { _svc: true }, 'image'], ['an agent in a video session a person opened', { _svc: true }, 'video'], ['an agent in a report session a person opened', { _svc: true }, 'report'], ["the person's own login", {}, undefined], ['their own login, whatever session header it sends', {}, 'run']])(
    'is taken from %s', async (_n, claims, session) => {
      const res = await send(claims, session);
      expect(res.status).toBe(200);
      expect(mockSendEmail).toHaveBeenCalledTimes(1);
    });
});

describe('POST /api/emma/email send to somebody who replied to our outreach (ENG-3401)', () => {
  const send = (extra: Record<string, unknown> = {}) => post({ account_id: 'acct-1', action: 'send', to: 'lead@practice.com', subject: 's', body: 'b', ...extra });
  beforeEach(() => {
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockSendEmail.mockReset().mockResolvedValue({ messageId: 'm1', threadId: 't1' });
    mockRecipientTrust.mockReset().mockResolvedValue([]);
    mockStopped.mockReset().mockResolvedValue([]);
    mockRecord.mockReset();
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('refuses with its own code, whatever is acknowledged, and refuses when that cannot be checked', async () => {
    mockStopped.mockResolvedValueOnce([{ address: 'lead@practice.com', kind: 'replied' }]);
    const refused = await send({ acknowledge_unverified: true });
    expect(refused).toMatchObject({ status: 409, body: { code: 'replied', stopped: ['lead@practice.com'] } });
    expect(refused.body.message).toBe('Not sent: lead@practice.com replied to one of your outreach emails, so automated outreach to them is stopped. Do not try to reach them another way, and do not retry. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.');
    mockStopped.mockRejectedValueOnce(new Error('down'));
    expect(await send()).toMatchObject({ status: 503, body: { code: 'replied_unverified' } });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('the API and MCP never write to somebody who replied, a reply to their own message included', async () => {
    mockStopped.mockResolvedValue([{ address: 'lead@practice.com', kind: 'replied' }]);
    expect(await send({ reply_to_message_id: 'm7', purpose: 'transactional' })).toMatchObject({ status: 409, body: { code: 'replied' } });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('a send here is never recorded as outreach (no reply to it stops anybody), and any purpose argument is ignored', async () => {
    expect(await send({ purpose: 'cold' })).toMatchObject({ status: 200 });
    expect(mockSendEmail.mock.calls[0][2]).not.toHaveProperty('outreach');
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ adapter: 'emmaApi:email' }));
    expect(mockRecord.mock.calls[0][0]).not.toHaveProperty('purpose');
  });
});

describe('POST /api/emma/email send and the account-level outreach pause (ENG-3401)', () => {
  it('answers 423 with its own code, sends nothing and uses no slot', async () => {
    const { outreachPauseRefusal } = jest.requireMock('../services/outreachPause');
    mockResolveEmailAccount.mockResolvedValue(accountOwnedBy('caller-1'));
    mockBlockedRecipients.mockResolvedValue([]); mockRecipientTrust.mockResolvedValue([]); mockReserveDirectSend.mockClear(); mockSendEmail.mockClear();
    outreachPauseRefusal.mockResolvedValueOnce({ status: 423, code: 'outreach_paused', message: 'Outreach is paused for this account.' });
    const res = await post({ account_id: 'acct-1', action: 'send', to: 'x@y.com', subject: 's', body: 'b' });
    expect(res.status).toBe(423);
    expect(res.body).toEqual({ code: 'outreach_paused', message: 'Outreach is paused for this account.' });
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});
