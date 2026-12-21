/**
 * HubSpot activity sync hook in sendAsSender: an outreach send that went out is reported once, after the fact, with only its lead recipients;
 * a send that failed (even after its daily-limit slot was reserved) and a send that is not outreach are never reported; the hook cannot break a send.
 */
const mockNotify = jest.fn();
jest.mock('../services/hubspotActivitySync', () => ({ notifyHubSpotActivity: (...a: any[]) => mockNotify(...a) }));
jest.mock('../services/sentMessageShadow', () => ({ recordSuccessfulSend: jest.fn() }));
/**
 * Tests for sendAsSender — routes a CRM sender's send through its real provider
 * (Resend / Gmail / Outlook), bridging ResendSendParams and IEmailService's
 * SendEmailParams.
 */

const mockResendSendEmail = jest.fn();
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../services/resendService', () => ({
  resendService: {
    sendEmail: (...args: any[]) => mockResendSendEmail(...args),
  },
}));

const mockGetEmailProvider = jest.fn();
const mockBootstrapEmailProviders = jest.fn();
jest.mock('../services/emailProviderService', () => ({
  getEmailProvider: (...args: any[]) => mockGetEmailProvider(...args),
  bootstrapEmailProviders: (...args: any[]) => mockBootstrapEmailProviders(...args),
}));

// ENG-3401: a Resend sender must be on a domain registered to the account.
jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn(async () => ({ userId: 'u1', emailDomains: [{ domain: 'acme.com' }] })) },
  orgDb: { getOrgMembers: jest.fn(async () => []) },
}));

const mockReserveSend = jest.fn();
const mockReleaseSend = jest.fn();
jest.mock('../services/senderUsageTrackerFactory', () => ({
  senderUsageTracker: {
    reserveSend: (...args: any[]) => mockReserveSend(...args),
    releaseSend: (...args: any[]) => mockReleaseSend(...args),
    getUsage: jest.fn(),
  },
}));

// ENG-3401: a mailbox (Gmail/Outlook) send reads its limit fresh from the owner's sender settings. These suites hand in the
// entries below with their limits set on the handed copy, so the stored entries carry no limit and the handed limit governs
// (it is the floor). The fresh-settings rules have their own suite: sendAsSender.mailboxLimit.test.ts.
jest.mock('../services/settingsService', () => ({
  settingsService: {
    getSettingConsistent: jest.fn(async () => ({ settingValue: JSON.stringify({ senders: [
      { id: 's2', email: 'me@gmail.com', senderType: 'gmail', connectedAccountId: 'gm-acct-1' },
      { id: 's3', email: 'hunter.alsaeed@baldwin.com', senderType: 'outlook', connectedAccountId: 'ol-acct-1' },
    ] }) })),
  },
}));

import { sendAsSender } from '../services/sendAsSender';
import type { CrmSender } from '../services/crmSenderTypes';

const resendSender: CrmSender = { id: 's1', email: 'hi@acme.com', fromName: 'Acme', senderProvider: 'resend' };
const gmailSender: CrmSender = { id: 's2', email: 'me@gmail.com', fromName: 'Me', senderProvider: 'gmail', connectedAccountId: 'gm-acct-1' };
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  jest.clearAllMocks();
  mockBootstrapEmailProviders.mockResolvedValue(undefined);
  mockReserveSend.mockResolvedValue('2026-05-04');
});

describe('sendAsSender reports outreach to the HubSpot activity sync', () => {
  it('a sequence step (outreach, activity key): reported once with the lead, the step key and the content', async () => {
    mockGetEmailProvider.mockReturnValue({ sendEmail: jest.fn().mockResolvedValue({ messageId: 'gm-1', threadId: 't1' }) });
    await sendAsSender('u1', gmailSender, { to: 'lead@clinic.com', cc: 'boss@acme.com', subject: 'Hi', html: '<p>Hello</p>', outreach: true, activityKey: 'drip:e1:2' });
    await flush();
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sent', userId: 'u1', addresses: 'lead@clinic.com', dedupeKey: 'drip:e1:2', subject: 'Hi', html: '<p>Hello</p>', mailbox: 'me@gmail.com' }));
  });

  it('Emma\'s send to named leads: only those leads, keyed by the provider message id', async () => {
    mockResendSendEmail.mockResolvedValue({ id: 'resend-9' });
    await sendAsSender('u1', resendSender, { to: ['lead@clinic.com', 'friend@x.com'], subject: 'Hi', text: 'hey', outreach: { leads: ['lead@clinic.com'] } });
    await flush();
    expect(mockNotify).toHaveBeenCalledWith(expect.objectContaining({ addresses: ['lead@clinic.com'], dedupeKey: 'msg:resend:resend-9', text: 'hey' }));
  });

  it('not outreach: never reported', async () => {
    mockResendSendEmail.mockResolvedValue({ id: 'resend-1' });
    await sendAsSender('u1', resendSender, { to: 'lead@clinic.com', subject: 'Hi', html: '<p>x</p>' });
    await flush();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('a send that failed after its slot was reserved: never reported', async () => {
    mockGetEmailProvider.mockReturnValue({ sendEmail: jest.fn().mockRejectedValue(new Error('token revoked')) });
    await expect(sendAsSender('u1', gmailSender, { to: 'lead@clinic.com', subject: 'Hi', html: '<p>x</p>', outreach: true })).rejects.toThrow('token revoked');
    await flush();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('a hook that throws does not change the send\'s result', async () => {
    mockNotify.mockImplementation(() => { throw new Error('boom'); });
    mockResendSendEmail.mockResolvedValue({ id: 'resend-2' });
    await expect(sendAsSender('u1', resendSender, { to: 'lead@clinic.com', subject: 'Hi', html: '<p>x</p>', outreach: true })).resolves.toEqual({ provider: 'resend', messageId: 'resend-2' });
    await flush();
  });
});
