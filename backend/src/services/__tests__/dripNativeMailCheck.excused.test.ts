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

// B2 (M1): what a reply found by searching does (settings and the stores are stand-ins; the decisions are the real ones).
jest.mock('../replyOptOutMode', () => ({ getReplyStopMode: jest.fn(), getReplyOptOutMode: jest.fn(), getReplyStopModeForUsers: (...a: unknown[]) => (jest.requireMock('../replyOptOutMode') as any).getReplyStopMode(...a), ReplyStopScopesUnreadableError: class ReplyStopScopesUnreadableError extends Error {} })); // CAN: the scoped read answers as the global one here
jest.mock('../outreachStop', () => ({ markOutreachStop: jest.fn() }));
jest.mock('../bounceSuppression', () => ({ suppressAddress: jest.fn() }));

import { getReplyOptOutMode, getReplyStopMode, ReplyStopScopesUnreadableError } from '../replyOptOutMode';
import { markOutreachStop } from '../outreachStop';
import { suppressAddress } from '../bounceSuppression';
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
  (getReplyStopMode as jest.Mock).mockReset().mockResolvedValue('off');
  (getReplyOptOutMode as jest.Mock).mockReset().mockResolvedValue('off');
  (markOutreachStop as jest.Mock).mockReset().mockResolvedValue({ stopped: true });
  (suppressAddress as jest.Mock).mockReset().mockResolvedValue({ flagged: 1, failed: 0 });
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
    await expect(checkNativeMailbox(enrollment(excused), sequence, LEAD)).resolves.toMatchObject({ exit: 'engagement' });
  });

  it('a reply that answers some other message counts too (we cannot tell it is not ours; stopping is the safe reading)', async () => {
    mockFindInboundFrom.mockResolvedValue([msg({ id: 'r1', headers: { to: MAILBOX, 'in-reply-to': '<lost@acme>' } })]);
    await expect(checkNativeMailbox(enrollment(excused), sequence, LEAD)).resolves.toMatchObject({ exit: 'engagement' });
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
    await expect(checkNativeMailbox(enrollment({ ...excused, emailSends: [send1, send2] }), sequence, LEAD)).resolves.toMatchObject({ exit: 'engagement' });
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
    await expect(checkNativeMailbox(enrollment(excusedN1), sequence, LEAD)).resolves.toMatchObject({ exit: 'engagement' });
    mockGetSentThread.mockResolvedValue([sent(), notice('n1'), notice('n3', '550 5.1.1 The email account that you tried to reach does not exist')]);
    await expect(checkNativeMailbox(enrollment(excusedN1), { exitConditions: {} } as any, LEAD)).resolves.toMatchObject({ exit: expect.stringMatching(/^bounced/) });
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

describe('M1: after a Continue past a missing conversation, a reply found by searching is handled as a proven reply to that email', () => {
  const excused = { excusedSends: [{ sendKey: K1, by: 'u1', at: '2026-12-20T00:00:00.000Z' }] };
  const AUTH = 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b; spf=pass (google.com: domain of lead@contractor.com) smtp.mailfrom=lead@contractor.com; dmarc=pass (p=NONE) header.from=contractor.com';
  const leadMail = (bodyText: string, over: Partial<ThreadMessage> = {}) => msg({
    id: 'r1', subject: 'About your note', bodyText, headers: { to: MAILBOX }, fromHeaders: [`Lead <${LEAD}>`], labelIds: ['INBOX'], authenticationResults: AUTH, ...over,
  } as any);
  const noExit: any = { exitConditions: {} };
  const setModes = (stop: string, optOut: string) => { (getReplyStopMode as jest.Mock).mockResolvedValue(stop); (getReplyOptOutMode as jest.Mock).mockResolvedValue(optOut); };

  it('an interested reply, mark mode, a sequence that does not exit on reply: the person is kept out of outreach and nothing more is sent', async () => {
    setModes('mark', 'mark');
    mockFindInboundFrom.mockResolvedValue([leadMail('Sounds good, tell me more about pricing.')]);
    // B1-S: the reply rule decided it (the sequence does not end on a reply): the exit carries its cause, and the stop row where the reply came from
    await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toEqual({
      exit: 'engagement', cause: { cause: 'reply_rule', at: expect.any(String), stopAt: '2026-12-03T00:00:00.000Z', stopKind: 'replied', channel: 'gmail' },
    });
    expect(markOutreachStop).toHaveBeenCalledWith('u1', LEAD, { receivedAt: '2026-12-03T00:00:00Z', kind: 'replied', replyId: 'r1', channel: 'gmail', viaAccount: MAILBOX, answeredEnrollmentId: 'e1', classifierVersion: 'v2-2026-12' });
    expect(suppressAddress).not.toHaveBeenCalled();
  });

  it('"please stop", both settings mark: marked do-not-contact (the opt-out path), the enrollment ends as unsubscribed', async () => {
    setModes('mark', 'mark');
    mockFindInboundFrom.mockResolvedValue([leadMail('Please stop emailing me.')]);
    await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toMatchObject({ exit: 'unsubscribed' });
    expect(suppressAddress).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1', listId: 'l1', leadId: 'lead-1' }), LEAD, expect.objectContaining({ reason: 'opted-out' }));
    // r1 A1: do-not-contact marks the owner's rows only; the stop row (organisation-wide, like a plain reply's) is written too
    expect(markOutreachStop).toHaveBeenCalledTimes(1);
    expect(markOutreachStop).toHaveBeenCalledWith('u1', LEAD, expect.objectContaining({ kind: 'asked_to_stop', replyId: 'r1', channel: 'gmail' }));
    // r2: the stop row first, then do-not-contact (a failed stop row must leave the lead active, so the reply is read again)
    expect((markOutreachStop as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((suppressAddress as jest.Mock).mock.invocationCallOrder[0]);
  });

  it('r2: "please stop", both mark, the stop row cannot be written: do-not-contact is NOT written (the lead stays active) and the reply is held to be read again', async () => {
    setModes('mark', 'mark');
    (markOutreachStop as jest.Mock).mockResolvedValue({ failed: 1 });
    mockFindInboundFrom.mockResolvedValue([leadMail('Please stop emailing me.')]);
    const err = await caught(checkNativeMailbox(enrollment(excused), noExit, LEAD));
    expect(err).toBeInstanceOf(NativeMailCheckDeferredError);
    expect(err).toMatchObject({ cls: 'reply_record_unavailable' });
    expect(suppressAddress).not.toHaveBeenCalled();
  });

  it('r1 A1: "please stop", opt-out mark, stop detect or off: do-not-contact as before, no stop row (nothing changes outside mark)', async () => {
    for (const stop of ['detect', 'off']) {
      (markOutreachStop as jest.Mock).mockClear(); (suppressAddress as jest.Mock).mockClear();
      setModes(stop, 'mark');
      mockFindInboundFrom.mockResolvedValue([leadMail('Please stop emailing me.')]);
      await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toEqual({ exit: 'unsubscribed' });
      expect(suppressAddress).toHaveBeenCalledTimes(1);
      expect(markOutreachStop).not.toHaveBeenCalled();
    }
  });

  it('"please stop", opt-out detect, stop mark: not marked do-not-contact, kept out of outreach as a request to stop (B1-S test 1: asked_to_stop, was not_interested)', async () => {
    setModes('mark', 'detect');
    mockFindInboundFrom.mockResolvedValue([leadMail('Please stop emailing me.')]);
    await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toMatchObject({ exit: 'engagement', cause: { cause: 'reply_rule', stopKind: 'asked_to_stop' } });
    expect(suppressAddress).not.toHaveBeenCalled();
    expect(markOutreachStop).toHaveBeenCalledWith('u1', LEAD, expect.objectContaining({ kind: 'asked_to_stop' }));
  });

  it('detect mode: nothing is written (as for any proven reply); the sequence exits if it exits on reply, otherwise it keeps sending', async () => {
    setModes('detect', 'detect');
    mockFindInboundFrom.mockResolvedValue([leadMail('Please stop emailing me.')]);
    await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toBeNull();
    await expect(checkNativeMailbox(enrollment(excused), sequence, LEAD)).resolves.toMatchObject({ exit: 'engagement' });
    expect(markOutreachStop).not.toHaveBeenCalled();
    expect(suppressAddress).not.toHaveBeenCalled();
    expect((console.log as jest.Mock).mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/would stop automated outreach|asks to unsubscribe \(detect only/);
  });

  it('ENG-3401 CAN: the stop mode is read in the sequence owner\'s scopes: a listed owner is mark (stop written, rule exit), another stays detect (nothing written)', async () => {
    (getReplyOptOutMode as jest.Mock).mockResolvedValue('detect');
    (getReplyStopMode as jest.Mock).mockImplementation(async (ids?: string[]) => (ids?.[0] === 'u-listed' ? 'mark' : 'detect')); // the scoped read, as the mock delegates it
    mockFindInboundFrom.mockResolvedValue([leadMail('Sounds good, tell me more about pricing.')]);
    await expect(checkNativeMailbox(enrollment({ ...excused, userId: 'u-listed' }), noExit, LEAD)).resolves.toMatchObject({ exit: 'engagement', cause: { cause: 'reply_rule' } });
    expect(markOutreachStop).toHaveBeenCalledWith('u-listed', LEAD, expect.objectContaining({ kind: 'replied' }));
    (markOutreachStop as jest.Mock).mockClear();
    await expect(checkNativeMailbox(enrollment({ ...excused, userId: 'u-other' }), noExit, LEAD)).resolves.toBeNull();
    expect(markOutreachStop).not.toHaveBeenCalled();
    expect((getReplyStopMode as jest.Mock).mock.calls).toEqual([[['u-listed']], [['u-other']]]);
  });

  it('the proofs still apply: a reply whose sender is not verified, or bulk-looking, writes nothing in mark mode', async () => {
    setModes('mark', 'mark');
    mockFindInboundFrom.mockResolvedValue([leadMail('Please stop emailing me.', { authenticationResults: undefined } as any)]);
    await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toBeNull();
    expect(markOutreachStop).not.toHaveBeenCalled();
    expect(suppressAddress).not.toHaveBeenCalled();
  });

  it('an out-of-office notice found by searching is not a reply to stop on', async () => {
    setModes('mark', 'mark');
    mockFindInboundFrom.mockResolvedValue([leadMail('I am out of the office until January 5 with limited access to email.', { subject: 'Automatic reply: About your note', headers: { to: MAILBOX, 'auto-submitted': 'auto-replied' } })]);
    await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toBeNull();
    expect(markOutreachStop).not.toHaveBeenCalled();
  });

  it('r1 B1: a scope is listed and the sequence owner\'s scopes cannot be read: the reply is held like a stop that cannot be recorded (read again later), not dropped as if the global mode were detect', async () => {
    (getReplyOptOutMode as jest.Mock).mockResolvedValue('detect');
    (getReplyStopMode as jest.Mock).mockRejectedValue(new ReplyStopScopesUnreadableError()); // what the scoped read throws while a scope is listed
    mockFindInboundFrom.mockResolvedValue([leadMail('Sounds good, tell me more.')]);
    const err = await caught(checkNativeMailbox(enrollment(excused), noExit, LEAD));
    expect(err).toBeInstanceOf(NativeMailCheckDeferredError);
    expect(err).toMatchObject({ cls: 'reply_record_unavailable' });
    expect(markOutreachStop).not.toHaveBeenCalled();
    // the same for a request to stop: the rule's mode is read before anything is written, so it cannot be told: held, read again, and do-not-contact is NOT written
    // either (the lead stays active, so the next pass reads the reply again: B1-S r2)
    (getReplyOptOutMode as jest.Mock).mockResolvedValue('mark');
    mockFindInboundFrom.mockResolvedValue([leadMail('Please stop emailing me.')]);
    expect(await caught(checkNativeMailbox(enrollment(excused), noExit, LEAD))).toMatchObject({ cls: 'reply_record_unavailable' });
    expect(markOutreachStop).not.toHaveBeenCalled();
    expect(suppressAddress).not.toHaveBeenCalled();
    // a reading that has no reply to judge does not ask for the scopes at all
    (getReplyStopMode as jest.Mock).mockClear();
    mockFindInboundFrom.mockResolvedValue([]);
    await expect(checkNativeMailbox(enrollment(excused), noExit, LEAD)).resolves.toBeNull();
    expect(getReplyStopMode).not.toHaveBeenCalled();
  });

  it('a stop that cannot be recorded holds the lead (nothing sent) as our reply record', async () => {
    setModes('mark', 'mark');
    (markOutreachStop as jest.Mock).mockResolvedValue({ failed: true });
    mockFindInboundFrom.mockResolvedValue([leadMail('Sounds good, tell me more.')]);
    const err = await caught(checkNativeMailbox(enrollment(excused), noExit, LEAD));
    expect(err).toBeInstanceOf(NativeMailCheckDeferredError);
    expect(err).toMatchObject({ cls: 'reply_record_unavailable' });
  });

  it('without the excuse nothing changes: a normal conversation still needs a reply citing our email for the stop (main behaviour)', async () => {
    setModes('mark', 'mark');
    mockGetSentThread.mockResolvedValue([sent()]);
    mockFindInboundFrom.mockResolvedValue([leadMail('Sounds good, tell me more.')]);
    await checkNativeMailbox(enrollment(), noExit, LEAD);
    expect(markOutreachStop).not.toHaveBeenCalled();
  });
});

describe('M2: only a failed read of the email\'s own conversation is "conversation missing"', () => {
  it('the conversation was read and the search for the lead\'s mail hit a vanished message (404): an unknown read failure, naming no email', async () => {
    mockGetSentThread.mockResolvedValue([sent()]);
    mockFindInboundFrom.mockRejectedValue(Object.assign(new Error('Requested entity was not found.'), { status: 404 }));
    const err = await caught(checkNativeMailbox(enrollment(), sequence, LEAD));
    expect(err).toBeInstanceOf(NativeMailCheckDeferredError);
    expect(err).toMatchObject({ cls: 'unknown' });
    expect((err as any).detail).toBeUndefined();
    expect((err as any).send).toBeUndefined();
  });

  it('a search failing busy or disconnected keeps its class', async () => {
    mockGetSentThread.mockResolvedValue([sent()]);
    mockFindInboundFrom.mockRejectedValue(Object.assign(new Error('Backend Error'), { status: 503 }));
    await expect(caught(checkNativeMailbox(enrollment(), sequence, LEAD))).resolves.toMatchObject({ cls: 'busy' });
  });

  it('after a Continue past a missing conversation, a vanished message in the search is also unknown (never a new "missing" hold on the same email)', async () => {
    mockFindInboundFrom.mockRejectedValue(Object.assign(new Error('Requested entity was not found.'), { status: 404 }));
    const err = await caught(checkNativeMailbox(enrollment({ excusedSends: [{ sendKey: K1, by: 'u1', at: 'x' }] }), sequence, LEAD));
    expect(err).toMatchObject({ cls: 'unknown' });
    expect((err as any).send).toBeUndefined();
  });
});
