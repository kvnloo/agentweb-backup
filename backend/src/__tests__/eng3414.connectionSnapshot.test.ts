jest.mock('../services/db', () => ({ userDb: { getUserByIdConsistent: jest.fn(), getUserById: jest.fn() } }));
import { userDb } from '../services/db';
import { getAccountWithOwnerConsistent } from '../services/connectedAccountsDb';
test('membership and exact platform/account sharing come from one consistent snapshot', async () => {
  const account = { platform: 'google_ads', account_id: '123', config: { customer_id: '123' }, sharedWithOrg: false };
  (userDb.getUserByIdConsistent as jest.Mock).mockResolvedValue({ userId: 'owner', orgId: 'new-org', isActive: true, connected_accounts: [account, { ...account, platform: 'meta' }] });
  const snapshot = await getAccountWithOwnerConsistent('123','owner','google_ads');
  expect(snapshot).toEqual({ owner: { userId: 'owner', orgId: 'new-org', isActive: true }, account: { ...account, userId: 'owner' } });
  expect(userDb.getUserByIdConsistent).toHaveBeenCalledTimes(1);
  expect(userDb.getUserById).not.toHaveBeenCalled();
  expect(await getAccountWithOwnerConsistent('forged','owner','google_ads')).toBeNull();
});
