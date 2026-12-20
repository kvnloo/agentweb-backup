import { classifyResendReply } from '../resendReplyClass';

/** ENG-3401 AR: a Resend inbound email is classified after the webhook is answered; a failed read leaves it counting as a reply. */
const deps = (content: any) => ({
  getReceivedEmailContent: jest.fn<Promise<any>, [string]>(typeof content === 'function' ? content : async () => content),
  setReplyClass: jest.fn<Promise<void>, [string, any]>(async () => {}),
  log: jest.fn<void, [string]>(),
});
const DATA = { email_id: 'em_1', from: 'Ana <ana@acme.com>', subject: 'Re: Quick question' };

describe('classifyResendReply', () => {
  it('edge case 11: Resend automatic-reply headers are stored as auto_reply (Gmail vacation responder: Auto-Submitted)', async () => {
    const d = deps({ text: 'I am away until Monday.', headers: { 'auto-submitted': 'auto-replied', 'message-id': '<x@mail.gmail.com>' } });
    expect(await classifyResendReply('evt_1', DATA, d)).toMatchObject({ cls: 'auto_reply', signals: ['auto_submitted'] });
    expect(d.getReceivedEmailContent).toHaveBeenCalledWith('em_1');
    expect(d.setReplyClass).toHaveBeenCalledWith('evt_1', expect.objectContaining({ cls: 'auto_reply', classifierVersion: 'v2-2026-12' }));
  });

  it.each([
    ['Outlook automatic reply (subject label + X-Auto-Response-Suppress: All)', { ...DATA, subject: 'Automatic reply: Quick question' }, { text: 'Back Monday.', headers: { 'X-Auto-Response-Suppress': 'All' } }, 'auto_reply'],
    ['a German Outlook automatic reply known only by its subject label', { ...DATA, subject: 'Automatische Antwort: Quick question' }, { text: 'Bis Montag.', headers: {} }, 'auto_reply'],
    ['a read receipt (disposition report)', DATA, { text: '', headers: { 'content-type': 'multipart/report; report-type=disposition-notification; boundary=x' } }, 'receipt'],
    ['"Read:" with no text', { ...DATA, subject: 'Read: Quick question' }, { text: '' }, 'receipt'],
    ['a calendar accept (D7)', { ...DATA, subject: 'Accepted: Intro call' }, { text: 'Ana has accepted this invitation.', headers: { 'auto-submitted': 'auto-generated' } }, 'human'],
    ['a person\'s reply', DATA, { text: 'Yes, call me Friday.', headers: { 'x-auto-response-suppress': 'DR, RN, NRN, OOF' } }, 'human'],
    ['a reply repeating our subject that has out-of-office words (our subject is not known here)', { ...DATA, subject: "Re: Never miss a call when you're out of the office" }, { text: 'Interested.' }, 'human'],
    ['an html-only reply (no text): counts', DATA, { html: '<p>yes</p>' }, 'unknown'],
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
