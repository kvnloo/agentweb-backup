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

  const memStore = () => {
    const rows = new Map<string, string>();
    const store: VendorStateStore = {
      async create(n, v) { if (rows.has(n)) return false; rows.set(n, v); return true; },
      async read(n) { return rows.get(n) ?? null; },
      async swap(n, next, expected) { if (rows.get(n) !== expected) return false; rows.set(n, next); return true; },
      async remove(n, expected) { if (expected === undefined || rows.get(n) === expected) rows.delete(n); },
    };
    return { rows, store };
  };
  const NAME = 'vendor-alert:probe-first-error:enrich.so';

  it('the first failure time survives a restart (a deploy replaces the process): it is kept in the shared store', async () => {
    const { rows, store } = memStore();
    __setVendorStateStoreForTests(store);
    await runVendorProbe(at(T0));
    expect(rows.get(NAME)).toBe(`${T0}|${T0}`);
    __resetVendorProbeForTests(); // the process restarts: its memory is gone, the table is not
    await runVendorProbe(at(T0 + 6 * HOUR));
    await runVendorProbe(at(T0 + 12 * HOUR));
    await runVendorProbe(at(T0 + 17 * HOUR));
    expect(getVendorHealth()).toEqual([]);
    await runVendorProbe(at(T0 + 18 * HOUR));
    expect(rows.get(NAME)).toBe(`${T0}|${T0 + 18 * HOUR}`); // the start stays, the last failure moves
    expect(getVendorHealth()).toEqual([expect.objectContaining({ kind: 'unavailable' })]);
    await runVendorProbe({ validate: async () => ({}), now: () => T0 + 20 * HOUR });
    expect(rows.has(NAME)).toBe(false); // an answer clears it
  });

  it('an old row that was never cleared (the table does not expire rows) is an old streak: one failure days later is not 18 hours', async () => {
    const { rows, store } = memStore();
    rows.set(NAME, `${T0 - 72 * HOUR}|${T0 - 70 * HOUR}`);
    __setVendorStateStoreForTests(store);
    await runVendorProbe(at(T0));
    expect(getVendorHealth()).toEqual([]);
    expect(rows.get(NAME)).toBe(`${T0}|${T0}`);
  });

  it('a row another instance just removed (create refused, read finds nothing) is not read as 1970', async () => {
    const { rows, store } = memStore();
    let first = true;
    const racing: VendorStateStore = { ...store, async create(n, v, t) { if (first) { first = false; return false; } return store.create(n, v, t); } };
    __setVendorStateStoreForTests(racing);
    await runVendorProbe(at(T0));
    expect(getVendorHealth()).toEqual([]);
    expect(rows.get(NAME)).toBe(`${T0}|${T0}`);
  });

  it('the 13-hour edge: a streak whose last failure is 12h50 old goes on, one at 13h10 is a new streak', async () => {
    const a = memStore();
    a.rows.set(NAME, `${T0 - 50 * HOUR}|${T0 - 12.8 * HOUR}`);
    __setVendorStateStoreForTests(a.store);
    await runVendorProbe(at(T0));
    expect(getVendorHealth()).toEqual([expect.objectContaining({ kind: 'unavailable' })]); // 50 hours of failing probes
    expect(a.rows.get(NAME)).toBe(`${T0 - 50 * HOUR}|${T0}`);
    __resetVendorCreditMonitorForTests(); __setVendorPagerForTests(async () => true);
    const b = memStore();
    b.rows.set(NAME, `${T0 - 50 * HOUR}|${T0 - 13.2 * HOUR}`);
    __setVendorStateStoreForTests(b.store);
    await runVendorProbe(at(T0));
    expect(getVendorHealth()).toEqual([]);
    expect(b.rows.get(NAME)).toBe(`${T0}|${T0}`);
  });

  it('an answer that removes the row between our read and our write does not leave us on the old start', async () => {
    const { rows, store } = memStore();
    rows.set(NAME, `${T0 - 20 * HOUR}|${T0 - 1 * HOUR}`);
    let first = true;
    const racing: VendorStateStore = { ...store, async swap(n, next, expected, t) { if (first) { first = false; rows.delete(n); return false; } return store.swap(n, next, expected, t); } };
    __setVendorStateStoreForTests(racing);
    await runVendorProbe(at(T0));
    expect(getVendorHealth()).toEqual([]); // the vendor had just answered: this is a new streak, not 21 hours
    expect(rows.get(NAME)).toBe(`${T0}|${T0}`);
  });

  it('its own memory forgets a streak after a gap of more than 13 hours too', async () => {
    const down: VendorStateStore = { create: async () => { throw new Error('down'); }, read: async () => { throw new Error('down'); }, swap: async () => { throw new Error('down'); }, remove: async () => { throw new Error('down'); } };
    __setVendorStateStoreForTests(down);
    await runVendorProbe(at(T0));
    await runVendorProbe(at(T0 + 14 * HOUR)); // a gap: the memory of the first failure is stale (the process was idle or the cron paused)
    await runVendorProbe(at(T0 + 18 * HOUR));
    expect(getVendorHealth()).toEqual([]);
  });

  it('falls back to its own memory when the shared store is down', async () => {
    const down: VendorStateStore = { create: async () => { throw new Error('down'); }, read: async () => { throw new Error('down'); }, swap: async () => { throw new Error('down'); }, remove: async () => { throw new Error('down'); } };
    __setVendorStateStoreForTests(down);
    for (const h of [0, 6, 12, 17]) await runVendorProbe(at(T0 + h * HOUR));
    expect(getVendorHealth()).toEqual([]);
    await runVendorProbe(at(T0 + 18 * HOUR));
    expect(getVendorHealth()).toEqual([expect.objectContaining({ kind: 'unavailable' })]);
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
