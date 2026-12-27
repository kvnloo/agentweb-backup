/**
 * CAN-SPAM in the drip worker: the company mailing address in every step's footer (a sequence that is already active keeps sending without one, and
 * says so in the log), and follow-ups that say "Re:" only when they really are replies (Gmail); Outlook and custom-domain senders send a new email.
 */
import { processDueEnrollments } from '../services/dripSequenceWorker';

jest.mock('../services/outreachStop', () => ({ isEnrollmentStopped: async () => false })); // has its own tests
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../services/dripSequenceDb', () => ({
  dripSequenceDb: {
    getAllDueEnrollments: jest.fn(),
    getSequence: jest.fn(),
    exitEnrollment: jest.fn(),
    completeEnrollment: jest.fn(),
    advanceEnrollment: jest.fn(),
    snoozeEnrollment: jest.fn(),
    setEnrollmentLinkedInProviderId: jest.fn(),
    claimEnrollment: jest.fn(),
    releaseEnrollmentClaim: jest.fn(),
    renewEnrollmentClaim: jest.fn(),
  },
}));

const mockSendAsSender = jest.fn();
jest.mock('../services/sendAsSender', () => {
  const actual = jest.requireActual('../services/senderUsageTracker');
  return {
    sendAsSender: (...args: any[]) => mockSendAsSender(...args),
    SenderDailyLimitExceededError: actual.SenderDailyLimitExceededError,
  };
});

jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: {
    resolveAccountId: jest.fn(),
    resolveProviderId: jest.fn(),
    sendMessage: jest.fn(),
    getMessagesWithContact: jest.fn(),
  },
}));

jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn(), findAllLeadsByEmail: async () => [] },
  userDb: { getUserById: jest.fn() },
}));

jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() },
}));

jest.mock('../services/settingsService', () => ({
  settingsService: { getSetting: jest.fn() },
}));
const mockGetReplyThread = jest.fn();
jest.mock('../services/emailProviderService', () => ({
  ...jest.requireActual('../services/emailProviderService'),
  bootstrapEmailProviders: jest.fn(async () => undefined),
  // The native reply check reads the sent thread: nobody replied.
  getEmailProvider: jest.fn(() => ({ getReplyThread: (...a: any[]) => mockGetReplyThread(...a), getSentThread: jest.fn(async (_u: string, _a: string, ref: any) => [{ id: ref.messageId, isCorrelatedSend: true, fromMailbox: true, from: 'me@acme.io', subject: 'Hi Pat', headers: {}, bodyText: '' }]), searchInbound: jest.fn(async () => []) })),
}));

import { dripSequenceDb } from '../services/dripSequenceDb';
import { crmDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { settingsService } from '../services/settingsService';
import { verifyUnsubscribeSignature } from '../utils/unsubscribeUrl';
import { buildLemlistMarker } from '../services/lemlistMarkers';

const mockDripSequenceDb = dripSequenceDb as jest.Mocked<typeof dripSequenceDb>;
const mockCrmDb = crmDb as jest.Mocked<typeof crmDb>;
const mockUserDb = userDb as jest.Mocked<typeof userDb>;
const mockEmailEventsDb = emailEventsDb as jest.Mocked<typeof emailEventsDb>;
const mockGetSetting = settingsService.getSetting as jest.Mock;

const baseEnrollment = {
  enrollmentId: 'enroll-1',
  sequenceId: 'seq-1',
  leadId: 'lead-1',
  listId: 'list-1',
  leadEmail: 'lead@acme.io',
  userId: 'user-1',
  currentStep: 0,
  status: 'active',
  enrolledAt: '2026-01-01T00:00:00Z',
  nextSendAt: '2026-01-02T00:00:00Z',
};

const sequenceWithStep = {
  sequenceId: 'seq-1',
  userId: 'user-1',
  name: 'Test Sequence',
  status: 'active',
  campaignType: 'custom',
  enrollmentTrigger: { type: 'manual' },
  exitConditions: { onUnsubscribe: true },
  steps: [
    {
      stepId: 'step-1',
      stepNumber: 1,
      name: 'Step 1',
      delayDays: 0,
      channel: 'email',
      subject: 'Hi {{firstName}}',
      bodyHtml: '<p>hi</p>',
    },
  ],
};

const lead = { leadId: 'lead-1', email: 'lead@acme.io', firstName: 'Pat' };

const senderConfigWith = (senders: any[], defaultSenderId: string | null = null) =>
  mockGetSetting.mockResolvedValue({ settingValue: JSON.stringify({ senders, defaultSenderId }) });

beforeEach(() => {
  jest.clearAllMocks();
  mockEmailEventsDb.getEventsByEmailDomainAndLeadEmail.mockResolvedValue([]);
  mockDripSequenceDb.claimEnrollment.mockResolvedValue(true);
  mockDripSequenceDb.renewEnrollmentClaim.mockResolvedValue(true); // ENG-3261: this pass still holds the enrollment right before its send
  mockDripSequenceDb.releaseEnrollmentClaim.mockResolvedValue(undefined as any);
  mockDripSequenceDb.getAllDueEnrollments.mockResolvedValue([baseEnrollment as any]);
  mockDripSequenceDb.getSequence.mockResolvedValue(sequenceWithStep as any);
  mockCrmDb.getLeadById.mockResolvedValue(lead as any);
  mockDripSequenceDb.completeEnrollment.mockResolvedValue(undefined as any);
});


const ADDRESS_KEY = 'outreach_mailing_address:user:user-1';
let address: string | null = null;
let addressReadFails = false;
let senders: any[] = [];
const useSenders = (list: any[]) => {
  senders = list;
  mockGetSetting.mockImplementation(async (name: string) => {
    if (name === ADDRESS_KEY) {
      if (addressReadFails) throw new Error('dynamo down');
      return address ? { settingValue: JSON.stringify({ address, updatedAt: 'x', updatedBy: 'user-1' }) } : null;
    }
    return { settingValue: JSON.stringify({ senders, defaultSenderId: senders[0]?.id ?? null }) };
  });
};
const gmailSender = { id: 'g1', email: 'me@acme.io', fromName: 'Me', senderType: 'gmail', connectedAccountId: 'acct-1' }; // stored as senderType, read as senderProvider
const outlookSender = { id: 'o1', email: 'me@acme.io', fromName: 'Me', senderType: 'outlook', connectedAccountId: 'acct-1' };
const resendSender = { id: 'r1', email: 'me@acme.io', fromName: 'Me', senderProvider: 'resend' };
const twoSteps = (step2Subject: string) => ({
  ...sequenceWithStep,
  steps: [sequenceWithStep.steps[0], { ...sequenceWithStep.steps[0], stepId: 'step-2', stepNumber: 2, name: 'Step 2', subject: step2Subject }],
});
const atStep2 = (provider: string) => ({
  ...baseEnrollment, currentStep: 1,
  emailSends: [{ provider, accountId: provider === 'resend' ? undefined : 'acct-1', messageId: provider === 'resend' ? 'rs-1' : 'gm-1', threadId: 'th-1', to: 'lead@acme.io' }],
});
const sent = () => mockSendAsSender.mock.calls[0][2];

beforeEach(() => {
  address = null;
  addressReadFails = false;
  mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
  mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm-2' });
  mockGetReplyThread.mockReset();
});

describe('the company mailing address in each step', () => {
  it('set: in the footer, escaped, before the unsubscribe link', async () => {
    address = 'Acme <Inc>\n1 Main St, Austin TX';
    useSenders([resendSender]);
    const stats = await processDueEnrollments();
    expect(stats.sent).toBe(1);
    expect(sent().html).toMatch(/<div [^>]*>Acme &lt;Inc&gt;<br>1 Main St, Austin TX<\/div><a href="[^"]+crm-unsubscribe\?[^"]+"[^>]*>Unsubscribe<\/a>/);
  });

  it('missing: the step still goes out (with its unsubscribe link), and the log names ids only', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    useSenders([resendSender]);
    const stats = await processDueEnrollments();
    expect(stats.sent).toBe(1);
    expect(sent().html).toContain('>Unsubscribe</a> from future emails');
    const line = warn.mock.calls.map((c) => c.join(' ')).find((l) => l.includes('no company mailing address'));
    expect(line).toContain('enroll-1');
    expect(line).not.toContain('lead@acme.io');
    warn.mockRestore();
  });

  it('unreadable: the step still goes out (a send is never held up by this read), and the log says unreadable, not missing', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    addressReadFails = true;
    useSenders([resendSender]);
    expect((await processDueEnrollments()).sent).toBe(1);
    const lines = warn.mock.calls.map((c) => c.join(' '));
    expect(lines.some((l) => l.includes('could not be read (Error)'))).toBe(true);
    expect(lines.some((l) => l.includes('has no company mailing address'))).toBe(false);
    expect(lines.join('\n')).not.toContain('dynamo down'); // error name only
    warn.mockRestore();
  });
});

describe('follow-ups', () => {
  const thread = { subject: 'Hi Pat', threadId: 'th-1', inReplyTo: '<m1@mail.gmail.com>', references: '<m1@mail.gmail.com>' };

  it('Gmail, same mailbox and address, empty subject: a reply in the thread, "Re: <first subject>"', async () => {
    useSenders([gmailSender]);
    mockDripSequenceDb.getSequence.mockResolvedValue(twoSteps('') as any);
    mockDripSequenceDb.getAllDueEnrollments.mockResolvedValue([atStep2('gmail') as any]);
    mockGetReplyThread.mockResolvedValue(thread);
    await processDueEnrollments();
    expect(mockSendAsSender.mock.calls[0][1].senderProvider).toBe('gmail');
    expect(sent()).toMatchObject({ subject: 'Re: Hi Pat', replyThread: thread });
    expect(mockGetReplyThread).toHaveBeenCalledWith('user-1', 'acct-1', expect.objectContaining({ messageId: 'gm-1' }), expect.any(AbortSignal));
  });

  it.each([['outlook', outlookSender], ['resend', resendSender]])('%s: never threaded; a "Re:" step subject is sent without it', async (provider, sender) => {
    useSenders([sender]);
    mockDripSequenceDb.getSequence.mockResolvedValue(twoSteps('Re: Hi {{firstName}}') as any);
    mockDripSequenceDb.getAllDueEnrollments.mockResolvedValue([atStep2(provider) as any]);
    await processDueEnrollments();
    expect(mockSendAsSender.mock.calls[0][1].senderProvider).toBe(provider);
    expect(sent().subject).toBe('Hi Pat');
    expect(sent()).not.toHaveProperty('replyThread');
    expect(mockGetReplyThread).not.toHaveBeenCalled();
  });

  it('an empty subject that cannot be threaded takes step 1\'s subject, rendered', async () => {
    useSenders([resendSender]);
    mockDripSequenceDb.getSequence.mockResolvedValue(twoSteps('') as any);
    mockDripSequenceDb.getAllDueEnrollments.mockResolvedValue([atStep2('resend') as any]);
    await processDueEnrollments();
    expect(sent().subject).toBe('Hi Pat');
  });

  it('a changed mailbox: a new email, no lookup', async () => {
    useSenders([{ ...gmailSender, connectedAccountId: 'acct-2' }]);
    mockDripSequenceDb.getSequence.mockResolvedValue(twoSteps('Re: Hi Pat') as any);
    mockDripSequenceDb.getAllDueEnrollments.mockResolvedValue([atStep2('gmail') as any]);
    await processDueEnrollments();
    expect(sent().subject).toBe('Hi Pat');
    expect(mockGetReplyThread).not.toHaveBeenCalled();
  });

  it('the first step never looks anything up and never says "Re:"', async () => {
    useSenders([gmailSender]);
    mockDripSequenceDb.getSequence.mockResolvedValue({ ...sequenceWithStep, steps: [{ ...sequenceWithStep.steps[0], subject: 'RE: Hi {{firstName}}' }] } as any);
    await processDueEnrollments();
    expect(sent().subject).toBe('Hi Pat');
    expect(mockGetReplyThread).not.toHaveBeenCalled();
  });
});
