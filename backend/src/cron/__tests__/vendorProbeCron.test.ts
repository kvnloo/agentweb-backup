import { runVendorProbe, __resetVendorProbeForTests } from '../vendorProbeCron';
import { getVendorHealth, reportVendorFailure, __resetVendorCreditMonitorForTests, __setVendorPagerForTests, __setVendorStateStoreForTests, type VendorStateStore } from '../../services/vendorCreditMonitor';

beforeEach(() => {
  __resetVendorCreditMonitorForTests();
  __resetVendorProbeForTests();
  __setVendorPagerForTests(async () => true);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); __setVendorPagerForTests(undefined); });

describe('vendor probe', () => {
  it('asks enrich.so with an address nobody asked about before, and clears the alert when it answers', async () => {
    reportVendorFailure('enrich.so', 'credits', 402);
    const asked: string[] = [];
    const out = await runVendorProbe({ validate: async (e) => { asked.push(e); return {}; }, now: () => 111 });
    expect(out).toEqual({ enrichSo: 'ok' });
    expect(asked).toEqual(['credit-probe-111@agentweb.pro']);
    expect(getVendorHealth()).toEqual([]);
  });

  it('reports a refusal without throwing, and leaves the alert standing', async () => {
    reportVendorFailure('enrich.so', 'credits', 402);
    const out = await runVendorProbe({ validate: async () => { throw Object.assign(new Error('Request failed with status code 402'), { response: { status: 402 } }); } });
    expect(out).toEqual({ enrichSo: 'refused' });
    expect(getVendorHealth()).toHaveLength(1);
  });

  it('any other failure is an error, not a credit alarm', async () => {
    const out = await runVendorProbe({ validate: async () => { throw new Error('socket hang up'); } });
    expect(out).toEqual({ enrichSo: 'error' });
    expect(getVendorHealth()).toEqual([]);
  });

  const HOUR = 3600 * 1000;
  const boom = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  const at = (t: number) => ({ validate: boom, now: () => t });
  const T0 = Date.UTC(2026, 11, 16, 9, 0, 0);

  it('reports the vendor as not working once it has failed every probe for 18 hours, not before', async () => {
    for (const h of [0, 6, 12, 17]) await runVendorProbe(at(T0 + h * HOUR));
    expect(getVendorHealth()).toEqual([]);
    await runVendorProbe(at(T0 + 18 * HOUR));
    expect(getVendorHealth()).toEqual([expect.objectContaining({ vendor: 'enrich.so', kind: 'unavailable' })]);
  });

  it('an answer starts the clock again', async () => {
    await runVendorProbe(at(T0));
    await runVendorProbe({ validate: async () => ({}), now: () => T0 + 6 * HOUR });
    await runVendorProbe(at(T0 + 12 * HOUR));
    await runVendorProbe(at(T0 + 24 * HOUR)); // 12 h since the first failure of THIS streak
    expect(getVendorHealth()).toEqual([]);
  });

  it('a refusal (the vendor answered: no credits, key rejected) starts the clock again and is never "not working"', async () => {
    await runVendorProbe(at(T0));
    const refusal = Object.assign(new Error('Request failed'), { response: { status: 401, data: { error: 'bad key' } } });
    expect(await runVendorProbe({ validate: async () => { throw refusal; }, now: () => T0 + 6 * HOUR })).toEqual({ enrichSo: 'refused' });
    await runVendorProbe(at(T0 + 12 * HOUR));
    await runVendorProbe(at(T0 + 24 * HOUR));
    expect(getVendorHealth()).toEqual([]);
  });

  it('the first failure time survives a restart (a deploy replaces the process): it is kept in the shared store', async () => {
    const rows = new Map<string, string>();
    const store: VendorStateStore = {
      async create(n, v) { if (rows.has(n)) return false; rows.set(n, v); return true; },
      async read(n) { return rows.get(n) ?? null; },
      async swap(n, next, expected) { if (rows.get(n) !== expected) return false; rows.set(n, next); return true; },
      async remove(n, expected) { if (expected === undefined || rows.get(n) === expected) rows.delete(n); },
    };
    __setVendorStateStoreForTests(store);
    await runVendorProbe(at(T0));
    __resetVendorProbeForTests(); // the process restarts: its memory is gone, the table is not
    await runVendorProbe(at(T0 + 19 * HOUR));
    expect(getVendorHealth()).toEqual([expect.objectContaining({ kind: 'unavailable' })]);
    await runVendorProbe({ validate: async () => ({}), now: () => T0 + 20 * HOUR });
    expect(rows.has('vendor-alert:probe-first-error:enrich.so')).toBe(false); // an answer clears it
  });

  it('skips where the service is not set up on this server', async () => {
    expect(await runVendorProbe()).toEqual({ enrichSo: 'skipped' });
  });
});

describe('vendor probe on a production server where enrich.so did not start', () => {
  it('says so instead of staying silent', async () => {
    const before = process.env.NODE_ENV;
    (process.env as any).NODE_ENV = 'production';
    try {
      expect(await runVendorProbe()).toEqual({ enrichSo: 'skipped' });
      expect(getVendorHealth()).toEqual([expect.objectContaining({ vendor: 'enrich.so', kind: 'unavailable' })]);
    } finally { (process.env as any).NODE_ENV = before; }
  });
});
