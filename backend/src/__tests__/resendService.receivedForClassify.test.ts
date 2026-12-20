/**
 * ENG-3401 AR: the reply classifier's read of a received email. One API call (never the attachments call), on the send clock but never ahead of a
 * send, never after its deadline, retried on a server error, null when it cannot be read (the reply then counts).
 */
export {};

const mockGetSecret = jest.fn();
const mockAxiosGet = jest.fn();
const mockResendSend = jest.fn();

jest.mock('../utils/secretsManager', () => ({ getSecret: (...args: any[]) => mockGetSecret(...args) }));
jest.mock('resend', () => ({ Resend: jest.fn().mockImplementation(() => ({ emails: { send: (...args: any[]) => mockResendSend(...args) } })) }));
jest.mock('axios', () => ({ __esModule: true, default: { get: (...args: any[]) => mockAxiosGet(...args) }, get: (...args: any[]) => mockAxiosGet(...args) }));

async function fresh(interval = 0) {
  const { resendService } = await import('../services/resendService');
  (resendService as any).MIN_SEND_INTERVAL_MS = interval;
  (resendService as any).BASE_DELAY = 1;
  return resendService;
}

describe('resendService.getReceivedEmailForClassify', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockGetSecret.mockResolvedValue('test-resend-api-key');
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it('makes exactly one call, to the received email itself, and returns only text, html and headers', async () => {
    mockAxiosGet.mockResolvedValue({ data: { text: 'Yes', html: '<p>Yes</p>', headers: { 'auto-submitted': 'no' }, attachments: [{ id: 'a' }], to: ['x'] } });
    const svc = await fresh();
    expect(await svc.getReceivedEmailForClassify('em_1')).toEqual({ text: 'Yes', html: '<p>Yes</p>', headers: { 'auto-submitted': 'no' } });
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    expect(mockAxiosGet.mock.calls[0][0]).toBe('https://api.resend.com/emails/receiving/em_1');
    expect(mockAxiosGet.mock.calls[0][1].headers.Authorization).toBe('Bearer test-resend-api-key');
  });

  it('a stranger-written id cannot change the path', async () => {
    mockAxiosGet.mockResolvedValue({ data: {} });
    const svc = await fresh();
    await svc.getReceivedEmailForClassify('../../domains?x=1#y');
    expect(mockAxiosGet.mock.calls[0][0]).toBe('https://api.resend.com/emails/receiving/..%2F..%2Fdomains%3Fx%3D1%23y');
  });

  it('null (no call) with no id or no key', async () => {
    const svc = await fresh();
    expect(await svc.getReceivedEmailForClassify('')).toBeNull();
    mockGetSecret.mockResolvedValue(undefined);
    jest.resetModules();
    const svc2 = await fresh();
    expect(await svc2.getReceivedEmailForClassify('em_1')).toBeNull();
    expect(mockAxiosGet).not.toHaveBeenCalled();
  });

  it('a 404 is null after one call; a 500 is retried, then null', async () => {
    mockAxiosGet.mockRejectedValue({ response: { status: 404 }, message: 'Request failed with status code 404' });
    const svc = await fresh();
    expect(await svc.getReceivedEmailForClassify('em_1')).toBeNull();
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
    mockAxiosGet.mockReset();
    mockAxiosGet.mockRejectedValue({ response: { status: 500 }, message: 'Request failed with status code 500' });
    expect(await svc.getReceivedEmailForClassify('em_1')).toBeNull();
    expect(mockAxiosGet).toHaveBeenCalledTimes(3);
  });

  it('R2-M1: during a burst of 100 classifications a queued send still goes out within about 1 s, and no read is made after its deadline', async () => {
    const reads: Array<{ at: number; deadline: number }> = [];
    const deadlines = new Map<string, number>();
    mockAxiosGet.mockImplementation(async (url: string) => {
      const id = url.split('/').pop()!;
      reads.push({ at: Date.now(), deadline: deadlines.get(id)! });
      return { data: { text: 'x' } };
    });
    let sentAt = 0;
    mockResendSend.mockImplementation(async () => { sentAt = Date.now(); return { data: { id: 'sent' }, error: null }; });
    const svc = await fresh(500); // the real production spacing
    const start = Date.now();
    const burst = Array.from({ length: 100 }, (_, i) => {
      const deadline = start + 2_500;
      deadlines.set(`r${i}`, deadline);
      return svc.getReceivedEmailForClassify(`r${i}`, deadline);
    });
    await new Promise((r) => setTimeout(r, 100));
    const queuedAt = Date.now();
    const send = svc.sendEmail({ from: 'a@example.com', to: 'b@example.com', subject: 'Password reset', html: '<p>x</p>' });
    await send;
    const results = await Promise.all(burst);
    expect(sentAt - queuedAt).toBeLessThan(1_000);
    for (const r of reads) expect(r.at).toBeLessThanOrEqual(r.deadline);
    // Reads take one window at a time and give way: only a handful are made, the rest return null and their replies count.
    expect(reads.length).toBeLessThanOrEqual(6);
    expect(results.filter((r) => r === null).length).toBe(100 - reads.length);
  }, 10_000);

  it('R2-M1: a read is skipped (no call) when a send is queued, or when its deadline has passed', async () => {
    mockAxiosGet.mockResolvedValue({ data: { text: 'x' } });
    let release!: () => void;
    mockResendSend.mockImplementation(() => new Promise((r) => { release = () => r({ data: { id: 's' }, error: null }); }));
    const svc = await fresh(0);
    expect(await svc.getReceivedEmailForClassify('late', Date.now() - 1)).toBeNull();
    const s1 = svc.sendEmail({ from: 'a@example.com', to: 'b@example.com', subject: 'one', html: '<p>x</p>' });
    const s2 = svc.sendEmail({ from: 'a@example.com', to: 'c@example.com', subject: 'two', html: '<p>x</p>' });
    await new Promise((r) => setTimeout(r, 20));
    expect(await svc.getReceivedEmailForClassify('while-queued', Date.now() + 5_000)).toBeNull(); // 'two' waits behind 'one'
    expect(mockAxiosGet).not.toHaveBeenCalled();
    release();
    await new Promise((r) => setTimeout(r, 20));
    release();
    await Promise.all([s1, s2]);
    expect(await svc.getReceivedEmailForClassify('after', Date.now() + 5_000)).toEqual({ text: 'x', html: undefined, headers: undefined });
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
  });

  it('R2-M1: a retry is not made when its backoff would run past the deadline', async () => {
    mockAxiosGet.mockRejectedValue({ response: { status: 500 }, message: 'Request failed with status code 500' });
    const svc = await fresh(0);
    (svc as any).BASE_DELAY = 300;
    expect(await svc.getReceivedEmailForClassify('em_1', Date.now() + 200)).toBeNull();
    expect(mockAxiosGet).toHaveBeenCalledTimes(1);
  });

  it('reads that arrive together are spaced on the send clock', async () => {
    const at: number[] = [];
    mockAxiosGet.mockImplementation(async () => { at.push(Date.now()); return { data: {} }; });
    const svc = await fresh(150);
    await Promise.all([svc.getReceivedEmailForClassify('a'), svc.getReceivedEmailForClassify('b'), svc.getReceivedEmailForClassify('c')]);
    at.sort((x, y) => x - y);
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(140);
    expect(at[2] - at[1]).toBeGreaterThanOrEqual(140);
  });
});
