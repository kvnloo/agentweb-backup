import { zomaConnectionId } from '../zomaConnectionId';
import { zomaListedToolNames } from '../../mcp/zomaListedTools';
import { usageDayDue, reportZomaDailyUsage, DAILY_CALLS_CAP_PER_KEY, MAX_KEYS_PER_ACCOUNT, MAX_KEYS_PER_DAY } from '../zomaDailyUsage';

const keyId = 'a55f4b5b-af64-4d3d-a7c6-4f45dfb90123';
const accountId = 'internal-account';
const now = new Date('2026-01-01T00:05:00Z');
const row = { ts: '2025-12-31T00:00:00.000Z', eventType: 'mcp_tool_used', subjectId: accountId,
  dimensions: { product: 'zoma', authMethod: 'api_key', apiKeyId: keyId } };

test('a day is due from 00:05 UTC until 06:05 UTC, for the day before, across a year boundary', () => {
  expect(usageDayDue(new Date('2025-12-31T23:59:59Z'))).toBeNull();
  expect(usageDayDue(new Date('2026-01-01T00:04:59Z'))).toBeNull();
  expect(usageDayDue(now)).toEqual({ day: '2025-12-31' });
  expect(usageDayDue(new Date('2026-01-01T06:04:59Z'))).toEqual({ day: '2025-12-31' }); // a deploy or failed read at 00:05 is retried
  expect(usageDayDue(new Date('2026-01-01T06:05:00Z'))).toBeNull();
  expect(usageDayDue(new Date('2026-03-01T00:30:00Z'))).toEqual({ day: '2026-02-28' });
});

test('sends one whole previous-day count per verified database key', async () => {
  const usage = jest.fn().mockResolvedValue(undefined);
  const owner = jest.fn().mockResolvedValue(accountId);
  const rows = jest.fn().mockResolvedValue([
    row, { ...row, ts: '2025-12-31T23:59:59.999Z' },
    { ...row, ts: '2026-01-01T00:00:00.000Z' },
    { ...row, subjectId: 'wrong-owner' }, { ...row, eventType: 'mcp_write_executed' },
    ...['unknown', 'internal_token'].map(authMethod => ({ ...row, dimensions: { ...row.dimensions, authMethod } })),
    ...['sk_x', 'rk_x', 'PK-x', 'mySecret', 'myToken', 'Bearer-thing', 'x'.repeat(65), 'missing-key'].map(apiKeyId => ({ ...row, dimensions: { ...row.dimensions, apiKeyId } })),
    { ...row, dimensions: { ...row.dimensions, product: 'emma_mcp' } },
  ]);
  owner.mockImplementation(async id => id === keyId ? accountId : undefined);
  await reportZomaDailyUsage(now, { usage }, { rows, owner });
  expect(rows).toHaveBeenCalledWith('2025-12-31T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  expect(owner.mock.calls).toEqual([[keyId], ['missing-key']]);
  expect(usage.mock.calls).toEqual([[{ accountId, keyId, day: '2025-12-31', calls: 2, units: 2 }]]);
});

test('does not send guesses on a database failure, and a subsequent run can read a fresh total', async () => {
  const usage = jest.fn();
  const owner = jest.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(accountId);
  const source = { rows: jest.fn().mockResolvedValue([row]), owner };
  await expect(reportZomaDailyUsage(now, { usage }, source)).rejects.toThrow('unavailable');
  expect(usage).not.toHaveBeenCalled();
  await reportZomaDailyUsage(now, { usage }, source);
  expect(usage).toHaveBeenCalledTimes(1);
});

test('no sink or no used keys produces no events', async () => {
  const usage = jest.fn();
  const source = { rows: jest.fn().mockResolvedValue([]), owner: jest.fn() };
  await reportZomaDailyUsage(now, {}, source);
  expect(source.rows).not.toHaveBeenCalled();
  await reportZomaDailyUsage(now, { usage }, source);
  expect(usage).not.toHaveBeenCalled();
  expect(source.owner).not.toHaveBeenCalled();
});

test('replaying a day sends the same whole total, not a delta', async () => {
  const usage = jest.fn();
  const data = { rows: jest.fn().mockResolvedValue([row, row]), owner: jest.fn().mockResolvedValue(accountId) };
  await reportZomaDailyUsage(now, { usage }, data);
  await reportZomaDailyUsage(now, { usage }, data);
  const expected = { accountId, keyId, day: '2025-12-31', calls: 2, units: 2 };
  expect(usage.mock.calls).toEqual([[expected], [expected]]);
});

test('a throwing sink does not block the next used key or log identifiers', async () => {
  const secondId = 'a55f4b5b-af64-4d3d-a7c6-4f45dfb90124';
  const usage = jest.fn().mockRejectedValueOnce(new Error(keyId));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await reportZomaDailyUsage(now, { usage }, {
      rows: jest.fn().mockResolvedValue([row, { ...row, dimensions: { ...row.dimensions, apiKeyId: secondId } }]),
      owner: jest.fn().mockResolvedValue(accountId),
    });
    expect(usage).toHaveBeenNthCalledWith(2, { accountId, keyId: secondId, day: '2025-12-31', calls: 1, units: 1 });
    expect(warn.mock.calls).toEqual([['[zoma-daily-usage] sink failed:', 'Error']]);
  } finally {
    warn.mockRestore();
  }
});

test('a key that only called tools that need no ad account is not reported; once it did real work, its totals are whole-day totals', async () => {
  const usage = jest.fn();
  const withTool = (toolName: string) => ({ ...row, dimensions: { ...row.dimensions, toolName } });
  const idle = [withTool('ads_get_errors'), withTool('ads_get_help_article'), withTool('zoma_status'), withTool('zoma_usage')];
  const owner = jest.fn().mockResolvedValue(accountId);
  await reportZomaDailyUsage(now, { usage }, { rows: jest.fn().mockResolvedValue(idle), owner });
  expect(usage).not.toHaveBeenCalled();
  await reportZomaDailyUsage(now, { usage }, { rows: jest.fn().mockResolvedValue([...idle, withTool('meta_ads_read')]), owner });
  expect(usage.mock.calls).toEqual([[{ accountId, keyId, day: '2025-12-31', calls: 5, units: 5 }]]);
});

test('every OAuth and device connection is reported under the id its connection event has; failed calls count as calls, not units', async () => {
  const usage = jest.fn();
  const owner = jest.fn();
  const via = (subjectId: string, authMethod: string, clientId?: string, eventType = 'mcp_tool_used') =>
    ({ ...row, subjectId, eventType, dimensions: { product: 'zoma', authMethod, toolName: 'meta_ads_read', ...(clientId ? { clientId } : {}) } });
  await reportZomaDailyUsage(now, { usage }, { owner, rows: jest.fn().mockResolvedValue([
    via('u1', 'oauth', 'client-a'), via('u1', 'oauth', 'client-a'), via('u1', 'oauth', 'client-a', 'mcp_tool_failed'),
    via('u1', 'oauth', 'client-b'), via('u2', 'oauth', 'client-a'), // the same client with another account is another connection
    via('u3', 'zoma_token'), via('u4', 'oauth'), // no client id: cannot be named
  ]) });
  const day = '2025-12-31';
  expect(owner).not.toHaveBeenCalled();
  expect(usage.mock.calls.map(([u]) => u)).toEqual(expect.arrayContaining([
    { accountId: 'u1', keyId: zomaConnectionId({ userId: 'u1', clientId: 'client-a' }), day, calls: 3, units: 2 },
    { accountId: 'u1', keyId: zomaConnectionId({ userId: 'u1', clientId: 'client-b' }), day, calls: 1, units: 1 },
    { accountId: 'u2', keyId: zomaConnectionId({ userId: 'u2', clientId: 'client-a' }), day, calls: 1, units: 1 },
    { accountId: 'u3', keyId: zomaConnectionId({ userId: 'u3' }), day, calls: 1, units: 1 },
  ]));
  expect(usage).toHaveBeenCalledTimes(4);
});

test('each tool goes out once with the day\'s calls and failures over every account, and a made-up name counts as other', async () => {
  const toolUsage = jest.fn();
  const call = (toolName: string, eventType = 'mcp_tool_used') => ({ ...row, eventType, dimensions: { product: 'zoma', authMethod: 'oauth', clientId: 'c', toolName } });
  const queued = await reportZomaDailyUsage(now, { usage: jest.fn(), toolUsage }, {
    owner: jest.fn(), listedTools: async () => new Set(['meta_ads_read', 'zoma_status']),
    rows: jest.fn().mockResolvedValue([
      call('meta_ads_read'), call('meta_ads_read'), call('meta_ads_read', 'mcp_tool_failed'), call('zoma_status'),
      call('drop table', 'mcp_tool_refused'), call('someone@example.com', 'mcp_tool_failed'),
      { ...call('meta_ads_read'), dimensions: { ...call('meta_ads_read').dimensions, product: 'emma_mcp' } },
    ]),
  });
  const day = '2025-12-31';
  expect(toolUsage.mock.calls.map(([t]) => t)).toEqual([
    { tool: 'meta_ads_read', day, calls: 3, failed: 1 }, { tool: 'other', day, calls: 2, failed: 2 }, { tool: 'zoma_status', day, calls: 1, failed: 0 },
  ]);
  expect(queued).toBe(4);
});

test('the listed names cover each platform and Zoma\'s own tools', () => {
  expect([...zomaListedToolNames()]).toEqual(expect.arrayContaining(['zoma_status', 'zoma_prepare_upload', 'meta_ads_write', 'google_ads_write', 'x_ads_write', 'linkedin_ads_write', 'youtube_ads_write']));
});

test('a connection id is stable, differs per account and client, and passes the service\'s id rules', () => {
  const id = zomaConnectionId({ userId: 'u1', clientId: 'c1' });
  expect(id).toBe(zomaConnectionId({ userId: 'u1', clientId: 'c1' }));
  expect(new Set([id, zomaConnectionId({ userId: 'u2', clientId: 'c1' }), zomaConnectionId({ userId: 'u1', clientId: 'c2' }), zomaConnectionId({ userId: 'u1' })]).size).toBe(4);
  expect(id).toMatch(/^conn_[0-9a-f]{40}$/);
});

test('one key can make the reported day count at most the cap', async () => {
  const usage = jest.fn();
  const many = Array.from({ length: DAILY_CALLS_CAP_PER_KEY + 500 }, () => row);
  await reportZomaDailyUsage(now, { usage }, { rows: jest.fn().mockResolvedValue(many), owner: jest.fn().mockResolvedValue(accountId) });
  expect(usage).toHaveBeenCalledWith({ accountId, keyId, day: '2025-12-31', calls: DAILY_CALLS_CAP_PER_KEY, units: DAILY_CALLS_CAP_PER_KEY });
});

test('reporting only queues the rows and says how many, so the caller can send again without queueing twice', async () => {
  const usage = jest.fn();
  const data = { rows: jest.fn().mockResolvedValue([row]), owner: jest.fn().mockResolvedValue(accountId) };
  expect(await reportZomaDailyUsage(now, { usage }, data)).toBe(1);
  expect(await reportZomaDailyUsage(now, { usage }, { rows: jest.fn().mockResolvedValue([]), owner: jest.fn() })).toBe(0);
  expect(await reportZomaDailyUsage(now, {}, data)).toBe(0);
});

test('the rows of a day are bounded by design: a few keys per account, and never more than the day cap, most used first', async () => {
  const usage = jest.fn();
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const keyN = (n: number) => `a55f4b5b-af64-4d3d-a7c6-${String(n).padStart(12, '0')}`;
    // one account with 8 keys (key n called n+1 times), and 1,200 other accounts with one key each
    const rows: any[] = [];
    const owners = new Map<string, string>();
    for (let n = 0; n < 8; n++) { owners.set(keyN(n), 'busy-account'); for (let i = 0; i <= n; i++) rows.push({ ...row, subjectId: 'busy-account', dimensions: { ...row.dimensions, apiKeyId: keyN(n) } }); }
    for (let n = 100; n < 1300; n++) { owners.set(keyN(n), `account-${n}`); rows.push({ ...row, subjectId: `account-${n}`, dimensions: { ...row.dimensions, apiKeyId: keyN(n) } }); }
    const queued = await reportZomaDailyUsage(now, { usage }, { rows: jest.fn().mockResolvedValue(rows), owner: jest.fn(async (id: string) => owners.get(id)) });
    expect(queued).toBe(MAX_KEYS_PER_DAY);
    const busy = usage.mock.calls.map(([u]) => u).filter((u) => u.accountId === 'busy-account');
    expect(busy.length).toBe(MAX_KEYS_PER_ACCOUNT);
    expect(busy.map((u) => u.calls).sort()).toEqual([4, 5, 6, 7, 8]); // the most used five of its eight keys
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0].join(' ')).not.toMatch(/busy-account|a55f4b5b/);
    // the same input gives the same set again (a retry reports what the first try would have)
    const again = jest.fn();
    await reportZomaDailyUsage(now, { usage: again }, { rows: jest.fn().mockResolvedValue(rows), owner: jest.fn(async (id: string) => owners.get(id)) });
    expect(again.mock.calls.map(([u]) => u.keyId)).toEqual(usage.mock.calls.map(([u]) => u.keyId));
  } finally { warn.mockRestore(); }
});

