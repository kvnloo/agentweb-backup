/** ENG-3401 AR edge case 12: on a message-only LinkedIn sequence, a LinkedIn event ("accepted your invitation") is not a reply. */
jest.mock('../dripSequenceDb', () => ({ dripSequenceDb: { setEnrollmentLinkedInProviderId: jest.fn() } }));
jest.mock('../dripNativeMailCheck', () => ({ NativeMailCheckDeferredError: class extends Error { constructor(reason: string, readonly accountLevel: boolean) { super(reason); } } }));
jest.mock('../linkedInOutreachService', () => ({ linkedInOutreachService: { probeAccountSession: jest.fn(), getMessagesWithContact: jest.fn(), resolveAccountId: jest.fn(), resolveProviderId: jest.fn() } }));
jest.mock('../dripLinkedInReads', () => ({ accountMemberId: jest.fn(), backingOffMs: jest.fn(() => 0), linkedInErrorKind: jest.fn(), looksLikeLinkedInPersonId: jest.fn(), ProfileReadHeldError: class extends Error {}, readLinkedInProfile: jest.fn() }));
jest.mock('../agentMode/linkedInDailyVolumeGate', () => ({ resolveLinkedInAccountForWrite: jest.fn() }));

import { findLinkedInReply } from '../dripLinkedInReply';
import { linkedInOutreachService } from '../linkedInOutreachService';
import { resolveLinkedInAccountForWrite } from '../agentMode/linkedInDailyVolumeGate';

const li = linkedInOutreachService as any;
const enrollment: any = { enrollmentId: 'e1', userId: 'user-1', currentStep: 1, enrolledAt: '2026-12-01T00:00:00Z', linkedInProviderId: 'prov-ada', linkedInAccountId: 'own-1' };
const sequence: any = { sequenceId: 's1', steps: [{ channel: 'linkedin', linkedInAccountId: 'own-1' }, { channel: 'linkedin' }] }; // messages only, no request step
const m = (over: any) => ({ id: 'm', provider_id: 'p', text: 'x', is_sender: 0, is_event: 0, sender_id: 'prov-ada', timestamp: '2026-12-02T00:00:00Z', ...over });

beforeEach(() => {
  jest.resetAllMocks();
  (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue({ ownerUserId: 'user-1' });
  li.probeAccountSession.mockResolvedValue('connected');
});

it('an "accepted your invitation" event is not a reply', async () => {
  li.getMessagesWithContact.mockResolvedValue([m({ id: 'ev', is_event: 1, text: 'Ada accepted your invitation' })]);
  expect(await findLinkedInReply(enrollment, sequence, null)).toBeNull();
});

it('a message the lead wrote after the event still is', async () => {
  li.getMessagesWithContact.mockResolvedValue([m({ id: 'ev', is_event: 1, timestamp: '2026-12-02T00:00:00Z' }), m({ id: 'real', text: 'Thanks for connecting, call me', timestamp: '2026-12-03T00:00:00Z' })]);
  expect((await findLinkedInReply(enrollment, sequence, null))?.id).toBe('real');
});

it('as before: our own messages and messages from before the enrollment are not replies', async () => {
  li.getMessagesWithContact.mockResolvedValue([m({ id: 'ours', is_sender: 1 }), m({ id: 'old', timestamp: '2026-11-01T00:00:00Z' })]);
  expect(await findLinkedInReply(enrollment, sequence, null)).toBeNull();
});
