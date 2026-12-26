/**
 * ENG-2840: a live MCP session belongs to the credential that opened it. Real MCP SDK transport and server over HTTP, real registry and
 * publishing tool; only the credential lookups, the key re-read and the self-call are doubles.
 *
 * What it protects: a tool's context (auth method, key id, key scopes) is the one of the request that opened the session. Without this
 * binding, a default key of the same account that knew a publishing key's session id could publish through it.
 */
import express from 'express';
import request from 'supertest';

const mockFetch = jest.fn();
const mockValidateKey = jest.fn();
const mockValidateOAuth = jest.fn();

jest.mock('../utils/instanceState', () => ({ isCronEnabled: () => true }));
jest.mock('../services/journeyMilestones', () => ({ ...jest.requireActual('../services/journeyMilestones'), noteProductUse: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: (...a: any[]) => mockFetch(...a) }));
jest.mock('../services/agentApiKeyService', () => ({
  agentApiKeyService: { validateKey: (...a: any[]) => mockValidateKey(...a), keyStillHoldsScope: async () => true },
}));
jest.mock('../mcp/oauth/oauthService', () => ({
  mcpOAuthService: { validateAccessToken: (...a: any[]) => mockValidateOAuth(...a), getClient: jest.fn().mockResolvedValue(null) },
}));
jest.mock('../services/mcpUsageEventsService', () => ({
  ...jest.requireActual('../services/mcpUsageEventsService'),
  recordMcpConnectionAttempt: jest.fn().mockResolvedValue(undefined),
  recordMcpToolUse: jest.fn().mockResolvedValue(undefined),
  recordMcpFirstToolUse: jest.fn().mockResolvedValue(undefined),
}));

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const pilotDir = mkdtempSync(join(process.cwd(), '.pilot-'));
const pilotFile = join(pilotDir, 'draft.db');
process.env.MANAGED_WORK_DB = pilotFile;
const { setupMcpServer } = require('../mcp/server/mcpServer');
afterAll(() => { delete process.env.MANAGED_WORK_DB; rmSync(pilotDir, { recursive: true }); });

const USER = 'session-owner';
const PUBLISHING = ['tools:read', 'tools:execute', 'content:publish'];
/** token -> who it is. The names are the point: two keys and two sign-ins of one account, and a stranger. */
const KEYS: Record<string, { keyId: string; userId: string; scopes: string[] }> = {
  aw_publisher: { keyId: 'key-publisher', userId: USER, scopes: PUBLISHING },
  aw_default: { keyId: 'key-default', userId: USER, scopes: ['tools:read', 'tools:execute'] },
  aw_stranger: { keyId: 'key-stranger', userId: 'someone-else', scopes: PUBLISHING },
};
const OAUTH: Record<string, string> = { 'oauth-first': USER, 'oauth-refreshed': USER };

let app: express.Express;
beforeAll(() => {
  process.env.MCP_HTTP_ENABLED = 'true';
  delete process.env.MCP_ACCESS_TOKEN;
  app = express();
  setupMcpServer(app);
});
afterAll(async () => { await (app as any).mcpShutdown(); });

beforeEach(() => {
  mockFetch.mockReset().mockResolvedValue({ success: true, post_url: 'https://social.test/p/1' });
  mockValidateKey.mockReset().mockImplementation(async (token: string) => (KEYS[token] ? { ...KEYS[token], rateLimitPerMin: 600 } : null));
  mockValidateOAuth.mockReset().mockImplementation(async (token: string) => (OAUTH[token] ? { userId: OAUTH[token], clientId: 'client-1' } : null));
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const post = (token: string, body: unknown, sessionId?: string) => {
  const req = request(app).post('/mcp')
    .set('Authorization', `Bearer ${token}`)
    .set('Accept', 'application/json, text/event-stream');
  if (sessionId) req.set('mcp-session-id', sessionId).set('mcp-protocol-version', '2025-03-26');
  return req.send(body as any);
};
/** The JSON-RPC answer, whether it came back as JSON or as one server-sent event. */
const answer = (res: request.Response) => {
  const data = res.text.split('\n').find((l) => l.startsWith('data: '));
  return data ? JSON.parse(data.slice(6)) : res.body;
};

async function open(token: string): Promise<string> {
  const res = await post(token, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  expect(res.status).toBe(200);
  const sessionId = res.headers['mcp-session-id'];
  expect(sessionId).toBeTruthy();
  await post(token, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
  return sessionId;
}

let n = 0;
const publishCall = () => ({ jsonrpc: '2.0', id: ++n + 1, method: 'tools/call', params: { name: 'emma_publish_social_post', arguments: { account_id: 'a', content: `post ${n} ${Date.now()}`, publish: true } } });

describe('a session opened by a publishing key', () => {
  it('publishes for that key', async () => {
    const session = await open('aw_publisher');
    const res = await post('aw_publisher', publishCall(), session);
    expect(res.status).toBe(200);
    expect(answer(res).result.content[0].text).toContain('"published": true');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a default key of the same account', 'aw_default'],
    ['an OAuth sign-in of the same account', 'oauth-first'],
    ['another account', 'aw_stranger'],
  ])('is not found for %s, and nothing is published', async (_label, token) => {
    const session = await open('aw_publisher');
    const res = await post(token, publishCall(), session);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe(-32001);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  const list = { jsonrpc: '2.0', id: 98, method: 'tools/list' };
  const end = (token: string, sessionId: string) => request(app).delete('/mcp')
    .set('Authorization', `Bearer ${token}`).set('mcp-session-id', sessionId).set('mcp-protocol-version', '2025-03-26');

  it.each([
    ['a default key of the same account', 'aw_default'],
    ['an OAuth sign-in of the same account', 'oauth-first'],
    ['another account', 'aw_stranger'],
  ])('cannot be ended by %s', async (_label, token) => {
    const session = await open('aw_publisher');
    expect((await end(token, session)).status).toBe(204);
    expect((await post('aw_publisher', list, session)).status).toBe(200);
  });

  it('is ended by the key that opened it', async () => {
    const session = await open('aw_publisher');
    expect((await end('aw_publisher', session)).status).toBeLessThan(300);
    expect((await post('aw_publisher', list, session)).status).toBe(404);
  });

  it('cannot be listened to by another key of the same account', async () => {
    const session = await open('aw_publisher');
    const res = await request(app).get('/mcp').set('Authorization', 'Bearer aw_default').set('Accept', 'text/event-stream').set('mcp-session-id', session);
    expect(res.status).toBe(404);
  });
});

describe('other sessions', () => {
  it('a default key is refused the publish on its own session, as a tool answer it can read', async () => {
    const session = await open('aw_default');
    const res = await post('aw_default', publishCall(), session);
    expect(res.status).toBe(200);
    expect(answer(res).result).toMatchObject({ isError: true });
    expect(answer(res).result.content[0].text).toContain("does not hold the 'content:publish' scope");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('a publishing key must open its own session, not borrow a default one', async () => {
    const session = await open('aw_default');
    expect((await post('aw_publisher', publishCall(), session)).status).toBe(404);
  });

  it('an OAuth session survives a refreshed token of the same account, and is not found for an API key', async () => {
    const session = await open('oauth-first');
    const list = { jsonrpc: '2.0', id: 99, method: 'tools/list' };
    expect((await post('oauth-refreshed', list, session)).status).toBe(200);
    expect((await post('aw_publisher', list, session)).status).toBe(404);
  });
});

it('binds managed-work sessions to the opening OAuth client', async () => {
  const before = process.env.MANAGED_WORK_DB;
  process.env.MANAGED_WORK_DB = '/nonexistent';
  try {
    const session = await open('oauth-first');
    mockValidateOAuth.mockResolvedValue({ userId: USER, clientId: 'client-2' });
    expect((await post('oauth-refreshed', { jsonrpc: '2.0', id: 99, method: 'tools/list' }, session)).status).toBe(404);
  } finally {
    if (before === undefined) delete process.env.MANAGED_WORK_DB;
    else process.env.MANAGED_WORK_DB = before;
  }
});
it('returns two draft previews over authenticated MCP and resumes in a fresh session', async () => {
  const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
  const store = new DatabaseSync(pilotFile);
  try {
    store.exec(readFileSync(join(__dirname, '../mcp/server/managedWork.sql'), 'utf8'));
    store.exec(`INSERT INTO grants VALUES ('session-owner','oauth:client-1','synthetic','pilot1',4102444800000,
      'project','brand:v1','Sample','owner','backup','template')`);
  } finally { store.close(); }
  const invoke = async (name: string, args: object) => {
    const session = await open('oauth-first');
    const response = await post('oauth-first', { jsonrpc: '2.0', id: 17, method: 'tools/call',
      params: { name, arguments: args } }, session);
    const result = answer(response).result;
    expect(result).not.toHaveProperty('isError', true);
    return JSON.parse(result.content[0].text);
  };
  const job = await invoke('request_work', { goal: 'two draft ad concepts', constraints: 'draft only',
    request_key: 'order', source_refs: ['brand:v1'] });
  expect(job.artifacts).toHaveLength(2);
  expect(job.artifacts[1].preview).toContain('<svg');
  expect(await invoke('get_work', { work_id: job.work_id })).toEqual(job);
  expect(mockFetch).not.toHaveBeenCalled();
});
