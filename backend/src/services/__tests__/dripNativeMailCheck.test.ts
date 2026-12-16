/** ENG-3401: pure rules — which messages count as the lead's reply, and which bounces mean a dead address. */
import { classifyNativeBounce, evaluateSentThread } from '../dripNativeMailCheck';
import type { ThreadMessage } from '../emailProviderService';

const LEAD = 'lead@contractor.com';
const msg = (over: Partial<ThreadMessage>): ThreadMessage => ({
  id: 'x', isCorrelatedSend: false, fromMailbox: false, from: LEAD, subject: 'Re: Hi', headers: {},
  bodyText: 'Sounds good', receivedAt: '2026-12-02T00:00:00Z', ...over,
});
const sent = msg({
  isCorrelatedSend: true, fromMailbox: true, from: 'me@x.com', receivedAt: '2026-12-01T00:00:00Z',
  headers: { 'message-id': '<out-1@x>' },
});
const replied = (...m: ThreadMessage[]) => evaluateSentThread([sent, ...m], LEAD).replied;

describe('evaluateSentThread', () => {
  it.each<[string, Partial<ThreadMessage>, boolean]>([
    ['the lead, whatever the address case', { from: 'Pat <Lead@Contractor.com>' }, true],
    ['an image-only reply from the lead', { bodyText: '' }, true],
    ['another address answering our exact message', { from: 'pat@home.com', headers: { references: '<a@b> <out-1@x>' } }, true],
    ['another address answering some other message', { from: 'pat@home.com', headers: { 'in-reply-to': '<other@x>' } }, false],
    ['a message from before our send', { receivedAt: '2026-11-30T00:00:00Z' }, false],
    ['the mailbox owner', { fromMailbox: true }, false],
    ['an auto-reply', { headers: { 'auto-submitted': 'auto-replied' } }, false],
  ])('%s', (_n, over, expected) => expect(replied(msg(over))).toBe(expected));

  it('ignores a bounce that names a different recipient', () => {
    const dsn = msg({ from: 'mailer-daemon@googlemail.com', headers: { 'x-failed-recipients': 'other@y.com' }, deliveryStatusText: 'Status: 5.1.1' });
    expect(evaluateSentThread([sent, dsn], LEAD)).toEqual({ replied: false, bounce: null });
  });
});

describe('classifyNativeBounce', () => {
  const kind = (bodyText: string, deliveryStatusText?: string) =>
    classifyNativeBounce({ subject: 'Undeliverable: Hi', bodyText, deliveryStatusText });

  it.each([
    ['hard', "Remote Server returned '550 5.1.1 RESOLVER.ADR.RecipNotFound; not found'"],
    ['hard', 'Your message wasn’t delivered because the address couldn’t be found'],
    ['hard', '550 No such user here'],
    ['policy', "Remote Server returned '550 5.7.1 Access denied'"],
    ['policy', '550 5.7.26 unauthenticated mail is not accepted due to DMARC policy'],
    ['policy', 'Message blocked'],
    ['policy', '550 5.1.8 sender address rejected'],
    ['soft', '452 4.2.2 The email account is over quota'],
    ['soft', '552 5.2.2 mailbox full'],
    ['unknown', 'Something went wrong'],
    ['unknown', 'relay 10.5.1.1 refused the connection'], // an IP is not a status code
  ])('%s: %s', (expected, text) => expect(kind(text)).toBe(expected));

  it("trusts the server's diagnostic over a generic or conflicting summary status", () => {
    expect(kind('', 'Status: 5.1.1\nDiagnostic-Code: smtp; 550 5.7.1 blocked')).toBe('policy');
    expect(kind('', 'Status: 5.0.0\nDiagnostic-Code: smtp;\n 550 5.1.1 user unknown')).toBe('hard');
  });

  it('does not read the returned original as the reason', () => {
    expect(kind('Failed.\n----- Original message -----\nuser unknown')).toBe('unknown');
  });
});
