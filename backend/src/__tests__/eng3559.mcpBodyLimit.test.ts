/**
 * ENG-3559: knowledge base files up to the promised 1 MiB get through POST /mcp, and a request that is too large says so. Real route, MCP
 * transport, registry and knowledge base tools over HTTP; only the credential lookups and the self-call to the REST API are doubles.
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

import { KB_TEXT_FILE_MAX_BYTES } from '../mcp/server/apiTools';
import { MCP_MAX_BODY_BYTES, setupMcpServer } from '../mcp/server/mcpServer';

const USER = 'kb-owner';
const KEY = 'aw_owner';
const bytes = (s: string) => Buffer.byteLength(s, 'utf8');

let app: express.Express;
let files: Array<{ filename: string; size: number; key: string }>;
let stored: string | undefined;
const parse = jest.spyOn(JSON, 'parse');

beforeAll(() => {
  delete process.env.MCP_ACCESS_TOKEN;
  app = express();
  setupMcpServer(app);
  // Stands in for app.ts's general handler, which is what answered 500 before.
  app.use((_err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).json({ error: 'Internal server error' }); });
});
afterAll(async () => { await (app as any).mcpShutdown(); });

beforeEach(() => {
  files = [{ filename: 'notes.md', size: 3, key: 'k/notes.md' }];
  stored = undefined;
  mockValidateKey.mockReset().mockImplementation(async (t: string) => (t === KEY ? { keyId: 'k1', userId: USER, scopes: ['tools:read', 'tools:execute'], rateLimitPerMin: 600 } : null));
  mockValidateOAuth.mockReset().mockResolvedValue(null);
  mockFetch.mockReset().mockImplementation(async ({ method, path, body }: any) => {
    if (method === 'GET') return { taskId: 'kb', userId: USER, knowledgeBaseFiles: files.map((f) => ({ ...f })) };
    if (path === '/api/emma/attach-knowledge-base-files') {
      stored = body.files[0].content;
      files.push({ filename: body.files[0].name, size: bytes(stored!), key: 'k/new' });
    } else if (path === '/api/emma/update-knowledge-base-file') {
      stored = body.content;
      files.find((f) => f.filename === body.file_name)!.size = bytes(stored!);
    } else throw new Error(`unexpected ${method} ${path}`);
    return { success: true };
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

/** `raw` is sent as written, so a test controls how the JSON is encoded. */
const post = (raw: string, headers: Record<string, string> = { Authorization: `Bearer ${KEY}` }) =>
  request(app).post('/mcp').set({ Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', ...headers }).send(raw);
const answer = (res: request.Response) => {
  const data = res.text.split('\n').find((l) => l.startsWith('data: '));
  return data ? JSON.parse(data.slice(6)) : res.body;
};
/** Every character as \uXXXX: the longest way JSON has to write text (six bytes for one). */
const escapeAll = (s: string) => Array.from({ length: s.length }, (_, i) => `\\u${s.charCodeAt(i).toString(16).padStart(4, '0')}`).join('');

async function open(): Promise<Record<string, string>> {
  const res = await post(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }));
  expect(res.status).toBe(200);
  const headers = { Authorization: `Bearer ${KEY}`, 'mcp-session-id': res.headers['mcp-session-id'], 'mcp-protocol-version': '2025-03-26' };
  await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), headers);
  return headers;
}

const CREATE = ['create_knowledge_base_file', 'big.md'] as const;
const UPDATE = ['update_knowledge_base_file_content', 'notes.md'] as const;
async function write([name, file_name]: readonly [string, string], content: string, encode = (s: string) => JSON.stringify(s).slice(1, -1)) {
  const frame = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: { kb_id: 'kb', file_name, content: '@@' } } });
  const res = await post(frame.replace('@@', () => encode(content)), await open());
  expect(res.status).toBe(200);
  return JSON.parse(answer(res).result.content[0].text);
}
const fill = (unit: string) => {
  const s = unit.repeat(Math.floor(KB_TEXT_FILE_MAX_BYTES / bytes(unit)));
  return s + 'a'.repeat(KB_TEXT_FILE_MAX_BYTES - bytes(s));
};

describe.each([['create', CREATE], ['update', UPDATE]] as const)('%s, a file of exactly the promised size', (_l, tool) => {
  it.each([
    ['plain letters', 'a', undefined],
    ['line breaks and quotes', '"\n', undefined],
    ['non-English letters', 'é漢😀', undefined],
    ['every character escaped', 'a', escapeAll],
  ] as const)('is saved whole: %s', async (_label, unit, encode) => {
    const content = fill(unit);
    expect(bytes(content)).toBe(KB_TEXT_FILE_MAX_BYTES);
    expect(await write(tool, content, encode)).toMatchObject({ success: true, size_bytes: KB_TEXT_FILE_MAX_BYTES });
    expect(stored === content).toBe(true);
  });

  it.each([['plain', undefined], ['every character escaped', escapeAll]] as const)("one byte more gets the tool's own answer (%s)", async (_label, encode) => {
    const res = await write(tool, 'a'.repeat(KB_TEXT_FILE_MAX_BYTES + 1), encode);
    expect(res).toMatchObject({ success: false, error: `content is ${KB_TEXT_FILE_MAX_BYTES + 1} bytes; the maximum is ${KB_TEXT_FILE_MAX_BYTES} bytes` });
    expect(stored).toBeUndefined();
  });
});

describe('a request over the limit', () => {
  const ping = (size: number) => {
    const frame = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: { pad: '' } });
    return frame.replace('"pad":""', `"pad":"${'a'.repeat(size - frame.length)}"`);
  };

  it('is answered 413 as JSON-RPC, and one of exactly the limit is not', async () => {
    const session = await open();
    expect((await post(ping(MCP_MAX_BODY_BYTES), session)).status).toBe(200);
    const res = await post(ping(MCP_MAX_BODY_BYTES + 1), session);
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.stringContaining(`too large; the maximum is ${MCP_MAX_BODY_BYTES} bytes`) } });
  });

  it('without a credential the limit is still 100 KB', async () => {
    const res = await post(ping(100 * 1024 + 1), {});
    expect(res.status).toBe(413);
    expect(res.body.error.message).toContain('the maximum is 102400 bytes');
    expect((await post(ping(100 * 1024), {})).status).toBe(401);
  });

  it.each(['Bearer aw_wrong', 'Bearer not-a-token'])('with a bad credential (%s) none of the body is parsed', async (Authorization) => {
    const body = ping(1024 * 1024);
    parse.mockClear();
    const res = await post(body, { Authorization });
    expect(res.status).toBe(401);
    expect(parse.mock.calls.some(([text]) => typeof text === 'string' && text.length === body.length)).toBe(false);
  });
});
