import fs from 'fs';
import path from 'path';
import {
  classifyVendorFailure, installVendorCreditInterceptor, getVendorHealth, isVendorUnhealthy, reportVendorFailure, recordVendorSuccess,
  __resetVendorCreditMonitorForTests, __setVendorPagerForTests, __setVendorStateStoreForTests, getVendorStateStore, VENDOR_ALERT_WINDOW_MS, type VendorStateStore,
} from '../vendorCreditMonitor';

const mockSettings = {
  setSettingIfAbsent: jest.fn(), getSettingConsistent: jest.fn(), setSettingIfValueMatches: jest.fn(), deleteSettingIfValueMatches: jest.fn(), deleteSetting: jest.fn(),
};
jest.mock('../settingsService', () => ({ settingsService: mockSettings }));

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
  mockOncallAlert.mockReset().mockResolvedValue('filed');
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
    [429, '{"error":"quota exceeded","retry_after":30}', undefined, null], // underscores: still a speed limit
    [429, '{"code":"rate_limit_exceeded","message":"You have exceeded your plan"}', undefined, null],
    [429, 'quota exceeded: 100 requests/min', undefined, null],
    [429, '{"error":"quota_exceeded","limit":"requests_per_minute"}', undefined, null],
    [429, 'quota exceeded: 100 requests/minutes', undefined, null],
    [403, '{"error":"invalid_api_key"}', undefined, 'key_rejected'],
    [403, 'Invalid API-key', undefined, 'key_rejected'],
    [403, '{"error":"Invalid API key"}', undefined, 'key_rejected'],
    [403, 'incorrect api key provided', undefined, 'key_rejected'],
    [403, 'Forbidden: unauthorized for this plan', undefined, null], // a plan restriction, not a dead key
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

  it('a page that reached nobody does not use up the window, and is not retried on every failing call', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    delivered = false;
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'apollo');
    await c.fail(refused()); await tick();
    await c.fail(refused()); await tick(); // our own mail is down: do not hammer it on every failing call
    expect(pages).toHaveLength(1);
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    await c.fail(refused()); await tick(); // retried after ten minutes
    expect(pages).toHaveLength(2);
    delivered = true;
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    await c.fail(refused()); await tick();
    expect(pages).toHaveLength(3);
    await c.fail(refused()); await tick(); // delivered: now the window holds
    expect(pages).toHaveLength(3);
  });

  it('a single success does not re-open the window: a vendor with a few credits left must not email on every dear call', async () => {
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'enrich.so');
    await c.fail(refused()); await tick();
    c.answer({ status: 200, config: {} }); // a cheap call still works
    expect(isVendorUnhealthy('enrich.so')).toBe(false);
    await c.fail(refused()); await tick(); // a dear call is refused again
    c.answer({ status: 200, config: {} });
    await c.fail(refused()); await tick();
    expect(pages).toHaveLength(1);
  });

  it('one page per 12 h window however often the vendor flips between answering and refusing', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const c = fakeClient();
    installVendorCreditInterceptor(c.client, 'enrich.so');
    await c.fail(refused()); await tick();
    for (let i = 0; i < 24 * 12; i++) { // a cheap call answers and a dear one is refused, every five minutes for a day
      jest.setSystemTime(Date.now() + 5 * 60 * 1000);
      c.answer({ status: 200, config: {} });
      await c.fail(refused()); await tick();
    }
    expect(pages).toHaveLength(3); // at the start, at 12 h and at 24 h: not one an hour, not one per answer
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
    expect(pages[0].subject).toBe('Vendor not working on a server: enrich.so');
    recordVendorSuccess('enrich.so');
  });
});

describe('who is paged, and how', () => {
  beforeEach(() => { __setVendorPagerForTests(undefined); });

  it('the on-call is emailed and the issue is filed; that counts as delivered and the window holds', async () => {
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallAlert).toHaveBeenCalledWith('Vendor out of credits: enrich.so', expect.any(String), expect.objectContaining({ Vendor: 'enrich.so' }));
    expect(mockOncallEmail).toHaveBeenCalledWith('Vendor out of credits: enrich.so', expect.stringContaining('out of credits'));
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(1);
  });

  it('when filing the issue failed and the alert emailed instead, no second copy is sent', async () => {
    mockOncallAlert.mockResolvedValue('emailed');
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallEmail).not.toHaveBeenCalled();
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallAlert).toHaveBeenCalledTimes(1);
  });

  it('a filed issue alone is NOT delivered (it may have joined an open issue with no new comment): the email decides', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    mockOncallAlert.mockResolvedValue('filed');
    mockOncallEmail.mockResolvedValue(false);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    mockOncallEmail.mockResolvedValue(true);
    reportVendorFailure('enrich.so', 'credits', 402); // retried: the email goes this time
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(2);
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    reportVendorFailure('enrich.so', 'credits', 402); // delivered: now the window holds
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(2);
  });

  it('when nothing could be sent (sendOncallAlert RESOLVES with failed, as the real one does), it is not a page and is tried again later', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    mockOncallEmail.mockResolvedValue(false);
    mockOncallAlert.mockResolvedValue('failed');
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    reportVendorFailure('enrich.so', 'credits', 402); // inside the retry hold: nothing
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(1);
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(2);
    mockOncallEmail.mockResolvedValue(true);
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    reportVendorFailure('enrich.so', 'credits', 402); // the email goes: delivered
    await tick(); await tick();
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    reportVendorFailure('enrich.so', 'credits', 402); // and the window now holds
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(3);
  });

  it('a throwing mail layer is the same as nothing sent', async () => {
    mockOncallEmail.mockRejectedValue(new Error('smtp down'));
    mockOncallAlert.mockRejectedValue(new Error('linear down'));
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(mockOncallEmail).toHaveBeenCalledTimes(1);
    expect(getVendorHealth()).toEqual([expect.objectContaining({ vendor: 'enrich.so', kind: 'credits' })]); // the incident stays recorded
  });
});

/** An in-memory stand-in for the shared table, with the same create-only-if-absent and compare-and-swap rules. */
function fakeStore(): VendorStateStore & { rows: Map<string, string>; down: boolean } {
  const rows = new Map<string, string>();
  const self: any = {
    rows, down: false,
    async create(n: string, v: string) { if (self.down) throw new Error('store down'); if (rows.has(n)) return false; rows.set(n, v); return true; },
    async read(n: string) { if (self.down) throw new Error('store down'); return rows.get(n) ?? null; },
    async swap(n: string, next: string, expected: string) { if (self.down) throw new Error('store down'); if (rows.get(n) !== expected) return false; rows.set(n, next); return true; },
    async remove(n: string, expected?: string) { if (expected === undefined || rows.get(n) === expected) rows.delete(n); },
  };
  return self;
}

describe('one page across server processes (a deploy replaces every process)', () => {
  const key = 'vendor-alert:page:credits:enrich.so';
  const LEASE = 15 * 60 * 1000;
  /** A new server process: its memory is empty, the table is the same. */
  const restart = (store: VendorStateStore) => { __resetVendorCreditMonitorForTests(); __setVendorStateStoreForTests(store); };

  it('a restart (empty memory) does not page again for a standing outage', async () => {
    const store = fakeStore();
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
    expect(store.rows.has(key)).toBe(true);
    restart(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
  });

  it('a delivered page holds the whole window; the claim before it was only a 15-minute lease', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    __setVendorStateStoreForTests(store);
    const t0 = Date.now();
    let release: (v: boolean) => void = () => undefined;
    __setVendorPagerForTests(() => new Promise<boolean>((r) => { release = r; })); // the send is still in flight
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(Math.floor(Number(store.rows.get(key)))).toBe(t0 - VENDOR_ALERT_WINDOW_MS + LEASE); // a lease: it will read as a full page for 15 minutes only
    jest.setSystemTime(t0 + 5000); // the send took five seconds
    release(true); await tick(); await tick();
    expect(store.rows.get(key)).toBe(String(t0)); // delivered: a full page, stamped with the time of the claim (so the next one falls due a window after it)
  });

  it('a process that dies between claiming and sending leaves a claim that runs out in 15 minutes, not 12 hours', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    __setVendorStateStoreForTests(store);
    __setVendorPagerForTests(() => new Promise<boolean>(() => undefined)); // never answers: the process is gone
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    jest.setSystemTime(Date.now() + 1000); // a second later (the same millisecond would read as our own write)
    restart(store); // the replacement process
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(0); // the lease still holds
    jest.setSystemTime(Date.now() + LEASE + 60 * 1000);
    __setVendorPagerForTests(async (input) => { pages.push(input); return true; });
    reportVendorFailure('enrich.so', 'credits', 402); // refused earlier, looks again after its ten-minute hold
    await tick(); await tick();
    expect(pages).toHaveLength(1);
  });

  it('a process that lost the claim looks again in ten minutes instead of staying silent for the window', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, `${Date.now() - 1000 - VENDOR_ALERT_WINDOW_MS + LEASE}.1`); // another process holds a lease (taken a second ago) and then fails to send
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(0);
    store.rows.delete(key); // the other process released it
    jest.setSystemTime(Date.now() + 11 * 60 * 1000);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
  });

  it('two processes failing at the same moment page once: the loser of the conditional create does not page', async () => {
    const store = fakeStore();
    const realCreate = store.create.bind(store);
    store.create = async (n, v, t) => { store.rows.set(n, String(Date.now())); return false; void realCreate; }; // the other process wins between our look and our write
    __setVendorStateStoreForTests(store);
    reportVendorFailure('apollo', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(0);
  });

  it('takes over a row older than the window (the table expires rows lazily), and the stale row is replaced by this page', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, String(Date.now() - VENDOR_ALERT_WINDOW_MS - 60 * 1000));
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
    expect(Number(store.rows.get(key))).toBeGreaterThan(Date.now() - 1000);
  });

  it('our own write seen again after an SDK retry is not mistaken for another process', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.create = async (n, v) => { store.rows.set(n, v); return false; }; // the put landed, the first answer was lost, the retry said "already exists"
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
  });

  it('a page that reached nobody gives the shared claim back, so another process can try', async () => {
    const store = fakeStore();
    __setVendorStateStoreForTests(store);
    delivered = false;
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(store.rows.has(key)).toBe(false);
  });

  it('a late release does not delete a row another process has since written', async () => {
    const store = fakeStore();
    __setVendorStateStoreForTests(store);
    let finish: (v: boolean) => void = () => undefined;
    __setVendorPagerForTests(() => new Promise<boolean>((r) => { finish = r; }));
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    store.rows.set(key, 'someone-elses-value');
    finish(false); await tick(); await tick();
    expect(store.rows.get(key)).toBe('someone-elses-value');
  });

  it('another process that claimed in the same millisecond is not mistaken for ourselves', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, String(Date.now() - VENDOR_ALERT_WINDOW_MS + LEASE)); // a lease written in the same millisecond, with whatever nonce (or none): not ours
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(0);
  });

  it('a process that lost the claim looks again by itself when the lease could have run out, with no further failing call', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, `${Date.now() - 1000 - VENDOR_ALERT_WINDOW_MS + LEASE}.1`); // another process's lease, which then dies
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(0);
    await jest.advanceTimersByTimeAsync(LEASE + 2 * 60 * 1000); // nobody calls the vendor; the timer asks
    await tick(); await tick();
    expect(pages).toHaveLength(1);
  });

  it("does not look again by timer when the page it lost to was a full-window page, not a lease (a vendor topped up elsewhere must not be paged about hours later)", async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, String(Date.now() - 60 * 1000)); // another process paged a minute ago and confirmed it
    const read = jest.spyOn(store, 'read');
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(read).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(13 * 60 * 60 * 1000);
    await tick(); await tick();
    expect(pages).toHaveLength(0);
    expect(read).toHaveBeenCalledTimes(1); // no timer, so no further look at the shared record
  });

  it('the latest wait wins: a second failing call while a timer is pending does not leave nobody looking', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, `${Date.now() - 1000 - VENDOR_ALERT_WINDOW_MS + LEASE}.1`); // another process's lease, which then dies
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    await jest.advanceTimersByTimeAsync(11 * 60 * 1000);
    reportVendorFailure('enrich.so', 'credits', 402); // past the ten-minute hold: looks, loses to the same lease again
    await tick(); await tick();
    store.rows.delete(key); // the lease owner is gone
    await jest.advanceTimersByTimeAsync(30 * 60 * 1000); // no further calls
    await tick(); await tick();
    expect(pages).toHaveLength(1);
    expect(pages[0].context['HTTP status']).toBe(402); // the page that follows a timer still says what the vendor answered
  });

  it('a failed delivery is tried again by itself, with no new failing call', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    delivered = false;
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(11 * 60 * 1000);
    await tick(); await tick();
    expect(pages).toHaveLength(2); // retried with no new failing call
    delivered = true;
    await jest.advanceTimersByTimeAsync(11 * 60 * 1000);
    await tick(); await tick();
    expect(pages).toHaveLength(3); // delivered this time
    delivered = false;
    reportVendorFailure('enrich.so', 'credits', 402); // within the window: nothing
    await jest.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    await tick(); await tick();
    expect(pages).toHaveLength(3);
  });

  it('the retry loop ends: after six hours without a failing call a vendor whose pages never get through is left alone', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    delivered = false;
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    await jest.advanceTimersByTimeAsync(6 * 60 * 60 * 1000 + 30 * 60 * 1000);
    await tick(); await tick();
    const after = pages.length;
    expect(after).toBeGreaterThanOrEqual(20); // it kept trying every ten minutes while there was reason to
    await jest.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
    await tick(); await tick();
    expect(pages.length).toBe(after);
    expect(after).toBeLessThan(45);
  });

  it('a vendor that answered again before the timer fired is not paged about', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, `${Date.now() - 1000 - VENDOR_ALERT_WINDOW_MS + LEASE}.1`);
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    recordVendorSuccess('enrich.so');
    store.rows.delete(key);
    await jest.advanceTimersByTimeAsync(20 * 60 * 1000);
    await tick(); await tick();
    expect(pages).toHaveLength(0);
  });

  it('does not ask the shared record on every failing call while it waits to look again', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, `${Date.now() - 1000 - VENDOR_ALERT_WINDOW_MS + LEASE}.1`);
    const read = jest.spyOn(store, 'read');
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    const before = read.mock.calls.length;
    for (let i = 0; i < 20; i++) { jest.setSystemTime(Date.now() + 10 * 1000); reportVendorFailure('enrich.so', 'credits', 402); await tick(); }
    expect(read.mock.calls.length).toBe(before);
  });

  it('a send that outlasted its lease does not overwrite the row of the process that took over', async () => {
    const store = fakeStore();
    __setVendorStateStoreForTests(store);
    let finish: (v: boolean) => void = () => undefined;
    __setVendorPagerForTests(() => new Promise<boolean>((r) => { finish = r; }));
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    store.rows.set(key, 'taken-over-by-another-process');
    finish(true); await tick(); await tick();
    expect(store.rows.get(key)).toBe('taken-over-by-another-process');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('was replaced or never written before it could be confirmed'));
  });

  it('a takeover whose answer was lost (the write landed, the retry said "changed") is not given up', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const store = fakeStore();
    store.rows.set(key, String(Date.now() - VENDOR_ALERT_WINDOW_MS - 60 * 1000));
    store.swap = async (n, next) => { store.rows.set(n, next); return false; };
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
  });

  it('pages anyway when the shared record cannot be reached (one extra is better than none)', async () => {
    const store = fakeStore();
    store.down = true;
    __setVendorStateStoreForTests(store);
    reportVendorFailure('enrich.so', 'credits', 402);
    await tick(); await tick();
    expect(pages).toHaveLength(1);
  });
});

describe('which store is used where', () => {
  const env = process.env.NODE_ENV;
  afterEach(() => { (process.env as any).NODE_ENV = env; });

  it.each([['production', true], ['development', true], ['staging', false], ['test', false], [undefined, false]])('NODE_ENV=%s -> shared store: %s', (value, expected) => {
    if (value === undefined) delete (process.env as any).NODE_ENV; else (process.env as any).NODE_ENV = value;
    expect(getVendorStateStore() !== undefined).toBe(expected);
  });

  it('the settings-table store passes the right arguments and maps a lost race to false', async () => {
    (process.env as any).NODE_ENV = 'production';
    const store = getVendorStateStore()!;
    Object.values(mockSettings).forEach((f) => f.mockReset());
    mockSettings.setSettingIfAbsent.mockResolvedValue(true);
    expect(await store.create('n', 'v', 100)).toBe(true);
    expect(mockSettings.setSettingIfAbsent).toHaveBeenCalledWith('n', 'v', expect.any(String), 'system', expect.any(Number));
    expect(mockSettings.setSettingIfAbsent.mock.calls[0][4]).toBeGreaterThan(Math.floor(Date.now() / 1000) + 90);

    mockSettings.getSettingConsistent.mockResolvedValue({ settingValue: 'held' });
    expect(await store.read('n')).toBe('held');
    mockSettings.getSettingConsistent.mockResolvedValue(null);
    expect(await store.read('n')).toBeNull();

    mockSettings.setSettingIfValueMatches.mockResolvedValue(undefined);
    expect(await store.swap('n', 'next', 'expected', 100)).toBe(true);
    expect(mockSettings.setSettingIfValueMatches).toHaveBeenCalledWith('n', 'next', 'expected', expect.any(String), 'system', expect.any(Number));
    expect(mockSettings.setSettingIfValueMatches.mock.calls[0][5]).toBeGreaterThan(Math.floor(Date.now() / 1000) + 90);
    expect(mockSettings.setSettingIfValueMatches.mock.calls[0][5]).toBeLessThan(Math.floor(Date.now() / 1000) + 110);
    mockSettings.setSettingIfValueMatches.mockRejectedValue(Object.assign(new Error('x'), { code: 'ConditionalCheckFailedException' }));
    expect(await store.swap('n', 'next', 'expected', 100)).toBe(false);
    mockSettings.setSettingIfValueMatches.mockRejectedValue(new Error('network'));
    await expect(store.swap('n', 'next', 'expected', 100)).rejects.toThrow('network');

    mockSettings.deleteSettingIfValueMatches.mockResolvedValue(undefined);
    await store.remove('n', 'mine');
    expect(mockSettings.deleteSettingIfValueMatches).toHaveBeenCalledWith('n', 'mine');
    await store.remove('n');
    expect(mockSettings.deleteSetting).toHaveBeenCalledWith('n');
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
