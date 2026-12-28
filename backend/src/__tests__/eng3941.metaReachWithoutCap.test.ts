/**
 * ENG-3941: our own table refused a REACH ad set without a bid cap, and an IMPRESSIONS one always. Meta accepts both
 * (validate_only on a real ad account, 2026-12-28).
 */
jest.mock('../mcp/client/mcpClientService', () => ({
  McpClientService: jest.fn().mockImplementation(() => ({
    isReady: jest.fn().mockReturnValue(true)
  }))
}));

jest.mock('../services/metaService', () => {
  const actual = jest.requireActual('../services/metaService');
  return {
    ...actual,
    metaService: {
      getCampaign: jest.fn(),
      createAdSet: jest.fn(),
      getAdSet: jest.fn(),
      // ENG-2277: createMetaAdsAdSet reads the ad account's currency to normalise money.
      getAdAccountCurrency: jest.fn().mockResolvedValue('USD'),
      // createMetaAdsAdSet's pre-flight token-freshness check
      // (ensureFreshMetaAdAccountToken) calls this before every ad-set
      // operation; without a mock it throws "not a function" on any
      // fixture whose token looks like it needs a refresh.
      extendAccessToken: jest.fn().mockResolvedValue({
        access_token: 'mock-refreshed-token',
        expires_in: 5184000
      })
    }
  };
});

jest.mock('../services/db', () => ({
  // getUserByIdConsistent: same token-refresh pre-flight
  // (ensureFreshMetaAdAccountToken) that needs metaService.extendAccessToken
  // mocked above also reads the user consistently to persist a refreshed
  // token; without it the refresh warns and no-ops rather than throwing, but
  // an unmocked call still logs a misleading "Failed to refresh token" line.
  userDb: { getUserById: jest.fn(), getUserByIdConsistent: jest.fn(), updateUser: jest.fn() }
}));

jest.mock('../utils/secretsManager', () => ({
  getMetaAccessToken: jest.fn().mockResolvedValue('mock-access-token')
}));

jest.mock('../services/chatbotService', () => ({
  chatbotDb: {
    getMessagesFromMessagesTable: jest.fn().mockResolvedValue([]),
    getChatSession: jest.fn().mockResolvedValue(null),
    updateSessionAskUserQuestion: jest.fn().mockResolvedValue({}),
    createChatSession: jest.fn().mockResolvedValue({ sessionId: 'auto-created-session' }),
  }
}));

import { AgentModeService } from '../services/agentModeService';
import { metaService } from '../services/metaService';
import { userDb } from '../services/db';

const user = {
  id: 'user123',
  connected_accounts: [{ platform: 'meta', account_id: '123456789', config: { account_type: 'ad_account', access_token: 'mock-access-token', ad_account_id: '123456789' } }],
};

async function create(goal: string, campaign: object = {}, adSet: object = { daily_budget: 10 }) {
  (metaService.getCampaign as jest.Mock).mockResolvedValue({ id: 'camp_1', objective: 'OUTCOME_AWARENESS', ...campaign });
  const result = await new AgentModeService().createMetaAdsAdSet('user123', {
    name: 'Awareness', campaign_id: 'camp_1', billing_event: 'IMPRESSIONS', optimization_goal: goal, targeting: { geo_locations: { countries: ['US'] } }, ...adSet,
  });
  return { result, sent: (metaService.createAdSet as jest.Mock).mock.calls[0]?.[2] };
}

beforeEach(() => {
  jest.clearAllMocks();
  (userDb.getUserById as jest.Mock).mockResolvedValue(user);
  (metaService.getAdAccountCurrency as jest.Mock).mockResolvedValue('USD');
  (metaService.createAdSet as jest.Mock).mockResolvedValue({ id: 'as_1', name: 'Awareness' });
  (metaService.getAdSet as jest.Mock).mockResolvedValue({ id: 'as_1' });
});

describe.each(['REACH', 'IMPRESSIONS'])('ENG-3941 a new ad set for %s', (goal) => {
  it('needs no bid cap', async () => {
    const { result, sent } = await create(goal);
    expect(result.success).toBe(true);
    expect(sent).toMatchObject({ optimization_goal: goal, billing_event: 'IMPRESSIONS', bid_strategy: 'LOWEST_COST_WITHOUT_CAP', daily_budget: 1000 });
    expect(sent.bid_amount).toBeUndefined();
  });

  it('works in a campaign with its own budget, which we always create without a cap', async () => {
    const { result, sent } = await create(goal, { daily_budget: '5000', bid_strategy: 'LOWEST_COST_WITHOUT_CAP' }, {});
    expect(result.success).toBe(true);
    expect(sent.optimization_goal).toBe(goal);
    expect(sent.bid_strategy).toBeUndefined();
  });

  it('still takes a bid cap, and still asks for its amount', async () => {
    const { result, sent } = await create(goal, {}, { daily_budget: 10, bid_strategy: 'LOWEST_COST_WITH_BID_CAP', bid_amount: 2 });
    expect(result.success).toBe(true);
    expect(sent).toMatchObject({ bid_strategy: 'LOWEST_COST_WITH_BID_CAP', bid_amount: 200 });
    jest.clearAllMocks();
    const missing = await create(goal, {}, { daily_budget: 10, bid_strategy: 'LOWEST_COST_WITH_BID_CAP' });
    expect(missing.result.success).toBe(false);
    expect(missing.sent).toBeUndefined();
  });
});

it('ENG-3941: a goal that does not fit the campaign, or another billing event, is refused as before', async () => {
  expect((await create('OFFSITE_CONVERSIONS')).result.success).toBe(false);
  expect((await create('IMPRESSIONS', {}, { daily_budget: 10, billing_event: 'LINK_CLICKS' })).result.success).toBe(false);
  expect(metaService.createAdSet).not.toHaveBeenCalled();
});
