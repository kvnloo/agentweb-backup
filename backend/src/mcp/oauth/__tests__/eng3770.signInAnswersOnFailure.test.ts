/** ENG-3770: when the database fails during sign-in, the browser gets an answer instead of a page that keeps loading. */
const mockGet = jest.fn();
const mockPut = jest.fn();

jest.mock('aws-sdk', () => {
  const DocumentClient = jest.fn(() => ({ get: mockGet, put: mockPut, update: jest.fn(), delete: jest.fn(), query: jest.fn(), transactWrite: jest.fn() }));
  return { __esModule: true, S3: jest.fn(() => ({})), default: { config: { update: jest.fn() }, S3: jest.fn(() => ({})), DynamoDB: { DocumentClient } }, DynamoDB: { DocumentClient } };
});
jest.mock('../../../services/mcpUsageEventsService', () => ({
  classifyMcpClient: jest.fn(() => 'unknown'),
  recordMcpOAuthStarted: jest.fn().mockResolvedValue(true),
  recordMcpOAuthAuthorized: jest.fn().mockResolvedValue(true),
  recordMcpOAuthTokenIssued: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-1' }; next(); },
  getUserFromToken: jest.fn().mockResolvedValue({ user: null }),
}));
jest.mock('../../../services/journeyMilestones', () => ({
  noteProductUse: jest.fn().mockResolvedValue(undefined), noteSignup: jest.fn().mockResolvedValue(undefined), zomaMilestone: jest.fn().mockResolvedValue(undefined),
}));

import express from 'express';
import request from 'supertest';
import { setupMcpOAuth } from '../oauthRoutes';

const CALLBACK = 'https://client.example/callback';
const CLIENT = { clientId: 'client-1', clientName: 'Client', redirectUris: [CALLBACK], tokenEndpointAuthMethod: 'none', scope: 'mcp:tools' };
const answer = (value: unknown) => ({ promise: async () => value });
const fail = () => ({ promise: async () => { throw Object.assign(new Error('DynamoDB is down'), { code: 'InternalServerError' }); } });

const reported = jest.fn();
function app() {
  const server = express();
  server.use(express.json());
  setupMcpOAuth(server);
  server.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    reported(err.message);
    res.status(500).json({ error: 'Internal server error' });
  });
  return server;
}
const authorize = (clientId: string) => request(app()).get('/oauth/authorize')
  .query({ response_type: 'code', client_id: clientId, redirect_uri: CALLBACK, code_challenge: 'x' }).timeout(1500);
const decide = (body: object = {}) => request(app()).post('/oauth/authorize/decision')
  .send({ client_id: 'client-1', redirect_uri: CALLBACK, code_challenge: 'x', approved: true, ...body }).timeout(1500);

beforeEach(() => {
  jest.clearAllMocks();
  // Only the client is stored; there is no pending authorization.
  mockGet.mockImplementation((p: any) => answer({ Item: p.Key.clientId === 'client-1' ? CLIENT : undefined }));
  mockPut.mockImplementation(() => answer({}));
});

describe('ENG-3770 sign-in when the database fails', () => {
  it('the sign-in page answers 500 when the client cannot be read', async () => {
    mockGet.mockImplementation(fail);
    expect((await authorize('client-1')).status).toBe(500);
    expect(reported).toHaveBeenCalledWith('DynamoDB is down');
  });

  it.each([['the client cannot be read', () => mockGet.mockImplementation(fail)], ['the code cannot be stored', () => mockPut.mockImplementation(fail)]])(
    'approving answers 500 when %s', async (_label, breakIt) => {
      breakIt();
      expect((await decide()).status).toBe(500);
      expect(reported).toHaveBeenCalledWith('DynamoDB is down');
    });

  it('a client ID too long to exist is unknown, without a database read or a crash report', async () => {
    mockGet.mockImplementation(fail);
    const res = await authorize('a'.repeat(3000));
    expect([res.status, res.body]).toEqual([400, { error: 'Unknown client_id' }]);
    expect(mockGet).not.toHaveBeenCalled();
    expect(reported).not.toHaveBeenCalled();
  });
});

describe('ENG-3770 unchanged', () => {
  it('a working sign-in still goes to the consent page, and approving still returns a code', async () => {
    const page = await authorize('client-1');
    expect([page.status, new URL(page.headers.location).searchParams.get('client_id')]).toEqual([302, 'client-1']);
    const approved = await decide();
    expect(approved.status).toBe(302);
    expect(approved.headers.location).toMatch(/^https:\/\/client\.example\/callback\?code=[0-9a-f]{96}$/);
  });

  it('an unknown client is refused, and a refused consent goes back to the client', async () => {
    expect((await authorize('nope')).body).toEqual({ error: 'Unknown client_id' });
    expect((await decide({ approved: false })).headers.location).toBe(`${CALLBACK}?error=access_denied`);
  });
});
