/** ENG-3625: a frozen account gets neither Zoma report email. The real jobs with their real account read; only storage, Meta and mail are fake. */
const mockUser: Record<string, any> = {};
jest.mock('../services/db', () => ({ userDb: { getUserByIdConsistent: async () => ({ ...mockUser }) } }));

import { defaultMeasurementRunnerDeps, runZomaMeasurementReports, type ZomaReportScheduleStore } from '../mcp/zomaReportSchedule';
import { defaultZomaWeeklyReportDeps, runZomaWeeklyReports } from '../mcp/zomaWeeklyReport';

const NOW = Date.parse('2026-12-21T16:00:00Z'); // a Monday
const sendEmail = jest.fn(async () => 'sent' as const);
const common = { sendEmail, backendUrl: () => 'https://api.example', secret: () => 's', now: () => NOW };

beforeEach(() => {
  jest.clearAllMocks();
  Object.assign(mockUser, { userId: 'u1', email: 'owner@shop.com', isAdmin: false, isActive: true });
});

describe('the measurement report', () => {
  const store = {
    listDue: jest.fn(async () => [{ userId: 'u1', adAccountId: '1', status: 'active', cadence: 'weekly', nextReportAt: '2026-12-21T10:00:00.000Z' }]),
    claimSlot: jest.fn(async () => true), update: jest.fn(async () => true), markDormant: jest.fn(async () => true),
  };
  const recentSpend = jest.fn(async () => 10);
  const run = () => runZomaMeasurementReports({
    ...defaultMeasurementRunnerDeps, ...common, enabled: () => true, enabledFor: () => true, recentSpend,
    store: () => store as unknown as ZomaReportScheduleStore,
    buildReport: async () => ({ summary: 's', date_range: { since: 'a', until: 'b' }, report_url: 'https://r' }) as any,
  });

  it('is not built or sent while the account is frozen, and goes out after an unfreeze', async () => {
    mockUser.isActive = false;
    expect(await run()).toEqual({ due: 1, sent: 0, failed: 0, dormant: 0 });
    for (const untouched of [recentSpend, sendEmail, store.claimSlot, store.update, store.markDormant]) expect(untouched).not.toHaveBeenCalled();
    mockUser.isActive = true;
    expect(await run()).toMatchObject({ sent: 1 });
  });

  it('still goes to an account without the field', async () => {
    delete mockUser.isActive;
    expect(await run()).toMatchObject({ sent: 1 });
  });
});

describe('the weekly email', () => {
  const claim = jest.fn(async () => true);
  const run = () => runZomaWeeklyReports({
    ...defaultZomaWeeklyReportDeps, ...common, claim,
    config: () => ({ ...defaultZomaWeeklyReportDeps.config(), enabled: true, weekday: 1, hour: 15, maxPerPass: 10, onlyUserIds: undefined }) as any,
    listUsers: async () => [{ userId: 'u1', email: 'owner@shop.com' }] as any,
    hasClaimed: async () => false,
    hasMeasurementSchedule: async () => false,
    getUsageByUser: async () => new Map([['u1', { toolCalls: 3, writes: { total: 0, confirmed: 0, mismatch: 0, unconfirmed: 0 }, recentWrites: [], byDay: [], topTools: [] } as any]]),
    getAdsWeeks: async () => [],
  });

  it('is not sent or claimed while the account is frozen, and goes out after an unfreeze', async () => {
    mockUser.isActive = false;
    expect(await run()).toEqual({ checked: 1, sent: 0, failed: 0 });
    expect(claim).not.toHaveBeenCalled();
    mockUser.isActive = true;
    expect(await run()).toMatchObject({ sent: 1 });
  });
});
