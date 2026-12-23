/**
 * ENG-3290 — AD_CREATIVE CREATE emits a shadow campaign_change_risk_shadow classification
 * (creative_copy_edit, reversible). Telemetry only: it never changes the create outcome.
 */
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../mcp/zomaOnboarding', () => {
  class ZomaNotReadyError extends Error {}
  return {
    ZomaNotReadyError,
    assertZomaWriteReady: jest.fn(),
    adsManagementScopeState: (a: any) => a?.config?.scope ?? 'missing',
    metaConnectionIsUsable: () => true,
    runZomaTool: jest.fn(),
  };
});
jest.mock('../mcp/zomaDeviceFlow', () => ({ ZOMA_TOKEN_PREFIX: 'zoma_', validateZomaToken: jest.fn() }));

import { executeMetaToolkitCreative, type MetaToolkitCreativeDeps } from '../mcp/metaToolkitCreatives';

const USER = 'user-1';
const ACCOUNT = '123456';

function deps(over: Partial<MetaToolkitCreativeDeps> = {}): MetaToolkitCreativeDeps {
  let nextId = 700;
  return {
    assertReady: jest.fn().mockResolvedValue(undefined),
    listAccounts: jest.fn().mockResolvedValue([
      { platform: 'meta', account_id: ACCOUNT, config: { account_type: 'ad_account', access_token: 't', ad_account_id: ACCOUNT, scope: 'granted' } },
    ]),
    bucket: () => 'agentweb-user-files',
    presignPut: jest.fn(),
    presignGet: jest.fn(),
    headObject: jest.fn(),
    resolveHost: jest.fn().mockResolvedValue(['104.18.1.1']),
    probeUrl: jest.fn(async (url: string) => ({ finalUrl: url, status: 200, contentType: 'video/mp4', contentLength: 5_000_000 })),
    uploadImage: jest.fn().mockResolvedValue({ success: true, image_hash: 'hash' }),
    uploadVideo: jest.fn().mockResolvedValue({ success: true, video: { id: '998877' } }),
    videoStatus: jest.fn().mockResolvedValue({ status: 'ready', thumbnail_url: 'https://scontent/thumb.jpg' }),
    previewCreative: jest.fn(async (_u: string, _a: string, params: any) => ({ awaitingUserConfirmation: true, metaWriteDispatch: { params } })),
    dispatch: jest.fn(async () => {
      const id = String(nextId++);
      return { result: { success: true }, createdId: id };
    }),
    readCreative: jest.fn(async (_u: string, _a: string, id: string) => ({ success: true, creative: { id, name: 'n' } })),
    sleep: jest.fn().mockResolvedValue(undefined),
    now: () => 1_700_000_000_000,
    videoWaitMs: 90_000,
    ...over,
  };
}

const call = (params: any) => ({ entity_type: 'AD_CREATIVE', action: 'CREATE', account_id: `act_${ACCOUNT}`, params });
const base = { name: 'UGC', page_id: '42', link_url: 'https://shop.example.com', call_to_action_type: 'SHOP_NOW', image_hash: 'ih1' };

describe('ENG-3290 AD_CREATIVE CREATE risk shadow', () => {
  it('classifies the creative before dispatch as a reversible creative_copy_edit', async () => {
    const shadowClassify = jest.fn();
    const d = deps({ shadowClassify });
    const r = await executeMetaToolkitCreative(USER, call(base), d);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(shadowClassify).toHaveBeenCalledTimes(1);
    const [change, c] = shadowClassify.mock.calls[0];
    expect(change).toMatchObject({ orgId: USER, provider: 'meta_ads', objectId: `${ACCOUNT}:creative:new`, kind: 'creative_copy_edit', field: 'creative', reversible: true });
    expect(c).toHaveProperty('risk');
    expect(c).toHaveProperty('decision');
    expect(shadowClassify.mock.invocationCallOrder[0]).toBeLessThan((d.dispatch as jest.Mock).mock.invocationCallOrder[0]);
  });

  it('a throwing shadow classifier does not change the create outcome', async () => {
    const d = deps({ shadowClassify: () => { throw new Error('boom'); } });
    const r = await executeMetaToolkitCreative(USER, call(base), d);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
    expect(d.dispatch).toHaveBeenCalledTimes(1);
  });

  it('a rejecting async shadow classifier does not change the create outcome', async () => {
    const d = deps({ shadowClassify: () => Promise.reject(new Error('async boom')) });
    const r = await executeMetaToolkitCreative(USER, call(base), d);
    expect(r).toMatchObject({ success: true, verification: 'CONFIRMED' });
  });

  it('does not classify when the creative could not be prepared', async () => {
    const shadowClassify = jest.fn();
    const d = deps({ shadowClassify, previewCreative: jest.fn().mockResolvedValue({ error: 'bad' }) });
    const r = await executeMetaToolkitCreative(USER, call(base), d);
    expect(r).toMatchObject({ success: false, status: 'FAILED' });
    expect(shadowClassify).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
  });
});
