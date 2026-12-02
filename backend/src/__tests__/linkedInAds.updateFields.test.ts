/**
 * A LinkedIn Ads update sends every field it was given, or sends nothing.
 *
 * Production, 2026-12-01: Emma updated an ad set with `dailyBudget: { amount: "25.00" }` plus a new
 * schedule start. Only the start reached LinkedIn, the budget was dropped without a word, and the
 * call reported success, so Emma told the user the budget was $25. Stubbed HTTP only.
 */
const mockAxiosFn = jest.fn();

jest.mock('axios', () => {
  const fn = (...args: any[]) => mockAxiosFn(...args);
  (fn as any).post = jest.fn();
  (fn as any).get = jest.fn();
  (fn as any).put = jest.fn().mockResolvedValue({ data: {} });
  (fn as any).create = jest.fn().mockReturnValue(fn);
  return { __esModule: true, default: fn };
});

jest.mock('../config/integrations', () => ({
  INTEGRATION_CONFIG: {
    linkedinAds: { apiVersion: '202603', tokenUrl: 'https://www.linkedin.com/oauth/v2/accessToken' },
  },
}));

import * as svc from '../services/linkedInAdsService';

const TOKEN = 't';
const ACCT = '123';

const ok = (data: any = {}) => ({ data, headers: {}, status: 200 });
const calls = () => mockAxiosFn.mock.calls.map((c) => c[0]);
const sent = () => calls()[0].data.patch.$set;

/** LinkedIn accepts the update, then reads back exactly what was sent (targeting aside). */
function applyingLinkedIn(prior: Record<string, any> = {}) {
  let stored: Record<string, any> = { ...prior };
  mockAxiosFn.mockImplementation(async (config: any) => {
    if (config.method === 'POST') {
      stored = { ...stored, ...config.data.patch.$set };
      return { data: '', headers: {}, status: 204 };
    }
    return ok(stored);
  });
}

beforeEach(() => {
  mockAxiosFn.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('updateCampaign sends the shapes the tool definition shows', () => {
  const prodArgs = {
    campaign_id: '909895383',
    dailyBudget: { currencyCode: 'USD', amount: '25.00' },
    runSchedule: { start: 1800000000000 },
  };

  it('the 2026-12-01 production call sends the budget, not only the schedule', async () => {
    applyingLinkedIn({ dailyBudget: { amount: '20.00', currencyCode: 'USD' } });
    const result = await svc.updateCampaign(TOKEN, ACCT, '909895383', prodArgs);
    expect(sent()).toEqual({
      dailyBudget: { amount: '25.00', currencyCode: 'USD' },
      runSchedule: { start: 1800000000000 },
    });
    expect(result.success).toBe(true);
  });

  it('the same call is not success when the budget reads back unchanged', async () => {
    mockAxiosFn.mockResolvedValueOnce(ok()).mockResolvedValueOnce(ok({
      dailyBudget: { amount: '20.00', currencyCode: 'USD' }, runSchedule: { start: 1800000000000 },
    }));
    expect(await svc.updateCampaign(TOKEN, ACCT, '909895383', prodArgs))
      .toMatchObject({ success: false, errorType: 'unsupported_field', fields: ['dailyBudget.amount'] });
  });

  it('total budget and bid objects are sent, keeping their currency', async () => {
    applyingLinkedIn();
    await svc.updateCampaign(TOKEN, ACCT, '9', {
      totalBudget: { amount: 500, currencyCode: 'EUR' }, unitCost: { amount: '9.00' },
    });
    expect(sent()).toEqual({
      totalBudget: { amount: '500', currencyCode: 'EUR' }, unitCost: { amount: '9.00', currencyCode: 'USD' },
    });
  });

  it('targeting_include / targeting_exclude are sent in LinkedIn form', async () => {
    applyingLinkedIn();
    const result = await svc.updateCampaign(TOKEN, ACCT, '9', {
      targeting_include: [{ facet_urn: 'urn:li:adTargetingFacet:locations', values: ['urn:li:geo:103644278'] }],
      targeting_exclude: [{ facet_urn: 'urn:li:adTargetingFacet:seniorities', values: ['urn:li:seniority:1'] }],
    });
    expect(sent()).toEqual({
      targetingCriteria: {
        include: { and: [{ or: { 'urn:li:adTargetingFacet:locations': ['urn:li:geo:103644278'] } }] },
        exclude: { or: { 'urn:li:adTargetingFacet:seniorities': ['urn:li:seniority:1'] } },
      },
    });
    expect(result.success).toBe(true);
  });

  it('an empty targeting_exclude is how a caller says there are no exclusions', async () => {
    applyingLinkedIn();
    await svc.updateCampaign(TOKEN, ACCT, '9', {
      targeting_include: [{ facet_urn: 'urn:li:adTargetingFacet:locations', values: ['urn:li:geo:103644278'] }],
      targeting_exclude: [],
    });
    expect(sent()).toEqual({
      targetingCriteria: { include: { and: [{ or: { 'urn:li:adTargetingFacet:locations': ['urn:li:geo:103644278'] } }] } },
    });
  });

  it.each(['targeting_criteria', 'targetingCriteria'])('raw %s is sent exactly as given, so nothing in it can be lost', async (key) => {
    applyingLinkedIn();
    const raw = {
      include: { and: [{ or: [{ titles: ['1'] }, { titles: ['2'] }] }], or: { locations: ['3'] } },
      exclude: { or: [{ seniorities: ['1'] }, { seniorities: ['2'] }] },
    };
    await svc.updateCampaign(TOKEN, ACCT, '9', { [key]: raw });
    expect(sent()).toEqual({ targetingCriteria: raw });
  });

  it('the flat names keep working, and agreeing spellings are one change', async () => {
    applyingLinkedIn();
    await svc.updateCampaign(TOKEN, ACCT, '9', {
      daily_budget_amount: 25, dailyBudget: { amount: '25.00' }, unit_cost_amount: '3', unit_cost_currency: 'EUR',
      total_budget_amount: undefined,
    });
    expect(sent()).toEqual({
      dailyBudget: { amount: '25.00', currencyCode: 'USD' }, unitCost: { amount: '3', currencyCode: 'EUR' },
    });
  });
});

describe('updateCampaign refuses what it cannot send, before calling LinkedIn', () => {
  const refused: Array<[string, Record<string, any>, string]> = [
    ['no change at all', { campaign_id: '9' }, 'No change was given'],
    ['an unknown field beside a good one', { status: 'PAUSED', objectiveType: 'ENGAGEMENT' }, 'objectiveType'],
    ['a campaign group move', { campaign_id: '9', campaign_group_id: '7', status: 'PAUSED' }, 'campaign_group_id'],
    ['a budget object with no amount', { status: 'PAUSED', dailyBudget: { value: '25' } }, 'dailyBudget'],
    ['an unknown key inside a budget', { dailyBudget: { amount: '25', currency: 'EUR' } }, 'currency'],
    ['a currency with no amount', { status: 'PAUSED', daily_budget_currency: 'EUR' }, 'dailyBudget needs an amount'],
    ['a budget that is not an object', { dailyBudget: '25' }, 'dailyBudget must be'],
    ['two different budgets', { dailyBudget: { amount: '25' }, daily_budget_amount: '30' }, 'two different values'],
    ['a schedule end without a start', { status: 'PAUSED', run_schedule_end: 1800000000000 }, 'start'],
    ['two different starts', { runSchedule: { start: 1 }, run_schedule_start: 2 }, 'two different values'],
    ['exclusions without inclusions', { status: 'PAUSED', targeting_exclude: [{ facet_urn: 'f', values: ['v'] }] }, 'targeting_include'],
    ['an empty include list', { targeting_include: [] }, 'targeting_include'],
    ['a clause with no values', { targeting_include: [{ facet_urn: 'f' }] }, 'targeting_include'],
    ['an unknown key inside a clause', { targeting_include: [{ facet_urn: 'f', values: ['v'], operator: 'AND' }] }, 'targeting_include'],
    ['the same facet excluded twice', {
      targeting_include: [{ facet_urn: 'f', values: ['v'] }],
      targeting_exclude: [{ facet_urn: 'g', values: ['1'] }, { facet_urn: 'g', values: ['2'] }],
    }, 'once'],
    ['both targeting shapes', { targeting_include: [{ facet_urn: 'f', values: ['v'] }], targeting_criteria: { include: { and: [] } } }, 'not both'],
    ['raw targeting without include or exclude', { status: 'PAUSED', targetingCriteria: { and: [] } }, 'include'],
    ['new inclusions that do not say what happens to exclusions', { targeting_include: [{ facet_urn: 'f', values: ['v'] }] }, 'targeting_exclude'],
    ['a null budget beside a rename', { name: 'n', totalBudget: null }, 'null cannot remove'],
    ['a null end inside the schedule', { runSchedule: { start: 1, end: null } }, 'runSchedule.end'],
    ['an empty amount', { dailyBudget: { amount: '' } }, 'positive number'],
    ['a zero amount', { daily_budget_amount: 0 }, 'positive number'],
    ['an amount that is not a number', { unitCost: { amount: 'ten' } }, 'positive number'],
    ['a negative amount', { total_budget_amount: -5 }, 'positive number'],
  ];

  it.each(refused)('%s', async (_label, params, mentions) => {
    const result = await svc.updateCampaign(TOKEN, ACCT, '9', params);
    expect(result).toMatchObject({ success: false, errorType: 'invalid_update' });
    expect(result.error).toContain(mentions);
    expect(result.error).toContain('Nothing was sent to LinkedIn');
    expect(mockAxiosFn).not.toHaveBeenCalled();
  });
});

describe('updateCampaignGroup', () => {
  it('sends a total budget object and a new schedule', async () => {
    applyingLinkedIn();
    const result = await svc.updateCampaignGroup(TOKEN, ACCT, '77', {
      campaign_group_id: '77', totalBudget: { amount: '500.00', currencyCode: 'USD' }, runSchedule: { start: 1, end: 2 },
    });
    expect(sent()).toEqual({ totalBudget: { amount: '500.00', currencyCode: 'USD' }, runSchedule: { start: 1, end: 2 } });
    expect(result.success).toBe(true);
  });

  it('an end date alone is still sent alone', async () => {
    applyingLinkedIn();
    await svc.updateCampaignGroup(TOKEN, ACCT, '77', { run_schedule_end: 2 });
    expect(sent()).toEqual({ runSchedule: { end: 2 } });
  });

  it.each([
    ['no change at all', { campaign_group_id: '77' }],
    ['a daily budget, which a campaign group does not have', { status: 'PAUSED', dailyBudget: { amount: '25' } }],
    ['targeting, which a campaign group does not have', { targeting_include: [{ facet_urn: 'f', values: ['v'] }] }],
  ])('refuses %s', async (_label, params) => {
    expect(await svc.updateCampaignGroup(TOKEN, ACCT, '77', params))
      .toMatchObject({ success: false, errorType: 'invalid_update' });
    expect(mockAxiosFn).not.toHaveBeenCalled();
  });
});
