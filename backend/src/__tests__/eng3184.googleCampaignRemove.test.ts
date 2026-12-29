process.env.ZOMA_REQUIRE_PAYMENT_METHOD = 'true';
/**
 * ENG-3184 — Zoma Google Ads guarded CAMPAIGN REMOVE.
 *  - PREVIEW + token, nothing sent until confirm; the preview says removal is permanent.
 *  - A token for another campaign, another user, or a changed state is refused, nothing sent.
 *  - Read-back decides: REMOVED or gone → CONFIRMED; still ENABLED/PAUSED → MISMATCH;
 *    read failure → UNCONFIRMED. Missing or already-removed campaigns are refused.
 *  - A read-only aw_ key cannot reach it.
 */
jest.mock('../services/agentModeService', () => ({ agentModeService: {} }));
jest.mock('../utils/scheduledPublishConsentGuard', () => ({
  refuseUnauthorizedScheduledPublish: jest.fn().mockResolvedValue(null),
  attachPublishRevalidation: (_: unknown, context: unknown) => context,
}));
jest.mock('../services/evaluationPolicy', () => ({ enforceEvaluationTool: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../emma/impl/adsCrmApis', () => ({
  handleCallGoogleAdsApi: jest.fn().mockResolvedValue({ success: true }),
  handleCallGoogleAdsReportingApi: jest.fn().mockResolvedValue({ success: true, results: [] }),
}));
jest.mock('../services/connectedAccountsDb', () => ({ getAccountsByUserIdIncludingOrgShared: jest.fn() }));

import { assertGoogleToolkitCall, getGoogleToolkitManifest, isGoogleGuardedWrite } from '../mcp/googleToolkitManifest';
import { executeGoogleToolkitWrite, type GoogleToolkitWriteDeps } from '../mcp/googleToolkitWrites';
import { handleMetaToolkitCall, type MetaToolkitGatewayDeps } from '../mcp/metaToolkitGateway';
import { MetaToolkitRefusal } from '../mcp/metaToolkitErrors';
import { resolveSplitAdsToolCall } from '../mcp/zomaSplitAdsTools';

const NOW = Date.parse('2026-11-25T00:00:00Z');
const CID = '1234567890';
const BUDGET = `customers/${CID}/campaignBudgets/55`;
const CAMPAIGN = `customers/${CID}/campaigns/77`;
const OTHER = `customers/${CID}/campaigns/78`;
const remove = { customer_id: CID, entity_type: 'CAMPAIGN', action: 'REMOVE', campaign_resource_name: CAMPAIGN };

function writeDeps(over: Partial<GoogleToolkitWriteDeps> = {}) {
  const state: Record<string, any> = {
    [CAMPAIGN]: { resourceName: CAMPAIGN, name: 'Search', status: 'ENABLED', budget: BUDGET, channelType: 'SEARCH' },
    [OTHER]: { resourceName: OTHER, name: 'Brand', status: 'PAUSED', budget: BUDGET, channelType: 'SEARCH' },
  };
  const deps: GoogleToolkitWriteDeps & { state: Record<string, any> } = {
    state,
    assertReady: jest.fn().mockResolvedValue(undefined),
    read: jest.fn(async (_u: string, _c: string, _kind: string, rn: string) => (state[rn] ? { ...state[rn] } : null)),
    dispatch: jest.fn(async (_u: string, args: any) => {
      // Google keeps removed campaigns, with status REMOVED.
      if (args.entity_type === 'CAMPAIGN' && args.action === 'REMOVE') state[args.campaign_resource_name].status = 'REMOVED';
      return { success: true, message: 'Removed' };
    }),
    spendCeilingPolicy: () => null,
    secret: () => 'test-secret',
    now: () => NOW,
    consumedTokens: new Map(),
    ...over,
  };
  return deps;
}

async function preview(d: GoogleToolkitWriteDeps, args: any = remove, userId = 'u1') {
  const p: any = await executeGoogleToolkitWrite(userId, args, 'USD', d);
  expect(p.status).toBe('PREVIEW');
  return p;
}
const confirm = (d: GoogleToolkitWriteDeps, token: string, args: any = remove, userId = 'u1'): Promise<any> =>
  executeGoogleToolkitWrite(userId, { ...args, confirm: true, preview_token: token }, 'USD', d);

describe('ENG-3184 CAMPAIGN REMOVE', () => {
  it('confirmed removal of the target campaign with a valid token', async () => {
    const d = writeDeps();
    const p = await preview(d);
    expect(d.dispatch).not.toHaveBeenCalled();
    const result = await confirm(d, p.preview_token);
    expect(d.dispatch).toHaveBeenCalledTimes(1);
    expect(d.dispatch).toHaveBeenCalledWith('u1', { customer_id: CID, entity_type: 'CAMPAIGN', action: 'REMOVE', campaign_resource_name: CAMPAIGN });
    expect(result).toMatchObject({ success: true, verification: 'CONFIRMED', id: CAMPAIGN, status: 'REMOVED' });
    expect(d.state[OTHER].status).toBe('PAUSED');
  });

  it('a campaign that reads back as definitively gone is also CONFIRMED', async () => {
    const d = writeDeps();
    (d.dispatch as jest.Mock).mockImplementation(async () => { delete d.state[CAMPAIGN]; return { success: true }; });
    const result = await confirm(d, (await preview(d)).preview_token);
    expect(result).toMatchObject({ success: true, verification: 'CONFIRMED', id: CAMPAIGN });
  });

  it('without a confirmation token nothing is sent: the preview names the campaign and says removal is permanent', async () => {
    const d = writeDeps();
    const p = await preview(d);
    expect(p.preview).toContain('Remove SEARCH campaign "Search" (currently ENABLED)');
    expect(p.preview).toMatch(/permanent/);
    expect(p.preview).toMatch(/cannot enable a removed campaign again/);
    expect(p.preview).toMatch(/history stays in reporting/);
    expect(p.preview).not.toContain('Status: unchanged');

    const noToken: any = await executeGoogleToolkitWrite('u1', { ...remove, confirm: true }, 'USD', d);
    expect(noToken.status).toBe('PREVIEW_MISMATCH');
    expect(d.dispatch).not.toHaveBeenCalled();
    expect(d.state[CAMPAIGN].status).toBe('ENABLED');
  });

  it('a token for another campaign, another user, or a changed state is refused and nothing is sent', async () => {
    const d = writeDeps();
    const otherToken = (await preview(d, { ...remove, campaign_resource_name: OTHER })).preview_token;
    expect((await confirm(d, otherToken)).status).toBe('PREVIEW_MISMATCH');

    const foreignUserToken = (await preview(d, remove, 'u2')).preview_token;
    expect((await confirm(d, foreignUserToken)).status).toBe('PREVIEW_MISMATCH');

    const stale = (await preview(d)).preview_token;
    d.state[CAMPAIGN].status = 'PAUSED'; // state changed after the preview was approved
    expect((await confirm(d, stale)).status).toBe('PREVIEW_MISMATCH');

    expect(d.dispatch).not.toHaveBeenCalled();
  });

  it('a used token cannot remove twice', async () => {
    const d = writeDeps();
    const token = (await preview(d)).preview_token;
    await confirm(d, token);
    d.state[CAMPAIGN].status = 'ENABLED';
    await expect(confirm(d, token)).rejects.toThrow(/already used/);
    expect(d.dispatch).toHaveBeenCalledTimes(1);
  });

  it('read-back still ENABLED is MISMATCH, never success', async () => {
    const d = writeDeps({ dispatch: jest.fn().mockResolvedValue({ success: true }) });
    const result = await confirm(d, (await preview(d)).preview_token);
    expect(result).toMatchObject({ success: false, verification: 'MISMATCH', status: 'ENABLED' });
  });

  it('read-back still PAUSED is MISMATCH, never success', async () => {
    const d = writeDeps({ dispatch: jest.fn().mockResolvedValue({ success: true }) });
    d.state[CAMPAIGN].status = 'PAUSED';
    const result = await confirm(d, (await preview(d)).preview_token);
    expect(result).toMatchObject({ success: false, verification: 'MISMATCH', status: 'PAUSED' });
  });

  it('read-back failure is UNCONFIRMED, never success', async () => {
    let removed = false;
    const d = writeDeps({ dispatch: jest.fn(async () => { removed = true; return { success: true }; }) });
    const realRead = d.read;
    d.read = jest.fn(async (u: string, c: string, kind: any, rn: string) => {
      if (removed) throw new Error('timeout');
      return realRead(u, c, kind, rn);
    });
    const result = await confirm(d, (await preview(d)).preview_token);
    expect(result).toMatchObject({ success: false, verification: 'UNCONFIRMED' });
  });

  it('an already-removed or missing campaign is refused before any token or dispatch', async () => {
    const d = writeDeps();
    d.state[CAMPAIGN].status = 'REMOVED';
    await expect(executeGoogleToolkitWrite('u1', remove, 'USD', d)).rejects.toThrow(/was not found/);
    await expect(executeGoogleToolkitWrite('u1', { ...remove, campaign_resource_name: `customers/${CID}/campaigns/999` }, 'USD', d))
      .rejects.toThrow(/was not found/);
    expect(d.dispatch).not.toHaveBeenCalled();
  });

  describe('YouTube campaigns, which google_ads_write may only pause', () => {
    const withType = (channelType: string | undefined, youtubeRulesOn: boolean) => {
      const d = writeDeps({ youtubeRulesOn: () => youtubeRulesOn });
      d.state[CAMPAIGN].channelType = channelType;
      return d;
    };

    it.each([['DEMAND_GEN', /Demand Gen \(YouTube\) campaign/], ['VIDEO', /classic Video campaign/]])(
      'a %s campaign is refused before any token, and nothing is sent', async (type, reason) => {
        const d = withType(type, true);
        await expect(executeGoogleToolkitWrite('u1', remove, 'USD', d)).rejects.toThrow(reason);
        await expect(executeGoogleToolkitWrite('u1', { ...remove, confirm: true, preview_token: 'x' }, 'USD', d)).rejects.toThrow(/Nothing was sent/);
        expect(d.dispatch).not.toHaveBeenCalled();
      });

    it('a campaign that turned out to be Demand Gen after the preview is not removed on confirm', async () => {
      const d = withType('SEARCH', true);
      const token = (await preview(d)).preview_token;
      d.state[CAMPAIGN].channelType = 'DEMAND_GEN';
      await expect(confirm(d, token)).rejects.toThrow(/Demand Gen/);
      expect(d.dispatch).not.toHaveBeenCalled();
    });

    it('a campaign whose type cannot be read is refused', async () => {
      const d = withType(undefined, true);
      await expect(executeGoogleToolkitWrite('u1', remove, 'USD', d)).rejects.toThrow(/Could not check which kind of campaign/);
      expect(d.dispatch).not.toHaveBeenCalled();
    });

    it('a Search campaign can still be removed', async () => {
      const d = withType('SEARCH', true);
      expect(await confirm(d, (await preview(d)).preview_token)).toMatchObject({ success: true, verification: 'CONFIRMED' });
    });
  });

  it('shape: another customer\'s campaign or extra fields are refused before any read', async () => {
    const d = writeDeps();
    for (const bad of [
      { ...remove, campaign_resource_name: 'customers/999/campaigns/77' },
      { ...remove, campaign_resource_name: undefined },
      { ...remove, status: 'PAUSED' },
    ]) {
      await expect(executeGoogleToolkitWrite('u1', bad, 'USD', d)).rejects.toBeInstanceOf(MetaToolkitRefusal);
    }
    expect(d.read).not.toHaveBeenCalled();
    expect(d.dispatch).not.toHaveBeenCalled();
  });
});

describe('ENG-3184 surface and scope', () => {
  it('CAMPAIGN REMOVE is a guarded write; other REMOVEs stay refused', () => {
    expect(isGoogleGuardedWrite('call_google_ads_api', { entity_type: 'CAMPAIGN', action: 'REMOVE' })).toBe(true);
    expect(() => assertGoogleToolkitCall('call_google_ads_api', { entity_type: 'CAMPAIGN', action: 'REMOVE' })).not.toThrow();
    for (const entity of ['BUDGET', 'AD_GROUP', 'AD']) {
      expect(() => assertGoogleToolkitCall('call_google_ads_api', { entity_type: entity, action: 'REMOVE' })).toThrow(MetaToolkitRefusal);
    }
  });

  // ENG-3193 split the legacy tool after this fix was written: the advertised path is google_ads_remove.
  it('google_ads_remove advertises and accepts CAMPAIGN REMOVE; google_ads_write refuses it', () => {
    const manifest = getGoogleToolkitManifest();
    const removeTool = manifest.find((t: any) => t.name === 'google_ads_remove');
    expect(removeTool.inputSchema.properties.entity_type.enum).toEqual(['CAMPAIGN', 'KEYWORD']);
    expect(removeTool.inputSchema.properties.action.enum).toEqual(['REMOVE']);
    expect(removeTool.inputSchema.properties.campaign_resource_name).toBeDefined();
    expect(removeTool.inputSchema.properties.criterion_resource_name).toBeDefined();
    expect(removeTool.description).toContain('CAMPAIGN REMOVE (campaign_resource_name from CAMPAIGN LIST) permanently removes the campaign');
    expect(resolveSplitAdsToolCall('google_ads_remove', remove)).toBe('call_google_ads_api');
    expect(() => resolveSplitAdsToolCall('google_ads_write', remove)).toThrow(/REMOVE is done with google_ads_remove/);
    expect(() => resolveSplitAdsToolCall('google_ads_read', remove)).toThrow(MetaToolkitRefusal);
  });

  const prev = process.env.ZOMA_GOOGLE_ENABLED;
  beforeEach(() => { process.env.ZOMA_GOOGLE_ENABLED = 'true'; });
  afterAll(() => {
    if (prev === undefined) delete process.env.ZOMA_GOOGLE_ENABLED;
    else process.env.ZOMA_GOOGLE_ENABLED = prev;
  });

  it('a read-only aw_ key cannot run CAMPAIGN REMOVE (403 before accounts, Google or metering)', async () => {
    const deps = {
      validateApiKey: jest.fn().mockResolvedValue({ userId: 'u1', keyId: 'k1', scopes: ['tools:read'] }),
      validateOAuthToken: jest.fn().mockResolvedValue(null),
      listAccounts: jest.fn(),
      execute: jest.fn(),
      recordUsage: jest.fn().mockResolvedValue(true),
      recordWrite: jest.fn().mockResolvedValue(true),
      now: () => NOW,
      rateLimiter: { check: () => ({ allowed: true, remaining: 1, resetInMs: 0 }) },
    } as unknown as MetaToolkitGatewayDeps & Record<string, jest.Mock>;
    await expect(handleMetaToolkitCall({ authorization: 'Bearer aw_x', toolName: 'call_google_ads_api', args: remove }, deps))
      .rejects.toMatchObject({ status: 403, message: expect.stringContaining('tools:execute') });
    expect(deps.listAccounts).not.toHaveBeenCalled();
    expect(deps.recordWrite).not.toHaveBeenCalled();
  });
});
