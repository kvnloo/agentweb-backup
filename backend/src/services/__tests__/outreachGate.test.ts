import { emailTrust, addressTrust } from '../emailTrust';
import { checkOutreach, confirmationMessage, undeliverableMessage, EMPTY_OUTREACH_CHECK } from '../outreachReadiness';
import { domainAgeDays, youngSenderWarning, __resetSenderDomainAgeForTests } from '../senderDomainAge';

const mockTrust = jest.fn();
jest.mock('../contactGuard', () => ({ recipientTrust: (...a: any[]) => mockTrust(...a) }));
const mockGet = jest.fn();
jest.mock('axios', () => ({ __esModule: true, default: { get: (...a: any[]) => mockGet(...a) } }));

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-12-16T12:00:00Z');

describe('emailTrust', () => {
  it.each([
    [{ customFields: { email_validation: { status: 'deliverable' } } }, 'deliverable'],
    [{ customFields: { email_validation: { status: 'undeliverable' } } }, 'undeliverable'],
    [{ customFields: { email_validation: { status: 'risky' } } }, 'risky'],
    [{ customFields: { email_validation: { status: 'unknown' } } }, 'unvalidated'],
    [{ customFields: {} }, 'unvalidated'],
    [{}, 'unvalidated'],
    [null, 'unvalidated'],
    // Words an agent wrote about an address are not evidence.
    [{ notes: 'Sourced & verified via Apollo waterfall', customFields: { email_verification_status: 'High-confidence direct business email (domain matched)', apollo_status: 'verified' } }, 'unvalidated'],
  ])('%j -> %s', (lead, expected) => { expect(emailTrust(lead)).toBe(expected); });

  it('for one address across copies: undeliverable wins, then deliverable, then risky', () => {
    expect(addressTrust(['unvalidated', 'deliverable', 'undeliverable'])).toBe('undeliverable');
    expect(addressTrust(['unvalidated', 'deliverable'])).toBe('deliverable');
    expect(addressTrust(['unvalidated', 'risky'])).toBe('risky');
    expect(addressTrust([])).toBe('unvalidated');
  });
});

describe('domain age and the young-sender warning', () => {
  beforeEach(() => { __resetSenderDomainAgeForTests(); mockGet.mockReset(); });
  const registered = (daysAgo: number) => ({ data: { events: [{ eventAction: 'registration', eventDate: new Date(NOW - daysAgo * DAY).toISOString() }] } });

  it('reads the registration date and counts whole days', async () => {
    mockGet.mockResolvedValue(registered(27));
    expect(await domainAgeDays('heykeensighthealth.com', NOW)).toBe(27);
  });

  it('warns about a 27-day-old domain with no warm-up (the Keensight case), and says how old', async () => {
    mockGet.mockResolvedValue(registered(27));
    const w = await youngSenderWarning('a@heykeensighthealth.com', undefined, NOW);
    expect(w).toContain('heykeensighthealth.com was registered 27 days ago and has no warm-up set');
  });

  it.each([
    ['an old domain', registered(400), undefined, 'a@old.com'],
    ['a warm-up that is set', registered(10), '2026-12-01T00:00:00.000Z', 'a@new.com'],
    ['a free mailbox', registered(1), undefined, 'a@gmail.com'],
    ['a lookup that fails (fails open)', Promise.reject(new Error('rdap down')), undefined, 'a@new.com'],
    ['an answer with no registration date', { data: { events: [] } }, undefined, 'a@new.com'],
    ['no sender at all', registered(1), undefined, undefined],
  ])('says nothing for %s', async (_n, answer, warmup, sender) => {
    mockGet.mockReturnValue(answer);
    expect(await youngSenderWarning(sender as any, warmup as any, NOW)).toBeNull();
  });

  it('asks the registry once a day per domain, and not again for a failure for an hour', async () => {
    mockGet.mockResolvedValue(registered(5));
    await youngSenderWarning('a@x.com', undefined, NOW); await youngSenderWarning('b@x.com', undefined, NOW + 1000);
    expect(mockGet).toHaveBeenCalledTimes(1);
    mockGet.mockReset().mockRejectedValue(new Error('down'));
    await domainAgeDays('y.com', NOW); await domainAgeDays('y.com', NOW + 10 * 60 * 1000);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('never sends a domain that is not a plain hostname to the registry', async () => {
    expect(await youngSenderWarning('a@bad domain/../x', undefined, NOW)).toBeNull();
    expect(await youngSenderWarning('a@evil.com/../../x', undefined, NOW)).toBeNull();
    expect(mockGet).not.toHaveBeenCalled();
  });
});

describe('checkOutreach', () => {
  beforeEach(() => { mockTrust.mockReset(); mockGet.mockReset().mockRejectedValue(new Error('no rdap')); __resetSenderDomainAgeForTests(); });
  const input = { userIds: ['u1'], recipients: ['a@x.com'] };

  it('has nothing to say when no recipient is a lead of ours', async () => {
    mockTrust.mockResolvedValue([]);
    expect(await checkOutreach(input)).toEqual(EMPTY_OUTREACH_CHECK);
  });

  it('a reply inside a thread is not looked at, and does not even read the CRM', async () => {
    expect(await checkOutreach({ ...input, isReply: true })).toEqual(EMPTY_OUTREACH_CHECK);
    expect(mockTrust).not.toHaveBeenCalled();
  });

  it('counts what is unvalidated and risky, and asks for a yes', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'unvalidated' }, { address: 'b@x.com', trust: 'risky' }, { address: 'c@x.com', trust: 'deliverable' }]);
    const c = await checkOutreach(input);
    expect(c).toMatchObject({ leads: 3, unvalidated: ['a@x.com'], risky: ['b@x.com'], undeliverable: [], needsConfirmation: true });
    expect(confirmationMessage(c)).toContain('1 of 3 recipient(s) have no email verification at all; 1 of 3 are marked risky');
  });

  it('all deliverable and a settled sender: no confirmation', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'deliverable' }]);
    expect((await checkOutreach(input)).needsConfirmation).toBe(false);
  });

  it('an undeliverable address is refused, not asked about', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'undeliverable' }, { address: 'b@x.com', trust: 'unvalidated' }]);
    const c = await checkOutreach(input);
    expect(c.undeliverable).toEqual(['a@x.com']);
    expect(c.needsConfirmation).toBe(false);
    expect(undeliverableMessage(c.undeliverable)).toContain('a@x.com was checked by email validation and cannot receive mail');
  });

  it('a young sender domain asks for a yes even when every address is deliverable', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'deliverable' }]);
    mockGet.mockReset().mockResolvedValue({ data: { events: [{ eventAction: 'registration', eventDate: new Date(Date.now() - 27 * DAY).toISOString() }] } });
    const c = await checkOutreach({ ...input, senderEmail: 's@newdomain.com' });
    expect(c.senderWarnings).toHaveLength(1);
    expect(c.needsConfirmation).toBe(true);
  });

  it('lets a failing CRM lookup through to the caller, which refuses the send', async () => {
    mockTrust.mockRejectedValue(new Error('cap'));
    await expect(checkOutreach(input)).rejects.toThrow('cap');
  });
});
