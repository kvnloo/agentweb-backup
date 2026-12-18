/**
 * ENG-3360 — contract tests for anonymous tool access and the MCP OAuth
 * `WWW-Authenticate` challenge. Pure: no network, no DynamoDB.
 */
import {
  isAnonymousUserId,
  buildAnonymousToolRefusal,
  ANONYMOUS_REFUSAL_REASON,
} from '../anonymousToolAccess';
import {
  buildMcpAuthChallenge,
  withRef,
  getBackendUrl,
  MCP_RESOURCE_PATH,
  META_TOOLKIT_MCP_RESOURCE_PATH,
} from '../oauth/authChallenge';

describe('ENG-3360 anonymousToolAccess', () => {
  it('treats anon_ prefixed ids as anonymous', () => {
    expect(isAnonymousUserId('anon_abc123')).toBe(true);
    expect(isAnonymousUserId('anon_')).toBe(true);
  });

  it('treats real account ids as identified', () => {
    expect(isAnonymousUserId('user-123')).toBe(false);
    expect(isAnonymousUserId('3583d005-434b-449f-901d-1b250452d19d')).toBe(false);
    // prefix only, not substring
    expect(isAnonymousUserId('user_anon_1')).toBe(false);
  });

  it.each([
    ['empty string', ''],
    ['undefined', undefined],
    ['null', null],
    ['number', 42],
    ['object', { userId: 'user-1' }],
    ['array', ['user-1']],
    ['boolean', true],
  ])('fails closed (anonymous) for malformed caller context: %s', (_label, value) => {
    expect(() => isAnonymousUserId(value)).not.toThrow();
    expect(isAnonymousUserId(value)).toBe(true);
  });

  it('builds a terminal, deferred (not failed) refusal naming the tool', () => {
    const r = buildAnonymousToolRefusal('get_ad_account_insights');
    expect(r.deferred).toBe(true);
    expect(r.retryable).toBe(false);
    expect(r.reason).toBe(ANONYMOUS_REFUSAL_REASON);
    expect(r).not.toHaveProperty('success');
    expect(r.message).toContain('Sign in to use get_ad_account_insights');
    expect(r.message).toContain('Do not call this tool again');
  });

  it('refusal construction never throws for odd tool names', () => {
    expect(() => buildAnonymousToolRefusal('')).not.toThrow();
    expect(buildAnonymousToolRefusal('').deferred).toBe(true);
  });
});

describe('ENG-3360 authChallenge', () => {
  const base = 'https://api.example.test';

  it('emits an RFC 9728 Bearer challenge for /mcp with metadata URL and scope hint', () => {
    expect(buildMcpAuthChallenge(base)).toBe(
      'Bearer resource_metadata="https://api.example.test/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"',
    );
  });

  it('uses the path-specific metadata document for the meta-toolkit resource', () => {
    const h = buildMcpAuthChallenge(base, undefined, META_TOOLKIT_MCP_RESOURCE_PATH);
    expect(h).toContain(
      `resource_metadata="${base}/.well-known/oauth-protected-resource/api/meta-toolkit/mcp"`,
    );
    expect(MCP_RESOURCE_PATH).toBe('/mcp');
  });

  it('appends the error parameter only when given', () => {
    expect(buildMcpAuthChallenge(base, 'invalid_token')).toMatch(/, error="invalid_token"$/);
    expect(buildMcpAuthChallenge(base, '')).not.toContain('error=');
  });

  it('header is a single Bearer challenge of quoted auth-params', () => {
    const h = buildMcpAuthChallenge(base, 'invalid_token', MCP_RESOURCE_PATH, 'ref_1');
    expect(h.startsWith('Bearer ')).toBe(true);
    const params = h.slice('Bearer '.length).split(', ');
    for (const p of params) expect(p).toMatch(/^[a-z_]+="[^"]*"$/);
    expect(params.map((p) => p.split('=')[0])).toEqual(['resource_metadata', 'scope', 'error']);
  });

  it('adds ref as the only, URI-encoded query param and cannot break quoting', () => {
    expect(withRef('https://x/y', undefined)).toBe('https://x/y');
    expect(withRef('https://x/y', 'abc')).toBe('https://x/y?ref=abc');
    const h = buildMcpAuthChallenge(base, undefined, MCP_RESOURCE_PATH, 'a"b, c');
    expect(h).toContain('?ref=a%22b%2C%20c"');
    expect((h.match(/"/g) || []).length).toBe(4);
  });

  it('getBackendUrl falls back to production and honours BACKEND_URL', () => {
    const prev = process.env.BACKEND_URL;
    try {
      delete process.env.BACKEND_URL;
      expect(getBackendUrl()).toBe('https://api.agentweb.pro');
      process.env.BACKEND_URL = base;
      expect(getBackendUrl()).toBe(base);
    } finally {
      if (prev === undefined) delete process.env.BACKEND_URL;
      else process.env.BACKEND_URL = prev;
    }
  });
});
