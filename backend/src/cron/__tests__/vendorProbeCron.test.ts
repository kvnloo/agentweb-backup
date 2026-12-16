import { runVendorProbe, __resetVendorProbeForTests } from '../vendorProbeCron';
import { getVendorHealth, reportVendorFailure, __resetVendorCreditMonitorForTests, __setVendorPagerForTests } from '../../services/vendorCreditMonitor';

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

  it('an error four probes running (about a day) is reported as the vendor not working; an answer or a refusal starts the count again', async () => {
    const boom = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
    for (let i = 0; i < 3; i++) await runVendorProbe({ validate: boom });
    expect(getVendorHealth()).toEqual([]);
    await runVendorProbe({ validate: async () => ({}) }); // it answered: count restarts
    for (let i = 0; i < 3; i++) await runVendorProbe({ validate: boom });
    expect(getVendorHealth()).toEqual([]);
    await runVendorProbe({ validate: boom });
    expect(getVendorHealth()).toEqual([expect.objectContaining({ vendor: 'enrich.so', kind: 'unavailable' })]);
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
