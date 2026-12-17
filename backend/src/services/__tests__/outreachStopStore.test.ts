/** ENG-3401: the rows behind a reply stop (sent outreach, the stop per organisation and address, an agent's one answer), against a fake that keeps DynamoDB's conditions. */
jest.mock('../db', () => ({ userDb: { getUserById: jest.fn() } }));
import { userDb } from '../db';
import { claimAnswer, getActiveStops, getStop, isActive, isOutreachSent, markStop, recordOutreachSent, releaseAnswer, resumeStop, scopeOf, setOutreachStoreClient } from '../outreachStopStore';
import { fakeOutreachStoreClient, type FakeStoreClient } from './helpers/fakeOutreachStoreClient';

const T = (h: number) => new Date(Date.parse('2026-12-18T00:00:00Z') + h * 3600_000).toISOString();
const PAT = 'pat@acme.com';
let db: FakeStoreClient;

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(T(100)), doNotFake: ['setImmediate', 'nextTick', 'setTimeout'] });
  db = fakeOutreachStoreClient();
  setOutreachStoreClient(db as any);
  (userDb.getUserById as jest.Mock).mockReset().mockImplementation(async (id: string) => (id === 'owner' || id === 'mate' ? { orgId: 'org1' } : { userId: id }));
});
afterEach(() => { jest.useRealTimers(); setOutreachStoreClient(null); });

describe('scope', () => {
  it('a member of an organisation shares its scope; a user with none has their own', async () => {
    expect(await scopeOf('owner')).toBe('org:org1');
    expect(await scopeOf('mate')).toBe('org:org1');
    expect(await scopeOf('solo')).toBe('user:solo');
  });
  it('is read once a minute; a failed read is not kept', async () => {
    await scopeOf('owner'); await scopeOf('owner');
    expect(userDb.getUserById).toHaveBeenCalledTimes(1);
    (userDb.getUserById as jest.Mock).mockRejectedValueOnce(new Error('down'));
    await expect(scopeOf('x')).rejects.toThrow('down');
    expect(await scopeOf('x')).toBe('user:x');
  });
});

describe('outreach sends', () => {
  it('a recorded Gmail send is outreach for 90 days, then it is not; one never recorded is not', async () => {
    await recordOutreachSent('me@ours.com', 'g1', 'owner');
    expect(await isOutreachSent('me@ours.com', 'g1')).toBe(true);
    expect(await isOutreachSent('me@ours.com', 'g2')).toBe(false);
    expect(await isOutreachSent('other@ours.com', 'g1')).toBe(false);
    const row = [...db.items.values()][0];
    expect(row).toMatchObject({ purpose: 'outreach', userId: 'owner' });
    expect(row.ttl).toBe(Math.floor((Date.now() + 90 * 86_400_000) / 1000));
    jest.setSystemTime(Date.now() + 91 * 86_400_000); // DynamoDB's TTL sweep can lag by days
    expect(await isOutreachSent('me@ours.com', 'g1')).toBe(false);
  });
  it('a read that fails throws', async () => {
    db.fail.get = { code: 'ProvisionedThroughputExceededException', times: 1 };
    await expect(isOutreachSent('me@ours.com', 'g1')).rejects.toThrow();
  });
  it('no item carries an attribute that one of the table\'s indexes is keyed on', async () => {
    await recordOutreachSent('me@ours.com', 'g1', 'owner');
    await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    await resumeStop((await getStop('org:org1', PAT))!, 'u');
    await claimAnswer('me@ours.com', 'm1');
    for (const item of db.items.values()) for (const k of ['listId', 'ownerId', 'kind', 'createdAt', 'active', 'leaseUntil']) expect(item).not.toHaveProperty(k);
  });
});

describe('stops', () => {
  const mark = (h: number, kind: 'replied' | 'not_interested' = 'replied', replyId = `r${h}`) => markStop('org:org1', PAT, { at: T(h), kind, replyId });

  it('a first reply stops; the same reply again changes nothing; letter case does not matter', async () => {
    expect(await markStop('org:org1', 'Pat@Acme.com', { at: T(1), kind: 'replied', replyId: 'r1' })).toEqual({ changed: true });
    expect(await mark(1)).toEqual({ changed: false });
    expect(await getStop('org:org1', 'PAT@acme.com')).toMatchObject({ at: T(1), kind: 'replied', replyId: 'r1', rev: 1 });
  });

  it('"not interested" is never softened by a later or an earlier reply, and the time is the latest', async () => {
    await mark(1, 'not_interested');
    await mark(5, 'replied');
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(5), kind: 'not_interested' });
    await mark(3, 'replied');
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(5), kind: 'not_interested', rev: 2 });
  });

  it('after a person brings them back: a reply from before (read again by a catch-up) changes nothing; a new one stops them again, with its own kind only', async () => {
    await mark(1, 'not_interested');
    await mark(2, 'replied');
    jest.setSystemTime(Date.parse(T(10)));
    expect(await resumeStop((await getStop('org:org1', PAT, true))!, 'person')).toBe(true);
    expect(isActive(await getStop('org:org1', PAT))).toBe(false);
    expect(await mark(2)).toEqual({ changed: false, lifted: true });
    expect(await mark(4, 'not_interested', 'late-read')).toEqual({ changed: false, lifted: true }); // arrived before the bring-back
    expect(isActive(await getStop('org:org1', PAT))).toBe(false);
    expect(await mark(11)).toEqual({ changed: true });
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(11), kind: 'replied' });
    expect(isActive(await getStop('org:org1', PAT))).toBe(true);
  });

  it('a reply recorded between reading the stop and bringing them back wins', async () => {
    await mark(1);
    const read = (await getStop('org:org1', PAT, true))!;
    await mark(2);
    expect(await resumeStop(read, 'person')).toBe(false);
    expect(isActive(await getStop('org:org1', PAT))).toBe(true);
  });

  it('two instances recording at once both land: the stronger kind and the later time', async () => {
    await Promise.all([mark(1, 'not_interested'), mark(2, 'replied')]);
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(2), kind: 'not_interested' });
  });

  it('an address with a # in it is kept apart from the next key part', async () => {
    await markStop('org:org1', 'a#b@acme.com', { at: T(1), kind: 'replied', replyId: 'r' });
    expect(await getStop('org:org1', 'a#b@acme.com')).toMatchObject({ address: 'a#b@acme.com' });
    expect(await getStop('org:org1', 'a')).toBeNull();
  });

  it('a stored value that cannot be read is the stronger, active stop', () => {
    expect(isActive({ scope: 's', address: 'a', at: 'garbage', kind: 'not_interested', replyId: '', rev: 1, resumedAt: T(1) })).toBe(true);
  });

  describe('many at once', () => {
    it('one batch read per 100 addresses; the strongest and latest when two scopes hold one; brought-back ones are left out', async () => {
      await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'a' });
      await markStop('user:solo', PAT, { at: T(3), kind: 'not_interested', replyId: 'b' });
      await markStop('org:org1', 'lee@acme.com', { at: T(1), kind: 'replied', replyId: 'c' });
      await resumeStop((await getStop('org:org1', 'lee@acme.com'))!, 'p');
      const many = Array.from({ length: 120 }, (_, i) => `n${i}@x.com`);
      const found = await getActiveStops(['org:org1', 'user:solo'], [PAT, 'LEE@acme.com', ...many]);
      expect([...found.keys()]).toEqual([PAT]);
      expect(found.get(PAT)).toMatchObject({ at: T(3), kind: 'not_interested' });
      expect(db.calls.batchGet).toBe(3); // 244 keys
    });
    it('keys DynamoDB leaves unprocessed are read again; left unprocessed for good, it throws', async () => {
      await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'a' });
      db.unprocessedRounds = 2;
      expect((await getActiveStops(['org:org1'], [PAT])).has(PAT)).toBe(true);
      db.unprocessedRounds = 10;
      await expect(getActiveStops(['org:org1'], [PAT])).rejects.toThrow('keys left unread');
    });
    it('where the role may not batch-read, each key is read on its own; any other failure throws', async () => {
      await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'a' });
      db.fail.batchGet = { code: 'AccessDeniedException', times: 1 };
      expect((await getActiveStops(['org:org1'], [PAT, 'x@y.com'])).has(PAT)).toBe(true);
      db.fail.batchGet = { code: 'ThrottlingException', times: 1 };
      await expect(getActiveStops(['org:org1'], [PAT])).rejects.toThrow();
    });
  });
});

describe('answers', () => {
  it('an agent may answer one message once; a send that did not go out frees it again', async () => {
    expect(await claimAnswer('me@ours.com', 'm1')).toBe(true);
    expect(await claimAnswer('me@ours.com', 'm1')).toBe(false);
    expect(await claimAnswer('me@ours.com', 'm2')).toBe(true);
    await releaseAnswer('me@ours.com', 'm1');
    expect(await claimAnswer('me@ours.com', 'm1')).toBe(true);
  });
});
