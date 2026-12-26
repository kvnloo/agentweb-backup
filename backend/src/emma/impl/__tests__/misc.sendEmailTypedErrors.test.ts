/**
 * ENG-2064: send_email_from_sender failed 3/3 observed calls classified as the
 * generic `Error` bucket. Every structured failure must carry a typed `reason`
 * and an HTTP-range `code`, so toolResultError -> classifyToolErrorClass lands
 * in a semantic class instead of the legacy-name fallback. Providers are mocked:
 * no email is sent.
 */

const mockResolveSenderForSend = jest.fn();
const mockSendAsSender = jest.fn();
class MockSenderDailyLimitExceededError extends Error {}

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../../../services/outreachPause', () => ({ ...jest.requireActual('../../../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../../../services/crmSenderService', () => ({
  resolveSenderForSend: (...a: any[]) => mockResolveSenderForSend(...a),
}));
jest.mock('../../../services/sendAsSender', () => ({
  sendAsSender: (...a: any[]) => mockSendAsSender(...a),
  SenderDailyLimitExceededError: MockSenderDailyLimitExceededError,
}));
const mockMailingAddress: { value: string | null } = { value: null };
jest.mock('../../../services/mailingAddress', () => ({
  ...jest.requireActual('../../../services/mailingAddress'),
  getMailingAddressOrNull: jest.fn(async () => mockMailingAddress.value),
}));
const mockOurLeadRows = jest.fn();
jest.mock('../../../services/contactGuard', () => ({
  ...jest.requireActual('../../../services/contactGuard'),
  ourLeadRowsFor: (...a: any[]) => mockOurLeadRows(...a),
}));
jest.mock('../../../services/emailProviderService', () => ({
  emailProviderErrorStatus: (e: any) => e?.providerStatus,
}));

import { sendEmailFromConfiguredSender } from '../misc';
import { toolResultError } from '../../../utils/toolResultError';
import { classifyToolErrorClass } from '../../../utils/toolErrorClassifier';

const resendSender = { id: 's1', email: 'ops@example.test', fromName: 'Ops', senderProvider: 'resend' };
const gmailSender = { id: 's2', email: 'me@example.test', fromName: 'Me', senderProvider: 'gmail', connectedAccountId: 'ca1' };
const senders = (list: any[]) => jest.fn().mockResolvedValue({ success: true, senders: list, defaultSenderId: list[0]?.id });
const valid = { to: 'lead@example.test', subject: 'Hi', text: 'Body' };

const classOf = (result: any) => {
  const err = toolResultError(result);
  expect(err).not.toBeNull();
  return classifyToolErrorClass(err);
};

beforeEach(() => {
  jest.clearAllMocks();
  mockOurLeadRows.mockReset().mockResolvedValue([]);
  mockMailingAddress.value = null;
  mockResolveSenderForSend.mockImplementation(async (_u: string, id: string, email: string) => ({ id, email, senderProvider: ({ s1: 'resend', s2: 'gmail', s3: 'outlook' } as Record<string, string>)[id] }));
});

describe('sendEmailFromConfiguredSender typed failures (ENG-2064)', () => {
  it('provider throws a plain Error -> provider_unavailable, upstream_5xx (not generic Error)', async () => {
    mockSendAsSender.mockRejectedValue(new Error('Something broke'));
    const r = await sendEmailFromConfiguredSender('u1', valid, senders([resendSender]));
    expect(r).toMatchObject({ success: false, reason: 'provider_unavailable', code: 502 });
    expect(classOf(r)).toBe('upstream_5xx');
  });

  it('provider rejects with a 4xx status -> provider_rejected keeps the status', async () => {
    mockSendAsSender.mockRejectedValue(Object.assign(new Error('domain not verified'), { statusCode: 403 }));
    const r = await sendEmailFromConfiguredSender('u1', valid, senders([resendSender]));
    expect(r).toMatchObject({ success: false, reason: 'provider_rejected', code: 403 });
    expect(classOf(r)).toBe('auth');
  });

  it('mailbox token failure -> needs_reconnect classified auth', async () => {
    mockSendAsSender.mockRejectedValue(new Error('invalid_grant'));
    const r = await sendEmailFromConfiguredSender('u1', valid, senders([gmailSender]));
    expect(r).toMatchObject({ success: false, reason: 'needs_reconnect', code: 401 });
    expect(classOf(r)).toBe('auth');
  });

  it('daily cap -> daily_limit classified rate_limit', async () => {
    mockSendAsSender.mockRejectedValue(new MockSenderDailyLimitExceededError('cap reached'));
    const r = await sendEmailFromConfiguredSender('u1', valid, senders([resendSender]));
    expect(r).toMatchObject({ success: false, reason: 'daily_limit' });
    expect(classOf(r)).toBe('rate_limit');
  });

  it('what it sends to a lead of ours is marked as outreach; to anybody else it is not; when that cannot be told it is (ENG-3401)', async () => {
    mockSendAsSender.mockResolvedValue({ provider: 'gmail', messageId: 'm1' });
    mockOurLeadRows.mockResolvedValue([{ leadId: 'l1' }]);
    await sendEmailFromConfiguredSender('u1', valid, senders([gmailSender]));
    expect(mockSendAsSender.mock.calls[0][2]).toMatchObject({ outreach: { leads: ['lead@example.test'] } });
    expect(mockOurLeadRows).toHaveBeenCalledWith(['u1'], 'lead@example.test');
    mockOurLeadRows.mockResolvedValue([]);
    await sendEmailFromConfiguredSender('u1', valid, senders([gmailSender]));
    expect(mockSendAsSender.mock.calls[1][2]).not.toHaveProperty('outreach');
    mockOurLeadRows.mockRejectedValue(new Error('down'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await sendEmailFromConfiguredSender('u1', valid, senders([gmailSender]));
    expect(mockSendAsSender.mock.calls[2][2]).toMatchObject({ outreach: true });
  });

  it('the lead lookup never holds the send up past 1.5 s: past it the email goes, recorded as outreach (ENG-3401)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      mockSendAsSender.mockResolvedValue({ provider: 'gmail', messageId: 'm1' });
      mockOurLeadRows.mockImplementation(() => new Promise(() => undefined)); // a lookup that hangs
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      const sending = sendEmailFromConfiguredSender('u1', valid, senders([gmailSender]));
      await jest.advanceTimersByTimeAsync(1499);
      expect(mockSendAsSender).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await sending;
      expect(mockSendAsSender.mock.calls[0][2]).toMatchObject({ outreach: true });
    } finally { jest.useRealTimers(); }
  });

  it('the lead lookup runs alongside the checks before the send, so it adds no wait of its own (ENG-3401)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      mockSendAsSender.mockResolvedValue({ provider: 'gmail', messageId: 'm1' });
      const later = <T,>(ms: number, v: T) => new Promise<T>((resolve) => setTimeout(() => resolve(v), ms));
      mockOurLeadRows.mockImplementation(() => later(1000, [{ leadId: 'l1' }]));
      const resolveSender = mockResolveSenderForSend.getMockImplementation()!;
      mockResolveSenderForSend.mockImplementation(async (...a: any[]) => later(1000, await resolveSender(...a)));
      const sending = sendEmailFromConfiguredSender('u1', valid, senders([gmailSender]));
      await jest.advanceTimersByTimeAsync(1001);
      expect(mockSendAsSender).toHaveBeenCalledTimes(1); // one second, not two
      await sending;
      expect(mockSendAsSender.mock.calls[0][2]).toMatchObject({ outreach: { leads: [valid.to] } });
    } finally { jest.useRealTimers(); }
  });

  it('slow checks before the send never use up the lead lookup\'s time: a non-lead is not recorded as outreach (ENG-3401)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      mockSendAsSender.mockResolvedValue({ provider: 'gmail', messageId: 'm1' });
      const later = <T,>(ms: number, v: T) => new Promise<T>((resolve) => setTimeout(() => resolve(v), ms));
      mockOurLeadRows.mockImplementation(() => later(1800, [])); // not a lead; the answer comes after 1.8 s
      const resolveSender = mockResolveSenderForSend.getMockImplementation()!;
      mockResolveSenderForSend.mockImplementation(async (...a: any[]) => later(2000, await resolveSender(...a))); // the checks take 2 s
      const sending = sendEmailFromConfiguredSender('u1', valid, senders([gmailSender]));
      await jest.advanceTimersByTimeAsync(2100);
      await sending;
      expect(mockSendAsSender.mock.calls[0][2]).not.toHaveProperty('outreach');
    } finally { jest.useRealTimers(); }
  });

  it('a sender that is not Gmail: nobody is looked up as a lead and nothing is marked as outreach (only Gmail sends are recorded) (ENG-3401)', async () => {
    mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm1' });
    mockOurLeadRows.mockResolvedValue([{ leadId: 'l1' }]);
    for (const sender of [resendSender, { ...gmailSender, id: 's3', senderProvider: 'outlook' }]) await sendEmailFromConfiguredSender('u1', valid, senders([sender]));
    // The only lookup is the unsubscribe footer's (CAN-SPAM, every provider): one per send, never the outreach record's.
    expect(mockOurLeadRows).toHaveBeenCalledTimes(2);
    for (const call of mockSendAsSender.mock.calls) expect(call[2]).not.toHaveProperty('outreach');
  });

  describe('CAN-SPAM: an email to a lead of ours carries its unsubscribe link and the company mailing address', () => {
    const leadRow = { listId: 'L1', leadId: 'D1', email: 'lead@example.test', createdAt: '2026-12-01T00:00:00Z' };

    it('to a lead: both parts get the link (and the address), with one-click headers, on every provider', async () => {
      mockMailingAddress.value = 'Acme\n1 Main St';
      mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm1' });
      mockOurLeadRows.mockResolvedValue([leadRow]);
      for (const sender of [resendSender, gmailSender, { ...gmailSender, id: 's3', senderProvider: 'outlook' }]) {
        mockSendAsSender.mockClear();
        const r = await sendEmailFromConfiguredSender('u1', { ...valid, html: '<p>Hi</p>' }, senders([sender]));
        expect(r).toMatchObject({ success: true });
        expect(r.mailingAddressMissing).toBeUndefined();
        const sent = mockSendAsSender.mock.calls[0][2];
        expect(sent.html).toMatch(/^<p>Hi<\/p><div [^>]*><div [^>]*>Acme<br>1 Main St<\/div><a href="[^"]*crm-unsubscribe\?listId=L1&leadId=D1/);
        expect(sent.text).toMatch(/^Body\n\n--\nAcme\n1 Main St\nUnsubscribe: \S*crm-unsubscribe\?listId=L1&leadId=D1/);
        expect(sent.headers['List-Unsubscribe']).toContain('/lists/L1/leads/D1/');
      }
    });

    it('to a lead with no address set: sent with the link, and the answer says the address is missing', async () => {
      mockMailingAddress.value = null;
      mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm1' });
      mockOurLeadRows.mockResolvedValue([leadRow]);
      const r = await sendEmailFromConfiguredSender('u1', valid, senders([resendSender]));
      expect(r).toMatchObject({ success: true, mailingAddressMissing: true, note: expect.stringContaining('CAN-SPAM') });
      expect(mockSendAsSender.mock.calls[0][2].headers).toBeDefined();
    });

    it('to anybody who is not a lead: exactly as written, no note', async () => {
      mockMailingAddress.value = 'Acme';
      mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm1' });
      mockOurLeadRows.mockResolvedValue([]);
      const r = await sendEmailFromConfiguredSender('u1', { ...valid, html: '<p>Hi</p>' }, senders([resendSender]));
      const sent = mockSendAsSender.mock.calls[0][2];
      expect([sent.html, sent.text, sent.headers]).toEqual(['<p>Hi</p>', 'Body', undefined]);
      expect(r.mailingAddressMissing).toBeUndefined();
      expect(r.leadFooterUnverified).toBeUndefined();
      expect(r.note).toBeUndefined();
    });

    it('a lookup that fails still sends (as written): never a new refusal on this path', async () => {
      jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm1' });
      mockOurLeadRows.mockRejectedValue(new Error('down'));
      const r = await sendEmailFromConfiguredSender('u1', valid, senders([resendSender]));
      expect(r).toMatchObject({ success: true, leadFooterUnverified: true, note: expect.stringContaining('without its unsubscribe link') });
      expect(mockSendAsSender.mock.calls[0][2].text).toBe('Body');
    });

    it('a lookup slower than 1.5 s: sent as written within the limit, with the same note', async () => {
      jest.useFakeTimers();
      try {
        jest.spyOn(console, 'warn').mockImplementation(() => {});
        mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm1' });
        mockOurLeadRows.mockImplementation(() => new Promise(() => {}));
        const pending = sendEmailFromConfiguredSender('u1', valid, senders([resendSender]));
        await jest.advanceTimersByTimeAsync(1600);
        const r = await pending;
        expect(r).toMatchObject({ success: true, leadFooterUnverified: true });
        expect(mockSendAsSender.mock.calls[0][2].headers).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('no senders -> no_sender classified not_found, nothing sent', async () => {
    const r = await sendEmailFromConfiguredSender('u1', valid, senders([]));
    expect(r).toMatchObject({ success: false, reason: 'no_sender' });
    expect(classOf(r)).toBe('not_found');
    expect(mockSendAsSender).not.toHaveBeenCalled();
  });

  it('unknown sender_id -> sender_not_found classified not_found', async () => {
    const r = await sendEmailFromConfiguredSender('u1', { ...valid, senderId: 'nobody@x.test' }, senders([resendSender]));
    expect(r).toMatchObject({ success: false, reason: 'sender_not_found' });
    expect(classOf(r)).toBe('not_found');
  });

  it('bad recipient / missing body -> invalid_args', async () => {
    const bad = await sendEmailFromConfiguredSender('u1', { ...valid, to: 'not-an-email' }, senders([resendSender]));
    expect(bad).toMatchObject({ reason: 'invalid_recipient' });
    expect(classOf(bad)).toBe('invalid_args');
    const empty = await sendEmailFromConfiguredSender('u1', { ...valid, text: ' ' }, senders([resendSender]));
    expect(empty).toMatchObject({ reason: 'missing_field' });
    expect(classOf(empty)).toBe('invalid_args');
  });

  it('mailbox sender without connected account -> sender_misconfigured classified auth', async () => {
    const r = await sendEmailFromConfiguredSender('u1', valid, senders([{ ...gmailSender, connectedAccountId: undefined }]));
    expect(r).toMatchObject({ reason: 'sender_misconfigured' });
    expect(classOf(r)).toBe('auth');
  });

  it('success path unchanged', async () => {
    mockSendAsSender.mockResolvedValue({ messageId: 'm1' });
    const r = await sendEmailFromConfiguredSender('u1', valid, senders([resendSender]));
    expect(r).toMatchObject({ success: true, emailId: 'm1', from: 'ops@example.test' });
  });
});

it('ENG-3401: a paused account is a refusal that says so, not a daily limit or a failed provider', async () => {
  const { OutreachPausedError, OUTREACH_PAUSED_MESSAGE } = jest.requireMock('../../../services/outreachPause');
  mockSendAsSender.mockRejectedValue(new OutreachPausedError('s1'));
  expect(await sendEmailFromConfiguredSender('u1', valid, senders([resendSender]))).toEqual(expect.objectContaining({ success: false, blocked: true, reason: 'outreach_paused', code: 423, error: OUTREACH_PAUSED_MESSAGE }));
});
