/**
 * ENG-2981 acceptance: Gmail permanent 5.x DSNs auto-DNC leads across the
 * owner's lists and record email.bounced; Delay DSNs and the sender's own
 * address are ignored.
 */
jest.mock('../services/db', () => ({
  userDb: { getAllUsers: jest.fn(), getUsersByEmailDomain: jest.fn() },
  crmDb: { getLeadListsForUser: jest.fn(), getLeadByEmail: jest.fn(), getAllLeadsByListId: jest.fn().mockResolvedValue([]), updateLead: jest.fn() },
}));
jest.mock('../services/connectedAccountsDb', () => ({ updateAccountConfig: jest.fn() }));
jest.mock('../services/gmailService', () => ({ gmailService: { listRawMessages: jest.fn(), hasMessages: jest.fn() } }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { addEmailEvent: jest.fn() } }));

import { runGmailBounceMonitor, parseHardBounces, originalMessageId, originalSubject, FIRST_RUN_LOOKBACK_MS } from '../cron/gmailBounceMonitorCron';
import { userDb, crmDb } from '../services/db';
import { updateAccountConfig } from '../services/connectedAccountsDb';
import { gmailService } from '../services/gmailService';
import { emailEventsDb } from '../services/emailEventsDb';

const SENDER = 'sondra@nuerraa.com';

const hardDsn = (rcpt: string, status = '5.1.1', action = 'failed') =>
  [
    'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
    'Subject: Delivery Status Notification (Failure)',
    `X-Failed-Recipients: ${rcpt}`,
    'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
    '',
    '--b',
    'Content-Type: message/delivery-status',
    '',
    'Reporting-MTA: dns; googlemail.com',
    '',
    `Final-Recipient: rfc822; ${rcpt}`,
    `Action: ${action}`,
    `Status: ${status}`,
    '--b--',
  ].join('\r\n');

describe('parseHardBounces', () => {
  it('returns permanent 5.x failed recipients', () => {
    expect(parseHardBounces(hardDsn('Gone@Example.com'), SENDER)).toEqual([{ recipient: 'gone@example.com', status: '5.1.1' }]);
  });
  it('ignores Delay DSNs (Action: delayed / 4.x)', () => {
    expect(parseHardBounces(hardDsn('slow@example.com', '4.4.7', 'delayed'), SENDER)).toEqual([]);
  });
  it('ignores the sender own address', () => {
    expect(parseHardBounces(hardDsn(SENDER), SENDER)).toEqual([]);
  });
  it('ignores mail not from mailer-daemon/postmaster', () => {
    expect(parseHardBounces(hardDsn('x@example.com').replace(/^From: .*$/m, 'From: friend@example.com'), SENDER)).toEqual([]);
  });
  it('handles multiple recipient blocks, mixing hard and delayed', () => {
    const raw = hardDsn('a@example.com') + '\r\n\r\nFinal-Recipient: rfc822; b@example.com\r\nAction: delayed\r\nStatus: 4.2.2\r\n';
    expect(parseHardBounces(raw, SENDER).map(b => b.recipient)).toEqual(['a@example.com']);
  });
  it('falls back to X-Failed-Recipients only without a delivery-status block', () => {
    const raw = 'From: postmaster@example.org\r\nX-Failed-Recipients: c@example.com\r\n\r\n550 user unknown';
    expect(parseHardBounces(raw, SENDER)).toEqual([{ recipient: 'c@example.com', status: '5.0.0' }]);
    expect(parseHardBounces(raw.replace('550 user unknown', 'Status: 4.4.1 retrying'), SENDER)).toEqual([]);
  });
  it('ignores 5xx numbers in the quoted original and treats a 451 reply as transient', () => {
    const raw = 'From: mailer-daemon@example.org\r\nX-Failed-Recipients: c@example.com\r\n\r\n451 Temporary failure\r\n\r\nSubject: Order 550\r\nMessage-ID: <x@y>';
    expect(parseHardBounces(raw, 'me@example.com')).toEqual([]);
    const quotedOnly = 'From: mailer-daemon@example.org\r\nX-Failed-Recipients: c@example.com\r\n\r\nDelivery problem\r\n\r\nSubject: Order 550\r\n';
    expect(parseHardBounces(quotedOnly, 'me@example.com')).toEqual([]);
  });

  it('ignores a 4.x.y version number in the quoted original subject (Opslane P1)', () => {
    const raw = 'From: mailer-daemon@googlemail.com\r\nX-Failed-Recipients: lead-1@example.com\r\n\r\n550 5.1.1 The email account that you tried to reach does not exist.\r\n\r\nSubject: Upgrade notes 4.2.1\r\n';
    expect(parseHardBounces(raw, 'me@example.com')).toEqual([{ recipient: 'lead-1@example.com', status: '5.0.0' }]);
  });

  it('does not treat X-Failed-Recipients as permanent without a visible 5xx/5.x.x status', () => {
    const raw = 'From: mailer-daemon@example.org\r\nX-Failed-Recipients: c@example.com\r\nContent-Transfer-Encoding: base64\r\n\r\nRGVsYXllZDogNC40LjEgcmV0cnlpbmc=';
    expect(parseHardBounces(raw, SENDER)).toEqual([]);
  });
  it('prefers Original-Recipient over a forwarded Final-Recipient', () => {
    const raw = hardDsn('fwd@forwarder.example').replace(
      /Final-Recipient:/,
      'Original-Recipient: rfc822; lead@example.com\r\nFinal-Recipient:',
    );
    expect(parseHardBounces(raw, 'me@agentweb.pro').map((b) => b.recipient)).toEqual(['lead@example.com']);
  });
  it('unfolds RFC 3464 continuation lines in recipient blocks', () => {
    const raw = hardDsn('x@example.com').replace(
      /Final-Recipient: rfc822; x@example.com\r\nAction: failed\r\nStatus: 5.1.1/,
      'Final-Recipient: rfc822;\r\n folded@example.com\r\nAction:\r\n\tfailed\r\nStatus:\r\n 5.1.1',
    );
    expect(parseHardBounces(raw, SENDER)).toEqual([{ recipient: 'folded@example.com', status: '5.1.1' }]);
  });
});

describe('originalMessageId', () => {
  it('returns the embedded original Message-ID, not the DSN own one', () => {
    const raw = 'From: mailer-daemon@googlemail.com\r\nMessage-ID: <dsn@google>\r\n\r\n--b\r\nContent-Type: text/rfc822-headers\r\n\r\nMessage-ID:\r\n <orig@nuerraa.com>\r\n';
    expect(originalMessageId(raw)).toBe('<orig@nuerraa.com>');
    expect(originalMessageId(hardDsn('a@example.com'))).toBeNull();
  });
});

describe('embedded original headers in a base64 message/rfc822 part (Opslane 2882 P2 re-check)', () => {
  it('decodes the transfer-encoded part before reading Subject and Message-ID', () => {
    const inner = Buffer.from('Message-ID: <sent-1@mail.gmail.com>\r\nSubject: Campaign A\r\nTo: x@example.com\r\n\r\nhello').toString('base64');
    const raw = [
      'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      'Message-ID: <dsn-1@mx.google.com>',
      'Subject: Delivery Status Notification (Failure)',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b1"',
      '',
      '--b1',
      'Content-Type: message/delivery-status',
      '',
      'Final-Recipient: rfc822; x@example.com',
      'Action: failed',
      'Status: 5.1.1',
      '',
      '--b1',
      'Content-Type: message/rfc822',
      'Content-Transfer-Encoding: base64',
      '',
      inner,
      '--b1--',
    ].join('\r\n');
    expect(originalMessageId(raw)).toBe('<sent-1@mail.gmail.com>');
    expect(originalSubject(raw)).toBe('Campaign A');
  });
});

describe('originalSubject (Opslane 2882 P2)', () => {
  it('returns the quoted original Subject, not the DSN own subject', () => {
    const raw = 'From: mailer-daemon@googlemail.com\r\nSubject: Delivery Status Notification (Failure)\r\n\r\n--b\r\nContent-Type: text/rfc822-headers\r\n\r\nMessage-ID: <orig@x>\r\nSubject: Campaign A\r\n';
    expect(originalSubject(raw)).toBe('Campaign A');
    expect(originalSubject(hardDsn('a@example.com'))).toBe('');
  });
});

describe('runGmailBounceMonitor', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (gmailService.hasMessages as jest.Mock).mockResolvedValue(true);
    (userDb.getUsersByEmailDomain as jest.Mock).mockResolvedValue([]);
    (crmDb.getAllLeadsByListId as jest.Mock).mockResolvedValue([]);
  });

  it('flags the bounced lead in a teammate list on the same tenant domain (Opslane 2882 P1)', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (userDb.getUsersByEmailDomain as jest.Mock).mockResolvedValue([{ userId: 'u1' }, { userId: 'u2' }]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([
      { id: 'mt', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('gone@example.com') },
    ]);
    (crmDb.getLeadListsForUser as jest.Mock).mockImplementation(async (id: string) =>
      id === 'u2' ? [{ listId: 'LB' }] : [],
    );
    (crmDb.getLeadByEmail as jest.Mock).mockImplementation(async (listId: string) =>
      listId === 'LB' ? { leadId: 'leadB' } : null,
    );
    const s = await runGmailBounceMonitor();
    expect(userDb.getUsersByEmailDomain).toHaveBeenCalledWith('nuerraa.com');
    expect(crmDb.updateLead).toHaveBeenCalledWith('LB', 'leadB', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced' }));
    expect(s.leadsFlagged).toBe(1);
  });
  it('flags a lead held in an org member list returned by the org-aware lookup (Opslane 2882 P1 #1)', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([
      { id: 'mo', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('gone@example.com') },
    ]);
    (crmDb.getLeadListsForUser as jest.Mock).mockImplementation(async (id: string) =>
      id === 'u1' ? [{ listId: 'LOWN' }, { listId: 'LORG' }] : [],
    );
    (crmDb.getLeadByEmail as jest.Mock).mockImplementation(async (listId: string) =>
      listId === 'LORG' ? { leadId: 'leadO' } : null,
    );
    const s = await runGmailBounceMonitor();
    expect(crmDb.getLeadListsForUser).toHaveBeenCalledWith('u1');
    expect(crmDb.updateLead).toHaveBeenCalledWith('LORG', 'leadO', expect.objectContaining({ contactStatus: 'do-not-contact' }));
    expect(s.leadsFlagged).toBe(1);
  });
  it('flags a lead stored with a mixed-case address the lowercased email GSI misses', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([
      { id: 'mc', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('gone@example.com') },
    ]);
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([{ listId: 'L1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue(null);
    (crmDb.getAllLeadsByListId as jest.Mock).mockResolvedValue([
      { leadId: 'other', email: 'someone@example.com' },
      { leadId: 'leadMixed', email: 'Gone@Example.com' },
    ]);
    const s = await runGmailBounceMonitor();
    expect(crmDb.updateLead).toHaveBeenCalledWith('L1', 'leadMixed', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced' }));
    expect(s.leadsFlagged).toBe(1);
  });
  const user = (cursor?: string) => ({
    userId: 'u1',
    emailDomain: 'nuerraa.com',
    connected_accounts: [{ platform: 'gmail', account_id: SENDER, config: { email: SENDER, ...(cursor && { lastBounceCheckAt: cursor }) } }],
  });

  it('on first run scans a bounded 7-day backlog and flags a correlated bounce that predates the monitor', async () => {
    const now = Date.now();
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user()]);
    const received = new Date(now - 60_000).toISOString();
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([{ id: 'm0', receivedAt: received, raw: hardDsn('gone@example.com') }]);
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([{ listId: 'L1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead1' });
    const s = await runGmailBounceMonitor();
    const query = (gmailService.listRawMessages as jest.Mock).mock.calls[0][2] as string;
    const afterSec = Number(query.match(/after:(\d+)/)![1]);
    expect(afterSec).toBeLessThanOrEqual(Math.floor((now - FIRST_RUN_LOOKBACK_MS) / 1000) + 5);
    expect(afterSec).toBeGreaterThanOrEqual(Math.floor((now - FIRST_RUN_LOOKBACK_MS) / 1000) - 5);
    expect(crmDb.updateLead).toHaveBeenCalledWith('L1', 'lead1', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced' }));
    expect(updateAccountConfig).toHaveBeenCalledWith('u1', 'gmail', SENDER, { lastBounceCheckAt: received });
    expect(s.gmailAccounts).toBe(1);
  });

  it('on first run with no bounces still persists the lookback cursor', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user()]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([]);
    await runGmailBounceMonitor();
    expect(updateAccountConfig).toHaveBeenCalledWith('u1', 'gmail', SENDER, { lastBounceCheckAt: expect.any(String) });
  });

  it('flags the lead in every list, records email.bounced, advances the cursor', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([
      { id: 'm1', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('gone@example.com') },
      { id: 'm2', receivedAt: '2026-11-03T00:00:00.000Z', raw: hardDsn('slow@example.com', '4.4.7', 'delayed') },
    ]);
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([{ listId: 'L1' }, { listId: 'L2' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead1' });

    const s = await runGmailBounceMonitor();

    expect((gmailService.listRawMessages as jest.Mock).mock.calls[0][2]).toBe(
      `from:(mailer-daemon OR postmaster) after:${Math.floor(Date.parse('2026-11-01T00:00:00.000Z') / 1000)}`,
    );
    expect(crmDb.getLeadByEmail).toHaveBeenCalledTimes(2);
    expect(crmDb.getLeadByEmail).toHaveBeenCalledWith('L1', 'gone@example.com');
    expect(crmDb.updateLead).toHaveBeenCalledWith('L2', 'lead1', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced' }));
    expect(emailEventsDb.addEmailEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'email.bounced' }), 'nuerraa.com', 'gmail-bounce:m1:gone@example.com', 'gone@example.com',
    );
    expect(updateAccountConfig).toHaveBeenCalledWith('u1', 'gmail', SENDER, { lastBounceCheckAt: '2026-11-03T00:00:00.000Z' });
    expect(s).toMatchObject({ hardBouncesFound: 1, leadsFlagged: 2, eventsRecorded: 1, failed: 0 });
  });

  it('without a tenant emailDomain, flags the lead but never partitions events by the sender mail domain', async () => {
    const noDomain = { ...user('2026-11-01T00:00:00.000Z'), emailDomain: undefined };
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([noDomain]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([{ id: 'm1', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('gone@example.com') }]);
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([{ listId: 'L1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead1' });
    const s = await runGmailBounceMonitor();
    expect(crmDb.updateLead).toHaveBeenCalledWith('L1', 'lead1', expect.objectContaining({ contactStatus: 'do-not-contact' }));
    expect(emailEventsDb.addEmailEvent).not.toHaveBeenCalled();
    expect(s).toMatchObject({ hardBouncesFound: 1, leadsFlagged: 1, eventsRecorded: 0, failed: 0 });
  });

  it('skips already-DNC leads and tolerates duplicate events', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([{ id: 'm1', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('gone@example.com') }]);
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([{ listId: 'L1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead1', contactStatus: 'do-not-contact' });
    (emailEventsDb.addEmailEvent as jest.Mock).mockRejectedValue(Object.assign(new Error('dup'), { isDuplicateEventId: true }));
    const s = await runGmailBounceMonitor();
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(s).toMatchObject({ leadsFlagged: 0, eventsRecorded: 0, failed: 0 });
  });

  it('records the bounce on a legacy-unsubscribed lead that has no contactStatus', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([{ id: 'm1', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('gone@example.com') }]);
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([{ listId: 'L1' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead1', unsubscribedFromGroupEmail: true });
    const s = await runGmailBounceMonitor();
    expect(crmDb.updateLead).toHaveBeenCalledWith('L1', 'lead1', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced' }));
    expect(s).toMatchObject({ leadsFlagged: 1, failed: 0 });
  });

  it('ignores a forged DSN with no correlated sent message (RFC 3464 §6.2)', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([{ id: 'm1', receivedAt: '2026-11-02T00:00:00.000Z', raw: hardDsn('victim@example.com') }]);
    (gmailService.hasMessages as jest.Mock).mockResolvedValue(false);
    const s = await runGmailBounceMonitor();
    expect(gmailService.hasMessages).toHaveBeenCalledWith('u1', SENDER, 'in:sent to:victim@example.com');
    expect(crmDb.updateLead).not.toHaveBeenCalled();
    expect(emailEventsDb.addEmailEvent).not.toHaveBeenCalled();
    expect(s).toMatchObject({ hardBouncesFound: 0, leadsFlagged: 0 });
  });

  it('queries Gmail rfc822msgid with the bare original Message-ID', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    const raw = hardDsn('victim@example.com') + '\r\n\r\nMessage-ID: <orig-1@mail.example.com>\r\n';
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([{ id: 'm1', receivedAt: '2026-11-02T00:00:00.000Z', raw }]);
    await runGmailBounceMonitor();
    expect(gmailService.hasMessages).toHaveBeenCalledWith('u1', SENDER, 'in:sent rfc822msgid:orig-1@mail.example.com');
  });

  it('falls back to a sent-to-recipient match when the embedded Message-ID does not resolve', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    const raw = hardDsn('victim@example.com') + '\r\n\r\nMessage-ID: <rewritten@relay.example>\r\n';
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([{ id: 'm1', receivedAt: '2026-11-02T00:00:00.000Z', raw }]);
    (gmailService.hasMessages as jest.Mock).mockImplementation(async (_u: string, _a: string, q: string) => q === 'in:sent to:victim@example.com');
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([{ listId: 'L1' }, { listId: 'L2' }]);
    (crmDb.getLeadByEmail as jest.Mock).mockResolvedValue({ leadId: 'lead1', contactStatus: 'active' });
    const s = await runGmailBounceMonitor();
    expect(crmDb.updateLead).toHaveBeenCalledTimes(2);
    expect(s).toMatchObject({ hardBouncesFound: 1, leadsFlagged: 2 });
  });

  it('books the bounce under the original subject and dedupes re-sent DSNs by original Message-ID (Opslane 2882 P2)', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    const raw = hardDsn('gone@example.com').replace('--b--', '--b\r\nContent-Type: text/rfc822-headers\r\n\r\nMessage-ID: <orig@nuerraa.com>\r\nSubject: Campaign A\r\n--b--');
    (gmailService.listRawMessages as jest.Mock).mockResolvedValue([
      { id: 'd1', receivedAt: '2026-11-02T00:00:00.000Z', raw },
      { id: 'd2', receivedAt: '2026-11-02T01:00:00.000Z', raw },
    ]);
    (crmDb.getLeadListsForUser as jest.Mock).mockResolvedValue([]);
    await runGmailBounceMonitor();
    const calls = (emailEventsDb.addEmailEvent as jest.Mock).mock.calls;
    expect(calls[0][0].data).toMatchObject({ subject: 'Campaign A', email_id: '<orig@nuerraa.com>' });
    expect(calls[0][2]).toBe('gmail-bounce:orig@nuerraa.com:gone@example.com');
    expect(calls[1][2]).toBe(calls[0][2]);
  });

  it('isolates a failing account', async () => {
    (userDb.getAllUsers as jest.Mock).mockResolvedValue([user('2026-11-01T00:00:00.000Z')]);
    (gmailService.listRawMessages as jest.Mock).mockRejectedValue(new Error('token revoked'));
    const s = await runGmailBounceMonitor();
    expect(s.failed).toBe(1);
  });
});

describe('parseHardBounces — transfer-encoded delivery-status (Opslane run 2877)', () => {
  const { parseHardBounces: parse } = jest.requireActual('../cron/gmailBounceMonitorCron');
  const status = (action: string, code: string, rcpt: string) =>
    `Reporting-MTA: dns; mx.example.com\r\n\r\nFinal-Recipient: rfc822; ${rcpt}\r\nAction: ${action}\r\nStatus: ${code}\r\n`;
  const dsn = (part: string, enc: string) =>
    [
      'From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
      'Subject: Delivery Status Notification (Failure)',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="BND"',
      '',
      '--BND',
      'Content-Type: text/plain',
      '',
      'Your message could not be delivered.',
      '--BND',
      'Content-Type: message/delivery-status',
      `Content-Transfer-Encoding: ${enc}`,
      '',
      part,
      '--BND--',
      '',
    ].join('\r\n');

  it('finds a permanent failure in a base64-encoded delivery-status part', () => {
    const b64 = Buffer.from(status('failed', '5.1.1', 'dead@x.com')).toString('base64');
    expect(parse(dsn(b64, 'base64'), 'me@x.com')).toEqual([{ recipient: 'dead@x.com', status: '5.1.1' }]);
  });

  it('finds a permanent failure in a quoted-printable delivery-status part', () => {
    const qp = status('failed', '5.1.1', 'dead@x.com').replace('Final-Recipient', 'Final-Recipient=\r\n');
    expect(parse(dsn(qp, 'quoted-printable'), 'me@x.com')).toEqual([{ recipient: 'dead@x.com', status: '5.1.1' }]);
  });

  it('still ignores an encoded delay notice', () => {
    const b64 = Buffer.from(status('delayed', '4.4.7', 'slow@x.com')).toString('base64');
    expect(parse(dsn(b64, 'base64'), 'me@x.com')).toEqual([]);
  });
});

describe('ENG-2981 plain-text and single-part DSNs', () => {
  it('parses a single-part base64 plain-text DSN naming one recipient', () => {
    const text = "Address not found\n\nYour message wasn't delivered to lead@acme.io because the address couldn't be found.\n\nThe response was:\n550 5.1.1 The email account that you tried to reach does not exist.\n";
    const raw = ['From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', Buffer.from(text).toString('base64')].join('\n');
    expect(parseHardBounces(raw, SENDER)).toEqual([{ recipient: 'lead@acme.io', status: '5.0.0' }]);
  });
  it('ignores a plain-text 5.x DSN naming several candidate addresses', () => {
    const raw = ['From: postmaster@x.com', '', 'Delivery to a@acme.io and b@acme.io failed:', '550 5.1.1 user unknown'].join('\n');
    expect(parseHardBounces(raw, SENDER)).toEqual([]);
  });
  it('ignores a plain-text delay notice', () => {
    const raw = ['From: postmaster@x.com', '', 'Delivery to a@acme.io delayed:', '421 4.4.2 try later'].join('\n');
    expect(parseHardBounces(raw, SENDER)).toEqual([]);
  });
});
