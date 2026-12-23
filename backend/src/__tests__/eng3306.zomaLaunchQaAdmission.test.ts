/**
 * ENG-3306 (ENG-2887.1): Zoma launch-QA contract for fresh-account signup admission at the
 * 60-user free-plan boundary, and for error recovery leaving no partial state. Persistence,
 * Slack and the open-tester window are mocked; nothing here touches a real table.
 */
const rows = new Map<string, any>();
const conditional = () => Object.assign(new Error('condition'), { code: 'ConditionalCheckFailedException' });
let failNextUpdate: Error | null = null;
let failNextTransact: Error | null = null;
const mockGet = jest.fn((p: any) => ({ promise: async () => ({ Item: rows.get(p.Key.email) }) }));
const mockUpdate = jest.fn((p: any) => ({ promise: async () => {
  if (failNextUpdate) { const e = failNextUpdate; failNextUpdate = null; throw e; }
  const old = rows.get(p.Key.email) ?? {};
  if (p.ConditionExpression === 'attribute_not_exists(zomaStatus)' && old.zomaStatus) throw conditional();
  rows.set(p.Key.email, { ...old, zomaStatus: p.ExpressionAttributeValues[':pending'] });
} }));
const mockTransact = jest.fn((p: any) => ({ promise: async () => {
  if (failNextTransact) { const e = failNextTransact; failNextTransact = null; throw e; }
  const [counter, admission] = p.TransactItems.map((x: any) => x.Update);
  const count = rows.get(counter.Key.email);
  if (count.approvedCount >= counter.ExpressionAttributeValues[':cap'] || rows.get(admission.Key.email)?.zomaStatus) {
    throw Object.assign(new Error('condition'), { code: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ConditionalCheckFailed' }] });
  }
  rows.set(counter.Key.email, { approvedCount: count.approvedCount + 1 });
  rows.set(admission.Key.email, { zomaStatus: 'approved', approvedBy: admission.ExpressionAttributeValues[':actor'] });
} }));
jest.mock('aws-sdk', () => ({ __esModule: true, default: { config: { update: jest.fn() }, DynamoDB: { DocumentClient: jest.fn(() => ({ get: mockGet, update: mockUpdate, transactWrite: mockTransact })) } } }));
jest.mock('../services/zomaOpenWindow', () => ({ zomaOpenTesterWindowActive: () => false, zomaDatabricksLaunchEnabled: () => false }));
import { admitZoma, admitZomaSignup, setZomaWaitlistSlackPoster, zomaApprovedCount } from '../services/zomaAdmission';

const noInvite = { hasPendingOrgInvite: async () => false };
const counter = () => rows.get('__zoma_free_capacity__').approvedCount;
const slack = jest.fn(async () => undefined);

beforeEach(() => {
  rows.clear();
  rows.set('__zoma_free_capacity__', { approvedCount: 0 });
  delete process.env.ZOMA_FREE_USER_CAP;
  failNextUpdate = null; failNextTransact = null;
  slack.mockReset(); slack.mockResolvedValue(undefined);
  setZomaWaitlistSlackPoster(slack);
  jest.clearAllMocks();
});

describe('fresh-account signup at the 60-user free-plan boundary', () => {
  it('admits a fresh account under the cap and takes exactly one seat', async () => {
    rows.set('__zoma_free_capacity__', { approvedCount: 58 });
    expect(await admitZomaSignup('Fresh@customer.co', noInvite)).toBe('approved');
    expect(counter()).toBe(59);
    expect(rows.get('fresh@customer.co').zomaStatus).toBe('approved');
  });

  it('the 60th fresh signup is admitted; the cap is 60 by default', async () => {
    rows.set('__zoma_free_capacity__', { approvedCount: 59 });
    expect(await admitZomaSignup('sixty@customer.co', noInvite)).toBe('approved');
    expect(await zomaApprovedCount()).toEqual({ approvedCount: 60, capacity: 60 });
  });

  it('at the cap a fresh signup is waitlisted without a seat or a crash, and pings approvers once', async () => {
    rows.set('__zoma_free_capacity__', { approvedCount: 60 });
    expect(await admitZomaSignup('late@customer.co', noInvite)).toBe('waitlisted');
    expect(await admitZomaSignup('late@customer.co', noInvite)).toBe('waitlisted');
    expect(counter()).toBe(60);
    expect(mockTransact).not.toHaveBeenCalled();
    expect(slack).toHaveBeenCalledTimes(1);
  });

  it('over the cap (counter already past it) still waitlists rather than throwing', async () => {
    rows.set('__zoma_free_capacity__', { approvedCount: 75 });
    await expect(admitZomaSignup('over@customer.co', noInvite)).resolves.toBe('waitlisted');
    expect(counter()).toBe(75);
  });

  it('a Slack outage never fails the waitlist decision', async () => {
    rows.set('__zoma_free_capacity__', { approvedCount: 60 });
    slack.mockRejectedValue(new Error('slack down'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await admitZomaSignup('quiet@customer.co', noInvite)).toBe('waitlisted');
    expect(rows.get('quiet@customer.co').zomaStatus).toBe('waitlisted');
  });
});

describe('error recovery leaves no partial or corrupt state', () => {
  it('a provider failure on the seat transaction surfaces and writes neither seat nor decision', async () => {
    failNextTransact = Object.assign(new Error('throttled'), { code: 'ProvisionedThroughputExceededException' });
    await expect(admitZomaSignup('a@customer.co', noInvite)).rejects.toMatchObject({ code: 'ProvisionedThroughputExceededException' });
    expect(counter()).toBe(0);
    expect(rows.has('a@customer.co')).toBe(false);
    // Retry after recovery admits once, with one seat.
    expect(await admitZomaSignup('a@customer.co', noInvite)).toBe('approved');
    expect(counter()).toBe(1);
  });

  it('a non-conditional cancellation reason is not retried as contention', async () => {
    failNextTransact = Object.assign(new Error('cancel'), { code: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ValidationError' }] });
    await expect(admitZoma('b@customer.co')).rejects.toThrow('cancel');
    expect(mockTransact).toHaveBeenCalledTimes(1);
    expect(counter()).toBe(0);
    expect(rows.has('b@customer.co')).toBe(false);
  });

  it('a failed waitlist write surfaces, sends no ping, and leaves no decision', async () => {
    rows.set('__zoma_free_capacity__', { approvedCount: 60 });
    failNextUpdate = Object.assign(new Error('boom'), { code: 'InternalServerError' });
    await expect(admitZomaSignup('c@customer.co', noInvite)).rejects.toThrow('boom');
    expect(rows.has('c@customer.co')).toBe(false);
    expect(slack).not.toHaveBeenCalled();
    expect(await admitZomaSignup('c@customer.co', noInvite)).toBe('waitlisted');
  });

  it('an uninitialized capacity counter fails closed with a structured error and writes nothing', async () => {
    rows.delete('__zoma_free_capacity__');
    await expect(admitZomaSignup('d@customer.co', noInvite)).rejects.toThrow('Zoma capacity counter is not initialized');
    expect(rows.size).toBe(0);
  });

  it('the counter key itself can never be admitted as an email', async () => {
    await expect(admitZoma('__ZOMA_FREE_CAPACITY__')).rejects.toThrow('Invalid admission email');
    expect(counter()).toBe(0);
  });

  it('an org-invite lookup failure is not an exemption: the capped gate still applies', async () => {
    rows.set('__zoma_free_capacity__', { approvedCount: 60 });
    const failing = { hasPendingOrgInvite: async () => { throw new Error('db down'); } };
    expect(await admitZomaSignup('e@customer.co', failing)).toBe('waitlisted');
    expect(counter()).toBe(60);
  });
});
