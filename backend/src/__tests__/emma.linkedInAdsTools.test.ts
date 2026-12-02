/**
 * Tests for LinkedIn Ads tools registered in emmaToolRegistry.
 *
 * ENG-2103 (F2) update: `call_linkedin_marketing_api`/`call_linkedin_ads_insights_api`
 * are now repointed at `emma/impl/adsApis.ts` directly (no private-method
 * blocker for these two — see that module's/tools.ts's header comments), so
 * this file's mock moved from `agentModeService` to `adsApisImpl`. `tools.ts`
 * uses `import * as adsApisImpl from './impl/adsApis'`, so the mock must be a
 * plain object of `jest.fn()`s, not a Proxy.
 */
jest.mock('../emma/impl/adsApis', () => ({
    callLinkedInMarketingApi: jest.fn(),
    callLinkedInAdsInsightsApi: jest.fn(),
}));

import { emmaToolRegistry } from '../emma/registry';
import * as adsApisImpl from '../emma/impl/adsApis';

// Import tools.ts to ensure tools are registered
import '../emma/tools';

describe('LinkedIn Ads Emma Tools', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe('call_linkedin_marketing_api', () => {
        const toolName = 'call_linkedin_marketing_api';

        it('should be registered in emmaToolRegistry', () => {
            const tool = emmaToolRegistry.getTool(toolName);
            expect(tool).toBeDefined();
            expect(tool?.definition.name).toBe(toolName);
        });

        it('should delegate execution to agentModeService.callLinkedInMarketingApi', async () => {
            const tool = emmaToolRegistry.getTool(toolName);
            if (!tool) throw new Error(`Tool ${toolName} not found`);

            const mockResponse = { success: true, message: 'Campaign created' };
            (adsApisImpl.callLinkedInMarketingApi as jest.Mock).mockResolvedValue(mockResponse);

            const args = {
                entity_type: 'CAMPAIGN',
                action: 'CREATE',
                account_id: 'urn:li:sponsoredAccount:123',
                params: { name: 'Test Campaign' },
            };
            const context = { userId: 'user-123' };

            const result = await tool.execute(args, context);

            expect(adsApisImpl.callLinkedInMarketingApi).toHaveBeenCalledWith(
                'user-123',
                'CAMPAIGN',
                'CREATE',
                'urn:li:sponsoredAccount:123',
                { name: 'Test Campaign' }
            );
            expect(result).toEqual(mockResponse);
        });
    });

    describe('call_linkedin_marketing_api changes written beside params', () => {
        const run = (args: Record<string, unknown>) =>
            emmaToolRegistry.getTool('call_linkedin_marketing_api')!.execute(args, { userId: 'user-123' });

        it('refuses an UPDATE with a change outside params, which would otherwise be dropped', async () => {
            const result: any = await run({
                entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '123',
                dailyBudget: { amount: '25' }, params: { campaign_id: '9', status: 'PAUSED' },
            });
            expect(result).toMatchObject({ success: false, refusedBeforeWrite: true, errorType: 'invalid_update', fields: ['dailyBudget'] });
            expect(result.blocked).toBeUndefined();
            expect(adsApisImpl.callLinkedInMarketingApi).not.toHaveBeenCalled();
        });

        it('lets through an id repeated beside params, and refuses a different one', async () => {
            const update = { entity_type: 'CAMPAIGN', action: 'UPDATE', account_id: '123', params: { campaign_id: '9', status: 'PAUSED' } };
            await run({ ...update, campaign_id: '9' });
            expect(adsApisImpl.callLinkedInMarketingApi).toHaveBeenCalledTimes(1);
            await run({ ...update, campaign_id: '9', params: { campaign_id: 'urn:li:sponsoredCampaign:9', status: 'PAUSED' } });
            expect(adsApisImpl.callLinkedInMarketingApi).toHaveBeenCalledTimes(2);
            const result: any = await run({ ...update, campaign_id: '8' });
            expect(result).toMatchObject({ success: false, fields: ['campaign_id'] });
            expect(adsApisImpl.callLinkedInMarketingApi).toHaveBeenCalledTimes(2);
        });
    });

    describe('call_linkedin_ads_insights_api', () => {
        const toolName = 'call_linkedin_ads_insights_api';

        it('should be registered in emmaToolRegistry', () => {
            const tool = emmaToolRegistry.getTool(toolName);
            expect(tool).toBeDefined();
            expect(tool?.definition.name).toBe(toolName);
        });

        it('should parse arguments and delegate to agentModeService.callLinkedInAdsInsightsApi', async () => {
            const tool = emmaToolRegistry.getTool(toolName);
            if (!tool) throw new Error(`Tool ${toolName} not found`);

            const mockResponse = { success: true, analytics: [] };
            (adsApisImpl.callLinkedInAdsInsightsApi as jest.Mock).mockResolvedValue(mockResponse);

            const args = {
                account_id: 'urn:li:sponsoredAccount:123',
                pivot: 'CAMPAIGN',
                dateRange: { start: { year: 2024, month: 1, day: 1 }, end: { year: 2024, month: 1, day: 31 } },
                timeGranularity: 'DAILY',
                fields: ['impressions', 'clicks'],
                campaigns: ['camp-1', 'camp-2'],
            };
            const context = { userId: 'user-123' };

            const result = await tool.execute(args, context);

            expect(adsApisImpl.callLinkedInAdsInsightsApi).toHaveBeenCalledWith(
                'user-123',
                'urn:li:sponsoredAccount:123',
                {
                    pivot: 'CAMPAIGN',
                    dateRange: { start: { year: 2024, month: 1, day: 1 }, end: { year: 2024, month: 1, day: 31 } },
                    timeGranularity: 'DAILY',
                    fields: ['impressions', 'clicks'],
                    campaigns: ['camp-1', 'camp-2'],
                    creatives: undefined,
                }
            );
            expect(result).toEqual(mockResponse);
        });
    });
});
