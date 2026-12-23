/** ENG-3401 AR: Resend's email.received webhook answers first, then classifies the reply and stores the class on the event. */
import request from 'supertest';
import express from 'express';
import webhookRouter from '../routes/webhooks';
import { emailEventsDb } from '../services/emailEventsDb';
import { resendService } from '../services/resendService';

jest.mock('../services/db', () => ({
  crmDb: { getLeadListsByUserId: jest.fn(), getLeadByEmail: jest.fn(), updateLead: jest.fn() },
  userDb: { getUsersByEmailDomain: jest.fn() },
  tempEmailDb: { save: jest.fn() },
}));
jest.mock('../services/webhookService', () => ({
  webhookService: {
    initialize: jest.fn(),
    verifyWebhook: jest.fn(),
    extractEmailDomain: jest.fn().mockReturnValue('updates.example.com'),
    generateEventId: jest.fn().mockReturnValue('evt_received_001'),
  },
}));
jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: {
    getEventById: jest.fn().mockResolvedValue(null),
    addEmailEvent: jest.fn().mockResolvedValue({ eventId: 'evt_received_001' }),
    setReplyClass: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: { notifyForEmailEvent: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../services/emmaEmailService', () => ({ emmaEmailService: { isEmmaRelatedEvent: jest.fn().mockReturnValue(false), isEmmaEmail: jest.fn().mockReturnValue(false) } }));
jest.mock('../services/resendService', () => ({ resendService: { getReceivedEmailForClassify: jest.fn(), getReceivedEmailContent: jest.fn() } }));

const app = express();
app.use(express.json());
app.use('/api/webhooks', webhookRouter);
const { webhookService } = require('../services/webhookService');
const { emmaEmailService } = require('../services/emmaEmailService');

const received = (subject = 'Re: Quick question') => ({ type: 'email.received', created_at: '2026-12-20T10:00:00Z', data: { email_id: 'em_1', from: 'Ana <ana@acme.com>', to: ['sales@updates.example.com'], subject } });
const flush = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  (emmaEmailService.isEmmaRelatedEvent as jest.Mock).mockReturnValue(false);
});

it('answers 200 without waiting for the read, then stores the class (an automatic reply)', async () => {
  let release: (v: any) => void = () => {};
  (resendService.getReceivedEmailForClassify as jest.Mock).mockImplementation(() => new Promise((r) => { release = r; }));
  webhookService.verifyWebhook.mockReturnValue(received());
  const res = await request(app).post('/api/webhooks/resend').send({});
  expect(res.status).toBe(200); // answered while the read is still pending
  expect(emailEventsDb.setReplyClass).not.toHaveBeenCalled();
  release({ text: 'Away until Monday.', headers: { 'auto-submitted': 'auto-replied' } });
  await flush();
  expect(emailEventsDb.setReplyClass).toHaveBeenCalledWith('evt_received_001', expect.objectContaining({ cls: 'auto_reply', signals: ['auto_submitted'] }), undefined);
  // One API call per inbound email: the classifier's paced read, never the content read (which adds an attachments call).
  expect(resendService.getReceivedEmailForClassify).toHaveBeenCalledTimes(1);
  expect(resendService.getReceivedEmailContent).not.toHaveBeenCalled();
});

it('a read that fails leaves the event without a class, so it counts as a reply; the webhook still answers 200', async () => {
  (resendService.getReceivedEmailForClassify as jest.Mock).mockRejectedValue(new Error('timeout'));
  webhookService.verifyWebhook.mockReturnValue(received());
  expect((await request(app).post('/api/webhooks/resend').send({})).status).toBe(200);
  await flush();
  expect(emailEventsDb.setReplyClass).not.toHaveBeenCalled();
});

it('an Emma-related email is not stored, so it is not classified either', async () => {
  (emmaEmailService.isEmmaRelatedEvent as jest.Mock).mockReturnValue(true);
  webhookService.verifyWebhook.mockReturnValue(received());
  await request(app).post('/api/webhooks/resend').send({});
  await flush();
  expect(resendService.getReceivedEmailForClassify).not.toHaveBeenCalled();
  expect(emailEventsDb.setReplyClass).not.toHaveBeenCalled();
});

it('a duplicate delivery is not classified again', async () => {
  (emailEventsDb.getEventById as jest.Mock).mockResolvedValueOnce({ eventId: 'evt_received_001', eventType: 'email.received' });
  webhookService.verifyWebhook.mockReturnValue(received());
  await request(app).post('/api/webhooks/resend').send({});
  await flush();
  expect(resendService.getReceivedEmailForClassify).not.toHaveBeenCalled();
});

// Opslane run 3279 P2: a delivery report is stored with what the connected-mailbox bounce reader makes of it (the real reader, not a stub).
it.each([
  ['a dead address (5.1.1)', '5.1.1', '550 5.1.1 <ana@acme.com>: Recipient address rejected: User unknown', 'hard'],
  ['a full mailbox (4.2.2)', '4.2.2', '452 4.2.2 Mailbox full', 'soft'],
  ['a policy refusal (5.7.1)', '5.7.1', '550 5.7.1 Message rejected as spam', 'policy'],
])('a delivery report, %s, is stored with its kind and recipient', async (_n, status, diag, kind) => {
  (resendService.getReceivedEmailForClassify as jest.Mock).mockResolvedValue({
    text: `This is the mail system at host mx.acme.com.\n\nReporting-MTA: dns; mx.acme.com\n\nFinal-Recipient: rfc822; ana@acme.com\nAction: failed\nStatus: ${status}\nDiagnostic-Code: smtp; ${diag}\n`,
    headers: { 'content-type': 'multipart/report; report-type=delivery-status' },
  });
  webhookService.verifyWebhook.mockReturnValue({ ...received('Undelivered Mail Returned to Sender'), data: { ...received().data, from: 'Ana <ana@acme.com>', subject: 'Undelivered Mail Returned to Sender' } });
  const res = await request(app).post('/api/webhooks/resend').send({});
  expect(res.status).toBe(200);
  await flush(); await flush();
  expect(emailEventsDb.setReplyClass).toHaveBeenCalledWith('evt_received_001', expect.objectContaining({ cls: 'bounce' }), { kind, recipients: ['ana@acme.com'] });
});
