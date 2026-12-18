/**
 * ENG-3234 review fix: the Meta connect link a Zoma creative call hands back (missing Page /
 * ads_management) must carry the signed `zoma` claim so Meta's callback finishes on Zoma's
 * pages, like every other Zoma connect path — not on the AgentWeb/Emma portal callback.
 */
const buildMetaConnectUrl = jest.fn().mockResolvedValue('https://facebook.test/dialog');
jest.mock('../services/metaConnectUrl', () => ({ buildMetaConnectUrl }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/metaService', () => ({ MetaService: jest.fn() }));
jest.mock('./../mcp/zomaOnboarding', () => ({ assertZomaWriteReady: jest.fn(), ZomaNotReadyError: class extends Error {} }));
jest.mock('./../mcp/metaToolkitWrites', () => ({ assertAdsManagementGranted: jest.fn(), assertMetaPageAccessForCreate: jest.fn() }));

import { defaultDeps } from '../mcp/metaToolkitCreatives';
import { ZOMA_MCP_SETUP } from '../mcp/zomaSetupLinks';

describe('metaToolkitCreatives default connectLink (ENG-3234)', () => {
  it('builds the marketing connect URL with the Zoma MCP state claim', async () => {
    await expect(defaultDeps.connectLink!('user-1')).resolves.toBe('https://facebook.test/dialog');
    // ENG-2840: every MCP connect state also names the platform it is for; only that platform's callback accepts it.
    expect(buildMetaConnectUrl).toHaveBeenCalledWith('user-1', 'marketing', { zoma: ZOMA_MCP_SETUP, zomaPlatform: 'meta' });
  });

  it('never builds a claim-less (portal-callback) link', async () => {
    buildMetaConnectUrl.mockClear();
    await defaultDeps.connectLink!('user-2');
    const [, , extra] = buildMetaConnectUrl.mock.calls[0];
    expect(extra?.zoma).toBe('mcp');
  });
});
