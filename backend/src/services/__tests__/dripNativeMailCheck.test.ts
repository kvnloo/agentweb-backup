/** ENG-3401: pure rules — which messages count as the lead's reply, and which bounces mean a dead address. */
import { classifyNativeBounce, evaluateSentThread, reportForRecipient } from '../dripNativeMailCheck';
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
    expect(evaluateSentThread([sent, dsn], LEAD)).toEqual({ replied: false, bounce: null, why: [] });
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

describe('routing and relay failures are not proof that the address is dead', () => {
  const kind = (bodyText: string, deliveryStatusText?: string) =>
    classifyNativeBounce({ subject: 'Undeliverable: Hi', bodyText, deliveryStatusText });

  it.each([
    ['550 5.4.1 Relay Access Denied'],
    ['554 5.4.4 Unable to route'],
    ['DNS Error: Domain name not found'],
  ])('%s is not a hard bounce', (text) => {
    expect(kind(text)).not.toBe('hard');
  });

  it('a recipient that does not exist is still a hard bounce, also when the status is a routing one', () => {
    expect(kind('550 5.4.1 Recipient address rejected: user unknown')).toBe('hard');
    expect(kind('550 5.1.1 The email account that you tried to reach does not exist')).toBe('hard');
  });
});

describe('a delivery report with a block for each recipient', () => {
  const report = [
    'Reporting-MTA: dns; mx.example.com',
    '',
    'Final-Recipient: rfc822; other@elsewhere.com',
    'Action: failed',
    'Status: 5.1.1',
    'Diagnostic-Code: smtp; 550 5.1.1 user unknown',
    '',
    'Final-Recipient: rfc822; lead@contractor.com',
    'Action: failed',
    'Status: 5.7.1',
    'Diagnostic-Code: smtp; 550 5.7.1 message blocked by policy',
  ].join('\n');
  const bounce = { subject: 'Delivery Status Notification (Failure)', bodyText: 'Your message could not be delivered', deliveryStatusText: report };

  it("is classified by the lead's own block, not by another recipient's", () => {
    expect(classifyNativeBounce(bounce, LEAD)).toBe('policy');
    expect(classifyNativeBounce(bounce, 'other@elsewhere.com')).toBe('hard');
  });

  it('keeps the whole report when no block names the lead, or when it has no recipient blocks at all', () => {
    expect(reportForRecipient(report, 'nobody@x.com')).toBe(report);
    expect(reportForRecipient('Status: 5.1.1', LEAD)).toBe('Status: 5.1.1');
    expect(reportForRecipient(report)).toBe(report);
  });
});

describe('evaluateSentThread: what is and is not the lead answering', () => {
  const OWN = 'me@x.com';
  it("a message written from the sending mailbox's own address is never the lead's reply", () => {
    const copy = msg({ id: 'copy', from: `Owner <${OWN}>`, bodyText: 'a copy of our mail without the SENT label' });
    expect(evaluateSentThread([sent, copy], LEAD, OWN).replied).toBe(false);
    expect(evaluateSentThread([sent, copy], LEAD).replied).toBe(false); // from neither the lead nor citing our mail, as before
  });

  it('a message that cites our Message-ID is a reply even when its timestamp is earlier than the send (clock skew)', () => {
    const early = msg({ id: 'r1', receivedAt: '2026-11-30T00:00:00Z', headers: { 'in-reply-to': '<out-1@x>' } });
    expect(evaluateSentThread([sent, early], LEAD, OWN).replied).toBe(true);
  });

  it('a message from the lead that is older than the send and does not cite it is not a reply', () => {
    const older = msg({ id: 'r0', receivedAt: '2026-11-30T00:00:00Z' });
    expect(evaluateSentThread([sent, older], LEAD, OWN).replied).toBe(false);
  });

  it('says which message counted, by id and kind, with no address or text', () => {
    const verdict = evaluateSentThread([sent, msg({ id: 'r9' })], LEAD, OWN);
    expect(verdict.why).toEqual(['reply:r9:human_reply:from-lead']);
    expect(JSON.stringify(verdict.why)).not.toContain('@');
  });
});
