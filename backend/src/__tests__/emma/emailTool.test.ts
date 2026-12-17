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
jest.mock('../../services/outreachStop', () => ({ stoppedRecipients: (...a: any[]) => mockStopped(...a), answeredMessage: async (_p: any, owner: string, account: string, id: any) => ({ id, author: `author of ${owner}|${account}|${id}`, at: 0 }) }));
const mockClaim = jest.fn().mockResolvedValue(true);
const mockRelease = jest.fn().mockResolvedValue(undefined);
jest.mock('../../services/outreachStopStore', () => ({ claimAnswer: (...a: any[]) => mockClaim(...a), releaseAnswer: (...a: any[]) => mockRelease(...a) }));
const mockRecord = jest.fn();
jest.mock('../../services/sentMessageShadow', () => ({ recordSuccessfulSend: (...a: any[]) => mockRecord(...a) }));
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
    expect(result).toEqual({ success: true, messageId: 'msg-sent', threadId: 't-1', purpose: 'outreach' });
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
    mockClaim.mockReset().mockResolvedValue(true);
    mockRelease.mockReset().mockResolvedValue(undefined);
    mockRecord.mockReset();
  });

  it.each([['with a user', false], ['in a scheduled run', true]])('refuses %s, acknowledged or not', async (_n, isUnattendedRun) => {
    mockStopped.mockResolvedValue(['someone@example.com']);
    expect(await send({ acknowledge_unverified: true }, { isUnattendedRun })).toMatchObject({ success: false, reason: 'replied' });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('outreach is the default, also for an answer: recorded as outreach, checked for replies, and the purpose is kept on the send\'s record', async () => {
    expect(await send()).toMatchObject({ success: true, purpose: 'outreach' });
    expect(mockSendEmail.mock.calls[0][2]).toMatchObject({ outreach: true });
    await send({ reply_to_message_id: 'm7' });
    expect(mockSendEmail.mock.calls[1][2]).toMatchObject({ outreach: true });
    expect(mockStopped).toHaveBeenCalledTimes(2);
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email', purpose: 'outreach', adapter: 'emma:email', userId: OWNER_USER_ID }));
  });

  it('transactional: not recorded as outreach and not checked for replies, still refused to do-not-contact', async () => {
    expect(await send({ purpose: 'transactional' })).toMatchObject({ success: true, purpose: 'transactional' });
    expect(mockSendEmail.mock.calls[0][2]).not.toHaveProperty('outreach');
    expect(mockStopped).not.toHaveBeenCalled();
    expect(mockRecord).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'transactional' }));
    mockBlockedRecipients.mockResolvedValue(['someone@example.com']);
    expect(await send({ purpose: 'transactional' })).toMatchObject({ blocked: ['someone@example.com'] });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('any other purpose is refused and nothing is sent', async () => {
    expect(await send({ purpose: 'newsletter' })).toMatchObject({ success: false, reason: 'purpose_invalid' });
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('the message answered is read in the owner\'s mailbox; whether the run is attended is passed on', async () => {
    await send({ reply_to_message_id: 'm7' }, { isUnattendedRun: true });
    const answering = mockStopped.mock.calls[0][2];
    expect(mockStopped.mock.calls[0][0]).toEqual([CALLER_USER_ID, OWNER_USER_ID]);
    expect(answering).toMatchObject({ accountId: ACCOUNT_ID, messageId: 'm7', unattended: true });
    expect(await answering.read()).toMatchObject({ id: 'm7', author: `author of ${OWNER_USER_ID}|${ACCOUNT_ID}|m7` });
  });

  describe('answering a stopped person\'s own message', () => {
    beforeEach(() => mockStopped.mockImplementation(async (_u: any, _r: any, a: any) => { a.answered = { accountId: a.accountId, messageId: a.messageId }; return []; }));
    it('the answer is claimed right before the send', async () => {
      expect(await send({ reply_to_message_id: 'm7' })).toMatchObject({ success: true });
      expect(mockClaim).toHaveBeenCalledWith(ACCOUNT_ID, 'm7');
      expect(mockClaim.mock.invocationCallOrder[0]).toBeLessThan(mockSendEmail.mock.invocationCallOrder[0]);
    });
    it('a message an agent already answered is refused, and nothing is sent', async () => {
      mockClaim.mockResolvedValue(false);
      expect(await send({ reply_to_message_id: 'm7' })).toMatchObject({ success: false, blocked: true, reason: 'already_answered' });
      expect(mockSendEmail).not.toHaveBeenCalled();
    });
    it('a send that fails frees the message again', async () => {
      mockSendEmail.mockRejectedValue(new Error('provider down'));
      await expect(send({ reply_to_message_id: 'm7' })).rejects.toThrow('provider down');
      expect(mockRelease).toHaveBeenCalledWith(ACCOUNT_ID, 'm7');
    });
  });
});
