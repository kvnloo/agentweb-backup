/**
 * ENG-3401 (B2, design v2.4 PR 3): the mailbox check reads past what the owner continued past (excusedSends), and a message hold names the email it is about.
 * - thread_missing excused: that send's conversation is not read; mail from the lead found by searching still counts (tests 1, 7).
 * - bounce_unclassified excused: only those notices are skipped; the rest of the conversation is still read, and a new unreadable notice holds again (test 8).
 * The mailbox provider is a stand-in (getSentThread / findInboundFrom); the rest of the check is real.
 */
const mockGetSentThread = jest.fn();
const mockFindInboundFrom = jest.fn();
jest.mock('../emailProviderService', () => ({
  ...jest.requireActual('../emailProviderService'),
  bootstrapEmailProviders: jest.fn(async () => undefined),
  getEmailProvider: jest.fn(() => ({ getSentThread: mockGetSentThread, findInboundFrom: mockFindInboundFrom })),
}));

import { checkNativeMailbox, evaluateSentThread, NativeMailCheckDeferredError, sendKeyOf, __resetNativeMailOutagesForTests } from '../dripNativeMailCheck';
import type { ThreadMessage } from '../emailProviderService';

const LEAD = 'lead@contractor.com';
const MAILBOX = 'owner@acme.com';
const send1 = { provider: 'gmail' as const, accountId: MAILBOX, messageId: 'm1', threadId: 't1', to: LEAD };
const send2 = { provider: 'gmail' as const, accountId: MAILBOX, messageId: 'm2', threadId: 't2', to: LEAD };
const K1 = sendKeyOf(send1);
const sequence: any = { exitConditions: { onEmailEngagement: ['replied'] } };
const enrollment = (over: Record<string, any> = {}): any => ({
  enrollmentId: 'e1', sequenceId: 's1', userId: 'u1', listId: 'l1', leadId: 'lead-1', leadEmail: LEAD, status: 'active', currentStep: 1,
  enrolledAt: '2026-12-01T00:00:00.000Z', emailSends: [send1], ...over,
});
const msg = (over: Partial<ThreadMessage>): ThreadMessage => ({
  id: 'x', isCorrelatedSend: false, fromMailbox: false, from: LEAD, subject: 'Re: Step 1', headers: {}, bodyText: 'Sounds good',
  receivedAt: '2026-12-03T00:00:00Z', ...over,
});
const sent = (id = 'm1') => msg({ id, isCorrelatedSend: true, fromMailbox: true, from: MAILBOX, subject: 'Step 1', receivedAt: '2026-12-02T00:00:00Z', headers: { 'message-id': `<${id}@acme>` } });
const notice = (id: string, text = 'Something went wrong delivering this') => msg({
  id, from: 'mailer-daemon@googlemail.com', subject: 'Delivery Status Notification (Failure)', bodyText: `${text} to ${LEAD}`,
  headers: { 'x-failed-recipients': LEAD, 'auto-submitted': 'auto-replied', 'content-type': 'multipart/report; report-type=delivery-status' },
  deliveryStatusText: `Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: 5.0.0`,
});
const caught = async (p: Promise<unknown>) => p.then(() => null, (e) => e);

beforeEach(() => {
  mockGetSentThread.mockReset();
  mockFindInboundFrom.mockReset();
  __resetNativeMailOutagesForTests();
  mockFindInboundFrom.mockResolvedValue([]);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('a hold names the email it is about', () => {
  it('a conversation that cannot be found holds thread_missing with that send', async () => {
    mockGetSentThread.mockRejectedValue(Object.assign(new Error('Requested entity was not found.'), { status: 404 }));
    const err = await caught(checkNativeMailbox(enrollment(), sequence, LEAD));
    expect(err).toBeInstanceOf(NativeMailCheckDeferredError);
    expect(err).toMatchObject({ cls: 'message', detail: 'thread_missing', send: { sendKey: K1 } });
  });

  it('a delivery notice that cannot be read holds bounce_unclassified with that send and the notice ids', async () => {
    mockGetSentThread.mockResolvedValue([sent(), notice('n1')]);
    const err = await caught(checkNativeMailbox(enrollment(), sequence, LEAD));
    expect(err).toMatchObject({ cls: 'message', detail: 'bounce_unclassified', send: { sendKey: K1, noticeIds: ['n1'] } });
  });

  it('a busy or disconnected mailbox names no send (Continue is not for those)', async () => {
    mockGetSentThread.mockRejectedValue(Object.assign(new Error('Backend Error'), { status: 503 }));
    const err = await caught(checkNativeMailbox(enrollment(), sequence, LEAD));
    expect(err).toMatchObject({ cls: 'busy' });
    expect((err as any).send).toBeUndefined();
  });
});

describe('the owner continued past a conversation that cannot be found (thread_missing)', () => {
  const excused = { excusedSends: [{ sendKey: K1, by: 'u1', at: '2026-12-20T00:00:00.000Z' }] };

  it('that conversation is not read again, and nothing holds the next step (test 1)', async () => {
    mockGetSentThread.mockRejectedValue(Object.assign(new Error('Requested entity was not found.'), { status: 404 }));
    await expect(checkNativeMailbox(enrollment(excused), sequence, LEAD)).resolves.toBeNull();
    expect(mockGetSentThread).not.toHaveBeenCalled();
    expect(mockFindInboundFrom).toHaveBeenCalledTimes(1); // mail from the lead is still looked for
  });

  it('a later reply from the lead, in another conversation, still ends it (test 7)', async () => {
    mockFindInboundFrom.mockResolvedValue([msg({ id: 'r1', subject: 'Question about your offer', headers: { to: MAILBOX } })]);
    await expect(checkNativeMailbox(enrollment(excused), sequence, LEAD)).resolves.toBe('engagement');
  });

  it('a reply that answers some other message counts too (we cannot tell it is not ours; stopping is the safe reading)', async () => {
    mockFindInboundFrom.mockResolvedValue([msg({ id: 'r1', headers: { to: MAILBOX, 'in-reply-to': '<lost@acme>' } })]);
    await expect(checkNativeMailbox(enrollment(excused), sequence, LEAD)).resolves.toBe('engagement');
  });

  it('bulk mail from the lead, mail to someone else, or mail from before the enrollment does not count', async () => {
    mockFindInboundFrom.mockResolvedValue([
      msg({ id: 'b1', headers: { to: MAILBOX, 'list-id': '<news.contractor.com>' } }),
      msg({ id: 'b2', headers: { to: 'someone@else.com' } }),
      msg({ id: 'b3', headers: { to: MAILBOX }, receivedAt: '2026-11-20T00:00:00Z' }),
    ]);
    await expect(checkNativeMailbox(enrollment(excused), sequence, LEAD)).resolves.toBeNull();
  });

  it("the enrollment's other sends are still read in full (a reply in the second conversation ends it)", async () => {
    mockGetSentThread.mockImplementation(async (_u: string, _a: string, ref: any) => (ref.messageId === 'm2' ? [sent('m2'), msg({ id: 'r2', headers: { 'in-reply-to': '<m2@acme>' } })] : []));
    await expect(checkNativeMailbox(enrollment({ ...excused, emailSends: [send1, send2] }), sequence, LEAD)).resolves.toBe('engagement');
    expect(mockGetSentThread).toHaveBeenCalledTimes(1);
  });

  it('a send the owner did not continue past is still held when it cannot be found', async () => {
    mockGetSentThread.mockRejectedValue(Object.assign(new Error('Requested entity was not found.'), { status: 404 }));
    const err = await caught(checkNativeMailbox(enrollment({ ...excused, emailSends: [send1, send2] }), sequence, LEAD));
    expect(err).toMatchObject({ detail: 'thread_missing', send: { sendKey: sendKeyOf(send2) } });
  });

  it('a search that fails is still a failed read (held for its class)', async () => {
    mockFindInboundFrom.mockRejectedValue(Object.assign(new Error('Backend Error'), { status: 503 }));
    await expect(caught(checkNativeMailbox(enrollment(excused), sequence, LEAD))).resolves.toMatchObject({ cls: 'busy' });
  });
});

describe('the owner continued past an unreadable delivery notice (bounce_unclassified)', () => {
  const excusedN1 = { excusedSends: [{ sendKey: K1, noticeId: 'n1', by: 'u1', at: '2026-12-20T00:00:00.000Z' }] };

  it('only that notice is skipped: with nothing else, the step goes', async () => {
    mockGetSentThread.mockResolvedValue([sent(), notice('n1')]);
    await expect(checkNativeMailbox(enrollment(excusedN1), sequence, LEAD)).resolves.toBeNull();
    expect(mockGetSentThread).toHaveBeenCalledTimes(1); // the conversation is still read
  });

  it('a new unreadable notice holds again, naming the new one (test 8)', async () => {
    mockGetSentThread.mockResolvedValue([sent(), notice('n1'), notice('n2')]);
    const err = await caught(checkNativeMailbox(enrollment(excusedN1), sequence, LEAD));
    expect(err).toMatchObject({ detail: 'bounce_unclassified', send: { sendKey: K1, noticeIds: ['n2'] } });
  });

  it('a reply in the same conversation still ends it, and a real hard bounce still ends it', async () => {
    mockGetSentThread.mockResolvedValue([sent(), notice('n1'), msg({ id: 'r1', headers: { 'in-reply-to': '<m1@acme>' } })]);
    await expect(checkNativeMailbox(enrollment(excusedN1), sequence, LEAD)).resolves.toBe('engagement');
    mockGetSentThread.mockResolvedValue([sent(), notice('n1'), notice('n3', '550 5.1.1 The email account that you tried to reach does not exist')]);
    await expect(checkNativeMailbox(enrollment(excusedN1), { exitConditions: {} } as any, LEAD)).resolves.toMatch(/^bounced/);
  });

  it("a notice excused on one send is not excused on another send's conversation", async () => {
    mockGetSentThread.mockImplementation(async (_u: string, _a: string, ref: any) => [sent(ref.messageId), notice('n1')]);
    const err = await caught(checkNativeMailbox(enrollment({ ...excusedN1, emailSends: [send1, send2] }), sequence, LEAD));
    expect(err).toMatchObject({ detail: 'bounce_unclassified', send: { sendKey: sendKeyOf(send2) } });
  });

  it('hostile or broken excuse entries are ignored, never crash the check', async () => {
    mockGetSentThread.mockResolvedValue([sent(), notice('n1')]);
    const junk = { excusedSends: [null, 'x', { sendKey: 5 }, { sendKey: K1, noticeId: '' }, { sendKey: K1, noticeId: 7 }] };
    await expect(caught(checkNativeMailbox(enrollment(junk), sequence, LEAD))).resolves.toMatchObject({ detail: 'bounce_unclassified' });
    await expect(caught(checkNativeMailbox(enrollment({ excusedSends: 'not a list' }), sequence, LEAD))).resolves.toMatchObject({ detail: 'bounce_unclassified' });
  });
});

describe('evaluateSentThread: the verdict lists unreadable notices only when there are some', () => {
  it('no unknownBounceIds key on an ordinary verdict (callers comparing whole verdicts are unaffected)', () => {
    expect(evaluateSentThread([sent()], LEAD)).toEqual({ replied: false, bounce: null, why: [] });
    expect(evaluateSentThread([sent(), notice('n1')], LEAD)).toMatchObject({ bounce: 'unknown', unknownBounceIds: ['n1'] });
  });
});
