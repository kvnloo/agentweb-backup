/**
 * ENG-266 Part 3 — the drip email step routes through sendAsSender (the
 * sender's real provider) instead of hardcoding Resend and refusing mailbox
 * senders outright.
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

describe('dripSequenceWorker sender routing — FAIL cases', () => {
  it('throws (and does not advance) when sendAsSender rejects', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    mockGetSetting.mockResolvedValue(null);
    mockSendAsSender.mockRejectedValue(new Error('mailbox token revoked'));

    const stats = await processDueEnrollments();

    expect(stats.errors).toBe(1);
    expect(stats.sent).toBe(0);
    expect(mockDripSequenceDb.completeEnrollment).not.toHaveBeenCalled();
    expect(mockDripSequenceDb.advanceEnrollment).not.toHaveBeenCalled();
  });

  it('skips the step (no sendAsSender call) when there is no configured sender and no legacy default', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    mockGetSetting.mockResolvedValue(null);

    const stats = await processDueEnrollments();

    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats.errors).toBe(1);
  });

  it('does NOT refuse a mailbox-backed sender any more (the old guard is gone)', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    senderConfigWith(
      [{ id: 's1', email: 'me@baldwin.com', fromName: 'Hunter', senderType: 'outlook', connectedAccountId: 'ol-1' }],
      's1',
    );
    mockSendAsSender.mockResolvedValue({ provider: 'outlook', messageId: 'ol-msg-1' });

    const stats = await processDueEnrollments();

    expect(stats.errors).toBe(0);
    expect(stats.sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ id: 's1', senderProvider: 'outlook' }),
      expect.objectContaining({ subject: 'Hi Pat', html: expect.stringContaining('<p>hi</p>') }),
    );
  });
});

describe('ENG-3401: the send logs name no address', () => {
  const logged = (spies: jest.SpyInstance[]) => JSON.stringify(spies.flatMap((spy) => spy.mock.calls.map((c) => c.map((a: unknown) => (a instanceof Error ? a.message : a)))));
  it.each([
    ['a send', () => mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'resend-1' })],
    ['a failed send whose error quotes the recipient', () => mockSendAsSender.mockRejectedValue(new Error('550 mailbox unavailable: <lead@acme.io>'))],
  ])('%s', async (_name, arrange) => {
    const spies = (['log', 'error', 'warn'] as const).map((m) => jest.spyOn(console, m).mockImplementation(() => undefined));
    try {
      mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
      senderConfigWith([{ id: 's1', email: 'hi@acme.com', fromName: 'Acme' }], 's1');
      arrange();
      await processDueEnrollments();
      expect(mockSendAsSender).toHaveBeenCalled();
      expect(logged(spies)).not.toMatch(/lead@acme\.io/);
    } finally {
      spies.forEach((spy) => spy.mockRestore());
    }
  });
});

describe('dripSequenceWorker sender routing — SUCCESS cases', () => {
  it('ENG-3401: the unsubscribe link is signed for this row and address, and the one-click header goes with it', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    senderConfigWith([{ id: 's1', email: 'me@x.com', senderType: 'gmail', connectedAccountId: 'g-1' }], 's1');
    mockSendAsSender.mockResolvedValue({ provider: 'gmail', messageId: 'm-1' });
    await processDueEnrollments();

    const { html, headers } = mockSendAsSender.mock.calls[0][2];
    const link = new URL(/href="([^"]*crm-unsubscribe[^"]*)"/.exec(html)![1].replace(/&amp;/g, '&'));
    const ids = { listId: link.searchParams.get('listId')!, leadId: link.searchParams.get('leadId')!, email: link.searchParams.get('email')! };
    expect(ids).toEqual({ listId: 'list-1', leadId: 'lead-1', email: 'lead@acme.io' });
    expect(verifyUnsubscribeSignature({ ...ids, sig: link.searchParams.get('sig')! })).toBe(true);
    const oneClick = new URL(/^<(.*)>$/.exec(headers['List-Unsubscribe'])![1]);
    expect(oneClick.pathname).toBe('/api/crm/public/lists/list-1/leads/lead-1/group-email-unsubscribe');
    expect(oneClick.searchParams.get('sig')).toBe(link.searchParams.get('sig'));
    expect(headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('ENG-3401: gives an Outlook send a correlation id and records the same one', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    senderConfigWith([{ id: 's1', email: 'me@corp.com', fromName: 'M', senderType: 'outlook', connectedAccountId: 'me@corp.com' }], 's1');
    mockSendAsSender.mockResolvedValue({ provider: 'outlook', messageId: 'outlook-x', threadId: '' });
    mockDripSequenceDb.getSequence.mockResolvedValue({ ...sequenceWithStep, steps: [sequenceWithStep.steps[0], sequenceWithStep.steps[0]] } as any);

    await processDueEnrollments();

    const { correlationId } = mockSendAsSender.mock.calls[0][2];
    expect(correlationId).toEqual(expect.any(String));
    expect(mockDripSequenceDb.advanceEnrollment).toHaveBeenCalledWith('enroll-1', 1, expect.any(String), 'email', true, {
      provider: 'outlook', accountId: 'me@corp.com', messageId: 'outlook-x', correlationId, to: 'lead@acme.io',
    }, { step: 0 }); // ENG-3261: a sent step is recorded at its step, whoever holds the claim
  });

  it('routes a resend-configured sender through sendAsSender identically to before', async () => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    senderConfigWith([{ id: 's1', email: 'hi@acme.com', fromName: 'Acme' }], 's1');
    mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'resend-1' });

    const stats = await processDueEnrollments();

    expect(stats.sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ id: 's1', senderProvider: 'resend', email: 'hi@acme.com' }),
      expect.objectContaining({ to: 'lead@acme.io', subject: 'Hi Pat', html: expect.stringContaining('<p>hi</p>') }),
    );
  });

  it('falls back to the legacy user-level default sender when no CRM senders are configured', async () => {
    mockUserDb.getUserById.mockResolvedValue({
      userId: 'user-1',
      emailDomain: 'example.com',
      defaultSenderUsername: 'sender',
      displayName: 'Sender',
    } as any);
    mockGetSetting.mockResolvedValue(null);
    mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'resend-legacy-1' });

    const stats = await processDueEnrollments();

    expect(stats.sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({ senderProvider: 'resend', email: 'sender@example.com' }),
      expect.anything(),
    );
  });
});

// ENG-673: a lead pushed to a customer's Smartlead campaign is emailed from there, so AgentWeb's own sequence must not also email it.
describe('dripSequenceWorker — leads pushed to Smartlead (ENG-673)', () => {
  const marker = (state: string) => ({ state, pushedAt: '2026-10-28T00:00:00Z', runId: 'r1', payloadHash: 'h' });
  const pushed = (state = 'pushed') => ({ ...lead, system: { smartlead_77: marker(state) } });

  beforeEach(() => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    senderConfigWith([{ id: 's1', email: 'hi@acme.com', fromName: 'Acme' }], 's1');
    mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'resend-1' });
    mockDripSequenceDb.advanceEnrollment.mockResolvedValue(undefined as any);
  });

  it('control: the same lead WITHOUT a marker is emailed', async () => {
    const stats = await processDueEnrollments();
    expect(stats.sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
  });

  it.each(['pushed', 'withdrawn'])('does not email a lead whose Smartlead marker is %s, and skips the step', async state => {
    mockCrmDb.getLeadById.mockResolvedValue(pushed(state) as any);
    const stats = await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats.sent).toBe(0);
    expect(stats.skipped).toBe(1);
    expect(mockDripSequenceDb.completeEnrollment).toHaveBeenCalledWith('enroll-1', 'completed_no_sends', 'completed', 'email', false, undefined, { step: 0, claimedAt: expect.any(String) }); // the only step, skipped, delivered nothing (ENG-3261: under this pass's claim)
  });

  it('does NOT email, and does not advance, when the lead could not be read (failing open would skip every per-lead check)', async () => {
    mockCrmDb.getLeadById.mockRejectedValue(new Error('throttled'));
    const stats = await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats.errors).toBe(1);
    expect(mockDripSequenceDb.advanceEnrollment).not.toHaveBeenCalled();
    expect(mockDripSequenceDb.completeEnrollment).not.toHaveBeenCalled();
  });

  it('emails the lead again once a list editor released the marker', async () => {
    mockCrmDb.getLeadById.mockResolvedValue(pushed('released') as any);
    const stats = await processDueEnrollments();
    expect(stats.sent).toBe(1);
  });

  it('also stops a pushed lead on a LATER email step of a longer sequence, but does not end the enrollment', async () => {
    mockDripSequenceDb.getSequence.mockResolvedValue({ ...sequenceWithStep, steps: [...sequenceWithStep.steps, { ...sequenceWithStep.steps[0], stepId: 'step-2', stepNumber: 2, delayDays: 3 }] } as any);
    mockCrmDb.getLeadById.mockResolvedValue(pushed() as any);
    await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(mockDripSequenceDb.advanceEnrollment).toHaveBeenCalledWith('enroll-1', 1, expect.any(String), 'email', false, undefined, { step: 0, claimedAt: expect.any(String) }); // ENG-3261: passed over, under this pass's claim
  });
});

// The same for a lead pushed to a customer's Lemlist campaign, where only a validly signed marker counts.
describe('dripSequenceWorker — leads pushed to Lemlist', () => {
  const CAMPAIGN = 'cam_abcd1234';
  const signed = (email: string, state: 'pushed' | 'released' = 'pushed') => buildLemlistMarker({ campaignId: CAMPAIGN, accountId: 'lemlist-u1', email, state });
  // What a list editor can write into `system` without the server secret, or by copying a real marker somewhere it was not written for.
  const forged = (email: string): Array<[string, Record<string, unknown>]> => [
    ['unsigned', { [`lemlist_${CAMPAIGN}`]: { state: 'pushed', accountId: 'lemlist-u1', email, pushedAt: '2026-12-09T00:00:00.000Z' } }],
    ['wrongly signed', { [`lemlist_${CAMPAIGN}`]: { ...signed(email), sig: 'a'.repeat(64) } }],
    ['copied from another contact', { [`lemlist_${CAMPAIGN}`]: signed('someone.else@acme.io') }],
    ['moved to another campaign', { lemlist_cam_zzzz9999: signed(email) }],
    ['edited from released to pushed', { [`lemlist_${CAMPAIGN}`]: { ...signed(email, 'released'), state: 'pushed' } }],
  ];
  const savedMarkerSecret = process.env.LEMLIST_MARKER_SECRET;
  beforeAll(() => { process.env.LEMLIST_MARKER_SECRET = 'own-sender-test-secret'; });
  afterAll(() => { if (savedMarkerSecret === undefined) delete process.env.LEMLIST_MARKER_SECRET; else process.env.LEMLIST_MARKER_SECRET = savedMarkerSecret; });

  beforeEach(() => {
    mockUserDb.getUserById.mockResolvedValue({ userId: 'user-1' } as any);
    senderConfigWith([{ id: 's1', email: 'hi@acme.com', fromName: 'Acme' }], 's1');
    mockSendAsSender.mockResolvedValue({ provider: 'resend', messageId: 'resend-1' });
    mockDripSequenceDb.advanceEnrollment.mockResolvedValue(undefined as any);
    mockDripSequenceDb.getSequence.mockResolvedValue(sequenceWithStep as any);
  });
  const withSystem = (system: Record<string, unknown>) => mockCrmDb.getLeadById.mockResolvedValue({ ...lead, system } as any);

  it('does not email a lead with a signed marker, and skips the step', async () => {
    withSystem({ [`lemlist_${CAMPAIGN}`]: signed(lead.email) });
    const stats = await processDueEnrollments();
    expect(mockSendAsSender).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ sent: 0, skipped: 1 });
    expect(mockDripSequenceDb.completeEnrollment).toHaveBeenCalledWith('enroll-1', 'completed_no_sends', 'completed', 'email', false, undefined, { step: 0, claimedAt: expect.any(String) }); // ENG-3261: under this pass's claim
  });

  it('emails a lead whose marker was released', async () => {
    withSystem({ [`lemlist_${CAMPAIGN}`]: signed(lead.email, 'released') });
    expect((await processDueEnrollments()).sent).toBe(1);
  });

  it.each(forged(lead.email))('emails a lead whose marker is %s: it suppresses nothing', async (_what, system) => {
    withSystem(system);
    expect((await processDueEnrollments()).sent).toBe(1);
    expect(mockSendAsSender).toHaveBeenCalledTimes(1);
  });
});
