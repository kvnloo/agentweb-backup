/**
 * ENG-3704: the renewal job, the real account storage code and GET /api/oauth/connected-accounts together. Only the user
 * record, Meta and the services the list asks about other platforms are faked.
 */
let user: any;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));
jest.mock('../../services/db', () => ({
  userDb: {
    getAllUsers: jest.fn(async () => [copy(user)]),
    getUserById: jest.fn(async () => copy(user)),
    getUserByIdConsistent: jest.fn(async () => copy(user)),
    updateUser: jest.fn(async (_id: string, updates: any) => Object.assign(user, copy(updates))),
  },
  orgDb: { getOrgById: jest.fn() },
  crmDb: {},
}));
jest.mock('../../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { req.user = { userId: 'u1' }; next(); } }));
jest.mock('../../services/metaAdsCapabilitySync', () => ({ syncMetaAdsCapability: jest.fn(async () => ({ outcome: 'unchanged' })) }));
jest.mock('../../services/metaConversionReconcile', () => ({ reconcilePendingConversionsForUser: jest.fn(async () => ({ pendingFound: 0, dispatched: 0 })) }));
jest.mock('../../services/metaConnectionHandoff', () => ({ raiseMetaConnectionHandoff: jest.fn(async () => true) }));
jest.mock('../../services/metaService', () => ({ metaService: { extendAccessToken: jest.fn() } }));
jest.mock('../../services/metaAccountCredentials', () => ({ assertOwnedMetaPixel: jest.fn() }));
jest.mock('../../services/linkedInOutreachService', () => ({ linkedInOutreachService: { getStatusesForAccounts: jest.fn(async () => new Map()) } }));
jest.mock('../../services/subscriptionService', () => ({ getAllowedConnectedAccounts: jest.fn(async () => []) }));
jest.mock('../../services/calendlyWebhookCleanupQueue', () => ({}));
jest.mock('../../services/asyncJobQueue', () => ({ registerProcessor: jest.fn(), updateJobPayload: jest.fn() }));
jest.mock('../../routes/calendlyAuth', () => ({ refreshCalendlyAccessToken: jest.fn() }));

import express from 'express';
import request from 'supertest';
import { runMetaTokenRefresh } from '../metaTokenRefreshCron';
import connectedAccountsRouter from '../../routes/connectedAccounts';
import { metaService } from '../../services/metaService';

const DAY = 86_400_000;
const app = express().use('/api/oauth', connectedAccountsRouter);
const row = (id: string, token: string, days: number) => ({
  platform: 'meta', account_id: id, account_name: id,
  config: { account_type: 'ad_account', ad_account_id: id, access_token: token, token_expires_at: Date.now() + days * DAY },
});
const statuses = async () => {
  const { body } = await request(app).get('/api/oauth/connected-accounts').expect(200);
  return Object.fromEntries(body.accounts.map((a: any) => [a.account_id, [a.status, a.expiry_message]]));
};

afterEach(() => jest.restoreAllMocks());

it('shows a login Meta ended early as disconnected after one run, and leaves the other login alone', async () => {
  user = { userId: 'u1', email: 'a@example.com', connected_accounts: [row('3000', 'works', 364), row('3999', 'ended', 2)] };
  const before = await statuses();
  expect(before['3999'][0]).not.toBe('disconnected');

  const error = { code: 190, error_subcode: 458, type: 'OAuthException', message: 'Error validating access token: no' };
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  (metaService.extendAccessToken as jest.Mock).mockRejectedValue(
    Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error } } }),
  );
  jest.spyOn(global, 'fetch').mockResolvedValue({ json: async () => ({ error }) } as any);
  await runMetaTokenRefresh();

  expect(await statuses()).toEqual({ ...before, '3999': ['disconnected', 'Disconnected — please reconnect'] });
});
