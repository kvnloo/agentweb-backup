/**
 * ENG-3361 — contract tests for the Zoma device-flow store (DynamoZomaDeviceStore) and the
 * industry-benchmark lookup/arg parsing. Persistence is a mocked DocumentClient: zero live
 * DynamoDB or network calls.
 */
import { DynamoZomaDeviceStore, ZOMA_TRACE_RETENTION_MS, type ZomaDeviceRecord, type ZomaTokenRecord } from '../mcp/zomaDeviceStore';
import { BENCHMARK_INDUSTRIES, getIndustryBenchmark, isBenchmarkIndustry } from '../mcp/zomaIndustryBenchmarks';
import { compareCpa, parseZomaIndustryBenchmarkArgs } from '../mcp/zomaIndustryBenchmark';

const conditionFailed = () => Object.assign(new Error('The conditional request failed'), { code: 'ConditionalCheckFailedException' });
const txCancelled = () =>
  Object.assign(new Error('Transaction cancelled, please refer cancellation reasons for specific reasons [ConditionalCheckFailed, None]'), {
    code: 'TransactionCanceledException',
  });
const ok = (value: unknown = {}) => ({ promise: () => Promise.resolve(value) });
const fail = (err: Error) => ({ promise: () => Promise.reject(err) });

function mockDb(overrides: Record<string, jest.Mock> = {}) {
  return {
    get: jest.fn(() => ok({})),
    update: jest.fn(() => ok({})),
    transactWrite: jest.fn(() => ok({})),
    scan: jest.fn(() => ok({ Items: [] })),
    ...overrides,
  };
}

const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const record = (over: Partial<ZomaDeviceRecord> = {}): ZomaDeviceRecord => ({
  deviceId: 'dev-hash',
  userCode: 'ABCD1234',
  status: 'pending',
  pkceVerifier: 'verifier',
  intervalSec: 5,
  expiresAt: NOW + 15 * 60 * 1000,
  createdAt: new Date(NOW).toISOString(),
  ...over,
});
const token: ZomaTokenRecord = { tokenHash: 'tok-hash', tokenId: 'tid', userId: 'u1', deviceId: 'dev-hash', revoked: false, createdAt: new Date(NOW).toISOString() };

describe('ENG-3361 device store: creation and TTL', () => {
  it('writes the user-code and device rows conditionally with TTL = expiry + trace retention', async () => {
    const db = mockDb();
    const store = new DynamoZomaDeviceStore(db as any, 'T');
    await expect(store.createDevice(record())).resolves.toBe(true);
    const items = (db.transactWrite.mock.calls[0] as any)[0].TransactItems;
    expect(items.map((i: any) => i.Put.Item.pk)).toEqual(['usercode#ABCD1234', 'device#dev-hash']);
    const ttl = Math.ceil((record().expiresAt + ZOMA_TRACE_RETENTION_MS) / 1000);
    for (const i of items) {
      expect(i.Put.ConditionExpression).toBe('attribute_not_exists(pk)');
      expect(i.Put.Item.ttl).toBe(ttl);
    }
  });

  it('returns false on a user-code collision and rethrows unrelated errors', async () => {
    await expect(new DynamoZomaDeviceStore(mockDb({ transactWrite: jest.fn(() => fail(txCancelled())) }) as any, 'T').createDevice(record())).resolves.toBe(false);
    const boom = Object.assign(new Error('throttled'), { code: 'ProvisionedThroughputExceededException' });
    await expect(new DynamoZomaDeviceStore(mockDb({ transactWrite: jest.fn(() => fail(boom)) }) as any, 'T').createDevice(record())).rejects.toThrow('throttled');
  });

  it('unknown device / user code / token reads return null and strip storage keys', async () => {
    const store = new DynamoZomaDeviceStore(mockDb() as any, 'T');
    await expect(store.getDevice('nope')).resolves.toBeNull();
    await expect(store.getDeviceIdByUserCode('NOPE')).resolves.toBeNull();
    await expect(store.getToken('nope')).resolves.toBeNull();
    const found = new DynamoZomaDeviceStore(mockDb({ get: jest.fn(() => ok({ Item: { pk: 'device#dev-hash', ttl: 1, ...record() } })) }) as any, 'T');
    const dev = await found.getDevice('dev-hash');
    expect(dev).toEqual(record());
    expect(dev).not.toHaveProperty('pk');
    expect(dev).not.toHaveProperty('ttl');
  });
});

describe('ENG-3361 device store: single-use resolution and issuance', () => {
  it('resolveDevice only transitions a pending, unexpired device', async () => {
    const db = mockDb();
    const store = new DynamoZomaDeviceStore(db as any, 'T');
    const exp = NOW + 3600_000;
    await expect(store.resolveDevice('dev-hash', { status: 'approved', userId: 'u1', expiresAt: exp }, NOW)).resolves.toBe(true);
    const p = (db.update.mock.calls[0] as any)[0];
    expect(p.ConditionExpression).toBe('#status = :pending AND expiresAt > :now');
    expect(p.ExpressionAttributeValues).toMatchObject({ ':pending': 'pending', ':now': NOW, ':userId': 'u1', ':exp': exp, ':ttl': Math.ceil((exp + ZOMA_TRACE_RETENTION_MS) / 1000) });
  });

  it('an expired or already-resolved device is rejected (false), not thrown', async () => {
    const store = new DynamoZomaDeviceStore(mockDb({ update: jest.fn(() => fail(conditionFailed())) }) as any, 'T');
    await expect(store.resolveDevice('dev-hash', { status: 'denied' }, NOW)).resolves.toBe(false);
    await expect(store.resolveDevice('dev-hash', { status: 'approved', userId: 'u1', expiresAt: NOW + 1 }, NOW)).resolves.toBe(false);
  });

  it('issueToken requires approved + same user and a fresh token row; a replay loses', async () => {
    const db = mockDb();
    const store = new DynamoZomaDeviceStore(db as any, 'T');
    await expect(store.issueToken('dev-hash', token)).resolves.toBe(true);
    const [upd, put] = (db.transactWrite.mock.calls[0] as any)[0].TransactItems;
    expect(upd.Update.ConditionExpression).toBe('#status = :approved AND userId = :userId');
    expect(upd.Update.ExpressionAttributeValues).toMatchObject({ ':issued': 'issued', ':userId': 'u1' });
    expect(put.Put).toMatchObject({ ConditionExpression: 'attribute_not_exists(pk)', Item: { pk: 'token#tok-hash' } });
    expect(put.Put.Item).not.toHaveProperty('token');

    const replay = new DynamoZomaDeviceStore(mockDb({ transactWrite: jest.fn(() => fail(txCancelled())) }) as any, 'T');
    await expect(replay.issueToken('dev-hash', token)).resolves.toBe(false);
  });

  it('revokeToken is idempotent for existing tokens and false for unknown ones', async () => {
    const db = mockDb();
    await expect(new DynamoZomaDeviceStore(db as any, 'T').revokeToken('tok-hash', NOW)).resolves.toBe(true);
    expect((db.update.mock.calls[0] as any)[0].UpdateExpression).toContain('revokedAt = if_not_exists(revokedAt, :at)');
    await expect(new DynamoZomaDeviceStore(mockDb({ update: jest.fn(() => fail(conditionFailed())) }) as any, 'T').revokeToken('x', NOW)).resolves.toBe(false);
  });
});

describe('ENG-3361 device store: poll throttling and events', () => {
  it('claimPoll accepts a poll at least one interval after the last', async () => {
    const db = mockDb();
    await expect(new DynamoZomaDeviceStore(db as any, 'T').claimPoll('dev-hash', 5, NOW)).resolves.toEqual({ ok: true });
    expect((db.update.mock.calls[0] as any)[0].ExpressionAttributeValues).toEqual({ ':now': NOW, ':iv': 5, ':threshold': NOW - 5000 });
  });

  it('a too-fast poll slows down by 5s (RFC 8628 slow_down)', async () => {
    const update = jest.fn().mockReturnValueOnce(fail(conditionFailed())).mockReturnValueOnce(ok({ Attributes: { intervalSec: 10 } }));
    await expect(new DynamoZomaDeviceStore(mockDb({ update }) as any, 'T').claimPoll('dev-hash', 5, NOW)).resolves.toEqual({ ok: false, intervalSec: 10 });
    expect(update.mock.calls[1][0].ExpressionAttributeValues).toMatchObject({ ':five': 5 });
  });

  it('appendEvent on a missing device is a no-op; other errors propagate', async () => {
    const ev = { at: new Date(NOW).toISOString(), step: 'poll' } as any;
    await expect(new DynamoZomaDeviceStore(mockDb({ update: jest.fn(() => fail(conditionFailed())) }) as any, 'T').appendEvent('x', ev)).resolves.toBeUndefined();
    await expect(new DynamoZomaDeviceStore(mockDb({ update: jest.fn(() => fail(new Error('net'))) }) as any, 'T').appendEvent('x', ev)).rejects.toThrow('net');
  });

  it('saveLink skips a missing device without writing', async () => {
    const db = mockDb();
    await new DynamoZomaDeviceStore(db as any, 'T').saveLink('x', 'connect_meta', 'https://example.com');
    expect(db.update).not.toHaveBeenCalled();
  });
});

describe('ENG-3361 industry benchmarks: deterministic lookup and clean refusal', () => {
  it('lookup is deterministic and returns null for uncovered keys', () => {
    const a = getIndustryBenchmark('arts_entertainment', 'meta', 'lead');
    expect(a).toMatchObject({ industry: 'arts_entertainment', platform: 'meta', kpi: 'lead', cpa: 14.59 });
    expect(getIndustryBenchmark('arts_entertainment', 'meta', 'lead')).toBe(a);
    expect(BENCHMARK_INDUSTRIES.length).toBeGreaterThan(0);
    expect(getIndustryBenchmark('crypto_casinos' as any, 'meta', 'lead')).toBeNull();
    expect(getIndustryBenchmark('arts_entertainment', 'tiktok' as any, 'lead')).toBeNull();
  });

  it('isBenchmarkIndustry rejects unknown and non-string inputs', () => {
    expect(isBenchmarkIndustry('arts_entertainment')).toBe(true);
    for (const v of ['crypto_casinos', '', null, undefined, 3, {}]) expect(isBenchmarkIndustry(v)).toBe(false);
  });

  it('parse refuses unknown industry/kpi with a structured refusal and defaults the range', () => {
    expect(() => parseZomaIndustryBenchmarkArgs({ industry: 'crypto_casinos' })).toThrow(/industry must be one of/);
    expect(() => parseZomaIndustryBenchmarkArgs({ kpi: 'clicks' })).toThrow(/kpi must be one of/);
    expect(parseZomaIndustryBenchmarkArgs(undefined)).toEqual({ industry: null, kpi: null, reportArgs: { level: 'account', date_preset: 'last_30d' } });
  });

  it('compareCpa is lower-is-better', () => {
    expect(compareCpa(10, 20)).toEqual({ difference_percent: -50, verdict: 'better' });
    expect(compareCpa(30, 20)).toEqual({ difference_percent: 50, verdict: 'worse' });
  });
});
