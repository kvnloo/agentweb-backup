import { nextZomaUsageRun, reportZomaDailyUsage } from '../zomaDailyUsage';

const keyId = 'a55f4b5b-af64-4d3d-a7c6-4f45dfb90123';
const accountId = 'internal-account';
const now = new Date('2026-01-01T00:05:00Z');
const row = { ts: '2025-12-31T00:00:00.000Z', eventType: 'mcp_tool_used', subjectId: accountId,
  dimensions: { product: 'zoma', authMethod: 'api_key', apiKeyId: keyId } };

test('schedules at 00:05 UTC across a year boundary', () => {
  expect(nextZomaUsageRun(new Date('2025-12-31T23:59:59Z'))).toEqual(now);
  expect(nextZomaUsageRun(now)).toEqual(new Date('2026-01-02T00:05:00Z'));
});

test('sends one whole previous-day count per verified database key', async () => {
  const usage = jest.fn().mockResolvedValue(undefined);
  const owner = jest.fn().mockResolvedValue(accountId);
  const rows = jest.fn().mockResolvedValue([
    row, { ...row, ts: '2025-12-31T23:59:59.999Z' },
    { ...row, ts: '2026-01-01T00:00:00.000Z' },
    { ...row, subjectId: 'wrong-owner' }, { ...row, eventType: 'mcp_write_executed' },
    ...['oauth', 'zoma_token'].map(authMethod => ({ ...row, dimensions: { ...row.dimensions, authMethod } })),
    ...['sk_x', 'rk_x', 'PK-x', 'mySecret', 'myToken', 'Bearer-thing', 'x'.repeat(65), 'missing-key'].map(apiKeyId => ({ ...row, dimensions: { ...row.dimensions, apiKeyId } })),
    { ...row, dimensions: { ...row.dimensions, product: 'emma_mcp' } },
  ]);
  owner.mockImplementation(async id => id === keyId ? accountId : undefined);
  await reportZomaDailyUsage(now, { usage }, { rows, owner });
  expect(rows).toHaveBeenCalledWith('2025-12-31T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  expect(owner.mock.calls).toEqual([[keyId], ['missing-key']]);
  expect(usage.mock.calls).toEqual([[{ accountId, keyId, day: '2025-12-31', calls: 2 }]]);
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
  const expected = { accountId, keyId, day: '2025-12-31', calls: 2 };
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
    expect(usage).toHaveBeenNthCalledWith(2, { accountId, keyId: secondId, day: '2025-12-31', calls: 1 });
    expect(warn.mock.calls).toEqual([['[zoma-daily-usage] sink failed:', 'Error']]);
  } finally {
    warn.mockRestore();
  }
});
