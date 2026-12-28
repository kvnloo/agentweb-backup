/**
 * ENG-3668: when Meta refuses a read, no backend log line holds the user's access token. An SDK error printed whole shows
 * it in its request URL, also when Meta's message doesn't repeat it. Real route, gateway, handlers and Meta SDK against a
 * local server; only the logins and stores are fake.
 */
import { format, inspect } from 'util';
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import http from 'http';
import axios from 'axios';
import express from 'express';
import request from 'supertest';
import { FacebookAdsApi } from 'facebook-nodejs-business-sdk';
import * as gateway from '../metaToolkitGateway';
import type { MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { executeMetaToolkitCall } from '../metaToolkitManifest';
import { agentModeService } from '../../services/agentModeService';
import * as credentials from '../../services/metaAccountCredentials';
import { metaService } from '../../services/metaService';
import { metaErrorForLog } from '../../utils/metaReadErrorClass';
import router from '../../routes/metaToolkit';

const ACCOUNTS = [{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management'] } }];
const app = express().use(express.json()).use('/api/meta-toolkit', router);
const realCall = gateway.handleMetaToolkitCall;
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const reportBillableCall = jest.fn();
const TOKEN = `EAA${'b'.repeat(40)}`;

let status = 400;
let body: unknown = {};
const meta = http.createServer((_req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });

beforeAll(async () => {
  await new Promise<void>((done) => { meta.listen(0, '127.0.0.1', done); });
});
afterAll(async () => { meta.closeAllConnections(); await new Promise((done) => { meta.close(done); }); });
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
  jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: '123', accessToken: TOKEN });
  jest.spyOn(FacebookAdsApi as any, 'GRAPH', 'get').mockReturnValue(`http://127.0.0.1:${(meta.address() as any).port}`);
});

const call = (tool: string, args: Record<string, unknown> = {}) =>
  request(app).post(`/api/meta-toolkit/tools/${tool}/call`).set('Authorization', 'Bearer aw_k').send({ args });

const refuse = (httpStatus: number, error: Record<string, unknown>) => { status = httpStatus; body = { error }; };

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  for (const level of ['log', 'info', 'warn', 'error'] as const) jest.spyOn(console, level).mockImplementation((...args) => { logged.push(format(...args)); });
});

const list = (entity_type: string): [string, Record<string, unknown>] => ['meta_ads_read', { action: 'LIST', entity_type }];
it.each([
  ['fetching Meta ad campaigns', 'list_meta_ads_campaigns', {}],
  ['fetching Meta ad campaigns', ...list('CAMPAIGN')],
  ['fetching Meta ad sets', ...list('AD_SET')],
  ['fetching Meta ad creatives', ...list('AD_CREATIVE')],
  ['fetching Meta ads', ...list('AD')],
  ['fetching Meta pages', ...list('PAGE')],
  ['managing Meta datasets', ...list('DATASET')],
  ['managing custom audiences', ...list('CUSTOM_AUDIENCE')],
  ['searching ad targeting', 'meta_ads_read', { action: 'SEARCH', entity_type: 'TARGETING', params: { q: 'golf', type: 'adinterest' } }],
] as [string, string, Record<string, unknown>][])('a refusal while %s (%s %j) is logged with Meta\'s message, without the token', async (what, tool, args) => {
  for (const message of [`Malformed access token ${TOKEN}`, '(#100) Bad field']) {
    logged = [];
    refuse(400, { message, code: message.startsWith('(') ? 100 : 190 });
    await call(tool, args);
    const line = logged.find((l) => l.startsWith(`AgentMode: Error ${what}:`));
    expect(line).toContain(message.replace(TOKEN, '[redacted]'));
    expect(logged.join('\n')).not.toContain(TOKEN);
  }
});

// ENG-3676: these lines print only Meta's message, which can repeat the token.
const service = metaService as any;
const agent = agentModeService as any;
const conversion = () => service.sendCapiLeadEvent('5', TOKEN, { eventId: 'e', email: 'a@b.co' });
const storedPixel = () => {
  jest.spyOn(credentials, 'getMetaAccountCredentials').mockResolvedValue({ accountId: '123', accessToken: TOKEN } as any);
  return service.storedPixelStillExists({ connected_accounts: [] }, 'u1', { pixelId: '5', accountId: '123' });
};
it.each([
  ['the check of a swapped creative', 'AgentMode: creative-swap verification', () => agent.verifyCreativeSwap(TOKEN, '7', '8', '123'), 'getAd'],
  ['the check of granted permissions', '[MetaService] classifyAdsRefusalTier', () => service.classifyAdsRefusalTier(TOKEN), 'fetch'],
  ['a conversion Meta refused', '[MetaService] sendCapiLeadEvent failed', conversion, 'fetch'],
  ['a conversion without an answer', '[MetaService] sendCapiLeadEvent threw', conversion, 'throw'],
  ['the check of a stored pixel', '[Meta] Could not reach Meta to verify stored pixel', storedPixel, 'listPixels'],
] as [string, string, () => Promise<unknown>, string][])('%s is logged without the token', async (_what, start, run, from) => {
  const message = `Malformed access token ${TOKEN}`;
  if (from === 'fetch') jest.spyOn(global, 'fetch').mockResolvedValue(new Response(JSON.stringify({ error: { message, code: 190 } }), { status: 400 }));
  else if (from === 'throw') jest.spyOn(global, 'fetch').mockRejectedValue(new Error(message));
  else jest.spyOn(service, from).mockRejectedValue(new Error(message));
  const result = await run();
  expect(logged.find((l) => l.startsWith(start))).toContain('Malformed access token [redacted]');
  expect(logged.join('\n')).not.toContain(TOKEN);
  // The callers of a refused conversion (lead form, CRM, Calendly, signup) log and store its error.
  expect(inspect(result)).not.toContain(TOKEN);
  if (run === conversion) expect(result).toMatchObject({ success: false, error: 'Malformed access token [redacted]' });
});

it('an axios error is logged without the token in its request settings', async () => {
  refuse(400, { message: 'Bad field', code: 100 });
  const { port } = meta.address() as any;
  for (const token of [TOKEN, '123|app-secret']) {
    const error = await axios.get(`http://127.0.0.1:${port}/x`, { params: { access_token: token } }).catch((e) => e);
    expect(inspect(error)).toContain(token);
    const text = metaErrorForLog(error);
    expect([text.includes(token), text.includes(encodeURIComponent(token))]).toEqual([false, false]);
    expect(text).toContain('Request failed with status code 400');
  }
});

it('text without a token is logged as it is', () => {
  expect(metaErrorForLog('Error: Bad field\n    at x (y.ts:1:2)')).toBe('Error: Bad field\n    at x (y.ts:1:2)');
  expect(metaErrorForLog(undefined)).toBe('undefined');
});
