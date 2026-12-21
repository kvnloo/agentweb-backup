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

it('a proven reply is reported to HubSpot, even with every stop mode off; the verdict is unchanged', async () => {
  mockGetSentThread.mockResolvedValue([sent, msg({ id: 'r1', bodyText: 'Yes, call me' })]);
  const verdict = await checkNativeMailbox(enrollment, { exitConditions: { onEmailEngagement: ['replied'] } } as any, LEAD);
  await flush();
  expect(verdict).toEqual({ exit: 'engagement' });
  expect(mockNotify).toHaveBeenCalledTimes(1);
  expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'replied', userId: 'u1', addresses: [LEAD], dedupeKey: 'reply:gmail:r1', text: 'Yes, call me', mailbox: MAILBOX, at: '2026-12-03T00:00:00Z' }));
});

it('an auto-reply or a bounce is not reported', async () => {
  mockGetSentThread.mockResolvedValue([sent, msg({ id: 'a1', headers: { 'auto-submitted': 'auto-replied' } })]);
  expect(await checkNativeMailbox(enrollment, { exitConditions: {} } as any, LEAD)).toBeNull();
  await flush();
  expect(mockNotify).not.toHaveBeenCalled();
});

it('a hook that throws does not change the verdict', async () => {
  mockNotify.mockImplementation(() => { throw new Error('boom'); });
  mockGetSentThread.mockResolvedValue([sent, msg({ id: 'r1' })]);
  await expect(checkNativeMailbox(enrollment, { exitConditions: { onEmailEngagement: ['replied'] } } as any, LEAD)).resolves.toEqual({ exit: 'engagement' });
  await flush();
});
