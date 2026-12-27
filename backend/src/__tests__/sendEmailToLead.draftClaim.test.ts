/**
 * ENG-2984: send_email_to_lead claims the stored draft atomically (conditional REMOVE on the
 * existing draft value, draft kept until success) before the provider call, so two concurrent invocations for the same
 * lead produce at most one send; a failed send releases the claim, and a crash leaves the draft for a retry after the lease.
 *
 * The DB mock models DynamoDB's conditional semantics on one in-memory row: claim succeeds only
 * while the stored draft still equals the expected value. Real sendAsSender runs; only the
 * provider and the usage tracker's DynamoDB are mocked.
 */

const mockResendSendEmail = jest.fn();
jest.mock('../services/outreachStop', () => ({ stoppedRecipients: async () => [] })); // has its own tests
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../services/resendService', () => ({
  resendService: { sendEmail: (...args: any[]) => mockResendSendEmail(...args) },
}));

jest.mock('../services/emailProviderService', () => ({
  bootstrapEmailProviders: jest.fn(async () => undefined),
  getEmailProvider: jest.fn(() => ({ sendEmail: jest.fn() })),
  emailProviderErrorStatus: jest.requireActual('../services/emailProviderService').emailProviderErrorStatus,
}));

jest.mock('../services/senderUsageTrackerFactory', () => ({
  senderUsageTracker: {
    reserveSend: jest.fn(async () => undefined),
    releaseSend: jest.fn(async () => undefined),
    getUsage: jest.fn(),
  },
}));

jest.mock('../services/settingsService', () => ({
  settingsService: { getSetting: jest.fn(), setSetting: jest.fn() },
}));

jest.mock('../services/contactGuard', () => ({
  blockedRecipients: jest.fn(async () => []),
  recipientTrust: jest.fn(async (_u: any, ...r: any[]) => r.flat().filter((x: any) => typeof x === 'string' && x.includes('@')).map((a: string) => ({ address: a, trust: 'deliverable' }))),
  blockedMessage: (b: string[]) => `Not sent: ${b.join(', ')}`,
  contactCheckFailureMessage: () => 'Not sent: could not check',
}));

jest.mock('../services/crmAccessControl', () => ({
  canDestructiveCrmList: jest.fn(async () => true),
  CRM_EDITOR_REQUIRED_MESSAGE: 'Editor access required',
}));

jest.mock('../utils/leadContactStatus', () => ({
  isDoNotContact: jest.fn(() => false),
  getDoNotContactReason: jest.fn(() => null),
}));

const OWNER = 'user-1';
const DRAFT = { subject: 'Hello', htmlContent: '<p>hi</p>', createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:00:00Z' };

// One in-memory AW-Leads row.
const row: { emailDraft: any; claimedAt: number | null; claimToken: string | null; tokenSeq: number } = { emailDraft: null, claimedAt: null, claimToken: null, tokenSeq: 0 };
const LEASE_MS = 5 * 60 * 1000;

jest.mock('../services/db', () => ({
  crmDb: {
    getLeadListById: jest.fn(async () => ({ listId: 'list-1', userId: OWNER, name: 'Acme' })),
    getLeadById: jest.fn(async () => ({
      leadId: 'lead-1',
      email: 'lead@contractor.com',
      emailDraft: row.emailDraft ? { ...row.emailDraft } : undefined,
    })),
    updateLead: jest.fn(async (_l: string, _id: string, updates: any) => {
      if (updates.emailDraft === null) row.emailDraft = null;
    }),
    claimLeadEmailDraft: jest.fn(async (_l: string, _id: string, expected: any) => {
      if (!row.emailDraft || JSON.stringify(row.emailDraft) !== JSON.stringify(expected)) return null;
      if (row.claimedAt !== null && row.claimedAt >= Date.now() - LEASE_MS) return null;
      row.claimedAt = Date.now();
      row.claimToken = `tok-${++row.tokenSeq}`;
      return row.claimToken;
    }),
    completeLeadEmailDraftSend: jest.fn(async (_l: string, _id: string, token: string, sent: any) => {
      if (row.claimToken !== token || JSON.stringify(row.emailDraft) !== JSON.stringify(sent)) return false;
      row.emailDraft = null;
      row.claimedAt = null;
      row.claimToken = null;
      return true;
    }),
    releaseLeadEmailDraftClaim: jest.fn(async (_l: string, _id: string, token: string) => {
      if (row.claimToken !== token) return;
      row.claimedAt = null;
      row.claimToken = null;
    }),
  },
  userDb: { getUserById: jest.fn(async () => ({ userId: OWNER, emailDomains: [{ domain: 'acme.com' }] })) }, // ENG-3401: the sender's domain is the account's own
}));

import { agentModeService } from '../services/agentModeService';

const { settingsService } = require('../services/settingsService');
const { crmDb } = require('../services/db');

beforeEach(() => {
  jest.clearAllMocks();
  row.emailDraft = { ...DRAFT };
  row.claimedAt = null;
  row.claimToken = null;
  (settingsService.getSetting as jest.Mock).mockImplementation(async (name: string) => {
    if (name === `crm_sender_emails_${OWNER}`) {
      return {
        settingValue: JSON.stringify({
          senders: [{ id: 's1', email: 'sales@acme.com', fromName: 'Acme', senderType: 'resend' }],
          defaultSenderId: 's1',
        }),
      };
    }
    return null;
  });
});

const send = () => (agentModeService as any).sendEmailToLead('list-1', 'lead-1', OWNER);

describe('sendEmailToLead — atomic draft claim (ENG-2984)', () => {
  it('two concurrent invocations for the same lead produce exactly one provider send', async () => {
    mockResendSendEmail.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { id: 'email-1' };
    });

    const results = await Promise.all([send(), send()]);

    expect(mockResendSendEmail).toHaveBeenCalledTimes(1);
    expect(results.filter((r: any) => r.success)).toHaveLength(1);
    const loser = results.find((r: any) => !r.success);
    expect(loser.message).toBe('Email draft already sent or changed');
    expect(row.emailDraft).toBeNull();
  });

  it('ENG-3401: an address that opted out on another lead of ours is not emailed, nor is one that cannot be checked; the draft stays', async () => {
    const guard = require('../services/contactGuard');
    guard.blockedRecipients.mockResolvedValueOnce(['lead@contractor.com']);
    expect(await send()).toMatchObject({ success: false, reason: 'do_not_contact', code: 409 });
    expect(guard.blockedRecipients).toHaveBeenCalledWith([OWNER, OWNER], 'lead@contractor.com');
    guard.blockedRecipients.mockRejectedValueOnce(new Error('throttled'));
    expect(await send()).toMatchObject({ success: false, reason: 'do_not_contact_unverified', code: 503 });
    expect(mockResendSendEmail).not.toHaveBeenCalled();
    expect(row.emailDraft).toEqual(DRAFT);
    expect(row.claimedAt).toBeNull();
  });

  it('claims the draft before the provider is called', async () => {
    mockResendSendEmail.mockImplementation(async () => {
      expect(row.claimedAt).not.toBeNull();
      expect(row.emailDraft).toEqual(DRAFT);
      return { id: 'email-1' };
    });
    const result = await send();
    expect(result.success).toBe(true);
    expect(crmDb.claimLeadEmailDraft).toHaveBeenCalledWith('list-1', 'lead-1', expect.objectContaining({ subject: 'Hello' }));
  });

  it('keeps the draft and releases the claim when the provider send fails', async () => {
    mockResendSendEmail.mockRejectedValue(new Error('Resend API error: boom'));
    const result = await send();
    expect(result.success).toBe(false);
    expect(crmDb.releaseLeadEmailDraftClaim).toHaveBeenCalledTimes(1);
    expect(row.emailDraft).toEqual(DRAFT);
    expect(row.claimedAt).toBeNull();
  });

  it('a crash mid-send never deletes the draft; a retry after the claim lease expires sends it', async () => {
    // Simulate the process dying after the claim, before the provider returned: claim set, nothing released.
    row.claimedAt = Date.now();
    expect(row.emailDraft).toEqual(DRAFT);

    // Immediate retry is refused (claim still fresh) — no duplicate send.
    const early = await send();
    expect(early.success).toBe(false);
    expect(mockResendSendEmail).not.toHaveBeenCalled();
    expect(row.emailDraft).toEqual(DRAFT);

    // After the lease expires the draft is still there and a retry sends it once.
    row.claimedAt = Date.now() - LEASE_MS - 1;
    mockResendSendEmail.mockResolvedValue({ id: 'email-2' });
    const retry = await send();
    expect(retry.success).toBe(true);
    expect(mockResendSendEmail).toHaveBeenCalledTimes(1);
    expect(row.emailDraft).toBeNull();
    expect(row.claimedAt).toBeNull();
  });

  it('releases only with the ownership token its own claim returned (stale sender cannot drop a newer claim)', async () => {
    mockResendSendEmail.mockRejectedValueOnce(new Error('provider down'));
    await send();
    const token = await (crmDb.claimLeadEmailDraft as jest.Mock).mock.results[0].value;
    expect(token).toMatch(/^tok-/);
    expect(crmDb.releaseLeadEmailDraftClaim).toHaveBeenCalledWith('list-1', 'lead-1', token);
    // A replacement sender's claim survives a release carrying a different (expired) token.
    row.claimedAt = Date.now();
    row.claimToken = 'tok-replacement';
    await (crmDb.releaseLeadEmailDraftClaim as jest.Mock)('list-1', 'lead-1', token);
    expect(row.claimToken).toBe('tok-replacement');
  });

  it('a single non-concurrent send behaves as before: one send, success, draft cleared', async () => {
    mockResendSendEmail.mockResolvedValue({ id: 'email-1' });
    const result = await send();
    expect(result).toEqual(expect.objectContaining({ success: true, emailId: 'email-1', to: 'lead@contractor.com', subject: 'Hello' }));
    expect(mockResendSendEmail).toHaveBeenCalledTimes(1);
    expect(crmDb.completeLeadEmailDraftSend).toHaveBeenCalledWith('list-1', 'lead-1', expect.stringMatching(/^tok-/), expect.objectContaining({ subject: 'Hello' }));
    expect(row.emailDraft).toBeNull();
    expect(row.claimedAt).toBeNull();
  });

  it('does not delete a draft that was replaced while the send was in flight', async () => {
    const replacement = { ...DRAFT, subject: 'Replacement' };
    mockResendSendEmail.mockImplementation(async () => {
      row.emailDraft = { ...replacement };
      return { id: 'email-1' };
    });
    const result = await send();
    expect(result.success).toBe(true);
    expect(row.emailDraft).toEqual(replacement);
  });

  it('releases its own claim when the draft was replaced mid-send, so the replacement is sendable at once', async () => {
    const replacement = { ...DRAFT, subject: 'Replacement' };
    mockResendSendEmail.mockImplementationOnce(async () => {
      row.emailDraft = { ...replacement };
      return { id: 'email-1' };
    }).mockImplementationOnce(async () => ({ id: 'email-2' }));
    await send();
    expect(row.claimToken).toBeNull();
    const second = await send();
    expect(second.success).toBe(true);
    expect(mockResendSendEmail).toHaveBeenCalledTimes(2);
    expect(row.emailDraft).toBeNull();
  });

  it('a sender whose lease was taken over does not clear the draft or the new claim', async () => {
    mockResendSendEmail.mockImplementation(async () => {
      row.claimToken = 'tok-replacement';
      return { id: 'email-1' };
    });
    await send();
    expect(row.emailDraft).toEqual(DRAFT);
    expect(row.claimToken).toBe('tok-replacement');
  });
});

it('ENG-3401: a paused account sends nothing and keeps the draft, unclaimed, for later', async () => {
  const { outreachPauseRefusal } = jest.requireMock('../services/outreachPause');
  row.emailDraft = { ...DRAFT }; row.claimedAt = null; row.claimToken = null;
  mockResendSendEmail.mockClear();
  outreachPauseRefusal.mockResolvedValueOnce({ status: 423, code: 'outreach_paused', message: 'Outreach is paused for this account.' });
  const { sendEmailToLead } = await import('../emma/impl/leads');
  expect(await sendEmailToLead('list-1', 'lead-1', OWNER)).toEqual(expect.objectContaining({ success: false, blocked: true, reason: 'outreach_paused', error: 'Outreach is paused for this account.' }));
  expect(mockResendSendEmail).not.toHaveBeenCalled();
  expect(row.emailDraft).toEqual(DRAFT);
  expect(row.claimToken).toBeNull();
});
