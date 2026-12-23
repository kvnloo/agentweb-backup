/**
 * Two values a signed-in user sends end up in a Vercel DELETE URL signed with the team token, which reaches every project: the id of an
 * environment variable to remove, and the main domain of a page subdomain to remove. These pin that neither can point the request anywhere
 * but the caller's own page's project.
 */
import express from 'express';
import request from 'supertest';
import axios from 'axios';

const mockDynamo = { get: jest.fn(), query: jest.fn(), update: jest.fn(), put: jest.fn(), delete: jest.fn(), scan: jest.fn() };
jest.mock('aws-sdk', () => {
  const service = jest.fn().mockImplementation(() => ({}));
  const client = jest.fn().mockImplementation(() => new Proxy({}, { get: (_t, op: string) => (...a: any[]) => (mockDynamo as any)[op](...a) }));
  const sdk = { DynamoDB: Object.assign(jest.fn().mockImplementation(() => ({})), { DocumentClient: client }), SecretsManager: service, S3: service, SES: service, config: { update: jest.fn() } };
  return { __esModule: true, default: sdk, ...sdk };
});
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-1', email: 'user@example.test', isAdmin: false }; next(); },
}));
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() }, orgDb: { getOrgById: jest.fn(), getOrgMembers: jest.fn() }, crmDb: {} }));
jest.mock('../utils/secretsManager', () => ({
  ...jest.requireActual('../utils/secretsManager'),
  getVercelToken: jest.fn().mockResolvedValue('placeholder'),
  getGitHubOrgToken: jest.fn().mockResolvedValue({ token: 'placeholder' }),
}));
jest.mock('axios');

const mockPage = { id: 'page-1', userId: 'user-1', vercelProjectId: 'prj_own', status: 'deployed' };
const mockUpdateMiddleware = jest.fn();
jest.mock('../services/v0Service', () => ({
  ...jest.requireActual('../services/v0Service'),
  getLandingPageById: jest.fn(async () => mockPage),
  resolveSiteForCaller: jest.fn(async () => mockPage),
  resolveVercelProjectId: jest.fn(async () => mockPage.vercelProjectId),
  triggerVercelDeployment: jest.fn(),
  updateSubdomainMiddleware: (...a: any[]) => mockUpdateMiddleware(...a),
}));

import landingRouter, { _resetRateLimitState } from '../routes/landingPageGeneration';
import domainsRouter from '../routes/domains';
import { deleteEnvVar, upsertEnvVar } from '../services/v0Service';
import { removePageSubdomainFromVercel } from '../services/customDomainService';

const http = axios as jest.Mocked<typeof axios>;
const app = express();
app.use(express.json());
app.use('/lp', landingRouter);
app.use('/domains', domainsRouter);

const done = (value: unknown) => ({ promise: () => Promise.resolve(value) });
const subdomainPage = { id: 'lp-1', userId: 'user-1', vercelProjectId: 'prj_own', subdomainPrefix: 'pricing', slug: 'pricing' };

beforeEach(() => {
  jest.clearAllMocks();
  _resetRateLimitState();
  mockDynamo.get.mockImplementation(() => done({ Item: subdomainPage }));
  mockDynamo.query.mockImplementation((params: any) => done({ Items: params.IndexName === 'userId-index' ? [{ domain: 'mysite.com', vercelProjectId: 'prj_own' }] : [] }));
  mockDynamo.update.mockImplementation(() => done({}));
  http.get.mockResolvedValue({ data: { envs: [{ key: 'MINE', id: 'env_own', value: 'v', type: 'plain' }] } } as any);
  http.post.mockResolvedValue({ data: { id: 'env_new' } } as any);
  http.delete.mockResolvedValue({ data: {} } as any);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** Every DELETE that would have been sent, as Node's URL parser (the one the HTTP client uses) reads it. */
const deleted = (): string[] => http.delete.mock.calls.map((c) => new URL(c[0] as string).pathname);

describe.each([
  ['PUT /generated/:id/integrations', '/lp/generated/page-1/integrations'],
  ['PUT /site/integrations', '/lp/site/integrations'],
])('%s', (_name, url) => {
  it.each([
    ['parents into another project', '../../../../v9/projects/prj_other'],
    ['encoded parents', '%2e%2e/%2e%2e/%2e%2e/%2e%2e/v9/projects/prj_other'],
    ['a bare parent', '..'],
    ['an id this project does not list', 'env_of_someone_else'],
    ['not a string', ['env_own']],
  ])('refuses an environment variable id that is %s, and writes nothing', async (_label, id) => {
    const res = await request(app).put(url).send({ recaptcha: { siteKey: 'new' }, custom: [{ key: 'MINE', value: '', _delete: true, id }] });
    expect(res.status).toBe(400);
    expect(http.delete).not.toHaveBeenCalled();
    expect(http.post).not.toHaveBeenCalled();
  });

  it('removes a variable this project lists', async () => {
    const res = await request(app).put(url).send({ custom: [{ key: 'MINE', value: '', _delete: true, id: 'env_own' }] });
    expect(res.status).toBe(200);
    expect(deleted()).toEqual(['/v10/projects/prj_own/env/env_own']);
  });
});

describe('DELETE /page-subdomain/:landingPageId', () => {
  it.each([
    ['parents into another project', 'x/../../../prj_other'],
    ['encoded parents', 'x/%2e%2e/%2e%2e/%2e%2e/prj_other'],
    ['an attached domain with a path after it', 'mysite.com/../../prj_other'],
    ['an attached domain with a query after it', 'mysite.com?teamId=other'],
    ['a domain that is not attached to the project', 'other.com'],
  ])('refuses a main domain that is %s, before anything is removed or rewritten', async (_label, mainDomain) => {
    const res = await request(app).delete('/domains/page-subdomain/lp-1').send({ mainDomain });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain('Check that it is the domain this subdomain was set under');
    expect(http.delete).not.toHaveBeenCalled();
    expect(mockUpdateMiddleware).not.toHaveBeenCalled();
    expect(mockDynamo.update).not.toHaveBeenCalled();
  });

  it('removes the subdomain of an attached domain, however it was typed', async () => {
    const res = await request(app).delete('/domains/page-subdomain/lp-1').send({ mainDomain: ' MySite.com ' });
    expect(res.status).toBe(200);
    expect(deleted()).toEqual(['/v9/projects/prj_own/domains/pricing.mysite.com']);
  });

  it('removes a subdomain whose stored prefix kept its capitals and spaces', async () => {
    mockDynamo.get.mockImplementation(() => done({ Item: { ...subdomainPage, subdomainPrefix: ' Pricing ' } }));
    const res = await request(app).delete('/domains/page-subdomain/lp-1').send({ mainDomain: 'mysite.com' });
    expect(res.status).toBe(200);
    expect(deleted()).toEqual(['/v9/projects/prj_own/domains/pricing.mysite.com']);
  });
});

describe('the Vercel removals themselves', () => {
  it.each([
    ['an environment variable id', () => deleteEnvVar('prj_own', '../../prj_other')],
    ['an older record id replaced by a new value', () => upsertEnvVar('prj_own', 'KEY', 'v', ['production'], ['../../prj_other'])],
    ['a bare parent as the id', () => deleteEnvVar('prj_own', '..')],
    ['a domain', () => removePageSubdomainFromVercel('prj_own', 'a.com/../../prj_other')],
    ['a project id', () => removePageSubdomainFromVercel('prj_own/../prj_other', 'a.com')],
    ['a project id on a variable removal', () => deleteEnvVar('prj_own/../prj_other', 'env_own')],
    ['a project id on a replaced variable record', () => upsertEnvVar('prj_own/../prj_other', 'KEY', 'v', ['production'], ['env_own'])],
  ])('send nothing for %s that is more than one path segment', async (_label, call) => {
    await expect(call()).rejects.toThrow();
    expect(http.delete).not.toHaveBeenCalled();
  });
});
