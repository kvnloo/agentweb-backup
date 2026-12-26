/**
 * ENG-3564: a report email the user stopped must stay stopped, and a change meant for one ad account must not
 * reach the others. The real store runs against a small in-memory stand-in for DynamoDB's conditional updates.
 */
import {
  DynamoZomaReportScheduleStore,
  enrollReportSchedule,
  runZomaMeasurementReports,
  runZomaReportScheduleTool,
  stopAllReportSchedules,
  type ZomaReportSchedule,
} from '../mcp/zomaReportSchedule';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-23T15:00:00Z');
const iso = (ms: number) => new Date(ms).toISOString();
const ON = { ZOMA_MEASUREMENT_REPORTS_ENABLED: 'true' } as NodeJS.ProcessEnv;

function fakeDb(rows: any[]) {
  const done = (value: unknown) => ({ promise: async () => value });
  const refuse = () => ({ promise: async () => { throw Object.assign(new Error('refused'), { code: 'ConditionalCheckFailedException' }); } });
  const find = (key: any) => rows.find((r) => r.userId === key.userId && r.adAccountId === key.adAccountId);
  return {
    get: (p: any) => done({ Item: find(p.Key) && { ...find(p.Key) } }),
    query: (p: any) => done({ Items: rows.filter((r) => r.userId === p.ExpressionAttributeValues[':u']).map((r) => ({ ...r })) }),
    scan: (p: any) => done({ Items: rows.filter((r) => r.status === 'active' && r.nextReportAt <= p.ExpressionAttributeValues[':now']).map((r) => ({ ...r })) }),
    put: (p: any) => (find(p.Item) ? refuse() : (rows.push({ ...p.Item }), done({}))),
    update: (p: any) => {
      const row = find(p.Key);
      const name = (n: string) => p.ExpressionAttributeNames?.[n] ?? n;
      const holds = p.ConditionExpression.split(' AND ').every((part: string) => {
        const exists = /^attribute_exists\((.+)\)$/.exec(part);
        if (exists) return row?.[name(exists[1])] !== undefined;
        const [left, right] = part.split(' = ');
        return row?.[name(left)] === p.ExpressionAttributeValues[right];
      });
      if (!holds) return refuse();
      for (const set of p.UpdateExpression.replace(/^SET /, '').split(', ')) {
        const [left, right] = set.split(' = ');
        row[name(left)] = p.ExpressionAttributeValues[right];
      }
      return done({});
    },
  } as any;
}

const schedule = (adAccountId: string, over: Partial<ZomaReportSchedule> = {}): ZomaReportSchedule => ({
  userId: 'u1', adAccountId, status: 'active', cadence: 'weekly', nextReportAt: iso(NOW - DAY),
  launchedAt: iso(NOW - 8 * DAY), createdAt: iso(NOW - 8 * DAY), updatedAt: iso(NOW - 8 * DAY), ...over,
});

describe('ENG-3564 the job and a user who stops the report', () => {
  /** Runs the job; `during` happens while it waits for Meta's spend answer. */
  const runJob = async (store: DynamoZomaReportScheduleStore, during: () => Promise<unknown>) => {
    const sendEmail = jest.fn();
    const result = await runZomaMeasurementReports({
      enabled: () => true, enabledFor: () => true, maxPerPass: () => 100, store: () => store,
      getUser: async (userId: string) => ({ userId, email: 'owner@shop.com', isAdmin: false }),
      recentSpend: async () => { await during(); return 0; },
      buildReport: jest.fn(), sendEmail, backendUrl: () => 'https://api.example', secret: () => 's', now: () => NOW,
    } as any);
    expect(sendEmail).not.toHaveBeenCalled();
    return result;
  };
  const tool = (store: DynamoZomaReportScheduleStore, action: string) => runZomaReportScheduleTool('u1', { action }, { store, env: ON, now: () => NOW });

  it.each<[string, string, (store: DynamoZomaReportScheduleStore) => Promise<unknown>]>([
    ['stops it', 'stopped', (store) => tool(store, 'STOP')],
    ['pauses it', 'paused', (store) => tool(store, 'PAUSE')],
    ['clicks unsubscribe', 'stopped', (store) => stopAllReportSchedules('u1', store, () => NOW)],
  ])('a user who %s while the job reads spend keeps that choice, also after the next launch', async (_label, status, choose) => {
    const store = new DynamoZomaReportScheduleStore(fakeDb([schedule('111')]), 'T');
    expect(await runJob(store, () => choose(store))).toMatchObject({ due: 1, dormant: 0 });
    expect((await store.get('u1', '111'))!.status).toBe(status);
    expect(await enrollReportSchedule('u1', '111', { store, env: ON, now: () => NOW })).toMatchObject({ status, enrollment: 'kept_user_choice' });
  });

  it('an active schedule without spend still goes dormant, and the next launch resumes it', async () => {
    const store = new DynamoZomaReportScheduleStore(fakeDb([schedule('111', { launchedAt: iso(NOW - 15 * DAY) })]), 'T');
    expect(await runJob(store, async () => undefined)).toMatchObject({ due: 1, dormant: 1 });
    expect((await store.get('u1', '111'))!.status).toBe('dormant');
    expect(await enrollReportSchedule('u1', '111', { store, env: ON, now: () => NOW })).toMatchObject({ status: 'active', enrollment: 'resumed' });
  });
});

describe('ENG-3564 which schedules a change reaches', () => {
  const stop = async (args: Record<string, unknown>) => {
    const store = new DynamoZomaReportScheduleStore(fakeDb([schedule('111'), schedule('222')]), 'T');
    const error = await runZomaReportScheduleTool('u1', { action: 'STOP', ...args }, { store, env: ON, now: () => NOW }).then(() => null, (e) => e);
    return { error, statuses: (await store.listForUser('u1')).map((s) => s.status) };
  };

  it.each([[''], ['act_'], [' '], ['all']])('account_id %j is refused and changes nothing', async (account_id) => {
    const { error, statuses } = await stop({ account_id });
    expect(error?.message).toMatch(/account_id must be a Meta ad account id/);
    expect(statuses).toEqual(['active', 'active']);
  });

  it.each([['222'], ['act_222']])('account_id %j changes only that schedule', async (account_id) => {
    expect(await stop({ account_id })).toEqual({ error: null, statuses: ['active', 'stopped'] });
  });

  it('no account_id still means every schedule', async () => {
    expect(await stop({})).toEqual({ error: null, statuses: ['stopped', 'stopped'] });
  });
});
