/**
 * ENG-3551: which failed sends certainly did not go out, for every provider, through the real sendAsSender and the real provider services. Only the
 * network libraries are stubs. Anything not listed as certain has to come out as "may have been sent".
 */
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined) }));
jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn(async () => ({ userId: 'u1', emailDomains: [{ domain: 'acme.com' }] })) },
  orgDb: { getOrgMembers: jest.fn(async () => []) },
}));
const mockReserve = jest.fn();
jest.mock('../services/senderUsageTrackerFactory', () => ({ senderUsageTracker: { reserveSend: (...a: any[]) => mockReserve(...a), releaseSend: jest.fn(), getUsage: jest.fn() } }));
jest.mock('../services/settingsService', () => ({
  settingsService: { getSettingConsistent: jest.fn(async () => ({ settingValue: JSON.stringify({ senders: [
    { id: 'g', email: 'me@gmail.com', senderType: 'gmail', connectedAccountId: 'gm-1' }, { id: 'o', email: 'me@corp.com', senderType: 'outlook', connectedAccountId: 'ol-1' },
  ] }) })) },
}));
jest.mock('../services/sentMessageShadow', () => ({ recordSuccessfulSend: jest.fn() }));

const mockAccount = jest.fn();
jest.mock('../services/connectedAccountsDb', () => ({ ...jest.requireActual('../services/connectedAccountsDb'), getAccountById: (...a: any[]) => mockAccount(...a), updateAccountTokens: jest.fn() }));
jest.mock('../config/integrations', () => ({
  getGmailConfig: jest.fn(async () => ({ clientId: 'c', clientSecret: 's', redirectUri: 'r' })),
  getOutlookConfig: jest.fn(async () => ({ clientId: 'c', clientSecret: 's', scopes: [], tokenUrl: 'https://login/token', sendMailUrl: 'https://graph/sendMail' })),
}));
const mockGmailSend = jest.fn();
const mockGmailRefresh = jest.fn();
jest.mock('googleapis', () => ({ google: {
  auth: { OAuth2: jest.fn(() => ({ setCredentials: jest.fn(), refreshAccessToken: (...a: any[]) => mockGmailRefresh(...a) })) },
  gmail: jest.fn(() => ({ users: { messages: { send: (...a: any[]) => mockGmailSend(...a) } } })),
} }));
const mockPost = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { post: (...a: any[]) => mockPost(...a) }, post: (...a: any[]) => mockPost(...a) }));
jest.mock('../utils/secretsManager', () => ({ getSecret: jest.fn(async () => mockSecret.value) }));
const mockSecret: { value: string | null } = { value: 'key' };
const mockResendSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: (...a: any[]) => mockResendSend(...a) } })) }));

import { resendService } from '../services/resendService';
import { sendAsSender, SenderSendTimeoutError } from '../services/sendAsSender';
import { certainlyNotSent, failureKind, markNotSent, retryAfterMs } from '../services/sendOutcome';
import { SenderDailyLimitExceededError } from '../services/senderUsageTracker';

const GMAIL = { id: 'g', email: 'me@gmail.com', fromName: 'Me', senderProvider: 'gmail', connectedAccountId: 'gm-1' } as any;
const OUTLOOK = { id: 'o', email: 'me@corp.com', fromName: 'Me', senderProvider: 'outlook', connectedAccountId: 'ol-1' } as any;
const RESEND = { id: 'r', email: 'hi@acme.com', fromName: 'Acme', senderProvider: 'resend' } as any;
const MESSAGE = { to: 'ann@x.com', subject: 'Hi', html: '<p>Hi</p>' };
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: {} } });
const network = (code: string) => Object.assign(new Error(code), { code });

async function outcome(sender: any, message: any = MESSAGE): Promise<'sent' | 'not sent' | 'may have been sent'> {
  try {
    await sendAsSender('u1', sender, message);
    return 'sent';
  } catch (err) {
    return certainlyNotSent(err) ? 'not sent' : 'may have been sent';
  }
}

// sendAsSender measures the pause between two mailbox sends with the clock, so it only moves forward, also from a test with faked timers to the next.
let clock = Date.now();
beforeEach(() => {
  clock += 10 * 60_000;
  jest.useFakeTimers({ now: clock, doNotFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'] });
  jest.clearAllMocks();
  mockReserve.mockReset();
  mockSecret.value = 'key';
  Object.assign(resendService as any, { MIN_SEND_INTERVAL_MS: 0, BASE_DELAY: 0, resend: null });
  process.env.NONPROD_EMAIL_ALLOW_ALL = 'true';
  const config = { access_token: 't', refresh_token: 'r', token_expires_at: Date.now() + 3600_000, granted_scopes: ['gmail.send', 'Mail.Send'] };
  mockAccount.mockImplementation(async () => ({ account_id: 'a', config }));
  mockGmailSend.mockReset().mockResolvedValue({ data: { id: 'm', threadId: 't' } });
  mockPost.mockReset().mockResolvedValue({ status: 202 });
  mockResendSend.mockReset().mockResolvedValue({ data: { id: 'm' }, error: null });
  for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => { jest.useRealTimers(); delete process.env.NONPROD_EMAIL_ALLOW_ALL; });

const REFUSALS = [400, 401, 403, 404, 413, 422];
const OPEN = [408, 409, 500, 502, 503, 504];
const BROKEN = ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ERR_CANCELED', 'EPROTO', 'ECONNABORTED'];
const NEVER_CONNECTED = ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID'];

it('Outlook over its quota (429): not sent', async () => {
  mockPost.mockRejectedValue(http(429));
  expect(await outcome(OUTLOOK)).toBe('not sent');
});

describe.each([['Gmail', GMAIL, mockGmailSend], ['Outlook', OUTLOOK, mockPost]])('%s', (_name, sender, request) => {
  it.each(REFUSALS)('HTTP %i: not sent', async (status) => {
    request.mockRejectedValue(http(status));
    expect(await outcome(sender)).toBe('not sent');
  });
  it.each(OPEN)('HTTP %i: may have been sent', async (status) => {
    request.mockRejectedValue(http(status));
    expect(await outcome(sender)).toBe('may have been sent');
  });
  it.each(BROKEN)('%s during the send: may have been sent', async (code) => {
    request.mockRejectedValue(network(code));
    expect(await outcome(sender)).toBe('may have been sent');
  });
  it.each(NEVER_CONNECTED)('%s: no connection was made, so not sent', async (code) => {
    request.mockRejectedValue(network(code));
    expect(await outcome(sender)).toBe('not sent');
  });
  it('a timeout or reset of the connecting itself, as axios and node-fetch report it: not sent', async () => {
    request.mockRejectedValue(Object.assign(network('ETIMEDOUT'), { cause: Object.assign(network('ETIMEDOUT'), { syscall: 'connect' }) }));
    expect(await outcome(sender)).toBe('not sent');
    request.mockRejectedValue(Object.assign(new Error('request to https://x failed, reason: connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT' }));
    expect(await outcome(sender)).toBe('not sent');
    request.mockRejectedValue(Object.assign(new Error('request to https://x failed, reason: read ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    expect(await outcome(sender)).toBe('may have been sent');
  });
  it('an error that says nothing: may have been sent', async () => {
    request.mockRejectedValue(new Error('something'));
    expect(await outcome(sender)).toBe('may have been sent');
    request.mockRejectedValue('a string');
    expect(await outcome(sender)).toBe('may have been sent');
  });
  it('not connected, no permission, or the account cannot be read: not sent', async () => {
    mockAccount.mockResolvedValue(null);
    expect(await outcome(sender)).toBe('not sent');
    mockAccount.mockResolvedValue({ account_id: 'a', config: { granted_scopes: [] } });
    expect(await outcome(sender)).toBe('not sent');
    mockAccount.mockRejectedValue(new Error('throttled'));
    expect(await outcome(sender)).toBe('not sent');
    expect(request).not.toHaveBeenCalled();
  });
  it('the login cannot be refreshed before the send, also by a dropped connection: not sent', async () => {
    mockAccount.mockResolvedValue({ account_id: 'a', config: { access_token: 't', refresh_token: 'r', token_expires_at: 0, granted_scopes: ['gmail.send', 'Mail.Send'] } });
    mockGmailRefresh.mockRejectedValue(network('ECONNRESET'));
    mockPost.mockRejectedValue(network('ECONNRESET')); // Outlook's refresh is a post too, before the send
    expect(await outcome(sender)).toBe('not sent');
    expect(mockGmailSend).not.toHaveBeenCalled();
  });
  it('our own 60 second limit: may have been sent', async () => {
    jest.useFakeTimers({ now: clock });
    request.mockImplementation(() => new Promise(() => undefined));
    const failed = sendAsSender('u1', sender, MESSAGE).catch((e) => e);
    await jest.advanceTimersByTimeAsync(61_000);
    const err = await failed;
    expect(err).toBeInstanceOf(SenderSendTimeoutError);
    expect(certainlyNotSent(err)).toBe(false);
  });
});

it('Gmail over its quota: refused, waited, refused again: not sent; refused, then a dropped connection: may have been sent', async () => {
  jest.useFakeTimers({ now: clock });
  const wait = async (p: Promise<any>) => { await jest.advanceTimersByTimeAsync(20_000); return p; };
  mockGmailSend.mockRejectedValue(http(429));
  expect(await wait(outcome(GMAIL))).toBe('not sent');
  mockGmailSend.mockReset().mockRejectedValueOnce(http(429)).mockRejectedValue(network('ECONNRESET'));
  expect(await wait(outcome(GMAIL))).toBe('may have been sent');
});

describe('Resend', () => {
  const answer = (statusCode: number | null, message = 'x') => ({ data: null, error: { statusCode, name: 'n', message } });
  it.each(REFUSALS)('answers %i: not sent', async (status) => {
    mockResendSend.mockResolvedValue(answer(status));
    expect(await outcome(RESEND)).toBe('not sent');
  });
  it('answers 429 to every try: not sent', async () => {
    mockResendSend.mockResolvedValue(answer(429));
    expect(await outcome(RESEND)).toBe('not sent');
    expect(mockResendSend).toHaveBeenCalledTimes(3);
  });
  it.each([409, 500, 503])('answers %i: may have been sent', async (status) => {
    mockResendSend.mockResolvedValue(answer(status));
    expect(await outcome(RESEND)).toBe('may have been sent');
  });
  it('the SDK could not get an answer, which it reports without a status: may have been sent', async () => {
    mockResendSend.mockResolvedValue({ data: null, error: { name: 'application_error', message: 'Unable to fetch data. The request could not be resolved.' } });
    expect(await outcome(RESEND)).toBe('may have been sent');
  });
  it.each([[422], [429]])('a try that may have landed, then a refusal (%i): may have been sent', async (status) => {
    mockResendSend.mockResolvedValueOnce(answer(500)).mockResolvedValue(answer(status));
    expect(await outcome(RESEND)).toBe('may have been sent');
    mockResendSend.mockReset().mockRejectedValueOnce(new Error('network')).mockResolvedValue(answer(status));
    expect(await outcome(RESEND)).toBe('may have been sent');
  });
  it('a refusal, then success: sent', async () => {
    mockResendSend.mockResolvedValueOnce(answer(429));
    expect(await outcome(RESEND)).toBe('sent');
  });
  it('no message id in the answer: may have been sent', async () => {
    mockResendSend.mockResolvedValue({ data: {}, error: null });
    expect(await outcome(RESEND)).toBe('may have been sent');
  });
  it('no API key: not sent', async () => {
    mockSecret.value = null;
    expect(await outcome(RESEND)).toBe('not sent');
  });
});

it('everything sendAsSender itself refuses: not sent', async () => {
  expect(await outcome({ ...RESEND, email: 'hi@other.com' })).toBe('not sent');
  expect(await outcome(RESEND, { ...MESSAGE, bcc: 'x@x.com' })).toBe('not sent');
  expect(await outcome({ ...GMAIL, connectedAccountId: undefined })).toBe('not sent');
  expect(await outcome({ ...GMAIL, senderProvider: 'pigeon' })).toBe('not sent');
  mockReserve.mockRejectedValue(new SenderDailyLimitExceededError('r', 1));
  expect(await outcome({ ...RESEND, dailyLimit: 1 })).toBe('not sent');
  mockReserve.mockRejectedValue(new Error('dynamo down'));
  expect(await outcome({ ...RESEND, dailyLimit: 1 })).toBe('not sent');
  expect(mockResendSend).not.toHaveBeenCalled();
  expect(await outcome(GMAIL, { ...MESSAGE, to: 'a@x.com\r\nBcc: b@x.com' })).toBe('not sent');
});

it('what a failure says about the next send', async () => {
  const kindOf = async (sender: any) => sendAsSender('u1', sender, MESSAGE).then(() => 'sent', failureKind);
  for (const status of [400, 413, 422]) { mockPost.mockRejectedValue(http(status)); expect(await kindOf(OUTLOOK)).toBe('address'); }
  for (const status of [401, 403]) { mockPost.mockRejectedValue(http(status)); expect(await kindOf(OUTLOOK)).toBe('sender'); }
  for (const status of [408, 429, 500, 503]) { mockPost.mockRejectedValue(http(status)); expect(await kindOf(OUTLOOK)).toBe('provider'); }
  for (const code of ['ENOTFOUND', 'ECONNRESET']) { mockPost.mockRejectedValue(network(code)); expect(await kindOf(OUTLOOK)).toBe('provider'); }
  mockAccount.mockResolvedValue(null);
  expect(await kindOf(GMAIL)).toBe('sender');
  expect(await kindOf({ ...GMAIL, connectedAccountId: undefined })).toBe('sender');
  mockAccount.mockRejectedValue(new Error('throttled'));
  expect(await kindOf(GMAIL)).toBe('provider');
  expect(failureKind(markNotSent(new Error('x')))).toBe('provider');
  expect(failureKind('a string')).toBe('provider');
});

it("an Outlook error never carries the request with its access token", async () => {
  mockPost.mockRejectedValue(Object.assign(network('ENOTFOUND'), { config: { headers: { Authorization: 'Bearer secret' } } }));
  const err = await sendAsSender('u1', OUTLOOK, MESSAGE).catch((e) => e);
  expect(err).toEqual(expect.objectContaining({ networkCode: 'ENOTFOUND' }));
  expect(require('util').inspect(err, { depth: 10 })).not.toContain('secret');
});

it("the provider's Retry-After, as each one gives it", async () => {
  const quota = (value?: string) => Object.assign(http(429), { response: { status: 429, data: {}, headers: value === undefined ? {} : { 'retry-after': value } } });
  const from = async (sender: any) => sendAsSender('u1', sender, MESSAGE).then(() => -1, retryAfterMs);
  mockPost.mockRejectedValue(quota('17'));
  expect(await from(OUTLOOK)).toBe(17_000);
  mockPost.mockRejectedValue(quota());
  expect(await from(OUTLOOK)).toBe(0);
  mockPost.mockRejectedValue(quota(new Date(Date.now() + 40_000).toUTCString()));
  expect(Math.abs((await from(OUTLOOK)) - 40_000)).toBeLessThan(2000);
  mockPost.mockRejectedValue(quota('soon'));
  expect(await from(OUTLOOK)).toBe(0);
  mockPost.mockRejectedValue(network('ENOTFOUND'));
  expect(await from(OUTLOOK)).toBe(0);
  jest.useFakeTimers({ now: clock });
  mockGmailSend.mockRejectedValue(quota('9'));
  const failed = from(GMAIL);
  await jest.advanceTimersByTimeAsync(20_000);
  expect(await failed).toBe(9_000);
});
