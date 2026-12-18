/**
 * ENG-2840: an outside agent publishing a social post, proved through the REAL path (MCP client -> MCP server -> registry gate -> tool ->
 * mcpFetch -> the real Express app and /api/emma routes -> Emma's real posting code -> in-memory DynamoDB, the real API key records
 * included), with two tenants. Only the platform adapter is a double, so what would have gone live is read off it.
 *
 * What this adds to the gate tests: that a scoped key's publish gets all the way to the adapter (before ENG-2840 every outside publish was
 * mistaken for an unidentifiable scheduled run), that no session header reaches the route, that the last-moment re-read really reads the
 * key record, and that one tenant's publishing key cannot post on another tenant's account.
 */
jest.mock('aws-sdk', () => {
  const actual = jest.requireActual('aws-sdk');
  const { InMemoryDynamo } = jest.requireActual('./helpers/inMemoryDynamo');
  const { TWO_TENANT_TABLES } = jest.requireActual('./helpers/twoTenantMcpHarness');
  const fake = new InMemoryDynamo({ ...TWO_TENANT_TABLES, 'AW-AgentApiKeys': { hash: 'keyId' } });
  (global as any).__publishFake = fake;
  actual.DynamoDB.DocumentClient = fake.documentClient;
  return actual;
});
jest.mock('../server', () => ({ io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() }, app: {} }));
jest.mock('../utils/secretsManager', () => ({
  getMetaAccessToken: jest.fn().mockResolvedValue('mock-token'),
  getSecret: jest.fn().mockResolvedValue('mock-secret'),
}));
jest.mock('../middleware/emmaTokenBudget', () => ({
  requireEmmaTokenBudget: (_req: any, _res: any, next: any) => next(),
  requireUsageAdmission: (_req: any, _res: any, next: any) => next(),
}));

import app from '../app';
import { socialPlatformService } from '../services/socialPlatformService';
import { outsidePublishLimiter } from '../mcp/server/externalPublishGate';
import {
  connectCaller,
  installSelfCallFetch,
  seedTwoTenantWorld,
  TENANT_A,
  TENANT_B,
  type McpCaller,
} from './helpers/twoTenantMcpHarness';

const fake: any = (global as any).__publishFake;
const TOOL = 'emma_publish_social_post';
const PUBLISHING = ['tools:read', 'tools:execute', 'content:publish'];
const ACCOUNT_A = 'x-account-alpha';
const ACCOUNT_B = 'x-account-bravo';

const account = (id: string, name: string) => ({ platform: 'twitter', account_id: id, account_name: name, config: { access_token: 'unused' } });
const connect = (owner: string, orgId: string, connected: unknown) => {
  const row = fake.items('AW-Users').find((u: any) => u.userId === owner);
  fake.seed('AW-Users', { ...row, email: `${owner}@${orgId}.test`, connected_accounts: [connected] });
};
const seedKey = (userId: string, over: Record<string, unknown> = {}) => fake.seed('AW-AgentApiKeys', {
  keyId: `key-${userId}`, userId, status: 'active', scopes: PUBLISHING, ...over,
});

let createPost: jest.Mock;
let restoreFetch: () => void;
let selfCalls: Array<{ method: string; path: string; headers: Record<string, string> }>;
let publisherA: McpCaller;
let defaultA: McpCaller;
let oauthA: McpCaller;

beforeAll(async () => {
  restoreFetch = installSelfCallFetch(app);
  const routed = global.fetch;
  global.fetch = (async (url: any, init: any = {}) => {
    selfCalls.push({ method: String(init.method || 'GET'), path: new URL(String(url)).pathname, headers: init.headers ?? {} });
    return routed(url, init);
  }) as any;
  publisherA = await connectCaller(TENANT_A.owner, { scopes: PUBLISHING });
  defaultA = await connectCaller(TENANT_A.owner);
  oauthA = await connectCaller(TENANT_A.owner, { authMethod: 'oauth' });
});
afterAll(async () => {
  await Promise.all([publisherA.close(), defaultA.close(), oauthA.close()]);
  restoreFetch();
});

beforeEach(() => {
  selfCalls = [];
  seedTwoTenantWorld(fake);
  fake.tables.get('AW-AgentApiKeys').clear();
  connect(TENANT_A.owner, TENANT_A.orgId, account(ACCOUNT_A, 'ALPHA on X'));
  connect(TENANT_B.owner, TENANT_B.orgId, account(ACCOUNT_B, 'BRAVO on X'));
  seedKey(TENANT_A.owner);
  createPost = jest.fn(async () => ({ success: true, message: 'Posted', postUrl: 'https://x.test/status/1' }));
  jest.spyOn(socialPlatformService, 'getAdapter').mockReturnValue({ createPost } as any);
});
afterEach(() => jest.restoreAllMocks());

let n = 0;
/** text nobody has used, so one test's post never meets another test's cooldown */
const fresh = () => `announcement ${++n} ${Date.now()}`;
const publish = (caller: McpCaller, account_id: string, content = fresh()) => caller.call(TOOL, { account_id, content, publish: true });
const used = () => outsidePublishLimiter.used(TENANT_A.owner);

describe('an outside agent publishing a social post', () => {
  it('with a content:publish key: the post reaches the platform once, on its own account, with no session header on the way', async () => {
    const content = fresh();
    const result = await publish(publisherA, ACCOUNT_A, content);
    expect(result.isError).toBe(false);
    expect(result.json).toMatchObject({ published: true, url: 'https://x.test/status/1' });
    expect(createPost).toHaveBeenCalledTimes(1);
    expect(createPost.mock.calls[0][0].account_id).toBe(ACCOUNT_A);
    expect(createPost.mock.calls[0][1]).toBe(content);
    const post = selfCalls.find((c) => c.path === '/api/emma/post-on-account')!;
    expect(Object.keys(post.headers).map((h) => h.toLowerCase())).not.toContain('x-agentweb-session');
  });

  it('with a default key: refused with what to do, and nothing is called; a preview still works', async () => {
    const refused = await publish(defaultA, ACCOUNT_A);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("does not hold the 'content:publish' scope");
    expect(refused.text).not.toContain('scheduled run');
    const preview = await defaultA.call(TOOL, { account_id: ACCOUNT_A, content: 'draft only' });
    expect(preview.json).toMatchObject({ published: false, content: 'draft only' });
    expect(createPost).not.toHaveBeenCalled();
    expect(selfCalls).toEqual([]);
  });

  it('signed in over OAuth: refused', async () => {
    const refused = await publish(oauthA, ACCOUNT_A);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('A signed-in (OAuth) connection cannot publish');
    expect(createPost).not.toHaveBeenCalled();
  });

  it("cannot post on another tenant's account, and nothing of it comes back", async () => {
    const result = await publish(publisherA, ACCOUNT_B);
    expect(result.json).toMatchObject({ published: false });
    expect(result.text).toContain('Account not found or access denied');
    expect(result.text).not.toContain('BRAVO');
    expect(createPost).not.toHaveBeenCalled();
  });

  it('sent twice, goes out once', async () => {
    const content = fresh();
    await publish(publisherA, ACCOUNT_A, content);
    const again = await publish(publisherA, ACCOUNT_A, content);
    expect(again.isError).toBe(true);
    expect(again.text).toContain('identical publish');
    expect(createPost).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['revoked', { status: 'revoked' }],
    ['expired', { expiresAt: '2020-01-01T00:00:00.000Z' }],
    ['carrying an unreadable expiry', { expiresAt: 'soon' }],
    ['no longer holding the scope', { scopes: ['tools:read', 'tools:execute'] }],
    ['stored without scopes', { scopes: undefined }],
    ["another user's", { userId: TENANT_B.owner }],
  ])('posts nothing when the key record is %s at the last moment', async (_label, over) => {
    seedKey(TENANT_A.owner, over);
    const before = used();
    const result = await publish(publisherA, ACCOUNT_A);
    expect(result.text).toContain('could not be confirmed as still allowed to publish');
    expect(createPost).not.toHaveBeenCalled();
    expect(selfCalls.some((c) => c.path === '/api/emma/post-on-account')).toBe(false);
    expect(used()).toBe(before);
  });

  it('posts nothing when the key record is gone', async () => {
    fake.tables.get('AW-AgentApiKeys').clear();
    const result = await publish(publisherA, ACCOUNT_A);
    expect(result.text).toContain('could not be confirmed');
    expect(createPost).not.toHaveBeenCalled();
  });

  it('posts nothing when the key is revoked after the tool handed over, while the route is still working', async () => {
    const routed = global.fetch;
    global.fetch = (async (url: any, init: any = {}) => {
      if (new URL(String(url)).pathname === '/api/emma/post-on-account') seedKey(TENANT_A.owner, { status: 'revoked' });
      return routed(url, init);
    }) as any;
    try {
      const result = await publish(publisherA, ACCOUNT_A);
      expect(selfCalls.some((c) => c.path === '/api/emma/post-on-account')).toBe(true);
      expect(result.text).toContain('could not be confirmed as still allowed to publish');
      expect(createPost).not.toHaveBeenCalled();
    } finally {
      global.fetch = routed;
    }
  });

  it('hands the platform adapter the same re-read, for a revocation during a long upload', async () => {
    let atUpload: any = 'not asked';
    createPost.mockImplementation(async (...a: any[]) => {
      seedKey(TENANT_A.owner, { status: 'revoked' });
      atUpload = await a[4]();
      return atUpload ? { success: false, message: atUpload.error } : { success: true, postUrl: 'https://x.test/status/2' };
    });
    const result = await publish(publisherA, ACCOUNT_A);
    expect(atUpload).toMatchObject({ blocked: true });
    expect(result.json).toMatchObject({ published: false });
  });
});
