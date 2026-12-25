/**
 * ENG-3752: a feed schedule is sent the way Meta documents it (the hour with its time zone, a day for WEEKLY), and is
 * CONFIRMED only when Meta stored what was sent. Real tool code; Meta's answers are fake.
 */
import { META_CATALOG_FEED_TOOL_DEFINITIONS, runMetaCatalogFeedTool, type MetaCatalogFeedDeps } from '../metaToolkitCatalogFeeds';

const URL = 'https://x.test/feed.csv';
const OLD = { url: 'https://x.test/old.csv', interval: 'DAILY', hour: 3, timezone: 'America/Los_Angeles' };

/** `store` is what Meta keeps of a schedule it accepted. */
function setup(store: (sent: any) => any = (sent) => sent) {
  let feeds: any[] = [{ id: '71', name: 'Daily', schedule: OLD }];
  const readGraph = jest.fn(async (_u: string, _a: string, path: string) => {
    if (path === 'act_111') return { business: { id: '900' } };
    if (path === '900/owned_product_catalogs') return { data: [{ id: '501', name: 'Main' }] };
    if (path === '501/product_feeds') return { data: feeds };
    return { data: [] };
  });
  const writeGraph = jest.fn(async (_u: string, _a: string, _m: string, path: string, params: Record<string, string>) => {
    const next = { name: params.name, ...(params.schedule ? { schedule: store(JSON.parse(params.schedule)) } : {}) };
    if (path === '71') feeds = [{ ...feeds[0], ...(params.schedule ? { schedule: next.schedule } : {}), ...(params.name ? { name: params.name } : {}) }];
    else feeds = [...feeds, { id: '72', ...next }];
    return path === '71' ? { success: true } : { id: '72' };
  });
  const deps = { readGraph, writeGraph, secret: () => 's', now: () => 1_800_000_000_000, consumedTokens: new Map(), tokenOutcomes: new Map(), shadowClassify: jest.fn() } as unknown as MetaCatalogFeedDeps;
  const run = (args: Record<string, unknown>) =>
    runMetaCatalogFeedTool(args.feed_id ? 'meta_product_feed_update' : 'meta_product_feed_create', 'u', '111', { catalog_id: '501', ...args }, deps) as Promise<any>;
  const approve = async (args: Record<string, unknown>) => {
    const { preview, preview_token } = await run(args);
    return { preview, result: await run({ ...args, confirm: true, preview_token }) };
  };
  const sent = () => JSON.parse((writeGraph.mock.calls[0] as any)[4].schedule);
  return { run, approve, sent, writeGraph };
}
const create = (schedule: Record<string, unknown>) => ({ name: 'New', url: URL, ...schedule });

it('sends the time zone with the hour, so Meta does not read it as Los Angeles time', async () => {
  const s = setup();
  const { preview, result } = await s.approve(create({ interval: 'DAILY', hour: 6 }));
  expect(preview).toContain('daily at 6:00 UTC');
  expect(s.sent()).toEqual({ url: URL, interval: 'DAILY', hour: 6, timezone: 'UTC' });
  expect(result).toMatchObject({ success: true, verification: 'CONFIRMED', id: '72' });
});

it('sets up a weekly feed on the given day', async () => {
  const s = setup();
  const { preview, result } = await s.approve(create({ interval: 'WEEKLY', day_of_week: 'MONDAY', hour: 0 }));
  expect(preview).toContain('weekly on MONDAY at 0:00 UTC');
  expect(s.sent()).toEqual({ url: URL, interval: 'WEEKLY', day_of_week: 'MONDAY', hour: 0, timezone: 'UTC' });
  expect(result.verification).toBe('CONFIRMED');
});

it.each([
  ['DAILY without an hour', { interval: 'DAILY' }, /DAILY schedule needs hour/],
  ['WEEKLY without an hour', { interval: 'WEEKLY', day_of_week: 'MONDAY' }, /WEEKLY schedule needs hour/],
  ['WEEKLY without a day', { interval: 'WEEKLY', hour: 6 }, /needs day_of_week: MONDAY/],
  ['an unknown day', { interval: 'WEEKLY', hour: 6, day_of_week: 'Someday' }, /day_of_week must be one of/],
  ['a day on a daily feed', { interval: 'DAILY', hour: 6, day_of_week: 'MONDAY' }, /only to a WEEKLY schedule/],
  ['a day alone', { url: undefined, day_of_week: 'MONDAY' }, /needs both url and interval/],
])('refuses %s before a preview', async (_name, schedule, message) => {
  const s = setup();
  await expect(s.run(create(schedule))).rejects.toThrow(message);
  await expect(s.run({ ...create(schedule), feed_id: '71' })).rejects.toThrow(message);
  expect(s.writeGraph).not.toHaveBeenCalled();
});

it('an hourly feed and a feed without a schedule are sent as before', async () => {
  const hourly = setup();
  expect((await hourly.approve(create({ interval: 'HOURLY' }))).result.verification).toBe('CONFIRMED');
  expect(hourly.sent()).toEqual({ url: URL, interval: 'HOURLY' });
  const plain = setup();
  expect((await plain.approve({ name: 'Files only' })).result.verification).toBe('CONFIRMED');
  expect((plain.writeGraph.mock.calls[0] as any)[4]).toEqual({ name: 'Files only' });
});

it('an update shows the old schedule in its own time zone', async () => {
  const { preview, result } = await setup().approve({ feed_id: '71', url: URL, interval: 'DAILY', hour: 6 });
  expect(preview).toContain('schedule: https://x.test/old.csv daily at 3:00 America/Los_Angeles → https://x.test/feed.csv daily at 6:00 UTC');
  expect(result.verification).toBe('CONFIRMED');
});

describe.each([['a new feed', {}], ['a changed feed', { feed_id: '71' }]])('%s is CONFIRMED only with the schedule that was sent', (_name, target) => {
  const args = { ...create({ interval: 'DAILY', hour: 6 }), ...target };
  it.each([
    ['the hour differs', (v: any) => ({ ...v, hour: 7 }), 'MISMATCH'],
    ['the time zone differs', (v: any) => ({ ...v, timezone: 'America/Los_Angeles' }), 'MISMATCH'],
    ['the interval differs', (v: any) => ({ ...v, interval: 'HOURLY' }), 'MISMATCH'],
    ['the URL differs', (v: any) => ({ ...v, url: 'https://x.test/other.csv' }), 'MISMATCH'],
    ['there is no schedule', () => undefined, 'UNCONFIRMED'],
    ['the hour is missing', ({ hour: _h, ...v }: any) => v, 'UNCONFIRMED'],
    ['Meta words the same schedule differently', (v: any) => ({ ...v, hour: '6', interval: 'daily', timezone: 'Etc/UTC', minute: 0 }), 'CONFIRMED'],
  ])('%s', async (_case, store, verification) => {
    const { result } = await setup(store).approve(args);
    expect(result).toMatchObject({ verification, success: verification === 'CONFIRMED' });
  });
});

it('both feed tools offer the day', () => {
  for (const name of ['meta_product_feed_create', 'meta_product_feed_update']) {
    const tool: any = META_CATALOG_FEED_TOOL_DEFINITIONS.find((d) => d.name === name);
    expect(tool.inputSchema.properties.day_of_week.enum).toHaveLength(7);
  }
});
