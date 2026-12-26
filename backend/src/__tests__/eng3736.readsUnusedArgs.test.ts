/** ENG-3736: an argument a Meta account read doesn't take is refused by name. It was ignored, so the answer covered the whole account or catalog. */
jest.mock('../config/jwt', () => ({ getJwtSecret: () => 'test-secret' }));
jest.mock('../services/agentApiKeyService', () => ({ agentApiKeyService: { validateKey: jest.fn() } }));
jest.mock('../mcp/oauth/oauthService', () => ({ mcpOAuthService: { validateAccessToken: jest.fn() } }));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn(), recordMcpToolFailed: jest.fn() }));
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));

import { handleMetaToolkitCall } from '../mcp/metaToolkitGateway';
import { assertMetaAccountReadArgs } from '../mcp/metaToolkitReadArgs';
import { META_CATALOG_TOOL_DEFINITIONS } from '../mcp/metaToolkitCatalogs';
import { META_HEALTH_TOOL_DEFINITIONS } from '../mcp/metaToolkitHealth';
import { META_PAGES_TOOL_DEFINITIONS } from '../mcp/metaToolkitPages';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';

const account = {
  platform: 'meta', account_id: '123',
  config: { account_type: 'ad_account', ad_account_id: '123', access_token: 'x', granted_scopes: ['ads_management', 'ads_read', 'catalog_management'] },
};
const run = async (toolName: string, args: Record<string, unknown>) => {
  const tool = jest.fn().mockResolvedValue({ success: true });
  const listAccounts = jest.fn().mockResolvedValue([account]);
  const recordUsage = jest.fn().mockResolvedValue(undefined);
  const error = await handleMetaToolkitCall({ authorization: 'Bearer aw_fixture', toolName, args }, {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', scopes: ['tools:read'] }),
    validateOAuthToken: jest.fn(), execute: jest.fn(), recordWrite: jest.fn(), listAccounts, recordUsage,
    now: () => Date.parse('2026-12-25T00:00:00Z'),
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    runHealthTool: tool, runCatalogTool: tool, runPagesTool: tool,
  } as any).then(() => null, (e: Error) => e.message);
  return { error, ran: tool.mock.calls.length, lookups: listAccounts.mock.calls.length, metered: recordUsage.mock.calls.length };
};

describe('ENG-3736 through the gateway', () => {
  it.each([
    ['meta_learning_phase', { campaign_ids: ['5'] }, 'campaign_ids'],
    ['meta_account_health', { campaign_id: '5' }, 'campaign_id'],
    ['ads_get_ig_media', { ig_account_id: '7', since: '2026-12-01' }, 'since'],
    ['ads_get_user_pages', { page_id: '9' }, 'page_id'],
  ])('%s refuses %j before an account is looked up, and records no use', async (tool, args, named) => {
    expect(await run(tool, args)).toEqual({ error: `${tool} does not accept: ${named}.`, ran: 0, lookups: 0, metered: 0 });
  });

  it.each([
    ['meta_learning_phase', { account_id: '123', campaign_id: '5', include_inactive: true, limit: 10 }],
    ['ads_get_ig_media', { ig_account_id: '7', limit: 5, since: '' }],
  ])('%s still runs with %j', async (tool, args) => {
    expect(await run(tool, args)).toMatchObject({ error: null, ran: 1, metered: 1 });
  });
});

describe('ENG-3736 every account read', () => {
  const definitions = [...META_HEALTH_TOOL_DEFINITIONS, ...META_CATALOG_TOOL_DEFINITIONS, ...META_PAGES_TOOL_DEFINITIONS];

  it.each(definitions.map((d) => [d.name, d] as const))('%s takes what it advertises and refuses the rest', (name, d) => {
    const advertised = Object.fromEntries(Object.keys(d.inputSchema.properties).map((key) => [key, 'x']));
    expect(() => assertMetaAccountReadArgs(name, { ...advertised, limit: 5, other: null })).not.toThrow();
    expect(() => assertMetaAccountReadArgs(name, { ...advertised, product_set_id: '5' })).toThrow(`${name} does not accept: product_set_id.`);
  });

  it('tells the agent to correct the call', () => {
    expect(zomaErrorNextStep('meta_list_products does not accept: product_set_id.')).toMatch(/^Fix what the error above names, then retry once\./);
  });
});
