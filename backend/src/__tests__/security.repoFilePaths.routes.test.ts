/**
 * A caller's file path goes into a GitHub API URL that is signed with the organisation token, which reaches every repository. These pin that
 * no path a caller can send makes a request leave the landing page's own repository, and that ordinary paths still reach the same file.
 */
import express from 'express';
import request from 'supertest';
import axios from 'axios';

jest.mock('aws-sdk', () => {
  const op = jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) });
  const client = jest.fn().mockImplementation(() => ({ put: op, update: op, get: op, query: op, delete: op }));
  const service = jest.fn().mockImplementation(() => ({}));
  const sdk = { DynamoDB: Object.assign(jest.fn().mockImplementation(() => ({})), { DocumentClient: client }), SecretsManager: service, S3: service, SES: service, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'owner-1', email: 'owner@example.test', isAdmin: false }; next(); },
}));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() }, orgDb: { getOrgById: jest.fn() }, crmDb: {} }));

const mockPage = {
  id: 'page-123', userId: 'owner-1', githubRepoUrl: 'https://github.com/TestOrg/lp-own', deployedUrl: 'https://lp-own.test', status: 'deployed',
};
const mockCommit = jest.fn();
jest.mock('../services/v0Service', () => ({
  getLandingPageById: jest.fn(async () => mockPage),
  getLandingPage: jest.fn(async () => mockPage),
  resolveLandingPageLiveUrl: jest.fn(async () => mockPage.deployedUrl),
  commitFilesToRepoMain: (...a: any[]) => mockCommit(...a),
}));
const mockToken = jest.fn();
jest.mock('../utils/secretsManager', () => ({ getGitHubOrgToken: () => mockToken() }));
jest.mock('axios');

import router, { _resetRateLimitState } from '../routes/landingPageGeneration';

const http = axios as jest.Mocked<typeof axios>;
const app = express();
app.use(express.json({ limit: '3mb' }));
app.use('/lp', router);

const SHA = 'a'.repeat(40);
const OWN = '/repos/TestOrg/lp-own/';
const ok = (data: any) => Promise.resolve({ data, status: 200 } as any);

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitState();
  http.get.mockImplementation((url: string) => (url.includes('/git/ref/') ? ok({ object: { sha: SHA } }) : ok({ sha: SHA, content: Buffer.from('x').toString('base64') })));
  http.put.mockImplementation(() => ok({ commit: { html_url: 'https://github.test/c' } }));
  http.post.mockImplementation(() => ok({ sha: SHA }));
  http.patch.mockImplementation(() => ok({}));
  mockCommit.mockResolvedValue({ pushedCommitSha: SHA });
  mockToken.mockResolvedValue({ token: 'placeholder' });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** Every URL that would have been sent, as Node's URL parser (the one the HTTP client uses) reads it. */
const sent = (): URL[] => [http.get, http.put, http.post, http.patch, http.delete]
  .flatMap((fn: any) => fn.mock.calls.map((c: any[]) => new URL(c[0])));

const HOSTILE: Array<[string, unknown]> = [
  ['percent-encoded parent', '%2e%2e/pulls/1/merge'],
  ['percent-encoded parents into another repository', '%2E%2E/%2e%2e/lp-other/contents/app/page.tsx'],
  ['parents split by tabs', '.\t./.\t./lp-other/contents/app/page.tsx'],
  ['parents split by a newline', '.\n./.\n./lp-other/contents/app/page.tsx'],
  ['backslash parents', '%2e%2e\\%2e%2e\\lp-other\\contents\\app\\page.tsx'],
  ['literal parent', 'app/../../lp-other/contents/app/page.tsx'],
  ['dot segment', './.github/workflows/x.yml'],
  ['workflow folder, encoded dot', '%2egithub/workflows/x.yml'],
  ['workflow folder', '.github/workflows/x.yml'],
  ['workflow folder, other case', '.GitHub/workflows/x.yml'],
  ['leading slash', '/app/page.tsx'],
  ['empty segment', 'app//page.tsx'],
  ['already encoded', 'app/%5Bslug%5D/page.tsx'],
  ['space at the end', 'app/page.tsx '],
  ['space at the start', ' app/page.tsx'],
  ['not a string', ['app/page.tsx']],
];

const ORDINARY = [
  'app/page.tsx',
  'app/(marketing)/[slug]/page.tsx',
  'app/[...slug]/page.tsx',
  'app/@modal/page.tsx',
  'public/my image #1?.png',
  'public/café + more.svg',
  '.env.example',
];

describe.each(HOSTILE)('a hostile file path (%s)', (_label, path) => {
  it('is refused by github-edit before anything is sent', async () => {
    const res = await request(app).put('/lp/generated/page-123/github-edit').send({ file_path: path, content: 'x', branch: 'draft/agentweb-preview' });
    expect(res.status).toBe(400);
    expect(sent()).toEqual([]);
    expect(mockToken).not.toHaveBeenCalled();
  });

  it('is refused by update-files before anything is committed', async () => {
    const res = await request(app).put('/lp/generated/page-123/update-files').send({ files: [{ file_path: path, content: 'x' }], commit_message: 'm', branch: 'draft/agentweb-preview' });
    expect(res.status).toBe(400);
    expect(sent()).toEqual([]);
    expect(mockCommit).not.toHaveBeenCalled();
    expect(mockToken).not.toHaveBeenCalled();
  });

  if (typeof path === 'string') {
    it.each([
      ['file-content', {}],
      ['file-at-commit', { ref: SHA }],
    ])('is refused by %s before anything is read', async (route, extra) => {
      const res = await request(app).get(`/lp/generated/page-123/${route}`).query({ path, ...extra });
      expect(res.status).toBe(400);
      expect(sent()).toEqual([]);
      expect(mockToken).not.toHaveBeenCalled();
    });
  }
});

describe.each(ORDINARY)('an ordinary file path (%s)', (path) => {
  const reaches = (url: URL) => expect(decodeURIComponent(url.pathname)).toBe(`${OWN}contents/${path}`);

  it('is written to that file in the page\'s own repository', async () => {
    const res = await request(app).put('/lp/generated/page-123/github-edit').send({ file_path: path, content: 'x' });
    expect(res.status).toBe(200);
    expect(http.put).toHaveBeenCalledTimes(1);
    reaches(new URL(http.put.mock.calls[0][0] as string));
    sent().forEach((u) => expect(u.pathname.startsWith(OWN)).toBe(true));
  });

  it('is committed under that name by update-files', async () => {
    const res = await request(app).put('/lp/generated/page-123/update-files').send({ files: [{ file_path: path, content: 'x' }], commit_message: 'm', branch: 'draft/agentweb-preview' });
    expect(res.status).toBe(200);
    expect(JSON.stringify(mockCommit.mock.calls[0])).toContain(JSON.stringify(path));
  });

  it.each([
    ['file-content', {}],
    ['file-at-commit', { ref: SHA }],
  ])('is read from that file by %s', async (route, extra) => {
    const res = await request(app).get(`/lp/generated/page-123/${route}`).query({ path, ...extra });
    expect(res.status).toBe(200);
    expect(res.body.path).toBe(path);
    reaches(new URL(http.get.mock.calls[0][0] as string));
  });
});

describe('the history of one file', () => {
  const history = (path: string) => {
    http.get.mockImplementation(() => ok([]));
    return request(app).get('/lp/generated/page-123/commits').query({ path });
  };

  it.each(['app/page.tsx', 'app/[...slug]/page.tsx'])('is listed for %s', async (path) => {
    expect((await history(path)).status).toBe(200);
    expect((http.get.mock.calls[0][1] as any).params.path).toBe(path);
  });

  it.each(['..', 'app/../../x', 'app\\..\\x', '.github/workflows/x.yml', '.GitHub/workflows/x.yml'])('is refused for %j', async (path) => {
    // Refused on what was asked, so also when the organisation token cannot be had.
    mockToken.mockRejectedValue(new Error('no token'));
    expect((await history(path)).status).toBe(400);
    expect(sent()).toEqual([]);
    expect(mockToken).not.toHaveBeenCalled();
  });
});

it('says what the length limit is when that is why a path is refused', async () => {
  const res = await request(app).put('/lp/generated/page-123/github-edit').send({ file_path: `a/${'b'.repeat(1023)}`, content: 'x' });
  expect(res.status).toBe(400);
  expect(res.body.error).toContain('at most 1024 characters');
  expect(sent()).toEqual([]);
});
