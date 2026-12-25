/**
 * ENG-3652: over plain HTTPS, meta_ads_read with an action the entity_type doesn't have is refused with 400 and the
 * actions it does have, not 500 "report it rather than retrying". Real route, gateway, registry and handler; only the
 * network, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import express from 'express';
import request from 'supertest';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall, META_TOOLKIT_V1_ACTIONS } from '../metaToolkitManifest';
import { agentModeService } from '../../services/agentModeService';
import { metaService } from '../../services/metaService';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const ACTIONS: Record<string, string[]> = {
  CAMPAIGN: ['LIST', 'GET'],
  AD_SET: ['LIST', 'GET'],
  AD_CREATIVE: ['LIST', 'GET', 'PREVIEW'],
  AD: ['LIST', 'GET', 'PREVIEW'],
  CUSTOM_AUDIENCE: ['LIST'],
  DATASET: ['LIST', 'GET_MATCH_QUALITY'],
  // Their handlers ignore the action, so every read action keeps working.
  TARGETING: [...META_TOOLKIT_V1_ACTIONS],
  PAGE: [...META_TOOLKIT_V1_ACTIONS],
};
const pairs = Object.keys(ACTIONS).flatMap((entity) => META_TOOLKIT_V1_ACTIONS.map((action) => [entity, action] as const));
const refused = pairs.filter(([entity, action]) => !ACTIONS[entity].includes(action));
const accepted = pairs.filter(([entity, action]) => ACTIONS[entity].includes(action));

const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();
let marketingApi: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
  marketingApi = jest.spyOn(agentModeService, 'callMetaMarketingApi');
  const service = agentModeService as any;
  const ok = { success: true };
  jest.spyOn(service, 'listMetaAdsCampaignsNew').mockResolvedValue(ok);
  jest.spyOn(service, 'listMetaAdsAdSets').mockResolvedValue(ok);
  jest.spyOn(service, 'listMetaAdsAdCreatives').mockResolvedValue(ok);
  jest.spyOn(service, 'listMetaAdsAds').mockResolvedValue(ok);
  jest.spyOn(service, 'searchAdTargeting').mockResolvedValue(ok);
  jest.spyOn(service, 'listMetaPages').mockResolvedValue(ok);
  const meta = metaService as any;
  jest.spyOn(meta, 'getAdCreative').mockResolvedValue({ id: '9', account_id: '123' });
  jest.spyOn(meta, 'getAd').mockResolvedValue({ id: '8', account_id: '123' });
  jest.spyOn(meta, 'generateAdPreview').mockResolvedValue([]);
  jest.spyOn(meta, 'listCustomAudiences').mockResolvedValue({ audiences: [], truncated: false });
  jest.spyOn(meta, 'listPixels').mockResolvedValue({ pixels: [], truncated: false });
  jest.spyOn(meta, 'getDatasetEventStats').mockResolvedValue({ id: '7', name: 'P', event_stats: [{ event: 'Lead' }] });
});
afterEach(() => jest.restoreAllMocks());

const call = (tool: string, entity_type: string, action: string) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({
    args: {
      entity_type, action, campaign_id: '5', ad_set_id: '6', ad_id: '8',
      params: { creative_id: '9', ad_format: 'DESKTOP_FEED_STANDARD', dataset_id: '7', q: 'coffee', type: 'adinterest' },
    },
  });

it.each(refused)('%s %s is a 400 that names the actions it has', async (entity, action) => {
  const res = await call('meta_ads_read', entity, action);
  expect(res.status).toBe(400);
  expect(res.body.error).toBe(`${entity} read action must be one of ${ACTIONS[entity].join(', ')}.`);
  expect(res.body.next_step).toMatch(/^Fix what the error above names, then retry once\./);
  expect(marketingApi).not.toHaveBeenCalled();
  expect(recordUsage).not.toHaveBeenCalled();
  expect(reportBillableCall).not.toHaveBeenCalled();
});

it.each(accepted)('%s %s still answers', async (entity, action) => {
  const res = await call('meta_ads_read', entity, action);
  expect([res.status, res.body.result?.success]).toEqual([200, true]);
  expect(marketingApi).toHaveBeenCalledTimes(1);
});

it('the legacy tool name is refused the same way', async () => {
  const res = await call('call_meta_marketing_api', 'CAMPAIGN', 'SEARCH');
  expect([res.status, res.body.error]).toEqual([400, 'CAMPAIGN read action must be one of LIST, GET.']);
});
