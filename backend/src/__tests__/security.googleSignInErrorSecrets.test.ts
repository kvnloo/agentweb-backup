/** The Drive sign-in exchange and the YouTube adapter: a failed call's error is logged by callers, so it carries no request. */
import util from 'util';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

const mockAxiosPost = jest.fn();
const mockAxiosGet = jest.fn();
jest.mock('axios', () => ({ post: (...a: any[]) => mockAxiosPost(...a), get: (...a: any[]) => mockAxiosGet(...a) }));
jest.mock('../config/integrations', () => ({
  getGoogleDriveConfig: jest.fn().mockResolvedValue({ tokenUrl: 'https://oauth.example/token', clientId: 'id', clientSecret: 'zz-client-secret', redirectUri: 'https://cb.example' }),
  getYouTubeConfig: jest.fn().mockResolvedValue({ tokenUrl: 'https://oauth.example/token', clientId: 'id', clientSecret: 'zz-client-secret' }),
}));
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-jwt-secret' }));
jest.mock('../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'user-1' }; next(); } }));
jest.mock('../services/connectedAccountsDb', () => ({ createAccount: jest.fn(), getAccountByPlatform: jest.fn(), updateAccountTokens: jest.fn() }));
jest.mock('../services/db', () => ({ userDb: {}, orgDb: {} }));
jest.mock('../services/orgAuthz', () => ({ canInOrg: jest.fn() }));
jest.mock('../services/integrationAccessService', () => ({ buildDriveAccessInventory: jest.fn(), browseDrive: jest.fn(), clampDrivePageSize: jest.fn(), isValidDriveId: jest.fn() }));

import driveRouter from '../routes/googleDriveAuth';
import { YouTubeAdapter } from '../services/adapters/youtubeAdapter';
import { getWorkspaces } from '../services/clickupService';

const SECRETS = ['zz-client-secret', 'zz-refresh-token', 'zz-bearer'];
function failedCall(status: number) {
  const config = { method: 'post', url: 'https://oauth.example/token', headers: { Authorization: 'Bearer zz-bearer' }, data: 'client_secret=zz-client-secret&refresh_token=zz-refresh-token' };
  const sent = { _header: 'Authorization: Bearer zz-bearer' };
  return Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, config, request: sent, response: { status, data: { error: 'invalid_grant' }, config, request: sent } });
}
const printed = (value: unknown) => util.inspect(value, { depth: 10 });
const channel = () => ({ platform: 'youtube', account_id: 'c1', config: { account_type: 'channel', channel_id: 'c1', access_token: 'zz-bearer', refresh_token: 'zz-refresh-token' } }) as any;
const rejection = (work: Promise<unknown>) => work.then(() => { throw new Error('should have failed'); }, (err) => err);

beforeEach(() => jest.clearAllMocks());

it('the Drive sign-in exchange logs neither the client secret nor the token', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  mockAxiosPost.mockImplementation(() => Promise.reject(failedCall(400)));
  const app = express();
  app.use(express.json());
  app.use('/drive', driveRouter);

  const res = await request(app).post('/drive/finalize').send({ code: 'used-code', state: jwt.sign({ userId: 'user-1', nonce: 'n' }, 'test-jwt-secret') });

  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(mockAxiosPost).toHaveBeenCalled();
  const written = log.mock.calls.map((c) => c.map(printed).join(' ')).join('\n');
  log.mockRestore();
  expect(written).toContain('status code 400');
  for (const secret of SECRETS) expect(written).not.toContain(secret);
});

describe('the YouTube adapter', () => {
  it.each([
    ['a refused API call', 403, 403],
    ['an expired token whose refresh is refused', 401, 400],
  ])('%s hands on an error without the request', async (_label, apiStatus, refreshStatus) => {
    mockAxiosGet.mockImplementation(() => Promise.reject(failedCall(apiStatus)));
    mockAxiosPost.mockImplementation(() => Promise.reject(failedCall(refreshStatus)));

    const caught = await rejection(new YouTubeAdapter().listPosts(channel()));

    for (const secret of SECRETS) expect(printed(caught)).not.toContain(secret);
    expect(caught.response.data.error).toBe('invalid_grant');
  });

  it('the retry after a good refresh is covered too', async () => {
    mockAxiosGet.mockImplementationOnce(() => Promise.reject(failedCall(401))).mockImplementation(() => Promise.reject(failedCall(500)));
    mockAxiosPost.mockResolvedValue({ data: { access_token: 'zz-bearer', expires_in: 3600 } });

    const caught = await rejection(new YouTubeAdapter().listPosts(channel()));

    expect(caught.response.status).toBe(500);
    for (const secret of SECRETS) expect(printed(caught)).not.toContain(secret);
  });
});

it('a refused ClickUp read hands on an error without the access token', async () => {
  mockAxiosGet.mockImplementation(() => Promise.reject(failedCall(429)));

  const caught = await rejection(getWorkspaces('zz-bearer'));

  expect(caught.response.status).toBe(429);
  for (const secret of SECRETS) expect(printed(caught)).not.toContain(secret);
});
