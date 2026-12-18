/**
 * ENG-3032: the two library tools through the real gateway, the real runner and the real
 * agentModeService.readToolkitMetaAccountGraph. Only the credential lookup and the HTTP client
 * are replaced, so this fails if any step between the route's handler and the Graph GET returns
 * early. (eng3032.adAssetLibrary.test.ts replaces the runner in its gateway cases.)
 */
jest.mock('../services/mcpUsageEventsService', () => ({ recordMcpToolUse: jest.fn(), recordMcpWriteExecuted: jest.fn() }));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));

import axios from 'axios';
import { agentModeService } from '../services/agentModeService';
import { handleMetaToolkitCall, MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { AD_IMAGE_FIELDS, AD_VIDEO_FIELDS } from '../mcp/metaToolkitAssetLibrary';

const NOW = Date.parse('2026-11-15T00:00:00Z');
const ACCOUNT = '3000000000000001';
const acct = { platform: 'meta', account_id: `act_${ACCOUNT}`, config: { account_type: 'ad_account', ad_account_id: `act_${ACCOUNT}`, access_token: 'tok', token_expires_at: NOW + 86_400_000 } };

function makeDeps() {
  const raw = {
    validateApiKey: jest.fn().mockResolvedValue({ userId: 'user-1', keyId: 'k', scopes: ['tools:read'] }),
    validateOAuthToken: jest.fn().mockResolvedValue(null),
    listAccounts: jest.fn().mockResolvedValue([acct]),
    execute: jest.fn(),
    recordUsage: jest.fn().mockResolvedValue(true),
    recordWrite: jest.fn().mockResolvedValue(undefined),
    now: () => NOW,
    rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
  };
  return { raw, deps: raw as unknown as MetaToolkitGatewayDeps };
}

describe('ENG-3032 library tools reach Meta with empty arguments', () => {
  let get: jest.SpyInstance;
  beforeEach(() => {
    jest.spyOn(agentModeService as any, 'getMetaCredentials').mockResolvedValue({ accountId: `act_${ACCOUNT}`, accessToken: 'tok' });
    get = jest.spyOn(axios, 'get');
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['ads_get_ad_images', 'adimages', AD_IMAGE_FIELDS, 'images'],
    ['ads_get_ad_videos', 'advideos', AD_VIDEO_FIELDS, 'videos'],
  ])('%s sends one GET to act_<id>/%s and returns the account and a count', async (name, edge, fields, key) => {
    get.mockResolvedValue({ data: { data: [] } });
    const { raw, deps } = makeDeps();
    const res: any = await handleMetaToolkitCall({ authorization: 'Bearer aw_x', toolName: name, args: {} }, deps);
    const calls = get.mock.calls.filter(([url]) => String(url).includes(`/${edge}`));
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toMatch(new RegExp(`^https://graph\\.facebook\\.com/v[\\d.]+/act_${ACCOUNT}/${edge}$`));
    expect(calls[0][1].params).toMatchObject({ fields, limit: '25', access_token: 'tok' });
    expect(res).toEqual({ account_id: expect.stringContaining(ACCOUNT), [key]: [], count: 0 });
    expect(raw.recordUsage).toHaveBeenCalledTimes(1);
    expect(raw.execute).not.toHaveBeenCalled();
  });
});
