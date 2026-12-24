/**
 * ENG-3654: reading a creative or ad from another connected ad account is refused with the message that says to select
 * the right account, over HTTPS (400) and MCP (tool error), not "internal error, report it rather than retrying". Real
 * routes, gateway, registry, handler and ownership check; only Meta's answers, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import express from 'express';
import request from 'supertest';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { agentModeService } from '../../services/agentModeService';
import { metaService, MetaService } from '../../services/metaService';
import router from '../../routes/metaToolkit';

const OWNER = '999000999';
const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const refusal = (label: string) => `The requested ${label} is not available in the selected ad account. If it belongs to a different ad account, select that account and try again.`;
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();
let owner = OWNER;

beforeEach(() => {
  jest.clearAllMocks();
  owner = OWNER;
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: recordFailure.mockResolvedValue(true), reportBillableCall,
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
  const meta = metaService as any;
  jest.spyOn(meta, 'getAdCreative').mockImplementation(async () => ({ id: '9', name: 'C', account_id: owner }));
  jest.spyOn(meta, 'getAd').mockImplementation(async (_token: any, adId: any, accountId: any) => {
    MetaService.assertOwnedByAccount(owner, adId, 'Ad', accountId);
    return { id: adId };
  });
  jest.spyOn(meta, 'generateAdPreview').mockResolvedValue(['<iframe></iframe>']);
});
afterEach(() => jest.restoreAllMocks());

const args = (entity_type: string, action: string) => ({ entity_type, action, ad_id: '8', params: { creative_id: '9', ad_format: 'DESKTOP_FEED_STANDARD' } });
const http = (a: object) => request(app).post('/api/meta-toolkit/tools/meta_ads_read/call').set('Authorization', 'Bearer aw_k').send({ args: a });
const mcp = (a: object) => request(app).post('/api/meta-toolkit/mcp').set('Authorization', 'Bearer aw_k').set('Accept', 'application/json, text/event-stream')
  .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'meta_ads_read', arguments: a } });
const READS = [['AD_CREATIVE', 'GET', 'ad creative'], ['AD_CREATIVE', 'PREVIEW', 'ad creative'], ['AD', 'PREVIEW', 'ad']] as const;

it.each(READS)('%s %s from another account: 400 over HTTPS, tool error over MCP, not billed', async (entity, action, label) => {
  const overHttp = await http(args(entity, action));
  expect([overHttp.status, overHttp.body.error]).toEqual([400, refusal(label)]);
  expect(overHttp.body.next_step).toMatch(/^Fix what the error above names, then retry once\./);
  const overMcp = await mcp(args(entity, action));
  expect(overMcp.body.error).toBeUndefined();
  expect(overMcp.body.result.isError).toBe(true);
  expect(JSON.stringify(overMcp.body)).toContain(refusal(label));
  expect(JSON.stringify([overHttp.body, overMcp.body])).not.toContain(OWNER);
  for (const spy of [recordUsage, recordFailure, reportBillableCall]) expect(spy).not.toHaveBeenCalled();
});

it.each(READS)('%s %s from the selected account still answers', async (entity, action) => {
  owner = 'act_123';
  const res = await http(args(entity, action));
  expect([res.status, res.body.result?.success]).toEqual([200, true]);
});

it('any other internal error is still a 500', async () => {
  jest.spyOn(metaService as any, 'getAdCreative').mockRejectedValue(new TypeError('x is not a function'));
  const res = await http(args('AD_CREATIVE', 'GET'));
  expect(res.status).toBe(500);
  expect(res.body.error).not.toContain('x is not a function');
});
