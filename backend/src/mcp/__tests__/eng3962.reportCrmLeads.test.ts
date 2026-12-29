/**
 * ENG-3962: CRM leads that could not be matched to a campaign are named in the report, and a teammate on the same ad
 * account gets the same CRM figures as the user the cron saves the rows under. An outsider gets none.
 */
const users: Record<string, any> = {};
const orgs: Record<string, any> = {};
let rows: any[] = [];
let truncated = false;

jest.mock('../../services/db', () => ({
  userDb: { getUserById: jest.fn(async (id: string) => users[id] ?? null) },
  orgDb: {
    getOrgById: jest.fn(async (id: string) => orgs[id] ?? null),
    getOrgMembers: jest.fn(async (id: string) => Object.values(users).filter((u: any) => u.orgId === id)),
  },
}));
jest.mock('../../services/adsMetricsDb', () => {
  const inRange = (r: any, since: string, until: string) => r.date >= since && r.date <= until;
  return {
    ACCOUNT_DAY_SENTINEL: '__account_day__',
    adsMetricsDb: {
      getSnapshotsByCampaign: jest.fn(async (platform: string, accountId: string, campaignId: string, o: any) => ({
        truncated, rows: rows.filter((r) => r.entityKey === `${platform}#${accountId}#${campaignId}` && inRange(r, o.since, o.until)),
      })),
      getSnapshotsByUserDateRange: jest.fn(async (userId: string, since: string, until: string) => ({
        truncated: false, rows: rows.filter((r) => r.userId === userId && r.rowType === 'campaign' && inRange(r, since, until)),
      })),
      getAccountDaySnapshots: jest.fn(async (userId: string, since: string, until: string) => ({
        truncated: false, rows: rows.filter((r) => r.userId === userId && r.rowType === 'account_day' && inRange(r, since, until)),
      })),
    },
  };
});

import { measurementEmailBody, measurementTextForPeople } from '../zomaMeasurementEmail';
import { buildZomaMeasurementReport, defaultMeasurementReportDeps, renderMeasurementReportHtml, type LeadFigures } from '../zomaMeasurementReport';

const range = { since: '2026-11-28', until: '2026-12-27' };
const campaign = (userId: string, date: string, leadCount: number, accountId = '111') => ({
  entityKey: `meta#${accountId}#c1`, rowType: 'campaign', platform: 'meta', userId, accountId, date, campaignId: 'c1', campaignName: 'Leads', spend: 10, leadCount,
});
const day = (userId: string, date: string, unattributedLeadCount: number, accountId = '111') => ({
  entityKey: `meta#${accountId}#__account_day__`, rowType: 'account_day', platform: 'meta', userId, accountId, date, totalLeadCount: unattributedLeadCount, unattributedLeadCount,
});
const read = async (userId: string) => {
  const l = await defaultMeasurementReportDeps().getLeads(userId, 'act_111', range);
  return l && { byCampaign: [...l.byCampaign], unattributed: l.unattributed };
};

beforeEach(() => {
  for (const k of Object.keys(users)) delete users[k];
  for (const k of Object.keys(orgs)) delete orgs[k];
  Object.assign(users, {
    owner: { userId: 'owner', orgId: 'org1' },
    mate: { userId: 'mate', orgId: 'org1' },
    agency: { userId: 'agency', orgId: 'org2' },
    solo: { userId: 'solo' },
  });
  Object.assign(orgs, { org1: { orgId: 'org1', ownerUserId: 'owner' }, org2: { orgId: 'org2', ownerUserId: 'agency' } });
  truncated = false;
  rows = [
    campaign('owner', '2026-12-01', 4), campaign('owner', '2026-12-02', 0),
    day('owner', '2026-12-01', 6), day('owner', '2026-12-02', 5),
    // Another ad account of the same owner, and a day outside the window: neither is counted.
    campaign('owner', '2026-12-01', 50, '222'), day('owner', '2026-12-01', 60, '222'), day('owner', '2026-10-01', 70),
  ];
});

describe('ENG-3962 whose CRM leads a report shows', () => {
  const figures = { byCampaign: [['c1', 4]], unattributed: 11 };

  it('gives the user the rows are saved under their figures', async () => {
    expect(await read('owner')).toEqual(figures);
  });

  it('gives a teammate in the same organization the same figures', async () => {
    expect(await read('mate')).toEqual(figures);
  });

  it.each(['agency', 'solo'])('gives %s, outside the organization, nothing', async (userId) => {
    expect(await read(userId)).toBeNull();
  });

  it('gives a teammate nothing when the organization has switched CRM sharing off', async () => {
    orgs.org1.shareSettings = { crm: { enabled: false } };
    expect(await read('mate')).toBeNull();
    expect(await read('owner')).toEqual(figures);
  });

  it('keeps an outsider out of days saved under the other organization, and counts their own', async () => {
    rows.push(campaign('agency', '2026-12-03', 2), day('agency', '2026-12-03', 1));
    expect(await read('agency')).toEqual({ byCampaign: [['c1', 2]], unattributed: 1 });
  });

  it('shows nothing when the read was cut short', async () => {
    truncated = true;
    expect(await read('owner')).toBeNull();
  });
});

describe('ENG-3962 leads that could not be matched to a campaign', () => {
  const row = { campaign_id: 'c1', campaign_name: 'Leads', spend: 100, impressions: 1000, clicks: 50, ctr: 5, cpc: 2, conversions: 0, conversion_value: 0, roas: null };
  const build = (leads: LeadFigures | null, spent = true) =>
    buildZomaMeasurementReport('owner', { platform: 'meta', account_id: '111', config: { access_token: 't' } } as any, '111', range, {
      ...defaultMeasurementReportDeps(),
      now: () => Date.parse('2026-12-28T12:00:00Z'),
      fetch: (async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })) as any,
      getLeads: async () => leads,
      runAdsReport: async () => ({
        account_id: '111', currency: 'USD', level: 'campaign', date_range: range, conversion_event: 'lead',
        rows: spent ? [row] : [], totals: { ...row, spend: spent ? 100 : 0 }, summary: '',
      }) as any,
    });
  const everywhere = (r: any) => [r.summary, renderMeasurementReportHtml(r), measurementEmailBody(r), measurementTextForPeople(r)];

  it.each<[string, LeadFigures, boolean]>([
    ['next to 0 matched leads', { byCampaign: new Map([['c1', 0]]), unattributed: 11 }, true],
    ['when no campaign has a CRM row', { byCampaign: new Map(), unattributed: 11 }, true],
    ['when no campaign spent', { byCampaign: new Map(), unattributed: 11 }, false],
  ])('are named in the summary, the page and the email %s', async (_name, leads, spent) => {
    for (const text of everywhere(await build(leads, spent))) expect(text).toContain('11 CRM leads in this period could not be matched to a campaign, so they are not counted in the campaign figures.');
  });

  it('are named in the singular when there is one', async () => {
    for (const text of everywhere(await build({ byCampaign: new Map(), unattributed: 1 }))) expect(text).toContain('1 CRM lead in this period could not be matched to a campaign, so it is not counted in the campaign figures.');
  });

  it.each<[string, LeadFigures | null]>([
    ['there is no CRM data', null],
    ['every lead matched a campaign', { byCampaign: new Map([['c1', 3]]), unattributed: 0 }],
  ])('are not mentioned when %s', async (_name, leads) => {
    for (const text of everywhere(await build(leads))) expect(text).not.toMatch(/could not be matched/);
  });
});
