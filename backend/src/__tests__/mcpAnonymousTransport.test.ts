/**
 * ENG-984 — lazy auth on the MCP transport.
 *
 * This deliberately opens a door that was closed, so the assertions are mostly
 * about what still does NOT get through. The permitted set is tiny and explicit;
 * everything else must fail closed, including malformed input.
 */

import {
  ANONYMOUS_TOOLS,
  MCP_ANONYMOUS_FLAG,
  isAnonymousDiscoveryEnabled,
  isAnonymouslyPermitted,
  newAnonymousUserId,
  anonymousUserIdForSession,
} from '../mcp/server/anonymousTransport';
import { isAnonymousUserId } from '../mcp/anonymousToolAccess';

describe('ENG-984: the rollback flag', () => {
  const original = process.env[MCP_ANONYMOUS_FLAG];
  afterEach(() => {
    if (original === undefined) delete process.env[MCP_ANONYMOUS_FLAG];
    else process.env[MCP_ANONYMOUS_FLAG] = original;
  });

  it('is OFF unless explicitly set to "true"', () => {
    delete process.env[MCP_ANONYMOUS_FLAG];
    expect(isAnonymousDiscoveryEnabled()).toBe(false);

    // Anything other than the exact string is off — no truthiness games on a
    // flag that opens an unauthenticated path.
    for (const v of ['1', 'yes', 'TRUE', 'on', '']) {
      process.env[MCP_ANONYMOUS_FLAG] = v;
      expect(isAnonymousDiscoveryEnabled()).toBe(false);
    }

    process.env[MCP_ANONYMOUS_FLAG] = 'true';
    expect(isAnonymousDiscoveryEnabled()).toBe(true);
  });
});

describe('ENG-984: what a stranger may do', () => {
  it('permits the discovery methods and nothing more', () => {
    for (const method of ['initialize', 'notifications/initialized', 'ping', 'tools/list']) {
      expect(isAnonymouslyPermitted({ jsonrpc: '2.0', id: 1, method })).toBe(true);
    }
  });

  it('refuses every method that is not discovery', () => {
    for (const method of [
      'tools/call',
      'resources/list',
      'resources/read',
      'prompts/list',
      'completion/complete',
      'logging/setLevel',
      'sampling/createMessage',
    ]) {
      expect(isAnonymouslyPermitted({ jsonrpc: '2.0', id: 1, method })).toBe(false);
    }
  });

  it('refuses a tools/call for a tool that is not explicitly allowlisted', () => {
    // Every real tool except the one SSRF-guarded demo tool (ENG-1034).
    for (const name of [
      'emma_run_marketing_task',
      'emma_get_brand_profile',
      'emma_find_leads',
      'send_email',
      'generate_image',
      'freeze_user_account',
    ]) {
      expect(isAnonymouslyPermitted({ method: 'tools/call', params: { name } })).toBe(false);
    }
    expect([...ANONYMOUS_TOOLS]).toEqual(['emma_review_site']);
  });
});

describe('ENG-984: it fails closed on anything ambiguous', () => {
  it('refuses malformed and empty bodies', () => {
    for (const body of [undefined, null, '', 0, 'tools/list', [], {}, { method: 123 }, { params: {} }]) {
      expect(isAnonymouslyPermitted(body as unknown)).toBe(false);
    }
  });

  it('refuses a tools/call whose name is missing or not a string', () => {
    expect(isAnonymouslyPermitted({ method: 'tools/call' })).toBe(false);
    expect(isAnonymouslyPermitted({ method: 'tools/call', params: {} })).toBe(false);
    expect(isAnonymouslyPermitted({ method: 'tools/call', params: { name: 42 } })).toBe(false);
  });

  it('refuses a batch if ANY entry is protected', () => {
    // The smuggling case: a protected call riding beside a discovery one.
    const batch = [
      { method: 'initialize' },
      { method: 'tools/call', params: { name: 'send_email' } },
    ];
    expect(isAnonymouslyPermitted(batch)).toBe(false);
  });

  it('permits a batch only when every entry is discovery', () => {
    expect(isAnonymouslyPermitted([{ method: 'initialize' }, { method: 'tools/list' }])).toBe(true);
  });
});

describe('ENG-984: the anonymous identity', () => {
  it('is recognised as anonymous by the ENG-822 predicate', () => {
    // Second line of defence: even if a request reaches a handler, the existing
    // requiresUserAccount guard must still see it as account-less.
    const id = newAnonymousUserId();
    expect(id.startsWith('anon_')).toBe(true);
    expect(isAnonymousUserId(id)).toBe(true);
  });

  it('is unique per request, so no two visitors share a session identity', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newAnonymousUserId()));
    expect(ids.size).toBe(50);
  });

  it('never looks like a real account id', () => {
    // A real userId is a bare uuid. If an anonymous id could be mistaken for one
    // the IDOR control would have something to bite on.
    expect(newAnonymousUserId()).not.toMatch(/^[0-9a-f-]{36}$/);
  });
});

// ── Integrated route coverage (Greptile P2 on #2319) ────────────────────────
// The tests above exercise the predicate. They would still pass if the
// middleware never consulted it, so they cannot prove the route behaves. These
// drive the real middleware over HTTP.

import express from 'express';
import request from 'supertest';

jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn() } }));
// This suite exercises auth middleware only. Do not boot tool handlers or
// periodic authenticated-quota cleanup as a side effect of importing it.
jest.mock('../mcp/server/mcpServerCore', () => ({ createMcpServer: jest.fn() }));
jest.mock('../middleware/rateLimiter', () => ({
  RateLimiter: jest.fn().mockImplementation(() => ({
    check: jest.fn(() => { throw new Error('Anonymous/invalid credentials must not reach authenticated quotas'); }),
  })),
}));
jest.mock('../services/mcpUsageEventsService', () => ({
  classifyMcpClient: jest.fn().mockReturnValue('unknown'),
  recordMcpConnectionAttempt: jest.fn(),
}));

import { validateMcpAccessToken } from '../mcp/server/mcpServer';
import { agentApiKeyService } from '../services/agentApiKeyService';
import { mcpOAuthService } from '../mcp/oauth/oauthService';

function appWithMiddleware() {
  const app = express();
  app.use(express.json());
  app.post('/mcp', validateMcpAccessToken as any, (req, res) => {
    res.json({ ok: true, principal: (req as any)._agentApiUserId, auth: (req as any)._mcpAuthMethod });
  });
  return app;
}

describe('ENG-984: the route itself, not just the predicate', () => {
  const original = process.env[MCP_ANONYMOUS_FLAG];
  beforeEach(() => { process.env[MCP_ANONYMOUS_FLAG] = 'true'; });
  afterEach(() => {
    if (original === undefined) delete process.env[MCP_ANONYMOUS_FLAG];
    else process.env[MCP_ANONYMOUS_FLAG] = original;
  });

  it('lets an unauthenticated tools/list through and tags it anonymous', async () => {
    const res = await request(appWithMiddleware()).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(200);
    expect(res.body.auth).toBe('anonymous');
    expect(res.body.principal).toMatch(/^anon_/);
  });

  it('still 401s an unauthenticated tools/call, with the Connect challenge', async () => {
    const res = await request(appWithMiddleware())
      .post('/mcp')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'emma_find_leads' } });

    expect(res.status).toBe(401);
    // The header a compliant client turns into an inline Connect card — the
    // whole point of the 401 (ENG-985 makes it a signup).
    expect(res.headers['www-authenticate']).toMatch(/Bearer/i);
  });

  it('gives the SAME principal for every request in one session', async () => {
    // The bug this replaces: a fresh id per request never matched the owner
    // recorded at initialize, so the second call in a session was rejected as
    // not-owned and the client was told to reinitialise, forever.
    const app = appWithMiddleware();
    const send = () =>
      request(app).post('/mcp').set('mcp-session-id', 'sess-abc').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

    const [a, b] = [await send(), await send()];
    expect(a.body.principal).toBe(b.body.principal);
    expect(a.body.principal).toBe('anon_sess-abc');
  });

  it('refuses everything when the flag is off, even discovery', async () => {
    delete process.env[MCP_ANONYMOUS_FLAG];
    const res = await request(appWithMiddleware()).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(res.status).toBe(401);
  });
});

describe('ENG-3369: anonymous session and credential boundaries', () => {
  const original = process.env[MCP_ANONYMOUS_FLAG];
  beforeEach(() => {
    process.env[MCP_ANONYMOUS_FLAG] = 'true';
    (agentApiKeyService.validateKey as jest.Mock).mockReset().mockResolvedValue(null);
    (mcpOAuthService.validateAccessToken as jest.Mock).mockReset().mockResolvedValue(null);
  });
  afterEach(() => {
    if (original === undefined) delete process.env[MCP_ANONYMOUS_FLAG];
    else process.env[MCP_ANONYMOUS_FLAG] = original;
  });

  it.each([undefined, null, '', 42, ['session-a'], { id: 'session-a' }])(
    'does not coerce a malformed session header %j into a reusable principal', sessionId => {
      const first = anonymousUserIdForSession(sessionId);
      expect(isAnonymousUserId(first)).toBe(true);
      expect(first).toMatch(/^anon_[0-9a-f-]{36}$/);
      expect(anonymousUserIdForSession(sessionId)).not.toBe(first);
    },
  );

  it('keeps distinct session headers isolated and never treats them as real account IDs', () => {
    expect(anonymousUserIdForSession('session-a')).toBe('anon_session-a');
    expect(anonymousUserIdForSession('session-b')).toBe('anon_session-b');
    expect(anonymousUserIdForSession('real-account-id')).not.toBe('real-account-id');
  });

  it.each([
    { method: 'tools/call', params: null },
    { method: 'tools/call', params: { name: ['emma_review_site'] } },
    [{ method: 'tools/list' }, null],
    [{ method: 'tools/list' }, [{ method: 'ping' }]],
    [{ method: 'tools/list' }, { method: 'tools/call', params: { name: 'send_email' } }],
  ])('refuses malformed or mixed request %j with a safe authentication response', async body => {
    const res = await request(appWithMiddleware()).post('/mcp').send(body);
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toMatch(/^Bearer /);
    expect(res.body).toEqual({
      error: 'Unauthorized: Missing access token',
      hint: expect.any(String), setup: expect.any(String),
    });
    expect(agentApiKeyService.validateKey).not.toHaveBeenCalled();
    expect(mcpOAuthService.validateAccessToken).not.toHaveBeenCalled();
  });

  it.each(['Bearer aw_invalid-contract-key', 'Bearer invalid-contract-oauth'])(
    'never downgrades an invalid Authorization header to anonymous: %s', async authorization => {
      const res = await request(appWithMiddleware()).post('/mcp')
        .set('Authorization', authorization).set('mcp-session-id', 'session-a')
        .send({ method: 'tools/list' });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toContain('invalid_token');
      expect(res.body.error).toMatch(/^Unauthorized: Invalid/);
      expect(res.body.principal).toBeUndefined();
      expect(res.body.auth).toBeUndefined();
      if (authorization.includes('aw_')) {
        expect(agentApiKeyService.validateKey).toHaveBeenCalledWith('aw_invalid-contract-key');
      } else {
        expect(mcpOAuthService.validateAccessToken).toHaveBeenCalledWith('invalid-contract-oauth');
      }
    },
  );
});
