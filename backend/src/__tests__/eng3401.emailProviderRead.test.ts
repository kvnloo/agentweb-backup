/**
 * ENG-3401: a read from the email provider that fails, takes too long, or cannot start because the provider's key cannot be fetched gives the one answer the
 * domain routes share (503 resend_unavailable). The routes themselves: eng3401.emailDomainTakeUp.test.ts.
 */
jest.mock('../utils/secretsManager', () => ({ getSecret: jest.fn(async () => { throw new Error('AccessDeniedException'); }) }));

import { readEmailProvider, EmailDomainRefusedError, emailProviderUnavailable } from '../services/emailDomainRegistration';
import { resendService } from '../services/resendService';

const UNAVAILABLE = { status: 503, code: 'resend_unavailable', message: 'Could not read the domain list from the email provider, so nothing was changed. Try again.' };

describe('reading the email provider', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

  it('answers what the provider answered', async () => {
    await expect(readEmailProvider('the domain list', async () => ['x'])).resolves.toEqual(['x']);
  });

  it('a read that fails is the provider being unavailable', async () => {
    await expect(readEmailProvider('the domain list', async () => { throw new Error('ECONNRESET'); })).rejects.toMatchObject(UNAVAILABLE);
  });

  it('a read that takes more than 20 seconds is the provider being unavailable', async () => {
    jest.useFakeTimers();
    const read = readEmailProvider('the domain list', () => new Promise(() => {}));
    const outcome = read.then(() => 'answered', (e) => e);
    await jest.advanceTimersByTimeAsync(19 * 1000);
    let settled = false;
    void outcome.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1001);
    const e = await outcome;
    expect(e).toBeInstanceOf(EmailDomainRefusedError);
    expect(e).toMatchObject(UNAVAILABLE);
  });

  it('when the provider key cannot be fetched, the list read throws and a domain read answers nothing, both of which the routes answer 503', async () => {
    await expect(resendService.listDomains()).rejects.toThrow(/Resend service not initialized/);
    await expect(resendService.getDomain('d1')).resolves.toBeNull();
    await expect(readEmailProvider('the domain list', () => resendService.listDomains())).rejects.toMatchObject(UNAVAILABLE);
  });

  it('is one answer, shared', () => {
    expect(emailProviderUnavailable()).toMatchObject(UNAVAILABLE);
  });
});
