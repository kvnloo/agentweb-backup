import { emailTrust, emailTrustReading, addressTrust, withStoredEmailValidation, validationBoundToOldAddress } from '../emailTrust';
import { checkOutreach, confirmationMessage, undeliverableMessage, outreachGateRefusal, validationLookupFailedMessage, EMPTY_OUTREACH_CHECK } from '../outreachReadiness';
import { domainAgeDays, youngSenderWarning, __resetSenderDomainAgeForTests } from '../senderDomainAge';

const mockTrust = jest.fn();
jest.mock('../contactGuard', () => ({ recipientTrust: (...a: any[]) => mockTrust(...a) }));
const mockStopped = jest.fn();
jest.mock('../outreachStop', () => ({ stoppedRecipients: (...a: any[]) => mockStopped(...a) }));
beforeEach(() => mockStopped.mockReset().mockResolvedValue([]));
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

  it('a result is for the address it checked: a lead edited afterwards is unvalidated again', () => {
    const lead = (email: string, checked?: string) => ({ email, customFields: { email_validation: { status: 'deliverable', ...(checked ? { email: checked } : {}) } } });
    expect(emailTrust(lead('new@x.com', 'old@x.com'))).toBe('unvalidated');
    expect(emailTrust(lead('Same@X.com', 'same@x.com'))).toBe('deliverable'); // case and spaces do not matter
    expect(emailTrust(lead('a@x.com'))).toBe('deliverable'); // a result written before the address was recorded in it
  });

  it('a deliverable on a catch-all domain is only risky (the server accepts anything)', () => {
    expect(emailTrust({ email: 'a@x.com', customFields: { email_validation: { status: 'deliverable', isCatchAll: true } } })).toBe('risky');
    expect(emailTrust({ email: 'a@x.com', customFields: { email_validation: { status: 'deliverable', isCatchAll: false } } })).toBe('deliverable');
  });

  it('for one address across copies the NEWEST result wins; undated ones lose to dated ones; ties are decided by the stricter', () => {
    const r = (trust: any, day?: number) => ({ trust, checkedAt: day === undefined ? undefined : Date.UTC(2026, 11, day) });
    expect(addressTrust([r('undeliverable', 1), r('deliverable', 10)])).toBe('deliverable'); // fixed and revalidated since
    expect(addressTrust([r('deliverable', 1), r('undeliverable', 10)])).toBe('undeliverable');
    expect(addressTrust([r('deliverable'), r('undeliverable', 5)])).toBe('undeliverable');
    expect(addressTrust([r('deliverable', 5), r('undeliverable', 5)])).toBe('undeliverable');
    expect(addressTrust([r('deliverable'), r('risky')])).toBe('risky');
    expect(addressTrust(['unvalidated', 'deliverable'])).toBe('deliverable');
    expect(addressTrust([r('unvalidated', 20), r('deliverable', 1)])).toBe('deliverable'); // "nothing known" carries no date to outvote a result
    expect(addressTrust([])).toBe('unvalidated');
  });

  it('a result dated in the future is not a date (it cannot outvote a real revalidation)', () => {
    const future = { email: 'a@x.com', customFields: { email_validation: { status: 'undeliverable', checkedAt: '2099-01-01T00:00:00Z' } } };
    expect(emailTrustReading(future).checkedAt).toBeUndefined();
    const real = emailTrustReading({ email: 'a@x.com', customFields: { email_validation: { status: 'deliverable', checkedAt: '2026-12-10T00:00:00Z' } } });
    expect(addressTrust([emailTrustReading(future), real])).toBe('deliverable'); // the planted future-dated result no longer outvotes the real, dated revalidation
  });

  it('an address change binds only a result that names no address (so A -> B -> A does not lose the verdict on A)', () => {
    const legacy = { email: 'a@x.com', customFields: { email_validation: { status: 'undeliverable' } } };
    expect(validationBoundToOldAddress(legacy, 'b@x.com')).toEqual({ status: 'undeliverable', email: 'a@x.com' });
    const named = { email: 'b@x.com', customFields: { email_validation: { status: 'undeliverable', email: 'a@x.com' } } };
    expect(validationBoundToOldAddress(named, 'a@x.com')).toBeUndefined(); // already names an address: left alone, so A reads undeliverable again
    expect(emailTrust({ ...named, email: 'a@x.com' })).toBe('undeliverable');
    expect(validationBoundToOldAddress(legacy, 'A@X.com')).toBeUndefined(); // not a change
    expect(validationBoundToOldAddress({ email: '', customFields: legacy.customFields }, 'b@x.com')).toBeUndefined(); // nothing to bind to
    expect(validationBoundToOldAddress({ email: 'a@x.com', customFields: {} }, 'b@x.com')).toBeUndefined(); // no result
  });

  it('a caller can never write or erase the validation result', () => {
    const stored = { email_validation: { status: 'undeliverable' }, note: 'x' };
    expect(withStoredEmailValidation({ email_validation: { status: 'deliverable' }, note: 'y' }, stored)).toEqual({ note: 'y', email_validation: { status: 'undeliverable' } });
    expect(withStoredEmailValidation({ note: 'y' }, stored)).toEqual({ note: 'y' }); // not sent: untouched
    expect(withStoredEmailValidation({ email_validation: { status: 'deliverable' }, note: 'y' }, undefined)).toEqual({ note: 'y' });
    expect(withStoredEmailValidation('not an object', stored)).toBe('not an object');
    expect(emailTrustReading({ email: 'a@x.com', customFields: { email_validation: { status: 'deliverable', checkedAt: '2026-12-01T00:00:00Z' } } }).checkedAt).toBe(Date.parse('2026-12-01T00:00:00Z'));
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

  it('a reply is checked like any other send: the id of an earlier message says nothing about who this one goes to', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'undeliverable' }]);
    const c = await checkOutreach({ ...input, isReply: true } as any);
    expect(c.undeliverable).toEqual(['a@x.com']);
    expect(mockTrust).toHaveBeenCalled();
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

  it('a lead whose address the lookup cannot find (stored as "Name <a@b>") is judged by its own row', async () => {
    mockTrust.mockResolvedValue([]);
    expect((await checkOutreach({ ...input, leadTrust: 'undeliverable' })).undeliverable).toEqual(['a@x.com']);
    expect((await checkOutreach({ ...input, leadTrust: 'unvalidated' })).needsConfirmation).toBe(true);
    expect((await checkOutreach(input))).toEqual(EMPTY_OUTREACH_CHECK); // no row opinion: not a lead of ours, not gated
  });

  it('lets a failing CRM lookup through to the caller, which refuses the send', async () => {
    mockTrust.mockRejectedValue(new Error('cap'));
    await expect(checkOutreach(input)).rejects.toThrow('cap');
  });
});

describe('outreachGateRefusal (what an Emma tool hands back)', () => {
  beforeEach(() => { mockTrust.mockReset(); mockGet.mockReset().mockRejectedValue(new Error('no rdap')); __resetSenderDomainAgeForTests(); jest.spyOn(console, 'warn').mockImplementation(() => undefined); jest.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());
  const input = { userIds: ['u1'], recipients: ['a@x.com'] };

  it('lets a send through when nothing is wrong', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'deliverable' }]);
    expect(await outreachGateRefusal(input, false, { userId: 'u1' })).toBeNull();
  });

  it('refuses an undeliverable address outright, with or without the user\'s yes', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'undeliverable' }]);
    for (const ack of [false, true]) expect(await outreachGateRefusal(input, ack, { userId: 'u1' })).toMatchObject({ success: false, reason: 'undeliverable', code: 409 });
  });

  it('asks (428) with the numbers, and lets the same send through once acknowledged', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'unvalidated' }]);
    expect(await outreachGateRefusal(input, false, { userId: 'u1' })).toMatchObject({ reason: 'needs_confirmation', code: 428, requires_confirmation: true, unvalidated: 1 });
    expect(await outreachGateRefusal(input, true, { userId: 'u1' })).toBeNull();
  });

  it('refuses (503) when the lookup fails, and says so accurately (it is not a do-not-contact failure)', async () => {
    mockTrust.mockRejectedValue(new Error('dynamo'));
    const r = await outreachGateRefusal(input, true, { userId: 'u1' });
    expect(r).toMatchObject({ reason: 'email_validation_unverified', code: 503, error: validationLookupFailedMessage });
    expect(r?.error).not.toMatch(/do-not-contact/);
  });

  it('a warning about the sender alone does not claim the addresses are unverified', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'deliverable' }]);
    mockGet.mockReset().mockResolvedValue({ data: { events: [{ eventAction: 'registration', eventDate: new Date(Date.now() - 27 * DAY).toISOString() }] } });
    const r = await outreachGateRefusal({ ...input, senderEmail: 's@newdomain.com' }, false, { userId: 'u1' });
    expect(r?.error).toContain('was registered 27 days ago');
    expect(r?.error).not.toContain('unverified addresses');
  });

  it("a send to one lead's address judges that address only (o'brien@ also reads as brien@, which may be another lead's)", async () => {
    mockTrust.mockResolvedValue([{ address: "o'brien@x.com", trust: 'deliverable' }, { address: 'brien@x.com', trust: 'undeliverable' }]);
    const exact = await outreachGateRefusal({ ...input, recipients: ["o'brien@x.com"], exactAddress: "O'Brien@x.com" }, false, { userId: 'u1' });
    expect(exact).toBeNull();
    const loose = await outreachGateRefusal({ ...input, recipients: ["o'brien@x.com"] }, false, { userId: 'u1' });
    expect(loose).toMatchObject({ reason: 'undeliverable' });
  });

  it("when the lead's field holds `Pat <dead@lead.com>` (no result for that exact string) every address read out of it is still judged", async () => {
    mockTrust.mockResolvedValue([{ address: 'dead@lead.com', trust: 'undeliverable' }]);
    const r = await outreachGateRefusal({ ...input, recipients: ['Pat <dead@lead.com>'], exactAddress: 'Pat <dead@lead.com>' }, false, { userId: 'u1' });
    expect(r).toMatchObject({ reason: 'undeliverable' });
  });

  it('an unattended run is told there is nobody to ask and not to retry (the yes can never be given there)', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'unvalidated' }]);
    const r = await outreachGateRefusal(input, false, { userId: 'u1', unattended: true });
    expect(r?.error).toMatch(/no user in this run/);
    expect(r?.error).not.toMatch(/acknowledge_unverified=true/);
    const attended = await outreachGateRefusal(input, false, { userId: 'u1' });
    expect(attended?.error).toMatch(/acknowledge_unverified=true/);
  });

  it('every refusal is marked blocked: it declined, the tool did not fail', async () => {
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'undeliverable' }]);
    expect(await outreachGateRefusal(input, false, { userId: 'u1' })).toMatchObject({ success: false, blocked: true });
    mockTrust.mockResolvedValue([{ address: 'a@x.com', trust: 'unvalidated' }]);
    expect(await outreachGateRefusal(input, false, { userId: 'u1' })).toMatchObject({ success: false, blocked: true, reason: 'needs_confirmation' });
    mockTrust.mockRejectedValue(new Error('boom'));
    expect(await outreachGateRefusal(input, false, { userId: 'u1' })).toMatchObject({ success: false, blocked: true, code: 503 });
  });
});

describe('a recipient who replied to our outreach', () => {
  const input = { userIds: ['u1'], recipients: ['a@x.com'] };
  const R = (address: string, kind: 'replied' | 'not_interested' = 'replied') => ({ address, kind });
  beforeEach(() => { mockTrust.mockReset().mockResolvedValue([{ address: 'a@x.com', trust: 'deliverable' }]); jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  it('is refused by default (policy never), with or without the acknowledgement, and the refusal names no other way to reach them', async () => {
    mockStopped.mockResolvedValue([R('a@x.com')]);
    for (const ack of [true, false]) expect(await outreachGateRefusal(input, ack, { userId: 'u1' })).toMatchObject({ success: false, blocked: true, reason: 'replied', code: 409 });
    const error = (await outreachGateRefusal(input, true, {}))!.error;
    expect(error).toBe('Not sent: a@x.com replied to one of your outreach emails, so automated outreach to them is stopped. Do not try to reach them another way. Tell the user. Only a person can bring them back, on the contact page in the CRM.');
    expect(error).not.toMatch(/email tool|reply_to_message_id|send_email|linkedin/i);
    expect(mockStopped).toHaveBeenLastCalledWith(['u1'], ['a@x.com']);
  });

  it('nobody directing the run: the refusal says not to retry', async () => {
    mockStopped.mockResolvedValue([R('a@x.com')]);
    expect((await outreachGateRefusal(input, false, { unattended: true }))!.error).toContain('Nobody is directing this run: do not retry, and report them as not sent.');
    expect((await outreachGateRefusal(input, false, { noUser: true }))!.error).toContain('Nobody is directing this run');
  });

  it('policy directed: somebody who replied may be written to, and the caller is told how many; somebody not interested never, named alone', async () => {
    mockStopped.mockResolvedValue([R('a@x.com')]);
    const directed = { toStopped: 0 };
    expect(await outreachGateRefusal({ ...input, stopPolicy: 'directed' }, false, { directed })).toBeNull();
    expect(directed.toStopped).toBe(1);
    mockStopped.mockResolvedValue([R('a@x.com'), R('b@x.com', 'not_interested')]);
    const refusal = await outreachGateRefusal({ userIds: ['u1'], recipients: ['a@x.com', 'b@x.com'], stopPolicy: 'directed' }, false, { directed: { toStopped: 0 } });
    expect(refusal).toMatchObject({ reason: 'replied', code: 409 });
    expect(refusal!.error).toBe('Not sent: b@x.com said they are not interested, or asked you to stop, so automated outreach to them is stopped. Do not try to reach them another way. Tell the user. Only a person can bring them back, on the contact page in the CRM.');
  });

  it('a check that fails refuses too, whatever the policy', async () => {
    mockStopped.mockRejectedValue(new Error('down'));
    expect(await outreachGateRefusal(input, true, {})).toMatchObject({ reason: 'replied_unverified', code: 503 });
    expect(await outreachGateRefusal({ ...input, stopPolicy: 'directed' }, true, {})).toMatchObject({ reason: 'replied_unverified', code: 503 });
  });

  it('a send to one lead asks only about its own address (o\'brien@ also reads as brien@, which may be somebody else who replied)', async () => {
    mockStopped.mockImplementation(async (_u: any, recipients: string[]) => recipients.filter((r) => ["o'brien@x.com", 'brien@x.com'].includes(r)).map((r) => R(r)));
    expect((await checkOutreach({ userIds: ['u1'], recipients: ["o'brien@x.com"], exactAddress: "O'Brien@x.com" })).stopped).toEqual(["o'brien@x.com"]);
    expect(mockStopped).toHaveBeenLastCalledWith(['u1'], ["o'brien@x.com"]);
    mockStopped.mockResolvedValue([]);
    expect((await checkOutreach({ userIds: ['u1'], recipients: ["o'brien@x.com"], exactAddress: "o'brien@x.com" })).stopped).toBeUndefined();
  });

  it('reads right for one person, for several, and for both kinds', async () => {
    mockStopped.mockResolvedValue([R('a@x.com'), R('b@x.com')]);
    const two = (await outreachGateRefusal({ ...input, recipients: ['a@x.com', 'b@x.com'] }, false, {}))!.error;
    expect(two).toContain('a@x.com, b@x.com replied to one of your outreach emails, so automated outreach to them is stopped.');
    mockStopped.mockResolvedValue([R('a@x.com'), R('b@x.com', 'not_interested')]);
    expect((await outreachGateRefusal({ ...input, recipients: ['a@x.com', 'b@x.com'] }, false, {}))!.error)
      .toContain('a@x.com replied to one of your outreach emails; b@x.com said they are not interested, or asked you to stop, so automated outreach to them is stopped.');
  });
});
