import fs from 'fs';
import path from 'path';
import {
  classifyVendorFailure, installVendorCreditInterceptor, getVendorHealth, isVendorUnhealthy, reportVendorFailure, recordVendorSuccess,
  __resetVendorCreditMonitorForTests, __setVendorPagerForTests, VENDOR_ALERT_WINDOW_MS,
} from '../vendorCreditMonitor';

const mockOncallEmail = jest.fn();
const mockOncallAlert = jest.fn();
jest.mock('../emailService', () => ({
  emailService: { sendOncallEmailOnly: (...a: any[]) => mockOncallEmail(...a), sendOncallAlert: (...a: any[]) => mockOncallAlert(...a) },
}));

const pages: Array<{ subject: string; message: string; context: Record<string, unknown> }> = [];
let delivered = true;
beforeEach(() => {
  pages.length = 0;
  delivered = true;
  __resetVendorCreditMonitorForTests();
  __setVendorPagerForTests(async (input) => { pages.push(input); return delivered; });
  mockOncallEmail.mockReset().mockResolvedValue(true);
  mockOncallAlert.mockReset().mockResolvedValue(undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); __setVendorPagerForTests(undefined); jest.useRealTimers(); });

/** A stand-in for an axios client: keeps the two handlers so a test can feed it answers. */
function fakeClient() {
  let onOk: (r: any) => any = (r) => r;
  let onErr: (e: any) => any = (e) => Promise.reject(e);
  return {
    client: { interceptors: { response: { use: (a: any, b: any) => { onOk = a; onErr = b; return 0; } } } } as any,
    answer: (r: any) => onOk(r),
    fail: (e: any) => onErr(e).catch((x: unknown) => x),
  };
}
const tick = () => new Promise((r) => setImmediate(r));
const refused = (status = 402, data: unknown = { message: 'Insufficient credits' }) => ({ config: {}, response: { status, data }, message: `Request failed with status code ${status}` });

describe('classifyVendorFailure', () => {
  it.each([
    [402, '', undefined, 'credits'],
    [402, 'anything', undefined, 'credits'],
    [403, 'You have insufficient credits', undefined, 'credits'],
    [429, '{"error":"quota exceeded for this plan"}', undefined, 'credits'],
    [429, '{"error":{"code":"insufficient_quota"}}', undefined, 'credits'],
    [403, '{"detail":{"status":"quota_exceeded"}}', undefined, 'credits'],
    [422, 'insufficient credits to run this lookup', undefined, 'credits'],
    [400, 'Your credit limit reached', undefined, 'credits'],
    [401, 'Invalid API key provided', undefined, 'key_rejected'],
    [401, 'Invalid access credentials', { dedicated: true }, 'key_rejected'],
    [401, 'Invalid access credentials', undefined, null],
    [429, 'quota exceeded: 60 requests per minute', undefined, null], // a speed limit, not credits
    [429, 'Too many requests, retry after 10 seconds', undefined, null],
    [429, 'Too many requests, slow down', undefined, null],
    [403, 'Please top up your account to continue', undefined, 'credits'],
    [429, 'please stop updating so often', undefined, null], // "top up" inside another word
    [400, 'bad address topup@acme.com', undefined, null],
    [500, 'Internal error', undefined, null],
    [401, 'Token expired for this user', undefined, null],
    [404, 'Not found', undefined, null],
  ])('HTTP %s "%s" %j -> %s', (status, text, opts, expected) => {
    expect(classifyVendorFailure(status as number, text as string, opts as any)).toBe(expected);
  });
});

describe('the answer watcher', () => {
  it('pages once per window when a vendor refuses for credits, and the call still gets its error', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'enrich.so');
    const error = refused();
    await expect(c.fail(error)).resolves.toBe(error);
    await c.fail(error); await c.fail(error);
    await tick();
    expect(isVendorUnhealthy('enrich.so')).toBe(true);
    expect(getVendorHealth()).toEqual([expect.objectContaining({ vendor: 'enrich.so', kind: 'credits', failures: 3 })]);
    expect(pages).toHaveLength(1);
    expect(pages[0].subject).toBe('Vendor out of credits: enrich.so');
    expect(pages[0].context).toMatchObject({ Vendor: 'enrich.so', Kind: 'credits', 'HTTP status': 402 });
    expect((console.error as jest.Mock).mock.calls.filter(([m]) => String(m).includes('[vendorCredits] ALERT'))).toHaveLength(1);
  });

  it('pages again after the window has passed', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail(refused()); await tick();
    jest.setSystemTime(Date.now() + VENDOR_ALERT_WINDOW_MS + 1000);
    await c.fail(refused()); await tick();
    expect(pages).toHaveLength(2);
  });

  it('a page that reached nobody does not use up the window', async () => {
    delivered = false;
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail(refused()); await tick();
    await c.fail(refused()); await tick();
    expect(pages).toHaveLength(2);
    delivered = true;
    await c.fail(refused()); await tick();
    await c.fail(refused()); await tick();
    expect(pages).toHaveLength(3);
  });

  it('a vendor that answers again clears, and running out again later pages again at once', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'enrich.so');
    await c.fail(refused()); await tick();
    c.answer({ status: 200, config: {} });
    expect(isVendorUnhealthy('enrich.so')).toBe(false);
    await c.fail(refused()); await tick();
    expect(pages).toHaveLength(2);
  });

  it('does not page for a plain rate limit or a server error', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail(refused(429, 'Too many requests')); await c.fail(refused(503, '')); await c.fail(refused(404, 'x'));
    await tick();
    expect(pages).toHaveLength(0);
    expect(getVendorHealth()).toEqual([]);
  });

  it('a rejected key is its own page; on our own dedicated client any 401 is one', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail(refused(401, { error: 'Invalid access credentials' }));
    await tick();
    expect(pages[0].subject).toBe('Vendor rejected our API key: apollo');
  });

  it('reads a Buffer body without serialising it, and survives circular data', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail(refused(403, Buffer.from('{"message":"You have insufficient credits"}')));
    const circular: any = {}; circular.self = circular;
    await expect(c.fail(refused(500, circular))).resolves.toBeDefined();
    await tick();
    expect(pages).toHaveLength(1);
  });

  it('survives a pager that throws, a mocked axios with no interceptors, and installs once per client', async () => {
    __setVendorPagerForTests(async () => { throw new Error('mail down'); });
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    installVendorCreditInterceptor(c.client, 'apollo');
    await expect(c.fail(refused())).resolves.toBeDefined();
    await tick();
    expect(() => installVendorCreditInterceptor({} as any, 'x')).not.toThrow();
    expect(() => installVendorCreditInterceptor(undefined, 'x')).not.toThrow();
  });

  it('is told when a vendor is not set up on a production server', async () => {
    reportVendorFailure('enrich.so', 'unavailable');
    await tick();
    expect(pages[0].subject).toBe('Vendor not set up on a server: enrich.so');
    recordVendorSuccess('enrich.so');
  });
});

describe('who is paged, and how', () => {
  it('the on-call gets the email AND the tracked issue, and either one counts as delivered', async () => {
    __setVendorPagerForTests(undefined);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledWith('Vendor out of credits: enrich.so', expect.stringContaining('out of credits'));
    expect(mockOncallAlert).toHaveBeenCalledWith('Vendor out of credits: enrich.so', expect.any(String), expect.objectContaining({ Vendor: 'enrich.so' }));
    // delivered: a second failure in the window does not page again
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(1);
  });

  it('when neither the email nor the issue could be made, the next failure tries again', async () => {
    __setVendorPagerForTests(undefined);
    mockOncallEmail.mockResolvedValue(false);
    mockOncallAlert.mockRejectedValue(new Error('linear down'));
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(2);
  });
});

describe('wiring: the watcher is installed on the dedicated clients, and never on the shared one', () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, '..', '..', rel), 'utf8');
  it('enrich.so and Apollo clients', () => {
    expect(read('services/enrichSoServiceFactory.ts')).toContain("installVendorCreditInterceptor(client, 'enrich.so')");
    expect(read('services/apolloServiceFactory.ts')).toContain("installVendorCreditInterceptor(client, 'apollo')");
  });
  it('not on the default axios client (it also carries customer-supplied URLs and customers\' own keys)', () => {
    expect(read('server.ts')).not.toMatch(/installVendorCreditInterceptor\(\s*axios/);
    expect(read('server.ts')).not.toContain('installVendorCreditInterceptor');
  });
  it('the probe is started by the server', () => {
    expect(read('server.ts')).toContain('runVendorProbe');
  });
});

describe('over real HTTP', () => {
  it('a real axios client refused with 402 by a real server is paged, and the caller still gets the 402', async () => {
    const http = await import('http');
    const axios = (await import('axios')).default;
    const server = http.createServer((_req, res) => { res.statusCode = 402; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ message: 'Insufficient credits' })); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as import('net').AddressInfo;
      const client = axios.create({ baseURL: `http://127.0.0.1:${port}` });
      installVendorCreditInterceptor(client, 'enrich.so');
      await expect(client.post('/email-validation', { email: 'a@b.com' })).rejects.toMatchObject({ response: { status: 402 } });
      await tick();
      expect(pages.map((p) => p.subject)).toEqual(['Vendor out of credits: enrich.so']);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
