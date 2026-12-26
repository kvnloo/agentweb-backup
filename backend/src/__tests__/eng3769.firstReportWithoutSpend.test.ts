/** ENG-3769: a campaign without spend a week after its launch may still start, so its report must not be given up yet. */
import { nextSlot, runZomaMeasurementReports, runZomaReportScheduleTool, type ZomaReportSchedule } from '../mcp/zomaReportSchedule';

const DAY = 24 * 60 * 60 * 1000;
const LAUNCH = Date.parse('2026-12-01T15:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const ON = { ZOMA_MEASUREMENT_REPORTS_ENABLED: 'true' } as NodeJS.ProcessEnv;

/** One schedule, as a launch on LAUNCH stores it, with the store's conditions. */
function setup(over: Partial<ZomaReportSchedule> = {}) {
  const row: ZomaReportSchedule = {
    userId: 'u1', adAccountId: '111', status: 'active', cadence: 'weekly', nextReportAt: iso(LAUNCH + 7 * DAY),
    launchedAt: iso(LAUNCH), createdAt: iso(LAUNCH), updatedAt: iso(LAUNCH), ...over,
  };
  const store = {
    listForUser: async () => [{ ...row }],
    listDue: async (now: string) => (row.status === 'active' && row.nextReportAt <= now ? [{ ...row }] : []),
    claimSlot: async (_u: string, _a: string, due: string, next: string) =>
      row.status === 'active' && row.nextReportAt === due && !!Object.assign(row, { nextReportAt: next }),
    markDormant: async () => row.status === 'active' && !!Object.assign(row, { status: 'dormant' }),
    update: async (_u: string, _a: string, patch: Partial<ZomaReportSchedule>) => !!Object.assign(row, patch),
  };
  const sendEmail = jest.fn(async () => 'sent' as const);
  /** The job, `day` days after the launch; `during` happens while it waits for Meta's spend answer. */
  const runOn = (day: number, spend: number, during: () => Promise<unknown> = async () => undefined) => runZomaMeasurementReports({
    enabled: () => true, enabledFor: () => true, maxPerPass: () => 100, store: () => store,
    getUser: async (userId: string) => ({ userId, email: 'owner@shop.com', isAdmin: false }),
    recentSpend: async () => { await during(); return spend; },
    buildReport: async () => ({ date_range: { since: 'a', until: 'b' }, report_url: 'https://r/x.html', sections: [], text: 'x' }),
    sendEmail, backendUrl: () => 'https://api.example', secret: () => 's', now: () => LAUNCH + day * DAY,
  } as any);
  return { row, store, sendEmail, runOn };
}

jest.mock('../mcp/zomaMeasurementEmail', () => ({ measurementEmailBody: () => '', measurementTextForPeople: () => '' }));

describe('ENG-3769 no spend yet at the first report', () => {
  it('sends nothing, stays on, and sends the report a week later when the campaign has spent', async () => {
    const { row, sendEmail, runOn } = setup();
    expect(await runOn(7, 0)).toEqual({ due: 1, sent: 0, failed: 0, dormant: 0 });
    expect(row).toMatchObject({ status: 'active', nextReportAt: iso(LAUNCH + 14 * DAY) });
    expect(await runOn(7.1, 0)).toMatchObject({ due: 0 });
    expect(sendEmail).not.toHaveBeenCalled();

    expect(await runOn(14, 25)).toMatchObject({ due: 1, sent: 1 });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(['biweekly', 'monthly'] as const)('a %s schedule is also looked at again after a week', async (cadence) => {
    const { row, runOn } = setup({ cadence });
    await runOn(7, 0);
    expect(row).toMatchObject({ status: 'active', cadence, nextReportAt: iso(LAUNCH + 14 * DAY) });
  });

  it('goes dormant when there is still no spend 14 days after the launch', async () => {
    const { row, sendEmail, runOn } = setup();
    await runOn(7, 0);
    expect(await runOn(14, 0)).toMatchObject({ due: 1, sent: 0, dormant: 1 });
    expect(row.status).toBe('dormant');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each([['PAUSE', 'paused'], ['STOP', 'stopped']])('a user who asks to %s while the job runs keeps that choice', async (action, status) => {
    const { row, store, runOn } = setup();
    const due = row.nextReportAt;
    await runOn(7, 0, () => runZomaReportScheduleTool('u1', { action }, { store: store as any, env: ON, now: () => LAUNCH + 7 * DAY }));
    expect(row).toMatchObject({ status, nextReportAt: due });
  });

  it('a first report with spend is sent on day 7, as before', async () => {
    const { row, runOn } = setup();
    expect(await runOn(7, 25)).toMatchObject({ sent: 1, dormant: 0 });
    expect(row.nextReportAt).toBe(nextSlot(iso(LAUNCH + 7 * DAY), 'weekly', LAUNCH + 7 * DAY));
  });
});
