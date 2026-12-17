jest.mock('../bounceSuppression', () => ({ suppressBouncedAddress: jest.fn() }));
import { suppressBouncedAddress } from '../bounceSuppression';
import { sweepGmailBounces } from '../gmailBounceSweep';

const suppress = suppressBouncedAddress as jest.Mock;
const LEAD = 'pat@contractor.com';
const OUR_SUBJECT = "Your website doesn't exist on ChatGPT";

const notice = (over: Record<string, unknown> = {}, status = '5.1.1', diag = '550-5.1.1 The email account that you tried to reach does not exist.') => ({
  id: 'n1', isCorrelatedSend: false, fromMailbox: false, from: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>', subject: `Delivery Status Notification (Failure)`, labelIds: ['INBOX'], toHeaders: ['me@gmail.com'],
  authenticationResults: 'mx.google.com; dkim=pass header.i=@googlemail.com header.s=20230601; spf=pass',
  headers: { 'in-reply-to': '<out-1@mail.gmail.com>', references: '<out-1@mail.gmail.com>' },
  bodyText: `Your message wasn't delivered to ${LEAD}.\n\nOriginal Message Details\nSubject: ${OUR_SUBJECT}\n`,
  deliveryStatusText: `Final-Recipient: rfc822; ${LEAD}\nAction: failed\nStatus: ${status}\nDiagnostic-Code: smtp; ${diag}`,
  receivedAt: '2026-12-17T01:00:00Z', ...over,
}) as any;

const provider = (notices: any[], sent: Record<string, { recipients: string[]; subject: string; from: string } | null> = { 'out-1@mail.gmail.com': { recipients: [LEAD], subject: OUR_SUBJECT, from: 'Me <me@gmail.com>' } }) => ({
  findDeliveryFailures: jest.fn().mockResolvedValue(notices),
  getSentRecipients: jest.fn().mockImplementation(async (_u: string, _a: string, id: string) => sent[id] ?? null),
});
const run = (p: any, seen = new Set<string>()) => sweepGmailBounces('u1', 'me@gmail.com', p, { after: new Date('2026-12-17T00:00:00Z'), seen });

beforeEach(() => {
  jest.resetAllMocks();
  suppress.mockResolvedValue({ flagged: 1, failed: 0 });
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('sweepGmailBounces', () => {
  it('marks the lead of a provable hard bounce of an email this mailbox sent', async () => {
    const p = provider([notice()]);
    const r = await run(p);
    expect(r).toMatchObject({ scanned: 1, ours: 1, flagged: 1, ignored: 0, failed: 0 });
    expect(p.getSentRecipients).toHaveBeenCalledWith('u1', 'me@gmail.com', 'out-1@mail.gmail.com');
    expect(suppress).toHaveBeenCalledWith({ userId: 'u1' }, LEAD, expect.stringContaining('n1'));
  });

  it('a mail written to look like a notice (another sender, Spam, no Google authentication) marks nobody, even when it names a real recipient of a real sent email', async () => {
    for (const over of [{ from: 'postmaster@attacker.example' }, { labelIds: ['SPAM'] }, { authenticationResults: undefined }, { authenticationResults: 'attacker.example; dkim=pass header.i=@googlemail.com' }]) {
      const r = await run(provider([notice(over)]));
      expect(r).toMatchObject({ flagged: 0, ignored: 1 });
    }
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a notice already handled is not even fetched again (the search skips its id)', async () => {
    const seen = new Set<string>();
    const p = provider([notice()]);
    await run(p, seen);
    const skip = p.findDeliveryFailures.mock.calls[0][2].skip as (id: string) => boolean;
    expect(skip('n1')).toBe(true);
    expect(skip('other')).toBe(false);
  });

  it('a notice that does not refer to a message at all marks nobody and looks nothing up', async () => {
    const p = provider([notice({ headers: {} })]);
    expect(await run(p)).toMatchObject({ scanned: 1, ours: 0, flagged: 0, ignored: 1 });
    expect(p.getSentRecipients).not.toHaveBeenCalled();
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a notice about an email this mailbox did not send (a forged or unrelated notice) marks nobody', async () => {
    const p = provider([notice()], {});
    expect(await run(p)).toMatchObject({ ours: 0, flagged: 0, ignored: 1 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a failed address that is not a recipient of that sent email marks nobody', async () => {
    const p = provider([notice()], { 'out-1@mail.gmail.com': { recipients: ['someone.else@x.com'], subject: OUR_SUBJECT, from: 'me@gmail.com' } });
    expect(await run(p)).toMatchObject({ ours: 0, flagged: 0 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a notice with no named failed recipient marks nobody (the text is never searched for an address)', async () => {
    const p = provider([notice({ deliveryStatusText: 'Action: failed\nStatus: 5.1.1', bodyText: `could not deliver to ${LEAD}` })]);
    expect(await run(p)).toMatchObject({ flagged: 0, ignored: 1 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a bounce that reads like a dead address only from its words, a policy refusal and a soft failure mark nobody', async () => {
    for (const n of [
      notice({}, '5.0.0', '550 user unknown'),
      notice({}, '5.7.1', '550-5.7.1 Our system has detected that this message is likely unsolicited mail.'),
      notice({}, '4.2.2', '452 4.2.2 The email account is over quota'),
    ]) {
      expect(await run(provider([n]))).toMatchObject({ ours: 1, flagged: 0, ignored: 1 });
    }
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a content refusal of an email whose own subject says "doesn\'t exist" is not a dead address', async () => {
    const n = notice({ bodyText: `Your message to ${LEAD} was refused.\nOriginal Message Details\nSubject: ${OUR_SUBJECT}\nReason: 554 5.6.0 Message rejected due to content restrictions` }, '5.6.0', '554 5.6.0 Message rejected due to content restrictions');
    expect(await run(provider([n]))).toMatchObject({ flagged: 0, ignored: 1 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a notice already handled is not looked at again, one whose marking failed is', async () => {
    const seen = new Set<string>();
    const p = provider([notice()]);
    await run(p, seen);
    await run(p, seen);
    expect(p.getSentRecipients).toHaveBeenCalledTimes(1); // second run skipped it
    suppress.mockResolvedValue({ flagged: 0, failed: 2 });
    const p2 = provider([notice({ id: 'n2' })]);
    const r = await run(p2, seen);
    expect(r.failed).toBe(1);
    await run(p2, seen);
    expect(p2.getSentRecipients).toHaveBeenCalledTimes(2); // retried
  });

  it('a provider without the two lookups does nothing', async () => {
    expect(await sweepGmailBounces('u1', 'me@gmail.com', {} as any, { after: new Date() })).toEqual({ scanned: 0, ours: 0, flagged: 0, ignored: 0, failed: 0 });
  });
});

describe('sweepGmailBounces: notices that are real or look real but are not about this mailbox\'s mail', () => {
  it('a genuine Google notice that was addressed to someone else and sent on to this mailbox (a replay) marks nobody', async () => {
    const r = await run(provider([notice({ toHeaders: ['eve@other.example'] })]));
    expect(r).toMatchObject({ flagged: 0, ignored: 1 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a notice with two To headers marks nobody', async () => {
    const r = await run(provider([notice({ toHeaders: ['me@gmail.com', 'me@gmail.com'] })]));
    expect(r).toMatchObject({ flagged: 0 });
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a lead named only in X-Failed-Recipients, while the delivery report is about another address, marks nobody', async () => {
    const other = notice({ headers: { 'in-reply-to': '<out-1@mail.gmail.com>', references: '<out-1@mail.gmail.com>', 'x-failed-recipients': LEAD }, deliveryStatusText: 'Final-Recipient: rfc822; nobody@evil.example\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown' });
    const r = await run(provider([other]));
    expect(r.flagged).toBe(0);
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a notice sent to the From address of the email it is about passes (a send-as address)', async () => {
    const p = provider([notice({ toHeaders: ['sales@ourco.com'] })], { 'out-1@mail.gmail.com': { recipients: [LEAD], subject: OUR_SUBJECT, from: 'Sales <sales@ourco.com>' } });
    expect(await run(p)).toMatchObject({ flagged: 1 });
  });
});

describe('sweepGmailBounces: a recipient written as a quoted local part (Eve\'s own mailbox that merely contains a victim\'s address)', () => {
  const EVIL = '"x<victim@live.example>"@evil.example';

  it('never writes the victim off, even when both the delivery report and the sent email carry that string', async () => {
    const n = notice({ headers: { 'in-reply-to': '<out-1@mail.gmail.com>', references: '<out-1@mail.gmail.com>', 'x-failed-recipients': EVIL }, deliveryStatusText: `Final-Recipient: rfc822; ${EVIL}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown` });
    const p = provider([n], { 'out-1@mail.gmail.com': { recipients: ['victim@live.example'], subject: OUR_SUBJECT, from: 'me@gmail.com' } });
    const r = await run(p);
    expect(r.flagged).toBe(0);
    expect(suppress).not.toHaveBeenCalled();
  });
});

describe('sweepGmailBounces: a mixed notice', () => {
  const EVIL = '"x<victim@live.example>"@evil.example';
  const VICTIM = 'victim@live.example';
  const mixed = (order: 'victimFirst' | 'eveFirst') => {
    const own = `Final-Recipient: rfc822; ${VICTIM}\nAction: failed\nStatus: 5.6.0\nDiagnostic-Code: smtp; 554 5.6.0 Message rejected due to content restrictions`;
    const eves = `Final-Recipient: rfc822; ${EVIL}\nAction: failed\nStatus: 5.1.1\nDiagnostic-Code: smtp; 550 5.1.1 user unknown`;
    return notice({ deliveryStatusText: order === 'victimFirst' ? `${own}\n\n${eves}` : `${eves}\n\n${own}`, bodyText: 'Your message was not delivered.' });
  };

  it.each(['victimFirst', 'eveFirst'] as const)('a genuine notice whose co-recipient is Eve\'s quoted-address mailbox does not write the lead off (%s)', async (order) => {
    const p = provider([mixed(order)], { 'out-1@mail.gmail.com': { recipients: [VICTIM], subject: OUR_SUBJECT, from: 'me@gmail.com' } });
    const r = await run(p);
    expect(r.flagged).toBe(0);
    expect(suppress).not.toHaveBeenCalled();
  });

  it('a notice addressed to the primary mailbox for an email sent as an alias still writes a dead lead off', async () => {
    const p = provider([notice({ toHeaders: ['me@gmail.com'] })], { 'out-1@mail.gmail.com': { recipients: [LEAD], subject: OUR_SUBJECT, from: 'Sales <sales@ourco.com>' } });
    expect(await run(p)).toMatchObject({ flagged: 1 });
  });
});

describe('sweepGmailBounces: a notice ahead of the Sent search index', () => {
  it('a young notice whose sent email cannot be found yet is looked at again by the next run; an older one is remembered', async () => {
    const seen = new Set<string>();
    const young = notice({ receivedAt: new Date(Date.now() - 60_000).toISOString() });
    await run(provider([young], {}), seen);
    expect(seen.size).toBe(0);
    const old = notice({ receivedAt: new Date(Date.now() - 3 * 3600_000).toISOString() });
    await run(provider([old], {}), seen);
    expect(seen.size).toBe(1);
  });
});

