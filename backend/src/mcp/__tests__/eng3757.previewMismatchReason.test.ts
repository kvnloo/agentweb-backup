/**
 * ENG-3757: a confirm that doesn't match its preview leaves a failed-call row that says why, without the token or an
 * argument. Real gateway, catalog guard and preview tokens; the change itself, the logins and the stores are fake.
 */
jest.mock('../../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../../services/journeyMilestones', () => ({ noteProductUse: jest.fn(), zomaMilestone: jest.fn() }));

import { guardedCatalogChange } from '../metaCatalogGuard';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../metaToolkitGateway';
import { previewMismatchReason, signPreviewToken } from '../zomaWriteGuard';

const NOW = Date.parse('2026-12-25T19:51:00Z');
const UPDATE = { product_id: '29549353791388297', name: 'Summer hat' };
const recordFailure = jest.fn();
const recordUsage = jest.fn();
const send = jest.fn();
let now = NOW;
let nameInMeta = 'Hat';

const deps = {
  validateApiKey: jest.fn(), validateOAuthToken: jest.fn(), execute: jest.fn(),
  listAccounts: jest.fn(), recordUsage, recordFailure, recordWrite: async () => true, reportBillableCall: jest.fn(),
  assertPublishAllowed: async () => undefined, unavailableToolMessage: () => null, metaCatalogsEnabledFor: async () => true, assertCatalogWriteReady: async () => undefined,
  now: () => now, rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  runCatalogWriteTool: async (tool: string, userId: string, accountId: string, { confirm, preview_token, ...args }: any) => guardedCatalogChange({
    deps: { secret: () => 's', now: () => now, consumedTokens: new Map(), tokenOutcomes: new Map() } as any,
    userId, accountId, tool, confirm, previewToken: preview_token, fingerprint: { args, before: nameInMeta }, preview: 'PREVIEW',
  }, send),
} as unknown as MetaToolkitGatewayDeps;
const call = async (args: Record<string, unknown>) => {
  const answer: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_k', toolName: 'meta_update_product', args } as any, deps);
  await new Promise((resolve) => setImmediate(resolve));
  return answer;
};

beforeEach(() => {
  jest.clearAllMocks();
  now = NOW;
  nameInMeta = 'Hat';
  (deps.validateApiKey as jest.Mock).mockResolvedValue({ userId: 'u1', keyId: 'k1', scopes: ['tools:read', 'tools:execute'] });
  (deps.listAccounts as jest.Mock).mockResolvedValue([{ platform: 'meta', account_id: '123', config: { account_type: 'ad_account', ad_account_id: '123', access_token: 't', granted_scopes: ['ads_read', 'ads_management', 'catalog_management'] } }]);
  recordFailure.mockResolvedValue(true);
  recordUsage.mockResolvedValue(true);
  send.mockResolvedValue({ success: true, verification: 'CONFIRMED', id: UPDATE.product_id });
});

it.each<[string, (token: string) => Record<string, unknown>, string]>([
  ['no token', () => UPDATE, 'preview_token_missing'],
  ['a cut-off token', (token) => ({ ...UPDATE, preview_token: token.slice(0, -5) }), 'preview_token_invalid'],
  ['an expired token', (token) => { now = NOW + 16 * 60_000; return { ...UPDATE, preview_token: token }; }, 'preview_token_expired'],
  ['other arguments', (token) => ({ ...UPDATE, name: 'Winter hat', preview_token: token }), 'preview_changed'],
  ['a product that changed in Meta', (token) => { nameInMeta = 'Old hat'; return { ...UPDATE, preview_token: token }; }, 'preview_changed'],
])('a confirm with %s records its reason and sends nothing', async (_case, confirmArgs, reason) => {
  const { preview_token } = await call(UPDATE);
  expect(recordFailure).not.toHaveBeenCalled();
  recordUsage.mockClear();
  const answer = await call({ ...confirmArgs(preview_token), confirm: true });
  expect(answer).toMatchObject({ status: 'PREVIEW_MISMATCH', success: false });
  expect(JSON.stringify(answer)).not.toContain(reason);
  expect(recordFailure.mock.calls.map(([row]) => row.errorCode)).toEqual([reason]);
  expect(JSON.stringify(recordFailure.mock.calls)).not.toMatch(/v1\.|hat|29549353791388297/);
  expect(send).not.toHaveBeenCalled();
  expect(recordUsage).not.toHaveBeenCalled();
});

it('a matching confirm is sent and leaves no failed-call row', async () => {
  const { preview_token } = await call(UPDATE);
  expect(await call({ ...UPDATE, confirm: true, preview_token })).toMatchObject({ verification: 'CONFIRMED' });
  expect(recordFailure).not.toHaveBeenCalled();
});

it('a token this guard signs is never called invalid', () => {
  for (let i = 0; i < 50; i += 1) expect(previewMismatchReason(signPreviewToken('s', 'u1', NOW + i, `f${i}`), NOW - 1)).toBe('preview_changed');
});
