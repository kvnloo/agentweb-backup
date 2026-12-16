const mockList = jest.fn();
const mockGet = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    auth: { OAuth2: jest.fn().mockImplementation(() => ({ setCredentials: jest.fn() })) },
    gmail: jest.fn(() => ({ users: { messages: { list: (...a: any[]) => mockList(...a), get: (...a: any[]) => mockGet(...a) } } })),
  },
}));
jest.mock('../../config/integrations', () => ({ getGmailConfig: jest.fn().mockResolvedValue({ clientId: 'c', clientSecret: 's' }), getOutlookConfig: jest.fn() }));
jest.mock('../connectedAccountsDb', () => ({
  getAccountById: jest.fn().mockResolvedValue({ config: { email: 'me@gmail.com', access_token: 't', token_expires_at: Date.now() + 3_600_000, granted_scopes: ['gmail.readonly'] } }),
  updateAccountTokens: jest.fn(),
  getAccountsWithOwnerIncludingOrgShared: jest.fn(),
}));

import { gmailService } from '../gmailService';

const b64 = (s: string) => Buffer.from(s).toString('base64url');
beforeEach(() => {
  mockList.mockReset();
  mockGet.mockReset();
});

describe('gmailService.findDeliveryFailures', () => {
  it('searches mailer-daemon and postmaster mail since the time, outside Sent and Drafts, and reads each notice in full', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 'n1' }] } });
    mockGet.mockResolvedValue({ data: { id: 'n1', labelIds: ['INBOX'], payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'mailer-daemon@googlemail.com' }, { name: 'Subject', value: 'Delivery Status Notification (Failure)' }], body: { data: b64('failed') } } } });
    const out = await gmailService.findDeliveryFailures('u1', 'me@gmail.com', { after: new Date('2026-12-17T00:00:00Z'), max: 500 });
    const q = mockList.mock.calls[0][0];
    expect(q.q).toBe(`(from:mailer-daemon OR from:postmaster) after:${Math.floor(Date.parse('2026-12-17T00:00:00Z') / 1000)} -in:sent -in:drafts`);
    expect(q.maxResults).toBe(100); // capped
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'n1', from: 'mailer-daemon@googlemail.com' });
  });
});

describe('gmailService.getSentRecipients', () => {
  it('finds the sent message by its Message-ID and returns its subject and every recipient, lowercased and de-duplicated', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    mockGet.mockResolvedValue({ data: { id: 's1', payload: { headers: [{ name: 'To', value: 'Pat <Pat@Contractor.com>, lee@x.com' }, { name: 'Cc', value: 'pat@contractor.com' }, { name: 'Subject', value: 'Hello' }] } } });
    const r = await gmailService.getSentRecipients('u1', 'me@gmail.com', '<out-1@mail.gmail.com>');
    expect(mockList.mock.calls[0][0].q).toBe('rfc822msgid:out-1@mail.gmail.com in:sent');
    expect(r).toEqual({ recipients: ['pat@contractor.com', 'lee@x.com'], subject: 'Hello' });
  });

  it('returns null when the Sent folder has no such message', async () => {
    mockList.mockResolvedValue({ data: {} });
    expect(await gmailService.getSentRecipients('u1', 'me@gmail.com', '<nope@x>')).toBeNull();
  });

  it.each(['', 'a b@x', 'from:evil@x.com', 'x'.repeat(301), 'a"b@x', 'a(b)@x'])('never puts %j into a search', async (id) => {
    expect(await gmailService.getSentRecipients('u1', 'me@gmail.com', id)).toBeNull();
    expect(mockList).not.toHaveBeenCalled();
  });
});
