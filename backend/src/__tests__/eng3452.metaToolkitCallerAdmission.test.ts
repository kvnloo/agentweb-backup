/**
 * ENG-3452 (child of ENG-2912): who the Zoma gateway lets in, before any tool runs (mocked, zero network).
 *
 * Scope, write-guard and metering behaviour are already pinned (eng2283, eng2303, eng2865, eng3130, eng3338).
 * This file covers the admission step those suites pass through with one happy token:
 *   - which Authorization headers carry a token at all,
 *   - that a token is only ever checked against its own credential type (no fall-through),
 *   - the API key expiry boundary,
 *   - that only an admitted credential spends rate-limit budget, in its own bucket,
 *   - what the caller record holds, and when the transport is told about it.
 */
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn(), getClient: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn(), recordMcpToolFailed: jest.fn() }));
jest.mock('../mcp/metaToolkitManifest', () => {
  class MetaToolkitRefusal extends Error {}
  return {
    MetaToolkitRefusal,
    executeMetaToolkitCall: jest.fn(),
    getMetaToolkitManifest: () => [{ name: 'list_meta_ads_campaigns', inputSchema: { properties: { account_id: {} } } }],
  };
});

import {
  META_TOOLKIT_OAUTH_MAX_PER_MINUTE,
  MetaToolkitAuthError,
  authenticateMetaToolkitCaller,
  handleMetaToolkitCall,
  type MetaToolkitCaller,
  type MetaToolkitGatewayDeps,
} from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitManifest';
import { RateLimiter } from '../middleware/rateLimiter';

const NOW = Date.parse('2026-12-18T00:00:00Z');
const KEY_TOKEN = 'aw_fixture';
const ZOMA_TOKEN = 'zoma_fixture';
const OAUTH_TOKEN = 'oauth-fixture';

function gateway(overrides: Record<string, unknown> = {}) {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-key', keyId: 'key-1' }),
    validateOAuthToken: jest.fn().mockResolvedValue({ userId: 'user-oauth', clientId: 'client-1' }),
    validateZomaToken: jest.fn().mockResolvedValue({ userId: 'user-zoma', tokenId: 'ztok-1' }),
    getOAuthClientRedirectUris: jest.fn().mockResolvedValue(['https://example.test/callback']),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: '111', config: { account_type: 'ad_account', ad_account_id: '111', access_token: 'x', token_expires_at: NOW + 86_400_000 } },
    ]),
    execute: jest.fn().mockResolvedValue({ success: true }),
    recordUsage: jest.fn().mockResolvedValue(true),
    recordFailure: jest.fn().mockResolvedValue(undefined),
    reportBillableCall: jest.fn().mockResolvedValue(undefined),
    unavailableToolMessage: () => null,
    now: () => NOW,
    rateLimiter: { check: jest.fn().mockReturnValue({ allowed: true, remaining: 1, resetInMs: 0 }) },
    ...overrides,
  };
  return { raw, deps: raw as unknown as MetaToolkitGatewayDeps };
}

const validatorCalls = (raw: ReturnType<typeof gateway>['raw']) =>
  raw.validateApiKey.mock.calls.length + raw.validateOAuthToken.mock.calls.length + raw.validateZomaToken.mock.calls.length;

const rejection = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a rejection'); }, (error) => error);

describe('ENG-3452 Authorization header', () => {
  it.each([
    ['undefined', undefined],
    ['null', null],
    ['empty', ''],
    ['scheme only', 'Bearer'],
    ['scheme and blanks', 'Bearer   '],
    ['bare token', KEY_TOKEN],
    ['Basic scheme', `Basic ${KEY_TOKEN}`],
    ['Token scheme', `Token ${KEY_TOKEN}`],
    ['two tokens', `Bearer ${KEY_TOKEN} ${OAUTH_TOKEN}`],
    ['leading blank', ` Bearer ${KEY_TOKEN}`],
  ])('%s carries no token: 401, no credential lookup, no rate-limit spend', async (_label, header) => {
    const { raw, deps } = gateway();
    const error = await rejection(authenticateMetaToolkitCaller(header, deps));
    expect(error).toBeInstanceOf(MetaToolkitAuthError);
    expect(error).toMatchObject({ status: 401, message: 'Missing access token.' });
    expect(validatorCalls(raw)).toBe(0);
    expect(raw.rateLimiter.check).not.toHaveBeenCalled();
  });

  it.each([`bearer ${KEY_TOKEN}`, `BEARER   ${KEY_TOKEN}`, `Bearer ${KEY_TOKEN}  `, `Bearer\t${KEY_TOKEN}`])(
    'accepts %j and looks up exactly the token',
    async (header) => {
      const { raw, deps } = gateway();
      await expect(authenticateMetaToolkitCaller(header, deps)).resolves.toMatchObject({ userId: 'user-key', authMethod: 'api_key' });
      expect(raw.validateApiKey).toHaveBeenCalledWith(KEY_TOKEN);
    },
  );
});

describe('ENG-3452 a token is only checked against its own credential type', () => {
  it('a refused aw_ key is never retried as a Zoma or OAuth token', async () => {
    const { raw, deps } = gateway({ validateApiKey: jest.fn().mockResolvedValue(null) });
    await expect(authenticateMetaToolkitCaller(`Bearer ${KEY_TOKEN}`, deps)).rejects.toMatchObject({ status: 401, message: 'Invalid or revoked API key.' });
    expect(raw.validateZomaToken).not.toHaveBeenCalled();
    expect(raw.validateOAuthToken).not.toHaveBeenCalled();
    expect(raw.rateLimiter.check).not.toHaveBeenCalled();
  });

  it('a refused zoma_ token is never retried as an API key or OAuth token', async () => {
    const { raw, deps } = gateway({ validateZomaToken: jest.fn().mockResolvedValue(null) });
    await expect(authenticateMetaToolkitCaller(`Bearer ${ZOMA_TOKEN}`, deps)).rejects.toMatchObject({ status: 401, message: 'Invalid or revoked Zoma token.' });
    expect(raw.validateApiKey).not.toHaveBeenCalled();
    expect(raw.validateOAuthToken).not.toHaveBeenCalled();
    expect(raw.rateLimiter.check).not.toHaveBeenCalled();
  });

  it('any other token is checked as OAuth only, and a refusal is a 401', async () => {
    const { raw, deps } = gateway({ validateOAuthToken: jest.fn().mockResolvedValue(null) });
    await expect(authenticateMetaToolkitCaller(`Bearer ${OAUTH_TOKEN}`, deps)).rejects.toMatchObject({ status: 401, message: 'Invalid access token.' });
    expect(raw.validateApiKey).not.toHaveBeenCalled();
    expect(raw.validateZomaToken).not.toHaveBeenCalled();
    expect(raw.getOAuthClientRedirectUris).not.toHaveBeenCalled();
    expect(raw.rateLimiter.check).not.toHaveBeenCalled();
  });

  it('the prefix match is case-sensitive: AW_ and ZOMA_ tokens are OAuth lookups, not key lookups', async () => {
    const { raw, deps } = gateway({ validateOAuthToken: jest.fn().mockResolvedValue(null) });
    await expect(authenticateMetaToolkitCaller('Bearer AW_fixture', deps)).rejects.toMatchObject({ status: 401 });
    await expect(authenticateMetaToolkitCaller('Bearer ZOMA_fixture', deps)).rejects.toMatchObject({ status: 401 });
    expect(raw.validateApiKey).not.toHaveBeenCalled();
    expect(raw.validateZomaToken).not.toHaveBeenCalled();
    expect(raw.validateOAuthToken).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['API key', KEY_TOKEN, { validateApiKey: jest.fn().mockResolvedValue({ keyId: 'key-1' }) }],
    ['Zoma token', ZOMA_TOKEN, { validateZomaToken: jest.fn().mockResolvedValue({ tokenId: 'ztok-1' }) }],
    ['OAuth token', OAUTH_TOKEN, { validateOAuthToken: jest.fn().mockResolvedValue({ clientId: 'client-1' }) }],
  ])('a %s record with no user is refused 401 and spends no rate-limit budget', async (_label, token, overrides) => {
    const { raw, deps } = gateway(overrides);
    await expect(authenticateMetaToolkitCaller(`Bearer ${token}`, deps)).rejects.toMatchObject({ status: 401 });
    expect(raw.rateLimiter.check).not.toHaveBeenCalled();
  });
});

describe('ENG-3452 API key expiry boundary', () => {
  const keyExpiring = (expiresAt?: string) =>
    gateway({ validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-key', keyId: 'key-1', ...(expiresAt ? { expiresAt } : {}) }) });

  it('a key expiring exactly now is expired, and an expired key spends no rate-limit budget', async () => {
    const { raw, deps } = keyExpiring(new Date(NOW).toISOString());
    await expect(authenticateMetaToolkitCaller(`Bearer ${KEY_TOKEN}`, deps)).rejects.toMatchObject({ status: 401, message: 'API key has expired.' });
    expect(raw.rateLimiter.check).not.toHaveBeenCalled();
  });

  it('a key expiring one millisecond from now is admitted', async () => {
    const { deps } = keyExpiring(new Date(NOW + 1).toISOString());
    await expect(authenticateMetaToolkitCaller(`Bearer ${KEY_TOKEN}`, deps)).resolves.toMatchObject({ apiKeyId: 'key-1' });
  });

  it('a key with no expiry is admitted', async () => {
    const { deps } = keyExpiring();
    await expect(authenticateMetaToolkitCaller(`Bearer ${KEY_TOKEN}`, deps)).resolves.toMatchObject({ apiKeyId: 'key-1' });
  });
});

describe('ENG-3452 per-credential rate limit', () => {
  it.each([
    ['API key with its own limit', KEY_TOKEN, { validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-key', keyId: 'key-1', rateLimitPerMin: 7 }) }, 'key:key-1', 7],
    ['API key with no limit set', KEY_TOKEN, {}, 'key:key-1', META_TOOLKIT_OAUTH_MAX_PER_MINUTE],
    ['Zoma token', ZOMA_TOKEN, {}, 'zoma:ztok-1', META_TOOLKIT_OAUTH_MAX_PER_MINUTE],
    ['OAuth token', OAUTH_TOKEN, {}, 'oauth:user-oauth', META_TOOLKIT_OAUTH_MAX_PER_MINUTE],
  ])('%s is counted once in its own bucket', async (_label, token, overrides, credential, limit) => {
    const { raw, deps } = gateway(overrides);
    await authenticateMetaToolkitCaller(`Bearer ${token}`, deps);
    expect(raw.rateLimiter.check).toHaveBeenCalledTimes(1);
    expect(raw.rateLimiter.check).toHaveBeenCalledWith(`meta-toolkit:connect:${credential}`, limit);

    raw.rateLimiter.check.mockClear();
    await handleMetaToolkitCall({ authorization: `Bearer ${token}`, toolName: 'list_meta_ads_campaigns', args: {} }, deps);
    expect(raw.rateLimiter.check).toHaveBeenCalledTimes(1);
    expect(raw.rateLimiter.check).toHaveBeenCalledWith(`meta-toolkit:call:${credential}`, limit);
  });

  // ENG-3610: 30 agent sessions opened in one minute (initialize + tools/list each) used up all 60 requests, and tool calls were refused.
  it.each([['API key', KEY_TOKEN], ['Zoma token', ZOMA_TOKEN], ['OAuth token', OAUTH_TOKEN]])(
    '%s: opening sessions up to the limit leaves every tool call, and the other way round',
    async (_label, token) => {
      const limiter = new RateLimiter();
      try {
        const { deps } = gateway({ rateLimiter: limiter });
        const connect = () => authenticateMetaToolkitCaller(`Bearer ${token}`, deps);
        const call = () => handleMetaToolkitCall({ authorization: `Bearer ${token}`, toolName: 'list_meta_ads_campaigns', args: {} }, deps);
        for (let i = 0; i < META_TOOLKIT_OAUTH_MAX_PER_MINUTE; i++) await connect();
        await expect(connect()).rejects.toMatchObject({ status: 429 });
        for (let i = 0; i < META_TOOLKIT_OAUTH_MAX_PER_MINUTE; i++) await call();
        await expect(call()).rejects.toMatchObject({ status: 429, message: 'Rate limit exceeded for this credential. Try again shortly.' });
      } finally {
        limiter.destroy();
      }
    },
  );

  it('the shared ceiling is 60 a minute', () => {
    expect(META_TOOLKIT_OAUTH_MAX_PER_MINUTE).toBe(60);
  });

  it.each([
    [0, 1],
    [1, 1],
    [1000, 1],
    [1001, 2],
    [59_999, 60],
  ])('over the limit with %i ms left answers 429 with retry-after %i s', async (resetInMs, seconds) => {
    const { deps } = gateway({ rateLimiter: { check: jest.fn().mockReturnValue({ allowed: false, remaining: 0, resetInMs }) } });
    const error = await rejection(authenticateMetaToolkitCaller(`Bearer ${KEY_TOKEN}`, deps));
    expect(error).toBeInstanceOf(MetaToolkitAuthError);
    expect(error).toMatchObject({ status: 429, retryAfterSeconds: seconds });
  });

  it('a rate-limited OAuth caller is refused before the client lookup', async () => {
    const { raw, deps } = gateway({ rateLimiter: { check: jest.fn().mockReturnValue({ allowed: false, remaining: 0, resetInMs: 5000 }) } });
    await expect(authenticateMetaToolkitCaller(`Bearer ${OAUTH_TOKEN}`, deps)).rejects.toMatchObject({ status: 429 });
    expect(raw.getOAuthClientRedirectUris).not.toHaveBeenCalled();
  });
});

describe('ENG-3452 caller record', () => {
  it.each([
    ['API key', KEY_TOKEN, { userId: 'user-key', authMethod: 'api_key', apiKeyId: 'key-1', apiKeyScopes: ['tools:read', 'tools:execute'] }],
    ['Zoma token', ZOMA_TOKEN, { userId: 'user-zoma', authMethod: 'zoma_token', zomaTokenId: 'ztok-1' }],
    ['OAuth token', OAUTH_TOKEN, { userId: 'user-oauth', authMethod: 'oauth', clientId: 'client-1', databricksOrigin: false }],
  ])('%s: exactly the identifying fields, and never the token', async (_label, token, expected) => {
    const { deps } = gateway();
    const caller = await authenticateMetaToolkitCaller(`Bearer ${token}`, deps);
    expect(caller).toEqual(expected);
    expect(JSON.stringify(caller)).not.toContain(token);
  });

  it.each([
    ['no scopes attribute (a key from before scopes)', undefined, ['tools:read', 'tools:execute']],
    ['read only', ['tools:read'], ['tools:read']],
    ['an empty list', [], []],
    ['a malformed grant (not a list)', 'tools:execute', []],
  ])('API key with %s carries scopes %j', async (_label, scopes, expected) => {
    const { deps } = gateway({ validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-key', keyId: 'key-1', ...(scopes === undefined ? {} : { scopes }) }) });
    const caller = await authenticateMetaToolkitCaller(`Bearer ${KEY_TOKEN}`, deps);
    expect(caller.apiKeyScopes).toEqual(expected);
  });
});

describe('ENG-3452 the transport is told who is calling', () => {
  const request = (extra: Record<string, unknown> = {}) => ({ authorization: `Bearer ${KEY_TOKEN}`, toolName: 'list_meta_ads_campaigns', args: {}, ...extra });

  it('once, with the caller, before the tool runs', async () => {
    const order: string[] = [];
    const seen: MetaToolkitCaller[] = [];
    const { raw, deps } = gateway({ execute: jest.fn().mockImplementation(async () => { order.push('execute'); return { success: true }; }) });
    await handleMetaToolkitCall(request({ onCaller: (caller: MetaToolkitCaller) => { order.push('onCaller'); seen.push(caller); } }), deps);
    expect(order).toEqual(['onCaller', 'execute']);
    expect(seen).toEqual([expect.objectContaining({ userId: 'user-key', authMethod: 'api_key', apiKeyId: 'key-1' })]);
    expect(raw.recordUsage).toHaveBeenCalledTimes(1);
  });

  it('never when the credential is refused, and nothing runs or is metered', async () => {
    const onCaller = jest.fn();
    const { raw, deps } = gateway({ validateApiKey: jest.fn().mockResolvedValue(null) });
    await expect(handleMetaToolkitCall(request({ onCaller }), deps)).rejects.toMatchObject({ status: 401 });
    expect(onCaller).not.toHaveBeenCalled();
    expect(raw.listAccounts).not.toHaveBeenCalled();
    expect(raw.execute).not.toHaveBeenCalled();
    expect(raw.recordUsage).not.toHaveBeenCalled();
    expect(raw.recordFailure).not.toHaveBeenCalled();
    expect(raw.reportBillableCall).not.toHaveBeenCalled();
  });

  it('still once when the tool is then refused, and the refusal reaches the caller unchanged and unmetered', async () => {
    const onCaller = jest.fn();
    const refusal = new MetaToolkitRefusal('Unknown tool not_a_tool.');
    const { raw, deps } = gateway({ execute: jest.fn().mockRejectedValue(refusal) });
    await expect(handleMetaToolkitCall(request({ toolName: 'not_a_tool', onCaller }), deps)).rejects.toBe(refusal);
    expect(onCaller).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(raw.recordUsage).not.toHaveBeenCalled();
    expect(raw.recordFailure).not.toHaveBeenCalled();
    expect(raw.reportBillableCall).not.toHaveBeenCalled();
  });
});
