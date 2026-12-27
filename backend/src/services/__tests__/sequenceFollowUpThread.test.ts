/**
 * Sequence follow-ups: a "Re:" subject only on a real reply in the thread of the lead's previous email from the same mailbox (Gmail); every other step is
 * a new email with any leading Re:/Fw:/Fwd: removed. Never throws.
 */
import { earlierStepSubject, planFollowUp, planFollowUpSubject, previousSendForThread, stripReplyPrefix } from '../sequenceFollowUpThread';
import type { SequenceEmailSend } from '../dripSequenceDb';

const gmail = { senderProvider: 'gmail' as const, connectedAccountId: 'acct1' };
const send = (over: Partial<SequenceEmailSend> = {}): SequenceEmailSend => ({ provider: 'gmail', accountId: 'acct1', messageId: 'gm1', threadId: 'th1', to: 'pat@clinic.example', ...over } as SequenceEmailSend);
const target = { subject: 'Quick question', threadId: 'th1', inReplyTo: '<orig@mail.gmail.com>', references: '<orig@mail.gmail.com>' };
const base = { userId: 'u1', enrollmentId: 'e1', sender: gmail, recipient: 'pat@clinic.example' };

describe('stripReplyPrefix', () => {
  it.each([
    ['Re: Hello', 'Hello'], ['RE:Hello', 'Hello'], ['re : Hello', 'Hello'], ['Fwd: Hello', 'Hello'], ['FW: Hello', 'Hello'], ['Re: Fwd: re: Hello', 'Hello'],
    ['Re[2]: Hello', 'Hello'], ['  Hello  ', 'Hello'], ['Regarding: Hello', 'Regarding: Hello'], ['Reply needed', 'Reply needed'], ['', ''],
  ])('%j -> %j', (input, out) => expect(stripReplyPrefix(input)).toBe(out));
});

describe('planFollowUpSubject', () => {
  it('threads an empty subject or the same subject as "Re: <original>"', () => {
    expect(planFollowUpSubject('', target)).toEqual({ subject: 'Re: Quick question', replyThread: target });
    expect(planFollowUpSubject('Re: quick QUESTION', target)).toEqual({ subject: 'Re: Quick question', replyThread: target });
    expect(planFollowUpSubject('Quick question', { ...target, subject: 'Re: Quick question' })).toEqual({ subject: 'Re: Quick question', replyThread: { ...target, subject: 'Re: Quick question' } });
  });
  it('a subject of its own is a new email, any Re: removed', () => {
    expect(planFollowUpSubject('Re: Something else', target)).toEqual({ subject: 'Something else' });
    expect(planFollowUpSubject('New topic', target)).toEqual({ subject: 'New topic' });
  });
  it('no target: a new email, never "Re:"', () => {
    expect(planFollowUpSubject('Re: Quick question', null)).toEqual({ subject: 'Quick question' });
    expect(planFollowUpSubject('Fwd: Quick question', undefined)).toEqual({ subject: 'Quick question' });
  });
  it('a target whose subject is unknown or empty is not threaded', () => {
    expect(planFollowUpSubject('', { ...target, subject: '' })).toEqual({ subject: '' });
    expect(planFollowUpSubject('Re:', { ...target, subject: 'Re: ' })).toEqual({ subject: '' });
  });
});

describe('previousSendForThread', () => {
  it('Gmail only: Outlook and custom-domain (Resend) senders never thread', () => {
    expect(previousSendForThread([send()], { senderProvider: 'outlook', connectedAccountId: 'acct1' }, 'pat@clinic.example')).toBeNull();
    expect(previousSendForThread([send({ provider: 'resend' as any })], { senderProvider: 'resend' } as any, 'pat@clinic.example')).toBeNull();
  });
  it('the last send to the same address from the same mailbox (address case ignored)', () => {
    const s = [send({ messageId: 'gm0' }), send({ messageId: 'gm1', to: 'PAT@clinic.example' })];
    expect(previousSendForThread(s, gmail, 'pat@clinic.example')?.messageId).toBe('gm1');
  });
  it('a changed mailbox or address is a new email', () => {
    expect(previousSendForThread([send({ accountId: 'acct2' })], gmail, 'pat@clinic.example')).toBeNull();
    expect(previousSendForThread([send({ to: 'old@clinic.example' })], gmail, 'pat@clinic.example')).toBeNull();
    expect(previousSendForThread([send({ provider: 'outlook' as any })], gmail, 'pat@clinic.example')).toBeNull(); // provider changed
    expect(previousSendForThread([send()], { senderProvider: 'gmail', connectedAccountId: undefined } as any, 'pat@clinic.example')).toBeNull();
  });
  it('the last matching send without an id: none (never an older one past it)', () => {
    expect(previousSendForThread([send({ messageId: 'gm0' }), send({ messageId: '' })], gmail, 'pat@clinic.example')).toBeNull();
  });
  it('no recorded sends (first step, or an enrollment from before sends were recorded)', () => {
    expect(previousSendForThread(undefined, gmail, 'pat@clinic.example')).toBeNull();
    expect(previousSendForThread([], gmail, 'pat@clinic.example')).toBeNull();
  });
});

describe('planFollowUp', () => {
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  afterAll(() => { warn.mockRestore(); log.mockRestore(); });

  it('threads a follow-up through the lookup (userId, the send, an abort signal)', async () => {
    const lookup = jest.fn().mockResolvedValue(target);
    const plan = await planFollowUp({ ...base, sends: [send()], stepSubject: '' }, { lookup });
    expect(plan).toEqual({ subject: 'Re: Quick question', replyThread: target });
    expect(lookup).toHaveBeenCalledWith('u1', expect.objectContaining({ messageId: 'gm1' }), expect.any(AbortSignal));
  });
  it('the first step is never a lookup and never "Re:"', async () => {
    const lookup = jest.fn();
    expect(await planFollowUp({ ...base, sends: [], stepSubject: 'Re: Hi' }, { lookup })).toEqual({ subject: 'Hi' });
    expect(lookup).not.toHaveBeenCalled();
  });
  it('a message that is gone, a failed lookup and a slow lookup all send a new email without "Re:"', async () => {
    expect(await planFollowUp({ ...base, sends: [send()], stepSubject: 'Re: Quick question' }, { lookup: jest.fn().mockResolvedValue(null) })).toEqual({ subject: 'Quick question' });
    expect(await planFollowUp({ ...base, sends: [send()], stepSubject: 'Re: Quick question' }, { lookup: jest.fn().mockRejectedValue(new Error('401')) })).toEqual({ subject: 'Quick question' });
    let signal: AbortSignal | undefined;
    const slow = jest.fn((_u, _s, sig: AbortSignal) => { signal = sig; return new Promise<any>(() => {}); });
    expect(await planFollowUp({ ...base, sends: [send()], stepSubject: 'Re: Quick question' }, { lookup: slow, timeoutMs: 5 })).toEqual({ subject: 'Quick question' });
    expect(signal?.aborted).toBe(true);
  });
  it('logs ids only, never the address or a subject', async () => {
    warn.mockClear(); log.mockClear();
    await planFollowUp({ ...base, sends: [send()], stepSubject: 'Secret subject' }, { lookup: jest.fn().mockRejectedValue(new Error('pat@clinic.example')) });
    const logged = JSON.stringify([...warn.mock.calls, ...log.mock.calls]);
    expect(logged).not.toContain('pat@clinic.example');
    expect(logged).not.toContain('Secret subject');
  });

  describe('an empty subject that cannot be threaded takes the nearest earlier email step\'s subject', () => {
    const steps = [
      { stepNumber: 1, channel: 'email', subject: 'Re: Hello {{firstName}}' },
      { stepNumber: 2, channel: 'linkedin', subject: 'not an email' },
      { stepNumber: 3, channel: 'email', subject: '' },
      { stepNumber: 4, channel: 'email', subject: '' },
    ];
    it('rendered with the lead\'s fields and stripped', async () => {
      const loadSteps = jest.fn().mockResolvedValue(steps);
      const plan = await planFollowUp({ ...base, sends: [], stepSubject: '', sequenceId: 's1', stepNumber: 4, msgVars: { firstName: 'Pat' } }, { loadSteps });
      expect(plan).toEqual({ subject: 'Hello Pat' });
      expect(loadSteps).toHaveBeenCalledWith('s1');
    });
    it('not read when the step is threaded or has its own subject', async () => {
      const loadSteps = jest.fn();
      await planFollowUp({ ...base, sends: [send()], stepSubject: '', sequenceId: 's1', stepNumber: 4 }, { lookup: jest.fn().mockResolvedValue(target), loadSteps });
      await planFollowUp({ ...base, sends: [], stepSubject: 'Own', sequenceId: 's1', stepNumber: 4 }, { loadSteps });
      expect(loadSteps).not.toHaveBeenCalled();
    });
    it('a failed read or no earlier subject leaves it empty (never throws)', async () => {
      expect(await planFollowUp({ ...base, sends: [], stepSubject: '', sequenceId: 's1', stepNumber: 4 }, { loadSteps: jest.fn().mockRejectedValue(new Error('x')) })).toEqual({ subject: '' });
      expect(await planFollowUp({ ...base, sends: [], stepSubject: '', sequenceId: 's1', stepNumber: 1 }, { loadSteps: jest.fn().mockResolvedValue(steps) })).toEqual({ subject: '' });
    });
    it('earlierStepSubject ignores later steps and LinkedIn steps', () => {
      expect(earlierStepSubject(steps, 3, {})).toBe('Hello');
      expect(earlierStepSubject(steps, 2, { firstName: 'A' })).toBe('Hello A');
      expect(earlierStepSubject(undefined, 3, {})).toBe('');
    });
  });
});
