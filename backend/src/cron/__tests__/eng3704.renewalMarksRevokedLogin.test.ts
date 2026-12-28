/**
 * ENG-3704: Meta refuses to renew a login that is gone although its stored end date has not passed. The renewal job must
 * mark it, but only when Meta confirms that the login itself is gone. Only Meta, storage and the handoff are faked.
 */
jest.mock('../../services/db', () => ({ userDb: { getAllUsers: jest.fn() } }));
jest.mock('../../services/metaAdsCapabilitySync', () => ({ syncMetaAdsCapability: jest.fn(async () => ({ outcome: 'unchanged' })) }));
jest.mock('../../services/metaConversionReconcile', () => ({ reconcilePendingConversionsForUser: jest.fn(async () => ({ pendingFound: 0, dispatched: 0 })) }));
jest.mock('../../services/metaConnectionHandoff', () => ({ raiseMetaConnectionHandoff: jest.fn(async () => true) }));
jest.mock('../../services/metaService', () => ({ metaService: { extendAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({
  getAccountsByUserId: jest.fn(), updateAccountConfig: jest.fn(async () => undefined), updateAccountTokens: jest.fn(async () => undefined),
}));

import { runMetaTokenRefresh } from '../metaTokenRefreshCron';
import { getAccountsByUserId, updateAccountConfig } from '../../services/connectedAccountsDb';
import { userDb } from '../../services/db';
import { raiseMetaConnectionHandoff } from '../../services/metaConnectionHandoff';
import { metaService } from '../../services/metaService';

const mark = updateAccountConfig as jest.Mock;
const renew = metaService.extendAccessToken as jest.Mock;
const DAY = 86_400_000;
let me: jest.SpyInstance;

const row = (id: string, config: Record<string, unknown> = {}): any => ({
  platform: 'meta', account_id: id, account_name: id,
  config: { account_type: 'ad_account', ad_account_id: id, access_token: 't1', token_expires_at: Date.now() + 2 * DAY, ...config },
});
const owns = (...accounts: any[]) => {
  (userDb.getAllUsers as jest.Mock).mockResolvedValue([{ userId: 'u1', email: 'a@example.com', connected_accounts: accounts }]);
  (getAccountsByUserId as jest.Mock).mockResolvedValue(accounts);
};
const refusal = (error_subcode: number) => ({ code: 190, error_subcode, type: 'OAuthException', message: 'Error validating access token: no' });
/** Meta refuses the renewal, and answers the same about the login itself. */
const metaRefuses = (subcode: number) => {
  renew.mockRejectedValue(Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { error: refusal(subcode) } } }));
  me.mockResolvedValue({ json: async () => ({ error: refusal(subcode) }) });
};
const marked = () => mark.mock.calls.map(([user, platform, id]) => [user, platform, id]);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  me = jest.spyOn(global, 'fetch');
});
afterEach(() => jest.restoreAllMocks());

it.each([[458, 'the app was removed'], [460, 'the password changed']])('marks a login Meta ended early (subcode %s, %s)', async (subcode) => {
  owns(row('1'));
  metaRefuses(subcode);
  const summary = await runMetaTokenRefresh();
  expect(marked()).toEqual([['u1', 'meta', '1']]);
  const mutate = mark.mock.calls[0][3];
  expect(mutate(row('1').config)).toEqual({ updates: { needs_reconnect: true }, skip: false });
  expect(mutate(row('1', { access_token: 't2' }).config).skip).toBe(true); // reconnected meanwhile
  expect(summary).toMatchObject({ dueForRefresh: 1, refreshed: 0, failed: 1, handoffsRaised: 1 });
  expect(raiseMetaConnectionHandoff).toHaveBeenCalledTimes(1);
});

it('marks every ad account saved from that login, and no other login', async () => {
  owns(row('1'), row('2', { token_expires_at: Date.now() + 30 * DAY }), row('3', { access_token: 'other', token_expires_at: Date.now() + 30 * DAY }));
  metaRefuses(458);
  await runMetaTokenRefresh();
  expect(marked()).toEqual([['u1', 'meta', '1'], ['u1', 'meta', '2']]);
});

it('asks once about a login that several due ad accounts share, and marks each account once', async () => {
  owns(row('1'), row('2'), row('3'));
  metaRefuses(458);
  const summary = await runMetaTokenRefresh();
  expect(me).toHaveBeenCalledTimes(1);
  expect(marked()).toEqual([['u1', 'meta', '1'], ['u1', 'meta', '2'], ['u1', 'meta', '3']]);
  expect(summary).toMatchObject({ failed: 3, handoffsRaised: 3 });
});

it('does not ask about a login that is already marked, and still counts the failure', async () => {
  owns(row('1', { needs_reconnect: true }));
  metaRefuses(458);
  const summary = await runMetaTokenRefresh();
  expect(me).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
  expect(summary.failed).toBe(1);
});

it('marks nothing when the user can unlock the login on Facebook', async () => {
  owns(row('1'));
  metaRefuses(459);
  await runMetaTokenRefresh();
  expect(me).toHaveBeenCalledTimes(1);
  expect(mark).not.toHaveBeenCalled();
});

it.each(['Request failed with status code 503', 'connect ETIMEDOUT'])('marks nothing when the renewal ends in "%s"', async (message) => {
  owns(row('1'));
  renew.mockRejectedValue(new Error(message));
  expect((await runMetaTokenRefresh()).failed).toBe(1);
  expect(me).not.toHaveBeenCalled();
  expect(mark).not.toHaveBeenCalled();
});

it('marks nothing when the renewal works', async () => {
  owns(row('1'));
  renew.mockResolvedValue({ access_token: 't2', expires_in: 60 * 86_400 });
  expect((await runMetaTokenRefresh()).refreshed).toBe(1);
  expect(mark).not.toHaveBeenCalled();
});
