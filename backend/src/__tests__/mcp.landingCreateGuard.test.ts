/**
 * ENG-2840: creating a page needs no publish scope, so an outside agent must not be able to use any creation tool to build over a page that
 * may be live (one edited and not yet published sits in `draft` or `failed` while its previous version is still served). Real registry,
 * tools, self-call token, auth, router and service; only storage and the brand lookup are doubles.
 */
let mockPageReads: Array<Array<Record<string, unknown>>> = [];

jest.mock('aws-sdk', () => {
  const pages = () => (mockPageReads.length > 1 ? mockPageReads.shift()! : mockPageReads[0]) ?? [];
  const answer = (value: () => unknown) => jest.fn((params: any) => ({ promise: async () => value.call(null, params) as any }));
  const op = answer(() => ({}));
  const query = jest.fn((params: any) => ({ promise: async () => (/GeneratedLandingPages|LandingPage/i.test(params.TableName) ? { Items: pages() } : {}) }));
  const get = jest.fn((params: any) => ({ promise: async () => ({ Item: (mockPageReads[0] ?? []).find((p) => p.id === params.Key?.id) }) }));
  const client = jest.fn(() => ({ put: op, update: op, get, query, delete: op, scan: op, batchWrite: op }));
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

import express from 'express';
import jwt from 'jsonwebtoken';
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
