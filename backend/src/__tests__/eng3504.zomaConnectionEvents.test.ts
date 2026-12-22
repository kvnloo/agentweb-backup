/**
 * ENG-3504: a signed-in `initialize` on the Zoma MCP server leaves one connection event.
 * Real route and real event builder; sign-in and the DynamoDB write are faked.
 */
import request from 'supertest';
import express from 'express';

const mockAuthenticate = jest.fn();
const mockHandle = jest.fn();
class MockAuthError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
jest.mock('../mcp/metaToolkitGateway', () => ({
  authenticateMetaToolkitCaller: (...a: unknown[]) => mockAuthenticate(...a),
  handleMetaToolkitCall: (...a: unknown[]) => mockHandle(...a),
  MetaToolkitAuthError: MockAuthError,
}));
jest.mock('../services/signupAttributionService', () => ({ recordToolListRead: jest.fn(async () => undefined) }));
const mockWrite = jest.fn();
jest.mock('../services/evaluationPersistence', () => ({
  ...jest.requireActual('../services/evaluationPersistence'),
  writeWithEvaluationGuard: (...a: unknown[]) => mockWrite(...a),
}));

import router from '../routes/metaToolkit';

const app = express();
app.use(express.json());
app.use('/api/meta-toolkit', router);

const rpc = (method: string, params: unknown = {}, path = '/api/meta-toolkit/mcp') =>
  request(app).post(path).set('Authorization', 'Bearer token').set('User-Agent', 'claude-code/2.1.348 (cli)').send({ jsonrpc: '2.0', id: 1, method, params });
const settle = () => new Promise((resolve) => setImmediate(resolve));
const events = () => mockWrite.mock.calls.map((c) => c[3].Put.Item);

beforeEach(() => {
  mockAuthenticate.mockReset().mockResolvedValue({ userId: 'u1', authMethod: 'oauth', clientId: 'c1' });
  mockHandle.mockReset().mockResolvedValue({ ok: true });
  mockWrite.mockReset().mockResolvedValue(undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('ENG-3504 Zoma connection events', () => {
  it('a signed-in initialize records one Zoma connection with the user, sign-in method and client', async () => {
    await rpc('initialize', { clientInfo: { name: 'claude-code', version: '2' } }, '/api/meta-toolkit/mcp?ref=producthunt').expect(200);
    await settle();
    expect(events()).toHaveLength(1);
    expect(events()[0]).toMatchObject({
      loopId: 'emma-mcp', eventType: 'mcp_connection_attempted', subjectId: 'u1',
      dimensions: { product: 'zoma', authMethod: 'oauth', clientId: 'c1', clientName: 'claude-code', clientType: 'claude_code', userAgent: 'claude-code/2.1.348 (cli)', ref: 'producthunt' },
    });
  });

  it('a Databricks connection is tagged as Databricks', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'u1', authMethod: 'oauth', clientId: 'c1', databricksOrigin: true });
    await rpc('initialize').expect(200);
    await settle();
    expect(events()[0].dimensions.clientType).toBe('databricks');
  });

  it('a refused initialize records nothing', async () => {
    mockAuthenticate.mockRejectedValue(new MockAuthError('Invalid access token.', 401));
    await rpc('initialize').expect(401);
    await settle();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('a failed write is logged and the client still connects', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockWrite.mockRejectedValue(new Error('table unavailable'));
    const res = await rpc('initialize').expect(200);
    await settle();
    expect(res.body.result.serverInfo.title).toBe('Zoma');
    expect(log).toHaveBeenCalledWith('[meta-toolkit] connection event failed:', 'table unavailable');
  });

  it('a write that never finishes does not hold up the answer', async () => {
    mockWrite.mockReturnValue(new Promise(() => undefined));
    await rpc('initialize').timeout(2000).expect(200);
    await settle();
    expect(mockWrite).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a client name that is not text', { clientInfo: { name: { a: 1 } } }, undefined],
    ['no client details', { clientInfo: null }, undefined],
    ['a very long client name', { clientInfo: { name: 'x'.repeat(5000) } }, 'x'.repeat(100)],
  ])('%s is handled', async (_n, params, clientName) => {
    await rpc('initialize', params).expect(200);
    await settle();
    expect(events()[0].dimensions.clientName).toBe(clientName);
  });

  it.each([['ping', {}], ['tools/list', {}], ['tools/call', { name: 'zoma_status' }]])('%s records no connection', async (method, params) => {
    await rpc(method, params).expect(200);
    await settle();
    expect(mockWrite).not.toHaveBeenCalled();
  });
});
