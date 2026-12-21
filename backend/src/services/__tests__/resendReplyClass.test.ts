import { classifyResendReply, readReplyBounce } from '../resendReplyClass';

/** ENG-3401 AR: a Resend inbound email is classified after the webhook is answered; a failed read leaves it counting as a reply. */
const deps = (content: any) => ({
  getReceivedEmail: jest.fn<Promise<any>, [string, number]>(typeof content === 'function' ? content : async () => content),
  setReplyClass: jest.fn<Promise<void>, [string, any, any?]>(async () => {}),
  log: jest.fn<void, [string]>(),
});
const DATA = { email_id: 'em_1', from: 'Ana <ana@acme.com>', subject: 'Re: Quick question' };

describe('classifyResendReply', () => {
  it('edge case 11: Resend automatic-reply headers are stored as auto_reply (Gmail vacation responder: Auto-Submitted)', async () => {
    const d = deps({ text: 'I am away until Monday.', headers: { 'auto-submitted': 'auto-replied', 'message-id': '<x@mail.gmail.com>' } });
    expect(await classifyResendReply('evt_1', DATA, d)).toMatchObject({ cls: 'auto_reply', signals: ['auto_submitted'] });
    expect(d.getReceivedEmail).toHaveBeenCalledTimes(1);
    expect(d.getReceivedEmail).toHaveBeenCalledWith('em_1', expect.any(Number));
    expect(d.setReplyClass).toHaveBeenCalledWith('evt_1', expect.objectContaining({ cls: 'auto_reply', classifierVersion: 'v2-2026-12' }), undefined);
  });

  it('R2-M1: the read is given the classifier\'s own deadline, so it is never made after the verdict can no longer be used', async () => {
    const d = deps({ text: 'Yes.' });
    const before = Date.now();
    await classifyResendReply('evt_1', DATA, d, 5_000);
    const deadline = d.getReceivedEmail.mock.calls[0][1];
    expect(deadline).toBeGreaterThanOrEqual(before + 5_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 5_000);
  });

  it.each([
    ['Outlook automatic reply (subject label + X-Auto-Response-Suppress: All)', { ...DATA, subject: 'Automatic reply: Quick question' }, { text: 'Back Monday.', headers: { 'X-Auto-Response-Suppress': 'All' } }, 'auto_reply'],
    ['a German Outlook automatic reply known only by its subject label', { ...DATA, subject: 'Automatische Antwort: Quick question' }, { text: 'Bis Montag.', headers: {} }, 'auto_reply'],
    ['a read receipt (disposition report)', DATA, { text: '', headers: { 'content-type': 'multipart/report; report-type=disposition-notification; boundary=x' } }, 'receipt'],
    ['"Read:" with no text', { ...DATA, subject: 'Read: Quick question' }, { text: '' }, 'receipt'],
    ['a calendar accept (D7)', { ...DATA, subject: 'Accepted: Intro call' }, { text: 'Ana has accepted this invitation.', headers: { 'auto-submitted': 'auto-generated' } }, 'human'],
    ['a person\'s reply', DATA, { text: 'Yes, call me Friday.', headers: { 'x-auto-response-suppress': 'DR, RN, NRN, OOF' } }, 'human'],
    ['a reply repeating our subject that has out-of-office words (our subject is not known here)', { ...DATA, subject: "Re: Never miss a call when you're out of the office" }, { text: 'Interested.' }, 'human'],
    ['an html-only reply (no text): its own words are read', DATA, { html: '<p>yes</p>' }, 'human'],
    ['an html-only "Read:" with nothing of the person\'s own above the quote: a receipt', { ...DATA, subject: 'Read: Quick question' }, { html: '<div><br></div><blockquote>Hi Ana, quick question</blockquote>' }, 'receipt'],
    ['an html-only "Read:" with the person\'s own words: counts', { ...DATA, subject: 'Read: Quick question' }, { html: '<p>Thanks, I read it. Call me Friday.</p><div class="gmail_quote">Hi Ana</div>' }, 'human'],
    ['an empty-text, html-only reply with only a quote: unknown, counts', DATA, { text: '  ', html: '<blockquote>ours</blockquote>' }, 'unknown'],
    ['a person\'s subject that opens with an absence phrase and a dash, no header: counts', { ...DATA, subject: 'On vacation - but interested' }, { text: 'Call me in January.' }, 'human'],
    ['"I\'m out of the office - but yes" as the subject, no header: counts', { ...DATA, subject: "I'm out of the office - but yes, interested" }, { text: 'Yes.' }, 'human'],
    ['Out of Office: prefix, no header: an automatic reply', { ...DATA, subject: 'Out of Office: Quick question' }, { text: 'Back Monday.' }, 'auto_reply'],
    ['Precedence: bulk or X-Auto-Response-Suppress: All alone: counts', DATA, { text: 'Interested.', headers: { precedence: 'bulk', 'x-auto-response-suppress': 'All' } }, 'human'],
    ['Auto-Submitted: no twice (two spellings) or with a comment: counts', DATA, { text: 'Yes.', headers: { 'Auto-Submitted': 'no', 'auto-submitted': 'No (human)' } }, 'human'],
  ])('%s', async (_n, data, content, expected) => {
    expect((await classifyResendReply('evt_1', data, deps(content)))?.cls).toBe(expected);
  });

  it.each([
    ['the fetch returns nothing', async () => null],
    ['the fetch fails', async () => { throw new Error('502'); }],
  ])('%s: nothing is stored, so the reply counts', async (_n, fetch) => {
    const d = deps(fetch);
    expect(await classifyResendReply('evt_1', DATA, d)).toBeNull();
    expect(d.setReplyClass).not.toHaveBeenCalled();
    expect(d.log.mock.calls.flat().join(' ')).toContain('the reply counts');
  });

  it('edge case 10: a fetch that times out stores nothing, so the reply counts (and a late answer writes nothing either)', async () => {
    jest.useFakeTimers();
    try {
      let late: (v: any) => void = () => {};
      const d = deps(() => new Promise((r) => { late = r; }));
      const pending = classifyResendReply('evt_1', DATA, d, 1000);
      jest.advanceTimersByTime(1001);
      expect(await pending).toBeNull();
      late({ text: 'x', headers: { 'auto-submitted': 'auto-replied' } });
      await Promise.resolve();
      expect(d.setReplyClass).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('a failed write of the verdict is logged, never thrown', async () => {
    const d = deps({ text: 'x', headers: { 'auto-submitted': 'auto-replied' } });
    d.setReplyClass.mockRejectedValueOnce(new Error('ConditionalCheckFailed'));
    await expect(classifyResendReply('evt_1', DATA, d)).resolves.toBeNull();
  });

  it('hostile content: odd types, a huge header and no email id do not throw', async () => {
    expect(await classifyResendReply('evt_1', { ...DATA, email_id: 5 }, deps({}))).toBeNull();
    const d = deps({ text: 7, headers: 'Auto-Submitted: auto-replied', html: {} });
    expect((await classifyResendReply('evt_1', { email_id: 'em_1', from: {}, subject: ['x'] }, d))?.cls).toBe('unknown');
    const big = deps({ text: 'ok', headers: { 'x-junk': 'x'.repeat(2_000_000), 'auto-submitted': ['no', 'auto-replied'] } });
    expect((await classifyResendReply('evt_1', DATA, big))?.cls).toBe('auto_reply');
  });
});

describe('Opslane run 3279 P2: a delivery report is stored with what it says about whom', () => {
  const DSN = (recipient: string, status: string, diag: string) =>
    `This is the mail system at host mx.acme.com.\n\nReporting-MTA: dns; mx.acme.com\n\nFinal-Recipient: rfc822; ${recipient}\nAction: failed\nStatus: ${status}\nDiagnostic-Code: smtp; ${diag}`;
  const readBounce = jest.fn((m: { bodyText: string }, _to: string) => ({ kind: /5\.1\.1/.test(m.bodyText) ? 'hard' as const : /4\.\d\.\d/.test(m.bodyText) ? 'soft' as const : /5\.7\.1/.test(m.bodyText) ? 'policy' as const : 'unknown' as const }));

  it('a bounce verdict is stored with its kind and the recipients it names; the reader is asked about the sender\'s address', async () => {
    const d = { ...deps({ text: DSN('Ana@Acme.com', '5.1.1', '550 5.1.1 user unknown'), headers: { 'content-type': 'multipart/report; report-type=delivery-status' } }), readBounce };
    const v = await classifyResendReply('evt_b', { email_id: 'em_b', from: 'Ana <ana@acme.com>', subject: 'Undelivered Mail Returned to Sender' }, d);
    expect(v?.cls).toBe('bounce');
    expect(d.setReplyClass).toHaveBeenCalledWith('evt_b', expect.objectContaining({ cls: 'bounce' }), { kind: 'hard', recipients: ['ana@acme.com'] });
    expect(readBounce.mock.calls[0][1]).toBe('ana@acme.com');
  });
  it('without a reader the kind is unknown (so it still ends the enrollment)', async () => {
    const d = deps({ text: DSN('ana@acme.com', '5.1.1', '550'), headers: { 'content-type': 'multipart/report; report-type=delivery-status' } });
    await classifyResendReply('evt_b', { email_id: 'em_b', from: 'ana@acme.com', subject: 'x' }, d);
    expect(d.setReplyClass.mock.calls[0][2]).toEqual({ kind: 'unknown', recipients: ['ana@acme.com'] });
  });
  it('a non-bounce verdict stores no bounce detail', async () => {
    const d = { ...deps({ text: 'Yes, call me.' }), readBounce };
    await classifyResendReply('evt_h', DATA, d);
    expect(d.setReplyClass.mock.calls[0][2]).toBeUndefined();
  });
  it.each([
    ['a soft (4.2.2) report', DSN('ana@acme.com', '4.2.2', '452 4.2.2 mailbox full'), 'soft', ['ana@acme.com']],
    ['a policy (5.7.1) report', DSN('ana@acme.com', '5.7.1', '550 5.7.1 blocked'), 'policy', ['ana@acme.com']],
    ['a report about another recipient', DSN('bob@other.com', '5.1.1', '550 5.1.1 user unknown'), 'hard', ['bob@other.com']],
    ['an unreadable report naming nobody', 'Delivery failed.', 'unknown', []],
  ])('readReplyBounce: %s', (_n, text, kind, recipients) => {
    expect(readReplyBounce({ text }, 'ana@acme.com', 'x', readBounce)).toEqual({ kind, recipients });
  });
  it('readReplyBounce reads X-Failed-Recipients, caps the list at 10, and survives a throwing reader and hostile input', () => {
    expect(readReplyBounce({ text: '', headers: { 'X-Failed-Recipients': 'a@x.com, B@Y.com' } }, 'a@x.com', 'x', readBounce).recipients).toEqual(['a@x.com', 'b@y.com']);
    const many = Array.from({ length: 50 }, (_, i) => `Final-Recipient: rfc822; r${i}@x.com`).join('\n');
    expect(readReplyBounce({ text: many }, 'a@x.com', 'x', readBounce).recipients).toHaveLength(10);
    expect(readReplyBounce({ text: 'x' }, 'a@x.com', 'x', () => { throw new Error('boom'); }).kind).toBe('unknown');
    const t = Date.now();
    readReplyBounce({ text: 'Final-Recipient: '.repeat(200_000) + 'a'.repeat(1_000_000), headers: { 'x-failed-recipients': ['x'.repeat(1_000_000)] } }, 'a@x.com', 'x', readBounce);
    expect(readReplyBounce({ text: 5 as any, headers: 'h' as any }, 'a@x.com', 'x', undefined)).toEqual({ kind: 'unknown', recipients: [] });
    expect(Date.now() - t).toBeLessThan(1500);
  });
});
