/**
 * HubSpot activity sync hook in the sequence mailbox check: a proven reply is reported (one event per reply message id, the lead's address),
 * whatever the stop modes say; mail that is not a reply is never reported; the check's verdict is the same with or without the hook.
 */
const mockGetSentThread = jest.fn();
const mockFindInboundFrom = jest.fn();
jest.mock('../emailProviderService', () => ({
  ...jest.requireActual('../emailProviderService'),
  bootstrapEmailProviders: jest.fn(async () => undefined),
  getEmailProvider: jest.fn(() => ({ getSentThread: mockGetSentThread, findInboundFrom: mockFindInboundFrom })),
}));
jest.mock('../replyOptOutMode', () => ({ getReplyStopMode: jest.fn(async () => 'off'), getReplyOptOutMode: jest.fn(async () => 'off'), getReplyStopModeForUsers: jest.fn(async () => 'off'), ReplyStopScopesUnreadableError: class extends Error {} }));
jest.mock('../outreachStop', () => ({ markOutreachStop: jest.fn() }));
jest.mock('../bounceSuppression', () => ({ suppressAddress: jest.fn() }));
const mockNotify = jest.fn();
jest.mock('../hubspotActivitySync', () => ({ notifyHubSpotActivity: (...a: unknown[]) => mockNotify(...a) }));

import { checkNativeMailbox, evaluateSentThread, __resetNativeMailOutagesForTests } from '../dripNativeMailCheck';
import type { ThreadMessage } from '../emailProviderService';

const LEAD = 'lead@contractor.com';
const MAILBOX = 'owner@acme.com';
const send1 = { provider: 'gmail' as const, accountId: MAILBOX, messageId: 'm1', threadId: 't1', to: LEAD };
const enrollment: any = { enrollmentId: 'e1', sequenceId: 's1', userId: 'u1', listId: 'l1', leadId: 'lead-1', leadEmail: LEAD, status: 'active', currentStep: 1, enrolledAt: '2026-12-01T00:00:00.000Z', emailSends: [send1] };
const msg = (over: Partial<ThreadMessage>): ThreadMessage => ({ id: 'x', isCorrelatedSend: false, fromMailbox: false, from: LEAD, subject: 'Re: Step 1', headers: {}, bodyText: 'Sounds good', receivedAt: '2026-12-03T00:00:00Z', ...over });
const sent = msg({ id: 'm1', isCorrelatedSend: true, fromMailbox: true, from: MAILBOX, subject: 'Step 1', receivedAt: '2026-12-02T00:00:00Z', headers: { 'message-id': '<m1@acme>' } });
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  mockGetSentThread.mockReset(); mockFindInboundFrom.mockReset().mockResolvedValue([]); mockNotify.mockReset();
  __resetNativeMailOutagesForTests();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('a reply carries its message id in the verdict (now on every branch, not only the owner-continued one)', () => {
  expect(evaluateSentThread([sent, msg({ id: 'r1' })], LEAD)).toMatchObject({ replied: true, replyIds: ['r1'] });
  expect(evaluateSentThread([sent], LEAD)).toEqual({ replied: false, bounce: null, why: [] });
});

const AUTH = 'mx.google.com; dkim=pass header.i=@contractor.com header.s=s header.b=b; spf=pass (google.com: domain of lead@contractor.com) smtp.mailfrom=lead@contractor.com; dmarc=pass (p=NONE) header.from=contractor.com';
/** A reply as the stop logic proves one: the lead's own provider-verified address, personal mail, answering our email. */
const proven = (over: Partial<ThreadMessage> = {}) => msg({
  id: 'r1', bodyText: 'Yes, call me', fromHeaders: [`Lead <${LEAD}>`], labelIds: ['INBOX'], authenticationResults: AUTH,
  headers: { to: MAILBOX, 'in-reply-to': '<m1@acme>' }, ...over,
} as any);
const exitOnReply: any = { exitConditions: { onEmailEngagement: ['replied'] } };

it('a proven reply is reported once (the lead, the reply id, its text), even with every stop mode off; the verdict is unchanged', async () => {
  mockGetSentThread.mockResolvedValue([sent, proven()]);
  const verdict = await checkNativeMailbox(enrollment, exitOnReply, LEAD);
  await flush();
  expect(verdict).toEqual({ exit: 'engagement', cause: { cause: 'reply', at: expect.any(String), channel: 'gmail' } });
  expect(mockNotify).toHaveBeenCalledTimes(1);
  expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'replied', userId: 'u1', addresses: [LEAD], dedupeKey: 'reply:gmail:r1', text: 'Yes, call me', mailbox: MAILBOX, at: '2026-12-03T00:00:00Z' }));
  expect(mockNotify.mock.calls[0][0].askedToStop).toBeUndefined();
});

it('S2: a forged From (the lead\'s address, no provider verification) still ends the sequence as before, but is NOT reported', async () => {
  mockGetSentThread.mockResolvedValue([sent, proven({ authenticationResults: undefined } as any)]);
  expect(await checkNativeMailbox(enrollment, exitOnReply, LEAD)).toEqual({ exit: 'engagement', cause: { cause: 'reply', at: expect.any(String), channel: 'gmail' } }); // the check's own behaviour is unchanged (a reply, recorded as one)
  await flush();
  expect(mockNotify).not.toHaveBeenCalled();
});

it('S2: a colleague answering our email (verified, but not the lead) is NOT reported as the lead\'s reply', async () => {
  const colleagueAuth = AUTH.replace(/lead@contractor\.com/g, 'pat@contractor.com');
  mockGetSentThread.mockResolvedValue([sent, proven({ from: 'pat@contractor.com', fromHeaders: ['Pat <pat@contractor.com>'], authenticationResults: colleagueAuth } as any)]);
  await checkNativeMailbox(enrollment, exitOnReply, LEAD);
  await flush();
  expect(mockNotify).not.toHaveBeenCalled();
});

it('S2: bulk mail from the lead (a list header) is NOT reported', async () => {
  mockGetSentThread.mockResolvedValue([sent, proven({ headers: { to: MAILBOX, 'in-reply-to': '<m1@acme>', 'list-unsubscribe': '<mailto:x@contractor.com>' } } as any)]);
  await checkNativeMailbox(enrollment, exitOnReply, LEAD);
  await flush();
  expect(mockNotify).not.toHaveBeenCalled();
});

it('S3: a proven reply asking to stop is reported with askedToStop; a "not interested" one without it', async () => {
  mockGetSentThread.mockResolvedValue([sent, proven({ id: 'r1', bodyText: 'Please remove me from your list.' }), proven({ id: 'r2', bodyText: 'Not interested, thanks.', receivedAt: '2026-12-04T00:00:00Z' } as any)]);
  await checkNativeMailbox(enrollment, exitOnReply, LEAD);
  await flush();
  const byId = Object.fromEntries(mockNotify.mock.calls.map((c) => [c[0].dedupeKey, c[0]]));
  expect(byId['reply:gmail:r1']).toMatchObject({ askedToStop: true });
  expect(byId['reply:gmail:r2'].askedToStop).toBeUndefined();
});

it('an auto-reply or a bounce is not reported', async () => {
  mockGetSentThread.mockResolvedValue([sent, proven({ id: 'a1', headers: { to: MAILBOX, 'in-reply-to': '<m1@acme>', 'auto-submitted': 'auto-replied' } } as any)]);
  await checkNativeMailbox(enrollment, { exitConditions: {} } as any, LEAD);
  await flush();
  expect(mockNotify).not.toHaveBeenCalled();
});

it('a hook that throws does not change the verdict', async () => {
  mockNotify.mockImplementation(() => { throw new Error('boom'); });
  mockGetSentThread.mockResolvedValue([sent, proven()]);
  await expect(checkNativeMailbox(enrollment, exitOnReply, LEAD)).resolves.toEqual({ exit: 'engagement', cause: { cause: 'reply', at: expect.any(String), channel: 'gmail' } });
  await flush();
});
