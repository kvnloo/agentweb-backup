/**
 * Tests for the `email` Emma tool's account resolution (ENG-943).
 *
 * list_connected_accounts reports every mailbox the caller can reach, including
 * one a teammate shared with the org. Those mailboxes live in the OWNER's user
 * record, which is where the provider reads and refreshes its OAuth tokens — so
 * every provider call has to be made with the resolved ownerUserId, not the
 * caller's userId. Making them as the caller is exactly what produced the
 * ticket's 'Connected account "..." not found' on search/list/get.
 */

const mockResolveEmailAccount = jest.fn();
const mockSearchEmails = jest.fn();
const mockListEmails = jest.fn();
const mockGetEmails = jest.fn();
const mockSendEmail = jest.fn();

const mockBlockedRecipients = jest.fn().mockResolvedValue([]);
const mockRecipientTrust = jest.fn().mockResolvedValue([]);
const mockStopped = jest.fn().mockResolvedValue([]);
jest.mock('../../services/outreachStop', () => ({ stoppedRecipients: (...a: any[]) => mockStopped(...a) }));
const mockRecord = jest.fn();
jest.mock('../../services/sentMessageShadow', () => ({ recordSuccessfulSend: (...a: any[]) => mockRecord(...a) }));
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../../services/outreachPause', () => ({ ...jest.requireActual('../../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../../services/senderDomainAge', () => ({ youngSenderWarning: jest.fn().mockResolvedValue(null) }));
jest.mock('../../services/contactGuard', () => ({
  blockedRecipients: (...a: any[]) => mockBlockedRecipients(...a),
  recipientTrust: (...a: any[]) => mockRecipientTrust(...a),
  blockedMessage: (b: string[]) => `Not sent: ${b.join(', ')} is marked do-not-contact`,
  unverifiedContactError: 'Not sent: could not check do-not-contact',
  contactCheckFailureMessage: () => 'Not sent: could not check do-not-contact',
}));

const mockUnsubscribeForDirectSend = jest.fn<Promise<{ body: string; headers?: Record<string, string> }>, any[]>(async (i: any) => ({ body: i.body }));
jest.mock('../../services/directSendUnsubscribe', () => ({ unsubscribeForDirectSend: (...a: any[]) => mockUnsubscribeForDirectSend(...a) }));
const mockReserveDirectSend = jest.fn().mockResolvedValue(null);
jest.mock('../../services/directSendCap', () => ({ reserveDirectSend: (...a: any[]) => mockReserveDirectSend(...a) }));

class MockEmailProviderError extends Error {}

const mockAssertStillAccessible = jest.fn();

jest.mock('../../services/emailProviderService', () => ({
  bootstrapEmailProviders: jest.fn().mockResolvedValue(undefined),
  resolveEmailAccount: (...args: any[]) => mockResolveEmailAccount(...args),
  // Re-checked at the last moment before the provider is called with the
  // owner's credentials — see assertStillAccessible.
  assertStillAccessible: (...args: any[]) => mockAssertStillAccessible(...args),
  // Guards each provider call on both sides; the real one re-checks sharing
  // before the call and again before the result is returned.
  withAccessGuard: (_u: any, _r: any, _o: any, read: () => any) => read(),
  EmailProviderError: MockEmailProviderError,
}));

import { emmaToolRegistry } from '../../emma/registry';

// Import tools.ts to ensure tools are registered.
import '../../emma/tools';
import { AGENT_MODE_SYSTEM_PROMPT } from '../../docs/agentModeSystemPrompt';

const tool = emmaToolRegistry.getTool('email');
if (!tool) throw new Error('email tool not registered');

/** The caller running the scheduled report. */
const CALLER_USER_ID = 'user-caller-123';
/** The teammate whose Gmail is shared with the org — where the tokens live. */
const OWNER_USER_ID = 'user-owner-456';
const ACCOUNT_ID = 'harsha@agentweb.pro';

const context = { userId: CALLER_USER_ID, sessionId: 'session-abc', llmModel: 'test-model' };

const PROVIDER = {
  searchEmails: (...args: any[]) => mockSearchEmails(...args),
  listEmails: (...args: any[]) => mockListEmails(...args),
  getEmails: (...args: any[]) => mockGetEmails(...args),
  sendEmail: (...args: any[]) => mockSendEmail(...args),
};

/** An org-shared mailbox: reachable by the caller, owned by someone else. */
const ORG_SHARED_ACCOUNT = {
  platform: 'gmail',
  provider: PROVIDER,
  accountId: ACCOUNT_ID,
  ownerUserId: OWNER_USER_ID,
};

const MESSAGE = { id: 'msg-1', threadId: 't-1', subject: 'Your RankAI Login Code', from: 'no-reply@rankai.ai' };

beforeEach(() => {
  jest.clearAllMocks();
  mockResolveEmailAccount.mockResolvedValue(ORG_SHARED_ACCOUNT);
  mockSearchEmails.mockResolvedValue([MESSAGE]);
  mockListEmails.mockResolvedValue([MESSAGE]);
  mockGetEmails.mockResolvedValue([MESSAGE]);
  mockSendEmail.mockResolvedValue({ messageId: 'msg-sent', threadId: 't-1' });
});

describe('email tool — org-shared mailbox resolution', () => {
  it('resolves a read for the caller', async () => {
    await tool.execute({ action: 'list', account_id: ACCOUNT_ID }, context);
    expect(mockResolveEmailAccount).toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, 'read');
  });

  it('searches as the mailbox owner, not the caller', async () => {
    const result = await tool.execute(
      { action: 'search', account_id: ACCOUNT_ID, query: 'from:rankai.ai newer_than:1d' },
      context
    );

    expect(mockSearchEmails).toHaveBeenCalledWith(OWNER_USER_ID, ACCOUNT_ID, 'from:rankai.ai newer_than:1d', 10);
    expect(mockSearchEmails).not.toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, expect.anything(), expect.anything());
    expect(result).toEqual({ emails: [MESSAGE], count: 1 });
  });

  it('lists as the mailbox owner, not the caller', async () => {
    const result = await tool.execute({ action: 'list', account_id: ACCOUNT_ID, folder: 'INBOX' }, context);

    expect(mockListEmails).toHaveBeenCalledWith(OWNER_USER_ID, ACCOUNT_ID, 'INBOX', 20);
    expect(mockListEmails).not.toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, expect.anything(), expect.anything());
    expect(result).toEqual({ emails: [MESSAGE], count: 1 });
  });

  it('gets messages as the mailbox owner, not the caller', async () => {
    const result = await tool.execute(
      { action: 'get', account_id: ACCOUNT_ID, message_ids: ['msg-1'] },
      context
    );

    expect(mockGetEmails).toHaveBeenCalledWith(OWNER_USER_ID, ACCOUNT_ID, ['msg-1']);
    expect(mockGetEmails).not.toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, expect.anything());
    expect(result).toEqual({ emails: [MESSAGE], count: 1 });
  });

  it('resolves a send as a write, so a teammate’s mailbox can be refused', async () => {
    mockResolveEmailAccount.mockResolvedValue({ ...ORG_SHARED_ACCOUNT, ownerUserId: CALLER_USER_ID });

    await tool.execute(
      { action: 'send', account_id: ACCOUNT_ID, to: 'someone@example.com', subject: 'Hi', body: 'Hello' },
      context
    );

    expect(mockResolveEmailAccount).toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, 'send');
  });

  it('sends from the caller’s own mailbox', async () => {
    mockResolveEmailAccount.mockResolvedValue({ ...ORG_SHARED_ACCOUNT, ownerUserId: CALLER_USER_ID });

    const result = await tool.execute(
      { action: 'send', account_id: ACCOUNT_ID, to: 'someone@example.com', subject: 'Hi', body: 'Hello' },
      context
    );

    expect(mockSendEmail).toHaveBeenCalledWith(
      CALLER_USER_ID,
      ACCOUNT_ID,
      expect.objectContaining({ to: 'someone@example.com', subject: 'Hi', body: 'Hello' })
    );
    expect(result).toEqual({ success: true, messageId: 'msg-sent', threadId: 't-1' });
  });

  it('refuses to send to a do-not-contact address (to, cc or bcc), checking the caller and the mailbox owner (ENG-673)', async () => {
    mockResolveEmailAccount.mockResolvedValue({ ...ORG_SHARED_ACCOUNT, ownerUserId: OWNER_USER_ID });
    mockBlockedRecipients.mockResolvedValueOnce(['blocked@example.com']);

    const result = await tool.execute(
      { action: 'send', account_id: ACCOUNT_ID, to: 'someone@example.com', cc: 'x@example.com', bcc: 'blocked@example.com', subject: 'Hi', body: 'Hello' },
      context
    );

    expect(result.error).toContain('blocked@example.com');
    expect(result.blocked).toEqual(['blocked@example.com']);
    expect(mockBlockedRecipients).toHaveBeenCalledWith([CALLER_USER_ID, OWNER_USER_ID], 'someone@example.com', 'x@example.com', 'blocked@example.com');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('refuses to send when the do-not-contact check itself fails (never sends unverified)', async () => {
    mockResolveEmailAccount.mockResolvedValue({ ...ORG_SHARED_ACCOUNT, ownerUserId: CALLER_USER_ID });
    mockBlockedRecipients.mockRejectedValueOnce(new Error('dynamo down'));
    const result = await tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'someone@example.com', subject: 'Hi', body: 'Hello' }, context);
    expect(result.error).toContain('could not check');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('surfaces the send refusal on a teammate’s shared mailbox as an error', async () => {
    mockResolveEmailAccount.mockRejectedValue(
      new MockEmailProviderError(
        `Account "${ACCOUNT_ID}" belongs to a teammate and is shared with your organization for reading only.`
      )
    );

    const result = await tool.execute(
      { action: 'send', account_id: ACCOUNT_ID, to: 'someone@example.com', subject: 'Hi', body: 'Hello' },
      context
    );

    expect(result.error).toContain('reading only');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('reads the caller\'s own mailbox as the caller', async () => {
    mockResolveEmailAccount.mockResolvedValue({ ...ORG_SHARED_ACCOUNT, ownerUserId: CALLER_USER_ID });

    await tool.execute({ action: 'list', account_id: ACCOUNT_ID }, context);

    expect(mockListEmails).toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, 'INBOX', 20);
  });

  it('surfaces an unresolvable account as an error rather than throwing', async () => {
    mockResolveEmailAccount.mockRejectedValue(
      new Error(`Connected account "${ACCOUNT_ID}" not found. Use list_connected_accounts to get valid account IDs.`)
    );

    const result = await tool.execute({ action: 'list', account_id: ACCOUNT_ID }, context);

    expect(result.error).toContain('not found');
    expect(mockListEmails).not.toHaveBeenCalled();
  });
});

describe('email tool — outreach gate (ENG-3401)', () => {
  const send = (extra: Record<string, unknown> = {}) => tool.execute(
    { action: 'send', account_id: ACCOUNT_ID, to: 'lead@practice.com', subject: 'Hi', body: 'Hello', ...extra }, context);

  beforeEach(() => {
    mockResolveEmailAccount.mockResolvedValue({ ...ORG_SHARED_ACCOUNT, ownerUserId: CALLER_USER_ID });
    mockRecipientTrust.mockReset().mockResolvedValue([]);
  });

  it('does not touch a send to an address that is not a lead of ours', async () => {
    const result: any = await send();
    expect(result.success).toBe(true);
  });

  it('refuses an address validation found undeliverable, and says which', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'undeliverable' }]);
    const result: any = await send({ acknowledge_unverified: true }); // acknowledging does not unlock an undeliverable address
    expect(result.error).toContain('lead@practice.com');
    expect(result.error).toContain('cannot receive mail');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('looks up the owner and the caller, and every recipient: to, cc and bcc', async () => {
    mockRecipientTrust.mockResolvedValue([]);
    await send({ cc: 'c@x.com', bcc: 'b@x.com' });
    expect(mockRecipientTrust).toHaveBeenCalledWith([expect.any(String), expect.any(String)], 'lead@practice.com', 'c@x.com', 'b@x.com');
  });

  it('asks for the user\'s yes, with the numbers, before sending to an unverified lead', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'unvalidated' }]);
    const result: any = await send();
    expect(result.requires_confirmation).toBe(true);
    expect(result).toMatchObject({ success: false, blocked: true }); // a refusal, not a tool call that succeeded (a work plan must not count the send as done)
    expect(result.error).toContain('1 of 1 recipient(s) have no email verification');
    expect(result.error).toContain('acknowledge_unverified=true');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('sends once the user has said yes (acknowledge_unverified), and leaves a trace in the log', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'unvalidated' }]);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const result: any = await send({ acknowledge_unverified: true });
    expect(result.success).toBe(true);
    expect(warn).toHaveBeenCalledWith('[outreachGate] send to unverified recipient acknowledged', expect.objectContaining({ unvalidated: 1 }));
    warn.mockRestore();
  });

  it('sends without asking when every lead recipient is deliverable', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'deliverable' }]);
    expect(((await send()) as any).success).toBe(true);
  });

  it('a reply is checked like any other send: an earlier message id says nothing about who this one goes to', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'undeliverable' }]);
    const result: any = await send({ reply_to_message_id: 'm-1', acknowledge_unverified: true });
    expect(result.error).toContain('cannot receive mail');
    expect(mockSendEmail).not.toHaveBeenCalled();
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'unvalidated' }]);
    expect(((await send({ reply_to_message_id: 'm-1' })) as any).requires_confirmation).toBe(true);
  });

  it('an unattended run has no user to ask: its acknowledge_unverified does not count', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'lead@practice.com', trust: 'unvalidated' }]);
    const result: any = await tool.execute(
      { action: 'send', account_id: ACCOUNT_ID, to: 'lead@practice.com', subject: 'Hi', body: 'Hello', acknowledge_unverified: true }, { ...context, isUnattendedRun: true });
    expect(result.requires_confirmation).toBe(true);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('does not send when the validation lookup itself fails', async () => {
    mockRecipientTrust.mockRejectedValue(new Error('lookup down'));
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const result: any = await send();
    expect(result.error).toContain('could not check whether the recipient addresses have been verified');
    expect(result.error).not.toMatch(/do-not-contact/);
    expect(mockSendEmail).not.toHaveBeenCalled();
    err.mockRestore();
  });
});

describe('email tool — mailbox daily limit (ENG-3401)', () => {
  beforeEach(() => {
    mockResolveEmailAccount.mockResolvedValue({ platform: 'gmail', provider: { sendEmail: mockSendEmail }, accountId: ACCOUNT_ID, ownerUserId: CALLER_USER_ID });
    mockSendEmail.mockResolvedValue({ messageId: 'm1', threadId: 't1' });
    mockBlockedRecipients.mockResolvedValue([]); mockRecipientTrust.mockResolvedValue([]); mockReserveDirectSend.mockResolvedValue(null); mockUnsubscribeForDirectSend.mockImplementation(async (i: any) => ({ body: i.body })); // earlier tests leave failing implementations behind
  });
  it('a paused mailbox refuses the send and the provider is never called', async () => {
    mockReserveDirectSend.mockResolvedValueOnce({ status: 429, code: 'mailbox_daily_limit', message: 'Not sent: sending from harsha@agentweb.pro is paused' });
    const r: any = await tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'x@y.com', subject: 's', body: 'b' }, context as any);
    expect(r).toEqual(expect.objectContaining({ success: false, blocked: true, reason: 'mailbox_daily_limit' }));
    expect(r.error).toMatch(/paused/);
    expect(mockReserveDirectSend).toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, ['x@y.com', undefined, undefined]);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('a send the outreach gate refuses never uses a slot', async () => {
    mockRecipientTrust.mockResolvedValue([{ address: 'x@y.com', trust: 'undeliverable' }]);
    const r: any = await tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'x@y.com', subject: 's', body: 'b' }, context as any);
    expect(r.blocked).toBe(true);
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('the body and List-Unsubscribe headers the helper prepares are what the provider sends', async () => {
    mockUnsubscribeForDirectSend.mockResolvedValueOnce({ body: 'Hi\n\n--\nUnsubscribe: https://x', headers: { 'List-Unsubscribe': '<https://y>' } });
    await tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'x@y.com', subject: 's', body: 'Hi' }, context as any);
    expect(mockSendEmail).toHaveBeenCalledWith(CALLER_USER_ID, ACCOUNT_ID, expect.objectContaining({ body: 'Hi\n\n--\nUnsubscribe: https://x', headers: { 'List-Unsubscribe': '<https://y>' } }));
  });
  it('a link that cannot be prepared refuses the send before any slot is used', async () => {
    mockUnsubscribeForDirectSend.mockRejectedValueOnce(new Error('dynamo'));
    const r: any = await tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'x@y.com', subject: 's', body: 'Hi' }, context as any);
    expect(r).toEqual(expect.objectContaining({ success: false, reason: 'unsubscribe_unavailable' }));
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
  it('a send refused earlier (do-not-contact) never uses a slot of the limit', async () => {
    mockBlockedRecipients.mockResolvedValueOnce(['x@y.com']);
    await tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'x@y.com', subject: 's', body: 'b' }, context as any);
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});

describe('email tool: somebody who replied to our outreach (ENG-3401)', () => {
  const send = (extra: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
    tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'someone@example.com', subject: 'Hi', body: 'Hello', ...extra }, { ...context, ...over });
  beforeEach(() => {
    mockSendEmail.mockReset().mockResolvedValue({ messageId: 'm', threadId: 't' });
    mockResolveEmailAccount.mockReset().mockResolvedValue({ ...ORG_SHARED_ACCOUNT, ownerUserId: OWNER_USER_ID });
    mockStopped.mockReset().mockResolvedValue([]);
    mockBlockedRecipients.mockReset().mockResolvedValue([]);
    mockRecord.mockReset();
  });

  it.each([
    ['a turn in the app', { isUnattendedRun: false }],
    ['a scheduled run', { isUnattendedRun: true }],
    ['a run of unknown attendance (Slack, a chatbot reply, MCP)', {}],
  ])('refused in %s, acknowledged or not, answering their own message or not; the text sends the user to the contact page', async (_n, over) => {
    mockStopped.mockResolvedValue([{ address: 'someone@example.com', kind: 'replied' }]);
    const refusal = await send({ acknowledge_unverified: true, reply_to_message_id: 'm7' }, over);
    expect(refusal).toMatchObject({ success: false, blocked: true, reason: 'replied' });
    expect(refusal.error).toBe('Not sent: someone@example.com replied to one of your outreach emails, so automated outreach to them is stopped. Do not try to reach them another way, and do not retry. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('names both kinds when both are among the recipients', async () => {
    mockStopped.mockResolvedValue([{ address: 'someone@example.com', kind: 'replied' }, { address: 'no@example.com', kind: 'not_interested' }]);
    const refusal = await send({ cc: 'no@example.com' }, { isUnattendedRun: false });
    expect(refusal.error).toBe('Not sent: someone@example.com replied to one of your outreach emails; no@example.com said they are not interested, or asked you to stop, so automated outreach to them is stopped. Do not try to reach them another way, and do not retry. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.');
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('never recorded as outreach (a reply to it stops nobody), whatever a purpose argument says; checked with the caller and the mailbox owner', async () => {
    expect(await send({ purpose: 'outreach' })).toEqual({ success: true, messageId: 'm', threadId: 't' });
    expect(mockSendEmail.mock.calls[0][2]).not.toHaveProperty('outreach');
    expect(mockStopped.mock.calls[0][0]).toEqual([CALLER_USER_ID, OWNER_USER_ID]);
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ adapter: 'emma:email', userId: OWNER_USER_ID }));
  });
});

describe('email send and the account-level outreach pause (ENG-3401)', () => {
  it('a paused account sends nothing, uses no slot, and is told only the owner can resume; reading mail still works', async () => {
    const { outreachPauseRefusal } = jest.requireMock('../../services/outreachPause');
    mockResolveEmailAccount.mockResolvedValue(ORG_SHARED_ACCOUNT);
    mockBlockedRecipients.mockResolvedValue([]); mockRecipientTrust.mockResolvedValue([]); mockReserveDirectSend.mockReset().mockResolvedValue(null); mockSendEmail.mockClear();
    mockSearchEmails.mockResolvedValue([{ id: 'm1' }]);
    outreachPauseRefusal.mockResolvedValue({ status: 423, code: 'outreach_paused', message: 'Outreach is paused for this account.' });
    const r: any = await tool.execute({ action: 'send', account_id: ACCOUNT_ID, to: 'x@y.com', subject: 's', body: 'b', acknowledge_unverified: true }, context as any);
    expect(r).toEqual({ success: false, blocked: true, reason: 'outreach_paused', error: 'Outreach is paused for this account.' });
    expect(outreachPauseRefusal).toHaveBeenCalledWith([CALLER_USER_ID, OWNER_USER_ID]);
    expect(mockReserveDirectSend).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(await tool.execute({ action: 'search', account_id: ACCOUNT_ID, query: 'q' }, context as any)).toEqual(expect.objectContaining({ count: 1 }));
    outreachPauseRefusal.mockResolvedValue(null);
  });
});

describe('pause_outreach (ENG-3401)', () => {
  const pauseTool = emmaToolRegistry.getTool('pause_outreach')!;
  const pauseModule = jest.requireMock('../../services/outreachPause');
  beforeEach(() => { pauseModule.pauseOutreach = jest.fn().mockResolvedValue({ paused: true, changed: true }); });

  it('says when outreach was already paused (nothing changed), and that LinkedIn is covered', async () => {
    pauseModule.pauseOutreach.mockResolvedValueOnce({ paused: true, changed: false });
    const r: any = await pauseTool.execute({ reason: 'again' }, context as any);
    expect(r).toEqual(expect.objectContaining({ success: true, paused: true, alreadyPaused: true }));
    expect(r.message).toMatch(/already paused/);
    expect(r.message).toMatch(/LinkedIn/);
    expect((pauseTool.definition as any).description).not.toMatch(/one-off LinkedIn/);
  });

  it.each([[false, 'emma'], [true, 'emma_unattended']])('pauses as an agent (unattended %p)', async (isUnattendedRun, via) => {
    const r: any = await pauseTool.execute({ reason: 'customer asked' }, { ...context, isUnattendedRun } as any);
    expect(r).toEqual(expect.objectContaining({ success: true, paused: true }));
    expect(pauseModule.pauseOutreach).toHaveBeenCalledWith(CALLER_USER_ID, { userId: CALLER_USER_ID, kind: 'agent', via }, 'customer asked');
  });

  it('says an owner or admin may resume, in the tool description and in the result, not only "the account owner"', async () => {
    const r = (await pauseTool.execute({ reason: 'customer asked' }, context as never)) as { message: string };
    const { description } = pauseTool.definition as { description: string };
    expect(description).toMatch(/until an owner or admin resumes it in Settings\..*only an owner or admin can\./);
    expect(r.message).toMatch(/Only an owner or admin can resume outreach, in Settings; you cannot\.$/);
    expect(JSON.stringify([description, r.message])).not.toMatch(/account owner/i);
  });

  it("Emma's standing instructions say an owner or admin may resume, not only the account owner", () => {
    const line = AGENT_MODE_SYSTEM_PROMPT.split('\n').find((l) => l.includes('call `pause_outreach` at once'))!;
    expect(line).toContain('You cannot resume outreach: only an owner or admin can, in Settings.');
    expect(line).not.toMatch(/account owner/i);
  });

  it('needs a reason, refuses a share-link visitor, and offers no way to resume', async () => {
    expect(await pauseTool.execute({ reason: ' ' }, context as any)).toEqual(expect.objectContaining({ success: false }));
    expect(await pauseTool.execute({ reason: 'x' }, { ...context, restrictionProfile: 'share_visitor' } as any)).toEqual(expect.objectContaining({ blocked: true }));
    expect(pauseModule.pauseOutreach).not.toHaveBeenCalled();
    expect(Object.keys((pauseTool.definition as any).inputSchema.properties)).toEqual(['reason']);
    expect(emmaToolRegistry.getAllTools().map((t: any) => t.name).filter((n: string) => /(resume|unpause).*outreach|outreach.*(resume|unpause)/.test(n))).toEqual([]);
  });
});
