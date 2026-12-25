/**
 * ENG-3756: listing the creatives of a large ad account answers in pages an agent can read, and following the pages
 * reaches every creative. Real route, gateway, registry and handler; only Meta's list, logins and stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import express from 'express';
import request from 'supertest';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall, getMetaToolkitManifest } from '../metaToolkitManifest';
import { CREATIVE_LIST_MAX_CHARS } from '../metaToolkitCreativeList';
import { agentModeService } from '../../services/agentModeService';
import { metaService } from '../../services/metaService';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordUsage = jest.fn();
let listAdCreatives: jest.SpyInstance;

const creatives = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: String(120250000000000000n + BigInt(i)), name: `Spring sale "${i}"`, status: 'ACTIVE', title: 'Save 20%', object_type: 'VIDEO',
  body: 'b'.repeat(400), thumbnail_url: `https://cdn.example/${i}`, object_story_spec: { page_id: '1', link_data: { message: 'm'.repeat(500) } },
}));
const metaHas = (rows: any[], truncated = false, scope = {}) => listAdCreatives.mockResolvedValue({ creatives: rows, truncated, pagesFetched: 1, scope });

beforeEach(() => {
  jest.clearAllMocks();
  const deps = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1' }), validateOAuthToken: jest.fn(),
    listAccounts: jest.fn().mockResolvedValue(ACCOUNTS), execute: executeMetaToolkitCall,
    recordUsage: recordUsage.mockResolvedValue(true), recordFailure: jest.fn().mockResolvedValue(true), reportBillableCall: jest.fn(),
    metaCatalogsEnabledFor: async () => true, unavailableToolMessage: () => null, now: () => Date.now(), sleep: async () => undefined,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  } as unknown as MetaToolkitGatewayDeps;
  jest.spyOn(gateway, 'handleMetaToolkitCall').mockImplementation((req) => realCall(req, deps));
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: 'secret-token' });
  listAdCreatives = jest.spyOn(metaService as any, 'listAdCreatives');
});
afterEach(() => jest.restoreAllMocks());

const list = (extra: Record<string, unknown> = {}, tool = 'meta_ads_read') =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k')
    .send({ args: { entity_type: 'AD_CREATIVE', action: 'LIST', ...extra } });

it('1,590 creatives come in pages under the size limit, and the pages reach every creative once', async () => {
  const rows = creatives(1590);
  metaHas(rows);
  const seen: string[] = [];
  let after: string | undefined;
  let pages = 0;
  do {
    const { status, body: { result } } = await list(after ? { after } : {});
    expect(status).toBe(200);
    expect(JSON.stringify(result.creatives).length).toBeLessThanOrEqual(CREATIVE_LIST_MAX_CHARS);
    expect(JSON.stringify(result).length).toBeLessThan(CREATIVE_LIST_MAX_CHARS + 1_000);
    expect(result).toMatchObject({ success: true, complete: false, totalCount: 1590 });
    expect(result.message).toContain(`Creatives ${seen.length + 1} to ${seen.length + result.creatives.length} of 1590 in this ad account`);
    expect(result.message).not.toMatch(/complete list/);
    seen.push(...result.creatives.map((c: any) => c.id));
    after = result.paging?.cursors.after;
    expect(result.hasMore).toBe(after !== undefined);
    expect(result.message).toContain(after ? `after = "${after}"` : 'This is the last page.');
    pages += 1;
  } while (after && pages < 50);
  expect(seen).toEqual(rows.map((c) => c.id));
  expect(pages).toBeLessThanOrEqual(5);
});

it('a row in a page is short, and the message says how to read the rest of it', async () => {
  metaHas(creatives(200));
  const { body: { result } } = await list();
  expect(result.creatives[0]).toEqual({ id: '120250000000000000', name: 'Spring sale "0"', status: 'ACTIVE', object_type: 'VIDEO', title: 'Save 20%' });
  expect(result.message).toContain('AD_CREATIVE GET with params.creative_id');
});

it('a list that fits is answered in full, as before', async () => {
  const rows = creatives(20);
  metaHas(rows);
  const { body: { result } } = await list({ after: '' });
  expect(result).toMatchObject({ message: 'Found 20 ad creative(s) in this ad account (complete list).', complete: true, hasMore: false, totalCount: 20 });
  expect(result.paging).toBeUndefined();
  expect(result.creatives[19]).toMatchObject(rows[19]);
});

it('when Meta had more than could be read, the last page says so too', async () => {
  const rows = creatives(500);
  metaHas(rows, true);
  const { body: { result } } = await list({ after: rows[450].id });
  expect(result).toMatchObject({ complete: false, hasMore: true });
  expect(result.creatives).toHaveLength(49);
  expect(result.message).toMatch(/do NOT conclude a creative is absent\. Narrow the request with ad_set_id/);
});

it('a page keeps the warning that campaign_id was not applied, and names the ad set that was', async () => {
  metaHas(creatives(200), false, { adSetId: '77' });
  const { body: { result } } = await list({ campaign_id: '5', ad_set_id: '77' });
  expect(result.scopeIgnored).toEqual({ campaign_id: '5' });
  expect(result.message).toMatch(/of 200 in ad set 77.*campaign_id "5" was NOT applied/);
});

it('the cursor also works inside params and through the old tool name', async () => {
  const rows = creatives(200);
  metaHas(rows);
  const { body: { result } } = await list({ params: { after: rows[197].id } }, 'call_meta_marketing_api');
  expect(result.creatives.map((c: any) => c.id)).toEqual([rows[198].id, rows[199].id]);
});

it('a cursor that is no longer in the list is refused, not answered with the first page', async () => {
  metaHas(creatives(200));
  const res = await list({ after: '999' });
  expect([res.status, res.body.error]).toEqual([400, expect.stringContaining('Start again without after.')]);
  expect(recordUsage).not.toHaveBeenCalled();
});

it.each([
  [{ entity_type: 'CAMPAIGN' }, 'after works only with entity_type AD_CREATIVE and action LIST.'],
  [{ after: { id: '1' } }, 'after must be paging.cursors.after from the previous page'],
])('a cursor the read cannot use is refused before Meta is asked: %j', async (extra, error) => {
  const res = await list({ after: '1', ...extra });
  expect([res.status, res.body.error]).toEqual([400, expect.stringContaining(error)]);
  expect(listAdCreatives).not.toHaveBeenCalled();
});

it('only the read tool advertises the cursor', () => {
  const withAfter = getMetaToolkitManifest().filter((t: any) => t.name.startsWith('meta_ads_') && t.inputSchema.properties.after).map((t: any) => t.name);
  expect(withAfter).toEqual(['meta_ads_read']);
});
