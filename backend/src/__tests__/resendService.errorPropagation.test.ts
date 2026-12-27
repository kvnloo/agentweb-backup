/**
 * ENG-164 acceptance criterion 2 — Resend failures must SURFACE, not go dark.
 *
 * Contract under test: `resendService.sendEmail` REJECTS on failure. It never
 * resolves `null` for a failed send. Before this fix the service swallowed
 * every error (init failure, exhausted retries, non-retryable API errors) and
 * resolved `null`, so callers could not distinguish "sent" from "silently
 * dropped" — the exact hidden-fallback failure mode the migration off SMTP
 * is meant to eliminate.
 */

export {}; // make this file a module so its mock consts don't collide with resendService.queue.test.ts

const mockGetSecret = jest.fn();
const mockResendSend = jest.fn();

jest.mock('../utils/secretsManager', () => ({
  getSecret: (...args: any[]) => mockGetSecret(...args),
}));

jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({
    emails: {
      send: mockResendSend,
    },
  })),
}));

const baseParams = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'error-propagation-test',
  html: '<p>Test</p>',
};

async function importFreshService() {
  const { resendService } = await import('../services/resendService');
  (resendService as any).MIN_SEND_INTERVAL_MS = 0;
  (resendService as any).BASE_DELAY = 1;
  return resendService;
}

describe('ResendService - error propagation (ENG-164 AC-2)', () => {
  beforeEach(() => {
    jest.resetModules();
    jest.clearAllMocks();
    mockGetSecret.mockResolvedValue('test-resend-api-key');
  });

  it('rejects (does NOT resolve null) when the Resend API fails with 500 on every retry', async () => {
    mockResendSend.mockResolvedValue({
      data: null,
      error: { statusCode: 500, message: 'persistent resend outage' },
    });

    const resendService = await importFreshService();

    await expect(resendService.sendEmail(baseParams)).rejects.toThrow(/Resend API error/);
    // All retries were attempted before giving up loudly.
    expect(mockResendSend).toHaveBeenCalledTimes(3);
  });

  it('rejects immediately on a non-retryable 4xx error without burning retries', async () => {
    mockResendSend.mockResolvedValue({
      data: null,
      error: { statusCode: 422, message: 'invalid from address' },
    });

    const resendService = await importFreshService();

    await expect(resendService.sendEmail(baseParams)).rejects.toThrow(/Resend API error/);
    expect(mockResendSend).toHaveBeenCalledTimes(1);
  });

  it('rejects when the service cannot initialize (missing API key), not null', async () => {
    mockGetSecret.mockResolvedValue(null);

    const resendService = await importFreshService();

    await expect(resendService.sendEmail(baseParams)).rejects.toThrow(/not initialized/i);
    expect(mockResendSend).not.toHaveBeenCalled();
  });

  it('a failed send rejects its own promise but does not break the queue for later sends', async () => {
    mockResendSend
      .mockResolvedValueOnce({
        data: null,
        error: { statusCode: 403, message: 'domain not verified' },
      })
      .mockResolvedValueOnce({
        data: { id: 'second-email-id' },
        error: null,
      });

    const resendService = await importFreshService();

    const [first, second] = await Promise.allSettled([
      resendService.sendEmail({ ...baseParams, subject: 'fails' }),
      resendService.sendEmail({ ...baseParams, subject: 'succeeds' }),
    ]);

    expect(first.status).toBe('rejected');
    expect((first as PromiseRejectedResult).reason.message).toMatch(/Resend API error/);
    expect(second.status).toBe('fulfilled');
    expect((second as PromiseFulfilledResult<any>).value).toEqual({ id: 'second-email-id' });
  });

  it('read/domain helpers keep their legacy no-throw contracts (only sends propagate)', async () => {
    // Greptile P1 on #2111: retryWithBackoff is shared by non-send helpers whose
    // callers branch on null/false/[] — those contracts must not change.
    const resendService = await importFreshService();
    const domainsError = { statusCode: 500, message: 'domains api down' };
    const resendInstance = (await import('resend')).Resend as jest.Mock;

    mockResendSend.mockResolvedValue({ data: null, error: { statusCode: 500, message: 'send down' } });
    resendInstance.mockImplementation(() => ({
      emails: { send: mockResendSend },
      domains: {
        create: jest.fn().mockResolvedValue({ data: null, error: domainsError }),
        get: jest.fn().mockResolvedValue({ data: null, error: domainsError }),
        verify: jest.fn().mockResolvedValue({ data: null, error: domainsError }),
        remove: jest.fn().mockResolvedValue({ data: null, error: domainsError }),
      },
      get: jest.fn().mockResolvedValue({ data: null, error: domainsError }), // the domain list
    }));

    await expect(resendService.verifyDomain('dom-1')).resolves.toBe(false);
    await expect(resendService.removeDomain('dom-1')).resolves.toBe(false);
    // ENG-3401: the list is the exception. "Not in the list" decides who may register a domain, so a list that could not be read is not an empty one.
    await expect(resendService.listDomains()).rejects.toThrow(/Resend domain list error/);
    await expect(resendService.createDomain('example.com')).resolves.toBeNull();
    await expect(resendService.getDomain('dom-1')).resolves.toBeNull();
    // ...while the send path on the very same instance still rejects.
    await expect(resendService.sendEmail(baseParams)).rejects.toThrow(/Resend API error/);
  });

  it('ENG-3401: the domain list is read to its end, and a page that fails fails the list', async () => {
    const resendService = await importFreshService();
    const page = (id: string, has_more: boolean) => ({ data: { data: [{ id, name: `${id}.com`, status: 'verified' }], has_more }, error: null });
    const get = jest.fn().mockResolvedValueOnce(page('d1', true)).mockResolvedValueOnce(page('d2', false));
    ((await import('resend')).Resend as jest.Mock).mockImplementation(() => ({ emails: { send: mockResendSend }, get }));
    expect((await resendService.listDomains()).map((d: any) => d.name)).toEqual(['d1.com', 'd2.com']);
    expect(get).toHaveBeenNthCalledWith(1, '/domains?limit=100');
    expect(get).toHaveBeenNthCalledWith(2, '/domains?limit=100&after=d1');
    get.mockResolvedValueOnce(page('d1', true)).mockResolvedValueOnce({ data: null, error: { statusCode: 400, message: 'bad' } });
    await expect(resendService.listDomains()).rejects.toThrow(/Resend domain list error/);
  });

  it('still resolves with the Resend payload on success', async () => {
    mockResendSend.mockResolvedValue({
      data: { id: 'happy-path-id' },
      error: null,
    });

    const resendService = await importFreshService();

    await expect(resendService.sendEmail(baseParams)).resolves.toEqual({ id: 'happy-path-id' });
  });
});
