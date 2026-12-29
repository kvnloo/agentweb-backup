/**
 * ENG-3939: Google refuses the standard TARGET_CPA and TARGET_ROAS schemes on Search and Performance Max
 * (OPERATION_NOT_PERMITTED_FOR_CONTEXT, seen with validateOnly on 2026-12-28). There the target belongs to Maximize conversions
 * or Maximize conversion value. This fake Google answers the same way.
 */
import { GoogleAdsService } from '../services/googleAdsService';

const CAMPAIGN = 'customers/1234567890/campaigns/1';

function google(channelType: string) {
  const sent: any[] = [];
  let stored: any = { advertisingChannelType: channelType };
  const s = new GoogleAdsService() as any;
  s.getAccountCredentials = async () => ({ accessToken: 't' });
  const apply = (campaign: any) => {
    if (['SEARCH', 'PERFORMANCE_MAX'].includes(channelType) && (campaign.targetCpa || campaign.targetRoas)) throw new Error('OPERATION_NOT_PERMITTED_FOR_CONTEXT');
    if (channelType === 'DISPLAY' && campaign.maximizeConversions?.targetCpaMicros) throw new Error('OPERATION_NOT_PERMITTED_FOR_CONTEXT');
    const scheme = ['maximizeConversions', 'maximizeConversionValue', 'targetCpa', 'targetRoas', 'targetSpend', 'manualCpc'].find((k) => campaign[k]);
    stored = { ...stored, ...campaign, ...(scheme ? { biddingStrategyType: scheme.replace(/([A-Z])/g, '_$1').toUpperCase() } : {}) };
    sent.push(campaign);
  };
  s.mutate = jest.fn(async (_c: string, _t: string, _r: string, [op]: any[]) => { apply(op.create ?? op.update); return { results: [{ resourceName: CAMPAIGN }] }; });
  s.batchMutate = jest.fn(async (_c: string, _t: string, ops: any[]) => {
    apply(ops.find((o) => o.campaignOperation).campaignOperation.create);
    return { mutateOperationResponses: ops.map(() => ({ campaignResult: { resourceName: CAMPAIGN } })) };
  });
  s.search = jest.fn(async () => [{ campaign: stored }]);
  return { s, sent };
}
const create = (s: any, type: string, bidding: object, extra: object = {}) =>
  s.createCampaign('u', '1234567890', { name: 'C', type, budgetResourceName: 'customers/1234567890/campaignBudgets/1', locationTargetIds: [], ...bidding, ...extra });
const CPA = { biddingStrategy: 'TARGET_CPA', biddingStrategyTarget: 50 };
const ROAS = { biddingStrategy: 'TARGET_ROAS', biddingStrategyTarget: 4 };

describe('ENG-3939 a target CPA or ROAS goes where Google takes it', () => {
  describe.each(['SEARCH', 'PERFORMANCE_MAX'])('%s', (type) => {
    it.each([
      [CPA, 'maximizeConversions', { targetCpaMicros: '50000000' }, 'maximize_conversions.target_cpa_micros'],
      [ROAS, 'maximizeConversionValue', { targetRoas: 4 }, 'maximize_conversion_value.target_roas'],
    ])('%o is accepted on create and on update, with the same target', async (bidding, field, value, mask) => {
      const made = google(type);
      await expect(create(made.s, type, bidding)).resolves.toEqual({ resourceName: CAMPAIGN });
      expect(made.sent).toEqual([expect.objectContaining({ [field]: value })]);

      const changed = google(type);
      await expect(changed.s.updateCampaign('u', '1234567890', CAMPAIGN, bidding)).resolves.toBe(true);
      expect(changed.sent).toEqual([{ resourceName: CAMPAIGN, [field]: value }]);
      expect(changed.s.mutate.mock.calls[0][3][0].updateMask).toBe(mask);
    });
  });

  it('also in the one request that makes a campaign with its locations', async () => {
    const { s, sent } = google('SEARCH');
    await create(s, 'SEARCH', CPA, { locationTargetIds: [2840] });
    expect(sent[0].maximizeConversions).toEqual({ targetCpaMicros: '50000000' });
  });
});

describe('ENG-3939 what stays the same', () => {
  it.each([[CPA, 'targetCpa', { targetCpaMicros: '50000000' }], [ROAS, 'targetRoas', { targetRoas: 4 }]])('Display keeps %o as its own scheme', async (bidding, field, value) => {
    const { s, sent } = google('DISPLAY');
    await create(s, 'DISPLAY', bidding);
    await s.updateCampaign('u', '1234567890', CAMPAIGN, bidding);
    expect(sent.map((c) => c[field])).toEqual([value, value]);
  });

  it('a target strategy without a target is not turned into bidding without one', async () => {
    const { s, sent } = google('SEARCH');
    await expect(s.updateCampaign('u', '1234567890', CAMPAIGN, { biddingStrategy: 'TARGET_CPA' })).rejects.toThrow('OPERATION_NOT_PERMITTED_FOR_CONTEXT');
    expect(sent).toEqual([]);
  });

  it('other changes do not read the campaign type first', async () => {
    const { s } = google('SEARCH');
    await s.updateCampaign('u', '1234567890', CAMPAIGN, { biddingStrategy: 'MAXIMIZE_CONVERSIONS', biddingStrategyTarget: 20 });
    expect(s.search).toHaveBeenCalledTimes(1); // the read-back
  });
});
