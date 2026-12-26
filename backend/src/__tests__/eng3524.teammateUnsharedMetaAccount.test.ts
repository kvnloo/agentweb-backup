/**
 * ENG-3524: with no usable login, the reason a Zoma ads tool gives is about the caller's own accounts, not a
 * teammate's shared one, so it agrees with zoma_status (ENG-3521).
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { resolveMetaToolkitAdAccount } from '../mcp/metaToolkitGateway';
import { GOOGLE_ADS_PROVIDER, resolveProviderAccount, X_ADS_PROVIDER } from '../mcp/zomaProviders';
import { META_ADS_ASSET_ACCESS_MESSAGE } from '../utils/metaAdsScope';

const NOW = 1_800_000_000_000;
const meta = (id: string, userId: string, over: Record<string, unknown> = {}): any => ({
  platform: 'meta', account_id: `act_${id}`, userId,
  config: { account_type: 'ad_account', ad_account_id: id, access_token: 'tok', ...over },
});
const notShared = (id: string, userId: string, over = {}) => meta(id, userId, { ads_scope_revoked_at: 'x', ads_scope_tier: 'asset', ...over });
const x = (userId: string, over = {}): any => ({ platform: 'x_ads', account_id: 'x1', userId, config: { ad_account_id: 'x1', access_token: 't', access_token_secret: 's', ...over } });
const google = (userId: string, over = {}): any => ({ platform: 'google_ads', account_id: '123', userId, config: { customer_id: '123', refresh_token: 'r', ...over } });

const callMeta = (accounts: any[], accountId?: string) =>
  resolveMetaToolkitAdAccount('me', accountId, { listAccounts: async () => accounts, now: () => NOW } as any);
const CONNECT = 'No usable Meta ad account is connected. Connect or reconnect Meta.';

describe('ENG-3524 Meta ads tool, no account_id', () => {
  it("only a teammate's unshared account: connect Meta, not ask an admin", async () => {
    await expect(callMeta([notShared('1', 'teammate')])).rejects.toMatchObject({
      status: 403, message: CONNECT, connectionRecovery: { error: 'not_connected', platform: 'meta' },
    });
    await expect(callMeta([notShared('1', 'teammate'), google('me')])).rejects.toMatchObject({
      message: CONNECT, connectionRecovery: { error: 'platform_not_connected', platform: 'meta' },
    });
  });

  it("the person's own unshared account: still the admin message, whatever state a teammate's is in", async () => {
    for (const teammate of [[], [notShared('2', 'teammate')], [meta('2', 'teammate', { token_expires_at: NOW - 1 })]]) {
      const error: any = await callMeta([notShared('1', 'me'), ...teammate]).catch((e) => e);
      expect(error).toMatchObject({ status: 403, message: META_ADS_ASSET_ACCESS_MESSAGE });
      expect(error.connectionRecovery).toBeUndefined();
    }
  });

  it("the person's own expired login: reconnect", async () => {
    await expect(callMeta([notShared('1', 'me', { token_expires_at: NOW - 1 }), notShared('2', 'teammate')])).rejects.toMatchObject({
      message: CONNECT, connectionRecovery: { error: 'authorization_expired', platform: 'meta' },
    });
  });

  it("a teammate's working account is still used", async () => {
    await expect(callMeta([notShared('1', 'me'), meta('2', 'teammate')])).resolves.toBe('2');
  });
});

it("asking for a teammate's unshared account by id still gives the admin message", async () => {
  await expect(callMeta([notShared('1', 'teammate')], '1')).rejects.toMatchObject({ message: META_ADS_ASSET_ACCESS_MESSAGE });
});

it("other platforms: a teammate's dead login is not reported as the caller's expired one; a working one is used", () => {
  const cases: any[] = [[GOOGLE_ADS_PROVIDER, google, '123'], [X_ADS_PROVIDER, x, 'x1']];
  for (const [provider, account, id] of cases) {
    const dead = { needs_reconnect: true };
    expect(resolveProviderAccount(provider, [account('teammate', dead)], undefined, NOW, 'me')).toMatchObject({ ok: false, connectionRecovery: { error: 'not_connected' } });
    expect(resolveProviderAccount(provider, [account('me', dead)], undefined, NOW, 'me')).toMatchObject({ ok: false, connectionRecovery: { error: 'authorization_expired' } });
    expect(resolveProviderAccount(provider, [account('teammate')], undefined, NOW, 'me')).toMatchObject({ ok: true, accountId: id });
  }
});
