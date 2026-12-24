/**
 * ENG-3590: someone who unsubscribed from the measurement report must not get it again because a campaign goes
 * live in an ad account that has no schedule yet.
 */
import {
  enrollReportSchedule,
  runZomaMeasurementReports,
  runZomaReportScheduleTool,
  scheduleNoticeText,
  stopAllReportSchedules,
  type ReportScheduleStatus,
  type ZomaReportSchedule,
  type ZomaReportScheduleStore,
} from '../mcp/zomaReportSchedule';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-23T15:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const ON = { ZOMA_MEASUREMENT_REPORTS_ENABLED: 'true' } as NodeJS.ProcessEnv;

function memoryStore(statuses: Record<string, ReportScheduleStatus>) {
  const rows = new Map<string, ZomaReportSchedule>(Object.entries(statuses).map(([adAccountId, status]) => [adAccountId, {
    userId: 'u1', adAccountId, status, cadence: 'weekly', nextReportAt: iso(NOW + DAY), launchedAt: iso(NOW), createdAt: iso(NOW), updatedAt: iso(NOW),
  }]));
  const store = {
    get: async (_u: string, id: string) => rows.get(id) ?? null,
    listForUser: async () => [...rows.values()],
    listDue: async (now: string) => [...rows.values()].filter((r) => r.status === 'active' && r.nextReportAt <= now),
    create: async (r: ZomaReportSchedule) => !rows.has(r.adAccountId) && !!rows.set(r.adAccountId, { ...r }),
    resumeDormant: async (_u: string, id: string, launchedAt: string, nextReportAt: string) => {
      const row = rows.get(id);
      return row?.status === 'dormant' && !!Object.assign(row, { status: 'active', launchedAt, nextReportAt });
    },
    update: async (_u: string, id: string, patch: Partial<ZomaReportSchedule>) => rows.has(id) && !!Object.assign(rows.get(id)!, patch),
  } as unknown as ZomaReportScheduleStore;
  return { store, statusOf: (id: string) => rows.get(id)?.status };
}

const launch = (store: ZomaReportScheduleStore, id: string) => enrollReportSchedule('u1', id, { store, env: ON, now: () => NOW });
const tool = (store: ZomaReportScheduleStore, args: Record<string, unknown>) => runZomaReportScheduleTool('u1', args, { store, env: ON, now: () => NOW });

/** Runs the hourly job 60 days later, when any active schedule is long due. */
async function emailsLater(store: ZomaReportScheduleStore) {
  const recentSpend = jest.fn().mockRejectedValue(new Error('stop here: this schedule would have been emailed'));
  const result = await runZomaMeasurementReports({
    enabled: () => true, enabledFor: () => true, maxPerPass: () => 100, store: () => store,
    getUser: async (userId: string) => ({ userId, email: 'owner@shop.com', isAdmin: false }),
    recentSpend, buildReport: jest.fn(), sendEmail: jest.fn(), backendUrl: () => 'https://api.example', secret: () => 's', now: () => NOW + 60 * DAY,
  } as any);
  return result.due;
}

describe('ENG-3590 a launch in a new ad account after the user stopped the reports', () => {
  it.each<[string, (store: ZomaReportScheduleStore) => Promise<unknown>]>([
    ['clicked unsubscribe', (store) => stopAllReportSchedules('u1', store, () => NOW)],
    ['asked their agent to STOP', (store) => tool(store, { action: 'STOP' })],
  ])('a user who %s gets no emails for it, and the launch answer says so', async (_label, stop) => {
    const { store, statusOf } = memoryStore({ 111: 'active', 222: 'dormant' });
    await stop(store);
    const notice = await launch(store, '333');
    expect(notice).toMatchObject({ status: 'stopped', enrollment: 'kept_user_choice' });
    expect(scheduleNoticeText(notice!)).toMatch(/stopped by the user's choice, so no report was scheduled/);
    expect(statusOf('333')).toBe('stopped');
    expect(await emailsLater(store)).toBe(0);
  });

  it('RESUME turns the new schedule on', async () => {
    const { store, statusOf } = memoryStore({ 111: 'stopped' });
    await launch(store, '333');
    await tool(store, { action: 'RESUME', account_id: '333' });
    expect([statusOf('111'), statusOf('333')]).toEqual(['stopped', 'active']);
    expect(await emailsLater(store)).toBe(1);
  });

  it.each<[string, Record<string, ReportScheduleStatus>]>([
    ['has no schedule yet', {}],
    ['still gets the report for another account', { 111: 'stopped', 222: 'active' }],
    ['has another schedule that is only dormant', { 111: 'dormant' }],
    ['only paused another one', { 111: 'paused' }],
  ])('a user who %s still gets a new active schedule', async (_label, statuses) => {
    const { store, statusOf } = memoryStore(statuses);
    expect(await launch(store, '333')).toMatchObject({ status: 'active', enrollment: 'created' });
    expect(statusOf('333')).toBe('active');
  });
});
