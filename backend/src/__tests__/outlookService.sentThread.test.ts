/** ENG-3401: Outlook sends are findable again, and their conversation is read in full or not at all. */
jest.mock('axios');
jest.mock('../services/connectedAccountsDb', () => ({ getAccountById: jest.fn(), updateAccountTokens: jest.fn() }));
jest.mock('../config/integrations', () => ({
  getOutlookConfig: jest.fn().mockResolvedValue({ sendMailUrl: 'https://graph.microsoft.com/v1.0/me/sendMail' }),
}));

import axios from 'axios';
import { getAccountById } from '../services/connectedAccountsDb';
import { OutlookService, OutlookNotConnectedError, OutlookTokenRevokedError } from '../services/outlookService';
import { evaluateSentThread } from '../services/dripNativeMailCheck';

const http = axios as jest.Mocked<typeof axios>;
const ME = 'owner@corp.com';
const LEAD = 'lead@contractor.com';
const service = new OutlookService();
const ref = { messageId: 'outlook-synthetic', correlationId: 'corr-1' };
const row = (id: string, from: string, over = {}) => ({
  id, subject: 'Hi', isDraft: false, from: { emailAddress: { address: from } }, body: { content: 'Yes please' },
  receivedDateTime: id === 'out' ? '2026-12-01T00:00:00Z' : '2026-12-02T00:00:00Z', internetMessageId: `<${id}@x>`, ...over,
});
const found = { data: { value: [{ id: 'out', conversationId: "c'1" }] } };

beforeEach(() => {
  jest.resetAllMocks();
  jest.requireMock('../config/integrations').getOutlookConfig.mockResolvedValue({ sendMailUrl: 'https://graph.microsoft.com/v1.0/me/sendMail' });
  (getAccountById as jest.Mock).mockImplementation(async (id, user) => (id === ME && user === 'u1'
    ? { config: { access_token: 't', token_expires_at: Date.now() + 3_600_000, granted_scopes: ['Mail.Send'] } } : null));
});

it('stamps the correlation id on the sent item only when asked', async () => {
  http.post.mockResolvedValue({ data: {} });
  await service.sendEmail('u1', ME, { to: LEAD, subject: 's', body: 'b', correlationId: 'corr-1' });
  await service.sendEmail('u1', ME, { to: LEAD, subject: 's', body: 'b' });
  const [first, second] = http.post.mock.calls.map((c: any) => c[1].message.singleValueExtendedProperties);
  expect(first).toEqual([{ id: expect.stringContaining('AgentWebSendId'), value: 'corr-1' }]);
  expect(second).toBeUndefined();
});

it('looks up the exact sent item, then reads every page of its conversation', async () => {
  http.get
    .mockResolvedValueOnce(found)
    .mockResolvedValueOnce({ data: { value: [row('out', 'alias@corp.com')], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' } })
    .mockResolvedValueOnce({ data: { value: [row('in', LEAD), row('mine', 'ALIAS@corp.com'), row('draft', LEAD, { isDraft: true })] } });

  const thread = await service.getSentThread('u1', ME, ref);

  const urls = http.get.mock.calls.map(([u]) => decodeURIComponent(u as string));
  expect(urls[0]).toContain("ep/value eq 'corr-1'");
  expect(urls[1]).toContain("conversationId eq 'c''1'");
  expect(thread.map((m) => [m.id, m.isCorrelatedSend, m.fromMailbox])).toEqual([
    ['out', true, true], ['in', false, false], ['mine', false, true], ['draft', false, true],
  ]);
  expect(evaluateSentThread(thread, LEAD)).toEqual({ replied: true, bounce: null });
});

it('exposes auto-reply headers to the classifier', async () => {
  http.get.mockResolvedValueOnce(found).mockResolvedValueOnce({
    data: { value: [row('out', ME), row('in', LEAD, { internetMessageHeaders: [{ name: 'Auto-Submitted', value: 'auto-replied' }] })] },
  });
  expect(evaluateSentThread(await service.getSentThread('u1', ME, ref), LEAD).replied).toBe(false);
});

it.each<[string, () => void, any]>([
  ['the sent item is missing', () => http.get.mockResolvedValue({ data: { value: [] } }), 'sent item not found'],
  ['access is revoked', () => http.get.mockRejectedValue({ response: { status: 401 } }), OutlookTokenRevokedError],
  ['a page link leaves Graph', () => http.get.mockResolvedValue({ data: { value: [{ id: 'out', conversationId: 'c' }], '@odata.nextLink': 'https://evil.example/x' } }), 'read in full'],
  ['the list never ends', () => http.get.mockResolvedValue({ data: { value: [], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' } }), 'read in full'],
])('throws when %s', async (_n, arrange, expected) => {
  arrange();
  await expect(service.getSentThread('u1', ME, ref)).rejects.toThrow(expected);
});

it("cannot read another tenant's mailbox", async () => {
  await expect(service.getSentThread('someone-else', ME, ref)).rejects.toThrow(OutlookNotConnectedError);
  expect(http.get).not.toHaveBeenCalled();
});

it('finds earlier sends by recipient and time', async () => {
  http.get.mockResolvedValue({ data: { value: [
    { id: 'a', conversationId: 'c1', toRecipients: [{ emailAddress: { address: 'Lead@Contractor.com' } }] },
    { id: 'b', conversationId: 'c2', toRecipients: [{ emailAddress: { address: 'other@x.com' } }] },
  ] } });
  const from = new Date('2026-12-01T00:00:00Z'), until = new Date('2026-12-01T00:06:00Z');
  expect(await service.findSentMessages('u1', ME, { to: LEAD, from, until })).toEqual([{ messageId: 'a', threadId: 'c1' }]);
});
