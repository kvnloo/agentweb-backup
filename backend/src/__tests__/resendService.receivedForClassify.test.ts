/**
 * ENG-3401 AR: the reply classifier's read of a received email. One API call (never the attachments call), paced on the send clock, retried on a
 * server error, null when it cannot be read.
 */
export {};

const mockGetSecret = jest.fn();
const mockAxiosGet = jest.fn();

jest.mock('../utils/secretsManager', () => ({ getSecret: (...args: any[]) => mockGetSecret(...args) }));
jest.mock('resend', () => ({ Resend: jest.fn().mockImplementation(() => ({ emails: { send: jest.fn() } })) }));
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
