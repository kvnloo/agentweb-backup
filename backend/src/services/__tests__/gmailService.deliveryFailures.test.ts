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
jest.mock('../outreachStopStore', () => ({ recordOutreachSent: jest.fn() }));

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
    expect(q.maxResults).toBe(50); // a page; the total read per run is capped at 100
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: 'n1', from: 'mailer-daemon@googlemail.com' });
  });
});

describe('gmailService.getSentRecipients', () => {
  it('finds the sent message by its Message-ID and returns its subject and every recipient, lowercased and de-duplicated', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    mockGet.mockResolvedValue({ data: { id: 's1', labelIds: ['SENT'], payload: { headers: [{ name: 'Message-ID', value: '<out-1@mail.gmail.com>' }, { name: 'To', value: 'Pat <Pat@Contractor.com>, lee@x.com' }, { name: 'Cc', value: 'pat@contractor.com' }, { name: 'Subject', value: 'Hello' }, { name: 'From', value: 'Me <me@gmail.com>' }] } } });
    const r = await gmailService.getSentRecipients('u1', 'me@gmail.com', '<out-1@mail.gmail.com>');
    expect(mockList.mock.calls[0][0].q).toBe('rfc822msgid:out-1@mail.gmail.com in:sent');
    expect(r).toEqual({ recipients: ['pat@contractor.com', 'lee@x.com'], subject: 'Hello', from: 'Me <me@gmail.com>', id: 's1' });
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

describe('gmailService.getSentRecipients: the search result is only a candidate', () => {
  const sent = (headers: Array<{ name: string; value: string }>) => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    mockGet.mockResolvedValue({ data: { id: 's1', labelIds: ['SENT'], payload: { headers: [{ name: 'To', value: 'victim@lead.com' }, { name: 'Subject', value: 'Hi' }, { name: 'From', value: 'me@gmail.com' }, ...headers] } } });
  };
  it('asks Gmail for the Message-ID header and accepts the hit only when it is exactly the cited id', async () => {
    sent([{ name: 'Message-Id', value: '<zz|victim@lead.com>' }]);
    const r = await gmailService.getSentRecipients('u1', 'me@gmail.com', '<zz|victim@lead.com>');
    expect(mockGet.mock.calls[0][0].metadataHeaders).toContain('Message-ID');
    expect(r?.recipients).toEqual(['victim@lead.com']);
  });
  it('finds nothing when the hit is not labelled SENT (an inbound message whose sender chose the same Message-ID)', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    mockGet.mockResolvedValue({ data: { id: 's1', labelIds: ['INBOX'], payload: { headers: [{ name: 'Message-ID', value: '<zz@x>' }, { name: 'To', value: 'victim@lead.com' }] } } });
    expect(await gmailService.getSentRecipients('u1', 'me@gmail.com', '<zz@x>')).toBeNull();
  });
  it('accepts the legitimate shapes the trim exists for (folded value, padded value)', async () => {
    for (const value of ['\r\n <zz@x>', '  <zz@x>  ', 'zz@x']) {
      mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
      mockGet.mockResolvedValue({ data: { id: 's1', labelIds: ['SENT'], payload: { headers: [{ name: 'Message-ID', value }, { name: 'To', value: 'pat@x.com' }] } } });
      expect((await gmailService.getSentRecipients('u1', 'me@gmail.com', '<zz@x>'))?.recipients).toEqual(['pat@x.com']);
    }
  });
  it.each([
    ['a different Message-ID (the search was read as OR, or as a pattern)', [{ name: 'Message-ID', value: '<real@mail.gmail.com>' }]],
    ['no Message-ID header', []],
    ['two Message-ID headers', [{ name: 'Message-ID', value: '<zz|victim@lead.com>' }, { name: 'Message-ID', value: '<other@x>' }]],
    ['the id with another case', [{ name: 'Message-ID', value: '<ZZ|VICTIM@lead.com>' }]],
    ['the id with something appended', [{ name: 'Message-ID', value: '<zz|victim@lead.com.evil>' }]],
  ])('finds nothing when the hit carries %s', async (_why, headers) => {
    sent(headers as Array<{ name: string; value: string }>);
    expect(await gmailService.getSentRecipients('u1', 'me@gmail.com', '<zz|victim@lead.com>')).toBeNull();
  });
});

describe('gmailService.getSentRecipients and findDeliveryFailures details', () => {
  it('keeps an apostrophe in a local part (o\'brien@x.com is one address, not "brien@x.com")', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    mockGet.mockResolvedValue({ data: { id: 's1', labelIds: ['SENT'], payload: { headers: [{ name: 'Message-ID', value: '<a@b>' }, { name: 'To', value: "\"Pat O'Brien\" <o'brien@x.com>, lee@y.com" }, { name: 'Subject', value: 'Hi' }] } } });
    const r = await gmailService.getSentRecipients('u1', 'me@gmail.com', '<a@b>');
    expect(r?.recipients).toEqual(["o'brien@x.com", 'lee@y.com']);
  });

  it('an entry that is not plainly written (a comment, an address-shaped word inside a display name) is not a recipient', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    mockGet.mockResolvedValue({ data: { id: 's1', labelIds: ['SENT'], payload: { headers: [{ name: 'Message-ID', value: '<a@b>' }, { name: 'To', value: 'Eve (was victim@x.com ) <eve@e.com>, Pat <pat@contractor.com>' }, { name: 'Cc', value: 'victim@y.com <eve2@e.com>, Lee <lee@x.com>' }, { name: 'Subject', value: 'Hi' }] } } });
    const r = await gmailService.getSentRecipients('u1', 'me@gmail.com', '<a@b>');
    // A header with a comment is not read at all; an address-shaped word in a display name is not an address (the entry is not plainly written).
    expect(r?.recipients).toEqual(['lee@x.com']);
  });

  it('every sub-part of a delivery-status part is its own block (a blank line between them), so one recipient\'s fields never run into the next\'s', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 'n1' }] } });
    const part = (fields: Record<string, string>) => ({ mimeType: 'text/plain', headers: Object.entries(fields).map(([name, value]) => ({ name, value })), body: {} });
    mockGet.mockResolvedValue({ data: { id: 'n1', labelIds: ['INBOX'], payload: { mimeType: 'multipart/report', headers: [{ name: 'From', value: 'mailer-daemon@googlemail.com' }], parts: [
      { mimeType: 'message/delivery-status', parts: [part({ 'Reporting-MTA': 'dns; googlemail.com' }), part({ 'Final-Recipient': 'rfc822; a@x.com', Action: 'failed', Status: '5.1.1' }), part({ 'Final-Recipient': 'rfc822; b@y.com', Action: 'failed', Status: '5.7.1' })] },
    ] } } });
    const [m] = await gmailService.findDeliveryFailures('u1', 'me@gmail.com', { after: new Date() });
    const blocks = String(m.deliveryStatusText).split(/\r?\n[ \t]*\r?\n/).filter((b) => b.trim());
    expect(blocks).toHaveLength(3);
    expect(blocks[1]).toContain('a@x.com');
    expect(blocks[1]).not.toContain('b@y.com');
  });

  it('a quoted local part is not read as the address inside it, and a quoted display name that contains an address is not a recipient', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    mockGet.mockResolvedValue({ data: { id: 's1', labelIds: ['SENT'], payload: { headers: [{ name: 'Message-ID', value: '<a@b>' }, { name: 'To', value: '"x<victim@live.example>"@evil.example, "x, victim@live.example, y"@evil.example' }, { name: 'Cc', value: '"boss@corp.com" <pat@contractor.com>, "Lee, Kim" <kim@y.com>' }, { name: 'Subject', value: 'Hi' }] } } });
    const r = await gmailService.getSentRecipients('u1', 'me@gmail.com', '<a@b>');
    expect(r?.recipients).toEqual(['pat@contractor.com', 'kim@y.com']); // nothing from the header with quoted local parts; display names are fine
  });

  it('reads further pages past handled ids, up to max, and passes the page token', async () => {
    mockList
      .mockResolvedValueOnce({ data: { messages: [{ id: 'seen1' }, { id: 'seen2' }], nextPageToken: 'p2' } })
      .mockResolvedValueOnce({ data: { messages: [{ id: 'new1' }, { id: 'new2' }, { id: 'new3' }] } });
    mockGet.mockImplementation(async ({ id }: { id: string }) => ({ data: { id, labelIds: ['INBOX'], payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'mailer-daemon@googlemail.com' }], body: { data: b64('x') } } } }));
    const out = await gmailService.findDeliveryFailures('u1', 'me@gmail.com', { after: new Date('2026-12-17T00:00:00Z'), max: 2, skip: (id) => id.startsWith('seen') });
    expect(out.map((m) => m.id)).toEqual(['new1', 'new2']);
    expect(mockList.mock.calls[1][0].pageToken).toBe('p2');
    expect(mockGet).toHaveBeenCalledTimes(2); // handled ids and ids past max are never fetched
  });

  it('carries the labels and only the FIRST Authentication-Results header', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 'n1' }] } });
    mockGet.mockResolvedValue({ data: { id: 'n1', labelIds: ['INBOX', 'SPAM'], payload: { mimeType: 'text/plain', headers: [
      { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@googlemail.com' },
      { name: 'From', value: 'mailer-daemon@googlemail.com' },
      { name: 'Authentication-Results', value: 'attacker.example; dkim=pass header.i=@googlemail.com' },
    ], body: { data: b64('x') } } } });
    const [m] = await gmailService.findDeliveryFailures('u1', 'me@gmail.com', { after: new Date() });
    expect(m.labelIds).toEqual(['INBOX', 'SPAM']);
    expect(m.authenticationResults).toBe('mx.google.com; dkim=pass header.i=@googlemail.com');
  });
});


describe('gmailService: reading replies (ENG-3401)', () => {
  it('lists mail outside Sent, Drafts, Spam and Trash and reads only the headers, skipping what was handled', async () => {
    mockList.mockResolvedValue({ data: { messages: [{ id: 'old' }, { id: 'n1' }, { id: 'n2' }] } });
    mockGet.mockResolvedValue({ data: { id: 'n1', labelIds: ['INBOX'], internalDate: '1765933200000', payload: { headers: [{ name: 'From', value: 'Pat <pat@acme.com>' }, { name: 'From', value: 'eve@evil.example' }, { name: 'Authentication-Results', value: 'mx.google.com; a' }, { name: 'Authentication-Results', value: 'forged' }, { name: 'In-Reply-To', value: '<out-1@x>' }] } } });
    const out = await gmailService.listInboundHeaders('u1', 'me@gmail.com', { after: new Date('2026-12-17T00:00:00Z'), max: 1, skip: (id) => id === 'old' });
    expect(mockList.mock.calls[0][0].q).toBe(`after:${Math.floor(Date.parse('2026-12-17T00:00:00Z') / 1000)} -in:sent -in:drafts -in:chats -in:spam -in:trash`);
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockGet.mock.calls[0][0]).toMatchObject({ id: 'n1', format: 'metadata' });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ fromHeaders: ['Pat <pat@acme.com>', 'eve@evil.example'], authenticationResults: 'mx.google.com; a', bodyText: '', headers: { 'in-reply-to': '<out-1@x>' } });
  });

  it('says when the window was not read to its end: the message cap, or the page cap with pages left; not when the listing ran out', async () => {
    mockGet.mockResolvedValue({ data: { id: 'n', labelIds: ['INBOX'], payload: { headers: [] } } });
    const after = new Date('2026-12-17T00:00:00Z');
    mockList.mockReset().mockResolvedValue({ data: { messages: [{ id: 'a' }, { id: 'b' }] } });
    let cut = { value: false };
    await gmailService.listInboundHeaders('u1', 'me@gmail.com', { after, max: 5, cut });
    expect(cut.value).toBe(false);
    cut = { value: false };
    await gmailService.listInboundHeaders('u1', 'me@gmail.com', { after, max: 2, cut });
    expect(cut.value).toBe(true);
    mockList.mockReset().mockResolvedValue({ data: { messages: [{ id: 'seen' }], nextPageToken: 'more' } }); // every page already handled, and more pages
    cut = { value: false };
    const out = await gmailService.listInboundHeaders('u1', 'me@gmail.com', { after, max: 100, skip: () => true, cut });
    expect(out).toHaveLength(0);
    expect(mockList).toHaveBeenCalledTimes(5);
    expect(cut.value).toBe(true);
  });

  it('reads one message in full by its id', async () => {
    mockGet.mockResolvedValue({ data: { id: 'n1', labelIds: ['INBOX'], payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'pat@acme.com' }], body: { data: b64('Unsubscribe') } } } });
    expect(await gmailService.getInboundMessage('u1', 'me@gmail.com', 'n1')).toMatchObject({ id: 'n1', bodyText: 'Unsubscribe', fromHeaders: ['pat@acme.com'] });
    expect(mockGet.mock.calls[0][0]).toMatchObject({ id: 'n1', format: 'full' });
  });
});

describe('gmailService: an outreach send is recorded, nothing is added to it (ENG-3401)', () => {
  const mockSend = jest.fn();
  const record = () => jest.requireMock('../outreachStopStore').recordOutreachSent as jest.Mock;
  beforeEach(() => {
    jest.requireMock('googleapis').google.gmail.mockImplementation(() => ({ users: { messages: { list: (...a: any[]) => mockList(...a), get: (...a: any[]) => mockGet(...a), send: (...a: any[]) => mockSend(...a) } } }));
    mockSend.mockReset().mockResolvedValue({ data: { id: 's1', threadId: 't1' } });
    mockList.mockResolvedValue({ data: { messages: [{ id: 's1' }] } });
    record().mockReset().mockReturnValue(undefined);
    require('../connectedAccountsDb').getAccountById.mockResolvedValue({ config: { email: 'me@gmail.com', access_token: 't', token_expires_at: Date.now() + 3_600_000, granted_scopes: ['gmail.send', 'gmail.readonly'] } });
  });
  const raw = async (over: object) => {
    await gmailService.sendEmail('u1', 'me@gmail.com', { to: 'pat@x.com', subject: 's', body: 'b', ...over } as any);
    return Buffer.from(mockSend.mock.calls.pop()[0].requestBody.raw, 'base64url').toString();
  };

  it('an outreach send is recorded by the id Gmail returned; the message is byte for byte what any other send is; other sends record nothing', async () => {
    const plain = await raw({});
    expect(record()).not.toHaveBeenCalled();
    const outreach = await raw({ outreach: true });
    expect(record()).toHaveBeenCalledWith('me@gmail.com', 's1', 'u1', ['pat@x.com']);
    const strip = (m: string) => m.replace(/^(Message-ID|Date):.*\r\n/gim, '').replace(/boundary_[\w.-]+/g, 'B');
    expect(strip(outreach)).toBe(strip(plain));
    expect(outreach).not.toMatch(/X-Send-Ref/i);
  });

  it('only the leads are recorded with the send: the `to` addresses (never Cc or Bcc), or the leads the caller names', async () => {
    await raw({ to: 'Pat <pat@x.com>, sam@x.com', cc: 'boss@x.com', bcc: 'me2@x.com', outreach: true });
    expect(record()).toHaveBeenLastCalledWith('me@gmail.com', 's1', 'u1', ['pat@x.com', 'sam@x.com']);
    await raw({ to: 'pat@x.com, colleague@x.com', outreach: { leads: ['pat@x.com'] } });
    expect(record()).toHaveBeenLastCalledWith('me@gmail.com', 's1', 'u1', ['pat@x.com']);
  });

  it('the send never waits for the record: storage that hangs does not hold it up (the record is detached; outreachStopStore counts failures)', async () => {
    record().mockReturnValue(new Promise(() => undefined)); // would hang forever if awaited
    await expect(gmailService.sendEmail('u1', 'me@gmail.com', { to: 'pat@x.com', subject: 's', body: 'b', outreach: true } as any)).resolves.toEqual({ messageId: 's1', threadId: 't1' });
    expect(record()).toHaveBeenCalledTimes(1);
  });

  it('the Sent copy is found by Message-ID and its Gmail id returned, only from Sent', async () => {
    const sent = (labelIds: string[]) => {
      mockGet.mockResolvedValue({ data: { id: 's1', labelIds, payload: { headers: [{ name: 'Message-ID', value: '<o@x>' }, { name: 'To', value: 'pat@x.com' }] } } });
      return gmailService.getSentRecipients('u1', 'me@gmail.com', '<o@x>');
    };
    expect(await sent(['SENT'])).toEqual({ recipients: ['pat@x.com'], subject: '', from: '', id: 's1' });
    expect(mockGet.mock.calls[0][0].metadataHeaders).not.toContain('X-Send-Ref');
    expect(await sent(['INBOX'])).toBeNull();
  });
});
