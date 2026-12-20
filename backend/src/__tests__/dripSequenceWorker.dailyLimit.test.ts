/**
 * ENG-265: a sender hitting its daily send limit should snooze the enrollment
 * until the next UTC day (when the counter resets) instead of retrying every
 * 5 minutes for the rest of the day — same retry-storm prevention as the
 * LinkedIn "not a 1st-degree connection" case in
 * dripSequenceWorker.notConnected.test.ts.
 */

import { processDueEnrollments, heldNoteKey } from '../services/dripSequenceWorker';
import { SenderDailyLimitExceededError, SenderLimitUnverifiedError } from '../services/senderUsageTracker';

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
    claimEnrollment: jest.fn(),
    releaseEnrollmentClaim: jest.fn(),
    renewEnrollmentClaim: jest.fn(),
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
  mockDb.renewEnrollmentClaim.mockResolvedValue(true); // ENG-3261: this pass still holds the enrollment right before its send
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

  it('ENG-3401: waits 30 to 35 minutes, without advancing, when the sender address is not on a domain of the account', async () => {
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
    expect(wait).toBeLessThan(35 * 60 * 1000 + 1000); // spread over five minutes
  });

  it('releases the claim (immediate retry) for an unrelated send failure', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockRejectedValue(new Error('Resend API down'));

    const stats = await processDueEnrollments();

    expect(stats.errors).toBe(1);
    expect(mockDb.snoozeEnrollment).not.toHaveBeenCalled();
    expect(mockDb.releaseEnrollmentClaim).toHaveBeenCalledWith('enroll-email-1', expect.objectContaining({ step: 0, claimedAt: expect.any(String) }), true); // ENG-3261: only this pass's own claim
    // ENG-3401 B1-M: the release now says whether the pass's reply checks completed (true here: the error came after them), so a hold ends only then.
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

  // Sequence records as the database keeps them, with the conditions of dripSequenceDb (the expressions themselves: dripSequenceDb.mailDeferred.test.ts).
  let db: Record<string, { name: string; steps: any[]; userId?: string; senderRefusals?: Record<string, any>; senderRefusalEmailAt?: string }>;
  const seq1 = () => db['seq-1'];
  const step = (n: number, senderId: string, subject: string) => ({ stepId: `id-${n}-${subject}`, stepNumber: n, name: subject, channel: 'email', delayDays: 0, subject, bodyHtml: `<p>${subject}</p>`, senderId });
  const at = (n: number, currentStep: number, sequenceId = 'seq-1', userId = 'user-1') => ({ ...emailEnrollment, enrollmentId: `e${n}-${sequenceId}`, leadId: `lead-${n}`, currentStep, sequenceId, userId });
  const pass = async (...enrollments: any[]) => {
    mockDb.getAllDueEnrollments.mockResolvedValue(enrollments);
    const done = processDueEnrollments();
    await jest.advanceTimersByTimeAsync(31 * 1000);
    return done;
  };
  const later = (ms: number) => jest.setSystemTime(Date.now() + ms);
  const emails = () => mockSendEmail.mock.calls.length;
  const noteOf = (i: number, senderId: string) => seq1().senderRefusals?.[heldNoteKey(seq1().steps[i], senderId)];
  let refused: string[];
  const refuse = (...senderIds: string[]) => { refused = senderIds; };

  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse('2026-12-18T00:00:00Z') });
    db = { 'seq-1': { name: 'Q4 <launch>', steps: [step(1, 's-1', 'Opener'), step(2, 's-2', 'Follow up'), step(3, 's-2', 'Last call')] } };
    (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({
      senders: ['s-1', 's-2', 's-3', 's-4'].map((id) => ({ id, email: `me@${id}.com`, fromName: 'Me', senderProvider: 'resend' })),
      defaultSenderId: 's-1',
    }) });
    mockDb.getSequence.mockImplementation(async (id: string) => (db[id] ? ({ ...emailSequence, sequenceId: id, ...JSON.parse(JSON.stringify(db[id])) } as any) : null));
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    refuse('s-2');
    mockSendAsSender.mockImplementation(async (_u: string, sender: any) => {
      if (refused.includes(sender.id)) throw new SenderAddressNotAllowedError(REFUSED);
      return { provider: 'resend', messageId: 'm' };
    });
    (mockDb as any).noteSenderRefusal.mockImplementation(async (id: string, key: string, note: any) => {
      const map = (db[id].senderRefusals ??= {});
      const tag = `sender:${note.configured}`;
      if (map[key]) {
        map[key].problem = note.problem;
        if (!map[key].configuredAll.includes(tag)) map[key].configuredAll.push(tag);
        return false;
      }
      map[key] = { ...note, configuredAll: [tag], heldAt: new Date().toISOString() };
      return true;
    });
    (mockDb as any).claimSenderRefusalEmail.mockImplementation(async (id: string) => {
      const r = db[id];
      if (r.senderRefusalEmailAt && Date.parse(r.senderRefusalEmailAt) > Date.now()) return null;
      return (r.senderRefusalEmailAt = new Date(Date.now() + HOUR).toISOString());
    });
    (mockDb as any).markSenderRefusalsTold.mockImplementation(async (id: string, lease: string, told: any[]) => {
      const r = db[id];
      if (r.senderRefusalEmailAt === lease) r.senderRefusalEmailAt = new Date(Date.now() + 24 * HOUR).toISOString();
      const map = r.senderRefusals ?? {};
      for (const t of told) if (map[t.key]?.senderId === t.senderId) map[t.key].toldAt = new Date().toISOString();
    });
    (mockDb as any).clearSenderRefusal.mockImplementation(async (id: string, key: string) => { delete db[id].senderRefusals?.[key]; });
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

  it('a held enrollment comes back after 30 to 35 minutes, so one step\'s enrollments do not all return in the same tick', async () => {
    const random = jest.spyOn(Math, 'random');
    random.mockReturnValue(0);
    await pass(at(1, 1));
    random.mockReturnValue(0.999);
    await pass(at(2, 1));
    random.mockRestore();
    const [first, second] = mockDb.snoozeEnrollment.mock.calls.map((c) => Date.parse(c[1] as string));
    expect(second - first).toBeGreaterThan(4 * 60 * 1000); // spread by about five minutes, beyond the 31 seconds between the passes
    expect(second - first).toBeLessThan(5 * 60 * 1000 + 32 * 1000);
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

  it('a note is written once per pass, and not at all when the sequence already shows it with the same reason', async () => {
    await pass(at(1, 1), at(2, 1), at(3, 1), at(4, 1));
    expect((mockDb as any).noteSenderRefusal).toHaveBeenCalledTimes(1);
    later(HOUR);
    await pass(at(1, 1), at(2, 1));
    expect((mockDb as any).noteSenderRefusal).toHaveBeenCalledTimes(1);
  });

  it('a changed reason is brought up to date on the note without telling the owner again', async () => {
    await pass(at(1, 1));
    mockSendAsSender.mockImplementation(async () => { throw new SenderAddressNotAllowedError('Not sent: something else now'); });
    later(25 * HOUR);
    await pass(at(1, 1));
    expect(noteOf(1, 's-2').problem).toBe('Not sent: something else now');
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

  it('an email that goes out after the time is up still marks its steps told: no second email the next hour', async () => {
    mockSendEmail.mockImplementationOnce(() => new Promise((resolve) => setTimeout(() => resolve('sent'), 31 * 1000)));
    await pass(at(1, 1));
    expect(noteOf(1, 's-2').toldAt).toBeDefined();
    later(HOUR + 1000);
    await pass(at(1, 1));
    later(HOUR);
    await pass(at(1, 1));
    expect(emails()).toBe(1);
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
    (mockDb as any).claimSenderRefusalEmail.mockImplementationOnce(async (id: string) => {
      const lease = await claim(id);
      mockUserDb.getUserById.mockRejectedValueOnce(new Error('stopped')); // the process stops right after taking the lease
      return lease;
    });
    await pass(at(1, 1));
    expect(emails()).toBe(0);
    expect(noteOf(1, 's-2').toldAt).toBeUndefined();
    later(HOUR + 1000);
    await pass(at(1, 1));
    expect(emails()).toBe(1);
  });

  it('owner emails waiting on a provider that does not answer take at most about a minute of the pass; the sends of the pass still go', async () => {
    mockSendEmail.mockImplementation(() => new Promise(() => {}));
    for (let i = 0; i < 10; i++) db[`seq-${i + 10}`] = { name: `S${i}`, steps: seq1().steps };
    const held = Array.from({ length: 10 }, (_, i) => at(i, 1, `seq-${i + 10}`, `owner-${i}`));
    mockDb.getAllDueEnrollments.mockResolvedValue([at(99, 0), ...held] as any);
    let finished = false;
    const done = processDueEnrollments().then((r) => { finished = true; return r; });
    await jest.advanceTimersByTimeAsync(61 * 1000);
    expect(finished).toBe(true);
    expect((await done).sent).toBe(1);
    expect(emails()).toBeLessThanOrEqual(2); // two tries of 30 seconds; the other owners wait for the next pass
  });

  it('one email per owner, listing every sequence of theirs with steps held in the pass', async () => {
    db['seq-2'] = { name: 'Winter', steps: [step(1, 's-2', 'Hello')] };
    await pass(at(1, 1), at(2, 0, 'seq-2'));
    expect(emails()).toBe(1);
    const [, subject, text] = mockSendEmail.mock.calls[0];
    expect(subject).toBe('2 of your sequences are not sending: their senders need your attention');
    expect(text).toContain('Step 2 of your sequence "Q4 <launch>" was not sent');
    expect(text).toContain('Step 1 of your sequence "Winter" was not sent');
    expect(text).toContain('To fix it, open each sequence and pick a sender on one of your registered sending domains for those steps.');
  });

  it('a step renumbered by an edit is still told once', async () => {
    await pass(at(1, 1));
    expect(emails()).toBe(1);
    seq1().steps = [step(1, 's-1', 'Intro'), step(2, 's-1', 'Opener'), step(3, 's-2', 'Follow up'), step(4, 's-2', 'Last call')]; // saved: new ids, new numbers
    for (let d = 0; d < 3; d++) { later(25 * HOUR); await pass(at(1, 2)); }
    expect(emails()).toBe(1);
  });

  it('a held step that goes out has its note cleared: held again later, the owner is told again (not within 24 hours of the last email)', async () => {
    await pass(at(1, 1));
    expect(emails()).toBe(1);
    refuse(); // the sender is allowed now: step 2 goes out
    later(HOUR);
    await pass(at(7, 1));
    expect(noteOf(1, 's-2')).toBeUndefined();
    refuse('s-2');
    later(HOUR);
    await pass(at(8, 1));
    expect(emails()).toBe(1);
    later(23 * HOUR);
    await pass(at(8, 1));
    expect(emails()).toBe(2);
  });

  it('a held step whose sender is changed to an allowed one goes out and its old note is dropped', async () => {
    mockSendEmail.mockResolvedValueOnce('failed'); // the owner was never told
    await pass(at(1, 1));
    seq1().steps = seq1().steps.map((st) => (st.stepNumber === 2 ? { ...st, senderId: 's-1' } : st));
    later(HOUR + 1000);
    await pass(at(1, 1), at(2, 2)); // step 2 goes out through s-1; step 3 is still held with s-2
    expect(noteOf(1, 's-2')).toBeUndefined();
    expect(emails()).toBe(2);
    expect(mockSendEmail.mock.calls[1][2]).toMatch(/^Step 3 of your sequence/);
    expect(mockSendEmail.mock.calls[1][2]).not.toContain('Step 2');
  });

  it('a held step whose sender is changed to an allowed one, sent, then changed back: the owner is told again (after a day)', async () => {
    await pass(at(1, 1));
    expect(emails()).toBe(1);
    seq1().steps = seq1().steps.map((st) => (st.stepNumber === 2 ? { ...st, senderId: 's-1' } : st));
    later(HOUR);
    await pass(at(7, 1)); // goes out through s-1; nothing else held in this pass
    expect(noteOf(1, 's-2')).toBeUndefined();
    seq1().steps = seq1().steps.map((st) => (st.stepNumber === 2 ? { ...st, senderId: 's-2' } : st));
    later(24 * HOUR);
    await pass(at(8, 1));
    expect(emails()).toBe(2);
  });

  it('another step going out leaves a held step\'s note alone', async () => {
    await pass(at(1, 1));
    for (let i = 0; i < 5; i++) { later(30 * 60 * 1000); await pass(at(10 + i, 0)); }
    expect(noteOf(1, 's-2').toldAt).toBeDefined();
    later(30 * HOUR);
    await pass(at(1, 1));
    expect(emails()).toBe(1);
  });

  it('two steps with the same wording, one allowed and one refused: the refused one is told once, and the allowed one going out does not clear it', async () => {
    seq1().steps = [step(1, 's-1', 'Same'), step(2, 's-2', 'Same')];
    await pass(at(1, 0), at(2, 1));
    expect(emails()).toBe(1);
    expect(mockSendEmail.mock.calls[0][2]).toMatch(/^Step 2 of your sequence/);
    for (let d = 0; d < 3; d++) { later(25 * HOUR); await pass(at(3 + d, 0), at(2, 1)); }
    expect(noteOf(1, 's-2').toldAt).toBeDefined();
    expect(emails()).toBe(1);
  });

  it('two steps with the same wording, both refused with different senders: each told once, no daily repeats', async () => {
    seq1().steps = [step(1, 's-2', 'Same'), step(2, 's-3', 'Same')];
    refuse('s-2', 's-3');
    await pass(at(1, 0), at(2, 1));
    expect(emails()).toBe(1);
    const text: string = mockSendEmail.mock.calls[0][2];
    expect(text).toContain('Step 1 of your sequence');
    expect(text).toContain('Step 2 of your sequence');
    for (let d = 0; d < 3; d++) { later(25 * HOUR); await pass(at(1, 0), at(2, 1)); }
    expect(emails()).toBe(1);
  });

  it('two steps with the same wording and the same refused sender share one note and are listed together', async () => {
    seq1().steps = [step(1, 's-1', 'Opener'), step(2, 's-2', 'Same'), step(3, 's-2', 'Same')];
    await pass(at(1, 1), at(2, 2));
    expect(mockSendEmail.mock.calls[0][2]).toMatch(/^Steps 2 and 3 of your sequence "Q4 <launch>" were not sent because their sender cannot be used: /);
  });

  it('two steps with the same wording, one naming the refused sender and one using it as the default: both listed in the one email', async () => {
    (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({
      senders: ['s-1', 's-2'].map((id) => ({ id, email: `me@${id}.com`, fromName: 'Me', senderProvider: 'resend' })),
      defaultSenderId: 's-2',
    }) });
    seq1().steps = [step(1, 's-1', 'Opener'), step(2, 's-2', 'Same'), { ...step(3, '', 'Same'), senderId: undefined }];
    await pass(at(1, 1), at(2, 2));
    expect(emails()).toBe(1);
    expect(mockSendEmail.mock.calls[0][2]).toMatch(/^Steps 2 and 3 of your sequence "Q4 <launch>" were not sent because their sender cannot be used: /);
  });

  it('a step using the default sender goes out after the default changes: the note it shares with a step naming the refused sender is kept', async () => {
    const settings = (defaultSenderId: string) => (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({
      senders: ['s-1', 's-2'].map((id) => ({ id, email: `me@${id}.com`, fromName: 'Me', senderProvider: 'resend' })),
      defaultSenderId,
    }) });
    settings('s-2');
    seq1().steps = [step(1, 's-1', 'Opener'), step(2, 's-2', 'Same'), { ...step(3, '', 'Same'), senderId: undefined }];
    await pass(at(1, 1), at(2, 2));
    expect(emails()).toBe(1);
    settings('s-1');
    later(HOUR);
    await pass(at(3, 2)); // step 3 goes out through the new default
    expect(noteOf(1, 's-2').toldAt).toBeDefined();
    later(25 * HOUR);
    await pass(at(1, 1)); // step 2 is still held with s-2: the owner was already told
    expect(emails()).toBe(1);
  });

  it('a note whose list of sender settings lacks the one it was first held under still matches that one', async () => {
    (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({
      senders: ['s-1', 's-2'].map((id) => ({ id, email: `me@${id}.com`, fromName: 'Me', senderProvider: 'resend' })),
      defaultSenderId: 's-2',
    }) });
    seq1().steps = [step(1, 's-1', 'Opener'), { ...step(2, '', 'Follow up'), senderId: undefined }, step(3, 's-2', 'Last call')];
    await pass(at(1, 1)); // step 2, through the default sender
    expect(emails()).toBe(1);
    noteOf(1, 's-2').configuredAll = []; // written without its first setting (an older note, or one edited by hand)
    later(25 * HOUR);
    await pass(at(2, 2)); // step 3 is noted and told; step 2's note still matches step 2, so it is kept (not dropped and told again later)
    expect(emails()).toBe(2);
    expect(mockSendEmail.mock.calls[1][2]).toMatch(/^Step 3 of your sequence/);
    expect(noteOf(1, 's-2')?.toldAt).toBeDefined();
  });

  it('one sequence that cannot be read does not stop the owner\'s email about the others', async () => {
    db['seq-2'] = { name: 'Winter', steps: [step(1, 's-2', 'Hello')] };
    db['seq-3'] = { name: 'Broken', steps: [step(1, 's-2', 'Hello')] };
    const read = mockDb.getSequence.getMockImplementation()!;
    mockDb.getSequence.mockImplementation(async (id: string, consistent?: boolean) => {
      if (id === 'seq-3' && consistent) throw new Error('throttled');
      return read(id, consistent);
    });
    await pass(at(1, 0, 'seq-3'), at(2, 0, 'seq-2'));
    expect(emails()).toBe(1);
    expect(mockSendEmail.mock.calls[0][2]).toContain('Step 1 of your sequence "Winter" was not sent');
    expect(mockSendEmail.mock.calls[0][2]).not.toContain('Broken');
  });

  it('a sequence whose steps cannot be marked told does not stop the others being marked', async () => {
    db['seq-2'] = { name: 'Winter', steps: [step(1, 's-2', 'Hello')] };
    const mark = (mockDb as any).markSenderRefusalsTold.getMockImplementation();
    (mockDb as any).markSenderRefusalsTold.mockImplementation(async (id: string, ...rest: any[]) => {
      if (id === 'seq-1') throw new Error('throttled');
      return mark(id, ...rest);
    });
    await pass(at(1, 1), at(2, 0, 'seq-2'));
    expect(emails()).toBe(1);
    expect(Object.values(db['seq-2'].senderRefusals!)[0].toldAt).toBeDefined();
  });

  it('only the sequence\'s own owner is emailed about it', async () => {
    seq1().userId = 'someone-else';
    await pass(at(1, 1));
    expect(emails()).toBe(0);
  });

  it('a step whose sender is changed to another refused one is told again, at most once a day', async () => {
    await pass(at(1, 1));
    seq1().steps = seq1().steps.map((st) => (st.stepNumber === 2 ? { ...st, senderId: 's-3' } : st));
    refuse('s-2', 's-3');
    later(HOUR);
    await pass(at(1, 1));
    expect(emails()).toBe(1);
    later(24 * HOUR);
    await pass(at(1, 1));
    expect(emails()).toBe(2);
  });

  it('a check that could not be made is recorded as such, noted nowhere and emails nobody', async () => {
    mockSendAsSender.mockImplementation(async () => { throw new SenderAddressNotAllowedError('Not sent: could not confirm that this sender address belongs to your account. Try again.'); });
    await pass(at(1, 1));
    expect(mockDb.snoozeEnrollment.mock.calls[0][3]).toBe('sender_check_unavailable');
    expect((mockDb as any).noteSenderRefusal).not.toHaveBeenCalled();
    expect(emails()).toBe(0);
  });

  it('a sequence name with line breaks or over 80 characters is put on one line and cut in the subject', async () => {
    seq1().name = `Spring\r\nBcc: x\u2028${'y'.repeat(100)}`;
    await pass(at(1, 1));
    const subject: string = mockSendEmail.mock.calls[0][1];
    expect(subject).not.toMatch(/[\r\n\u2028\u2029]/);
    const shown = /^Your sequence "(.*)" is not sending/.exec(subject)![1];
    expect(shown.length).toBe(80);
    expect(shown.startsWith('Spring Bcc: x y')).toBe(true);
  });
});

describe('dripSequenceWorker - the account-level outreach pause (ENG-3401)', () => {
  const pause = jest.requireMock('../services/outreachPause');
  const linkedInSequence = { ...emailSequence, steps: [{ stepId: 'step-1', stepNumber: 1, name: 'DM', channel: 'linkedin', delayDays: 0, message: 'Hi' }] };
  const heldMinutes = () => (new Date(mockDb.snoozeEnrollment.mock.calls[0][1]).getTime() - Date.now()) / 60000;

  it.each([['an email', emailSequence], ['a LinkedIn', linkedInSequence]])('holds %s step at its place: nothing sent, no error, not failed, looked at again in about half an hour', async (_n, sequence) => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(sequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    pause.assertOutreachNotPaused.mockRejectedValueOnce(new pause.OutreachPausedError('sequence'));

    const stats = await processDueEnrollments();

    expect(stats).toEqual({ processed: 1, sent: 0, skipped: 0, exited: 0, errors: 0 });
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(jest.requireMock('../services/linkedInOutreachService').linkedInOutreachService.sendMessage).not.toHaveBeenCalled();
    expect(mockDb.snoozeEnrollment).toHaveBeenCalledTimes(1);
    expect(mockDb.snoozeEnrollment.mock.calls[0][2]).toBe('keep_hold'); // an earlier hold reason is kept, not erased
    expect(heldMinutes()).toBeGreaterThan(29);
    expect(heldMinutes()).toBeLessThan(36);
    for (const fn of ['exitEnrollment', 'completeEnrollment', 'advanceEnrollment', 'releaseEnrollmentClaim'] as const) expect(mockDb[fn]).not.toHaveBeenCalled();
  });

  it('a pause that lands between the step starting and the send is held the same way, not snoozed to midnight', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    mockSendAsSender.mockRejectedValue(new pause.OutreachPausedError('s-1'));
    const stats = await processDueEnrollments();
    expect(stats.errors).toBe(0);
    expect(heldMinutes()).toBeLessThan(36);
  });

  it('the hold is written only while this pass still holds the enrollment (its guard), like every other hold', async () => {
    mockDb.getAllDueEnrollments.mockResolvedValue([emailEnrollment as any]);
    mockDb.getSequence.mockResolvedValue(emailSequence as any);
    pause.assertOutreachNotPaused.mockRejectedValueOnce(new pause.OutreachPausedError('sequence'));
    await processDueEnrollments();
    expect(mockDb.snoozeEnrollment.mock.calls[0][5]).toEqual(expect.objectContaining({ step: emailEnrollment.currentStep }));
  });

  it('after a resume, a held enrollment sends only its current step and the next one keeps its full delay: no catch-up burst of later steps', async () => {
    const twoSteps = { ...emailSequence, steps: [...emailSequence.steps, { stepId: 'step-2', stepNumber: 2, name: 'Follow up', channel: 'email', delayDays: 3, subject: 'Re', bodyHtml: '<p>Re</p>' }] };
    const overdue = { ...emailEnrollment, nextSendAt: '2026-01-02T00:00:00Z' }; // held for weeks: long overdue
    mockDb.getAllDueEnrollments.mockResolvedValue([overdue as any]);
    mockDb.getSequence.mockResolvedValue(twoSteps as any);
    mockCrmDb.getLeadById.mockResolvedValue(activeLead as any);
    pause.assertOutreachNotPaused.mockRejectedValueOnce(new pause.OutreachPausedError('sequence'));
    expect((await processDueEnrollments()).sent).toBe(0); // paused: held

    mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'msg-1' });
    mockDb.advanceEnrollment.mockResolvedValue(true as any);
    const before = Date.now();
    const stats = await processDueEnrollments(); // resumed
    expect(stats.sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    const [, nextStep, nextSendAt] = mockDb.advanceEnrollment.mock.calls[0];
    expect(nextStep).toBe(1);
    expect(Date.parse(nextSendAt as string) - before).toBeGreaterThanOrEqual(3 * 24 * 3600 * 1000 - 1000);
  });
});
