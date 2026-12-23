/** ENG-3401: pure rules — which messages count as the lead's reply, and which bounces mean a dead address. */
import { classifyNativeBounce, classifyNativeBounceWithBasis, evaluateSentThread, isAuthenticGmailNotice, plainMailbox, provableFailedRecipients, reportForRecipient } from '../dripNativeMailCheck';
import { plainAddress } from '../strictAddress';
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
    ['another address answering our exact message', { from: 'pat@home.com', headers: { 'in-reply-to': '<out-1@x>' } }, true],
    ['a third party answering a forward of ours (our id only in References)', { from: 'pat@home.com', headers: { 'in-reply-to': '<fwd-1@x>', references: '<out-1@x> <fwd-1@x>' } }, false],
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

  // Keensight, 2026-12-15: Gmail reported 10 of the 27 bounces as "Message blocked" with this Microsoft 365 answer; Microsoft documents this answer as the rejection of a recipient that is not in the tenant.
  it("Microsoft 365's 'Recipient address rejected: Access denied' (5.4.1) is a dead address, even under Gmail's 'Message blocked' heading", () => {
    const blocked = 'Message blocked\nYour message to lead@practice.com has been blocked. See technical details below for more information.\nThe response from the remote server was:\n550 5.4.1 Recipient address rejected: Access denied. AS(201806281) [BN8NAM04FT029.eop-nam04.prod.protection.outlook.com 2026-12-15T04:40:10.123Z 08DE]';
    expect(kind(blocked)).toBe('hard');
    expect(kind('', 'Final-Recipient: rfc822; lead@practice.com\nAction: failed\nStatus: 5.4.1\nDiagnostic-Code: smtp; 550 5.4.1 Recipient address rejected: Access denied. AS(201806281)')).toBe('hard');
  });

  it("a Relay Access Denied 5.4.1 is still not a dead address (the rule is about the recipient's address)", () => {
    expect(kind('550 5.4.1 Relay Access Denied')).toBe('soft');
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
    const copy = msg({ id: 'copy', from: `Owner <${OWN}>`, bodyText: 'a copy of our mail without the SENT label', headers: { 'in-reply-to': '<out-1@x>' } });
    expect(evaluateSentThread([sent, copy], LEAD, OWN).replied).toBe(false);
    expect(evaluateSentThread([sent, copy], LEAD).replied).toBe(true); // without the guard, citing our Message-ID would count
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
    expect(verdict.why).toEqual(['reply:r9:human:from-lead']);
    expect(JSON.stringify(verdict.why)).not.toContain('@');
  });
});

describe('evaluateSentThread: the words of our own subject, bounces on providers that name no recipient', () => {
  const OWN = 'me@x.com';
  const sentWithSubject = (subject: string) => ({ ...sent, subject });

  it("a human reply to a subject that contains an out-of-office phrase is still a reply", () => {
    const subject = "Never miss a call when you're out of the office";
    const reply = msg({ id: 'r1', subject: `Re: ${subject}`, bodyText: 'Yes, call me Friday.' });
    expect(evaluateSentThread([sentWithSubject(subject), reply], LEAD, OWN).replied).toBe(true);
  });

  it('a real automatic reply to that subject is still not a reply', () => {
    const subject = "Never miss a call when you're out of the office";
    const auto = msg({ id: 'a1', subject: `Automatic reply: ${subject}`, bodyText: 'I am away until Monday.' });
    expect(evaluateSentThread([sentWithSubject(subject), auto], LEAD, OWN).replied).toBe(false);
  });

  it('a bounce that names no recipient counts for the lead only when it mentions the lead (Outlook)', () => {
    const base = { from: 'postmaster@outlook.com', subject: 'Undeliverable: Hi', headers: { 'content-type': 'multipart/report; report-type=delivery-status' } };
    const forThem = msg({ ...base, bodyText: 'Your message to jon@theirco.con could not be delivered. 550 5.1.1 RESOLVER.ADR.RecipNotFound' });
    const forLead = msg({ ...base, bodyText: `Your message to ${LEAD} could not be delivered. 550 5.1.1 RESOLVER.ADR.RecipNotFound` });
    expect(evaluateSentThread([sent, forThem], LEAD, OWN).bounce).toBeNull();
    expect(evaluateSentThread([sent, forLead], LEAD, OWN).bounce).toBe('hard');
  });
});

describe('ENG-3401 review: more wording and a hostile report', () => {
  const kind = (bodyText: string, deliveryStatusText?: string) => classifyNativeBounce({ subject: 'Delivery Status Notification (Failure)', bodyText, deliveryStatusText });

  it('a Final-Recipient field followed by hundreds of thousands of blanks is read in linear time', () => {
    const evil = `Reporting-MTA: dns; x\n\nFinal-Recipient:${' '.repeat(400_000)}`;
    const started = Date.now();
    reportForRecipient(evil, LEAD);
    classifyNativeBounce({ subject: 's', bodyText: 'b', deliveryStatusText: evil }, LEAD);
    evaluateSentThread([sent, msg({ id: 'bounce', from: 'mailer-daemon@x.com', subject: 'Delivery Status Notification (Failure)', headers: { 'x-failed-recipients': LEAD }, deliveryStatusText: evil })], LEAD);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('reads at most 64 KB of a delivery report', () => {
    const report = `Final-Recipient: rfc822; ${LEAD}\nStatus: 5.1.1\n` + 'x'.repeat(200_000) + '\nDiagnostic-Code: smtp; 450 4.2.2 mailbox full';
    expect(kind('', report)).toBe('hard'); // the status in the first 64 KB decides; the tail past the cap is not read
  });

  it.each([
    ['554 5.2.0 STOREDRV.Deliver.Exception: ... ', 'soft'],
    ['554 5.4.14 Hop count exceeded - possible mail loop', 'soft'],
    ['550 5.2.1 The email account that you tried to reach is receiving mail at a rate that prevents additional messages from being delivered', 'soft'],
    ['550 5.2.1 The email account that you tried to reach is disabled', 'hard'],
  ])('%s -> %s', (text, expected) => { expect(kind(text)).toBe(expected); });

  it('an Outlook NDR whose "Original message headers" carry spf=pass is not read as a policy refusal', () => {
    const body = 'Your message to lead@contractor.com could not be delivered.\n550 5.1.10 RESOLVER.ADR.RecipientNotFound; Recipient not found by SMTP address lookup\n\nOriginal message headers:\nAuthentication-Results: spf=pass; dkim=pass; dmarc=pass';
    expect(kind(body)).toBe('hard');
  });
});

describe('ENG-3401 review round 4: folded fields, whose address, tags, search hits', () => {
  it('a folded Final-Recipient field is read as one line (`rfc822;` then the address on the next line)', () => {
    const report = 'Reporting-MTA: dns; x\n\nFinal-Recipient: rfc822;\n lead@contractor.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown';
    const b = msg({ id: 'b', from: 'mailer-daemon@x.com', subject: 'Delivery Status Notification (Failure)', bodyText: 'x', deliveryStatusText: report });
    expect(evaluateSentThread([sent, b], LEAD).bounce).toBe('hard');
    const spaced = report.replace('rfc822;\n lead@contractor.com', 'rfc822 ; lead@contractor.com');
    expect(evaluateSentThread([sent, { ...b, deliveryStatusText: spaced }], LEAD).bounce).toBe('hard');
  });

  it("a report that mentions a longer address is not this lead's (ann@acme.com is not in joann@acme.com)", () => {
    const b = msg({ id: 'b', from: 'mailer-daemon@x.com', subject: 'Undeliverable', bodyText: 'Your message to joann@acme.com could not be delivered: 550 5.1.1 user unknown' });
    expect(evaluateSentThread([sent, b], 'ann@acme.com').bounce).toBeNull();
    expect(evaluateSentThread([sent, b], 'joann@acme.com').bounce).toBe('hard');
    const same = msg({ id: 'c', from: 'mailer-daemon@x.com', subject: 'Undeliverable', bodyText: 'Could not deliver to ann@acme.com. 550 5.1.1 user unknown' });
    expect(evaluateSentThread([sent, same], 'ann@acme.com').bounce).toBe('hard');
  });

  it("a gateway's [EXTERNAL] tag does not defeat the protection of our own subject", () => {
    const ooo = msg({ ...sent, id: 'ooo', isCorrelatedSend: true, fromMailbox: true, subject: "Never miss a call when you're out of the office", headers: { 'message-id': '<out-1@x>' } });
    const reply = msg({ id: 'r', subject: "Re: [EXTERNAL] Never miss a call when you're out of the office", bodyText: 'Yes please call me Monday', headers: { 'in-reply-to': '<out-1@x>' } });
    expect(evaluateSentThread([ooo, reply], LEAD).replied).toBe(true);
  });

  it("mail found only by searching for the lead's address does not count when it answers something else or is bulk mail, but a fresh message does", () => {
    const fresh = msg({ id: 'f', subject: 'Please stop emailing me', bodyText: 'Remove me from your list', headers: {} });
    const newsletter = msg({ id: 'n', subject: 'Our weekly update', bodyText: 'Great news this week', headers: { 'list-unsubscribe': '<mailto:x@y.com>' } });
    const otherThread = msg({ id: 'o', subject: 'Re: Invoice', bodyText: 'Paid', headers: { 'in-reply-to': '<elsewhere@y>' } });
    const answer = msg({ id: 'a', subject: 'Different subject', bodyText: 'Thanks, call me', headers: { 'in-reply-to': '<out-1@x>' } });
    const search = (m: ThreadMessage) => evaluateSentThread([sent, m], LEAD, undefined, new Set([m.id])).replied;
    expect(search(fresh)).toBe(true);
    expect(search(newsletter)).toBe(false);
    expect(search(otherThread)).toBe(false);
    expect(search(answer)).toBe(true);
    expect(evaluateSentThread([sent, newsletter], LEAD).replied).toBe(true); // in the conversation itself it still counts
  });

  it('a delivery RECEIPT (Action: delivered) is not a bounce', () => {
    const receipt = msg({ id: 'r', from: 'mailer-daemon@x.com', subject: 'Delivery Status Notification (Success)', bodyText: 'Your message was delivered', deliveryStatusText: `Final-Recipient: rfc822; ${LEAD}\nAction: delivered\nStatus: 2.0.0` });
    expect(evaluateSentThread([sent, receipt], LEAD).bounce).toBeNull();
    const failed = { ...receipt, id: 'f', deliveryStatusText: `Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: 5.1.1` };
    expect(evaluateSentThread([sent, failed], LEAD).bounce).toBe('hard');
  });

  it('the lead named only in the quoted original headers of a bounce for someone else is not the failed recipient', () => {
    const b = msg({ id: 'b', from: 'postmaster@x.com', subject: 'Undeliverable', bodyText: `Your message to sam@corp-typo.com couldn't be delivered. 550 5.1.10 RESOLVER.ADR.RecipientNotFound\n\nOriginal message headers:\nTo: ${LEAD}\nCc: sam@corp-typo.com` });
    expect(evaluateSentThread([sent, b], LEAD).bounce).toBeNull();
  });

  // ENG-3401 AR R4-M2: only a mail program's exact prefix with its colon is subject evidence. A bracket tag with no machine header counts as a reply
  // (the agreed safe failure); with the header a responder sends, it is still dropped.
  it('"[Out of Office]" without a machine header counts (safe failure); with Auto-Submitted it is dropped', () => {
    const ooo = msg({ ...sent, id: 'ooo', isCorrelatedSend: true, fromMailbox: true, subject: 'Step 1', headers: { 'message-id': '<out-1@x>' } });
    const away = msg({ id: 'r', subject: '[Out of Office] Re: Step 1', bodyText: 'I am away until 5 January', headers: { 'in-reply-to': '<out-1@x>' } });
    expect(evaluateSentThread([ooo, away], LEAD).replied).toBe(true);
    const awayAuto = msg({ id: 'r', subject: '[Out of Office] Re: Step 1', bodyText: 'I am away until 5 January', headers: { 'in-reply-to': '<out-1@x>', 'auto-submitted': 'auto-replied' } });
    expect(evaluateSentThread([ooo, awayAuto], LEAD).replied).toBe(false);
  });

  it('a whitespace-only line between two recipients\' blocks still separates them', () => {
    const report = 'Reporting-MTA: dns; x\n\nFinal-Recipient: rfc822; other@x.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown\n \nFinal-Recipient: rfc822; lead@contractor.com\nAction: failed\nStatus: 5.7.1\nDiagnostic-Code: smtp; 550 5.7.1 blocked by policy';
    expect(classifyNativeBounce({ subject: 'Delivery Status Notification (Failure)', bodyText: 'x', deliveryStatusText: report }, LEAD)).toBe('policy');
  });
});

describe('ENG-3401 review round 7', () => {
  it("our own subject, echoed by a bounce, says nothing about why it bounced", () => {
    const b = (subject: string, body: string) => classifyNativeBounce({ subject, bodyText: body, deliveryStatusText: undefined });
    expect(b("Undeliverable: Your website doesn't exist on ChatGPT", '554 5.4.4 Unable to route')).toBe('soft');
    expect(b('Undeliverable: Not blocked by spam filters', '550 5.0.0 User unknown')).toBe('hard');
  });

  it('a localized NDR whose quoted header block names the lead still names the lead only when the report does', () => {
    const b = msg({ id: 'b', from: 'postmaster@x.com', subject: 'Unzustellbar', bodyText: `Ihre Nachricht an sam@corp-typo.com konnte nicht zugestellt werden. 550 5.1.10 RESOLVER.ADR.RecipientNotFound\n\nReceived: from x by y\nTo: ${LEAD}\nCc: sam@corp-typo.com` });
    expect(evaluateSentThread([sent, b], LEAD).bounce).toBeNull();
  });

  it("Exchange's own 'Delivered:' receipt (no status part) is not a bounce", () => {
    const r = msg({ id: 'r', from: 'postmaster@corp.com', subject: 'Delivered: Step 1', bodyText: `Your message has been delivered to the following recipients:\n\n${LEAD}` });
    expect(evaluateSentThread([sent, r], LEAD).bounce).toBeNull();
  });

  it("X-Auto-Response-Suppress and Precedence: list on the lead's own reply do not make it automatic; Auto-Submitted still does", () => {
    const reply = (headers: Record<string, string>) => msg({ id: 'x', headers: { 'in-reply-to': '<out-1@x>', ...headers }, bodyText: 'Not interested, thanks' });
    expect(evaluateSentThread([sent, reply({ 'x-auto-response-suppress': 'DR, RN, NRN, OOF, AutoReply' })], LEAD).replied).toBe(true);
    expect(evaluateSentThread([sent, reply({ precedence: 'list' })], LEAD).replied).toBe(true);
    expect(evaluateSentThread([sent, reply({ 'auto-submitted': 'auto-replied' })], LEAD).replied).toBe(false);
  });

  it('a search-only message with no citation counts only when it is addressed to the sending mailbox', () => {
    const own = 'me@x.com';
    const toUs = msg({ id: 'a', subject: 'Please stop', bodyText: 'Remove me', headers: { to: 'Me <me@x.com>' } });
    const promo = msg({ id: 'p', subject: 'Big sale', bodyText: 'Buy now', headers: { to: 'undisclosed-recipients:;' } });
    expect(evaluateSentThread([sent, toUs], LEAD, own, new Set(['a'])).replied).toBe(true);
    expect(evaluateSentThread([sent, promo], LEAD, own, new Set(['p'])).replied).toBe(false);
  });

  it('"[Extended Out of Office]" without a machine header counts (safe failure, ENG-3401 AR R4-M2)', () => {
    const ooo = msg({ ...sent, id: 'o', isCorrelatedSend: true, fromMailbox: true, subject: 'Step 1', headers: { 'message-id': '<out-1@x>' } });
    const away = msg({ id: 'r', subject: '[Extended Out of Office] Re: Step 1', bodyText: 'I am away until 5 January', headers: { 'in-reply-to': '<out-1@x>' } });
    expect(evaluateSentThread([ooo, away], LEAD).replied).toBe(true);
  });
});

describe('ENG-3401 review round 8', () => {
  const headersReply = (headers: Record<string, string>, body = 'Not interested') => msg({ id: 'x', headers: { 'in-reply-to': '<out-1@x>', ...headers }, bodyText: body });

  it("an auto-responder's markers still drop; Precedence list/bulk and any X-Auto-Response-Suppress are on mail people send and count (ENG-3401 AR)", () => {
    for (const h of [{ precedence: 'auto_reply' }, { precedence: 'junk' }] as Array<Record<string, string>>) {
      expect(evaluateSentThread([sent, headersReply(h)], LEAD).replied).toBe(false);
    }
    for (const h of [{ precedence: 'bulk' }, { 'x-auto-response-suppress': 'All' }] as Array<Record<string, string>>) {
      expect(evaluateSentThread([sent, headersReply(h)], LEAD).replied).toBe(true);
    }
    expect(evaluateSentThread([sent, headersReply({ precedence: 'list' })], LEAD).replied).toBe(true);
    expect(evaluateSentThread([sent, headersReply({ 'x-auto-response-suppress': 'DR, RN, NRN, OOF, AutoReply' })], LEAD).replied).toBe(true);
  });

  it('a fresh message to an alias, a plus-tagged or Gmail-dotted spelling of the mailbox, or another address at its domain counts; one to nobody of ours does not', () => {
    const fresh = (to: string) => msg({ id: 'f', subject: 'Please stop', bodyText: 'Remove me', headers: { to } });
    const found = (to: string, own = 'me@x.com') => evaluateSentThread([sent, fresh(to)], LEAD, own, new Set(['f'])).replied;
    expect(found('sales@x.com')).toBe(true);
    expect(found('Me <me+crm@x.com>')).toBe(true);
    expect(found('first.last@gmail.com', 'firstlast@gmail.com')).toBe(true);
    expect(found('undisclosed-recipients:;')).toBe(false);
    expect(found('someone@acme.com')).toBe(false); // acme.com is not x.com
  });

  it('Exchange Online NDRs from MicrosoftExchange<guid> are daemon mail', () => {
    const b = msg({ id: 'b', from: 'MicrosoftExchange329e71ec88ae4615bbc36ab6ce41109e@corp.onmicrosoft.com', subject: 'Undeliverable: Hello', bodyText: `Delivery has failed to these recipients:\n${LEAD}\n550 5.1.10 RESOLVER.ADR.RecipientNotFound`, headers: { 'in-reply-to': '<out-1@x>' } });
    expect(evaluateSentThread([sent, b], LEAD).bounce).toBe('hard');
    expect(evaluateSentThread([sent, b], LEAD).replied).toBe(false);
  });

  it('a wrapped "Recipient address rejected: Access\ndenied" is still the dead-address answer', () => {
    expect(classifyNativeBounce({ subject: 's', bodyText: '550 5.4.1 Recipient address rejected:\nAccess\ndenied. AS(201806281)', deliveryStatusText: undefined })).toBe('hard');
  });

  it('a Message-ID line before the failed address does not cut the report short', () => {
    const b = msg({ id: 'b', from: 'postmaster@x.com', subject: 'Undeliverable', bodyText: `Message-ID: <abc@x>\nYour message to ${LEAD} could not be delivered. 550 5.1.1 user unknown` });
    expect(evaluateSentThread([sent, b], LEAD).bounce).toBe('hard');
  });
});

describe('ENG-3401 review round 9', () => {
  const fresh = (to: string, over: Partial<ThreadMessage> = {}) => msg({ id: 'f', subject: 'Please stop', bodyText: 'Remove me', headers: { to }, ...over });
  const found = (m: ThreadMessage, own = 'me@x.com', relaxed = false, from = 'me@x.com') =>
    evaluateSentThread([{ ...sent, from }, m], LEAD, own, new Set([m.id]), relaxed).replied;

  it('a long To header with no at-sign is read in linear time (the lead writes it)', () => {
    const t = Date.now();
    expect(found(fresh('<me@x.com> ' + 'a'.repeat(120_000)))).toBe(true); // only the first 8 KB of the header is read
    expect(found(fresh('a'.repeat(120_000)))).toBe(false);
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it("on a mail provider's own domain 'the same domain' means the mailbox itself: a blast to the lead's own address with the owner in Bcc is not a reply", () => {
    expect(found(fresh('joe@gmail.com'), 'owner@gmail.com')).toBe(false);
    expect(found(fresh('owner+crm@gmail.com'), 'owner@gmail.com')).toBe(true);
    expect(found(fresh('o.wner@gmail.com'), 'owner@gmail.com')).toBe(true);
    expect(found(fresh('sales@corp.com'), 'owner@corp.com')).toBe(true); // a company's alias
  });

  it('a send-as address the account writes from counts as the mailbox', () => {
    expect(found(fresh('sales@brand.io'), 'user@corp.com', false, 'Sales <sales@brand.io>')).toBe(true);
    expect(found(fresh('other@brand.io'), 'user@corp.com', false, 'sales@elsewhere.com')).toBe(false);
  });

  it('an enrollment whose early sends were not recorded counts a lead\'s reply to one of them (it cites a message we do not know)', () => {
    const reply = msg({ id: 'r', headers: { 'in-reply-to': '<step-1-unrecorded@x>', to: 'me@x.com' } });
    expect(found(reply)).toBe(false); // a recorded-sends enrollment: a reply to something else is not this email's answer
    expect(found(reply, 'me@x.com', true)).toBe(true);
    const newsletter = msg({ id: 'n', headers: { 'in-reply-to': '<other@x>', 'list-unsubscribe': '<mailto:x@y>', to: 'me@x.com' } });
    expect(found(newsletter, 'me@x.com', true)).toBe(false); // bulk mail still does not count
  });

  it("a bounce for an alias's expansion is not this lead's: Original-Recipient is where it was addressed, Final-Recipient is who it failed for", () => {
    const dsn = msg({
      id: 'd', from: 'MAILER-DAEMON@x.com', subject: 'Undelivered Mail Returned to Sender', headers: { 'in-reply-to': '<out-1@x>', 'content-type': 'multipart/report; report-type=delivery-status' },
      bodyText: 'This is the mail system.', deliveryStatusText: 'Original-Recipient: rfc822; lead@contractor.com\nFinal-Recipient: rfc822; bob@contractor.com\nAction: failed\nStatus: 5.1.1',
    });
    expect(evaluateSentThread([sent, dsn], LEAD).bounce).toBeNull();
    const direct = { ...dsn, deliveryStatusText: 'Final-Recipient: rfc822; lead@contractor.com\nAction: failed\nStatus: 5.1.1' };
    expect(evaluateSentThread([sent, direct], LEAD).bounce).toBe('hard');
  });

  it('a reply to an unrecorded first step that arrived BEFORE the first recorded send still counts for an enrollment whose early sends were not recorded', () => {
    const early = msg({ id: 'e', receivedAt: '2026-12-01T00:00:00Z', headers: { 'in-reply-to': '<step-1-unrecorded@x>', to: 'me@x.com' } });
    const laterSent = { ...sent, receivedAt: '2026-12-10T00:00:00Z' };
    const run = (relaxed: boolean) => evaluateSentThread([laterSent, early], LEAD, 'me@x.com', new Set(['e']), relaxed, Date.parse('2026-11-30T00:00:00Z')).replied;
    expect(run(false)).toBe(false);
    expect(run(true)).toBe(true);
  });

  it.each([
    ['5.4.5', '550 5.4.5 Daily user sending limit exceeded.'],
    ['5.1.90', '550 5.1.90 Daily recipient limit exceeded'],
  ])("a sending-limit bounce (%s) is the sender's, not the recipient's: soft, nothing exits", (status, diag) => {
    const dsn = msg({ id: 'd', from: 'MAILER-DAEMON@x.com', subject: 'Delivery Status Notification (Failure)', headers: { 'in-reply-to': '<out-1@x>', 'content-type': 'multipart/report; report-type=delivery-status' },
      bodyText: 'You have reached a limit for sending mail.', deliveryStatusText: `Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: ${status}\nDiagnostic-Code: smtp; ${diag}` });
    expect(evaluateSentThread([sent, dsn], LEAD).bounce).toBe('soft');
  });

  it.each([
    "Interested, but I'm out of the office until Jan 5, call me then",
    'Remove me. Is this some auto-reply bot?',
  ])('out-of-office wording in the body of a lead\'s own reply does not hide it: %s', (body) => {
    expect(evaluateSentThread([sent, msg({ id: 'r', bodyText: body, headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
  });

  it('an out-of-office SUBJECT or an auto header still marks it automatic', () => {
    expect(evaluateSentThread([sent, msg({ id: 'r', subject: 'Automatic reply: Hi', bodyText: "I'm out of the office until Jan 5", headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(false);
    expect(evaluateSentThread([sent, msg({ id: 'r', bodyText: "I'm out of the office", headers: { 'in-reply-to': '<out-1@x>', 'auto-submitted': 'auto-replied' } })], LEAD).replied).toBe(false);
  });

  it('a read receipt is automatic', () => {
    const rr = msg({ id: 'r', subject: 'Read: Hi', bodyText: 'Your message was read', headers: { 'in-reply-to': '<out-1@x>', 'content-type': 'multipart/report; report-type=disposition-notification' } });
    expect(evaluateSentThread([sent, rr], LEAD).replied).toBe(false);
  });

  it.each(['5.4.317', '5.4.300', '5.4.7', '5.4.6', '5.2.121', '5.2.122'])('an expired-in-queue or receive-limit status (%s) is soft, not a dead address and not unknown', (status) => {
    const dsn = msg({ id: 'd', from: 'MAILER-DAEMON@x.com', subject: 'Undeliverable', headers: { 'in-reply-to': '<out-1@x>', 'content-type': 'multipart/report; report-type=delivery-status' },
      bodyText: 'x', deliveryStatusText: `Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: ${status}` });
    expect(evaluateSentThread([sent, dsn], LEAD).bounce).toBe('soft');
  });

  it('a gateway prefix we do not know (EXTERNAL:, Odp:) does not turn our own subject wording into out-of-office evidence', () => {
    const ooo = { ...sent, subject: "Never miss a call when you're out of the office" };
    for (const subject of ["Re: EXTERNAL: Never miss a call when you're out of the office", "Odp: Never miss a call when you're out of the office", "*EXTERNAL* Re: Never miss a call when you're out of the office"]) {
      expect(evaluateSentThread([ooo, msg({ id: 'r', subject, bodyText: 'Please call me', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
    }
    // ...while a real automatic subject in front of ours still is one
    expect(evaluateSentThread([ooo, msg({ id: 'r', subject: "Automatic reply: Never miss a call when you're out of the office", bodyText: "I'm away", headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(false);
  });

  it('a From written as `"Jane <Front Desk>" <jane@x.com>` or with a trailing comment is read as the address', () => {
    expect(evaluateSentThread([sent, msg({ id: 'r', from: '"Lead <Front Desk>" <lead@contractor.com>', bodyText: 'Call me', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
    expect(evaluateSentThread([sent, msg({ id: 'r', from: 'lead@contractor.com (Pat)', bodyText: 'Call me' })], LEAD).replied).toBe(true);
  });

  it('a long run of white space in a From or a notice body costs linear time (the lead writes both)', () => {
    const t = Date.now();
    const from = `lead@contractor.com (a${' '.repeat(200_000)}b)`;
    expect(evaluateSentThread([sent, msg({ id: 'r', from, bodyText: 'Call me', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
    const dsn = msg({ id: 'd', from: 'MAILER-DAEMON@x.com', subject: 'Undeliverable', headers: { 'in-reply-to': '<out-1@x>', 'content-type': 'multipart/report; report-type=delivery-status' },
      bodyText: 'x', deliveryStatusText: `Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: 5.4.1\nDiagnostic-Code: smtp; 550 5.4.1 Recipient address rejected${' '.repeat(200_000)}x` });
    evaluateSentThread([sent, dsn], LEAD);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it('our own subject\'s words are taken out; only a mail program\'s exact prefix with its colon is subject evidence (ENG-3401 AR R4-M2)', () => {
    const oursOoo = { ...sent, subject: "Never miss a call when you're out of the office" };
    const reply = (subject: string) => evaluateSentThread([oursOoo, msg({ id: 'r', subject, bodyText: 'Please call me', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied;
    expect(reply("Re: Never miss a call when you're out of the office [SEC=OFFICIAL]")).toBe(true);
    expect(reply("Automatic reply: Never miss a call when you're out of the office")).toBe(false);
    // A trailing "(Automatic reply)" tag is not a mail program's prefix: with no header it counts (safe failure).
    expect(reply("Re: Never miss a call when you're out of the office (Automatic reply)")).toBe(true);
    // "Out of office hours" with ours "Office hours" is not a prefix with a colon either.
    const oursHours = { ...sent, subject: 'Office hours' };
    expect(evaluateSentThread([oursHours, msg({ id: 'r', subject: 'Out of office hours', bodyText: 'x', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
    expect(evaluateSentThread([oursHours, msg({ id: 'r', subject: 'Out of Office: Office hours', bodyText: 'x', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(false);
  });

  it.each([
    'Out of office until Monday - interested though', 'On vacation, but yes call me', "I'm out of the office but interested", 'Re: Quick q (on leave till Mon)',
  ])('ENG-3401 AR R4-M2: a person\'s subject %j is a reply: the sequence ends', (subject) => {
    expect(evaluateSentThread([sent, msg({ id: 'r', subject, bodyText: 'x', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
  });

  it('From shapes: a mailto or a name in angle brackets after the address does not replace it', () => {
    expect(evaluateSentThread([sent, msg({ id: 'r', from: 'Pat <lead@contractor.com> (<Front desk>)', bodyText: 'Call me' })], LEAD).replied).toBe(true);
    expect(evaluateSentThread([sent, msg({ id: 'r', from: 'Pat <lead@contractor.com> <mailto:lead@contractor.com>', bodyText: 'Call me' })], LEAD).replied).toBe(true);
  });

  it('a trailing comment never replaces the address, and a subject that STARTS with ours then goes on is the sender\'s own sentence', () => {
    expect(evaluateSentThread([sent, msg({ id: 'r', from: 'Pat <lead@contractor.com> (via <me@x.com>)', bodyText: 'Call me' })], LEAD, 'me@x.com').replied).toBe(true);
    // ENG-3401 AR R4-M2: with no header and no mail-program prefix, "Out of office until Jan 5" counts (safe failure).
    const oursOoo = { ...sent, subject: 'Out of office' };
    expect(evaluateSentThread([oursOoo, msg({ id: 'r', subject: 'Out of office until Jan 5', bodyText: 'x', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
  });

  it('a gateway-prefixed reply that continues our own words, and tags after our subject, count with no header (ENG-3401 AR R4-M2)', () => {
    const oursOoo = { ...sent, subject: 'Out of office' };
    expect(evaluateSentThread([oursOoo, msg({ id: 'r', subject: 'Re: Out of office until Jan 5', bodyText: 'x', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
    expect(evaluateSentThread([oursOoo, msg({ id: 'r1', subject: 'Re: Out of office until Jan 5', bodyText: 'x', headers: { 'in-reply-to': '<out-1@x>', 'auto-submitted': 'auto-replied' } })], LEAD).replied).toBe(false);
    expect(evaluateSentThread([oursOoo, msg({ id: 'r2', subject: 'Re: Out of office [SEC=OFFICIAL]', bodyText: 'Call me', headers: { 'in-reply-to': '<out-1@x>' } })], LEAD).replied).toBe(true);
  });
});

describe('our own subject is never read as the reason (it would mark a live lead do-not-contact)', () => {
  const SUBJECT = "Your website doesn't exist on ChatGPT";
  const exchangeBody = (diag: string) => `Your message to Pat Contractor couldn't be delivered.\n\n${diag}\n\nOriginal Message Details\nCreated Date: 12/17/2026\nSender Address: me@ourco.com\nRecipient Address: pat@contractor.com\nSubject: ${SUBJECT}\n\nError Details\nReason: ${diag}`;
  const kind = (diag: string, sentSubject?: string) =>
    classifyNativeBounceWithBasis({ subject: `Undeliverable: ${SUBJECT}`, bodyText: exchangeBody(diag), deliveryStatusText: '' }, 'pat@contractor.com', sentSubject);

  it('a content refusal of an email whose subject says "doesn\'t exist" is not a dead address, with or without the subject passed in', () => {
    expect(kind('554 5.6.0 Message rejected due to content restrictions').kind).not.toBe('hard');
    expect(kind('554 5.6.0 Message rejected due to content restrictions', SUBJECT.toLowerCase()).kind).not.toBe('hard');
    expect(kind('554 5.4.4 Unable to route', SUBJECT.toLowerCase())).toEqual({ kind: 'soft', byCode: false });
  });

  it('a real missing recipient is still hard, and says it rests on the status code', () => {
    const r = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: 'Delivery has failed', deliveryStatusText: 'Final-Recipient: rfc822; pat@contractor.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 RESOLVER.ADR.RecipNotFound; not found' }, 'pat@contractor.com', SUBJECT.toLowerCase());
    expect(r).toEqual({ kind: 'hard', byCode: true });
    expect(kind('550 5.1.1 RESOLVER.ADR.RecipNotFound; not found', SUBJECT.toLowerCase())).toEqual({ kind: 'hard', byCode: false }); // the same words with no report that names the lead: not proof
  });
});

describe('what a hard bounce rests on (only a status code is written down as do-not-contact)', () => {
  const basis = (bodyText: string, deliveryStatusText = '') => classifyNativeBounceWithBasis({ subject: 'Undeliverable: Hi', bodyText, deliveryStatusText });

  it.each([
    ['550 5.1.1 The email account that you tried to reach does not exist', true],
    ['550 5.1.10 RESOLVER.ADR.RecipientNotFound', true],
    ['550 5.4.1 Recipient address rejected: Access denied', true], // Microsoft's directory-based edge blocking
    ['550 5.4.1 the address does not exist here', false], // a routing code that is hard only through words
    ['550 No such user here', false], // no code: words only
    ['smtp; 550 user unknown', false],
  ])('%s -> by code: %s', (text, byCode) => {
    const r = basis(text);
    expect(r.kind).toBe('hard');
    expect(r.byCode).toBe(byCode);
  });

  it.each([
    ['a version number in a quoted body next to a generic server code', 'We cannot deliver. > your site still runs WordPress 5.2.1', 'Status: 5.0.0\nDiagnostic-Code: smtp; 554 Message rejected as spam'],
    ['a clause number in an Outlook-style body with no status part', "554 5.6.0 Message rejected due to content restrictions. see clause 5.1.2 of the proposal", ''],
  ])('%s is not a status code (never proven)', (_name, body, status) => {
    const r = basis(body, status);
    expect(r.byCode).toBe(false);
  });

  it("another recipient's status in the same notice does not prove THIS lead dead", () => {
    const report = 'Final-Recipient: rfc822; pat@contractor.com\nStatus: 5.0.0\nDiagnostic-Code: smtp; 554 refused\n\nFinal-Recipient: rfc822; lee@x.com\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown';
    const r = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: 'Failed for pat@contractor.com and lee@x.com: 550 5.1.1 user unknown', deliveryStatusText: report }, 'pat@contractor.com');
    expect(r.byCode).toBe(false);
  });

  it('a curly apostrophe or a wrapped line in our echoed subject is removed too', () => {
    const r = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: 'Message rejected due to content restrictions\nOriginal Message Details\nReason: Your website doesn’t\nexist on ChatGPT', deliveryStatusText: '' }, 'pat@contractor.com', "your website doesn't exist on chatgpt");
    expect(r.kind).not.toBe('hard');
  });

  it('evaluateSentThread reports a bounce as proven only when it rests on a status code', () => {
    const sent = { id: 's', isCorrelatedSend: true, fromMailbox: true, from: 'me@ourco.com', subject: 'Hi', headers: { 'message-id': '<out@x>' }, bodyText: 'hello', receivedAt: '2026-12-01T10:00:00Z', labelIds: ['SENT'] } as any;
    const dsn = (status: string, diag: string) => ({ id: 'b', isCorrelatedSend: false, fromMailbox: false, from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: 'Delivery Status Notification (Failure)', headers: {}, bodyText: '', receivedAt: '2026-12-01T10:05:00Z', labelIds: ['INBOX'], toHeaders: ['me@ourco.com'], authenticationResults: 'mx.google.com; dkim=pass header.i=@googlemail.com header.s=x', deliveryStatusText: `Final-Recipient: rfc822; pat@contractor.com\nAction: failed\nStatus: ${status}\nDiagnostic-Code: smtp; ${diag}` } as any);
    expect(evaluateSentThread([sent, dsn('5.1.1', '550 5.1.1 user unknown')], 'pat@contractor.com')).toMatchObject({ bounce: 'hard', bounceProven: true });
    const textOnly = evaluateSentThread([sent, dsn('5.0.0', '550 user unknown')], 'pat@contractor.com');
    expect(textOnly.bounce).toBe('hard');
    expect(textOnly.bounceProven).toBeUndefined();
  });
});

describe('only Gmail\'s own notice can write a lead off', () => {
  const ME = ['me@ourco.com'];
  const ok = { from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', labelIds: ['INBOX'], toHeaders: ['Me <me@ourco.com>'], authenticationResults: 'mx.google.com; dkim=pass header.i=@googlemail.com header.s=x; spf=pass' };

  it('accepts a notice from Google\'s bounce address that passed DKIM for googlemail.com in Google\'s own first Authentication-Results header', () => {
    expect(isAuthenticGmailNotice(ok, ME)).toBe(true);
  });

  it.each([
    ['another sender', { ...ok, from: 'postmaster@attacker.example' }],
    ['a lookalike display name', { ...ok, from: 'mailer-daemon@googlemail.com.attacker.example' }],
    ['a notice in Spam', { ...ok, labelIds: ['SPAM'] }],
    ['a notice in Trash', { ...ok, labelIds: ['TRASH', 'INBOX'] }],
    ['no authentication header', { ...ok, authenticationResults: undefined }],
    ['a header that Google did not write first', { ...ok, authenticationResults: 'attacker.example; dkim=pass header.i=@googlemail.com' }],
    ['a failed DKIM', { ...ok, authenticationResults: 'mx.google.com; dkim=fail header.i=@googlemail.com' }],
    ['DKIM passed for another domain', { ...ok, authenticationResults: 'mx.google.com; dkim=pass header.i=@attacker.example' }],
    ['a DKIM domain that only STARTS with googlemail.com', { ...ok, authenticationResults: 'mx.google.com; dkim=pass header.i=@googlemail.com.attacker.example; spf=pass' }],
    ['"dkim=pass header.i=@googlemail.com" only inside another result (an SPF mailfrom text)', { ...ok, authenticationResults: 'mx.google.com; spf=pass (google.com: domain of dkim=passheader.i=googlemail.com@attacker.example designates 1.2.3.4) smtp.mailfrom=dkim=pass header.i=@googlemail.com' }],
    ['the bounce address inside a comment, with the real sender after it', { ...ok, from: '(<mailer-daemon@googlemail.com>) postmaster@attacker.example' }],
    ['the bounce address in a trailing comment', { ...ok, from: 'postmaster@attacker.example (<mailer-daemon@googlemail.com>) (x)' }],
    ['two addresses', { ...ok, from: 'Mail <mailer-daemon@googlemail.com>, postmaster@attacker.example' }],
      ['a genuine notice that was addressed to someone else and sent on to us unchanged (a replay: the DKIM signature stays valid)', { ...ok, toHeaders: ['eve@other.example'] }],
    ['no To header', { ...ok, toHeaders: [] }],
    ['two To headers', { ...ok, toHeaders: ['me@ourco.com', 'me@ourco.com'] }],
    ['a To header with two addresses', { ...ok, toHeaders: ['me@ourco.com, eve@other.example'] }],
    ['a To header with our address only in a display name', { ...ok, toHeaders: ['"me@ourco.com" <eve@other.example>'] }],
    ['a quoted local part that contains our address (it is Eve\'s own mailbox)', { ...ok, toHeaders: ['"x<me@ourco.com>"@evil.example'] }],
    ['a quoted local part with our address between words', { ...ok, toHeaders: ['"a me@ourco.com b"@evil.example'] }],
    ['a comment around our address', { ...ok, toHeaders: ['eve@other.example (me@ourco.com)'] }],
  ])('refuses %s', (_name, m) => expect(isAuthenticGmailNotice(m as any, ME)).toBe(false));

  it('refuses everything when nobody is known to have been the sender of the email the notice is about', () => {
    expect(isAuthenticGmailNotice(ok, [])).toBe(false);
  });

  it('accepts a notice addressed to the From of the email it is about (a send-as address), in any case', () => {
    expect(isAuthenticGmailNotice({ ...ok, toHeaders: ['Sales Team <SALES@ourco.com>'] }, ['Sales <sales@ourco.com>'])).toBe(true);
  });

  it.each(['mailer-daemon@googlemail.com', 'MAILER-DAEMON@GOOGLEMAIL.COM', '"Mail Delivery Subsystem" <mailer-daemon@googlemail.com>', 'Mail Delivery Subsystem <Mailer-Daemon@googlemail.com>'])('accepts the From %j', (from) => {
    expect(isAuthenticGmailNotice({ ...ok, from }, ME)).toBe(true);
  });

  it('a hard bounce from anyone else is still a hard bounce for the enrollment but is never proven', () => {
    const sent = { id: 's', isCorrelatedSend: true, fromMailbox: true, from: 'me@ourco.com', subject: 'Hi', headers: { 'message-id': '<out@x>' }, bodyText: 'hello', receivedAt: '2026-12-01T10:00:00Z', labelIds: ['SENT'] } as any;
    const dsn = (over: Record<string, unknown>) => ({ id: 'b', isCorrelatedSend: false, fromMailbox: false, ...ok, subject: 'Delivery Status Notification (Failure)', headers: {}, bodyText: '', receivedAt: '2026-12-01T10:05:00Z', deliveryStatusText: 'Final-Recipient: rfc822; pat@contractor.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown', ...over }) as any;
    expect(evaluateSentThread([sent, dsn({})], 'pat@contractor.com')).toMatchObject({ bounce: 'hard', bounceProven: true });
    const forged = evaluateSentThread([sent, dsn({ from: 'postmaster@attacker.example' })], 'pat@contractor.com');
    expect(forged.bounce).toBe('hard');
    expect(forged.bounceProven).toBeUndefined();
  });
});

describe('a refusal of OUR sender address says nothing about the recipient', () => {
  it('Exim sender callout quoting a 5.1.1 for our own address is a policy refusal, not a dead recipient', () => {
    const report = 'Final-Recipient: rfc822; pat@contractor.com\nAction: failed\nStatus: 5.0.0\nDiagnostic-Code: smtp; 550-Verification failed for <me@ourco.com>\n 550-Called: 192.0.2.10\n 550-Sent: RCPT TO:<me@ourco.com>\n 550-Response: 550 5.1.1 <me@ourco.com>: Recipient address rejected: User unknown\n 550 Sender verify failed';
    expect(classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: '', deliveryStatusText: report }, 'pat@contractor.com')).toEqual({ kind: 'policy', byCode: false });
  });
});

describe('details of the classifier that decide whether a lead is written off', () => {
  it('"verification failed for <the lead>" is not a sender callout (it is about the recipient), while one about another address is', () => {
    const body = (about: string) => `Message rejected. verification failed for <${about}>. 550 5.1.1 user unknown`;
    expect(classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: body('pat@contractor.com'), deliveryStatusText: '' }, 'pat@contractor.com')).toMatchObject({ kind: 'hard' });
    expect(classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: body('me@ourco.com'), deliveryStatusText: '' }, 'pat@contractor.com')).toEqual({ kind: 'policy', byCode: false });
  });

  it('a one-word subject never deletes words from the server\'s own text (an "Address" subject must not turn "Recipient address rejected: Access denied" soft)', () => {
    const report = 'Final-Recipient: rfc822; pat@contractor.com\nAction: failed\nStatus: 5.4.1\nDiagnostic-Code: smtp; 550 5.4.1 Recipient address rejected: Access denied';
    const r = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: '550 5.4.1 Recipient address rejected: Access denied', deliveryStatusText: report }, 'pat@contractor.com', 'address');
    expect(r).toEqual({ kind: 'hard', byCode: true });
    const r2 = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: '550 5.4.1 Recipient address rejected: Access denied', deliveryStatusText: report }, 'pat@contractor.com', 'access');
    expect(r2).toEqual({ kind: 'hard', byCode: true });
  });
});

describe('a notice only proves a lead dead through a delivery-status block that names that lead', () => {
  const genuine5 = (to: string, report: string) => classifyNativeBounceWithBasis({ subject: 'Delivery Status Notification (Failure)', bodyText: '', deliveryStatusText: report }, to);

  it('a block that names the lead and says 5.1.1 proves it', () => {
    expect(genuine5('pat@contractor.com', 'Final-Recipient: rfc822; pat@contractor.com\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown')).toEqual({ kind: 'hard', byCode: true });
  });

  it('another recipient\'s 5.1.1 does not prove this lead: its name is only in a header, not in a block of the report', () => {
    // A genuine report about somebody else's dead address; the lead was added to X-Failed-Recipients (which failedRecipients reads) but no block names the lead.
    const r = genuine5('pat@contractor.com', 'Final-Recipient: rfc822; nobody@evil.example\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown');
    expect(r.kind).toBe('hard');
    expect(r.byCode).toBe(false);
  });

  it('a status code that only follows an SMTP reply code in the body, with no delivery-status block, is not proof either', () => {
    const r = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: 'Remote server said: 550 5.1.1 user unknown', deliveryStatusText: '' }, 'pat@contractor.com');
    expect(r.kind).toBe('hard');
    expect(r.byCode).toBe(false);
  });

  it('a carriage return, line or paragraph separator inside report text does not start a new field', () => {
    const forged = 'Action: failed\nStatus: 5.0.0\nDiagnostic-Code: smtp; 554 blocked\rFinal-Recipient: rfc822; pat@contractor.com\u2028Status: 5.1.1';
    expect(genuine5('pat@contractor.com', forged).byCode).toBe(false);
  });
});

describe('strict address reading in the proof path', () => {
  it.each([
    ['pat@contractor.com', 'pat@contractor.com'],
    ['Pat <Pat@Contractor.com>', 'pat@contractor.com'],
    ['"Pat O\'Brien" <pat@contractor.com>', 'pat@contractor.com'],
    ['  "Sales Team" <sales@ourco.com> ', 'sales@ourco.com'],
  ])('plainMailbox reads %j', (value, expected) => expect(plainMailbox(value)).toBe(expected));

  it.each([
    '"x<victim@live.example>"@evil.example',
    '"a victim@live.example b"@evil.example',
    'a@b.com, c@d.com',
    'Pat <a@b.com> (c@d.com)',
    'victim@live.example <eve@evil.example>',
    ' '.repeat(1988) + 'me@ourco.com.evil.example',
    '<a@b.com> <c@d.com>',
    '',
  ])('plainMailbox refuses %j', (value) => expect(plainMailbox(value)).toBeNull());

  it('plainMailbox and plainAddress answer in linear time on hostile input of every length up to the cap (long runs of blanks, with and without an address, line ends, brackets)', () => {
    const shapes = (n: number) => [
      ' '.repeat(n), `a${' '.repeat(n)}`, `${' '.repeat(n)}a`, `<${' '.repeat(n)}`, `"${' '.repeat(n)}`, `x@y.com${' '.repeat(n)}z`, `${'\t'.repeat(n)}x@y.com${' \r\n'.repeat(n)}`,
      `${' '.repeat(n)}me@ourco.com`, `Name <x@y.com>${' '.repeat(n)}`, `${'<'.repeat(n)}`, `${'a '.repeat(n)}`,
    ];
    const started = Date.now();
    for (const n of [500, 1000, 1500, 1999]) for (const value of shapes(n)) { plainMailbox(value); plainAddress(value); }
    expect(Date.now() - started).toBeLessThan(500);
    expect(plainMailbox(`${' \t'.repeat(900)}pat@contractor.com${'\r\n '.repeat(50)}`)).toBe('pat@contractor.com'); // the blanks around a plain address are still allowed
  });

  const notice = (over: Record<string, unknown>) => ({ id: 'n', isCorrelatedSend: false, fromMailbox: false, from: 'x', subject: 's', headers: {}, bodyText: '', ...over }) as any;

  it('provableFailedRecipients takes only plainly written addresses from Final-Recipient and X-Failed-Recipients', () => {
    expect(provableFailedRecipients(notice({ deliveryStatusText: 'Final-Recipient: rfc822; Pat@Contractor.com\nAction: failed', headers: { 'x-failed-recipients': 'lee@x.com, Kim <kim@y.com>' } }))).toEqual(['pat@contractor.com', 'lee@x.com', 'kim@y.com']);
    expect(provableFailedRecipients(notice({ deliveryStatusText: 'Final-Recipient: rfc822; "x<victim@live.example>"@evil.example\nAction: failed', headers: { 'x-failed-recipients': '"x<victim@live.example>"@evil.example' } }))).toEqual([]);
  });

  it('a block whose Original-Recipient is the lead but whose Final-Recipient is someone else cannot supply the lead\'s status code', () => {
    const report = 'Original-Recipient: rfc822; pat@contractor.com\nFinal-Recipient: rfc822; nobody@evil.example\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown';
    const r = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: '', deliveryStatusText: report }, 'pat@contractor.com');
    expect(r.byCode).toBe(false);
  });

  it('a co-recipient\'s "access denied" words in the body cannot make this lead\'s own 5.4.1 a proven dead address', () => {
    const report = 'Final-Recipient: rfc822; pat@contractor.com\nAction: failed\nStatus: 5.4.1\nDiagnostic-Code: smtp; 554 5.4.1 Unable to route';
    const r = classifyNativeBounceWithBasis({ subject: 'Undeliverable', bodyText: 'lee@x.com: 550 5.4.1 Recipient address rejected: Access denied', deliveryStatusText: report }, 'pat@contractor.com');
    expect(r.byCode).toBe(false);
  });
});

describe('look-alike and invisible characters never make a different address the lead', () => {
  const victim = (report: string) => classifyNativeBounceWithBasis({ subject: 'Delivery Status Notification (Failure)', bodyText: '', deliveryStatusText: report }, 'victim@live.example');
  const dead = (who: string) => `Final-Recipient: rfc822; ${who}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown`;

  it.each([['a leading no-break space', '\u00A0victim@live.example'], ['a trailing no-break space', 'victim@live.example\u00A0'], ['a leading BOM', '\uFEFFvictim@live.example'], ['a leading NEXT LINE', '\u0085victim@live.example'], ['an ideographic space', '\u3000victim@live.example']])('%s is a different address: it proves nothing', (_n, who) => {
    expect(victim(dead(who)).byCode).toBe(false);
  });

  it('the Kelvin sign is not a k: `\u212Aevin@x.com` is not `kevin@x.com`', () => {
    const r = classifyNativeBounceWithBasis({ subject: 'x', bodyText: '', deliveryStatusText: dead('\u212Aevin@x.com') }, 'kevin@x.com');
    expect(r.byCode).toBe(false);
    expect(plainMailbox('\u212Aevin@x.com')).toBeNull();
    expect(plainMailbox('\u00A0victim@x.com')).toBeNull();
    expect(plainMailbox(' victim@x.com\t')).toBe('victim@x.com');
  });

  it('a block that is not `Action: failed`, or whose FIRST status code is generic, proves nothing, even when a later number looks like a dead-address code', () => {
    const base = (action: string, status: string, diag: string) => `Final-Recipient: rfc822; victim@live.example\nAction: ${action}\nStatus: ${status}\nDiagnostic-Code: smtp; ${diag}`;
    expect(victim(base('delayed', '5.1.1', '550 5.1.1 user unknown')).byCode).toBe(false);
    expect(victim(base('failed', '5.6.0', '554 5.6.0 rejected by scanner v5.2.1')).byCode).toBe(false);
    expect(victim(base('failed', '5.1.1', '550 5.1.1 user unknown')).byCode).toBe(true);
  });
});

describe('only the lead\'s own report block can prove it dead', () => {
  const EVIL = '"x<victim@live.example>"@evil.example';
  const victim = (report: string) => classifyNativeBounceWithBasis({ subject: 'Delivery Status Notification (Failure)', bodyText: '', deliveryStatusText: report }, 'victim@live.example');
  const own = 'Final-Recipient: rfc822; victim@live.example\nAction: failed\nStatus: 5.6.0\nDiagnostic-Code: smtp; 554 5.6.0 Message rejected due to content restrictions';
  const eves = `Final-Recipient: rfc822; ${EVIL}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown`;

  it('a quoted co-recipient whose local part holds the lead\'s address cannot supply the lead\'s 5.1.1 (either block order)', () => {
    expect(victim(`${own}\n\n${eves}`).byCode).toBe(false);
    expect(victim(`${eves}\n\n${own}`).byCode).toBe(false);
  });

  it('the same notice with the lead\'s own block saying 5.1.1 does prove it', () => {
    const ownDead = 'Final-Recipient: rfc822; victim@live.example\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown';
    expect(victim(`${eves}\n\n${ownDead}`)).toEqual({ kind: 'hard', byCode: true });
  });

  it('a Final-Recipient value that continues after a space-like character (BOM, no-break space) is not the lead\'s address', () => {
    for (const ws of ['\uFEFF', '\u00A0']) {
      const report = `Final-Recipient: rfc822; victim@live.example${ws}.evil.example\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown`;
      expect(victim(report).byCode).toBe(false);
    }
  });

  it('two blocks that both name the lead, or one block with two Final-Recipient fields, prove nothing (ambiguous)', () => {
    const dead = 'Final-Recipient: rfc822; victim@live.example\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown';
    expect(victim(`${dead}\n\n${dead}`).byCode).toBe(false);
    expect(victim(`Final-Recipient: rfc822; victim@live.example\nFinal-Recipient: rfc822; other@x.com\nAction: failed\nStatus: 5.1.1`).byCode).toBe(false);
  });

  it('a notice addressed to the primary mailbox is accepted for a send-as alias when that mailbox is among the expected addresses', () => {
    const ok2 = { from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', labelIds: ['INBOX'], toHeaders: ['me@gmail.com'], authenticationResults: 'mx.google.com; dkim=pass header.i=@googlemail.com header.s=x' };
    expect(isAuthenticGmailNotice(ok2, ['Sales <sales@ourco.com>'])).toBe(false);
    expect(isAuthenticGmailNotice(ok2, ['Sales <sales@ourco.com>', 'me@gmail.com'])).toBe(true);
  });
});

describe('hostile long values are read in linear time', () => {
  const started = () => process.hrtime.bigint();
  const ms = (t0: bigint) => Number(process.hrtime.bigint() - t0) / 1e6;
  const LONG = `a${' '.repeat(60_000)}b`;

  it('plainAddress, plainMailbox and plainMailboxList refuse a 60,000-space value at once', () => {
    const t0 = started();
    expect(plainMailbox(LONG)).toBeNull();
    expect(plainMailbox(`${' '.repeat(60_000)}x@y.com${' '.repeat(60_000)}`)).toBeNull();
    expect(plainMailbox(`x@y.com${' '.repeat(1_990)}z`)).toBeNull();
    expect(ms(t0)).toBeLessThan(500);
  });

  it('a Final-Recipient or X-Failed-Recipients value with a long run of spaces is read in linear time through both readers', () => {
    const t0 = started();
    const m = { id: 'n', isCorrelatedSend: false, fromMailbox: false, from: 'x', subject: 's', headers: { 'x-failed-recipients': LONG }, bodyText: '', deliveryStatusText: `Final-Recipient: rfc822; ${LONG}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown` } as any;
    expect(provableFailedRecipients(m)).toEqual([]);
    expect(classifyNativeBounceWithBasis(m, 'a@b.com').byCode).toBe(false);
    expect(ms(t0)).toBeLessThan(500);
  });
});


describe('ENG-3401 AR: the sequence\'s own exit on reply, through the shared classifier', () => {
  const OWN = 'me@x.com';
  const counts = (over: Partial<ThreadMessage>) => evaluateSentThread([sent, msg({ id: 'r', ...over })], LEAD, OWN).replied;

  it.each<[string, Partial<ThreadMessage>, boolean]>([
    ['edge case 1: an out-of-office in a language on no list, with Auto-Submitted', { subject: 'Automatikus válasz: Hi', bodyText: 'Január 5-ig szabadságon vagyok.', headers: { 'auto-submitted': 'auto-replied' } }, false],
    ['edge case 2: the same with no header (counted)', { subject: 'Automatikus válasz: Hi', bodyText: 'Január 5-ig szabadságon vagyok.' }, true],
    ['edge case 3: a line typed above an automatic reply: the header wins', { bodyText: 'Yes, call me.\n\nI am out of the office.', headers: { 'auto-submitted': 'auto-replied' } }, false],
    ['edge case 7: "I\'m out of the office but interested" (counted)', { bodyText: "I'm out of the office until Jan 5, but interested." }, true],
    ['a body-only automatic reply from the lead (counted, as before)', { bodyText: 'This is an automatic reply. I am away.' }, true],
    ['edge case 8: a calendar accept from the lead, even with automatic-reply headers (D7)', { subject: 'Accepted: Intro call', bodyText: 'Lead has accepted this invitation.', headers: { 'auto-submitted': 'auto-generated', 'x-auto-response-suppress': 'All' } }, true],
    ['a calendar decline (D7)', { subject: 'Declined: Intro call', bodyText: '', headers: { 'content-type': 'multipart/alternative; boundary=b' } }, true],
    ['edge case 9: a "Read:" receipt with no text', { subject: 'Read: Hi', bodyText: '' }, false],
    ['a "Read:" receipt with Outlook\'s plain text', { subject: 'Read: Hi', bodyText: 'Your message\n\n  To: Lead\n  Subject: Hi\n\nwas read on 12/2/2026 9:05 AM.' }, false],
    ['an empty reply without a receipt subject (unknown, counted)', { bodyText: '' }, true],
    ['Return-Path: <> (no real sample yet: not evidence)', { headers: { 'return-path': '<>' } }, true],
    ['Precedence: bulk (Mailman puts it on list posts: counted)', { headers: { precedence: 'bulk' } }, true],
    ['X-Auto-Response-Suppress: All (helpdesks and CRMs put it on mail people send: counted)', { headers: { 'x-auto-response-suppress': 'All' } }, true],
    ['Auto-Submitted: no (comment), twice', { headers: { 'auto-submitted': ['no (sent by Pat)', 'No'] } }, true],
    ['a Google Group copy of the lead\'s reply (Precedence: list, counted)', { headers: { precedence: 'list' } }, true],
    ['Outlook\'s ordinary X-Auto-Response-Suppress (counted)', { headers: { 'x-auto-response-suppress': 'DR, RN, NRN, OOF, AutoReply' } }, true],
    ['a Swedish automatic-reply subject (no real sample yet, not on the list: counted)', { subject: 'Automatiskt svar: Hi', bodyText: 'Jag är borta.' }, true],
  ])('%s', (_n, over, expected) => expect(counts(over)).toBe(expected));

  it('edge case 4: a bounce that also reads like an out-of-office is a bounce, not an automatic reply', () => {
    const dsn = msg({ id: 'b', from: 'mailer-daemon@googlemail.com', subject: 'Automatic reply: Delivery Status Notification (Failure)', headers: { 'x-failed-recipients': LEAD, 'auto-submitted': 'auto-replied' }, deliveryStatusText: 'Action: failed\nStatus: 5.1.1' });
    expect(evaluateSentThread([sent, dsn], LEAD, OWN)).toMatchObject({ replied: false, bounce: 'hard' });
  });

  it('edge case 6: a colleague forwarding our email (not answering it) is not a reply', () => {
    expect(counts({ from: 'Colleague <colleague@contractor.com>', subject: 'Fwd: Hi', bodyText: 'FYI, see below.\n\n---------- Forwarded message ---------\nFrom: me@x.com' })).toBe(false);
  });

  it('edge case 5: our own subject\'s out-of-office words do not make a reply automatic, but a label in front of them does', () => {
    const ours = { ...sent, subject: "Never miss a call when you're out of the office" };
    expect(evaluateSentThread([ours, msg({ id: 'r', subject: "Re: Never miss a call when you're out of the office", bodyText: 'Yes' })], LEAD, OWN).replied).toBe(true);
    expect(evaluateSentThread([ours, msg({ id: 'r', subject: "Automatic reply: Never miss a call when you're out of the office", bodyText: 'Back Monday' })], LEAD, OWN).replied).toBe(false);
  });
});
