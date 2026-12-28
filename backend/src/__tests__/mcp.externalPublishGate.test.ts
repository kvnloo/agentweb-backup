/**
 * ENG-2840: publishing directly over MCP (externalPublishGate.ts), proved through the real registry and the four publishing tools an
 * outside agent can reach. Only the self-call (mcpFetch) and the key store are doubles.
 *
 * What it protects: nothing goes live for a key without `content:publish`, nor past the account's limits, nor for a key revoked while the
 * tool was working; and a publish that may have gone out is never reported or counted as if it had not.
 */
const mockFetch = jest.fn();
const mockKeyHolds = jest.fn();

jest.mock('../mcp/server/httpClient', () => ({ mcpFetch: (...a: any[]) => mockFetch(...a) }));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { keyStillHoldsScope: (...a: any[]) => mockKeyHolds(...a) } }));

import { mcpToolRegistry } from '../mcp/server/mcpServerCore';
import '../mcp/server/apiTools';
import '../mcp/server/landingWorkflowTools';
import {
  admitOutsidePublish,
  liveAction,
  OutsidePublishLimiter,
  OUTSIDE_PUBLISH_COOLDOWN_MS,
  OUTSIDE_PUBLISH_HOURLY_LIMIT,
  OUTSIDE_PUBLISH_WINDOW_MS,
} from '../mcp/server/externalPublishGate';
import { SelfCallTimeoutError } from '../mcp/server/selfCallTimeoutError';
import { isPublishCapableTool } from '../utils/schedulePublishAuthorization';

const SCOPE = 'content:publish';
const DEFAULT_SCOPES = ['tools:read', 'tools:execute'];

/** The publishing calls an outside agent can make, and the self-call that puts each one live. */
const PUBLISHES: Array<{ tool: string; args: Record<string, unknown>; write: string }> = [
  { tool: 'emma_publish_social_post', args: { account_id: 'acct-1', content: 'Launch day', publish: true }, write: 'POST /api/emma/post-on-account' },
  { tool: 'emma_publish_blog_post', args: { title_draft: 'Title', content_draft: 'Body', categories: ['news'], publish: true }, write: 'POST /api/emma/publish-blog-article' },
  { tool: 'publish_landing_page_changes', args: { page_id: 'page-1', branch: 'draft/agentweb-preview' }, write: 'POST /api/landing-pages/v0/generated/page-1/publish' },
  { tool: 'enable_session_tracking', args: { page_id: 'page-1' }, write: 'POST /api/landing-pages/v0/generated/page-1/session-tracking' },
];

let events: string[];
const answerFor = (path: string): any => {
  if (path === '/api/oauth/connected-accounts') return { accounts: [] };
  if (path === '/api/emma/create-blog-article') {
    return { success: true, data: { title: 'Title', description: 'Desc', heroImageUrl: 'https://img.test/h.png', htmlUrl: 'https://img.test/a.html' } };
  }
  return { success: true, post_url: 'https://social.test/p/1', url: 'https://blog.test/a' };
};

let seq = 0;
const nextUser = () => `publish-user-${++seq}`;
const outside = (userId: string, over: Record<string, unknown> = {}) => ({
  userId,
  agentUserId: userId,
  sessionId: 'mcp-transport-session',
  externalMcp: true,
  isInternal: false,
  authMethod: 'api_key',
  apiKeyId: `key-of-${userId}`,
  apiKeyScopes: [...DEFAULT_SCOPES, SCOPE],
  ...over,
});
const parse = (result: any) => JSON.parse(result.content[0].text);
const writes = () => events.filter((e) => PUBLISHES.some((p) => p.write === e));
const auditLines = (spy: jest.SpyInstance) => spy.mock.calls
  .map((c) => String(c[0]))
  .filter((l) => l.startsWith('[mcp_publish] {'))
  .map((l) => JSON.parse(l.slice('[mcp_publish] '.length)));

let log: jest.SpyInstance;
beforeEach(() => {
  events = [];
  mockFetch.mockReset().mockImplementation(async (o: any) => {
    events.push(`${o.method} ${o.path}`);
    return answerFor(o.path);
  });
  mockKeyHolds.mockReset().mockImplementation(async () => {
    events.push('key-check');
    return true;
  });
  log = jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the publishing tools outside agents can reach', () => {
  it('are exactly the ones proved here: a new one must be added, with its own proof that it re-checks the key before writing', () => {
    const reachable = mcpToolRegistry.getAllTools().filter((t) => !t.internalOnly && isPublishCapableTool(t.name)).map((t) => t.name);
    expect(reachable.sort()).toEqual(PUBLISHES.map((p) => p.tool).sort());
  });

  describe.each(PUBLISHES)('$tool', ({ tool, args, write }) => {
    it('is refused for a default key, which is told what to do, and nothing is called', async () => {
      const call = mcpToolRegistry.execute(tool, args, outside(nextUser(), { apiKeyScopes: DEFAULT_SCOPES }));
      await expect(call).rejects.toThrow(`does not hold the '${SCOPE}' scope`);
      await expect(call).rejects.toThrow('Nothing was published');
      expect(events).toEqual([]);
    });

    it('is refused for a key holding every other opt-in scope', async () => {
      const others = [...DEFAULT_SCOPES, 'email:read', 'smartlead:read', 'smartlead:control', 'memory:org', 'gtm:email'];
      await expect(mcpToolRegistry.execute(tool, args, outside(nextUser(), { apiKeyScopes: others }))).rejects.toThrow(SCOPE);
      expect(events).toEqual([]);
    });

    it.each([
      ['a signed-in OAuth client', { authMethod: 'oauth', apiKeyId: undefined, apiKeyScopes: undefined }],
      ['an OAuth client claiming the scope', { authMethod: 'oauth' }],
      ['an api_key context without a key id', { apiKeyId: undefined }],
      ['an external context with no auth method (toolkit manifests)', { authMethod: undefined }],
    ])('is refused for %s', async (_label, over) => {
      await expect(mcpToolRegistry.execute(tool, args, outside(nextUser(), over))).rejects.toThrow('needs an AgentWeb API key');
      expect(events).toEqual([]);
    });

    it('publishes for a scoped key: the key is re-read just before the write, and no session id travels with any self-call', async () => {
      const userId = nextUser();
      await mcpToolRegistry.execute(tool, args, outside(userId));
      expect(writes()).toEqual([write]);
      expect(events[events.indexOf(write) - 1]).toBe('key-check');
      expect(mockKeyHolds).toHaveBeenCalledWith(`key-of-${userId}`, userId, SCOPE);
      for (const [options] of mockFetch.mock.calls) expect(options.context.sessionId).toBeUndefined();
      expect(auditLines(log)).toEqual([expect.objectContaining({ tool, userId, apiKeyId: `key-of-${userId}`, outcome: 'published', usedThisHour: 1 })]);
    });

    it.each([
      ['the key no longer holds the scope', async () => false],
      ['the key cannot be read', async () => { throw new Error('dynamo down'); }],
    ])('writes nothing when %s by the time it is ready, and the attempt can be made again', async (_label, answer) => {
      const userId = nextUser();
      mockKeyHolds.mockImplementationOnce(answer);
      const refused = parse(await mcpToolRegistry.execute(tool, args, outside(userId)));
      expect(JSON.stringify(refused)).toContain('could not be confirmed');
      expect(writes()).toEqual([]);
      await mcpToolRegistry.execute(tool, args, outside(userId));
      expect(writes()).toEqual([write]);
    });
  });

  it('previews need no scope, and "publish" as text is still a preview', async () => {
    const context = outside(nextUser(), { apiKeyScopes: DEFAULT_SCOPES });
    for (const publish of [undefined, false, 'true', 1]) {
      expect(parse(await mcpToolRegistry.execute('emma_publish_social_post', { account_id: 'a', content: 'x', publish }, context)).published).toBe(false);
      expect(parse(await mcpToolRegistry.execute('emma_publish_blog_post', { title_draft: 't', content_draft: 'c', publish }, context)).published).toBe(false);
    }
    expect(events).toEqual([]);
    expect(auditLines(log)).toEqual([]);
  });

  it.each([
    ["Emma's own dispatch", { userId: 'portal-user' }],
    ['the internal MCP token', { userId: 'portal-user', externalMcp: false, isInternal: true, authMethod: 'internal_token' }],
  ])('%s is not an outside agent: no scope, no key read, no limit', async (_label, context) => {
    for (let i = 0; i <= OUTSIDE_PUBLISH_HOURLY_LIMIT; i += 1) {
      await mcpToolRegistry.execute('emma_publish_social_post', { account_id: 'a', content: 'same', publish: true }, context);
    }
    expect(writes()).toHaveLength(OUTSIDE_PUBLISH_HOURLY_LIMIT + 1);
    expect(mockKeyHolds).not.toHaveBeenCalled();
    expect(auditLines(log)).toEqual([]);
  });

  it('two identical publishes sent at once go out once', async () => {
    const context = outside(nextUser());
    const args = { account_id: 'a', content: 'double click', publish: true };
    const results = await Promise.allSettled([
      mcpToolRegistry.execute('emma_publish_social_post', args, context),
      mcpToolRegistry.execute('emma_publish_social_post', { ...args }, context),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(writes()).toHaveLength(1);
  });

  it('a retry that only adds noise to the arguments is still the same publish', async () => {
    const context = outside(nextUser());
    await mcpToolRegistry.execute('emma_publish_social_post', { account_id: 'a', content: 'Hello', publish: true }, context);
    for (const retry of [
      { content: 'Hello', account_id: 'a', publish: true },
      { account_id: 'a', content: '  Hello \n', publish: true },
      { account_id: 'a', content: 'Hello', media_urls: [], publish: true },
      { account_id: 'a', content: 'Hello', publish: true, attempt: 2, client_id: 'x' },
    ]) {
      await expect(mcpToolRegistry.execute('emma_publish_social_post', retry, context)).rejects.toThrow('identical publish');
    }
    await mcpToolRegistry.execute('emma_publish_social_post', { account_id: 'b', content: 'Hello', publish: true }, context);
    expect(writes()).toHaveLength(2);
  });

  it('spelling out a declared default does not make it a different publish', async () => {
    const context = outside(nextUser());
    const args = { title_draft: 'Title', content_draft: 'Body', categories: ['news'], publish: true };
    await mcpToolRegistry.execute('emma_publish_blog_post', args, context);
    for (const retry of [{ ...args, length: 'medium' }, { ...args, style: 'default' }, { ...args, deep_research: false }]) {
      await expect(mcpToolRegistry.execute('emma_publish_blog_post', retry, context)).rejects.toThrow('identical publish');
    }
    await mcpToolRegistry.execute('emma_publish_blog_post', { ...args, length: 'long' }, context);
    expect(writes()).toHaveLength(2);
  });

  it('asking for the account list with publish set publishes nothing and costs nothing', async () => {
    const context = outside(nextUser());
    for (let i = 0; i <= OUTSIDE_PUBLISH_HOURLY_LIMIT; i += 1) {
      await mcpToolRegistry.execute('emma_publish_social_post', { publish: true }, context);
    }
    expect(writes()).toEqual([]);
    expect(auditLines(log).at(-1)).toMatchObject({ outcome: 'not_published', usedThisHour: 0 });
  });
});

describe('a blog post whose publish request fails after the article was made (ENG-3839)', () => {
  const { args } = PUBLISHES[1];
  const failWrite = (error: Error) => mockFetch.mockImplementation(async (o: any) => {
    if (o.path === '/api/emma/publish-blog-article') throw error;
    return answerFor(o.path);
  });

  it('names the article and keeps the warning and the one-hour hold when we stopped waiting', async () => {
    failWrite(new SelfCallTimeoutError('MCP self-call timed out'));
    const context = outside(nextUser());
    const result: any = await mcpToolRegistry.execute('emma_publish_blog_post', args, context);
    expect(result.isError).toBe(true);
    expect(parse(result)).toEqual({ status: 'unconfirmed', url: null, preview_url: 'https://img.test/a.html', title: 'Title', error: expect.stringContaining('It may still be going out. Do not send it again') });
    expect(auditLines(log).map((l) => l.outcome)).toContain('unconfirmed');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + OUTSIDE_PUBLISH_COOLDOWN_MS + 60_000);
    await expect(mcpToolRegistry.execute('emma_publish_blog_post', args, context)).rejects.toThrow('identical publish');
  });

  it('names the article and still allows the same call again when the route refused it before writing', async () => {
    failWrite(new Error('API error (400): no'));
    const context = outside(nextUser());
    for (let i = 0; i < 2; i += 1) {
      const result: any = await mcpToolRegistry.execute('emma_publish_blog_post', args, context);
      expect(parse(result)).toMatchObject({ status: 'unconfirmed', preview_url: 'https://img.test/a.html', error: 'API error (400): no' });
    }
    expect(auditLines(log).map((l) => l.outcome)).toContain('not_published');
  });
});

describe('limits', () => {
  let now = 1_000_000;
  const clock = () => now;
  let limiter: OutsidePublishLimiter;
  beforeEach(() => { now = 1_000_000; limiter = new OutsidePublishLimiter(clock); });

  const deps = () => ({ limiter, keyStillHoldsScope: async () => true });
  const apiError = (status: number) => new Error(`API error (${status}): no`);
  const timeout = () => new SelfCallTimeoutError('MCP self-call timed out');
  const admit = (userId: string, args: any, over: Record<string, unknown> = {}, tool = 'emma_publish_social_post') =>
    admitOutsidePublish(tool, args, outside(userId, over), { page_id: {}, branch: {} }, deps());

  it(`an account gets ${OUTSIDE_PUBLISH_HOURLY_LIMIT} an hour across all its keys; other accounts keep their own`, () => {
    for (let i = 0; i < OUTSIDE_PUBLISH_HOURLY_LIMIT; i += 1) admit('acc', { page_id: `p${i}` }, { apiKeyId: `key-${i % 3}` });
    expect(() => admit('acc', { page_id: 'one-more' }, { apiKeyId: 'a-fresh-key' })).toThrow(/direct publishes from outside agents/);
    expect(() => admit('someone-else', { page_id: 'one-more' })).not.toThrow();
    now += OUTSIDE_PUBLISH_WINDOW_MS;
    expect(() => admit('acc', { page_id: 'one-more' })).not.toThrow();
    expect(auditLines(log).some((l) => l.outcome === 'refused_limit')).toBe(true);
  });

  it('the same call is refused until the cooldown has passed, counted from when the publish ended', async () => {
    const first = admit('acc', { page_id: 'p', branch: 'b' });
    now += OUTSIDE_PUBLISH_COOLDOWN_MS; // a publish that takes this long
    await first.run(async () => ({ success: true }));
    now += OUTSIDE_PUBLISH_COOLDOWN_MS - 1;
    expect(() => admit('acc', { branch: 'b', page_id: 'p' })).toThrow('identical publish');
    now += 1;
    expect(() => admit('acc', { page_id: 'p', branch: 'b' })).not.toThrow();
  });

  describe.each([
    ['publish_landing_page_changes', { page_id: 'p' }],
    ['emma_edit_landing_page', { page_id: 'p', publish: true }],
    ['enable_session_tracking', { page_id: 'p' }],
    ['delete_landing_page', { page_id: 'p' }],
  ])('%s, which writes nothing twice', (tool, args) => {
    const start = () => admit('acc', args, {}, tool);
    const finish = (work: () => Promise<unknown>) => async (admitted: ReturnType<typeof start>) => {
      await admitted.run(async () => {
        await admitted.context.assertPublishStillAuthorized();
        return work();
      }).catch(() => {});
    };

    it('is refused while it runs, and may be made again as soon as it has answered, each time counted', async () => {
      const first = start();
      expect(() => start()).toThrow(/identical publish .* still running/);
      await finish(async () => ({ success: true }))(first);
      await finish(async () => { throw apiError(500); })(start());
      expect(() => start()).not.toThrow();
      expect(limiter.used('acc')).toBe(3);
    });

    it('stays refused for an hour when we stopped waiting during the write', async () => {
      await finish(async () => { throw timeout(); })(start());
      now += OUTSIDE_PUBLISH_WINDOW_MS - 1;
      expect(() => start()).toThrow('identical publish');
    });

    it('is held for the cooldown when we stopped waiting before the write', async () => {
      await start().run(async () => { throw timeout(); }).catch(() => {});
      now += OUTSIDE_PUBLISH_COOLDOWN_MS - 1;
      expect(() => start()).toThrow('identical publish');
      now += 1;
      expect(() => start()).not.toThrow();
    });
  });

  it('refuses a repeat for as long as the first is still running, however long that is', async () => {
    const first = admit('acc', { page_id: 'p' });
    now += 3 * OUTSIDE_PUBLISH_WINDOW_MS;
    expect(() => admit('acc', { page_id: 'p' })).toThrow(/identical publish .* still running/);
    await first.run(async () => ({ published: false }));
    expect(() => admit('acc', { page_id: 'p' })).not.toThrow();
  });

  it('refuses a repeat for an hour when we stopped waiting during the write', async () => {
    const first = admit('acc', { page_id: 'p' });
    await first.run(async () => {
      await first.context.assertPublishStillAuthorized();
      throw timeout();
    }).catch(() => {});
    now += OUTSIDE_PUBLISH_WINDOW_MS - 1;
    expect(() => admit('acc', { page_id: 'p' })).toThrow('identical publish');
    now += 1;
    expect(() => admit('acc', { page_id: 'p' })).not.toThrow();
  });

  it('never forgets an account it is counting to make room for another', () => {
    for (let i = 0; i < 1000; i += 1) {
      const reserved = limiter.reserve(`a${i}`, 'f');
      expect(reserved.ok).toBe(true);
      if (reserved.ok === true) limiter.settle(reserved.ticket, OUTSIDE_PUBLISH_COOLDOWN_MS);
    }
    expect(limiter.reserve('late', 'f')).toMatchObject({ ok: false, reason: 'capacity' });
    expect(limiter.reserve('a0', 'f')).toMatchObject({ ok: false, reason: 'cooldown' });
    now += OUTSIDE_PUBLISH_WINDOW_MS;
    expect(limiter.reserve('late', 'f').ok).toBe(true);
  });

  /** `ready`: the tool passed the last check and started the write. */
  const cases: Array<[string, boolean, () => Promise<unknown>, number]> = [
    ['answers published: false before writing', false, async () => ({ published: false }), 0],
    ['answers success: false before writing, as MCP content', false, async () => ({ content: [{ type: 'text', text: '{"success":false}' }] }), 0],
    ['fails before writing', false, async () => { throw new Error('bad input'); }, 0],
    ['times out before writing (work may be running)', false, async () => { throw timeout(); }, 1],
    ['returns something unrecognised before writing', false, async () => ({ listId: 'x' }), 1],
    ['publishes', true, async () => ({ success: true }), 1],
    ['answers success: false after starting to write', true, async () => ({ success: false, message: 'platform said no' }), 1],
    ['has the write refused with 409', true, async () => { throw apiError(409); }, 0],
    ['has the write refused with 429', true, async () => { throw apiError(429); }, 0],
    ['has the write refused with 400', true, async () => { throw apiError(400); }, 0],
    ['gets 404 from the write (possible after a merge)', true, async () => { throw apiError(404); }, 1],
    ['gets 500 from the write', true, async () => { throw apiError(500); }, 1],
    ['gets 504 from the write', true, async () => { throw apiError(504); }, 1],
    ['loses the connection during the write', true, async () => { throw new Error('fetch failed'); }, 1],
    ['times out during the write', true, async () => { throw timeout(); }, 1],
  ];

  it.each(cases)('a call that %s is counted as expected', async (_label, ready, work, counted) => {
    const admitted = admit('acc', { page_id: 'p' });
    await admitted.run(async () => {
      if (ready) await admitted.context.assertPublishStillAuthorized();
      return work();
    }).catch(() => {});
    expect(limiter.used('acc')).toBe(counted);
  });

  it('a timeout during the write is answered "may still be going out", not as a failure to retry', async () => {
    const admitted = admit('acc', { page_id: 'p' });
    await expect(admitted.run(async () => {
      await admitted.context.assertPublishStillAuthorized();
      throw timeout();
    })).rejects.toThrow('It may still be going out. Do not send it again');
  });
});

describe('the audit line', () => {
  it('names the tool, account, key and target, and never carries the content', async () => {
    const userId = nextUser();
    await mcpToolRegistry.execute('emma_publish_social_post', { account_id: 'acct-9', content: 'SECRET-CONTENT', publish: true }, outside(userId));
    await mcpToolRegistry.execute('emma_publish_blog_post', { title_draft: 'SECRET-TITLE', content_draft: 'SECRET-BODY', categories: ['news'], publish: true }, outside(userId));
    const lines = auditLines(log);
    expect(lines[0]).toEqual({ tool: 'emma_publish_social_post', outcome: 'published', userId, apiKeyId: `key-of-${userId}`, authMethod: 'api_key', account_id: 'acct-9', usedThisHour: 1 });
    expect(JSON.stringify(lines)).not.toContain('SECRET');
  });

  it('leaves out a target that is not id-shaped', async () => {
    await mcpToolRegistry.execute('emma_publish_social_post', { account_id: 'x\n[mcp_publish] forged', content: 'c', publish: true }, outside(nextUser()));
    expect(auditLines(log)[0]).not.toHaveProperty('account_id');
  });
});

describe('every outside tool that calls a route which changes something live', () => {
  const LIVE_WRITE_ROUTE = /\/(publish|revert-publish|session-tracking|github-edit|post-on-account|publish-blog-article)(?![-\w])/;
  /** Deleting a generated page takes its files off the live site. */
  const PAGE_REMOVAL = /'DELETE'[^;]*landing-pages\/v0\/generated\//;

  it('is listed here with how an outside caller is held back: a new one fails this until it is decided', () => {
    const callers = mcpToolRegistry.getAllTools()
      .filter((t) => !t.internalOnly && t.readOnly !== true && (LIVE_WRITE_ROUTE.test(t.execute.toString()) || PAGE_REMOVAL.test(t.execute.toString())))
      .map((t) => t.name);
    expect(callers.sort()).toEqual([
      'delete_landing_page', // gate
      'edit_landing_page_file', // draft branch only
      'emma_edit_landing_page', // gate
      'emma_publish_blog_post', // gate
      'emma_publish_social_post', // gate
      'enable_session_tracking', // gate
      'publish_landing_page_changes', // gate
      'revert_landing_page_publish', // gate
    ]);
  });
});

describe('removing a landing page from outside', () => {
  const removals = () => events.filter((e) => e.startsWith('DELETE '));
  const remove = (context: any) => mcpToolRegistry.execute('delete_landing_page', { page_id: 'page-1' }, context);

  it.each([
    ['a default key', { apiKeyScopes: DEFAULT_SCOPES }, `does not hold the '${SCOPE}' scope`],
    ['a signed-in connection', { authMethod: 'oauth', apiKeyId: undefined }, 'A signed-in (OAuth) connection cannot do that'],
  ])('is refused for %s, and nothing is called', async (_label, over, message) => {
    const call = remove(outside(nextUser(), over));
    await expect(call).rejects.toThrow(message);
    await expect(call).rejects.toThrow('Nothing was changed');
    expect(events).toEqual([]);
  });

  it('runs for a scoped key after a last re-read, and is logged as a removal', async () => {
    const context = outside(nextUser());
    expect(parse(await remove(context)).success).toBe(true);
    expect(events).toEqual(['key-check', 'DELETE /api/landing-pages/v0/generated/page-1']);
    expect(auditLines(log).pop()).toMatchObject({ tool: 'delete_landing_page', outcome: 'removed', page_id: 'page-1', usedThisHour: 1 });
  });

  it('removes nothing when the key stopped holding the scope', async () => {
    mockKeyHolds.mockResolvedValue(false);
    expect(parse(await remove(outside(nextUser()))).success).toBe(false);
    expect(removals()).toEqual([]);
  });

  it("is unchanged for Emma's own calls", async () => {
    await mcpToolRegistry.execute('delete_landing_page', { page_id: 'page-1' }, { userId: nextUser() });
    expect(removals()).toHaveLength(1);
    expect(mockKeyHolds).not.toHaveBeenCalled();
    expect(auditLines(log)).toEqual([]);
  });
});

describe('writing a landing page file from outside', () => {
  const file = { page_id: 'page-1', file_path: 'app/page.tsx', content: 'x' };
  const DRAFT = 'draft/agentweb-preview';

  it.each([undefined, '', 'main', 'refs/heads/main', 'Main', ['draft/agentweb-preview']])('refuses branch %p, whatever the credential', async (branch) => {
    for (const over of [{}, { apiKeyScopes: DEFAULT_SCOPES }, { authMethod: 'oauth', apiKeyId: undefined }]) {
      await expect(mcpToolRegistry.execute('edit_landing_page_file', { ...file, branch }, outside(nextUser(), over))).rejects.toThrow('cannot write to the live branch');
    }
    expect(events).toEqual([]);
  });

  it('writes the draft branch with a default key', async () => {
    await mcpToolRegistry.execute('edit_landing_page_file', { ...file, branch: DRAFT }, outside(nextUser(), { apiKeyScopes: DEFAULT_SCOPES }));
    expect(events).toEqual(['PUT /api/landing-pages/v0/generated/page-1/github-edit']);
    expect(mockFetch.mock.calls[0][0].body.branch).toBe(DRAFT);
  });

  it("leaves Emma's own calls as they were", async () => {
    await mcpToolRegistry.execute('edit_landing_page_file', file, { userId: 'portal-user' });
    expect(events).toEqual(['PUT /api/landing-pages/v0/generated/page-1/github-edit']);
  });
});

describe('rolling a publish back, and publishing through the edit tool', () => {
  const REVERT = 'POST /api/landing-pages/v0/generated/page-1/revert-publish';
  const PUBLISH = 'POST /api/landing-pages/v0/generated/page-1/publish';
  const ROLLBACKS: Array<[string, Record<string, unknown>]> = [
    ['revert_landing_page_publish', { page_id: 'page-1' }],
    ['emma_edit_landing_page', { page_id: 'page-1', revert_last_publish: true }],
  ];
  const edit = { page_id: 'page-1', publish: true };

  describe.each(ROLLBACKS)('%s', (tool, args) => {
    it.each([
      ['a default key', { apiKeyScopes: DEFAULT_SCOPES }],
      ['a signed-in OAuth client', { authMethod: 'oauth', apiKeyId: undefined, apiKeyScopes: undefined }],
    ])('is refused for %s', async (_label, over) => {
      const call = mcpToolRegistry.execute(tool, args, outside(nextUser(), over));
      await expect(call).rejects.toThrow('Nothing was changed');
      expect(events).toEqual([]);
    });

    it('runs for a scoped key after a last re-read, as often as asked, even with the hour used up', async () => {
      const context = outside(nextUser());
      for (let i = 0; i < OUTSIDE_PUBLISH_HOURLY_LIMIT; i += 1) {
        await mcpToolRegistry.execute('emma_publish_social_post', { account_id: 'a', content: `n${i}`, publish: true }, context);
      }
      events = [];
      log.mockClear();
      await mcpToolRegistry.execute(tool, args, context);
      await mcpToolRegistry.execute(tool, args, context);
      expect(events).toEqual(['key-check', REVERT, 'key-check', REVERT]);
      for (const [options] of mockFetch.mock.calls) expect(options.context.sessionId).toBeUndefined();
      expect(auditLines(log).map((l) => [l.outcome, l.usedThisHour])).toEqual([['rolled_back', OUTSIDE_PUBLISH_HOURLY_LIMIT], ['rolled_back', OUTSIDE_PUBLISH_HOURLY_LIMIT]]);
    });

    it('does nothing when the key stopped holding the scope', async () => {
      mockKeyHolds.mockResolvedValue(false);
      const refused = parse(await mcpToolRegistry.execute(tool, args, outside(nextUser())));
      expect(JSON.stringify(refused)).toContain('could not be confirmed');
      expect(events).toEqual([]);
    });

    it("is unchanged for Emma's own calls", async () => {
      await mcpToolRegistry.execute(tool, args, { userId: 'portal-user' });
      expect(events).toEqual([REVERT]);
      expect(mockKeyHolds).not.toHaveBeenCalled();
    });
  });

  it('emma_edit_landing_page with publish: refused for a default key before anything is sent', async () => {
    await expect(mcpToolRegistry.execute('emma_edit_landing_page', edit, outside(nextUser(), { apiKeyScopes: DEFAULT_SCOPES }))).rejects.toThrow(SCOPE);
    expect(events).toEqual([]);
  });

  it('emma_edit_landing_page with publish: a scoped key re-reads just before the publish', async () => {
    await mcpToolRegistry.execute('emma_edit_landing_page', edit, outside(nextUser()));
    expect(events[events.indexOf(PUBLISH) - 1]).toBe('key-check');
  });

  it('emma_edit_landing_page with publish: nothing goes live when the key is gone by then', async () => {
    mockKeyHolds.mockResolvedValue(false);
    expect(parse(await mcpToolRegistry.execute('emma_edit_landing_page', edit, outside(nextUser()))).published).toBe(false);
    expect(events).not.toContain(PUBLISH);
  });

  it('only publish or rollback calls of the edit tool are held', () => {
    expect(liveAction('emma_edit_landing_page', { page_id: 'p' })).toBeNull();
    expect(liveAction('emma_edit_landing_page', { publish: 'true' })).toBeNull();
    expect(liveAction('emma_edit_landing_page', { publish: true, revert_last_publish: true })).toBe('rollback');
    expect(liveAction('edit_landing_page_file', {})).toBeNull();
    expect(liveAction('get_landing_page', {})).toBeNull();
  });
});
