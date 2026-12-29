/**
 * ENG-3449: a rate-limited change says `retryable: true` only when nothing was changed, and a credential an ad
 * platform repeats in its error never reaches the caller. Real routes, gateway and handlers; HTTP, logins and stores are fake.
 */
process.env.ZOMA_X_ADS_ENABLED = 'true';
process.env.ZOMA_GOOGLE_ENABLED = 'true';
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn(), updateAccountConfig: jest.fn() }));
jest.mock('../../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));
jest.mock('../zomaOnboarding', () => ({ ...jest.requireActual('../zomaOnboarding'), assertZomaWriteReady: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../zomaWriteGuard', () => ({ ...jest.requireActual('../zomaWriteGuard'), consumeToken: jest.fn().mockResolvedValue(true) }));
jest.mock('../../utils/crypto', () => ({ ...jest.requireActual('../../utils/crypto'), decryptPassword: (password: string) => ({ password }) }));
jest.mock('../../utils/secretsManager', () => ({
  ...jest.requireActual('../../utils/secretsManager'),
  getXAdsCredentials: jest.fn().mockResolvedValue({ consumerKey: 'consumerkey-one', consumerSecret: 'consumersecret+two' }),
}));

import express from 'express';
import request from 'supertest';
import router, { metaToolkitFailureMessage } from '../../routes/metaToolkit';
import { xUploadMedia } from '../../services/xMediaUpload';
import { redactCredentials } from '../../utils/redactCredentials';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { MetaToolkitRefusal } from '../metaToolkitErrors';
import { refusalRetryMarker, retryNextStep, withRetryMarker } from '../zomaRetryable';

const X_SECRETS = ['consumerkey-one', 'consumersecret+two', 'usertoken-three', 'usersecret-four'];
const ACCOUNTS = [
  { platform: 'x_ads', account_id: 'x1', userId: 'u1', config: { ad_account_id: 'x1', access_token: X_SECRETS[2], access_token_secret: X_SECRETS[3], currency: 'USD' } },
];
const app = express().use(express.json()).use('/t', router);
const realCall = gateway.handleMetaToolkitCall;
const realFetch = global.fetch;
let databricks = false;

beforeEach(() => {
  databricks = false;
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(), listAccounts: jest.fn().mockResolvedValue(ACCOUNTS),
    execute: jest.fn(), recordUsage: jest.fn().mockResolvedValue(true), recordFailure: jest.fn().mockResolvedValue(true), recordRefusal: jest.fn().mockResolvedValue(true),
    recordWrite: jest.fn().mockResolvedValue(true), reportBillableCall: jest.fn(), now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => (databricks
    ? gateway.handleAuthenticatedMetaToolkitCall({ userId: 'u1', authMethod: 'oauth', scopes: ['zoma:read', 'zoma:write'], databricksOrigin: true } as any, req, deps)
    : realCall(req, deps)));
});
afterEach(() => { global.fetch = realFetch; jest.restoreAllMocks(); });

/** X answers a read with the campaign and a change with `status` and `body`. */
const xAnswers = (status: number, body: unknown) => {
  global.fetch = jest.fn().mockImplementation(async (_url: string, init: any) => ((init?.method ?? 'GET') === 'GET'
    ? new Response(JSON.stringify({ data: { id: 'c1', name: 'Summer sale', entity_status: 'ACTIVE' } }), { status: 200 })
    : new Response(JSON.stringify(body), { status }))) as any;
};
const PAUSE = { entity_type: 'CAMPAIGN', action: 'PAUSE', campaign_id: 'c1' };
const http = (body: Record<string, unknown>) => request(app).post('/t/tools/x_ads_write/call').set('Authorization', 'Bearer aw_k').send(body);
const mcp = async (args: Record<string, unknown>) => (await request(app).post('/t/mcp').set('Authorization', 'Bearer aw_k')
  .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x_ads_write', arguments: args } })).body.result;
const confirmArgs = async () => ({ ...PAUSE, confirm: true, preview_token: (await http({ args: PAUSE })).body.result.preview_token });
const LIMIT = { errors: [{ code: 'TOO_MANY_REQUESTS', message: 'Slow down' }] };

describe('a confirmed X change that X refuses for its rate limit', () => {
  it('is retryable over HTTPS, and the next step starts from a new preview', async () => {
    xAnswers(429, LIMIT);
    const { body, status } = await http({ args: await confirmArgs() });
    expect(status).toBe(400);
    expect(body).toMatchObject({ retryable: true, error: expect.stringContaining('nothing was changed') });
    expect(body.next_step).toContain('without confirm for a new preview');
  });

  it('gives the same next step when the arguments are sent beside "args"', async () => {
    xAnswers(429, LIMIT);
    expect((await http(await confirmArgs())).body.next_step).toContain('without confirm for a new preview');
  });

  it('is retryable over MCP, and still a tool error', async () => {
    xAnswers(429, LIMIT);
    const result = await mcp(await confirmArgs());
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ success: false, retryable: true });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ retryable: true });
    expect(result.content[1].text).toContain('without confirm for a new preview');
  });

  it('is retryable for a Databricks caller', async () => {
    xAnswers(429, LIMIT);
    const result = await mcp(await confirmArgs());
    databricks = true;
    const answer = await mcp({ ...PAUSE, confirm: true, preview_token: result ? (await confirmArgs()).preview_token : '' });
    expect(JSON.parse(answer.content[0].text)).toMatchObject({ success: false, retryable: true });
  });

  it.each([[400, 'INVALID_PARAMETER'], [403, 'ACCOUNT_SUSPENDED'], [503, 'SERVICE_UNAVAILABLE']])('is not retryable for HTTP %i', async (status, code) => {
    xAnswers(status, { errors: [{ code, message: 'No' }] });
    expect(JSON.stringify((await http({ args: await confirmArgs() })).body)).not.toContain('retryable');
  });
});

it('never passes on the X credentials that X repeats, plain or URL-encoded', async () => {
  xAnswers(400, { errors: [{ code: 'BAD', message: `sent ${X_SECRETS.join(' ')} ${encodeURIComponent(X_SECRETS[1])}` }] });
  const answer = JSON.stringify((await http({ args: await confirmArgs() })).body);
  expect(answer).toContain('[redacted]');
  for (const secret of [...X_SECRETS, encodeURIComponent(X_SECRETS[1])]) expect(answer).not.toContain(secret);
});

it('never passes on the X credentials from a failed upload', async () => {
  const credentials = { consumerKey: X_SECRETS[0], consumerSecret: X_SECRETS[1], token: X_SECRETS[2], tokenSecret: X_SECRETS[3] };
  const source = { totalBytes: 3, chunks: (async function* () { yield Buffer.from('abc'); })() };
  const fetchImpl = async () => new Response(JSON.stringify({ errors: [{ message: `sent ${X_SECRETS.join(' ')}` }] }), { status: 400 });
  const error = await (xUploadMedia as any)(source, 'image/png', 'tweet_image', { credentials, fetchImpl, now: () => Date.now() }).catch((e: Error) => e);
  expect(error.message).toContain('[redacted]');
  for (const secret of X_SECRETS) expect(error.message).not.toContain(secret);
});

it('keeps the reason and code of an X error that quotes a malformed token', async () => {
  xAnswers(400, { errors: [{ code: 'BAD_TOKEN', message: 'Malformed access token abc' }] });
  expect((await http({ args: await confirmArgs() })).body.error).toContain('X Ads API 400: BAD_TOKEN Malformed access token [redacted]');
});

it('cuts credentials out of an error that is not a refusal', () => {
  const text = metaToolkitFailureMessage(Object.assign(new Error('x'), { response: { status: 400, data: { error: { code: 1, message: 'bad ya29.a0AfH6SMBxyz and developer-token: AbCdEfGhIj' } } } }));
  expect(text).toContain('[redacted]');
  expect(text).not.toMatch(/ya29|AbCdEfGhIj/);
});

it('leaves the text of a preview alone, and cleans a failure', () => {
  const link = 'EAABlackFriday2026RetargetingCampaign';
  expect(gateway.stripCredentials({ success: false, status: 'PREVIEW', preview_token: 'v1', preview: link })).toMatchObject({ preview: link });
  expect(gateway.stripCredentials({ success: false, message: link })).toMatchObject({ message: '[redacted]' });
});

describe('withRetryMarker', () => {
  it.each([
    ['Google 429', { success: false, status: 'FAILED', code: 429, message: 'RESOURCE_EXHAUSTED: Too many requests. Retry in 30 seconds.' }, { retryable: true, retry_after_seconds: 30 }],
    ['Google by its code', { success: false, status: 'FAILED', errorCode: 'RESOURCE_EXHAUSTED', message: 'x' }, { retryable: true }],
    ['Meta by its code', { success: false, status: 'FAILED', errorCode: 'rate_limit', code: 400, message: '(#17) limit' }, { retryable: true }],
    ['LinkedIn with its own wait', { success: false, error_type: 'rate_limited', code: 429, retry_after_seconds: 60, message: 'x' }, { retryable: true, retry_after_seconds: 60 }],
  ])('marks %s', (_name, result, expected) => { expect(withRetryMarker(result)).toMatchObject(expected); });

  it.each([
    ['an unknown outcome', { success: false, verification: 'UNCONFIRMED', code: 429 }],
    ['a change made in part', { success: false, verification: 'MISMATCH', code: 429 }],
    ['a Meta limit after a change', { success: false, rate_limited: true, message: 'may have executed' }],
    ['a rejected value', { success: false, status: 'FAILED', code: 400, message: 'bad' }],
    ['a success', { success: true, code: 429 }],
  ])('leaves %s alone', (_name, result) => { expect(withRetryMarker(result)).toBe(result); });
});

it('does not call a refusal retryable when something was already made', () => {
  expect(refusalRetryMarker(new MetaToolkitRefusal('x', { code: 429 }))).toEqual({ retryable: true });
  expect(refusalRetryMarker(new MetaToolkitRefusal('x', { code: 429, partial: true }))).toBeUndefined();
  expect(refusalRetryMarker(new MetaToolkitRefusal('x'))).toBeUndefined();
});

it('tells a read to try once more, and names the wait', () => {
  expect(retryNextStep({ retryable: true, retry_after_seconds: 30 }, {})).toContain('Wait 30 seconds, then try once more');
  expect(refusalRetryMarker(new MetaToolkitRefusal('LinkedIn is limiting. Wait about 60 seconds, then try once more.', { code: 429 }))).toEqual({ retryable: true, retry_after_seconds: 60 });
});

describe('redactCredentials', () => {
  it.each([
    ['Meta', '(#190) bad EAABsbCS1iHgBAKZCxyz0123456789 end', 'EAABsbCS1iHgBAKZCxyz0123456789'],
    ['Google access', 'token ya29.a0AfH6SMBx-y_z refused', 'ya29.a0AfH6SMBx-y_z'],
    ['Google refresh', 'grant 1//0gAbCdEfGhIjKlMnOpQrStUv bad', '1//0gAbCdEfGhIjKlMnOpQrStUv'],
    ['a bearer token', 'Authorization: Bearer abcdefghijklmnop1234 refused', 'abcdefghijklmnop1234'],
    ['X', 'oauth_token=12345-AbCdEfGh&x=1', '12345-AbCdEfGh'],
    ['X secret in JSON', '{"oauth_token_secret":"AbCdEfGhIj"}', 'AbCdEfGhIj'],
    ['escaped JSON', '{\\"refresh_token\\":\\"AbCdEfGhIj\\"}', 'AbCdEfGhIj'],
    ['developer token', 'developer-token: AbCdEfGhIj', 'AbCdEfGhIj'],
  ])('cuts out %s', (_name, text, secret) => { expect(redactCredentials(text)).not.toContain(secret); });

  it.each(['The bearer token is invalid', 'access_token: expired', 'Campaign "EAABlack" was refused', 'preview_token v1.1766.abcdefghijkl was already used', 'Retry in 30 seconds',
    'access_token: required_parameter', 'client_secret: must-be-set', 'Bearer responsibilities-guide', 'https://shop.com/?id_token=landing-page-one'])('keeps "%s"', (text) => {
    expect(redactCredentials(text)).toBe(text);
  });
});
