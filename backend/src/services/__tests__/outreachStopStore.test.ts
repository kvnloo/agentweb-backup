/** ENG-3401: the rows behind a reply stop (sent outreach, the stop per scope and address), against a fake that keeps DynamoDB's conditions. */
jest.mock('../db', () => ({ userDb: { getUserById: jest.fn() }, orgDb: { getOrgMembers: jest.fn() } }));
import { orgDb, userDb } from '../db';
import { bringBackScopes, deleteScopeStops, getActiveStops, getStop, getStopAudit, isActive, isOutreachSent, markStop, outreachRecordFailures, recordOutreachSent, resetOutreachRecordFailures, resumeStop, scopeOf, scopesOf, setOutreachStoreClient, stopAddress } from '../outreachStopStore';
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
    expect([...db.items.keys()].filter((k) => k.startsWith('outreach-scope#'))).toHaveLength(2); // the organisation's listings only (its stop row and, B1-S, its history)
    expect([...db.items.keys()].filter((k) => k.startsWith('outreach-stop-audit#'))).toHaveLength(1); // B1-S: the user's history went with its rows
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

describe('ENG-3401 B1-S: stop kinds, where a reply came from, and the history of a stop', () => {
  const mark = (h: number, kind: 'replied' | 'not_interested' | 'asked_to_stop' = 'replied', replyId = `r${h}`, meta = {}) => markStop('org:org1', PAT, { at: T(h), kind, replyId, ...meta });
  const audit = () => [...db.items.values()].filter((i) => String(i.pk).startsWith('outreach-stop-audit#'));

  it('test 2: asked_to_stop, then a later plain reply: stays asked_to_stop (the time moves on)', async () => {
    await mark(1, 'asked_to_stop');
    await mark(5, 'replied');
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(5), kind: 'asked_to_stop' });
    await mark(6, 'not_interested');
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(6), kind: 'asked_to_stop' });
  });

  it('test 3: replied, then not interested: not_interested; then asked to stop (even an earlier reply read late): asked_to_stop', async () => {
    await mark(1, 'replied');
    await mark(2, 'not_interested');
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(2), kind: 'not_interested' });
    await mark(1.5, 'asked_to_stop', 'late');
    expect(await getStop('org:org1', PAT)).toMatchObject({ at: T(2), kind: 'asked_to_stop', replyId: 'r2' });
  });

  it('test 4: a stored kind that is not one of the three (a later version, garbage, none) is read as asked_to_stop, the strongest', async () => {
    await mark(1, 'replied');
    const [[key, row]] = stopRows();
    for (const stored of ['called_us_names', '', undefined, 7]) {
      db.items.set(key, { ...row, stopKind: stored });
      expect(await getStop('org:org1', PAT)).toMatchObject({ kind: 'asked_to_stop' });
    }
  });

  it('of two scopes in force, the stronger kind decides (asked_to_stop over a later not_interested)', async () => {
    await markStop('org:org1', PAT, { at: T(5), kind: 'not_interested', replyId: 'a' });
    await markStop('user:solo', PAT, { at: T(1), kind: 'asked_to_stop', replyId: 'b' });
    expect((await getActiveStops(['org:org1', 'user:solo'], [PAT])).get(PAT)).toMatchObject({ scope: 'user:solo', kind: 'asked_to_stop' });
  });

  it('the row keeps where its latest reply came from; an earlier reply read late does not replace it', async () => {
    await mark(1, 'replied', 'r1', { channel: 'gmail', viaAccount: 'me@ours.com', repliedToUserId: 'owner', answeredEnrollmentId: 'e1', classifierVersion: 'v2-2026-12' });
    expect(await getStop('org:org1', PAT)).toMatchObject({ channel: 'gmail', viaAccount: 'me@ours.com', repliedToUserId: 'owner', answeredEnrollmentId: 'e1', classifierVersion: 'v2-2026-12' });
    await mark(0.5, 'not_interested', 'early', { channel: 'outlook', viaAccount: 'other', repliedToUserId: 'mate' });
    expect(await getStop('org:org1', PAT)).toMatchObject({ kind: 'not_interested', replyId: 'r1', channel: 'gmail', viaAccount: 'me@ours.com', repliedToUserId: 'owner' });
    await mark(3, 'replied', 'r3', { channel: 'outlook', repliedToUserId: 'mate' });
    const row = await getStop('org:org1', PAT);
    expect(row).toMatchObject({ replyId: 'r3', channel: 'outlook', repliedToUserId: 'mate' });
    expect(row).not.toHaveProperty('viaAccount'); // the meta of one reply, never a mix of two
    expect(row).not.toHaveProperty('answeredEnrollmentId');
  });

  it('every reply that counts is in the history (stopped; restopped after a bring-back), once, before the row; a bring-back too', async () => {
    await mark(1, 'replied', 'r1', { classifierVersion: 'v2-2026-12' });
    await mark(1, 'replied', 'r1'); // the same reply read again
    jest.setSystemTime(Date.parse(T(101)));
    await mark(0.5, 'replied', 'early'); // changes nothing on the row, but it is a reply: B5 must see it
    jest.setSystemTime(Date.parse(T(110)));
    expect(await resumeStop((await getStop('org:org1', PAT, true))!, 'person-1')).toBe(true);
    await mark(0.7, 'replied', 'seen'); // part of what the person saw: not a new stop, not in the history
    jest.setSystemTime(Date.parse(T(112)));
    await mark(11, 'asked_to_stop', 'r11');
    const history = await getStopAudit('org:org1', PAT);
    expect(history.map((h) => [h.event, h.replyId ?? h.by])).toEqual([['stopped', 'r1'], ['stopped', 'early'], ['brought_back', 'person-1'], ['restopped', 'r11']]);
    expect(history[0]).toMatchObject({ replyAt: T(1), classifierVersion: 'v2-2026-12', rev: 1 });
    expect(history[1]).toMatchObject({ rev: 1 }); // the row did not change
    expect(history[2]).toMatchObject({ via: 'session', rev: 2 });
    expect(history[3]).toMatchObject({ replyAt: T(11), rev: 3 });
    expect(audit()).toHaveLength(4);
    expect(JSON.stringify(audit())).not.toContain('acme'); // no address in the history either
  });

  it('a history entry that cannot be written fails the record: the row is not written, and the next try writes both (once)', async () => {
    db.fail.put = { code: 'InternalServerError', times: 1 };
    await expect(mark(1)).rejects.toThrow();
    expect(stopRows()).toHaveLength(0);
    expect(await mark(1)).toEqual({ changed: true });
    expect(audit()).toHaveLength(1);
  });

  it('a bring-back whose history cannot be written is refused (throws, the stop stays); one that loses a race takes its history entry back', async () => {
    await mark(1);
    db.fail.put = { code: 'InternalServerError', times: 1 };
    await expect(resumeStop((await getStop('org:org1', PAT, true))!, 'p')).rejects.toThrow();
    expect(isActive(await getStop('org:org1', PAT))).toBe(true);
    const read = (await getStop('org:org1', PAT, true))!;
    await mark(2);
    expect(await resumeStop(read, 'p')).toBe(false);
    expect((await getStopAudit('org:org1', PAT)).map((h) => h.event)).toEqual(['stopped', 'stopped']);
  });

  it('a bring-back by an admin restore names its way in', async () => {
    await mark(1);
    await resumeStop((await getStop('org:org1', PAT, true))!, 'admin-1', 'admin_restore');
    expect((await getStopAudit('org:org1', PAT)).pop()).toMatchObject({ event: 'brought_back', by: 'admin-1', via: 'admin_restore' });
  });

  it('test 7: deleting the scope removes its stop rows, their history and the listings; another scope keeps all of its own', async () => {
    await markStop('user:solo', PAT, { at: T(1), kind: 'replied', replyId: 'a' });
    await markStop('user:solo', PAT, { at: T(2), kind: 'asked_to_stop', replyId: 'b' });
    await resumeStop((await getStop('user:solo', PAT, true))!, 'p');
    await markStop('org:org1', PAT, { at: T(1), kind: 'replied', replyId: 'a' });
    expect(await deleteScopeStops('user:solo')).toBe(1);
    expect(await getStopAudit('user:solo', PAT)).toEqual([]);
    expect(await getStopAudit('org:org1', PAT)).toHaveLength(1);
    expect(audit()).toHaveLength(1);
  });

  it('test 7: a stop row written before its history was listed still has its history deleted with it', async () => {
    await markStop('user:solo', PAT, { at: T(1), kind: 'replied', replyId: 'a' });
    for (const k of [...db.items.keys()]) if (k.startsWith('outreach-scope#') && k.includes('|outreach-stop-audit#')) db.items.delete(k); // as an older row
    expect(await deleteScopeStops('user:solo')).toBe(1);
    expect(audit()).toHaveLength(0);
    expect(db.items.size).toBe(0);
  });

  it('r1 A2: a new row and its history are listed under the scope before anything of them is written: a listing that fails leaves no history entry behind (so deleteScopeStops cannot miss one)', async () => {
    const put = db.put;
    const order: string[] = [];
    const putFailingAt = (n: number | null) => { let seen = 0; db.put = (p: any) => { order.push(String(p.Item.pk).split('#')[0]); return ++seen === n ? { promise: async () => { throw Object.assign(new Error('x'), { code: 'InternalServerError' }); } } : put(p); }; };
    for (const n of [1, 2]) { // the stop's listing, then the history's listing
      order.length = 0;
      putFailingAt(n);
      await expect(mark(1)).rejects.toThrow();
      expect(audit()).toHaveLength(0);
      expect(stopRows()).toHaveLength(0);
    }
    order.length = 0;
    putFailingAt(null);
    expect(await mark(1)).toEqual({ changed: true });
    expect(order).toEqual(['outreach-scope', 'outreach-scope', 'outreach-stop-audit', 'outreach-stop']); // listings, then the history, then the row
    expect(await deleteScopeStops('org:org1')).toBe(1);
    expect(db.items.size).toBe(0); // nothing is left that deleting the scope could not find
  });

  it('r1 A3: of a long history the newest 50 by the time they were written are kept, and listed in that order: a reply that arrived long ago and was read late is among them', async () => {
    for (let i = 1; i <= 55; i++) { jest.setSystemTime(Date.parse(T(200 + i))); await mark(i, 'replied', `r${i}`); }
    jest.setSystemTime(Date.parse(T(300)));
    await mark(0.5, 'replied', 'late'); // keyed first (its reply time is the oldest), written last
    const history = await getStopAudit('org:org1', PAT);
    expect(history).toHaveLength(50);
    expect(history.map((h) => h.replyId)).toEqual([...Array.from({ length: 49 }, (_, k) => `r${k + 7}`), 'late']); // r1..r6 are the oldest written
    expect((await getStopAudit('org:org1', PAT, 3)).map((h) => h.replyId)).toEqual(['r54', 'r55', 'late']);
    expect(await getStopAudit('org:org1', PAT, 0)).toEqual([]);
    db.pageSize = 7; // read in pages: the same answer
    db.calls.query = 0;
    expect((await getStopAudit('org:org1', PAT)).map((h) => h.replyId)).toEqual(history.map((h) => h.replyId));
    expect(db.calls.query).toBe(Math.ceil(56 / 7));
  });

  it('r2: a history is read at most 20 pages deep, newest reply first: 25 entries one to a page give the newest ones, in 20 reads', async () => {
    for (let i = 1; i <= 25; i++) { jest.setSystemTime(Date.parse(T(200 + i))); await mark(i, 'replied', `r${i}`); }
    db.pageSize = 1;
    db.calls.query = 0;
    expect((await getStopAudit('org:org1', PAT, 3)).map((h) => h.replyId)).toEqual(['r23', 'r24', 'r25']);
    expect(db.calls.query).toBe(20);
    db.pageSize = 0;
    expect((await getStopAudit('org:org1', PAT)).map((h) => h.replyId)).toHaveLength(25); // one read of all of it is not cut
  });

  it('test 10 (documented rollback downgrade): the code before B1-S, run over a row written in mark, reads asked_to_stop as not_interested (still refused, still no card); a later reply it reads then rewrites the row as not_interested without the new fields', async () => {
    await mark(1, 'asked_to_stop', 'r1', { channel: 'gmail', viaAccount: 'me@ours.com', repliedToUserId: 'owner', answeredEnrollmentId: 'e1', classifierVersion: 'v2-2026-12' });
    const [[, written]] = stopRows();
    // The code before B1-S, copied verbatim from outreachStopStore.ts at a0a3fef04^: toStop, and markStop's rule and Item for a later reply.
    const oldToStop = (item: any, address: string) => {
      if (!item) return null;
      return {
        scope: String(item.scope ?? ''), address, at: String(item.at ?? ''), kind: item.stopKind === 'replied' ? 'replied' : 'not_interested', // anything unreadable is the stronger stop
        replyId: String(item.replyId ?? ''), rev: Number(item.rev) || 0,
        ...(item.resumedAt ? { resumedAt: String(item.resumedAt), resumedBy: String(item.resumedBy ?? '') } : {}),
        ...(item.seenAt ? { seenAt: String(item.seenAt) } : {}),
      };
    };
    const old = oldToStop(written, PAT) as any;
    expect(old).toMatchObject({ kind: 'not_interested', replyId: 'r1', rev: 1 });
    expect(isActive(old)).toBe(true); // still in force: still refused, and a not_interested stop gets no card
    const later = { at: T(2), kind: 'replied', replyId: 'r2' };
    const next = { at: T(2), kind: old.kind === 'not_interested' || later.kind === 'not_interested' ? 'not_interested' : 'replied', replyId: 'r2' };
    await db.put({
      TableName: 'old', ConditionExpression: 'rev = :rev', ExpressionAttributeValues: { ':rev': old.rev },
      Item: { pk: written.pk, sk: written.sk, scope: written.scope, at: next.at, stopKind: next.kind, replyId: next.replyId, rev: old.rev + 1, updatedAt: new Date().toISOString() },
    }).promise();
    const after = await getStop('org:org1', PAT);
    expect(after).toMatchObject({ kind: 'not_interested', at: T(2), replyId: 'r2', rev: 2 }); // asked_to_stop was rewritten as not_interested
    expect(after).not.toHaveProperty('channel'); // the new fields are dropped by that rewrite (only rows written in mark have them)
    expect(after).not.toHaveProperty('classifierVersion');
    expect(audit()).toHaveLength(1); // the history rows stay, ignored by the old code
  });
});
