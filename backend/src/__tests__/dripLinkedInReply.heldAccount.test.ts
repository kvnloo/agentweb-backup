/**
 * ENG-3401 (B1-M review M1): a LinkedIn reply check that cannot read the account that wrote names that account in the hold, also when the enrollment itself
 * does not carry it (the account comes from the LinkedIn step it passed). Without it the hold was keyed with no provider and told with mailbox wording.
 */
jest.mock('../services/dripSequenceDb', () => ({ dripSequenceDb: { setEnrollmentLinkedInProviderId: jest.fn() } }));
jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: { resolveAccountId: jest.fn(), probeAccountSession: jest.fn(), listUserOwnedUnipileAccountIds: jest.fn(), getMessagesWithContact: jest.fn() },
}));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({ resolveLinkedInAccountForWrite: jest.fn() }));

import { findLinkedInReply, LinkedInReplyUnreadableError } from '../services/dripLinkedInReply';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { resolveLinkedInAccountForWrite } from '../services/agentMode/linkedInDailyVolumeGate';
import { mailboxHoldKey } from '../services/mailFailureClass';

const invite = { stepId: 'i', stepNumber: 1, channel: 'linkedin', delayDays: 0, linkedInAction: 'invite', linkedInAccountId: 'own-7', messageText: 'Hi' };
const message = { stepId: 'm', stepNumber: 2, channel: 'linkedin', delayDays: 0, linkedInAction: 'message', messageText: 'Thanks' };
const sequence: any = { sequenceId: 's1', userId: 'u1', steps: [invite, message] };
const enrollment = (over: any = {}): any => ({
  enrollmentId: 'e1', sequenceId: 's1', userId: 'u1', leadId: 'l1', listId: 'list', currentStep: 1, status: 'active', enrolledAt: '2026-12-01T00:00:00.000Z',
  lastLinkedInSentAt: '2026-12-02T00:00:00.000Z', linkedInProviderId: 'prov-1', ...over,
});
const caught = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as any; } throw new Error('did not throw'); };

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('the account that wrote is gone: the hold names it from the passed step (enrollment.linkedInAccountId unset)', async () => {
  (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue(null);
  const err = await caught(findLinkedInReply(enrollment(), sequence, 'https://www.linkedin.com/in/ada/'));
  expect(err).toBeInstanceOf(LinkedInReplyUnreadableError);
  expect(err.cls).toBe('disconnected');
  expect(err.account).toEqual({ provider: 'linkedin', accountId: 'own-7', label: 'your LinkedIn Outreach account' });
  expect(mailboxHoldKey(err.cls, err.account)).toBe('disconnected|linkedin|own-7');
});

it("the enrollment's own account wins over the passed step's", async () => {
  (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue(null);
  const err = await caught(findLinkedInReply(enrollment({ linkedInAccountId: 'own-9' }), sequence, null));
  expect(err.account.accountId).toBe('own-9');
});

it('a read that throws on the account being read names that account; with none being read, the one that wrote', async () => {
  (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue({ ownerUserId: 'u1' });
  (linkedInOutreachService.probeAccountSession as jest.Mock).mockRejectedValue(new Error('Unipile 500'));
  const err = await caught(findLinkedInReply(enrollment(), sequence, null));
  expect(err).toBeInstanceOf(LinkedInReplyUnreadableError);
  expect(err.account.accountId).toBe('own-7');
});

// Review round 2 (R2-5): a read that succeeds tells the worker which accounts it proved readable, so a LinkedIn problem noted for them can end.
describe('the accounts a read that succeeds was made on', () => {
  const messagesOnly: any = { sequenceId: 's1', userId: 'u1', steps: [{ ...message, stepNumber: 1, linkedInAccountId: 'own-7' }] };

  it('the account read, which is the account that wrote', async () => {
    (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue({ ownerUserId: 'u1' });
    (linkedInOutreachService.probeAccountSession as jest.Mock).mockResolvedValue('connected');
    (linkedInOutreachService.getMessagesWithContact as jest.Mock).mockResolvedValue([]);
    const onRead = jest.fn();
    expect(await findLinkedInReply(enrollment({ currentStep: 1 }), messagesOnly, null, undefined, undefined, onRead)).toBeNull();
    expect(onRead).toHaveBeenCalledWith(['own-7']);
  });

  it('read on another account: both the one read and the one that wrote', async () => {
    (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue(null);
    (linkedInOutreachService.resolveAccountId as jest.Mock).mockResolvedValue('other-1');
    (linkedInOutreachService.getMessagesWithContact as jest.Mock).mockResolvedValue([]);
    const onRead = jest.fn();
    await findLinkedInReply(enrollment({ currentStep: 1, linkedInAccountId: 'own-9' }), messagesOnly, null, undefined, undefined, onRead);
    expect(onRead).toHaveBeenCalledWith(['other-1', 'own-9']);
  });

  it('a read that fails, or nothing to read, tells nothing; a listener that throws never fails the read', async () => {
    (resolveLinkedInAccountForWrite as jest.Mock).mockResolvedValue({ ownerUserId: 'u1' });
    (linkedInOutreachService.probeAccountSession as jest.Mock).mockResolvedValue('connected');
    (linkedInOutreachService.getMessagesWithContact as jest.Mock).mockRejectedValue(new Error('Unipile 500'));
    const onRead = jest.fn();
    expect(await findLinkedInReply(enrollment({ currentStep: 1 }), messagesOnly, null, undefined, undefined, onRead)).toBeNull();
    expect(await findLinkedInReply(enrollment({ currentStep: 1, linkedInProviderId: undefined }), messagesOnly, null, undefined, undefined, onRead)).toBeNull();
    expect(onRead).not.toHaveBeenCalled();
    (linkedInOutreachService.getMessagesWithContact as jest.Mock).mockResolvedValue([]);
    await expect(findLinkedInReply(enrollment({ currentStep: 1 }), messagesOnly, null, undefined, undefined, () => { throw new Error('boom'); })).resolves.toBeNull();
  });
});
