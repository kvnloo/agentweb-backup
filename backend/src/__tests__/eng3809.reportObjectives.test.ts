/** ENG-3809: awareness and traffic campaigns were judged on conversions, down to "consider pausing it". */
import { measurementFindings, type MeasurementCampaign } from '../mcp/zomaMeasurementReport';

const campaign = (id: string, objective: string | undefined, spend: number, conversions: number): MeasurementCampaign => ({
  campaign_id: id, campaign_name: id, ...(objective ? { objective } : {}), new_delivery: false, spend, impressions: 1, clicks: 1, ctr: null, cpc: null, conversions, roas: null, crm_leads: null, cost_per_lead: null,
});
const findings = (...campaigns: MeasurementCampaign[]) => measurementFindings(campaigns, {
  conversionEvent: 'purchase', newAccount: false, withDestination: new Set(campaigns.map((c) => c.campaign_id)),
}).findings.map((f) => [f.type, f.campaign_id]);

describe('ENG-3809 the measurement report judges only campaigns built for conversions', () => {
  it.each(['OUTCOME_TRAFFIC', 'OUTCOME_AWARENESS', 'BRAND_AWARENESS', 'REACH', 'VIDEO_VIEWS', 'OUTCOME_ENGAGEMENT', 'LINK_CLICKS'])('says nothing about conversions for %s', (objective) => {
    expect(findings(campaign('A', objective, 500, 0))).toEqual([]);
    // One purchase for 500 is not a reason to pause it, and it is not what the sales campaign is measured against.
    expect(findings(campaign('A', objective, 500, 1), campaign('S', 'OUTCOME_SALES', 100, 10))).toEqual([]);
  });

  it.each(['OUTCOME_SALES', 'OUTCOME_LEADS', 'OUTCOME_APP_PROMOTION', 'CONVERSIONS', undefined])('still judges %s', (objective) => {
    expect(findings(campaign('A', objective, 500, 0))).toEqual([['no_conversions', 'A']]);
    expect(findings(campaign('A', objective, 500, 1), campaign('S', 'OUTCOME_SALES', 100, 10))).toEqual([['lowest_cost_per_conversion', 'S'], ['highest_cost_per_conversion', 'A']]);
  });
});
