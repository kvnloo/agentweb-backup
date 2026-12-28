import request from 'supertest';
import express from 'express';

class MockAuthError extends Error {
  status: number;
  retryAfterSeconds?: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
class MockRefusal extends Error {}

const mockAuthenticate = jest.fn();
const mockHandle = jest.fn();
const mockManifest = jest.fn((..._args: any[]) => [{ name: 'meta_get_insights', inputSchema: { type: 'object' } }]);

const mockPageRead = jest.fn().mockResolvedValue('');
const mockToolListRead = jest.fn(async (..._args: any[]) => undefined);
jest.mock('../services/signupAttributionService', () => ({ recordToolListRead: (...a: any[]) => mockToolListRead(...a), recordAgentPageRead: (...a: any[]) => mockPageRead(...a) }));

jest.mock('../mcp/metaToolkitGateway', () => ({
  authenticateMetaToolkitCaller: (...a: any[]) => mockAuthenticate(...a),
  handleMetaToolkitCall: (...a: any[]) => mockHandle(...a),
  MetaToolkitAuthError: MockAuthError,
}));
jest.mock('../mcp/metaToolkitManifest', () => ({
  getMetaToolkitManifest: (...a: any[]) => mockManifest(...a),
  MetaToolkitRefusal: MockRefusal,
}));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const router = require('../routes/metaToolkit').default;

const app = express();
app.use(express.json());
app.use('/api/meta-toolkit', router);

const rpc = (body: any, auth?: string) => {
  const r = request(app).post('/api/meta-toolkit/mcp');
  if (auth) r.set('Authorization', auth);
  return r.send(body);
};

describe('ENG-2295 Meta Toolkit MCP endpoint', () => {
  beforeEach(() => jest.clearAllMocks());

  // ENG-2303 P1: initialize used to be served anonymously, which left MCP clients "connected"
  // without ever starting OAuth. It now requires a bearer and answers 401 + RFC 9728 challenge.
  it('initialize returns server info and tools capability for an authenticated caller', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'u1' });
    const res = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }, 'Bearer aw_x').expect(200);
    expect(res.body.id).toBe(1);
    expect(res.body.result.protocolVersion).toBe('2025-03-26');
    expect(res.body.result.capabilities.tools).toBeDefined();
    expect(res.body.result.serverInfo.name).toBe('agentweb-meta-toolkit');
  });

  it('starts authenticated instructions with the decision rule', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'u1' });
    const res = await rpc({ jsonrpc: '2.0', id: 31, method: 'initialize' }, 'Bearer example').expect(200);
    expect(res.body.result.instructions).toMatch(/^Use Zoma /);
    expect(res.body.result.instructions).toContain('Call zoma_status first.');
  });

  it('serves a short skill with setup guidance and a live tool index', async () => {
    const res = await request(app).get('/api/meta-toolkit/skill.md').expect(200);
    expect(res.text).toMatch(/^---\nname: zoma-ads\n[\s\S]*?\n---\n\n## When to use Zoma/);
    expect(res.text).toContain('meta_get_insights');
    expect(res.text).toContain('POST https://api.agentweb.pro/api/zoma/setup');
  });

  it('returns a tool result for explicit authenticated account recovery, not an auth challenge', async () => {
    const error = new MockAuthError('No usable Meta ad account is connected.', 403);
    mockHandle.mockRejectedValueOnce(Object.assign(error, { connectionRecovery: { error: 'not_connected', platform: 'meta' } }));
    const res = await rpc({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'list_meta_ads_campaigns' } }, 'Bearer example').expect(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(res.body.result.isError).toBe(true);
    expect(JSON.parse(res.body.result.content[0].text)).toMatchObject({ error: 'not_connected', next_tool: 'zoma_status' });
  });

  it('notifications get 202 with no body', async () => {
    const res = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }).expect(202);
    expect(res.text).toBe('');
  });

  const CHALLENGE =
    'Bearer resource_metadata="https://api.agentweb.pro/.well-known/oauth-protected-resource/api/meta-toolkit/mcp", scope="mcp:tools"';

  it('unauthenticated initialize is 401 with an RFC 9728 challenge pointing at the toolkit metadata', async () => {
    mockAuthenticate.mockRejectedValue(new MockAuthError('Missing access token.', 401));
    const res = await rpc({ jsonrpc: '2.0', id: 20, method: 'initialize', params: {} }).expect(401);
    expect(res.headers['www-authenticate']).toBe(CHALLENGE);
    expect(res.body.result).toBeUndefined();
  });

  it('a presented-but-invalid token gets error="invalid_token" in the challenge', async () => {
    mockAuthenticate.mockRejectedValue(new MockAuthError('Invalid access token.', 401));
    const res = await rpc({ jsonrpc: '2.0', id: 21, method: 'initialize', params: {} }, 'Bearer bogus').expect(401);
    expect(res.headers['www-authenticate']).toBe(`${CHALLENGE}, error="invalid_token"`);
  });

  // ENG-2747: this used to be 401 ("manifest not exposed"). The founders have since published the
  // default tool list (docs.agentweb.pro/zoma, /api/meta-toolkit/skill.md), and MCP directories
  // score a server on the tools/list they can make with no credentials. Signing in is still forced
  // by initialize, and tool calls still need a token.
  it('counts a served tool list as a read, signed in or not, and never a refused one or any other method', async () => {
    mockToolListRead.mockClear();
    await rpc({ jsonrpc: '2.0', id: 40, method: 'tools/list' }).expect(200);
    expect(mockToolListRead).toHaveBeenCalledTimes(1);
    mockAuthenticate.mockResolvedValueOnce({ userId: 'u1' });
    await rpc({ jsonrpc: '2.0', id: 41, method: 'tools/list' }, 'Bearer aw_x').expect(200);
    expect(mockToolListRead).toHaveBeenCalledTimes(2);
    mockAuthenticate.mockRejectedValueOnce(new MockAuthError('expired', 401));
    await rpc({ jsonrpc: '2.0', id: 42, method: 'tools/list' }, 'Bearer expired').expect(401);
    await rpc({ jsonrpc: '2.0', id: 43, method: 'ping' }).expect(200);
    expect(mockToolListRead).toHaveBeenCalledTimes(2);
    expect(mockToolListRead.mock.calls[0][0]).toEqual(expect.objectContaining({ 'content-type': expect.any(String) }));
  });

  it('a read counter that fails or never answers cannot change the tool list', async () => {
    mockToolListRead.mockRejectedValueOnce(new Error('counter down'));
    await rpc({ jsonrpc: '2.0', id: 45, method: 'tools/list' }).expect(200);
    mockToolListRead.mockReturnValueOnce(new Promise(() => undefined));
    const res = await rpc({ jsonrpc: '2.0', id: 46, method: 'tools/list' }).expect(200);
    expect(res.body.result.tools.length).toBeGreaterThan(0);
  });

  it('tools/list with no Authorization header returns the public manifest without authenticating', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }).expect(200);
    expect(mockAuthenticate).not.toHaveBeenCalled();
    expect(res.headers['www-authenticate']).toBeUndefined();
    expect(res.body.result.tools).toEqual([
      { name: 'meta_get_insights', title: 'Meta Get Insights', inputSchema: { type: 'object' }, annotations: { title: 'Meta Get Insights', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } },
    ]);
    // The anonymous list follows the global measurement-reports flag only (no per-user lookup).
    expect(mockManifest).toHaveBeenCalledWith(undefined, { measurementReports: false, xMedia: false });
    process.env.ZOMA_MEASUREMENT_REPORTS_ENABLED = 'true';
    try {
      await rpc({ jsonrpc: '2.0', id: 25, method: 'tools/list' }).expect(200);
      expect(mockManifest).toHaveBeenLastCalledWith(undefined, { measurementReports: true, xMedia: false });
    } finally {
      delete process.env.ZOMA_MEASUREMENT_REPORTS_ENABLED;
    }
  });

  it('an empty Authorization header gets the same public list; a bare "Bearer" is still 401', async () => {
    const empty = await rpc({ jsonrpc: '2.0', id: 26, method: 'tools/list' }, ' ').expect(200);
    expect(empty.body.result.tools).toHaveLength(1);
    mockAuthenticate.mockRejectedValue(new MockAuthError('Missing access token.', 401));
    await rpc({ jsonrpc: '2.0', id: 27, method: 'tools/list' }, 'Bearer').expect(401);
    expect(mockAuthenticate).toHaveBeenCalledWith('Bearer');
  });

  it('a presented token on tools/list is still validated: invalid or expired stays 401 and nothing is listed', async () => {
    mockAuthenticate.mockRejectedValue(new MockAuthError('Invalid access token.', 401));
    const res = await rpc({ jsonrpc: '2.0', id: 22, method: 'tools/list' }, 'Bearer expired').expect(401);
    expect(mockAuthenticate).toHaveBeenCalledWith('Bearer expired');
    expect(res.headers['www-authenticate']).toBe(`${CHALLENGE}, error="invalid_token"`);
    expect(res.body.result).toBeUndefined();
    expect(mockManifest).not.toHaveBeenCalled();
  });

  it('without a token, initialize and tools/call are still 401 even though tools/list is public', async () => {
    mockAuthenticate.mockRejectedValue(new MockAuthError('Missing access token.', 401));
    const init = await rpc({ jsonrpc: '2.0', id: 23, method: 'initialize', params: {} }).expect(401);
    expect(init.headers['www-authenticate']).toBe(CHALLENGE);
    mockHandle.mockRejectedValue(new MockAuthError('Missing access token.', 401));
    const call = await rpc({ jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'meta_get_insights', arguments: {} } }).expect(401);
    expect(call.headers['www-authenticate']).toBe(CHALLENGE);
    expect(call.body.result).toBeUndefined();
    expect(call.body.error.message).toContain('Zoma is not connected');
    // initialize is the first thing a disconnected client sends, so it carries the same steps.
    expect(init.body.error.message).toBe(call.body.error.message);
  });

  describe('the not-connected message', () => {
    const anonymousCall = (query = '') => {
      mockHandle.mockRejectedValue(new MockAuthError('Missing access token.', 401));
      return request(app).post(`/api/meta-toolkit/mcp${query}`)
        .send({ jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'meta_get_insights', arguments: {} } });
    };
    const withBackendUrl = async (url: string | undefined, run: () => Promise<void>) => {
      const before = process.env.BACKEND_URL;
      if (url === undefined) delete process.env.BACKEND_URL; else process.env.BACKEND_URL = url;
      try { await run(); } finally {
        if (before === undefined) delete process.env.BACKEND_URL; else process.env.BACKEND_URL = before;
      }
    };

    it('gives every step needed to finish connecting', async () => {
      await withBackendUrl(undefined, async () => {
        const { message } = (await anonymousCall().expect(401)).body.error;
        expect(message).toContain('POST {"chose":"<how>"} as JSON to https://api.agentweb.pro/api/zoma/setup?ref=connect_error');
        expect(message).toContain('user_named, searched, memory, in_project or unsure');
        expect(message).toContain('POST {"device_code":"..."} as JSON to https://api.agentweb.pro/api/zoma/setup/poll');
        expect(message).toContain('Relay any question or link it returns');
        expect(message).toContain('Authorization: Bearer <access_token>');
        expect(message).toContain('zoma_status');
        expect(message).toContain('https://api.agentweb.pro/api/meta-toolkit/skill.md');
      });
    });

    it('points at the server it came from, never production, when BACKEND_URL is set', async () => {
      await withBackendUrl('https://api-stage.agentweb.pro/', async () => {
        const res = await anonymousCall().expect(401);
        const { message } = res.body.error;
        expect(res.headers['www-authenticate']).toContain('https://api-stage.agentweb.pro/');
        expect(message).toContain('https://api-stage.agentweb.pro/api/zoma/setup?ref=connect_error');
        expect(message).toContain('https://api-stage.agentweb.pro/api/zoma/setup/poll');
        expect(message).not.toContain('https://api.agentweb.pro');
      });
    });

    it("keeps the caller's own ?ref= so the sign-up is credited to where it came from", async () => {
      await withBackendUrl(undefined, async () => {
        const { message } = (await anonymousCall('?ref=registry_x').expect(401)).body.error;
        expect(message).toContain('/api/zoma/setup?ref=registry_x.');
        expect(message).not.toContain('connect_error');
      });
    });

    it('a presented but bad token keeps the old message', async () => {
      mockHandle.mockRejectedValue(new MockAuthError('Invalid access token.', 401));
      const res = await rpc({ jsonrpc: '2.0', id: 31, method: 'tools/call', params: { name: 'meta_get_insights', arguments: {} } }, 'Bearer expired').expect(401);
      expect(res.body.error.message).toBe('Invalid access token.');
    });

    it('an empty bearer carries no token, so it gets the connect steps', async () => {
      mockHandle.mockRejectedValue(new MockAuthError('Missing access token.', 401));
      const res = await rpc({ jsonrpc: '2.0', id: 32, method: 'tools/call', params: { name: 'meta_get_insights', arguments: {} } }, 'Bearer').expect(401);
      expect(res.body.error.message).toContain('Zoma is not connected');
    });
  });

  it('tools/list returns only the manifest for an authenticated caller', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'u1' });
    const res = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, 'Bearer aw_x').expect(200);
    expect(mockAuthenticate).toHaveBeenCalledWith('Bearer aw_x');
    // ENG-2747: an unclassified tool is advertised with the conservative (destructive) annotations.
    expect(res.body.result.tools).toEqual([
      { name: 'meta_get_insights', title: 'Meta Get Insights', inputSchema: { type: 'object' }, annotations: { title: 'Meta Get Insights', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } },
    ]);
  });

  it('tools/list shows a Databricks-origin caller every tool, labelled, with approval_code on confirming tools', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'u1', authMethod: 'oauth', databricksOrigin: true });
    mockManifest.mockReturnValueOnce([
      { name: 'list_meta_ads_campaigns', inputSchema: { type: 'object' } },
      { name: 'meta_ads_write', inputSchema: { type: 'object', properties: { confirm: { type: 'boolean' } } } as { type: string } },
      { name: 'meta_list_catalogs', inputSchema: { type: 'object' } },
      { name: 'ads_library_search', inputSchema: { type: 'object' } },
    ]);
    const res = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/list' }, 'Bearer t').expect(200);
    // Every tool other clients get (minus ones no customer can use); confirming tools also take approval_code.
    expect(res.body.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_meta_ads_campaigns', 'meta_ads_write', 'meta_list_catalogs']);
    expect(res.body.result.tools[0].annotations.readOnlyHint).toBe(true);
    expect(res.body.result.tools[1].inputSchema.properties.approval_code).toEqual(expect.objectContaining({ type: 'string' }));
  });

  it('tools/call routes through the gateway and wraps the result as text content', async () => {
    mockHandle.mockResolvedValue({ rows: [1] });
    const res = await request(app)
      .post('/api/meta-toolkit/mcp')
      .set('Authorization', 'Bearer aw_key')
      .set('User-Agent', 'claude-code/2')
      .set('Mcp-Session-Id', 's-9')
      .send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'meta_get_insights', arguments: { account_id: '1' } } })
      .expect(200);
    expect(mockHandle).toHaveBeenCalledWith({
      authorization: 'Bearer aw_key',
      toolName: 'meta_get_insights',
      args: { account_id: '1' },
      sessionId: 's-9',
      userAgent: 'claude-code/2',
      // ENG-3225: the route learns whether the caller is Databricks-origin to shape the next step.
      onCaller: expect.any(Function),
    });
    // ENG-3134: the result, then one actionable next step.
    expect(res.body.result.isError).toBe(false);
    expect(res.body.result.content[0]).toEqual({ type: 'text', text: '{"rows":[1]}' });
    expect(res.body.result.content[1].text).toMatch(/^\nNext step: /);
    expect(res.body.result.content).toHaveLength(2);
  });

  it('tools/call auth failures are HTTP 401/403, never executed past the gateway', async () => {
    mockHandle.mockRejectedValueOnce(new MockAuthError('Invalid access token.', 401));
    await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'meta_get_insights' } }).expect(401);
    mockHandle.mockRejectedValueOnce(new MockAuthError('That Meta ad account is not connected to this account.', 403));
    const res = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'meta_get_insights' } }, 'Bearer x').expect(403);
    expect(res.body.error.message).toMatch(/not connected/);
  });

  it('tools/call refusal is an isError tool result', async () => {
    mockHandle.mockRejectedValue(new MockRefusal('Write blocked by anomaly gate.'));
    const res = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'call_meta_marketing_api' } }, 'Bearer x').expect(200);
    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0]).toEqual({ type: 'text', text: 'Write blocked by anomaly gate.' });
    expect(res.body.result.content[1].text).toMatch(/^\nNext step: .*zoma_status/);
  });

  it('ENG-3805: a link at the end of a refusal stays whole when a client joins the text blocks', async () => {
    const link = 'https://www.facebook.com/v25.0/dialog/oauth?client_id=1&response_type=code&auth_type=rerequest';
    mockHandle.mockRejectedValue(new MockRefusal(`Reconnect Meta → ${link}`));
    const res = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'meta_list_catalogs' } }, 'Bearer x').expect(200);
    const joined = res.body.result.content.map((block: { text: string }) => block.text).join('');
    expect(joined.match(/https:\S+/)[0]).toBe(link);
  });

  it('unexpected errors are -32603 without leaking details', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockHandle.mockRejectedValue(new Error('graph.facebook.com secret internals'));
    const res = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'meta_get_insights' } }, 'Bearer x').expect(200);
    expect(res.body.error.code).toBe(-32603);
    // Not the bare generic message (it gave the caller nothing to act on), and still no internals.
    expect(res.body.error.message).toMatch(/^Meta Toolkit call failed: internal error \(Error\)/);
    expect(res.body.error.message).not.toMatch(/secret|graph\.facebook/);
  });

  it('missing tool name is -32602; unknown method is -32601; malformed body is -32600', async () => {
    let res = await rpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: {} }, 'Bearer x').expect(200);
    expect(res.body.error.code).toBe(-32602);
    expect(mockHandle).not.toHaveBeenCalled();
    res = await rpc({ jsonrpc: '2.0', id: 10, method: 'resources/list' }).expect(200);
    expect(res.body.error.code).toBe(-32601);
    res = await rpc({ id: 11, method: 'tools/list' }).expect(400);
    expect(res.body.error.code).toBe(-32600);
  });

  it('protocol negotiation, id validation, array arguments and GET follow the MCP spec', async () => {
    mockAuthenticate.mockResolvedValue({ userId: 'u1' });
    let res = await rpc({ jsonrpc: '2.0', id: 12, method: 'initialize', params: { protocolVersion: '2099-01-01' } }).expect(200);
    expect(res.body.result.protocolVersion).toBe('2025-06-18');
    res = await rpc({ jsonrpc: '2.0', id: null, method: 'initialize', params: {} }).expect(400);
    expect(res.body).toMatchObject({ id: null, error: { code: -32600 } });
    res = await rpc({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'meta_get_insights', arguments: [1] } }, 'Bearer x').expect(200);
    expect(res.body.error.code).toBe(-32602);
    expect(mockHandle).not.toHaveBeenCalled();
    await request(app).get('/api/meta-toolkit/mcp').expect(405);
  });

  it('records a read of each agent guide and adds the returned text at its end, uncached; with no text the guide is unchanged', async () => {
    const plain = await request(app).get('/api/meta-toolkit/skill.md').expect(200);
    mockPageRead.mockClear();
    mockPageRead.mockResolvedValueOnce('CODE-1').mockResolvedValueOnce('CODE-2');
    const skill = await request(app).get('/api/meta-toolkit/skill.md').expect(200);
    const reference = await request(app).get('/api/meta-toolkit/reference.md').expect(200);
    expect(mockPageRead.mock.calls.map(([c]) => [c.kind, c.page])).toEqual([['agent', '/api/meta-toolkit/skill.md'], ['docs', '/api/meta-toolkit/reference.md']]);
    expect(skill.text).toBe(`${plain.text.trimEnd()}\n\nCODE-1\n`);
    expect(skill.headers['cache-control']).toBe('no-store');
    expect(reference.text.endsWith('\n\nCODE-2\n')).toBe(true);
  });

  it('ENG-2303 P5: serves the agent skill guide publicly as markdown', async () => {
    const res = await request(app).get('/api/meta-toolkit/skill.md').expect(200);
    expect(res.headers['content-type']).toMatch(/text\/markdown/);
    expect(res.text).toContain('zoma_status');
    expect(res.text).toContain('preview_token');
    expect(res.text).toContain('Enabling delivery is a separate preview and approval.');
    await request(app).get('/api/meta-toolkit/reference.md').expect(200);
    expect(mockAuthenticate).not.toHaveBeenCalled();
  });
});
