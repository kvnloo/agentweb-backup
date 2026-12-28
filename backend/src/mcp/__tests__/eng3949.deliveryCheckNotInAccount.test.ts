/** ENG-3949: youtube_ads_read DIAGNOSE said "could not be verified" about a campaign that isn't in the account, or is removed. */
import { executeYouTubeAdsToolkitRead } from '../youtubeAdsToolkitManifest';

const queries: string[] = [];
/** A fake Google that applies the status filter of the query, as the real one does. */
const diagnose = (campaign: Record<string, unknown> | null, fail?: string) => executeYouTubeAdsToolkitRead(
  'u1', { customer_id: '1', entity_type: 'CAMPAIGN', action: 'DIAGNOSE', campaign_id: '9' }, async () => ({
    query: async (gaql) => {
      queries.push(gaql);
      if (gaql.includes('FROM customer')) return [{ customer: { timeZone: 'UTC', currencyCode: 'USD' } }];
      if (!gaql.includes('FROM campaign ') || gaql.includes('metrics.')) return [];
      if (fail) throw new Error(fail);
      if (!campaign || (campaign.status === 'REMOVED' && gaql.includes("campaign.status != 'REMOVED'"))) return [];
      return [{ campaign: { id: '9', advertisingChannelType: 'DEMAND_GEN', ...campaign }, campaignBudget: { status: 'ENABLED', amountMicros: '10000000' } }];
    },
  }),
);
beforeEach(() => { queries.length = 0; });

it('names a campaign that is not in the account, with no further call to Google', async () => {
  await expect(diagnose(null)).rejects.toThrow('Campaign 9 was not found in this Google Ads account.');
  expect(queries).toHaveLength(2);
});

it('says that a removed campaign is removed', async () => {
  const result: any = await diagnose({ status: 'REMOVED', primaryStatus: 'REMOVED' });
  expect(result).toMatchObject({ success: true, state: 'BLOCKED_BY_CAMPAIGN', ready: false });
  expect(result.blockers[0].reason).toContain('REMOVED');
});

it('a read Google failed is still unverified, with its reason', async () => {
  await expect(diagnose(null, 'Google failed')).resolves.toMatchObject({
    success: false, state: 'UNVERIFIED', error: 'Delivery could not be verified: Google failed.',
  });
});

it('a campaign that is there is judged as before', async () => {
  await expect(diagnose({ status: 'PAUSED' })).resolves.toMatchObject({ success: true, state: 'BLOCKED_BY_CAMPAIGN' });
});
