/** ENG-3742: a report schedule change or measurement report refuses an argument it doesn't use. STOP with `ad_account_id` stopped every schedule. */
import { runZomaReportScheduleTool } from '../mcp/zomaReportSchedule';
import { buildZomaMeasurementReport } from '../mcp/zomaMeasurementReport';
import { zomaErrorNextStep } from '../mcp/zomaNextStep';

const NOW = Date.parse('2026-12-25T15:00:00Z');
const schedule = (adAccountId: string) => ({
  userId: 'u1', adAccountId, status: 'active', cadence: 'weekly', nextReportAt: '2026-12-30T15:00:00.000Z',
  launchedAt: '2026-12-20T15:00:00.000Z', createdAt: '2026-12-20T15:00:00.000Z', updatedAt: '2026-12-20T15:00:00.000Z',
});
const setup = () => {
  const store = {
    listForUser: jest.fn().mockResolvedValue([schedule('111'), schedule('222')]),
    update: jest.fn().mockResolvedValue(true), setIndustry: jest.fn().mockResolvedValue(true),
  };
  const run = (args: object) => runZomaReportScheduleTool('u1', args, {
    store: store as never, now: () => NOW, env: { ZOMA_MEASUREMENT_REPORTS_ENABLED: 'true' } as NodeJS.ProcessEnv,
  });
  return { store, run };
};

describe('report schedule', () => {
  it.each([
    [{ action: 'STOP', ad_account_id: '111' }, 'STOP does not accept: ad_account_id.'],
    [{ action: 'PAUSE', campaign_id: '5' }, 'PAUSE does not accept: campaign_id.'],
    [{ action: 'UPDATE', cadence: 'monthly', industry: 'saas' }, 'UPDATE does not accept: industry.'],
    [{ action: 'RESUME', cadence: 'monthly' }, 'RESUME does not accept: cadence.'],
    [{ ad_account_id: '111' }, 'GET does not accept: ad_account_id.'],
  ])('%j is refused and changes nothing', async (args, message) => {
    const { store, run } = setup();
    await expect(run(args)).rejects.toThrow(message);
    expect(store.update).not.toHaveBeenCalled();
    expect(store.setIndustry).not.toHaveBeenCalled();
  });

  it.each([
    [{ action: 'STOP', account_id: 'act_111' }, 1],
    [{ action: 'stop' }, 2],
    [{ limit: 10 }, 0],
    [{ action: 'UPDATE', account_id: '111', cadence: 'monthly', industry: '' }, 1],
  ])('%j still works', async (args, changed) => {
    const { store, run } = setup();
    await run(args);
    expect(store.update).toHaveBeenCalledTimes(changed);
  });

  it('the refusal tells the agent to correct the call', () => {
    expect(zomaErrorNextStep('STOP does not accept: ad_account_id.')).toMatch(/^Fix what the error above names, then retry once\./);
  });
});

describe('measurement report', () => {
  const build = (args: object) => {
    const runAdsReport = jest.fn().mockRejectedValue(new Error('asked Meta'));
    const account = { platform: 'meta', account_id: '111', config: { access_token: 'x' } };
    return { runAdsReport, result: buildZomaMeasurementReport('u1', account as never, '111', args, { now: () => NOW, runAdsReport } as never) };
  };

  it.each([
    [{ time_range: { since: '2026-12-01', until: '2026-12-02' } }, 'time_range'],
    [{ campaign_ids: ['5'] }, 'campaign_ids'],
  ])('%j is refused before Meta is asked', async (args, named) => {
    const { runAdsReport, result } = build(args);
    await expect(result).rejects.toThrow(`zoma_measurement_report does not accept: ${named}.`);
    expect(runAdsReport).not.toHaveBeenCalled();
  });

  it('takes every argument it advertises', async () => {
    const { result } = build({ date_preset: '', since: '2026-12-01', until: '2026-12-02', account_id: '111', campaign_ids: [], limit: 5 });
    await expect(result).rejects.toThrow('asked Meta');
  });
});
