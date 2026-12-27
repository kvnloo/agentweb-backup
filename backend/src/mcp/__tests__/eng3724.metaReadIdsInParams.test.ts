/**
 * ENG-3724, ENG-3727, ENG-3729: a Meta read uses campaign_id, ad_set_id and ad_id wherever the client put them, instead of ignoring them and
 * answering for the whole account. Real route and gateway; the last test also runs the real handlers against a local server.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import http from 'http';
import express from 'express';
import request from 'supertest';
import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { withMetaReadIds } from '../zomaSplitAdsTools';
import { agentModeService } from '../../services/agentModeService';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const execute = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  execute.mockResolvedValue({ success: true });
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute,
    recordUsage: jest.fn().mockResolvedValue(true), recordFailure: jest.fn().mockResolvedValue(true), reportBillableCall: jest.fn(),
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
});

const read = (args: Record<string, unknown>, tool = 'meta_ads_read') =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args: { action: 'LIST', account_id: '123', ...args } });

describe('ENG-3724 ids of a Meta read', () => {
  it.each([
    ['campaign_id inside params', { entity_type: 'AD_SET', params: { campaign_id: '9' } }, { campaign_id: '9' }],
    ['ad_set_id inside params', { entity_type: 'AD', params: { ad_set_id: '7' } }, { ad_set_id: '7' }],
    ['adset_id beside params', { entity_type: 'AD', adset_id: '7' }, { ad_set_id: '7' }],
    ['adset_id inside params, as a number', { entity_type: 'AD_CREATIVE', params: { adset_id: 7 } }, { ad_set_id: '7' }],
    ['a list with one id', { entity_type: 'AD_SET', campaign_id: ['9'] }, { campaign_id: '9' }],
    ['the same id twice', { entity_type: 'AD_SET', campaign_id: '9', params: { campaign_id: 9 } }, { campaign_id: '9' }],
    ['ad_id inside params', { entity_type: 'AD', action: 'GET', params: { ad_id: '5' } }, { ad_id: '5' }],
    ['campaign_ids with one id', { entity_type: 'AD_SET', campaign_ids: ['9'] }, { campaign_id: '9' }],
    ['adset_ids inside params', { entity_type: 'AD', params: { adset_ids: ['7'] } }, { ad_set_id: '7' }],
    ['params sent as text', { entity_type: 'AD_SET', params: '{"campaign_id":"9"}' }, { campaign_id: '9', params: { campaign_id: '9' } }],
    ['the id of the ad set to get', { entity_type: 'AD_SET', action: 'GET', params: { id: '7' } }, { ad_set_id: '7' }],
    ['the id of the ad to preview', { entity_type: 'AD', action: 'PREVIEW', id: '5' }, { ad_id: '5' }],
  ])('uses %s', async (_what, args, ids) => {
    for (const tool of ['meta_ads_read', 'call_meta_marketing_api']) {
      execute.mockClear();
      expect((await read(args, tool)).status).toBe(200);
      expect(execute).toHaveBeenCalledWith('call_meta_marketing_api', expect.objectContaining(ids), expect.anything());
    }
  });

  it.each([
    ['two different ids', { entity_type: 'AD_SET', campaign_id: '9', params: { campaign_id: '8' } }, 'A Meta read takes one campaign_id, and this call has 2 different ones. Make one call for each.'],
    ['a list of ids', { entity_type: 'AD', params: { adset_id: ['7', '8', '9'] } }, 'A Meta read takes one ad_set_id, and this call has 3 different ones. Make one call for each.'],
    ['an object', { entity_type: 'AD_SET', campaign_id: { id: '9' } }, 'campaign_id must be one id, as text.'],
    ['several campaign_ids', { entity_type: 'AD_SET', campaign_ids: ['9', '8'] }, 'A Meta read takes one campaign_id, and this call has 2 different ones. Make one call for each.'],
    ['an id that could be anything', { entity_type: 'AD_SET', params: { id: '999' } }, "AD_SET LIST can't tell what id is. Send it as campaign_id or ad_set_id."],
    ['ad_id on an ad list', { entity_type: 'AD', ad_id: '5' }, "AD LIST can't be narrowed by ad_id. To read that one, use entity_type AD with action GET."],
    ['ad_set_id on a campaign list', { entity_type: 'CAMPAIGN', ad_set_id: '7' }, "CAMPAIGN LIST can't be narrowed by ad_set_id. To read that one, use entity_type AD_SET with action GET."],
    ['a status filter', { entity_type: 'AD_SET', campaign_id: '9', params: { status: 'ACTIVE' } }, "AD_SET LIST doesn't filter by status. Send it without status and pick from the answer."],
    ['an effective_status filter beside params', { entity_type: 'CAMPAIGN', effective_status: ['ACTIVE'] }, "CAMPAIGN LIST doesn't filter by effective_status. Send it without effective_status and pick from the answer."],
    ["Meta's own filter", { entity_type: 'AD', params: { filtering: [{ field: 'ad.name', operator: 'CONTAIN', value: 'x' }] } }, "AD LIST doesn't filter by filtering. Send it without filtering and pick from the answer."],
    ['params that is not JSON', { entity_type: 'AD_SET', params: 'campaign_id=9' }, 'params must be an object, such as {"creative_id": "123"}, not text.'],
    ['params that is a list as text', { entity_type: 'AD_SET', params: '[{"campaign_id":"9"}]' }, 'params must be an object, such as {"creative_id": "123"}, not text.'],
  ])('refuses %s before Meta is asked', async (_what, args, message) => {
    const res = await read(args);
    expect([res.status, res.body.error]).toEqual([400, message]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('leaves a read without such ids, and every write, as they are', () => {
    for (const args of [
      { action: 'LIST', entity_type: 'AD_SET', campaign_id: '9' },
      { action: 'LIST', entity_type: 'AD', params: { limit: 5 }, ad_set_id: '' },
      { action: 'LIST', entity_type: 'CAMPAIGN', account_id: 'act_123', id: '123' },
      { action: 'LIST', entity_type: 'AD', ad_set_id: '7', ad_id: '5', id: '5' },
      { action: 'LIST', entity_type: 'AD_SET', params: { fields: 'id,name', limit: 5, status: '', filtering: [] } },
      { action: 'LIST', entity_type: 'DATASET', ad_id: '5', id: '6' },
      { action: 'UPDATE', entity_type: 'AD_SET', ad_set_id: '7', params: '{"id":"9"}' },
      { action: 'COPY', entity_type: 'AD_SET', ad_set_id: '7', params: { campaign_id: '9' } },
      { action: 'COPY', entity_type: 'AD', ad_id: '5', params: { adset_id: '7' } },
    ]) expect(withMetaReadIds('call_meta_marketing_api', args)).toEqual(args);
    const other = { action: 'LIST', params: { campaign_id: '9' } };
    expect(withMetaReadIds('call_google_ads_api', other)).toBe(other);
  });

  it('asks Meta for the ads of that ad set, not of the account', async () => {
    const paths: string[] = [];
    const meta = http.createServer((req, res) => { paths.push(String(req.url)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); });
    await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
    jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
    jest.spyOn(FacebookAdsApi as any, 'GRAPH', 'get').mockReturnValue(`http://127.0.0.1:${(meta.address() as any).port}`);
    execute.mockImplementation(executeMetaToolkitCall as any);
    try {
      await read({ entity_type: 'AD', adset_id: '777' });
    } finally {
      meta.closeAllConnections();
      await new Promise((done) => { meta.close(done); });
    }
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.some((p) => p.includes('777'))).toBe(true);
    expect(paths.some((p) => p.includes('act_123/ads'))).toBe(false);
  });
});
