/**
 * ENG-2840: creating a page needs no publish scope, so an outside agent must not be able to use any creation tool to build over a page that
 * may be live (one edited and not yet published sits in `draft` or `failed` while its previous version is still served). Real registry,
 * tools, self-call token, auth, router and service; only storage and the brand lookup are doubles.
 */
let mockPageReads: Array<Array<Record<string, unknown>>> = [];
const mockEngine = jest.fn();
const mockPuts: any[] = [];
/** Route folders the live branch of the site's repository already holds. */
const mockLiveFolders = new Set<string>();
let mockRepoUnreadable = false;
let mockNoGitHubToken = false;
jest.mock('../services/codingAgentSubpageService', () => ({ addPageViaCodingAgent: (...a: any[]) => mockEngine(...a) }));
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getGitHubOrgToken: async () => {
    if (mockNoGitHubToken) throw new Error('no token to be had');
    return { token: 'unit-test-placeholder' };
  },
}));

jest.mock('aws-sdk', () => {
  const pages = () => (mockPageReads.length > 1 ? mockPageReads.shift()! : mockPageReads[0]) ?? [];
  const answer = (value: () => unknown) => jest.fn(() => ({ promise: async () => value() }));
  const op = answer(() => ({}));
  const query = jest.fn((params: any) => ({ promise: async () => (/GeneratedLandingPages|LandingPage/i.test(params.TableName) ? { Items: pages() } : {}) }));
  const get = jest.fn((params: any) => ({ promise: async () => {
    if (params.Key?.id === '') throw new Error('ValidationException: an empty key value'); // as DynamoDB answers
    return { Item: (mockPageReads[0] ?? []).find((p) => p.id === params.Key?.id) };
  } }));
  const put = jest.fn((params: any) => ({ promise: async () => { mockPuts.push(params.Item); return {}; } }));
  const client = jest.fn(() => ({ put, update: op, get, query, delete: op, scan: op, batchWrite: op }));
  const secrets = jest.fn(() => ({ getSecretValue: answer(() => { throw new Error('no secret expected'); }) }));
  const service = jest.fn(() => ({}));
  const sdk: any = { DynamoDB: Object.assign(jest.fn(() => ({})), { DocumentClient: client }), SecretsManager: secrets, S3: service, SES: service, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});
jest.mock('../services/db', () => ({
  userDb: { getUserById: jest.fn(async (userId: string) => ({ userId, email: `${userId}@example.test`, isAdmin: false, landingSiteMode: 'unified' })), setLandingSiteMode: jest.fn() },
  orgDb: { getOrgById: jest.fn() },
  scheduleDb: { getScheduleById: jest.fn() },
  crmDb: {
    getLeadListById: jest.fn(async () => ({ listId: 'list-1', userId: 'owner-1', publicAccessEnabled: true })),
    getLeadListsForUser: jest.fn(async () => [{ listId: 'list-1', name: 'Landing Page Leads', publicAccessEnabled: true, isSystemManaged: true }]),
    updateLeadList: jest.fn(async () => ({})),
    createLeadList: jest.fn(async () => ({ listId: 'list-1' })),
    canOrgMemberAccessList: jest.fn(async () => true),
  },
}));
jest.mock('../services/v0Service', () => ({
  ...jest.requireActual('../services/v0Service'),
  buildBrandContextFromUser: () => ({ brandName: 'T', logoUrl: 'https://example.test/logo.png' }),
}));

import fs from 'fs';
import path from 'path';
import express from 'express';
import jwt from 'jsonwebtoken';
import axios from 'axios';
import request from 'supertest';
import { getJwtSecret } from '../config/jwt';
import landingPageGenerationRouter, { _resetRateLimitState } from '../routes/landingPageGeneration';
import { mcpToolRegistry } from '../mcp/server/mcpServerCore';
import '../mcp/server/apiTools';
import '../mcp/server/landingWorkflowTools';
import { crmDb } from '../services/db';
import { installSelfCallFetch } from './helpers/twoTenantMcpHarness';

const app = express();
app.use(express.json());
app.use('/api/landing-pages/v0', landingPageGenerationRouter);

const REPO = 'https://github.com/o/r';
const underEdit = (over: Record<string, unknown> = {}) => ({
  id: 'live-1', userId: 'owner-1', name: 'Summer sale', slug: 'summer-sale', status: 'draft', deployedUrl: 'https://site.test/summer-sale',
  githubRepoUrl: REPO, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});
const source = { ...underEdit(), id: 'src', name: 'Summer sale', slug: 'other-page', status: 'deployed', prompt: 'prompt of another page' };

const outside = { userId: 'owner-1', agentUserId: 'owner-1', externalMcp: true, isInternal: false };
const CALLERS: Array<[string, Record<string, unknown>]> = [
  ['a default key', { ...outside, authMethod: 'api_key', apiKeyId: 'key-1', apiKeyScopes: ['tools:read', 'tools:execute'] }],
  ['a sign-in', { ...outside, authMethod: 'oauth' }],
];
const CREATES: Array<[string, string, Record<string, unknown>]> = [
  ['generate_landing_page', 'with a name', { prompt: 'a page', name: 'Summer  Sale!' }],
  ['generate_landing_page', 'named from the prompt', { prompt: 'Summer sale' }],
  ['emma_create_landing_page', 'with a name', { description: 'a page', name: 'Summer sale' }],
  ['emma_create_landing_page', 'without a name', { description: 'Summer sale' }],
  ['emma_create_landing_page', 'with an empty name', { description: 'Summer sale' + ' .'.repeat(25) + ' and other words', name: '' }],
  ['duplicate_landing_page', 'to a named copy', { page_id: 'src', name: 'Summer sale' }],
];

let restore: () => void;
beforeAll(() => { restore = installSelfCallFetch(app); });
afterAll(() => restore());
beforeEach(() => {
  _resetRateLimitState();
  jest.clearAllMocks();
  mockPuts.length = 0;
  mockLiveFolders.clear();
  mockRepoUnreadable = false;
  mockNoGitHubToken = false;
  // No request leaves this suite: the one repository read it answers is the look for a route's folder.
  axios.defaults.adapter = async () => { throw new Error('no network in this suite'); };
  jest.spyOn(axios, 'get').mockImplementation(async (url: string) => {
    const folder = /\/contents\/app\/([a-z0-9-]*)\?ref=main$/.exec(url)?.[1];
    if (folder === undefined || mockRepoUnreadable) throw Object.assign(new Error('unavailable'), { response: { status: 500 } });
    if (mockLiveFolders.has(folder)) return { data: [] } as any;
    throw Object.assign(new Error('Not Found'), { response: { status: 404 } });
  });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

const REFUSED = /"Summer sale" \(page id live-1\) is at that address and may be live/;
/** Resolving the page's lead list is the first thing the create routes may write; a refusal up front never gets there. */
const leadListTouched = () => [crmDb.getLeadListsForUser, crmDb.createLeadList, crmDb.updateLeadList].filter((f) => (f as jest.Mock).mock.calls.length);

describe.each(CALLERS)('%s', (_who, context) => {
  it.each(CREATES)('%s %s is refused over a page that may be live', async (tool, _how, args) => {
    mockPageReads = [[underEdit(), source]];
    await expect(mcpToolRegistry.execute(tool, args, context)).rejects.toThrow(REFUSED);
    expect(leadListTouched()).toEqual([]);
  });

  it.each(['failed', 'generating', 'deploying'])('a creation is refused over a page left %s', async (status) => {
    mockPageReads = [[underEdit({ status })]];
    await expect(mcpToolRegistry.execute('generate_landing_page', { prompt: 'a page', name: 'Summer sale' }, context)).rejects.toThrow(REFUSED);
  });

  it('a copy whose default name is taken by a page that may be live is refused', async () => {
    mockPageReads = [[underEdit({ name: 'Summer sale (copy)', slug: 'summer-sale-copy' }), source]];
    await expect(mcpToolRegistry.execute('duplicate_landing_page', { page_id: 'src' }, context)).rejects.toThrow(/page id live-1\) is at that address/);
  });
});

describe('the service decides again on what it reads when it picks what to build over', () => {
  it.each([
    ['generate_landing_page', 'true', { prompt: 'a page', name: 'Summer sale' }],
    ['generate_landing_page', 'false', { prompt: 'a page', name: 'Summer sale' }],
    ['generate_landing_page', 'true', { prompt: 'a page', name: 'Summer sale', site_id: 'live-1' }],
    ['duplicate_landing_page', 'true', { page_id: 'src', name: 'Summer sale' }],
    ['duplicate_landing_page', 'false', { page_id: 'src', name: 'Summer sale' }],
  ])('%s refuses a page that came under edit after the route looked (durable generation %s)', async (tool, flag, args) => {
    const previous = process.env.DURABLE_LANDING_GENERATION;
    process.env.DURABLE_LANDING_GENERATION = flag;
    try {
      // The route sees it deployed (it would be reused); by the time the service looks, it has unpublished changes.
      const deployed = [underEdit({ status: 'deployed', isRootPage: true }), source];
      const edited = [underEdit({ isRootPage: true }), source];
      mockPageReads = [deployed, edited];
      await expect(mcpToolRegistry.execute(tool, args, CALLERS[0][1])).rejects.toThrow(REFUSED);
      expect(leadListTouched()).not.toEqual([]); // the route's own look had passed
    } finally {
      process.env.DURABLE_LANDING_GENERATION = previous;
    }
  });
});

describe('records that name no site', () => {
  const root = underEdit({ id: 'root', name: 'Home', slug: 'home', status: 'deployed', isRootPage: true, siteId: 'root' });
  const olderSubPage = underEdit({ id: 'sub-1', name: 'Pricing', slug: 'pricing', status: 'deployed' });
  const build = (site_id: string) =>
    mcpToolRegistry.execute('generate_landing_page', { prompt: 'a page', name: 'Summer sale', site_id }, CALLERS[0][1]);

  it.each(['root', 'sub-1'])('a page of the same repository is protected when the build names %s', async (siteId) => {
    mockPageReads = [[root, olderSubPage, underEdit()]];
    await expect(build(siteId)).rejects.toThrow(REFUSED);
    expect(leadListTouched()).toEqual([]);
  });

  it.each(['sub-1', 'root'])('a deployed page of the site is reused when the build names %s', async (siteId) => {
    const sibling = underEdit({ status: 'deployed', siteId: 'root' });
    mockPageReads = [[root, { ...olderSubPage, siteId: 'root' }, sibling]];
    const result: any = await build(siteId);
    expect(result.content[0].text).toContain('live-1');
    expect(mockPuts.some((item) => item?.name === 'Summer sale')).toBe(false); // nothing new was built
  });

  it('an empty site_id means no site, and no record is looked up for it', async () => {
    mockPageReads = [[root, underEdit()]];
    await expect(build('')).rejects.toThrow(REFUSED);
  });

  it('a page of another repository does not stand in the way', async () => {
    const previous = process.env.DURABLE_LANDING_GENERATION; // naming a site only means something with several sites on
    process.env.DURABLE_LANDING_GENERATION = 'true';
    try {
      mockPageReads = [[root, underEdit({ siteId: 'other', githubRepoUrl: 'https://github.com/o/other' })]];
      await expect(build('root')).resolves.toBeDefined();
      expect(mockPuts.some((item) => item?.name === 'Summer sale' && item?.githubRepoUrl === REPO)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.DURABLE_LANDING_GENERATION; else process.env.DURABLE_LANDING_GENERATION = previous;
    }
  });
});

describe('the sub-page engine that publishes by itself', () => {
  const flags = ['DURABLE_LANDING_GENERATION', 'CODING_AGENT_SUBPAGES'] as const;
  const previous = flags.map((f) => process.env[f]);
  beforeAll(() => flags.forEach((f) => { process.env[f] = 'true'; }));
  afterAll(() => flags.forEach((f, i) => { if (previous[i] === undefined) delete process.env[f]; else process.env[f] = previous[i]; }));
  beforeEach(() => {
    mockEngine.mockResolvedValue({ id: 'agent-page', status: 'deployed', deployedUrl: 'https://site.test/winter-sale' });
    mockPageReads = [[underEdit({ id: 'root', name: 'Home', slug: 'home', status: 'deployed', isRootPage: true, siteId: 'root' }), source]];
  });

  it.each([
    ['generate_landing_page', { prompt: 'a page', name: 'Winter sale' }],
    ['generate_landing_page', { prompt: 'a page', name: 'Winter sale', site_id: 'root' }],
    ['emma_create_landing_page', { description: 'Winter sale' }],
    ['duplicate_landing_page', { page_id: 'src', name: 'Winter sale' }],
  ])('is never used for an outside agent (%s %o)', async (tool, args) => {
    // `emma_create_landing_page` reads the new page back afterwards, which this store cannot answer.
    await mcpToolRegistry.execute(tool, args, CALLERS[0][1]).catch((e) => expect(e.message).toContain('Landing page not found'));
    expect(mockPuts.some((item) => item?.name === 'Winter sale')).toBe(true); // built, on the other path
    expect(mockEngine).not.toHaveBeenCalled();
  });

  it("still builds the account holder's own page", async () => {
    const token = jwt.sign({ userId: 'owner-1', email: 'owner-1@example.test' }, getJwtSecret(), { expiresIn: '5m' });
    const res = await request(app).post('/api/landing-pages/v0/generate').set('Authorization', `Bearer ${token}`).send({ prompt: 'a page', name: 'Winter sale' });
    expect(res.status).toBe(201);
    expect(mockEngine).toHaveBeenCalledTimes(1);
  });
});

it('every tool that calls a route that builds a page says whether the caller is outside', () => {
  const dir = path.join(__dirname, '../mcp/server');
  const calls: Array<{ file: string; call: string }> = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const match of source.matchAll(/\/api\/landing-pages\/v0\/(generate[`'"]|generated\/[^`'"]*\/duplicate)/g)) {
      calls.push({ file, call: source.slice(source.lastIndexOf('mcpFetch(', match.index), source.indexOf('});', match.index)) });
    }
  }
  expect(calls.map((c) => c.file).sort()).toEqual(['apiTools.ts', 'apiTools.ts', 'landingWorkflowTools.ts']);
  expect(calls.filter((c) => !c.call.includes('pageBuildCtx(context)'))).toEqual([]);
});

describe('creations that go ahead', () => {
  const create = (name: string, context: Record<string, unknown> = CALLERS[0][1]) =>
    mcpToolRegistry.execute('generate_landing_page', { prompt: 'a page', name }, context);

  it('a deployed page at that address is reused, and nothing is built over it', async () => {
    mockPageReads = [[underEdit({ status: 'deployed', isRootPage: true })]];
    const result: any = await create('Summer sale');
    expect(result.content[0].text).toContain('live-1');
  });

  it("does not stop the account holder's own request to the route", async () => {
    mockPageReads = [[underEdit({ isRootPage: true })]];
    const token = jwt.sign({ userId: 'owner-1', email: 'owner-1@example.test' }, getJwtSecret(), { expiresIn: '5m' });
    const res = await request(app).post('/api/landing-pages/v0/generate').set('Authorization', `Bearer ${token}`).send({ prompt: 'a page', name: 'Summer sale' });
    expect(res.status).toBe(201);
    expect(res.body.siteId).toBe('live-1'); // a new build on that site, as before this change
  });
});

describe('files on the live site that no page record knows of', () => {
  const root = underEdit({ id: 'root', name: 'Home', slug: 'home', status: 'deployed', isRootPage: true, siteId: 'root' });
  const previous = process.env.DURABLE_LANDING_GENERATION;
  afterEach(() => { if (previous === undefined) delete process.env.DURABLE_LANDING_GENERATION; else process.env.DURABLE_LANDING_GENERATION = previous; });
  const built = () => mockPuts.filter((item) => item?.slug === 'summer-sale');
  const holder = () => jwt.sign({ userId: 'owner-1', email: 'owner-1@example.test' }, getJwtSecret(), { expiresIn: '5m' });
  const post = (body: Record<string, unknown>) =>
    request(app).post('/api/landing-pages/v0/generate').set('Authorization', `Bearer ${holder()}`).send(body);

  describe.each(['true', 'false'])('durable generation %s', (flag) => {
    beforeEach(() => { process.env.DURABLE_LANDING_GENERATION = flag; mockPageReads = [[root, source]]; });

    it.each(CREATES)('%s %s does not build over them for an outside agent', async (tool, _how, args) => {
      mockLiveFolders.add('summer-sale');
      await expect(mcpToolRegistry.execute(tool, args, CALLERS[0][1])).rejects.toThrow(/already has files at \/summer-sale/);
      expect(built()).toEqual([]);
    });

    it('builds where the live site has nothing yet', async () => {
      await mcpToolRegistry.execute('generate_landing_page', { prompt: 'a page', name: 'Summer sale' }, CALLERS[0][1]);
      expect(built().length).toBeGreaterThan(0);
    });

    it('builds nothing when the live site cannot be looked at', async () => {
      mockRepoUnreadable = true;
      await expect(mcpToolRegistry.execute('generate_landing_page', { prompt: 'a page', name: 'Summer sale' }, CALLERS[0][1]))
        .rejects.toThrow(/could not be checked/);
      expect(built()).toEqual([]);
    });

    it('answers the same way when the platform cannot read its GitHub token', async () => {
      mockNoGitHubToken = true;
      await expect(mcpToolRegistry.execute('generate_landing_page', { prompt: 'a page', name: 'Summer sale' }, CALLERS[0][1]))
        .rejects.toThrow(/502.*could not be checked/s);
      expect(built()).toEqual([]);
    });

    it("does not look for the account holder's own request", async () => {
      mockLiveFolders.add('summer-sale');
      const res = await post({ prompt: 'a page', name: 'Summer sale' });
      expect(res.status).toBe(201);
      expect(built().length).toBeGreaterThan(0);
      expect((axios.get as jest.Mock).mock.calls.filter(([url]) => String(url).includes('/contents/app/summer-sale'))).toEqual([]);
    });
  });

  it.each(CALLERS)('%s cannot create a page whose name makes no web address', async (_who, context) => {
    mockPageReads = [[root]];
    await expect(mcpToolRegistry.execute('generate_landing_page', { prompt: 'a page', name: '¡¡¡' }, context)).rejects.toThrow(/at least one letter/);
    expect(leadListTouched()).toEqual([]);
    expect(mockPuts).toEqual([]);
  });

  it("leaves such a name to the account holder as before", async () => {
    mockPageReads = [[root]];
    const res = await post({ prompt: 'a page', name: '¡¡¡' });
    expect(res.status).toBe(201);
  });
});
