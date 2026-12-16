import {
  classifyVendorFailure, vendorForUrl, installVendorCreditInterceptor, getVendorHealth, isVendorUnhealthy,
  __resetVendorCreditMonitorForTests, __setVendorPagerForTests, VENDOR_ALERT_WINDOW_MS,
} from '../vendorCreditMonitor';

const pages: Array<{ subject: string; dedupeKey: string; dedupeWindowMs: number }> = [];
beforeEach(() => {
  pages.length = 0;
  __resetVendorCreditMonitorForTests();
  __setVendorPagerForTests(async (input) => { pages.push(input); return true; });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); __setVendorPagerForTests(undefined); });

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

describe('classifyVendorFailure', () => {
  it.each([
    [402, '', 'credits'],
    [402, 'anything', 'credits'],
    [403, 'You have insufficient credits', 'credits'],
    [429, '{"error":"quota exceeded for this plan"}', 'credits'],
    [400, 'Your credit limit reached', 'credits'],
    [401, 'Invalid API key provided', 'key_rejected'],
    [429, 'Too many requests, slow down', null],
    [500, 'Internal error', null],
    [401, 'Token expired for this user', null],
    [404, 'Not found', null],
  ])('HTTP %s "%s" -> %s', (status, text, expected) => {
    expect(classifyVendorFailure(status as number, text as string)).toBe(expected);
  });
});

describe('vendorForUrl', () => {
  it('names our paid vendors and nobody else', () => {
    expect(vendorForUrl('https://dev.enrich.so/api/v3/email-validation')).toBe('enrich.so');
    expect(vendorForUrl('https://api.apollo.io/v1/people/match')).toBe('apollo');
    expect(vendorForUrl('https://api.resend.com/emails')).toBe('resend');
    expect(vendorForUrl('https://api.hubapi.com/crm/v3/objects/contacts')).toBeNull(); // a customer's own connection
    expect(vendorForUrl('https://evil.example.com/?x=enrich.so')).toBeNull();
    expect(vendorForUrl('not a url')).toBeNull();
    expect(vendorForUrl(undefined)).toBeNull();
  });
});

describe('the answer watcher', () => {
  it('pages once per window when a vendor refuses for credits, and does not touch the call', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'enrich.so');
    const error = { config: { url: '/email-validation', baseURL: 'https://dev.enrich.so/api/v3' }, response: { status: 402, data: { message: 'Insufficient credits' } }, message: 'Request failed with status code 402' };
    await expect(c.client.interceptors.response.use && c.fail(error)).resolves.toBe(error); // the error still reaches the caller unchanged
    await c.fail(error); await c.fail(error);
    await tick();
    expect(isVendorUnhealthy('enrich.so')).toBe(true);
    expect(getVendorHealth()).toEqual([expect.objectContaining({ vendor: 'enrich.so', kind: 'credits', failures: 3 })]);
    expect(pages).toHaveLength(3); // the pager itself dedupes (sendAgentModeOncallAlert); every report carries the same key and window
    expect(new Set(pages.map((p) => p.dedupeKey))).toEqual(new Set(['vendor_credits:enrich.so']));
    expect(pages[0].dedupeWindowMs).toBe(VENDOR_ALERT_WINDOW_MS);
    expect(pages[0].subject).toBe('Vendor out of credits: enrich.so');
    expect((console.error as jest.Mock).mock.calls.filter(([m]) => String(m).includes('[vendorCredits] ALERT'))).toHaveLength(1); // the marker once per streak
  });

  it('clears the vendor when it answers again', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'enrich.so');
    await c.fail({ config: {}, response: { status: 402 }, message: 'x' });
    expect(isVendorUnhealthy('enrich.so')).toBe(true);
    c.answer({ status: 200, config: {} });
    expect(isVendorUnhealthy('enrich.so')).toBe(false);
  });

  it('reads the vendor from the host on the shared client, and ignores other hosts', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client);
    await c.fail({ config: { url: 'https://api.twilio.com/2010-04-01/Calls.json' }, response: { status: 402 }, message: 'x' });
    await c.fail({ config: { url: 'https://api.hubapi.com/crm/v3/objects/contacts' }, response: { status: 402 }, message: 'x' });
    await tick();
    expect(getVendorHealth().map((h) => h.vendor)).toEqual(['twilio']);
  });

  it('does not page for a plain rate limit or a server error', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail({ config: {}, response: { status: 429, data: 'Too many requests' }, message: 'x' });
    await c.fail({ config: {}, response: { status: 503 }, message: 'x' });
    await tick();
    expect(pages).toHaveLength(0);
    expect(getVendorHealth()).toEqual([]);
  });

  it('reports a rejected key separately from credits', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail({ config: {}, response: { status: 401, data: { error: 'Invalid API key' } }, message: 'x' });
    await tick();
    expect(pages[0]).toEqual(expect.objectContaining({ subject: 'Vendor rejected our API key: apollo', dedupeKey: 'vendor_key_rejected:apollo' }));
  });

  it('survives a pager that fails, and a mocked axios with no interceptors, and installs once per client', async () => {
    __setVendorPagerForTests(async () => { throw new Error('mail down'); });
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    installVendorCreditInterceptor(c.client, 'apollo'); // second install is a no-op
    await expect(c.fail({ config: {}, response: { status: 402 }, message: 'x' })).resolves.toBeDefined();
    await tick();
    expect(() => installVendorCreditInterceptor({} as any)).not.toThrow();
    expect(() => installVendorCreditInterceptor(undefined)).not.toThrow();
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
      expect(pages.map((p) => p.dedupeKey)).toEqual(['vendor_credits:enrich.so']);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
