/**
 * ENG-265: a sender hitting its daily send limit should snooze the enrollment
 * until the next UTC day (when the counter resets) instead of retrying every
 * 5 minutes for the rest of the day — same retry-storm prevention as the
 * LinkedIn "not a 1st-degree connection" case in
 * dripSequenceWorker.notConnected.test.ts.
 */

import { processDueEnrollments, heldStepKey } from '../services/dripSequenceWorker';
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
    noteSenderRefusal: jest.fn(),
    claimSenderRefusalEmail: jest.fn(),
    markSenderRefusalsTold: jest.fn(),
    clearSenderRefusal: jest.fn(),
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
  (mockDb as any).noteSenderRefusal.mockResolvedValue(false);
  (mockDb as any).claimSenderRefusalEmail.mockResolvedValue(null);
  (mockDb as any).markSenderRefusalsTold.mockResolvedValue(undefined);
  (mockDb as any).clearSenderRefusal.mockResolvedValue(undefined);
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

describe('ENG-3401: steps held because their sender may not be used', () => {
  const mockSendEmail = jest.requireMock('../services/emailService').emailService.sendEmail as jest.Mock;
  const HOUR = 3600 * 1000;
  const REFUSED = 'Not sent: the sender address is not on a sending domain registered to your account. Register x.com as a sending domain in the CRM, or pick another sender.';

  // The sequence record as the database keeps it, with the conditions of dripSequenceDb (the expressions themselves: dripSequenceDb.mailDeferred.test.ts).
  let state: { senderRefusals?: Record<string, any>; senderRefusalEmailAt?: string };
  let steps: any[];
  let name: string;
  const step = (n: number, senderId: string, subject: string) => ({ stepId: `id-${subject}`, stepNumber: n, name: subject, channel: 'email', delayDays: 0, subject, bodyHtml: `<p>${subject}</p>`, senderId });
  const at = (n: number, currentStep: number) => ({ ...emailEnrollment, enrollmentId: `e${n}`, leadId: `lead-${n}`, currentStep });
  const pass = async (...enrollments: any[]) => {
    mockDb.getAllDueEnrollments.mockResolvedValue(enrollments);
    const done = processDueEnrollments();
    await jest.advanceTimersByTimeAsync(31 * 1000);
    return done;
  };
  const later = (ms: number) => jest.setSystemTime(Date.now() + ms);
  const emails = () => mockSendEmail.mock.calls.length;
  const refuse = (...senderIds: string[]) => mockSendAsSender.mockImplementation(async (_u: string, sender: any) => {
    if (senderIds.includes(sender.id)) throw new SenderAddressNotAllowedError(REFUSED);
    return { provider: 'resend', messageId: 'm' };
  });

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-18T00:00:00Z') });
    state = {};
    name = 'Q4 <launch>';
    steps = [step(1, 's-1', 'Opener'), step(2, 's-2', 'Follow up'), step(3, 's-2', 'Last call')];
    (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({
      senders: [
        { id: 's-1', email: 'me@acme.com', fromName: 'Me', senderProvider: 'resend' },
        { id: 's-2', email: 'me@foreign.com', fromName: 'Me', senderProvider: 'resend' },
        { id: 's-3', email: 'me@other.com', fromName: 'Me', senderProvider: 'resend' },
      ],
      defaultSenderId: 's-1',
    }) });
    mockDb.getSequence.mockImplementation(async () => ({ ...emailSequence, name, steps, ...JSON.parse(JSON.stringify(state)) } as any));
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    refuse('s-2');
    (mockDb as any).noteSenderRefusal.mockImplementation(async (_s: string, key: string, note: any) => {
      const map = (state.senderRefusals ??= {});
      if (map[key] && map[key].senderId === note.senderId) return false;
      map[key] = { ...note, heldAt: new Date().toISOString() };
      return true;
    });
    (mockDb as any).claimSenderRefusalEmail.mockImplementation(async () => {
      if (state.senderRefusalEmailAt && Date.parse(state.senderRefusalEmailAt) > Date.now()) return null;
      return (state.senderRefusalEmailAt = new Date(Date.now() + HOUR).toISOString());
    });
    (mockDb as any).markSenderRefusalsTold.mockImplementation(async (_s: string, lease: string, told: any[]) => {
      if (state.senderRefusalEmailAt === lease) state.senderRefusalEmailAt = new Date(Date.now() + 24 * HOUR).toISOString();
      const map = state.senderRefusals ?? {};
      for (const t of told) if (map[t.key]?.senderId === t.senderId) map[t.key].toldAt = new Date().toISOString();
    });
    (mockDb as any).clearSenderRefusal.mockImplementation(async (_s: string, key: string) => { delete state.senderRefusals?.[key]; });
  });
  afterEach(() => jest.useRealTimers());

  it('one step held: the owner gets one email naming it, in words they can act on', async () => {
    await pass(at(1, 1));
    expect(mockDb.snoozeEnrollment.mock.calls[0][3]).toBe('sender_not_allowed');
    expect(emails()).toBe(1);
    const [to, subject, text, html] = mockSendEmail.mock.calls[0];
    expect(to).toBe('sender@acme.io');
    expect(subject).toBe('Your sequence "Q4 <launch>" is not sending: its sender needs your attention');
    expect(text).toBe([
      'Step 2 of your sequence "Q4 <launch>" was not sent because its sender cannot be used: the sender address is not on a sending domain registered to your account. Register x.com as a sending domain in the CRM, or pick another sender.',
      'Nothing was sent. We try again every 30 minutes. To fix it, open the sequence and pick a sender on one of your registered sending domains for that step.',
      'We email you once for each held step and sender, and at most once a day. If a step is held again after it has gone out, or with another sender, we will tell you again.',
    ].join('\n\n'));
    expect(html).toContain('Q4 &lt;launch&gt;');
    expect(html).not.toContain('<launch>');
  });

  it('two steps held with the same refused sender, over several days: exactly one email covering both, no alternation', async () => {
    await pass(at(1, 0), at(2, 1), at(3, 2), at(4, 1), at(5, 2), at(6, 0));
    expect(emails()).toBe(1);
    const text: string = mockSendEmail.mock.calls[0][2];
    expect(text.startsWith('Step 2 of your sequence')).toBe(true);
    expect(text).toContain('\n\nStep 3 of your sequence');
    expect(text).toContain('for those steps.');
    for (let i = 0; i < 4 * 24; i++) { later(HOUR); await pass(at(1, 0), at(2, 1), at(3, 2)); i % 2 ? await pass(at(5, 2)) : await pass(at(4, 1)); }
    expect(emails()).toBe(1);
  });

  it('an email that times out: no burst in the pass, tried again in about an hour, then told once', async () => {
    mockSendEmail.mockImplementationOnce(() => new Promise(() => {})); // never answers
    await pass(at(1, 1), at(2, 2), at(3, 1), at(4, 2));
    expect(emails()).toBe(1);
    later(30 * 60 * 1000);
    await pass(at(1, 1), at(2, 2));
    expect(emails()).toBe(1); // the hour has not passed
    later(31 * 60 * 1000);
    await pass(at(1, 1), at(2, 2));
    expect(emails()).toBe(2);
    expect(mockSendEmail.mock.calls[1][2]).toContain('those steps');
    later(2 * HOUR);
    await pass(at(1, 1), at(2, 2));
    expect(emails()).toBe(2);
  });

  it('an email that fails is tried again in about an hour, not once per held enrollment', async () => {
    mockSendEmail.mockResolvedValueOnce('failed');
    await pass(at(1, 1), at(2, 1), at(3, 1));
    expect(emails()).toBe(1);
    later(HOUR + 1000);
    await pass(at(1, 1));
    expect(emails()).toBe(2);
  });

  it('a step noted but whose email was never attempted (the process stopped) is told later, not never', async () => {
    const claim = (mockDb as any).claimSenderRefusalEmail.getMockImplementation();
    (mockDb as any).claimSenderRefusalEmail.mockImplementationOnce(async () => {
      const lease = await claim();
      mockUserDb.getUserById.mockRejectedValueOnce(new Error('stopped')); // the process stops right after taking the lease
      return lease;
    });
    await pass(at(1, 1));
    expect(emails()).toBe(0);
    expect(state.senderRefusals?.[heldStepKey(steps[1])]?.toldAt).toBeUndefined();
    later(HOUR + 1000);
    await pass(at(1, 1));
    expect(emails()).toBe(1);
  });

  it('a step renumbered by an edit is still told once', async () => {
    await pass(at(1, 1));
    expect(emails()).toBe(1);
    steps = [step(1, 's-1', 'Intro'), step(2, 's-1', 'Opener'), step(3, 's-2', 'Follow up'), step(4, 's-2', 'Last call')].map((st) => ({ ...st, stepId: `new-${st.subject}` })); // saved: new ids, new numbers
    for (let d = 0; d < 3; d++) { later(25 * HOUR); await pass(at(1, 2)); }
    expect(emails()).toBe(1);
  });

  it('a held step that goes out has its note cleared: held again later, the owner is told again (not within 24 hours of the last email)', async () => {
    await pass(at(1, 1));
    expect(emails()).toBe(1);
    refuse(); // the owner fixed the sender: step 2 goes out
    later(HOUR);
    await pass(at(7, 1));
    expect(state.senderRefusals?.[heldStepKey(steps[1])]).toBeUndefined();
    refuse('s-2');
    later(HOUR);
    await pass(at(8, 1));
    expect(emails()).toBe(1);
    later(23 * HOUR);
    await pass(at(8, 1));
    expect(emails()).toBe(2);
  });

  it('another step going out leaves a held step\'s note alone', async () => {
    await pass(at(1, 1));
    for (let i = 0; i < 5; i++) { later(30 * 60 * 1000); await pass(at(10 + i, 0)); }
    expect(state.senderRefusals?.[heldStepKey(steps[1])]?.toldAt).toBeDefined();
    later(30 * HOUR);
    await pass(at(1, 1));
    expect(emails()).toBe(1);
  });

  it('a step whose sender is changed to another refused one is told again, at most once a day', async () => {
    await pass(at(1, 1));
    steps = steps.map((st) => (st.stepNumber === 2 ? { ...st, senderId: 's-3' } : st));
    refuse('s-2', 's-3');
    later(HOUR);
    await pass(at(1, 1));
    expect(emails()).toBe(1);
    later(24 * HOUR);
    await pass(at(1, 1));
    expect(emails()).toBe(2);
  });

  it('a check that could not be made is recorded as such, noted nowhere and emails nobody', async () => {
    mockSendAsSender.mockRejectedValue(new SenderAddressNotAllowedError('Not sent: could not confirm that this sender address belongs to your account. Try again.'));
    await pass(at(1, 1));
    expect(mockDb.snoozeEnrollment.mock.calls[0][3]).toBe('sender_check_unavailable');
    expect((mockDb as any).noteSenderRefusal).not.toHaveBeenCalled();
    expect(emails()).toBe(0);
  });

  it('a sequence name with line breaks or over 80 characters is put on one line and cut in the subject', async () => {
    name = `Spring\r\nBcc: x\u2028${'y'.repeat(100)}`;
    await pass(at(1, 1));
    const subject: string = mockSendEmail.mock.calls[0][1];
    expect(subject).not.toMatch(/[\r\n\u2028\u2029]/);
    const shown = /^Your sequence "(.*)" is not sending/.exec(subject)![1];
    expect(shown.length).toBe(80);
    expect(shown.startsWith('Spring Bcc: x y')).toBe(true);
  });
});
