/**
 * ENG-265: a sender hitting its daily send limit should snooze the enrollment
 * until the next UTC day (when the counter resets) instead of retrying every
 * 5 minutes for the rest of the day — same retry-storm prevention as the
 * LinkedIn "not a 1st-degree connection" case in
 * dripSequenceWorker.notConnected.test.ts.
 */

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { SenderDailyLimitExceededError, SenderLimitUnverifiedError } from '../services/senderUsageTracker';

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
    markSenderRefusalAlerted: jest.fn(),
    clearSenderRefusalAlert: jest.fn(),
  },
}));

jest.mock('../services/emailService', () => ({ emailService: { sendEmail: jest.fn() } }));

jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: {
    sendMessage: jest.fn(),
    resolveAccountId: jest.fn(),
    resolveProviderId: jest.fn(),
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

jest.mock('../utils/emailVariables', () => ({
  substituteVariables: jest.fn((s: string) => s),
  injectUnsubscribeUrl: jest.fn((s: string) => s),
  rewriteS3ImageUrls: jest.fn((s: string) => s),
  normalizeYoutubeUrls: jest.fn((s: string) => s),
  // ENG-3401: the worker's unrenderable-step check runs for real (fixtures must be renderable).
  unsupportedVariablesInStep: jest.requireActual('../utils/emailVariables').unsupportedVariablesInStep,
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
import { SenderAddressNotAllowedError } from '../services/senderAddressPolicy';
import { emailEventsDb } from '../services/emailEventsDb';
import { settingsService } from '../services/settingsService';

const mockDb = dripSequenceDb as jest.Mocked<typeof dripSequenceDb>;
const mockCrmDb = crmDb as jest.Mocked<typeof crmDb>;
const mockUserDb = userDb as jest.Mocked<typeof userDb>;
const mockEmailEventsDb = emailEventsDb as jest.Mocked<typeof emailEventsDb>;

const emailEnrollment = {
  enrollmentId: 'enroll-email-1',
  sequenceId: 'seq-1',
  leadId: 'lead-1',
  listId: 'list-1',
  leadEmail: 'prospect@acme.io',
  userId: 'user-1',
  currentStep: 0,
  status: 'active',
  enrolledAt: '2026-01-01T00:00:00Z',
  nextSendAt: '2026-01-02T00:00:00Z',
};

const emailSequence = {
  sequenceId: 'seq-1',
  userId: 'user-1',
  name: 'Email Drip',
  status: 'active',
  campaignType: 'custom',
  enrollmentTrigger: { type: 'manual' },
  exitConditions: {},
  steps: [
    { stepId: 'step-1', stepNumber: 1, name: 'Opener', channel: 'email', delayDays: 0, subject: 'Hi', bodyHtml: '<p>Hi</p>' },
  ],
};

const activeLead = { leadId: 'lead-1', email: 'prospect@acme.io', firstName: 'John', contactStatus: 'active' };

const senderConfigSetting = {
  settingValue: JSON.stringify({
    senders: [{ id: 's-1', email: 'me@acme.com', fromName: 'Me' }],
    defaultSenderId: 's-1',
  }),
};

beforeEach(() => {
  jest.clearAllMocks();
  mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1', email: 'sender@acme.io' } as any);
  mockEmailEventsDb.getEventsByEmailDomainAndLeadEmail.mockResolvedValue([]);
  (settingsService.getSetting as jest.Mock).mockResolvedValue(senderConfigSetting);
  mockDb.snoozeEnrollment.mockResolvedValue(undefined as any);
  mockDb.claimEnrollment.mockResolvedValue(true);
  mockDb.releaseEnrollmentClaim.mockResolvedValue(undefined as any);
  (mockDb as any).markSenderRefusalAlerted.mockResolvedValue(false);
  (mockDb as any).clearSenderRefusalAlert.mockResolvedValue(undefined);
  jest.requireMock('../services/emailService').emailService.sendEmail.mockResolvedValue('sent');
});

describe('dripSequenceWorker - sender daily-limit handling (ENG-265)', () => {
  it('snoozes the enrollment until the next UTC day when the sender hits its daily limit', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockRejectedValue(new SenderDailyLimitExceededError('s-1', 50));

    const stats = await processDueEnrollments();

    expect(stats.errors).toBe(1);
    expect(stats.sent).toBe(0);
    expect(mockDb.releaseEnrollmentClaim).not.toHaveBeenCalled();

    expect(mockDb.snoozeEnrollment).toHaveBeenCalledTimes(1);
    const [enrollmentId, retryAt] = mockDb.snoozeEnrollment.mock.calls[0];
    expect(enrollmentId).toBe('enroll-email-1');

    const retryDate = new Date(retryAt);
    expect(retryDate.getUTCHours()).toBe(0);
    expect(retryDate.getUTCMinutes()).toBe(0);
    expect(retryDate.getTime()).toBeGreaterThan(Date.now());
  });

  it('ENG-3401: a limit that could not be checked backs off about 30 minutes: not retried next tick, not held until midnight, not advanced', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockRejectedValue(new SenderLimitUnverifiedError('s-1', 'the sender settings could not be read'));

    const stats = await processDueEnrollments();

    expect(stats.sent).toBe(0);
    expect(mockDb.releaseEnrollmentClaim).not.toHaveBeenCalled();
    expect(mockDb.advanceEnrollment).not.toHaveBeenCalled();
    expect(mockDb.completeEnrollment).not.toHaveBeenCalled();
    expect(mockDb.snoozeEnrollment).toHaveBeenCalledTimes(1);
    const wait = Date.parse(mockDb.snoozeEnrollment.mock.calls[0][1] as string) - Date.now();
    expect(wait).toBeGreaterThan(25 * 60 * 1000);
    expect(wait).toBeLessThanOrEqual(30 * 60 * 1000);
  });

  it('ENG-3401: waits 30 minutes, without advancing, when the sender address is not on a domain of the account', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockRejectedValue(new SenderAddressNotAllowedError('Not sent: pick another sender'));

    const before = Date.now();
    const stats = await processDueEnrollments();

    expect(stats).toMatchObject({ errors: 0, sent: 0 }); // held for the owner to fix, like an unknown step sender
    expect(mockDb.releaseEnrollmentClaim).not.toHaveBeenCalled();
    expect(mockDb.advanceEnrollment).not.toHaveBeenCalled();
    expect(mockDb.completeEnrollment).not.toHaveBeenCalled();
    expect(mockDb.snoozeEnrollment).toHaveBeenCalledTimes(1);
    const wait = new Date(mockDb.snoozeEnrollment.mock.calls[0][1]).getTime() - before;
    expect(wait).toBeGreaterThanOrEqual(30 * 60 * 1000);
    expect(wait).toBeLessThan(31 * 60 * 1000);
  });

  it('releases the claim (immediate retry) for an unrelated send failure', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockRejectedValue(new Error('Resend API down'));

    const stats = await processDueEnrollments();

    expect(stats.errors).toBe(1);
    expect(mockDb.snoozeEnrollment).not.toHaveBeenCalled();
    expect(mockDb.releaseEnrollmentClaim).toHaveBeenCalledWith('enroll-email-1');
  });

  it('does not snooze on a successful send — advances normally', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'msg-1' });
    mockDb.completeEnrollment.mockResolvedValue(undefined as any);

    const stats = await processDueEnrollments();

    expect(stats.sent).toBe(1);
    expect(stats.errors).toBe(0);
    expect(mockDb.snoozeEnrollment).not.toHaveBeenCalled();
  });
});

describe('ENG-3401: a step whose sender may not be used', () => {
  const mockSendEmail = jest.requireMock('../services/emailService').emailService.sendEmail as jest.Mock;
  const run = async (error: Error) => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue({ ...emailSequence, name: 'Q4 <launch>' } as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockRejectedValue(error);
    return processDueEnrollments();
  };

  it('records why the step is held and tells the owner once, in words they can act on', async () => {
    (mockDb as any).markSenderRefusalAlerted.mockResolvedValueOnce(true).mockResolvedValue(false);
    await run(new SenderAddressNotAllowedError('Not sent: the sender address is not on a sending domain registered to your account. Register x.com as a sending domain in the CRM, or pick another sender.'));
    await run(new SenderAddressNotAllowedError('Not sent: the sender address is not on a sending domain registered to your account.'));
    expect(mockDb.snoozeEnrollment.mock.calls.map((c) => c[3])).toEqual(['sender_not_allowed', 'sender_not_allowed']);
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, text, html] = mockSendEmail.mock.calls[0];
    expect(to).toBe('sender@acme.io');
    expect(subject).toBe('Your sequence "Q4 <launch>" is not sending: its sender needs your attention');
    expect(text).toBe([
      'Step 1 of your sequence "Q4 <launch>" was not sent because its sender cannot be used: the sender address is not on a sending domain registered to your account. Register x.com as a sending domain in the CRM, or pick another sender.',
      'Nothing was sent. We try again every 30 minutes. To fix it, open the sequence and pick a sender on one of your registered sending domains for that step.',
      'We email you about this once. If it happens again after the sequence has sent, we will tell you again.',
    ].join('\n\n'));
    expect(html).toContain('Q4 &lt;launch&gt;');
    expect(html).not.toContain('<launch>');
  });

  it('a check that could not be made is recorded as such and emails nobody', async () => {
    await run(new SenderAddressNotAllowedError('Not sent: could not confirm that this sender address belongs to your account. Try again.'));
    expect(mockDb.snoozeEnrollment.mock.calls[0][3]).toBe('sender_check_unavailable');
    expect((mockDb as any).markSenderRefusalAlerted).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('an alert email that fails is tried again at the next held step', async () => {
    (mockDb as any).markSenderRefusalAlerted.mockResolvedValue(true);
    mockSendEmail.mockResolvedValueOnce('failed');
    const stats = await run(new SenderAddressNotAllowedError('Not sent: pick another sender'));
    expect(stats.errors).toBe(0);
    expect((mockDb as any).clearSenderRefusalAlert).toHaveBeenCalledWith('seq-1');
  });

  it('a step that goes out clears the mark, so a later refusal is told again', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue({ ...emailSequence, senderRefusalAlertedAt: '2026-12-18T00:00:00Z' } as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockResolvedValue({ messageId: 'm1', senderEmail: 'me@acme.com' });
    await processDueEnrollments();
    expect((mockDb as any).clearSenderRefusalAlert).toHaveBeenCalledWith('seq-1');
  });
});
