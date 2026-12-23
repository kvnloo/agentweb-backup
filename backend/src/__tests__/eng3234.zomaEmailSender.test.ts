/**
 * ENG-3234: every email a Zoma user receives names Zoma as the sender; other emails are unchanged.
 */
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));

import { resendService } from '../services/resendService';
import { emailService } from '../services/emailService';

const send = resendService.sendEmail as jest.Mock;

beforeEach(() => {
  send.mockReset();
  send.mockResolvedValue({ id: 'msg_1' });
});

describe('ENG-3234 Zoma email sender', () => {
  it('a Zoma email is sent from "Zoma", with the usual address and reply-to', async () => {
    await emailService.sendZomaEmail('a@b.co', 'Your Zoma report', 't', '<p>h</p>', { 'List-Unsubscribe': '<x>' });
    const msg = send.mock.calls[0][0];
    expect(msg.from).toBe('Zoma <hi@updates.agentweb.pro>');
    expect(msg.replyTo).toBe('support@agentweb.pro');
    expect(msg.headers).toEqual({ 'List-Unsubscribe': '<x>' });
  });

  it('a Zoma email sender never says AgentWeb or Emma', async () => {
    await emailService.sendZomaEmail('a@b.co', 's', 't', 'h');
    const displayName = String(send.mock.calls[0][0].from).split('<')[0];
    expect(displayName).not.toMatch(/agentweb|emma/i);
  });

  it('every other email still comes from AgentWeb', async () => {
    await emailService.sendEmail('a@b.co', 's', 't', 'h');
    expect(send.mock.calls[0][0].from).toBe('AgentWeb <hi@updates.agentweb.pro>');
  });
});
