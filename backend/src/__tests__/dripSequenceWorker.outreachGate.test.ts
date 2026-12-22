/**
 * ENG-3401 — the outreach gate in the drip worker: an address email validation found undeliverable is never emailed; an enrollment made after the
 * gate began is HELD while its lead's address has no validation result, unless the sequence says allowUnvalidated; older enrollments are unchanged.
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
  crmDb: { getLeadById: jest.fn() },
  userDb: { getUserById: jest.fn() },
}));

jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() },
}));

jest.mock('../services/settingsService', () => ({
  settingsService: { getSetting: jest.fn() },
}));

const mockRecipientTrust = jest.fn();
const mockContact = { blocked: false, unsure: false };
jest.mock('../services/contactGuard', () => ({
  leadAddressVerdicts: async (userIds: string[], [address]: string[]) =>
    new Map([[address, { ...mockContact, trust: (await mockRecipientTrust(userIds, address)).find((t: any) => t.address === address)?.trust ?? 'unvalidated' }]]),
}));
const mockValidate = jest.fn().mockResolvedValue(null);
const mockCreditsGone = jest.fn().mockReturnValue(false);
jest.mock('../services/enrichSoLeadValidation', () => ({ validateLeadEmailInBackground: (...a: any[]) => mockValidate(...a), isEnrichSoCreditsRecentlyExhausted: () => mockCreditsGone() }));


import { dripSequenceDb } from '../services/dripSequenceDb';
import { crmDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { settingsService } from '../services/settingsService';

const db = dripSequenceDb as jest.Mocked<typeof dripSequenceDb>;
const mockCrmDb = crmDb as jest.Mocked<typeof crmDb>;
const mockUserDb = userDb as jest.Mocked<typeof userDb>;

const AFTER_GATE = '2026-12-20T00:00:00Z'; // the gate began 2026-12-17: an enrollment made after it is under it
const TODAY = Date.parse('2026-12-21T00:00:00Z'); // the clock is pinned: the hold's interval depends on how old the enrollment is
const enrollment = (over: Record<string, unknown> = {}) => ({
  enrollmentId: 'e1', sequenceId: 'seq-1', leadId: 'lead-1', listId: 'list-1', leadEmail: 'lead@acme.io', userId: 'user-1',
  currentStep: 0, status: 'active', enrolledAt: AFTER_GATE, nextSendAt: '2026-01-02T00:00:00Z', ...over,
});
const sequence = (over: Record<string, unknown> = {}) => ({
  sequenceId: 'seq-1', userId: 'user-1', name: 'S', status: 'active', campaignType: 'custom', enrollmentTrigger: { type: 'manual' }, exitConditions: { onUnsubscribe: true },
  steps: [{ stepId: 's1', stepNumber: 1, name: 'One', delayDays: 0, channel: 'email', subject: 'Hi', bodyHtml: '<p>hi</p>' }], ...over,
});
const lead = (status?: string) => ({ leadId: 'lead-1', email: 'lead@acme.io', firstName: 'Pat', ...(status ? { customFields: { email_validation: { status } } } : {}) });

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, 'now').mockReturnValue(TODAY);
  Object.assign(mockContact, { blocked: false, unsure: false });
  mockRecipientTrust.mockReset().mockResolvedValue([]); // by default the lookup finds nothing: the lead's own record decides
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  db.claimEnrollment.mockResolvedValue(true);
  db.renewEnrollmentClaim.mockResolvedValue(true); // ENG-3261: this pass still holds the enrollment right before its send
  db.releaseEnrollmentClaim.mockResolvedValue(undefined as any);
  db.snoozeEnrollment.mockResolvedValue(undefined as any);
  db.exitEnrollment.mockResolvedValue(undefined as any);
  db.completeEnrollment.mockResolvedValue(undefined as any);
  db.getAllDueEnrollments.mockResolvedValue([enrollment() as any]);
  db.getSequence.mockResolvedValue(sequence() as any);
  mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
  (settingsService.getSetting as jest.Mock).mockResolvedValue({ settingValue: JSON.stringify({ senders: [{ id: 's1', email: 'hi@acme.com', fromName: 'Acme' }], defaultSenderId: 's1' }) });
  mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'm1' });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const run = async (l: unknown) => { mockCrmDb.getLeadById.mockResolvedValue(l as any); return processDueEnrollments(); };

describe('drip worker — outreach gate (ENG-3401)', () => {
  it('sends to a lead whose address validation found deliverable', async () => {
    const stats = await run(lead('deliverable'));
    expect(stats.sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
    expect(mockRecipientTrust).toHaveBeenCalledWith(['user-1'], 'lead@acme.io'); // the owner and the address that is actually written to
  });

  it('HOLDS a new enrollment whose lead has no validation result: nothing sent, snoozed, not advanced', async () => {
    const stats = await run(lead());
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalledWith('e1', expect.any(String), undefined, undefined, 'mailbox', expect.objectContaining({ step: 0, claimedAt: expect.any(String) })); // ENG-3261: under this pass's claim
    expect(db.advanceEnrollment).not.toHaveBeenCalled();
    expect(db.completeEnrollment).not.toHaveBeenCalled();
    expect(stats.sent).toBe(0);
    expect(stats.errors).toBe(0);
  });

  it.each(['risky', 'unknown'])('also holds a lead marked %s', async (status) => {
    await run(lead(status));
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
  });

  it('sends to an unvalidated lead when the owner opted the sequence in (allowUnvalidated)', async () => {
    db.getSequence.mockResolvedValue(sequence({ allowUnvalidated: true }) as any);
    const stats = await run(lead());
    expect(stats.sent).toBe(1);
  });

  it('leaves an enrollment made before the gate exactly as it was (a running sequence keeps running)', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ enrolledAt: '2026-12-01T00:00:00Z' }) as any]);
    const stats = await run(lead());
    expect(stats.sent).toBe(1);
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
  });

  it('never emails an address validation found undeliverable, even for an old enrollment or an opted-in sequence: the step is skipped', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ enrolledAt: '2026-12-01T00:00:00Z' }) as any]);
    db.getSequence.mockResolvedValue(sequence({ allowUnvalidated: true }) as any);
    const stats = await run(lead('undeliverable'));
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats.skipped).toBe(1);
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
  });

  it('a hold is never ended by time (an exited enrollment cannot be enrolled again): after two weeks it is only looked at daily', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ enrolledAt: '2026-12-18T00:00:00Z' }) as any]); // under the gate (it began 12-17)
    jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-10T00:00:00Z')); // 23 days later
    await run(lead());
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    const retryAt = Date.parse((db.snoozeEnrollment as jest.Mock).mock.calls[0][1]);
    const lateDelay = retryAt - Date.parse('2027-01-10T00:00:00Z');
    expect(lateDelay).toBeGreaterThanOrEqual(24 * 3600 * 1000); // daily, plus up to two hours of jitter so a bulk enrol does not wake together
    expect(lateDelay).toBeLessThan(26 * 3600 * 1000);
  });

  it('asks for a validation of an unvalidated address when it holds (nothing else would ever validate a lead a webhook or Emma added); not for a risky one', async () => {
    await run(lead());
    await new Promise((r) => setImmediate(r));
    expect(mockValidate).toHaveBeenCalledWith('list-1', 'lead-1', 'lead@acme.io', 'user-1');
    mockValidate.mockClear();
    await run(lead('risky'));
    await new Promise((r) => setImmediate(r));
    expect(mockValidate).not.toHaveBeenCalled();
  });

  it('an enrollment the list\'s own auto-enrolment created (a form, a webhook, the CRM) is not held: it mostly welcomes people who gave their own address', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ autoEnrolled: true }) as any]);
    const stats = await run(lead());
    expect(stats.sent).toBe(1);
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
  });

  it('the exemption belongs to an address a person GAVE: a LinkedIn-only webhook lead (enrolled under its LinkedIn identity) that enrichment later gave a guessed address is held', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ autoEnrolled: true, leadEmail: 'https://www.linkedin.com/in/pat/' }) as any]);
    const stats = await run(lead());
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats.sent).toBe(0);
    expect(db.snoozeEnrollment).toHaveBeenCalled();
  });

  it('a form lead whose email the customer corrects keeps the exemption (it began as the person\'s own address), but is still never emailed when validation found the new address undeliverable', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ autoEnrolled: true, leadEmail: 'old@acme.io' }) as any]);
    const stats = await run(lead());
    expect(stats.sent).toBe(1);
    expect(db.snoozeEnrollment).not.toHaveBeenCalled();
    mockSendAsSender.mockClear();
    const dead = await run(lead('undeliverable'));
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(dead.skipped).toBe(1);
  });

  it.each(['', '  ', 'pat', 'https://www.linkedin.com/in/pat/', 'a@b@c', 'x@y/z'])('an enrollment under %j was not made under an email address: held', async (leadEmail) => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ autoEnrolled: true, leadEmail }) as any]);
    await run(lead());
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
  });

  it.each(['manual', 'list_membership', 'lifecycle_change', 'linkedin_connection_accepted'])('the sequence\'s trigger type decides nothing (%s): a person or an agent picking leads is held either way', async (type) => {
    db.getSequence.mockResolvedValue(sequence({ enrollmentTrigger: { type } }) as any);
    const stats = await run(lead());
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
    expect(stats.sent).toBe(0);
  });

  it('does not ask for a validation while the validator is known to be out of credits (it would only re-arm the 15-minute flag)', async () => {
    mockCreditsGone.mockReturnValue(true);
    await run(lead());
    await new Promise((r) => setImmediate(r));
    expect(mockValidate).not.toHaveBeenCalled();
    mockCreditsGone.mockReturnValue(false);
  });

  it('...but never emails an address validation found undeliverable', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ autoEnrolled: true }) as any]);
    const stats = await run(lead('undeliverable'));
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats.skipped).toBe(1);
  });

  it('a hold is looked at again in six hours while the enrollment is young', async () => {
    await run(lead());
    const retryAt = Date.parse((db.snoozeEnrollment as jest.Mock).mock.calls[0][1]);
    expect(retryAt - TODAY).toBeGreaterThanOrEqual(6 * 3600 * 1000); // six hours, plus up to two hours of jitter
    expect(retryAt - TODAY).toBeLessThan(8 * 3600 * 1000);
  });

  it('an enrollment whose date cannot be read is held, not waved through', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ enrolledAt: 'not a date' }) as any]);
    const stats = await run(lead());
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalled();
    expect(stats.errors).toBe(0);
  });

  it('judges the ADDRESS: a newer deliverable on another copy releases the hold; an undeliverable on another copy skips the step', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@acme.io', trust: 'deliverable' }]);
    expect((await run(lead())).sent).toBe(1); // this copy has no result, another copy was validated
    jest.clearAllMocks();
    jest.spyOn(Date, 'now').mockReturnValue(TODAY);
    db.claimEnrollment.mockResolvedValue(true);
    db.renewEnrollmentClaim.mockResolvedValue(true);
    db.releaseEnrollmentClaim.mockResolvedValue(undefined as any);
    db.getAllDueEnrollments.mockResolvedValue([enrollment() as any]);
    db.getSequence.mockResolvedValue(sequence({ allowUnvalidated: true }) as any);
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@acme.io', trust: 'undeliverable' }]);
    const stats = await run(lead('deliverable'));
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats.skipped).toBe(1);
  });

  it.each([['under the gate', {}], ['made before the gate', { enrolledAt: '2026-12-01T00:00:00Z' }], ['auto-enrolled', { autoEnrolled: true }]])('a lookup that fails holds an enrollment %s: a quiet retry, nothing sent', async (_name, over) => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment(over) as any]);
    mockRecipientTrust.mockRejectedValue(new Error('dynamo'));
    const held = await run(lead('deliverable'));
    expect(held).toMatchObject({ sent: 0, errors: 0 });
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
  });

  it('holds when there are too many of our contacts with this address to see them all', async () => {
    mockContact.unsure = true;
    expect((await run(lead('deliverable'))).sent).toBe(0);
    expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
  });

  it('an address that opted out on another lead of the account ends the enrollment, whatever the sequence allows', async () => {
    db.getAllDueEnrollments.mockResolvedValue([enrollment({ autoEnrolled: true, enrolledAt: '2026-12-01T00:00:00Z' }) as any]);
    db.getSequence.mockResolvedValue(sequence({ allowUnvalidated: true, exitConditions: { onUnsubscribe: false } }) as any);
    mockContact.blocked = true;
    const stats = await run(lead('deliverable'));
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(db.exitEnrollment).toHaveBeenCalledWith('e1', 'unsubscribed');
    expect(db.advanceEnrollment).not.toHaveBeenCalled();
    expect(db.completeEnrollment).not.toHaveBeenCalled();
    expect(stats.exited).toBe(1);
  });
});
