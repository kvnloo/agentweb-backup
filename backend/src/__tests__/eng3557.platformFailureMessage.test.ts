/**
 * ENG-3557: when an X, LinkedIn, Google or YouTube Ads call throws, the agent was told Meta had failed and not to
 * retry. Real routes over HTTP; only the gateway is faked. The X errors come from the real X read and client.
 */
import express from 'express';
import request from 'supertest';

const mockHandle = jest.fn();
jest.mock('../mcp/metaToolkitGateway', () => ({
  authenticateMetaToolkitCaller: jest.fn(),
  handleMetaToolkitCall: (...a: unknown[]) => mockHandle(...a),
  MetaToolkitAuthError: class MetaToolkitAuthError extends Error {},
}));

import router from '../routes/metaToolkit';
import { XAdsApiError } from '../services/xAdsClient';
import { executeXAdsRead } from '../mcp/xAdsToolkitManifest';

const app = express();
app.use(express.json());
app.use('/api/meta-toolkit', router);

type Reply = { status: number; text: () => Promise<string> };
const reply = (status: number, body: string): Reply => ({ status, text: async () => body });

/** The error the real X read throws for one HTTP answer. */
async function xReadError(answer: () => Promise<Reply>): Promise<unknown> {
  const session = { accountId: 'acc1', credentials: { consumerKey: 'ck', consumerSecret: 'cs', token: 't', tokenSecret: 'ts' }, fetchImpl: answer };
  return executeXAdsRead({ action: 'LIST_CAMPAIGNS' }, session as any).then(() => { throw new Error('expected a failure'); }, (e: unknown) => e);
}

/** The message a caller gets for the same failure over MCP and over plain HTTPS. */
async function bothMessages(error: unknown, name: string, args: Record<string, unknown> = {}): Promise<string[]> {
  mockHandle.mockRejectedValue(error);
  const mcp = await request(app).post('/api/meta-toolkit/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }).expect(200);
  expect(mcp.body.error.code).toBe(-32603);
  const rest = await request(app).post(`/api/meta-toolkit/tools/${name}/call`).send({ args }).expect(500);
  return [mcp.body.error.message, rest.body.error];
}

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => undefined); });
afterEach(() => { jest.restoreAllMocks(); mockHandle.mockReset(); });

const RETRY = 'Nothing was changed. Try again in a minute. If it fails again, report it.';

describe('ENG-3557 a failed X read', () => {
  it.each([
    ['an outage', async () => reply(503, '<html>secret upstream page</html>'), 'X Ads had an error (HTTP 503).'],
    ['no answer', async () => { throw new Error('connect ECONNREFUSED 10.0.0.1'); }, 'X Ads did not answer.'],
    ['a body that is not JSON', async () => reply(200, '<html>secret</html>'), 'X Ads sent an answer Zoma could not read.'],
    ['an answer without a list', async () => reply(200, '{}'), 'X Ads sent an answer Zoma could not read.'],
  ] as Array<[string, () => Promise<Reply>, string]>)('%s names X and says a retry is fine', async (_n, answer, happened) => {
    for (const message of await bothMessages(await xReadError(answer), 'x_ads_read')) expect(message).toBe(`${happened} ${RETRY}`);
  });
});

describe('ENG-3557 the other platforms', () => {
  const PLATFORMS = [
    ['x_ads', 'X Ads', 'x_ads_read'], ['linkedin_ads', 'LinkedIn Ads', 'linkedin_ads_read'],
    ['google_ads', 'Google Ads', 'google_ads_read'], ['youtube_ads', 'YouTube Ads', 'youtube_ads_read'],
  ];

  it.each(PLATFORMS)('%s: a read, a preview and a confirmed write each get their own advice', async (prefix, label, readTool) => {
    const error = new TypeError('secret internals at /srv/app');
    const happened = `The ${label} call failed (TypeError).`;
    for (const m of await bothMessages(error, readTool)) expect(m).toBe(`${happened} ${RETRY}`);
    for (const m of await bothMessages(error, `${prefix}_write`, { action: 'CREATE' })) expect(m).toBe(`${happened} ${RETRY}`);
    for (const m of await bothMessages(error, `${prefix}_write`, { action: 'CREATE', confirm: true })) {
      expect(m).toBe(`${happened} The change may have been made. Check with ${readTool} before you try again, so nothing is done twice.`);
    }
  });

  // ENG-3600: over plain HTTPS the arguments may also stand beside `args`, or without it.
  it.each([
    ['inside args', { args: { action: 'CREATE', confirm: true } }],
    ['without args', { action: 'CREATE', confirm: true }],
    ['beside args', { args: { action: 'CREATE' }, confirm: true }],
  ])('a confirmed write with confirm %s may have been made', async (_where, body) => {
    mockHandle.mockRejectedValue(new XAdsApiError('timeout', 0));
    const res = await request(app).post('/api/meta-toolkit/tools/x_ads_write/call').send(body).expect(500);
    expect(mockHandle.mock.calls[0][0].args.confirm).toBe(true);
    expect(res.body.error).toBe('X Ads did not answer. The change may have been made. Check with x_ads_read before you try again, so nothing is done twice.');
  });

  it.each(['google_ads_remove', 'call_google_ads_api', 'call_google_ads_reporting_api'])('%s is a Google tool', async (name) => {
    for (const m of await bothMessages(new Error('x'), name)) expect(m).toMatch(/^The Google Ads call failed \(Error\)\./);
  });

  it('a Google asset upload has no preview step, so it may have been made', async () => {
    for (const m of await bothMessages(new Error('x'), 'google_ads_write', { entity_type: 'ASSET', action: 'UPLOAD' })) expect(m).toMatch(/The change may have been made\./);
  });

  it('a refusal by Google is not called a Meta refusal, keeps its reason and hides a token', async () => {
    const error = Object.assign(new Error('Request failed'), { response: { status: 400, data: { error: { message: 'Unknown field; Authorization: Bearer ya29.abcDEF-123', code: 400 } } } });
    for (const m of await bothMessages(error, 'google_ads_read')) {
      expect(m).toMatch(/^Google Ads refused the request \(HTTP 400\): Unknown field/);
      expect(m).toMatch(/Nothing was changed\. Correct the request before you try again\.$/);
      expect(m).not.toMatch(/Meta|ya29|abcDEF/);
    }
  });

  it('a refused login points at the connection; a rate limit is worth a retry', async () => {
    const withStatus = (status: number) => Object.assign(new Error('x'), { response: { status } });
    for (const m of await bothMessages(withStatus(401), 'google_ads_read')) expect(m).toMatch(/Call zoma_status to check the Google Ads connection\.$/);
    for (const m of await bothMessages(withStatus(429), 'google_ads_read')) expect(m).toBe(`Google Ads refused the request (HTTP 429). ${RETRY}`);
  });
});

describe('ENG-3557 Meta keeps its text', () => {
  it.each(['meta_ads_read', 'list_meta_ads_campaigns', 'zoma_status'])('%s', async (name) => {
    for (const m of await bothMessages(new TypeError('secret'), name, { confirm: true })) {
      expect(m).toBe('Meta Toolkit call failed: internal error (TypeError) before Meta answered. This is not a problem with the request; report it rather than retrying.');
    }
  });

  it('a Meta refusal still carries Meta\'s reason', async () => {
    const error = Object.assign(new Error('Invalid parameter'), { response: { message: 'Invalid parameter', code: 100, error_subcode: 1487079 } });
    for (const m of await bothMessages(error, 'meta_ads_write')) expect(m).toMatch(/^Meta Toolkit call failed: Meta refused the request: Invalid parameter .*subcode 1487079/);
  });
});
