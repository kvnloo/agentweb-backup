/**
 * ENG-3401 (Keensight): a step with a token the renderer does not fill ({{companyName}}) reached leads as literal braces.
 * The routes now refuse to enrol into or activate such a sequence, but a lead auto-enrolled on arrival (form, webhook,
 * import) and older active sequences never pass those routes. The worker is the backstop: such a step is held (not sent,
 * not advanced, not skipped) with a logged reason and a short back-off. The real renderer runs here (no emailVariables mock).
 */

import { processDueEnrollments } from '../services/dripSequenceWorker';

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null), carryOrgPauseToMembers: jest.fn(async () => []) }));
jest.mock('../services/outreachStop', () => ({ isEnrollmentStopped: async () => false })); // has its own tests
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
    setEnrollmentLinkedInProviderId: jest.fn(),
  },
}));

jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: {
    sendMessage: jest.fn(),
    resolveAccountId: jest.fn(),
    resolveProviderId: jest.fn(),
    getMessagesWithContact: jest.fn(),
  },
}));

jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn() },
  userDb: { getUserById: jest.fn() },
}));

jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() },
}));

jest.mock('../services/settingsService', () => ({
  settingsService: { getSetting: jest.fn() },
}));

jest.mock('../services/contactGuard', () => ({
  leadAddressVerdicts: async (_u: unknown, addresses: string[]) => new Map(addresses.map((a) => [a, { blocked: false, unsure: false, trust: 'unvalidated' }])),
}));

const mockPace = jest.fn();
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({
  resolveLinkedInAccountForWrite: jest.fn().mockResolvedValue({ ownerUserId: 'user-1' }),
  paceLinkedInWrite: (...a: any[]) => mockPace(...a),
  releaseLinkedInDailySlot: jest.fn(),
}));

const mockSendAsSender = jest.fn();
jest.mock('../services/sendAsSender', () => {
  const actual = jest.requireActual('../services/senderUsageTracker');
  return {
    sendAsSender: (...args: any[]) => mockSendAsSender(...args),
    SenderDailyLimitExceededError: actual.SenderDailyLimitExceededError,
  };
});

import { dripSequenceDb } from '../services/dripSequenceDb';
import { crmDb, userDb } from '../services/db';
import { settingsService } from '../services/settingsService';
import { linkedInOutreachService } from '../services/linkedInOutreachService';

const mockDb = dripSequenceDb as jest.Mocked<typeof dripSequenceDb>;

const enrollment = {
  enrollmentId: 'enr-1', sequenceId: 'seq-1', leadId: 'lead-1', listId: 'list-1', leadEmail: 'prospect@acme.io',
  userId: 'user-1', currentStep: 0, status: 'active', enrolledAt: '2026-01-01T00:00:00Z', nextSendAt: '2026-01-02T00:00:00Z',
};

const sequenceWith = (step: any) => ({
  sequenceId: 'seq-1', userId: 'user-1', name: 'Drip', status: 'active', campaignType: 'custom', allowUnvalidated: true,
  enrollmentTrigger: { type: 'manual' }, exitConditions: {},
  steps: [{ stepId: 'st-1', stepNumber: 1, name: 'Opener', delayDays: 0, ...step }, { stepId: 'st-2', stepNumber: 2, name: 'Next', delayDays: 2, channel: 'email', subject: 'x', bodyHtml: 'y' }],
});

const lead = { leadId: 'lead-1', email: 'prospect@acme.io', firstName: 'John', company: 'Acme', linkedin: 'https://www.linkedin.com/in/john', contactStatus: 'active' };

beforeEach(() => {
  jest.clearAllMocks();
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 'me@acme.com', displayName: 'Me' });
  (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({ senders: [{ id: 's-1', email: 'me@acme.com' }], defaultSenderId: 's-1' }) });
  (crmDb.getLeadById as jest.Mock).mockResolvedValue(lead);
  mockDb.getAllDueEnrollments.mockResolvedValue([enrollment as any]);
  mockDb.claimEnrollment.mockResolvedValue(true);
  mockDb.renewEnrollmentClaim.mockResolvedValue(true); // ENG-3261: this pass still holds the enrollment right before its send
  mockDb.snoozeEnrollment.mockResolvedValue(undefined as any);
  mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm-1' });
  mockPace.mockResolvedValue({ refusal: null, reservedWindowStartedAt: 'w' });
});

describe('dripSequenceWorker: a step the renderer cannot fill is held, never sent', () => {
  it('an email step with {{companyName}} is not sent, not advanced, and is snoozed about 30 minutes with a logged reason', async () => {
    mockDb.getSequence.mockResolvedValue(sequenceWith({ channel: 'email', subject: 'Hi {{firstName}}', bodyHtml: '<p>Loved {{companyName}}</p>' }) as any);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

    const stats = await processDueEnrollments();

    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(mockDb.advanceEnrollment).not.toHaveBeenCalled();
    expect(mockDb.completeEnrollment).not.toHaveBeenCalled();
    expect(mockDb.releaseEnrollmentClaim).not.toHaveBeenCalled(); // not retried on the very next tick
    expect(stats.sent).toBe(0);
    expect(mockDb.snoozeEnrollment).toHaveBeenCalledTimes(1);
    const retryMs = Date.parse(mockDb.snoozeEnrollment.mock.calls[0][1] as string) - Date.now();
    expect(retryMs).toBeGreaterThan(25 * 60 * 1000);
    expect(retryMs).toBeLessThanOrEqual(30 * 60 * 1000);
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/\{\{companyName\}\}.*nothing sent|nothing sent.*\{\{companyName\}\}/s);
    warn.mockRestore();
  });

  it('{{unsubscribeUrl}} in the SUBJECT is held (it is only replaced in the body)', async () => {
    mockDb.getSequence.mockResolvedValue(sequenceWith({ channel: 'email', subject: 'Opt out: {{unsubscribeUrl}}', bodyHtml: '<p>Hi</p>' }) as any);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    (console.warn as jest.Mock).mockRestore();
  });

  it('a LinkedIn step with an unsupported token is not sent and no daily slot is reserved', async () => {
    mockDb.getSequence.mockResolvedValue(sequenceWith({ channel: 'linkedin', messageText: 'Hey {{companyName}}' }) as any);
    (linkedInOutreachService.resolveAccountId as jest.Mock).mockResolvedValue('acc-1');
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await processDueEnrollments();
    expect(linkedInOutreachService.sendMessage).not.toHaveBeenCalled();
    expect(mockPace).not.toHaveBeenCalled();
    expect(mockDb.advanceEnrollment).not.toHaveBeenCalled();
    (console.warn as jest.Mock).mockRestore();
  });

  it('a step naming a sender that no longer exists is held, never sent from the legacy default address; not counted as an error', async () => {
    (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 'me@acme.com', emailDomain: 'legacy.com', defaultSenderUsername: 'hello' });
    for (const settingValue of [JSON.stringify({ senders: [{ id: 's-1', email: 'me@acme.com' }], defaultSenderId: 's-1' }), '{not json']) {
      mockDb.snoozeEnrollment.mockClear();
      (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue });
      mockDb.getSequence.mockResolvedValue(sequenceWith({ channel: 'email', subject: 'Hi', bodyHtml: '<p>Hi</p>', senderId: 'deleted' }) as any);
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const stats = await processDueEnrollments();
      expect(mockSendAsSender).not.toHaveBeenCalled();
      expect(mockDb.advanceEnrollment).not.toHaveBeenCalled();
      expect(mockDb.snoozeEnrollment).toHaveBeenCalledTimes(1);
      expect(stats.errors).toBe(0);
      expect(warn.mock.calls.flat().join(' ')).toContain('not in the sender settings');
      warn.mockRestore();
    }
  });

  it('an empty senderId, as the save accepts, means the default sender; a named one is used; none named and no settings still uses the legacy default', async () => {
    (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 'me@acme.com', emailDomain: 'legacy.com', defaultSenderUsername: 'hello' });
    (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({ senders: [{ id: 's-1', email: 'me@acme.com' }, { id: 's-2', email: 'two@acme.com' }], defaultSenderId: 's-1' }) });
    const from = async (senderId?: string) => {
      mockSendAsSender.mockClear();
      mockDb.getSequence.mockResolvedValue(sequenceWith({ channel: 'email', subject: 'Hi', bodyHtml: '<p>Hi</p>', ...(senderId === undefined ? {} : { senderId }) }) as any);
      await processDueEnrollments();
      return mockSendAsSender.mock.calls[0][1].email;
    };
    expect(await from('')).toBe('me@acme.com');
    expect(await from()).toBe('me@acme.com');
    expect(await from('s-2')).toBe('two@acme.com');
    (settingsService.getSetting as jest.Mock).mockResolvedValue(null);
    expect(await from()).toBe('hello@legacy.com');
  });

  it('supported path unchanged: tokens are filled, the step is sent and advanced', async () => {
    mockDb.getSequence.mockResolvedValue(sequenceWith({ channel: 'email', subject: 'Hi {{firstName}}', bodyHtml: '<p>{{company}} <a href="{{unsubscribeUrl}}">unsubscribe</a></p>' }) as any);
    const stats = await processDueEnrollments();
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    const sent = mockSendAsSender.mock.calls[0][2];
    expect(sent.subject).toBe('Hi John');
    expect(sent.html).toContain('Acme');
    expect(sent.html).not.toContain('{{');
    expect(mockDb.advanceEnrollment).toHaveBeenCalled();
    expect(stats.sent).toBe(1);
  });
});
