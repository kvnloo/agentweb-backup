/**
 * ENG-2840: an outside agent's change to a live landing page, through the real chain (registry gate -> tool -> mcpFetch -> signed self-call
 * token -> real authenticateToken -> real landing routes). GitHub, the page records and the key store are doubles.
 *
 * What it protects: the API key is read again by the ROUTE, immediately before it writes, so a key revoked while the route was working
 * changes nothing live; and only the backend can name that key.
 */
const state = { revoked: false, revokeAt: '' as string, keyReads: [] as boolean[] };
const mockEnableTracking = jest.fn();
const mockDeletePage = jest.fn();

jest.mock('aws-sdk', () => {
  const op = jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) });
  const client = jest.fn().mockImplementation(() => ({ put: op, update: op, get: op, query: op, delete: op, scan: op }));
  const secrets = jest.fn().mockImplementation(() => ({ getSecretValue: op }));
  const service = jest.fn().mockImplementation(() => ({}));
  const sdk: any = { DynamoDB: Object.assign(jest.fn().mockImplementation(() => ({})), { DocumentClient: client }), SecretsManager: secrets, S3: service, SES: service, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});
jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn(async (userId: string) => ({ userId, email: `${userId}@example.test`, isAdmin: false })) },
  orgDb: { getOrgById: jest.fn() },
  crmDb: {},
}));
jest.mock('../services/agentApiKeyService', () => ({
  agentApiKeyService: { keyStillHoldsScope: jest.fn(async () => { state.keyReads.push(!state.revoked); return !state.revoked; }) },
}));
const mockPage = {
  id: 'page-123',
  userId: 'owner-1',
  githubRepoUrl: 'https://github.com/TestOrg/test-landing-page',
  deployedUrl: 'https://test-landing-page.vercel.app',
  vercelProjectId: 'prj_test123',
  status: 'deployed',
  lastPublish: { preMergeSha: 'pre-merge-sha', mergeSha: 'merge-sha', branch: 'draft/agentweb-preview', publishedAt: '2026-06-01T00:00:00.000Z' },
};
jest.mock('../services/v0Service', () => ({
  getLandingPage: jest.fn(async () => mockPage),
  getLandingPageById: jest.fn(async () => { if (state.revokeAt === 'lookup') state.revoked = true; return mockPage; }),
  deleteLandingPageByRecord: (...a: any[]) => mockDeletePage(...a),
  listLandingPages: jest.fn(async () => []),
  recordLandingPagePublish: jest.fn(async () => {}),
  markLandingPagePublishReverted: jest.fn(async () => {}),
  triggerVercelDeployment: jest.fn(async () => {}),
  resolveVercelProjectId: jest.fn(async () => 'prj_test123'),
  resolveLandingPageLiveUrl: jest.fn(async () => mockPage.deployedUrl),
  INTEGRATIONS: { recaptcha: { siteKey: { envKey: 'X' }, secretKey: { envKey: 'Y' } } },
}));
jest.mock('../services/sessionTrackingService', () => ({
  ...jest.requireActual('../services/sessionTrackingService'),
  enableSessionTrackingForPage: (...a: any[]) => mockEnableTracking(...a),
}));
jest.mock('../utils/secretsManager', () => ({
  getGitHubOrgToken: jest.fn().mockResolvedValue({ token: 'test-github-placeholder' }),
  getVercelToken: jest.fn().mockResolvedValue('test-vercel-placeholder'),
}));
jest.mock('axios');

import axios from 'axios';
import express from 'express';
import jwt from 'jsonwebtoken';
import landingPageGenerationRouter, { _resetRateLimitState } from '../routes/landingPageGeneration';
import { mcpToolRegistry } from '../mcp/server/mcpServerCore';
import '../mcp/server/apiTools';
import { generateSelfCallToken, mcpFetch } from '../mcp/server/httpClient';
import { outsidePublishKeyOfToken } from '../middleware/auth';
import { installSelfCallFetch } from './helpers/twoTenantMcpHarness';

const github = axios as jest.Mocked<typeof axios>;
const answer = (data: any) => ({ data, status: 200, statusText: 'OK', headers: {}, config: {} } as any);

const app = express();
app.use(express.json());
app.use('/api/landing-pages/v0', landingPageGenerationRouter);

let restoreFetch: () => void;
let committed: boolean;
beforeAll(() => { restoreFetch = installSelfCallFetch(app); });
afterAll(() => restoreFetch());

let owners = 0;
beforeEach(() => {
  // a new account for each test: the publish limiter is shared by the whole process
  mockPage.userId = `owner-${++owners}`;
  state.revoked = false;
  state.revokeAt = '';
  state.keyReads = [];
  committed = false;
  _resetRateLimitState();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  let main = 'pre-merge-sha';
  github.get.mockReset().mockImplementation(async (url: string) => {
    if (state.revokeAt && url.includes(state.revokeAt)) state.revoked = true;
    if (url.endsWith('/git/ref/heads/main')) return answer({ object: { sha: main } });
    if (url.includes('/git/ref/heads/draft')) return answer({ object: { sha: 'draft-sha' } });
    if (url.includes('/pulls')) return answer([{ number: 1 }]);
    if (url.includes('/check-runs')) return answer({ check_runs: [{ name: 'Tests', status: 'completed', conclusion: 'success' }] });
    if (url.includes('/compare/')) return answer({ status: 'ahead', ahead_by: 1, behind_by: 0 });
    return answer({});
  });
  github.post.mockReset().mockImplementation(async () => { main = 'merge-sha'; return answer({ sha: 'merge-sha' }); });
  github.patch.mockReset().mockResolvedValue(answer({}));
  github.delete.mockReset().mockResolvedValue(answer({}));
  mockDeletePage.mockReset().mockResolvedValue({});
  mockEnableTracking.mockReset().mockImplementation(async (_page: any, opts: any) => {
    if (state.revokeAt === 'tracking') state.revoked = true;
    await opts.beforeCommit?.();
    committed = true;
    return { listId: 'list-1', installed: true, alreadyInstalled: false };
  });
});

let seq = 0;
const outside = () => ({
  userId: mockPage.userId, agentUserId: mockPage.userId, sessionId: 'mcp-transport-session', externalMcp: true, isInternal: false,
  authMethod: 'api_key', apiKeyId: `key-${++seq}`, apiKeyScopes: ['tools:read', 'tools:execute', 'content:publish'],
});
const run = (tool: string, args: Record<string, unknown>) =>
  mcpToolRegistry.execute(tool, args, outside()).then((r: any) => r.content[0].text, (e: Error) => `THREW ${e.message}`);
const merged = () => github.post.mock.calls.some(([url]) => String(url).endsWith('/merges'));

describe('publishing a landing page', () => {
  const publish = () => run('publish_landing_page_changes', { page_id: 'page-123', branch: 'draft/agentweb-preview' });

  it('with the key still good: the route reads it again and merges', async () => {
    expect(await publish()).toContain('"success": true');
    expect(merged()).toBe(true);
    expect(state.keyReads.length).toBeGreaterThanOrEqual(3); // the tool, then the route before it reads and before it writes
  });

  it('with the key revoked while the route is waiting on GitHub: nothing is merged', async () => {
    state.revokeAt = '/check-runs';
    expect(await publish()).toContain('API error (403)');
    expect(state.keyReads[0]).toBe(true);
    expect(merged()).toBe(false);
    expect(github.patch).not.toHaveBeenCalled();
  });
});

describe('rolling a publish back', () => {
  const revert = () => run('revert_landing_page_publish', { page_id: 'page-123' });
  beforeEach(() => {
    github.get.mockImplementation(async (url: string) => {
      if (state.revokeAt && url.includes(state.revokeAt)) state.revoked = true;
      return answer({ object: { sha: 'merge-sha' } });
    });
  });

  it('with the key still good: main is reset', async () => {
    expect(await revert()).toContain('"success": true');
    expect(github.patch).toHaveBeenCalledTimes(1);
  });

  it('with the key revoked while the route is reading main: nothing is reset', async () => {
    state.revokeAt = '/git/ref/heads/main';
    expect(await revert()).toContain('API error (403)');
    expect(state.keyReads).toEqual([true, false]);
    expect(github.patch).not.toHaveBeenCalled();
  });
});

describe('turning on session tracking', () => {
  const enable = () => run('enable_session_tracking', { page_id: 'page-123' });

  it('with the key still good: the route reads it again before the commit', async () => {
    expect(await enable()).toContain('"success": true');
    expect(committed).toBe(true);
    expect(state.keyReads).toEqual([true, true]);
  });

  it('with the key revoked while the route is preparing: nothing is committed', async () => {
    state.revokeAt = 'tracking';
    expect(await enable()).toContain('API error (403)');
    expect(committed).toBe(false);
  });

  it('for a call that is not an outside publish, the route asks about no key', async () => {
    await mcpToolRegistry.execute('enable_session_tracking', { page_id: 'page-123' }, { userId: mockPage.userId });
    expect(mockEnableTracking.mock.calls[0][1].beforeCommit).toBeUndefined();
    expect(state.keyReads).toEqual([]);
  });
});

describe('removing a page', () => {
  const remove = () => run('delete_landing_page', { page_id: 'page-123' });

  it('with the key still good: the page is removed', async () => {
    expect(await remove()).toContain('"success": true');
    expect(mockDeletePage).toHaveBeenCalledTimes(1);
  });

  it('with the key revoked while the route is looking the page up: nothing is removed', async () => {
    state.revokeAt = 'lookup';
    expect(await remove()).toContain('API error (403)');
    expect(state.keyReads.slice(-1)).toEqual([false]);
    expect(mockDeletePage).not.toHaveBeenCalled();
  });
});

describe('who can name the publishing key', () => {
  const user = { userId: 'owner-1', email: 'owner-1@example.test', isAdmin: false };

  it('only a self-call token the backend signed; the claim on any other token is ignored', () => {
    expect(outsidePublishKeyOfToken(jwt.decode(generateSelfCallToken(user, undefined, 'key-9')) as any)).toBe('key-9');
    expect(outsidePublishKeyOfToken(jwt.decode(generateSelfCallToken(user)) as any)).toBeUndefined();
    expect(jwt.decode(generateSelfCallToken(user))).not.toHaveProperty('_opk');
    expect(outsidePublishKeyOfToken({ ...user, _opk: 'key-9' } as any)).toBeUndefined();
    expect(outsidePublishKeyOfToken({ ...user, _svc: true, _opk: 'key-9', delegateAccess: {} } as any)).toBeUndefined();
    expect(outsidePublishKeyOfToken({ ...user, _svc: true, _opk: 7 } as any)).toBeUndefined();
  });

  it('a self-call that would travel on a delegate token is refused rather than sent without the key', async () => {
    const sent = jest.spyOn(global, 'fetch');
    await expect(mcpFetch({ method: 'POST', path: '/api/landing-pages/v0/generated/page-123/publish', context: { userId: 'owner-1', overrideToken: 'test-placeholder', outsidePublishKeyId: 'key-9' }, body: {} }))
      .rejects.toThrow('Nothing was sent');
    expect(sent).not.toHaveBeenCalled();
  });
});
