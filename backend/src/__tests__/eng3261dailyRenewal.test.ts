/**
 * ENG-3261: a daily-limit refusal says when the account's daily window renews (a rolling 24 hours), so a deferred step comes due then, not at UTC
 * midnight. Both refusals carry it: the first check against the account read by the caller, and the second against the freshly stored state.
 */
const mockUpdateAccountConfig = jest.fn();
jest.mock('../services/connectedAccountsDb', () => ({
  getAccountsWithOwnerIncludingOrgShared: jest.fn(),
  updateAccountConfig: (...args: any[]) => mockUpdateAccountConfig(...args),
}));
jest.mock('../utils/scheduledRunAccountGate', () => ({ unipileIdsForAccount: jest.fn(() => []) }));

import { paceLinkedInWrite } from '../services/agentMode/linkedInDailyVolumeGate';

const HOUR = 60 * 60 * 1000;

describe('a daily-limit refusal carries when the daily window renews (ENG-3261)', () => {
  const now = Date.now();
  const startedFiveHoursAgo = now - 5 * HOUR;
  const account = (count: number) => ({
    ownerUserId: 'user-1', storedAccountId: 'acc-1', connectedAt: '2020-01-01T00:00:00Z', configuredDailyInviteCap: 10,
    dailyVolumeState: { invite: { count, windowStartedAt: startedFiveHoursAgo } },
  });

  const saved = process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX;
  beforeAll(() => { process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = '30'; }); // the daily cap is off under Jest unless set
  afterAll(() => { if (saved === undefined) delete process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX; else process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = saved; });
  beforeEach(() => mockUpdateAccountConfig.mockReset());

  it('the first check (the account as read): renews 19 hours from now', async () => {
    const res: any = await paceLinkedInWrite('send-invite', account(10) as any, 'acc-1');
    expect(res.refusal.gate).toBe('daily_volume');
    expect(res.refusal.retryAfterMs).toBeGreaterThan(19 * HOUR - 60_000);
    expect(res.refusal.retryAfterMs).toBeLessThanOrEqual(19 * HOUR);
    expect(mockUpdateAccountConfig).not.toHaveBeenCalled();
  });

  it('the second check (another writer used the day up meanwhile, seen in the stored state): renews 19 hours from now too', async () => {
    mockUpdateAccountConfig.mockImplementation(async (_u: string, _p: string, _a: string, update: (c: any) => any) => {
      update({ daily_invite_cap: 10, daily_volume: { invite: { count: 10, windowStartedAt: startedFiveHoursAgo } } });
    });
    const res: any = await paceLinkedInWrite('send-invite', account(2) as any, 'acc-1');
    expect(mockUpdateAccountConfig).toHaveBeenCalledTimes(1);
    expect(res.refusal.gate).toBe('daily_volume');
    expect(res.refusal.retryAfterMs).toBeGreaterThan(19 * HOUR - 60_000);
    expect(res.refusal.retryAfterMs).toBeLessThanOrEqual(19 * HOUR);
  });
});
