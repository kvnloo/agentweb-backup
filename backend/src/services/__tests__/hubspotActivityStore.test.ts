/**
 * The store the activity sync's idempotency rests on, run against the repo's in-memory DynamoDB (real condition and update expressions, all-or-nothing
 * transactions): one admission per event, one lease at a time, conditional finish / reschedule, token locks that outlast nothing, the hold check
 * made before every write, TTLs, and the TransactionConflict two instances can get.
 */
import { InMemoryDynamo } from '../../__tests__/helpers/inMemoryDynamo';
import {
  claimActivity, confirmHold, deferActivity, dueActivities, enqueueActivity, eventIdOf, finishActivity, LEDGER_DAYS, lockContact, lockPerson, QUEUE_DAYS,
  QUEUE_PK, rescheduleActivity, saveProgress, setActivityStoreClient,
} from '../hubspotActivityStore';
import { SMARTLEAD_PUSH_RUNS_TABLE } from '../smartleadPushRunDb';

const T = SMARTLEAD_PUSH_RUNS_TABLE;
const payload = { kind: 'replied' as const, userId: 'u1', scope: 'user:u1', address: 'pat@clinic.com', at: '2027-01-15T10:00:00.000Z', text: 'x'.repeat(20_000), askedToStop: true };
let fake: InMemoryDynamo;
const row = (pk: string, sk: string) => fake.items(T).find((i) => i.pk === pk && i.sk === sk);

beforeEach(() => {
  fake = new InMemoryDynamo({ [T]: { hash: 'pk', range: 'sk' } });
  setActivityStoreClient(new (fake.documentClient as any)());
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { setActivityStoreClient(null); jest.restoreAllMocks(); });

describe('admission', () => {
  it('writes the ledger and the work item together, once; the same event again is a duplicate; TTLs 180 and 30 days; no address in a key', async () => {
    const now = Date.parse('2027-01-15T10:00:00Z');
    const a = await enqueueActivity('reply|user:u1|pat@clinic.com|reply:gmail:1', payload, now);
    const b = await enqueueActivity('reply|user:u1|pat@clinic.com|reply:gmail:1', payload, now);
    expect([a.admitted, b.admitted]).toEqual([true, false]);
    const ledger = row(`hubspot-activity#${a.id}`, 'EVENT')!;
    const work = row(QUEUE_PK, a.id)!;
    expect(ledger.ttl).toBe(Math.floor(now / 1000) + LEDGER_DAYS * 86_400);
    expect(LEDGER_DAYS).toBe(180);
    expect(work.ttl).toBe(Math.floor(now / 1000) + QUEUE_DAYS * 86_400);
    expect(work).toMatchObject({ evKind: 'replied', askedStop: true, tries: 0 });
    expect(work.text).toHaveLength(8000);
    expect(fake.items(T).map((i) => `${i.pk}${i.sk}`).join()).not.toContain('pat@clinic.com');
    for (const i of fake.items(T)) for (const k of ['listId', 'ownerId', 'kind', 'createdAt', 'active', 'leaseUntil']) expect(i).not.toHaveProperty(k);
  });

  it('a duplicate whose work item already finished is still refused (the ledger outlives it)', async () => {
    const { id } = await enqueueActivity('k', payload);
    const item = await claimActivity(id, 60_000);
    await finishActivity(id, 'done', {}, item!.claimedUntil);
    expect(row(QUEUE_PK, id)).toBeUndefined();
    expect((await enqueueActivity('k', payload)).admitted).toBe(false);
    expect(row(`hubspot-activity#${id}`, 'EVENT')).toMatchObject({ outcome: 'done' });
  });

  it('TransactionConflict (two instances at once): retried, then not admitted here, never thrown; reasons read from the message too', async () => {
    const conflict = Object.assign(new Error('Transaction cancelled, please refer cancellation reasons for specific reasons [TransactionConflict, None]'), { code: 'TransactionCanceledException' });
    const transactWrite = jest.fn(() => ({ promise: async () => { throw conflict; } }));
    setActivityStoreClient({ transactWrite } as any);
    expect(await enqueueActivity('k', payload)).toEqual({ admitted: false, id: eventIdOf('k') });
    expect(transactWrite).toHaveBeenCalledTimes(3);
    const ccfInMessage = Object.assign(new Error('Transaction cancelled, please refer cancellation reasons for specific reasons [ConditionalCheckFailed, None]'), { code: 'TransactionCanceledException' });
    setActivityStoreClient({ transactWrite: () => ({ promise: async () => { throw ccfInMessage; } }) } as any);
    expect((await enqueueActivity('k', payload)).admitted).toBe(false);
  });

  it('any other storage failure is thrown (the hook counts it)', async () => {
    setActivityStoreClient({ transactWrite: () => ({ promise: async () => { throw Object.assign(new Error('x'), { code: 'TransactionCanceledException', CancellationReasons: [{ Code: 'ThrottlingError' }] }); } }) } as any);
    await expect(enqueueActivity('k', payload)).rejects.toThrow();
  });
});

describe('lease', () => {
  it('one holder at a time; a try is counted; the lease can be taken again only after it ends', async () => {
    const { id } = await enqueueActivity('k', payload, 1_000);
    const first = await claimActivity(id, 60_000, 2_000);
    expect(first).toMatchObject({ tries: 1, claimedUntil: 62_000, askedToStop: true });
    expect(await claimActivity(id, 60_000, 30_000)).toBeNull();
    expect(await claimActivity(id, 60_000, 62_001)).toMatchObject({ tries: 2, claimedUntil: 122_001 });
  });

  it('finish, reschedule and defer act only for the holder whose claim is still on the item', async () => {
    const { id } = await enqueueActivity('k', payload, 1_000);
    const old = await claimActivity(id, 60_000, 2_000);
    const now = await claimActivity(id, 60_000, 70_000); // the old lease ran out; another instance took it
    await rescheduleActivity(id, 999_999, 'late', old!.claimedUntil);
    await finishActivity(id, 'done', {}, old!.claimedUntil);
    expect(row(QUEUE_PK, id)).toMatchObject({ claimedUntil: now!.claimedUntil }); // untouched by the old holder
    await rescheduleActivity(id, 80_000, 'hubspot_unavailable', now!.claimedUntil);
    expect(row(QUEUE_PK, id)).toMatchObject({ nextAttemptAt: 80_000, lastError: 'hubspot_unavailable' });
    expect(row(QUEUE_PK, id)!.claimedUntil).toBeUndefined();
  });

  it('r2-1: a deadline reschedule counts the deadline (read back on the next claim); an ordinary reschedule does not', async () => {
    const { id } = await enqueueActivity('k', payload, 1_000);
    let item = await claimActivity(id, 60_000, 2_000);
    await rescheduleActivity(id, 3_000, 'deadline', item!.claimedUntil, { countDeadline: true });
    item = await claimActivity(id, 60_000, 4_000);
    expect(item).toMatchObject({ deadlines: 1 });
    await rescheduleActivity(id, 5_000, 'deadline', item!.claimedUntil, { countDeadline: true });
    item = await claimActivity(id, 60_000, 6_000);
    expect(item).toMatchObject({ deadlines: 2 });
    await rescheduleActivity(id, 7_000, 'hubspot_unavailable', item!.claimedUntil);
    expect(await claimActivity(id, 60_000, 8_000)).toMatchObject({ deadlines: 2 });
  });

  it('defer gives the try back, conditionally (request shape: the in-memory store has no "a - b")', async () => {
    const update = jest.fn(() => ({ promise: async () => ({}) }));
    setActivityStoreClient({ update } as any);
    await deferActivity('id1', 5_000, 'lock_busy', 4_242);
    expect((update.mock.calls[0] as any[])[0]).toMatchObject({
      UpdateExpression: 'SET nextAttemptAt = :next, lastError = :why, tries = tries - :one REMOVE claimedUntil',
      ConditionExpression: 'attribute_exists(pk) AND claimedUntil = :cu',
      ExpressionAttributeValues: { ':next': 5_000, ':why': 'lock_busy', ':one': 1, ':cu': 4_242 },
    });
  });

  it('progress: the attempt flag is set and cleared; a finished item is not resurrected', async () => {
    const { id } = await enqueueActivity('k', payload);
    await saveProgress(id, { statusDone: true, timelineAttempted: true });
    expect(row(QUEUE_PK, id)).toMatchObject({ statusDone: true, timelineAttempted: true });
    await saveProgress(id, { timelineAttempted: false });
    expect(row(QUEUE_PK, id)!.timelineAttempted).toBeUndefined();
    await finishActivity(id, 'done');
    await saveProgress(id, { timelineId: 'e1' });
    expect(row(QUEUE_PK, id)).toBeUndefined();
  });

  it('due work: unleased and due only (request shape: the in-memory store has no FilterExpression)', async () => {
    const query = jest.fn(() => ({ promise: async () => ({ Items: [{ sk: 'a', evKind: 'sent', userId: 'u', scope: 's', address: 'x@y.z', at: 't', nextAttemptAt: 5 }, { sk: 'bad' }] }) }));
    setActivityStoreClient({ query } as any);
    expect((await dueActivities(10, 100)).map((q) => q.id)).toEqual(['a']);
    expect((query.mock.calls[0] as any[])[0]).toMatchObject({ FilterExpression: 'nextAttemptAt <= :now AND (attribute_not_exists(claimedUntil) OR claimedUntil < :now)' });
  });
});

describe('locks and the hold check', () => {
  it('a person or a contact is locked once; an expired lock can be taken; release removes only our own lock', async () => {
    const a = await lockPerson('user:u1', 'pat@clinic.com', 150_000, 1_000);
    expect(a).toMatchObject({ until: 151_000 });
    expect(await lockPerson('user:u1', 'pat@clinic.com', 150_000, 2_000)).toBeNull();
    const b = await lockPerson('user:u1', 'pat@clinic.com', 150_000, 151_001); // a's ran out
    expect(b).not.toBeNull();
    await a!.release(); // not a's any more: refused, b's stays
    expect(await lockPerson('user:u1', 'pat@clinic.com', 150_000, 160_000)).toBeNull();
    await b!.release();
    expect(await lockPerson('user:u1', 'pat@clinic.com', 150_000, 160_000)).not.toBeNull();
    // A contact lock is a separate key: the same contact through two addresses shares it.
    const c = await lockContact('portal:1', 'c1', 150_000, 1_000);
    expect(c).not.toBeNull();
    expect(await lockContact('portal:1', 'c1', 150_000, 2_000)).toBeNull();
    expect(await lockContact('portal:2', 'c1', 150_000, 2_000)).not.toBeNull();
  });

  it('confirmHold: true while the claim and every lock are ours; false once any is lost or expired', async () => {
    const { id } = await enqueueActivity('k', payload, 1_000);
    const item = await claimActivity(id, 120_000, 2_000);
    const person = await lockPerson('user:u1', 'pat@clinic.com', 150_000, 2_000);
    const contact = await lockContact('portal:1', 'c1', 150_000, 2_000);
    expect(await confirmHold(id, item!.claimedUntil, [person!, contact!], 50_000)).toBe(true);
    expect(await confirmHold(id, item!.claimedUntil, [person!, contact!], 130_000)).toBe(false); // the lease ran out
    // Another holder took the contact lock after ours expired.
    expect(await lockContact('portal:1', 'c1', 150_000, 152_001)).not.toBeNull();
    expect(await confirmHold(id, item!.claimedUntil, [person!, contact!], 50_000)).toBe(false);
    // Another instance re-claimed the item.
    const again = await claimActivity(id, 120_000, 122_001);
    expect(await confirmHold(id, item!.claimedUntil, [person!], 50_000)).toBe(false);
    expect(await confirmHold(id, again!.claimedUntil, [], 130_000)).toBe(true);
  });
});
