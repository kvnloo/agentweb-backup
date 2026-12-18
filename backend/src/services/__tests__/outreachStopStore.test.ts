/** ENG-3401: the rows behind a reply stop (sent outreach, the stop per scope and address), against a fake that keeps DynamoDB's conditions. */
jest.mock('../db', () => ({ userDb: { getUserById: jest.fn() }, orgDb: { getOrgMembers: jest.fn() } }));
import { orgDb, userDb } from '../db';
import { bringBackScopes, deleteScopeStops, getActiveStops, getStop, isActive, isOutreachSent, markStop, outreachRecordFailures, recordOutreachSent, resetOutreachRecordFailures, resumeStop, scopeOf, scopesOf, setOutreachStoreClient, stopAddress } from '../outreachStopStore';
import crypto from 'crypto';
/** The stored digest, computed independently of the code under test: a versioned, unkeyed SHA-256. */
const sha = (kind: string, ...parts: string[]) => crypto.createHash('sha256').update(`aw-outreach-${kind}:v1\0${parts.join('\0')}`).digest('hex');
import { fakeOutreachStoreClient, type FakeStoreClient } from './helpers/fakeOutreachStoreClient';

const T = (h: number) => new Date(Date.parse('2026-12-18T00:00:00Z') + h * 3600_000).toISOString();
const PAT = 'pat@acme.com';
let db: FakeStoreClient;
/** Lets detached work (the outreach record) run to its end. */
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); };
/** The stop rows only (each new one is also listed under its scope). */
const stopRows = () => [...db.items.entries()].filter(([k]) => k.startsWith('outreach-stop#'));

beforeEach(() => {
  jest.useFakeTimers({ now: Date.parse(T(100)), doNotFake: ['setImmediate', 'nextTick', 'setTimeout'] });
  db = fakeOutreachStoreClient();
  setOutreachStoreClient(db as any);
  resetOutreachRecordFailures();
  (userDb.getUserById as jest.Mock).mockReset().mockImplementation(async (id: string) => (id === 'owner' || id === 'mate' ? { orgId: 'org1' } : { userId: id }));
});
afterEach(() => { jest.useRealTimers(); setOutreachStoreClient(null); });

describe('scope', () => {
  it('bringing back lifts the organisation\'s scope and the own scope of every current member; a user with none only their own; a member list that fails throws', async () => {
    (orgDb.getOrgMembers as jest.Mock).mockReset().mockResolvedValue([{ userId: 'owner' }, { userId: 'mate' }, { userId: 'joined-later' }]);
    expect((await bringBackScopes(['owner'])).sort()).toEqual(['org:org1', 'user:joined-later', 'user:mate', 'user:owner']);
    expect(orgDb.getOrgMembers).toHaveBeenCalledWith('org1');
    expect(await bringBackScopes(['solo'])).toEqual(['user:solo']);
    (orgDb.getOrgMembers as jest.Mock).mockRejectedValue(new Error('down'));
    await expect(bringBackScopes(['owner'])).rejects.toThrow();
  });

  it('a member of an organisation shares its scope; a user with none has their own', async () => {
    expect(await scopeOf('owner')).toBe('org:org1');
    expect(await scopeOf('mate')).toBe('org:org1');
    expect(await scopeOf('solo')).toBe('user:solo');
  });
  it('a member reads both the organisation\'s stops and their own (written before they joined); writes go to the organisation', async () => {
    expect(await scopesOf(['owner', 'mate'])).toEqual(['org:org1', 'user:owner', 'user:mate']);
    expect(await scopesOf(['solo', undefined])).toEqual(['user:solo']);
    await markStop('user:owner', PAT, { at: T(1), kind: 'replied', replyId: 'old' });
    expect((await getActiveStops(await scopesOf(['owner']), [PAT])).has(PAT)).toBe(true);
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
  it('a recorded Gmail send is outreach to its leads for 90 days, then it is not; one never recorded is not', async () => {
    recordOutreachSent('me@ours.com', 'g1', 'owner', [PAT]);
    await settle();
    expect(await isOutreachSent('me@ours.com', 'g1', 'PAT@acme.com')).toBe(true);
    expect(await isOutreachSent('me@ours.com', 'g2', PAT)).toBe(false);
    expect(await isOutreachSent('other@ours.com', 'g1', PAT)).toBe(false);
    const row = [...db.items.values()][0];
    expect(row).toMatchObject({ userId: 'owner', recipients: [sha('recipient', PAT)] });
    expect(JSON.stringify(row)).not.toContain('acme'); // the lead's address only as a keyed digest
    expect(row.ttl).toBe(Math.floor((Date.now() + 90 * 86_400_000) / 1000));
    jest.setSystemTime(Date.now() + 91 * 86_400_000); // DynamoDB's TTL sweep can lag by days
    expect(await isOutreachSent('me@ours.com', 'g1', PAT)).toBe(false);
  });
  it('only a lead it went to counts: a colleague on Cc who replies to all is not answering outreach; a send with no lead is not recorded', async () => {
    recordOutreachSent('me@ours.com', 'g1', 'owner', [PAT]);
    recordOutreachSent('me@ours.com', 'g2', 'owner', ['not an address']);
    await settle();
    expect(await isOutreachSent('me@ours.com', 'g1', 'boss@acme.com')).toBe(false);
    expect(await isOutreachSent('me@ours.com', 'g1', 'garbage')).toBe(false);
    expect(db.items.size).toBe(1);
  });
  it('a read that fails throws', async () => {
    db.fail.get = { code: 'ProvisionedThroughputExceededException', times: 1 };
    await expect(isOutreachSent('me@ours.com', 'g1', PAT)).rejects.toThrow();
  });
  it('the record is detached: the send never waits for it, a failed one is counted and never thrown', async () => {
    let release!: () => void;
    db.put = () => ({ promise: () => new Promise<void>((r) => { release = r; }) }); // storage that hangs
    expect(recordOutreachSent('me@ours.com', 'g1', 'owner', [PAT])).toBeUndefined(); // returned at once, nothing to await
    release();
    await settle();
    db.put = () => ({ promise: async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); } });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => recordOutreachSent('me@ours.com', 'g2', 'owner', [PAT])).not.toThrow();
    await settle();
    expect(outreachRecordFailures()).toBe(1);
    expect(warn.mock.calls.flat().join(' ')).not.toContain('me@ours.com'); // the name of the error only
    warn.mockRestore();
  });
  it('at most 32 records at once; one more is dropped and counted, not queued', async () => {
    const releases: Array<() => void> = [];
    db.put = () => ({ promise: () => new Promise<void>((r) => { releases.push(r); }) });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < 33; i++) recordOutreachSent('me@ours.com', `g${i}`, 'owner', [PAT]);
    await settle();
    expect(releases).toHaveLength(32);
    expect(outreachRecordFailures()).toBe(1);
    releases.forEach((r) => r());
    await settle();
    recordOutreachSent('me@ours.com', 'g99', 'owner', [PAT]); // room again
    await settle();
    expect(releases).toHaveLength(33);
    warn.mockRestore();
  });
  it('no item carries an attribute that one of the table\'s indexes is keyed on', async () => {
    recordOutreachSent('me@ours.com', 'g1', 'owner', [PAT]);
    await settle();
    await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    await resumeStop((await getStop('org:org1', PAT))!, 'u');
    for (const item of db.items.values()) for (const k of ['listId', 'ownerId', 'kind', 'createdAt', 'active', 'leaseUntil']) expect(item).not.toHaveProperty(k);
  });
  it('a stop row holds no address (its key is a versioned SHA-256 of scope and address), and it does not expire', async () => {
    await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    const [[key, item]] = stopRows();
    expect(key).toBe(`outreach-stop#${sha('stop', 'org:org1', PAT)}|OUTREACH`);
    expect([...db.items.keys()]).toContain(`outreach-scope#${sha('scope', 'org:org1')}|${key.split('|')[0]}`);
    expect(JSON.stringify([...db.items.values()])).not.toContain('acme');
    expect(item).not.toHaveProperty('address');
    expect(item).not.toHaveProperty('ttl');
    await markStop('user:solo', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    expect(stopRows()).toHaveLength(2); // another scope, another key
  });
  it('the stop rows of a scope are listed under it, and go when its account is deleted (other scopes stay; deleting twice is harmless)', async () => {
    await markStop('user:solo', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    await markStop('user:solo', 'sam@acme.com', { at: T(1), kind: 'not_interested', replyId: 'r2' });
    await markStop('user:solo', PAT, { at: T(2), kind: 'replied', replyId: 'r3' }); // an update is not listed twice
    await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    expect(await deleteScopeStops('user:solo')).toBe(2);
    expect(await getStop('user:solo', PAT)).toBeNull();
    expect(await getStop('user:solo', 'sam@acme.com')).toBeNull();
    expect(await getStop('org:org1', PAT)).not.toBeNull();
    expect([...db.items.keys()].filter((k) => k.startsWith('outreach-scope#'))).toHaveLength(1); // the organisation's listing only
    expect(await deleteScopeStops('user:solo')).toBe(0);
    db.fail.query = { code: 'InternalServerError', times: 1 };
    await expect(deleteScopeStops('org:org1')).rejects.toThrow();
  });
  it('deleting an organisation\'s rows drops its members\' cached scope first (even when the delete then fails): nothing here writes to the deleted organisation', async () => {
    expect(await scopeOf('owner')).toBe('org:org1');
    expect(await scopeOf('solo')).toBe('user:solo');
    (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => ({ userId: id })); // the members were taken out of it
    db.fail.query = { code: 'InternalServerError', times: 1 };
    await expect(deleteScopeStops('org:org1')).rejects.toThrow();
    expect(await scopeOf('owner')).toBe('user:owner'); // read again, not the cached organisation
    (userDb.getUserById as jest.Mock).mockClear();
    expect(await scopeOf('solo')).toBe('user:solo');
    expect(userDb.getUserById).not.toHaveBeenCalled(); // another scope's entry stays cached
  });
});

describe('the keys do not depend on the server secret', () => {
  it('a stop written under one JWT secret is still found, and still keeps the person out, after the secret changes', async () => {
    const before = process.env.JWT_SECRET;
    try {
      process.env.JWT_SECRET = 'secret-one';
      await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
      recordOutreachSent('me@ours.com', 'g1', 'owner', [PAT]);
      await settle();
      process.env.JWT_SECRET = 'secret-two-after-rotation';
      expect(await getStop('org:org1', PAT)).toMatchObject({ kind: 'replied' });
      expect(await isOutreachSent('me@ours.com', 'g1', PAT)).toBe(true);
      expect(await deleteScopeStops('org:org1')).toBe(1);
    } finally { process.env.JWT_SECRET = before; }
  });
});

describe('stops', () => {
  const mark = (h: number, kind: 'replied' | 'not_interested' = 'replied', replyId = `r${h}`) => markStop('org:org1', PAT, { at: T(h), kind, replyId });

  it('a first reply stops; the same reply again changes nothing; letter case does not matter', async () => {
    expect(await markStop('org:org1', 'Pat@Acme.com', { at: T(1), kind: 'replied', replyId: 'r1' })).toEqual({ changed: true });
    expect(await mark(1)).toEqual({ changed: false });
    expect(await getStop('org:org1', 'PAT@acme.com')).toMatchObject({ at: T(1), kind: 'replied', replyId: 'r1', rev: 1 });
  });

  it('letters outside A-Z are lower-cased the same way when written and when read', async () => {
    await markStop('org:org1', 'ÅSA@Bolag.se', { at: T(1), kind: 'replied', replyId: 'r1' });
    expect((await getActiveStops(['org:org1'], ['åsa@bolag.se'])).has('åsa@bolag.se')).toBe(true);
    expect(await getStop('org:org1', '<Åsa@BOLAG.se>')).toMatchObject({ kind: 'replied' });
    expect(stopAddress('Åsa@Bolag.se')).toBe('åsa@bolag.se');
  });

  it('only one plain address is a stop address; anything else is none, and is never looked up', () => {
    for (const bad of ['', 'pat', 'Pat <pat@acme.com>', 'a@b, c@d', 'a b@c.d', '"x"@y.z', `${'a'.repeat(320)}@x.com`]) expect(stopAddress(bad)).toBeNull();
    expect(stopAddress('  <Pat@Acme.com>  ')).toBe(PAT);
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
    expect(await mark(1.5, 'not_interested', 'late-read')).toEqual({ changed: false, lifted: true }); // older than the reply the person saw
    expect(isActive(await getStop('org:org1', PAT))).toBe(false);
    expect(await mark(11)).toEqual({ changed: true });
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(11), kind: 'replied' });
    expect(isActive(await getStop('org:org1', PAT))).toBe(true);
  });

  it('a reply the person had not seen stops them again, even when it arrived before they brought them back and is read only after', async () => {
    await mark(1);
    jest.setSystemTime(Date.parse(T(10)));
    await resumeStop((await getStop('org:org1', PAT, true))!, 'person'); // saw the reply of T(1)
    expect(await getStop('org:org1', PAT)).toMatchObject({ seenAt: T(1), resumedAt: T(10) });
    expect(await mark(5, 'replied', 'unseen')).toEqual({ changed: true }); // arrived at T(5), read at T(12)
    expect(isActive(await getStop('org:org1', PAT))).toBe(true);
  });

  it('stopped again after a bring-back: a reply the person had already seen does not change the new stop', async () => {
    await mark(1, 'replied');
    await mark(2, 'replied');
    jest.setSystemTime(Date.parse(T(10)));
    await resumeStop((await getStop('org:org1', PAT, true))!, 'person'); // saw everything up to T(2)
    await mark(11, 'replied');
    const before = await getStop('org:org1', PAT);
    expect(await mark(1.5, 'not_interested', 'old-catch-up')).toEqual({ changed: false, lifted: true });
    expect(await getStop('org:org1', PAT)).toEqual(before); // still "replied", same revision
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
    it('one batch read per 100 addresses; one whole row when two scopes hold one ("not interested" first); brought-back ones are left out', async () => {
      await markStop('org:org1', PAT, { at: T(3), kind: 'replied', replyId: 'a' });
      await markStop('user:solo', PAT, { at: T(1), kind: 'not_interested', replyId: 'b' });
      await markStop('org:org1', 'lee@acme.com', { at: T(1), kind: 'replied', replyId: 'c' });
      await resumeStop((await getStop('org:org1', 'lee@acme.com'))!, 'p');
      const many = Array.from({ length: 120 }, (_, i) => `n${i}@x.com`);
      const found = await getActiveStops(['org:org1', 'user:solo'], [PAT, 'LEE@acme.com', ...many]);
      expect([...found.keys()]).toEqual([PAT]);
      expect(found.get(PAT)).toMatchObject({ scope: 'user:solo', at: T(1), kind: 'not_interested', replyId: 'b' }); // never the time of one row with the kind of the other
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
