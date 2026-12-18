/** ENG-3401: which reply in a Gmail mailbox may mark a person do-not-contact. */
jest.mock('../bounceSuppression', () => ({ suppressAddress: jest.fn() }));
import { suppressAddress } from '../bounceSuppression';
import { sweepGmailOptOuts } from '../gmailOptOutSweep';

const suppress = suppressAddress as jest.Mock;
const PAT = 'pat@acme.com';
const AUTH = 'mx.google.com; dkim=pass header.i=@acme.com header.s=s header.b=b; spf=pass (google.com: domain of pat@acme.com) smtp.mailfrom=pat@acme.com; dmarc=pass (p=NONE) header.from=acme.com';
const reply = (over: Record<string, unknown> = {}) => ({
  id: 'r1', isCorrelatedSend: false, fromMailbox: false, from: `Pat <${PAT}>`, fromHeaders: [`Pat <${PAT}>`], subject: 'Re: Idea', labelIds: ['INBOX'], authenticationResults: AUTH,
  headers: { 'in-reply-to': '<out-1@mail.gmail.com>' }, bodyText: 'Unsubscribe', receivedAt: '2026-12-17T01:00:00Z', ...over,
}) as any;
const SENT = { 'out-1@mail.gmail.com': { recipients: [PAT], subject: 'Idea', from: 'me@gmail.com' } } as Record<string, any>;
const provider = (mails: any[], sent = SENT) => ({
  listInboundHeaders: jest.fn().mockImplementation(async (_u: string, _a: string, q: any) => mails.filter((m) => !q.skip(m.id)).map((m) => ({ ...m, bodyText: '' }))),
  getInboundMessage: jest.fn().mockImplementation(async (_u: string, _a: string, id: string) => mails.find((m) => m.id === id)),
  getSentRecipients: jest.fn().mockImplementation(async (_u: string, _a: string, id: string) => sent[id] ?? null),
});
const run = (p: any, mode: 'detect' | 'mark' = 'mark', seen = new Set<string>(), deadline?: number) => sweepGmailOptOuts('u1', 'me@gmail.com', p, { after: new Date('2026-12-17T00:00:00Z'), mode, seen, deadline });
let logged: string[];

beforeEach(() => {
  jest.resetAllMocks();
  suppress.mockResolvedValue({ flagged: 2, failed: 0 });
  logged = [];
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation((...a: any[]) => { logged.push(a.map(String).join(' ')); });
});
afterEach(() => jest.restoreAllMocks());

describe('sweepGmailOptOuts', () => {
  it('marks the person who answered an email this mailbox sent with a request to stop', async () => {
    expect(await run(provider([reply()]))).toEqual({ scanned: 1, replies: 1, optOuts: 1, unclear: 0, flagged: 2, failed: 0 });
    expect(suppress).toHaveBeenCalledWith({ userId: 'u1' }, PAT, { reason: 'opted-out', note: expect.stringContaining('r1'), askedAt: '2026-12-17T01:00:00Z' });
  });

  it('in detect mode counts the same reply and marks nobody; after a switch to mark it is handled', async () => {
    const seen = new Set<string>();
    const p = provider([reply()]);
    expect(await run(p, 'detect', seen)).toEqual({ scanned: 1, replies: 1, optOuts: 1, unclear: 0, flagged: 0, failed: 0 });
    expect(await run(p, 'detect', seen)).toMatchObject({ scanned: 0, optOuts: 0 }); // counted once
    expect(suppress).not.toHaveBeenCalled();
    expect(await run(p, 'mark', seen)).toMatchObject({ optOuts: 1, flagged: 2 });
  });

  it.each([
    ['cites nothing', { headers: {} }], ['cites an email this mailbox did not send', { headers: { 'in-reply-to': '<other@x>' } }], ['is not from a recipient of that email', { from: 'eve@acme.com', fromHeaders: ['eve@acme.com'] }],
    ['has a forged From (no authentication for the domain)', { authenticationResults: AUTH.replace('dmarc=pass', 'dmarc=fail') }], ['has no authentication result', { authenticationResults: undefined }],
    ['has two From headers', { fromHeaders: [`Pat <${PAT}>`, 'eve@evil.example'] }], ['hides the address in a quoted local part', { fromHeaders: [`"x<${PAT}>"@evil.example`] }],
  ])('a mail that %s marks nobody and its body is never fetched', async (_why, over) => {
    const p = provider([reply(over)]);
    expect(await run(p)).toMatchObject({ replies: 0, optOuts: 0, flagged: 0, failed: 0 });
    expect(p.getInboundMessage).not.toHaveBeenCalled();
    expect(suppress).not.toHaveBeenCalled();
  });

  it.each([['Spam', { labelIds: ['SPAM'] }], ['Trash', { labelIds: ['TRASH'] }], ['an automatic reply', { headers: { 'in-reply-to': '<out-1@mail.gmail.com>', 'auto-submitted': 'auto-replied' } }]])('a reply in or from %s marks nobody', async (_why, over) => {
    expect(await run(provider([reply(over)]))).toMatchObject({ replies: 0, flagged: 0 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it.each([['an automatic reply', { 'auto-submitted': 'auto-replied' }], ['list mail', { 'list-id': '<news.acme.com>' }], ['bulk mail', { precedence: 'bulk' }]])('%s costs no lookup and its body is never fetched', async (_why, extra) => {
    const p = provider([reply({ headers: { 'in-reply-to': '<out-1@mail.gmail.com>', ...extra } })]);
    expect(await run(p)).toMatchObject({ scanned: 1, replies: 0 });
    expect(p.getSentRecipients).not.toHaveBeenCalled();
    expect(p.getInboundMessage).not.toHaveBeenCalled();
  });

  it('an unclear request is only counted', async () => {
    expect(await run(provider([reply({ bodyText: 'How do I unsubscribe my patients?' })]))).toMatchObject({ replies: 1, optOuts: 0, unclear: 1, flagged: 0 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('finds the sent email through References as well, and looks up at most five ids', async () => {
    const ids = Array.from({ length: 40 }, (_, i) => `<a${i}@x>`).join(' ');
    const p = provider([reply({ headers: { references: ids } }), reply({ id: 'r2', headers: { references: '<old@x> <out-1@mail.gmail.com>' } })]);
    expect(await run(p)).toMatchObject({ optOuts: 1 });
    expect(p.getSentRecipients).toHaveBeenCalledTimes(7);
  });

  it('a young reply whose email is not found yet is looked at again; an old one is not', async () => {
    for (const [receivedAt, again] of [[new Date().toISOString(), 1], ['2026-12-16T00:00:00Z', 0]] as const) {
      const seen = new Set<string>();
      const p = provider([reply({ receivedAt })], {});
      await run(p, 'mark', seen);
      expect(await run(p, 'mark', seen)).toMatchObject({ scanned: again });
    }
  });

  it('a marking that failed in part is tried again by the next run; one failing mail does not stop the others', async () => {
    const seen = new Set<string>();
    const p = provider([reply()]);
    suppress.mockResolvedValueOnce({ flagged: 1, failed: 1 });
    expect(await run(p, 'mark', seen)).toMatchObject({ flagged: 1, failed: 1 });
    expect(await run(p, 'mark', seen)).toMatchObject({ scanned: 1, flagged: 2, failed: 0 });
    expect(await run(p, 'mark', seen)).toMatchObject({ scanned: 0 });

    const q = provider([reply({ id: 'bad' }), reply({ id: 'good' })]);
    q.getInboundMessage.mockRejectedValueOnce(new Error(`no access to ${PAT}`));
    expect(await run(q)).toMatchObject({ scanned: 2, failed: 1, optOuts: 1 });
    expect(logged.join('\n')).not.toMatch(/acme|@|Unsubscribe/i); // neither an address nor text in the log
  });

  it('begins no new message after the deadline, and does nothing with a provider that cannot read replies', async () => {
    expect(await run(provider([reply()]), 'mark', new Set(), Date.now() - 1)).toMatchObject({ scanned: 0 });
    expect(await run({ getSentRecipients: jest.fn() })).toMatchObject({ scanned: 0, failed: 0 });
  });
});
