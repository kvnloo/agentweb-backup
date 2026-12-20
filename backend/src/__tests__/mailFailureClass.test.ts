/**
 * ENG-3401 (B1-M): the closed failure table (design v2.4, section 1.1). One test per row, every word of the two patterns the check used before B1-M
 * (PROVIDER_OUTAGE and ACCOUNT_LEVEL_PROBLEM, so none regresses to `unknown`), the LinkedIn rows, hostile inputs (an error is untrusted: a provider or a lead
 * controls its text), the keys, and the retry times.
 */
import {
  classifyMailFailure, heldReasonFor, heldClassOf, mailboxHoldKey, mailboxHoldKeyOf, morePressing, retryAfterMs, isAccountWide, isMailboxHoldReason,
  incompleteSendProvider, ACCOUNT_CLASSES, holdKeyClass, type MailFailure, busyRetryMs, backsOffAsBusy, BUSY_COUNT_MAX,
} from '../services/mailFailureClass';

const err = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);
const named = (name: string, message = 'x') => Object.assign(new Error(message), { name });
const HOUR = 3600_000;

describe('row 1: our reply record', () => {
  it.each([
    ['StopNotRecordedError by name', named('StopNotRecordedError', 'a reply could not be recorded')],
    ['an error marked as the stop store', err('throttled', { stopStore: true })],
    ['an error already classified so', err('whatever', { cls: 'reply_record_unavailable' })],
  ])('%s → reply_record_unavailable, before any mailbox row (even with a 503 on it)', (_l, e) => {
    expect(classifyMailFailure(Object.assign(e, { response: { status: 503 } }), 'gmail')).toEqual({ cls: 'reply_record_unavailable' });
  });
});

describe('row 2: the provider is busy or failing', () => {
  it.each([
    ['GmailQuotaError', named('GmailQuotaError')],
    ['OutlookQuotaError', named('OutlookQuotaError')],
    ['HTTP 429 on the object', err('Too Many Requests', { response: { status: 429 } })],
    ['HTTP 500 as a numeric code', err('Internal error encountered.', { code: 500 })],
    ['HTTP 503 on status', err('', { status: 503 })],
    ['Gmail 403 with userRateLimitExceeded in errors[]', err('User Rate Limit Exceeded', { response: { status: 403 }, errors: [{ reason: 'userRateLimitExceeded' }] })],
    ['Gmail 403 with rateLimitExceeded in response.data', err('Rate Limit Exceeded', { response: { status: 403, data: { error: { errors: [{ reason: 'rateLimitExceeded' }] } } } })],
    ['Gmail 403 dailyLimitExceeded in the text', err('dailyLimitExceeded', { response: { status: 403 } })],
    ['Gmail 403 quotaExceeded in the text', err('quotaExceeded for quota metric', { status: 403 })],
    ['ENOTFOUND as a code', err('getaddrinfo', { code: 'ENOTFOUND' })],
    ['ECONNRESET as a code', err('read', { code: 'ECONNRESET' })],
    ['a TimeoutError', named('TimeoutError', 'the operation was aborted')],
    ['an AbortError', named('AbortError', 'aborted')],
  ])('%s → busy', (_l, e) => {
    expect(classifyMailFailure(e, 'gmail')).toEqual({ cls: 'busy' });
  });

  // Every alternative of the pattern used before B1-M (PROVIDER_OUTAGE), plus ENOTFOUND, as words alone with no status.
  it.each([
    'Backend Error 503', 'error 429', 'backendError', 'rateLimitExceeded', 'userRateLimitExceeded', 'rate limit reached', 'quota exceeded', 'Graph is throttling',
    'The service is currently unavailable.', 'Service Unavailable', 'temporarily unavailable', 'Internal error encountered.', 'backend error', 'please try again',
    'mailbox read timed out', 'timeout', 'connect ETIMEDOUT 1.2.3.4', 'ECONNRESET', 'ECONNREFUSED', 'getaddrinfo ENOTFOUND gmail.googleapis.com', 'EAI_AGAIN',
    'socket hang up',
  ])('words only: %j → busy', (message) => {
    expect(classifyMailFailure(err(message), 'gmail').cls).toBe('busy');
  });

  it('a Graph 403 that says "try again" is not busy: the 403 decides (row 3)', () => {
    expect(classifyMailFailure(err('Microsoft Graph request failed (HTTP 403): Access is denied. Check credentials and try again.'), 'outlook')).toEqual({ cls: 'disconnected', detail: 'scope' });
  });
});

describe('row 3: the mailbox cannot be read (typed or by status: sure; by words alone: regex)', () => {
  it.each([
    ['GmailTokenRevokedError', named('GmailTokenRevokedError'), 'revoked'],
    ['OutlookTokenRevokedError', named('OutlookTokenRevokedError'), 'revoked'],
    ['GmailNotConnectedError', named('GmailNotConnectedError'), 'missing'],
    ['OutlookNotConnectedError', named('OutlookNotConnectedError'), 'missing'],
    ['a 401 on the object', err('Unauthorized', { response: { status: 401 } }), 'revoked'],
    ['"HTTP 401" in the text', err('Graph request failed (HTTP 401)'), 'revoked'],
    ['a 403 with no rate reason', err('Forbidden', { response: { status: 403 } }), 'scope'],
    ['"(403)" in the text', err('Request had insufficient authentication scopes (403)'), 'scope'],
  ])('%s → disconnected / %s', (_l, e, detail) => {
    expect(classifyMailFailure(e, 'gmail')).toEqual({ cls: 'disconnected', detail });
  });

  // Every alternative of the pattern used before B1-M (ACCOUNT_LEVEL_PROBLEM) except "no mailbox account" (row 6), as words alone with no status.
  it.each([
    'Gmail is not connected', 'token has been revoked', 'invalid_grant', 'Unauthorized', 'unauthorised', 'Forbidden', 'insufficient scopes', 'permission missing',
    'please reconnect', 'gmail cannot read sent threads', 'Mail.Read not granted', 'mail service not enabled', 'invalid credentials',
    'invalid authentication credentials', 'The mailbox is either inactive, soft-deleted, or is hosted on-premise.', 'soft-deleted', 'hosted on-premise',
  ])('words only: %j → disconnected / regex (no regression to unknown)', (message) => {
    expect(classifyMailFailure(err(message), 'outlook')).toEqual({ cls: 'disconnected', detail: 'regex' });
  });

  // Review round 2 (R2-3): the bare word "inactive" is not a disconnection (an inactive lead, a campaign, a temporary state); only Microsoft's own phrase is.
  it.each(['inactive', 'Recipient inactive', 'the thread is inactive', 'INACTIVE user', 'Mailbox inactive for 30 days, try later'])('%j alone is not a disconnection', (message) => {
    expect(classifyMailFailure(err(message), 'outlook').cls).not.toBe('disconnected');
  });
});

describe('rows 4 to 7', () => {
  it.each([
    ['a 404', err('Not Found', { response: { status: 404 } })],
    ['Gmail returned an empty thread', err('Gmail returned an empty thread')],
    ['Gmail sent message has no thread id', err('Gmail sent message has no thread id')],
    ['no conversation id', err('Outlook sent item has no conversation id')],
    ['Outlook sent item not found', err('Outlook sent item not found')],
    ['Outlook returned an empty conversation', err('Outlook returned an empty conversation')],
    ['the sent message was not found', err('the sent message was not found')],
    ["Gmail's own 404 text", err('Requested entity was not found.')],
  ])('%s → message / thread_missing (row 4)', (_l, e) => {
    expect(classifyMailFailure(e, 'gmail')).toEqual({ cls: 'message', detail: 'thread_missing' });
  });

  it('a bounce that could not be classified → message / bounce_unclassified (row 5)', () => {
    expect(classifyMailFailure(err('a bounce could not be classified'), 'gmail')).toEqual({ cls: 'message', detail: 'bounce_unclassified' });
  });

  it('a send with no mailbox account → message / send_record_incomplete (row 6; it was account-level before B1-M)', () => {
    expect(classifyMailFailure(err('the sent email has no mailbox account'), 'gmail')).toEqual({ cls: 'message', detail: 'send_record_incomplete' });
  });

  it.each(['', 'something odd happened', 'TypeError: cannot read properties of undefined'])('anything else (%j) → unknown (row 7)', (message) => {
    expect(classifyMailFailure(err(message), 'gmail')).toEqual({ cls: 'unknown' });
  });
});

describe('LinkedIn (L1 account, L2 conversation)', () => {
  const li = (message: string, accountLevel: boolean) => Object.assign(new Error(message), { name: 'LinkedInReplyUnreadableError', accountLevel });
  it('a conversation that cannot be read → message / linkedin_conversation, whatever its words', () => {
    expect(classifyMailFailure(li('LinkedIn account own-1 is not connected', false), 'linkedin')).toEqual({ cls: 'message', detail: 'linkedin_conversation' });
  });
  it('"...is not connected" → disconnected / missing', () => {
    expect(classifyMailFailure(li('LinkedIn account own-1 is not connected', true), 'linkedin')).toEqual({ cls: 'disconnected', detail: 'missing' });
  });
  it('"not accepting requests from this account for now" → busy / rate_limited', () => {
    expect(classifyMailFailure(li('LinkedIn is not accepting requests from this account for now', true), 'linkedin')).toEqual({ cls: 'busy', detail: 'rate_limited' });
  });
  it('any other account-level error → unknown / account_error (a 401 in the words does not make it a mailbox row)', () => {
    expect(classifyMailFailure(li('Unipile answered 401 Unauthorized', true), 'linkedin')).toEqual({ cls: 'unknown', detail: 'account_error' });
  });
  it('the LinkedIn reason holds all three classes; the detail brings the class back', () => {
    for (const f of [{ cls: 'disconnected', detail: 'missing' }, { cls: 'busy', detail: 'rate_limited' }, { cls: 'unknown', detail: 'account_error' }] as const) {
      expect(heldReasonFor(f, 'linkedin')).toBe('linkedin_account_unreadable');
      expect(heldClassOf('linkedin_account_unreadable', f.detail)).toBe(f.cls);
    }
    expect(heldReasonFor({ cls: 'message', detail: 'linkedin_conversation' }, 'linkedin')).toBe('message_unreadable');
  });
});

describe('hostile input (the error text comes from a provider or a lead)', () => {
  it.each([
    ['null', null], ['undefined', undefined], ['a string', 'invalid_grant'], ['a number', 401], ['an empty object', {}],
    ['a message that is not a string', { message: { toString: (): string => 'invalid_grant' } }],
    ['a status that is not a number', { message: 'x', response: { status: '401; DROP TABLE' } }],
    ['errors that is not an array', { message: 'x', errors: 'userRateLimitExceeded' }],
    ['errors with odd members', { message: 'x', errors: [null, 1, { reason: { evil: true } }] }],
    ['a getter that throws on name', Object.defineProperty({ message: 'x' }, 'name', { get: () => { throw new Error('boom'); } })],
  ])('%s never throws and gives a class', (_l, e) => {
    let out: any;
    try { out = classifyMailFailure(e, 'gmail'); } catch (x) { out = x; }
    if (out instanceof Error) {
      // Only a throwing getter may escape; even then the worker catches it (holdForUnreadable never throws).
      expect(_l).toBe('a getter that throws on name');
    } else {
      expect(['reply_record_unavailable', 'busy', 'disconnected', 'message', 'unknown']).toContain(out.cls);
    }
  });

  it('a huge message is classified quickly (no catastrophic backtracking)', () => {
    const message = `${'a'.repeat(200_000)} ${'try '.repeat(50_000)}`;
    const t = Date.now();
    classifyMailFailure(err(message), 'gmail');
    classifyMailFailure(err(`${'HTTP '.repeat(100_000)}x`), 'gmail');
    expect(Date.now() - t).toBeLessThan(1000);
  });

  it('a lead-controlled word inside a longer word does not match a status ("1401", "4039")', () => {
    expect(classifyMailFailure(err('ticket 1401 and 4039'), 'gmail')).toEqual({ cls: 'unknown' });
  });
});

describe('priority, account-wide classes, retry times', () => {
  it('disconnected > busy > unknown > reply record > message; the earlier wins a tie', () => {
    const m: MailFailure = { cls: 'message' }, r: MailFailure = { cls: 'reply_record_unavailable' }, u: MailFailure = { cls: 'unknown' }, b: MailFailure = { cls: 'busy' }, d: MailFailure = { cls: 'disconnected' };
    expect(morePressing(morePressing(morePressing(morePressing(m, r), u), b), d)).toBe(d);
    expect(morePressing(d, b)).toBe(d);
    expect(morePressing(r, m)).toBe(r);
    const first = { cls: 'busy', tag: 1 } as any;
    expect(morePressing(first, { cls: 'busy', tag: 2 } as any)).toBe(first);
    expect(morePressing(null, m)).toBe(m);
  });

  it('only busy and disconnected are account-wide (unknown never sets accountDownUntil)', () => {
    expect(['busy', 'disconnected', 'unknown', 'message', 'reply_record_unavailable'].filter((c) => isAccountWide(c as any))).toEqual(['busy', 'disconnected']);
    expect(ACCOUNT_CLASSES).toEqual(['disconnected', 'busy', 'unknown']);
  });

  it('retry: reply record 30 min; message 30 min, 6 h once held over a day; busy, unknown and disconnected 6 h; LinkedIn its own back-off', () => {
    expect(retryAfterMs({ cls: 'reply_record_unavailable' }, 'none', 0)).toBe(0.5 * HOUR);
    expect(retryAfterMs({ cls: 'message' }, 'gmail', 23 * HOUR)).toBe(0.5 * HOUR);
    expect(retryAfterMs({ cls: 'message' }, 'gmail', 25 * HOUR)).toBe(6 * HOUR);
    for (const cls of ['busy', 'unknown', 'disconnected'] as const) expect(retryAfterMs({ cls }, 'outlook', 100 * HOUR)).toBe(6 * HOUR);
    expect(retryAfterMs({ cls: 'busy', detail: 'rate_limited' }, 'linkedin', 0, 45 * 60_000)).toBe(45 * 60_000);
    expect(retryAfterMs({ cls: 'busy', detail: 'rate_limited' }, 'linkedin', 0, -5)).toBe(6 * HOUR); // a bad back-off is not trusted
    expect(retryAfterMs({ cls: 'busy' }, 'gmail', 0, 60_000)).toBe(6 * HOUR); // a mailbox does not take LinkedIn's back-off
  });

  // B2 (design v2.4 PR 3): the busy back-off, min(6 h, 30 min·2^n) times a random 0.8-1.2.
  it('busy back-off: 30 min, 1 h, 2 h, 4 h, then capped at 6 h; spread 0.8-1.2; the count is clamped (tests 17)', () => {
    const mid = () => 0.5;
    expect([0, 1, 2, 3, 4, 5, 50].map((n) => busyRetryMs(n, mid) / 60_000)).toEqual([30, 60, 120, 240, 360, 360, 360]);
    expect(busyRetryMs(0, () => 0)).toBe(24 * 60_000);
    expect(busyRetryMs(0, () => 0.999999)).toBeCloseTo(36 * 60_000, -3);
    expect(busyRetryMs(4, () => 0.999999)).toBeLessThanOrEqual(7.2 * HOUR);
    expect(BUSY_COUNT_MAX).toBe(4);
    // a count read from a row is untrusted: negative, fractional, NaN, Infinity, a huge number
    for (const n of [-3, NaN, -Infinity, Infinity]) expect(busyRetryMs(n, mid)).toBe(30 * 60_000); // not a count: start again
    expect(busyRetryMs(1e300, mid)).toBe(6 * HOUR);
    expect(busyRetryMs(1.9, mid)).toBe(60 * 60_000);
    // a broken random never gives a wait outside the spread
    for (const r of [NaN, -1, 5]) expect(busyRetryMs(0, () => r)).toBeGreaterThanOrEqual(24 * 60_000);
    for (const r of [NaN, -1, 5]) expect(busyRetryMs(0, () => r)).toBeLessThanOrEqual(36 * 60_000);
  });

  it('who backs off: a mailbox busy or unknown; never disconnected, a message, our reply record, or LinkedIn (row L1)', () => {
    expect(backsOffAsBusy({ cls: 'busy' }, 'gmail')).toBe(true);
    expect(backsOffAsBusy({ cls: 'unknown' }, 'outlook')).toBe(true);
    for (const cls of ['disconnected', 'message', 'reply_record_unavailable'] as const) expect(backsOffAsBusy({ cls }, 'gmail')).toBe(false);
    expect(backsOffAsBusy({ cls: 'busy' }, 'linkedin')).toBe(false);
    expect(backsOffAsBusy({ cls: 'busy' }, 'none')).toBe(false);
    jest.spyOn(Math, 'random').mockReturnValue(0.5);
    expect(retryAfterMs({ cls: 'busy' }, 'gmail', 0, undefined, 0)).toBe(30 * 60_000);
    expect(retryAfterMs({ cls: 'unknown' }, 'outlook', 0, undefined, 2)).toBe(2 * HOUR);
    expect(retryAfterMs({ cls: 'disconnected' }, 'gmail', 0, undefined, 2)).toBe(6 * HOUR);
    expect(retryAfterMs({ cls: 'busy' }, 'linkedin', 0, undefined, 0)).toBe(6 * HOUR);
    expect(retryAfterMs({ cls: 'busy', detail: 'rate_limited' }, 'linkedin', 0, 45 * 60_000, 0)).toBe(45 * 60_000);
    jest.restoreAllMocks();
  });

  it('the reasons of a failed read (holdStartedAt goes on across them) and nothing else', () => {
    for (const r of ['mailbox_unreadable', 'mailbox_disconnected', 'mailbox_busy', 'mailbox_unknown_error', 'message_unreadable', 'reply_record_unavailable', 'linkedin_account_unreadable']) {
      expect(isMailboxHoldReason(r)).toBe(true);
    }
    for (const r of ['sender_not_allowed', 'sender_check_unavailable', 'step_state_unclear', undefined, null, 7]) expect(isMailboxHoldReason(r)).toBe(false);
  });
});

describe('keys (design v2.4, section 1.2)', () => {
  it('<cls>|<provider>|<accountId>, "-" for a part there is none of', () => {
    expect(mailboxHoldKey('disconnected', { provider: 'gmail', accountId: 'a@x.com' })).toBe('disconnected|gmail|a@x.com');
    expect(mailboxHoldKey('reply_record_unavailable')).toBe('reply_record_unavailable|-|-');
    expect(mailboxHoldKey('message', { provider: 'outlook' })).toBe('message|outlook|-');
  });

  it('busy and unknown share one key per mailbox; a disconnection keeps its own (coordinator, 2026-12-20)', () => {
    const account = { provider: 'gmail', accountId: 'a@x.com' };
    expect(mailboxHoldKey('unknown', account)).toBe('busy|gmail|a@x.com');
    expect(mailboxHoldKey('busy', account)).toBe('busy|gmail|a@x.com');
    expect(mailboxHoldKey('disconnected', account)).toBe('disconnected|gmail|a@x.com');
    expect(mailboxHoldKey('unknown', { provider: 'linkedin', accountId: 'own-1' })).toBe('busy|linkedin|own-1');
    expect(holdKeyClass('unknown')).toBe('busy');
    expect(holdKeyClass('message')).toBe('message');
  });

  it('an account id cannot forge another key (| and spaces are replaced) and is capped', () => {
    expect(mailboxHoldKey('busy', { provider: 'gmail', accountId: 'a|b c' })).toBe('busy|gmail|a_b_c');
    expect(mailboxHoldKey('busy', { provider: 'gmail', accountId: 'x'.repeat(500) }).length).toBe('busy|gmail|'.length + 200);
  });

  it('a held row gives the same key as the failure that held it; a row with no account is matched by reason and detail', () => {
    const account = { provider: 'gmail' as const, accountId: 'a@x.com', label: 'a@x.com' };
    expect(mailboxHoldKeyOf({ heldReason: 'mailbox_busy', heldAccount: account })).toBe(mailboxHoldKey('busy', account));
    expect(mailboxHoldKeyOf({ heldReason: 'mailbox_unknown_error', heldAccount: account })).toBe('busy|gmail|a@x.com'); // busy and unknown share a key
    expect(mailboxHoldKeyOf({ heldReason: 'reply_record_unavailable' })).toBe('reply_record_unavailable|-|-');
    const sends = [{ provider: 'resend' }, { provider: 'gmail', accountId: 'a@x.com' }, { provider: 'outlook' }];
    expect(incompleteSendProvider(sends)).toBe('outlook');
    expect(mailboxHoldKeyOf({ heldReason: 'message_unreadable', heldDetail: 'send_record_incomplete', emailSends: sends })).toBe('message|outlook|-');
    expect(mailboxHoldKeyOf({ heldReason: 'linkedin_account_unreadable', heldDetail: 'missing', heldAccount: { provider: 'linkedin', accountId: 'own-1', label: 'x' } })).toBe('disconnected|linkedin|own-1');
    // A LinkedIn hold with no account is still LinkedIn's (review M1)
    expect(mailboxHoldKeyOf({ heldReason: 'linkedin_account_unreadable', heldDetail: 'missing' })).toBe('disconnected|linkedin|-');
    expect(mailboxHoldKeyOf({ heldReason: 'linkedin_account_unreadable', heldDetail: 'account_error' })).toBe('busy|linkedin|-');
    expect(mailboxHoldKeyOf({ heldReason: 'message_unreadable', heldDetail: 'linkedin_conversation' })).toBe('message|linkedin|-');
    expect(mailboxHoldKeyOf({ heldReason: 'message_unreadable', heldDetail: 'thread_missing' })).toBe('message|-|-');
    expect(mailboxHoldKeyOf({ heldReason: 'sender_not_allowed' })).toBeNull();
    expect(mailboxHoldKeyOf({ heldReason: 'mailbox_unreadable' })).toBeNull(); // legacy: never told about (rewritten by its next hold)
  });
});
