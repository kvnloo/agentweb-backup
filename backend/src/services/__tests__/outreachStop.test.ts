/**
 * ENG-3401: who a reply to our outreach keeps out of automated outreach, on the real store (outreachStopStore) over an in-memory table that keeps DynamoDB's conditions,
 * and an in-memory CRM for the display copies.
 */
let rows: any[];
const mockMode = jest.fn();
jest.mock('../replyOptOutMode', () => ({ getReplyStopMode: () => mockMode(), getReplyStopModeForUsers: () => mockMode(), markScopesListed: async () => false })); // CAN: nothing listed (its own tests: replyStopCanary)
jest.mock('../db', () => ({
  crmDb: { findAllLeadsByEmail: jest.fn(), getLeadById: jest.fn(), setLeadOutreachStop: jest.fn(), getLeadListById: jest.fn(), getLeadListOwners: jest.fn(), findLeadsByLinkedinPaged: jest.fn() },
  userDb: { getUserById: jest.fn() }, orgDb: { getOrgMembers: jest.fn() },
}));
jest.mock('../crmAccessControl', () => ({ canAccessCrmList: jest.fn(), getReadableOrgMemberIds: jest.fn() }));
import { crmDb, orgDb, userDb } from '../db';
import { canAccessCrmList, getReadableOrgMemberIds } from '../crmAccessControl';
import {
  enrollmentStops, isEnrollmentStopped, leftOutNote, linkedInLeadRefusal, markOutreachStop, outreachStopNotice, resumeOutreach, stoppedEmails, stoppedRecipients, xDmRefusal, linkedInReadBudgetSpent,
  activeStopsOf, enrollmentStopOf, outreachStopView,
} from '../outreachStop';
import { getStop, markStop, setOutreachStoreClient } from '../outreachStopStore';
import { fakeOutreachStoreClient, type FakeStoreClient } from './helpers/fakeOutreachStoreClient';

const db = crmDb as any;
const PAT = 'pat@acme.com';
const T = (h: number) => new Date(Date.parse('2026-12-18T00:00:00Z') + h * 3600_000).toISOString();
/** Whose each list is (lists named theirs* are another customer's). A row's own `userId` never decides it. */
const ownerOfList = (listId: string): string | undefined => (listId.startsWith('theirs') ? 'another-customer' : listId === 'l3' ? 'mate' : /^l\d+$/.test(listId) ? 'owner' : undefined);
const row = (leadId: string, over: Record<string, unknown> = {}) => ({ listId: 'l1', leadId, userId: 'owner', email: PAT, ...over });
const find = (leadId: string) => rows.find((r) => r.leadId === leadId);
const reply = (h: number, kind: 'replied' | 'not_interested' = 'replied', replyId = `r${h}`) => markOutreachStop('owner', PAT, { receivedAt: T(h), kind, replyId });
let store: FakeStoreClient;
/** The addresses stoppedRecipients refuses. */
const stoppedOf = async (userIds: string[], recipients: unknown[]) => (await stoppedRecipients(userIds, recipients)).map((s) => s.address);

beforeEach(() => {
  jest.resetAllMocks();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  jest.useFakeTimers({ now: Date.parse(T(100)), doNotFake: ['setImmediate', 'nextTick', 'setTimeout'] });
  store = fakeOutreachStoreClient();
  setOutreachStoreClient(store as any);
  mockMode.mockResolvedValue('mark');
  (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => (id === 'owner' || id === 'mate' ? { orgId: 'org' } : { userId: id }));
  (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'owner' }, { userId: 'mate' }]);
  rows = [row('a'), row('b', { listId: 'l2' }), row('c', { listId: 'l3', userId: 'mate' }), row('x', { listId: 'theirs', userId: 'another-customer' })];
  db.findAllLeadsByEmail.mockImplementation(async (email: string) => structuredClone(rows.filter((r) => r.email === email)));
  db.getLeadById.mockImplementation(async (listId: string, leadId: string) => structuredClone(rows.find((r) => r.listId === listId && r.leadId === leadId) ?? null));
  db.getLeadListById.mockImplementation(async (listId: string) => (ownerOfList(listId) ? { listId, userId: ownerOfList(listId) } : null));
  db.getLeadListOwners.mockImplementation(async (ids: string[]) => new Map([...new Set(ids)].map((id) => [id, ownerOfList(id)])));
  // As the index would: the first maxRows rows, and whether that was all of them.
  db.findLeadsByLinkedinPaged.mockImplementation(async (value: string, o: any) => {
    const all = rows.filter((r) => r.linkedin && r.linkedin === value);
    return { items: structuredClone(all.slice(0, o.maxRows)), complete: all.length <= o.maxRows };
  });
  (getReadableOrgMemberIds as jest.Mock).mockImplementation(async (id: string) => (id === 'owner' ? ['mate'] : id === 'mate' ? ['owner'] : []));
  db.setLeadOutreachStop.mockImplementation(async (read: any, stop: any) => {
    const r = rows.find((x) => x.listId === read.listId && x.leadId === read.leadId);
    if (!r || r.email !== read.email) return false;
    if (stop) r.outreachStop = stop; else delete r.outreachStop;
    return true;
  });
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); setOutreachStoreClient(null); });

describe('recording a reply', () => {
  it('one row for the organisation and address is the stop; every lead row of ours gets the display copy, another customer\'s never; letter case does not matter', async () => {
    expect(await markOutreachStop('owner', 'Pat@Acme.com', { receivedAt: T(1), kind: 'replied', replyId: 'r1' })).toEqual({ stopped: 1, failed: 0 });
    expect(await getStop('org:org', PAT)).toMatchObject({ at: T(1), kind: 'replied', replyId: 'r1' });
    for (const id of ['a', 'b', 'c']) expect(find(id).outreachStop).toEqual({ at: T(1), kind: 'replied' });
    expect(find('x').outreachStop).toBeUndefined();
  });

  it('a display copy that cannot be written does not fail the stop', async () => {
    db.setLeadOutreachStop.mockRejectedValue(new Error('throttled'));
    db.findAllLeadsByEmail.mockRejectedValueOnce(new Error('down'));
    expect(await reply(1)).toEqual({ stopped: 1, failed: 0 });
    expect(await reply(2)).toEqual({ stopped: 1, failed: 0 });
    expect(await stoppedOf(['owner'], [PAT])).toEqual([PAT]);
  });

  it('the stop itself cannot be written: failed, so the caller tries again', async () => {
    store.fail.get = { code: 'InternalServerError', times: 1 };
    expect(await reply(1)).toEqual({ stopped: 0, failed: 1 });
    expect(await reply(1)).toEqual({ stopped: 1, failed: 0 });
  });

  it('a reply with no readable time is skipped and logged, never stamped "now" (an old reply read again would undo a bring-back)', async () => {
    for (const receivedAt of [undefined, '', 'yesterday']) {
      expect(await markOutreachStop('owner', PAT, { receivedAt, kind: 'replied', replyId: 'r-notime' })).toEqual({ stopped: 0, failed: 0, skipped: true });
    }
    expect(await getStop('org:org', PAT)).toBeNull();
    expect((console.warn as jest.Mock).mock.calls.flat().join(' ')).not.toContain(PAT);
  });

  it('an address that is not one plain mailbox is not recorded', async () => {
    expect(await markOutreachStop('owner', 'a@b.com, c@d.com', { receivedAt: T(1), kind: 'replied', replyId: 'r' })).toEqual({ stopped: 0, failed: 0 });
    expect(store.items.size).toBe(0);
  });
});

describe('who is kept out', () => {
  const enrollment = (over = {}) => ({ userId: 'owner', enrolledAt: T(0), ...over });

  it('before every step: one read, whatever the lead rows say; deleted and imported again, or never a lead row at all, still kept out', async () => {
    await reply(1);
    store.calls = {};
    rows = [];
    expect(await isEnrollmentStopped(enrollment({ enrolledAt: T(9) }), row('new', { listId: 'l9' }))).toBe(true);
    expect(store.calls).toEqual({ batchGet: 1 }); // the organisation's row and the user's own, in one read
    expect(db.findAllLeadsByEmail).toHaveBeenCalledTimes(1); // the display copy only, at the reply
    expect(await isEnrollmentStopped(enrollment(), row('teammate', { userId: 'mate' }))).toBe(true);
  });

  it('a teammate\'s sequence is stopped too; another customer\'s is not', async () => {
    await reply(1);
    expect(await isEnrollmentStopped(enrollment({ userId: 'mate' }), find('c'))).toBe(true);
    expect(await isEnrollmentStopped(enrollment({ userId: 'another-customer' }), find('x'))).toBe(false);
  });

  it('a lead whose address was changed is judged by the new address (see the dev note); a LinkedIn-only lead has none', async () => {
    await reply(1);
    expect(await isEnrollmentStopped(enrollment(), { ...find('a'), email: 'pat.new@acme.com' })).toBe(false);
    expect(await isEnrollmentStopped(enrollment(), { ...find('a'), email: undefined })).toBe(false);
  });

  it('however the enrollment came, a form post after the reply included (anybody can post anybody\'s address), only a person brings them back', async () => {
    await reply(5);
    expect(await isEnrollmentStopped({ ...enrollment({ enrolledAt: T(6) }), autoEnrolled: true, inbound: true } as any, find('a'))).toBe(true);
    await reply(6, 'not_interested');
    expect(await isEnrollmentStopped({ ...enrollment({ enrolledAt: T(9) }), autoEnrolled: true } as any, find('a'))).toBe(true);
  });

  it('a member is kept out by a stop written in their own scope before they joined the organisation', async () => {
    await markStop('user:mate', PAT, { at: T(1), kind: 'replied', replyId: 'solo-days' });
    expect(await isEnrollmentStopped(enrollment({ userId: 'mate' }), find('c'))).toBe(true);
    expect(await stoppedOf(['mate'], [PAT])).toEqual([PAT]);
    expect(await isEnrollmentStopped(enrollment({ userId: 'owner' }), find('a'))).toBe(false); // the teammate's own scope is not the organisation's
  });

  it('the list owner\'s scopes count too: a stop in the list owner\'s own scope from before they joined keeps the lead out of a teammate\'s sequence and enrolment', async () => {
    await markStop('user:owner', PAT, { at: T(1), kind: 'replied', replyId: 'solo-days' });
    expect(await isEnrollmentStopped(enrollment({ userId: 'mate', listId: 'l1' }), find('a'))).toBe(true);
    expect(await isEnrollmentStopped(enrollment({ userId: 'mate', listId: 'l1' }), { ...find('a'), userId: undefined })).toBe(true); // an old row: its list says
    expect(await isEnrollmentStopped(enrollment({ userId: 'mate', listId: 'l3' }), find('c'))).toBe(false); // the teammate's own list: not the owner's scope
    const check = (await enrollmentStops('mate', [{ leadEmail: PAT, listId: 'l1' }]))!;
    expect(check({ leadEmail: PAT, listId: 'l1' })).toBe('replied');
    expect((await enrollmentStops('mate', [{ leadEmail: PAT, listId: 'l3' }]))!({ leadEmail: PAT, listId: 'l3' })).toBeNull();
    db.getLeadListOwners.mockRejectedValue(new Error('down'));
    expect(await enrollmentStops('mate', [{ leadEmail: PAT, listId: 'l1' }])).toBeNull(); // enrols: the worker checks again
  });

  it('enrolling from several lists at once: each lead is judged by its own list owner\'s scopes, not the union', async () => {
    await markStop('user:owner', PAT, { at: T(1), kind: 'replied', replyId: 'solo-days' }); // in the owner's own scope only
    const inputs = [{ leadEmail: PAT, listId: 'l1' }, { leadEmail: PAT, listId: 'l3' }];
    const check = (await enrollmentStops('mate', inputs))!;
    expect(inputs.map(check)).toEqual(['replied', null]); // from the owner's list: kept out; from the teammate's own list: not
    expect(db.getLeadListOwners).toHaveBeenCalledTimes(1);
  });

  it('a LinkedIn step on a row with no address: judged by every lead of ours on that profile, as an agent\'s LinkedIn send', async () => {
    const URL = 'https://www.linkedin.com/in/pat';
    find('a').linkedin = URL;
    const linkedInOnly = row('li', { email: undefined, linkedin: URL });
    rows.push(linkedInOnly);
    await reply(1);
    expect(await isEnrollmentStopped(enrollment({ listId: 'l1' }), linkedInOnly, { linkedin: true })).toBe(true);
    expect(await isEnrollmentStopped(enrollment({ listId: 'l1' }), linkedInOnly)).toBe(false); // an email step to it reaches nobody who replied
    rows.push(...Array.from({ length: 2001 }, (_, i) => row(`z${i}`, { listId: 'theirs', userId: 'another-customer', linkedin: URL })));
    const e = { ...enrollment({ listId: 'l1' }), enrollmentId: 'e-crowded' };
    await expect(isEnrollmentStopped(e, linkedInOnly, { linkedin: true })).rejects.toMatchObject({ name: 'ProfileNotCheckable' }); // the worker gives up within 72 h
    db.findLeadsByLinkedinPaged.mockClear();
    await expect(isEnrollmentStopped(e, linkedInOnly, { linkedin: true })).rejects.toMatchObject({ name: 'ProfileNotCheckable' });
    expect(db.findLeadsByLinkedinPaged).not.toHaveBeenCalled(); // remembered for this enrollment: a retry does not pay the budget again
    await expect(isEnrollmentStopped({ ...e, enrollmentId: 'e-other' }, linkedInOnly, { linkedin: true })).rejects.toMatchObject({ name: 'ProfileNotCheckable' });
    expect(db.findLeadsByLinkedinPaged).toHaveBeenCalled(); // another enrollment reads for itself
    await expect(isEnrollmentStopped({ ...e, enrollmentId: 'e-long' }, { ...linkedInOnly, linkedin: `https://www.linkedin.com/in/${'x'.repeat(600)}` }, { linkedin: true })).rejects.toMatchObject({ name: 'ProfileNotCheckable' }); // a URL too long to look up
  });

  it('a LinkedIn step whose own row replied ends as replied, before any profile read (never "could not be checked")', async () => {
    const URL = 'https://www.linkedin.com/in/pat';
    find('a').linkedin = URL;
    rows.push(...Array.from({ length: 2001 }, (_, i) => row(`z${i}`, { listId: 'theirs', linkedin: URL }))); // a profile that cannot be checked
    await reply(1);
    expect(await isEnrollmentStopped({ ...enrollment({ listId: 'l1' }), enrollmentId: 'e-own' }, find('a'), { linkedin: true })).toBe(true);
    expect(db.findLeadsByLinkedinPaged).not.toHaveBeenCalled();
  });

  it('a LinkedIn step: the own address is also read in the scopes of the list owners of the other rows on the profile', async () => {
    const URL = 'https://www.linkedin.com/in/pat';
    find('a').linkedin = URL; // the step's row, on the owner's list
    // The sequence owner may read a third customer's CRM but not the list owner's, so the step's own row is not among the profile's rows of ours;
    // the third customer's row of the same person has no address, and the stop sits in that customer's scope only.
    (getReadableOrgMemberIds as jest.Mock).mockImplementation(async (id: string) => (id === 'mate' ? ['another-customer'] : []));
    rows.push(row('third', { listId: 'theirs', email: undefined, linkedin: URL }));
    await markStop('user:another-customer', PAT, { at: T(1), kind: 'replied', replyId: 'elsewhere' });
    expect(await isEnrollmentStopped(enrollment({ userId: 'mate', listId: 'l1' }), find('a'))).toBe(false); // an email step: only its own scopes
    expect(await isEnrollmentStopped(enrollment({ userId: 'mate', listId: 'l1' }), find('a'), { linkedin: true })).toBe(true);
  });

  it('a LinkedIn step on a value that is not a personal profile ("n/a", a bare linkedin.com, a company page) looks nothing up: it reaches nobody', async () => {
    for (const junk of ['n/a', 'linkedin.com', 'https://www.linkedin.com/company/acme', 'https://www.linkedin.com/in/', 'none']) {
      rows.push(...Array.from({ length: 2001 }, (_, i) => row(`j${i}`, { listId: 'theirs', linkedin: junk }))); // as if many rows held the same junk
      expect(await isEnrollmentStopped({ ...enrollment({ listId: 'l1' }), enrollmentId: `e-${junk}` }, row('li', { email: undefined, linkedin: junk }), { linkedin: true })).toBe(false);
      expect(await linkedInLeadRefusal('owner', undefined, undefined, junk)).toBeNull(); // an agent send to it: no lead found, nothing judged as crowded
    }
    expect(db.findLeadsByLinkedinPaged).not.toHaveBeenCalled();
  });

  it.each(['off', 'detect'])('setting %s: nobody is kept out, even with stops from before, and nothing is read', async (mode) => {
    await reply(1);
    store.calls = {};
    mockMode.mockResolvedValue(mode);
    expect(await isEnrollmentStopped(enrollment(), find('a'))).toBe(false);
    expect(await stoppedOf(['owner'], [PAT])).toEqual([]);
    expect(await enrollmentStops('owner', [{ leadEmail: PAT }])).toBeNull();
    expect(await outreachStopNotice(['owner'], find('a'))).toBeNull();
    expect(store.calls).toEqual({});
  });

  it('setting unreadable: somebody stopped is still kept out, nobody else; a failed read throws so that the send waits', async () => {
    mockMode.mockResolvedValue('unknown');
    expect(await stoppedOf(['owner'], [PAT])).toEqual([]);
    await reply(1);
    expect(await stoppedOf(['owner'], [PAT])).toEqual([PAT]);
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    await expect(stoppedOf(['owner'], [PAT])).rejects.toThrow();
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    await expect(isEnrollmentStopped(enrollment(), find('a'))).rejects.toThrow();
  });

  it('enrolling many: batch reads for all of them (two scopes each), tells which, enrols when the read fails (the worker checks again), leaves a LinkedIn identity alone', async () => {
    await reply(1, 'not_interested');
    await markOutreachStop('owner', 'lee@acme.com', { receivedAt: T(1), kind: 'replied', replyId: 'l' });
    store.calls = {};
    const inputs = [PAT, 'lee@acme.com', 'new@acme.com', 'https://www.linkedin.com/in/pat/', ...Array.from({ length: 50 }, (_, i) => `n${i}@x.com`)].map((leadEmail) => ({ leadEmail }));
    const check = (await enrollmentStops('owner', inputs))!;
    expect(store.calls).toEqual({ batchGet: 2 }); // 106 keys
    expect(inputs.slice(0, 4).map(check)).toEqual(['not_interested', 'replied', null, null]);
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    expect(await enrollmentStops('owner', inputs)).toBeNull();
  });

  it('for a push: which addresses, as given', async () => {
    await reply(1);
    expect([...(await stoppedEmails(['owner'], ['Pat@Acme.com ', 'new@acme.com']))]).toEqual(['pat@acme.com']);
  });
});

describe('an agent\'s direct send', () => {
  it('names each stopped recipient with why, read in its stop form; nobody else', async () => {
    await reply(1);
    await markOutreachStop('owner', 'bob@acme.com', { receivedAt: T(1), kind: 'not_interested', replyId: 'b' });
    expect(await stoppedRecipients(['owner'], ['PAT@acme.com', 'Bob <bob@acme.com>', ['new@x.com']])).toEqual([
      { address: PAT, kind: 'replied' }, { address: 'bob@acme.com', kind: 'not_interested' },
    ]);
  });
});

describe('bringing back', () => {
  it('for the whole organisation: the stop is lifted, who is recorded, the display copies cleared; the old reply read again (a restart) does not stop them', async () => {
    await reply(1, 'not_interested');
    expect(await resumeOutreach(['mate'], find('c'), 'person-1')).toEqual({ resumed: 1, failed: 0 });
    expect(await getStop('org:org', PAT)).toMatchObject({ resumedBy: 'person-1', resumedAt: T(100), seenAt: T(1) });
    for (const id of ['a', 'b', 'c']) expect(find(id).outreachStop).toBeUndefined();
    expect(await reply(1, 'not_interested')).toEqual({ stopped: 0, failed: 0, lifted: true });
    expect(await stoppedOf(['owner'], [PAT])).toEqual([]);
  });

  it('they reply after being brought back: stopped again', async () => {
    await reply(1, 'not_interested');
    await resumeOutreach(['owner'], find('a'), 'p');
    jest.setSystemTime(Date.parse(T(120)));
    await reply(110);
    expect(await stoppedOf(['owner'], [PAT])).toEqual([PAT]);
    expect(find('a').outreachStop).toEqual({ at: T(110), kind: 'replied' });
  });

  it('a reply recorded between the read and the write wins and is reported', async () => {
    await reply(1);
    const update = store.update;
    store.update = (p: any) => ({ promise: async () => { await markStop('org:org', PAT, { at: T(99), kind: 'replied', replyId: 'late' }); return update(p).promise(); } });
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 0, failed: 1 });
    expect(await stoppedOf(['owner'], [PAT])).toEqual([PAT]);
  });

  it('two people bring them back at the same moment: one lifts the stop, the other finds it already lifted (no failure); a stop that stays still fails', async () => {
    await reply(1);
    // Both read the stop before either writes: the second write loses its condition.
    const update = store.update;
    let gate!: () => void;
    const bothRead = new Promise<void>((resolve) => { gate = resolve; });
    let waiting = 0;
    store.update = (p: any) => ({ promise: async () => { if (++waiting === 2) gate(); await bothRead; return update(p).promise(); } });
    const [one, two] = await Promise.all([resumeOutreach(['owner'], find('a'), 'p1'), resumeOutreach(['owner'], find('a'), 'p2')]);
    expect([one, two].sort((x, y) => y.resumed - x.resumed)).toEqual([{ resumed: 1, failed: 0 }, { resumed: 0, failed: 0 }]);
    expect(await stoppedOf(['owner'], [PAT])).toEqual([]);
    // A stop still active after the lost write (a new reply in the same scope): failed, as before.
    store.update = update;
    jest.setSystemTime(Date.parse(T(130)));
    await reply(120);
    store.update = (p: any) => ({ promise: async () => { await markStop('org:org', PAT, { at: T(125), kind: 'replied', replyId: 'later' }); return update(p).promise(); } });
    expect(await resumeOutreach(['owner'], find('a'), 'p3')).toEqual({ resumed: 0, failed: 1 });
    // The re-read fails: failed.
    store.update = update;
    const get = store.batchGet;
    let written = false;
    store.batchGet = (p: any) => ({ promise: async () => { if (written) throw new Error('down'); return get(p).promise(); } });
    store.update = (p: any) => ({ promise: async () => { await markStop('org:org', PAT, { at: T(126), kind: 'replied', replyId: 'later2' }); written = true; return update(p).promise(); } });
    expect((await resumeOutreach(['owner'], find('a'), 'p4')).failed).toBe(1);
    store.batchGet = get;
    store.update = update;
  });

  it('a member\'s own older stop is lifted with the organisation\'s: both are read for them, so both must go', async () => {
    await reply(3);
    await markStop('user:mate', PAT, { at: T(1), kind: 'replied', replyId: 'solo-days' });
    expect(await resumeOutreach(['mate'], find('c'), 'p')).toEqual({ resumed: 2, failed: 0 });
    expect(await stoppedOf(['mate'], [PAT])).toEqual([]);
  });

  it('the own older stop of any current member is lifted too, whoever brings them back (the organisation sees them through that member)', async () => {
    await reply(3);
    await markStop('user:mate', PAT, { at: T(1), kind: 'replied', replyId: 'solo-days' });
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 2, failed: 0 });
    expect(orgDb.getOrgMembers).toHaveBeenCalledWith('org');
    expect(await stoppedOf(['mate'], [PAT])).toEqual([]);
  });

  it('the member list cannot be read: failed, nothing lifted', async () => {
    await reply(1);
    (orgDb.getOrgMembers as jest.Mock).mockRejectedValue(new Error('down'));
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 0, failed: 1 });
    expect(await stoppedOf(['owner'], [PAT])).toEqual([PAT]);
  });

  it('the stop cannot be read: failed, nothing lifted, the display copy kept', async () => {
    await reply(1);
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 0, failed: 1 });
    expect(await stoppedOf(['owner'], [PAT])).toEqual([PAT]);
  });

  it('nothing to lift: nothing changes', async () => {
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 0, failed: 0 });
  });
});

describe('LinkedIn sends to a lead', () => {
  const URL = 'https://www.linkedin.com/in/pat';
  beforeEach(() => {
    (canAccessCrmList as jest.Mock).mockImplementation(async (_u: string, list: any) => list.userId !== 'another-customer');
  });
  it('mark: refused for a named lead who replied, or who is do-not-contact; goes for anybody else (the named lead with its profile URL)', async () => {
    find('a').linkedin = URL;
    expect(await linkedInLeadRefusal('owner', 'l1', 'a', URL)).toBeNull();
    await reply(1);
    const refusal = await linkedInLeadRefusal('owner', 'l1', 'a', URL);
    expect(refusal).toMatchObject({ blocked: true, reason: 'replied' });
    expect(refusal!.error).toBe('Not sent: this person replied to one of your outreach emails, so automated outreach to them is stopped, on LinkedIn too. Do not try to reach them another way. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.');
    find('b').contactStatus = 'do-not-contact';
    find('b').listId = 'l1';
    expect(await linkedInLeadRefusal('owner', 'l1', 'b', 'https://www.linkedin.com/in/bee')).toMatchObject({ blocked: true, reason: 'do_not_contact' });
  });
  it('mark: judged by who it reaches: a harmless named lead with the profile URL of a lead who replied, or who is do-not-contact, is refused', async () => {
    rows.push(row('fresh', { email: 'fresh@acme.com' }));
    find('a').linkedin = URL;
    await reply(1);
    expect(await linkedInLeadRefusal('owner', 'l1', 'fresh', URL)).toMatchObject({ reason: 'replied' });
    rows = rows.filter((r) => r.leadId !== 'a');
    rows.push(row('dnc', { email: 'dnc@acme.com', linkedin: URL, contactStatus: 'do-not-contact' }));
    expect(await linkedInLeadRefusal('owner', 'l1', 'fresh', URL)).toMatchObject({ reason: 'do_not_contact' });
  });
  it('mark: refused when the named lead is missing or on a list the caller cannot use, even with a profile URL', async () => {
    const missing = await linkedInLeadRefusal('owner', 'l1', 'nobody', URL);
    expect(missing).toMatchObject({ reason: 'replied_unverified' });
    expect(missing!.error).toBe('Not sent: the CRM lead named by list_id and lead_id was not found, or is not on a list you can use, so whether this person replied to earlier outreach cannot be checked. Check list_id and lead_id, or send it with the profile URL alone.');
    expect(await linkedInLeadRefusal('owner', 'theirs', 'x', URL)).toMatchObject({ reason: 'replied_unverified' });
  });
  it('mark: a named lead with a provider id only is refused: nothing ties the provider id to that lead', async () => {
    const refusal = await linkedInLeadRefusal('owner', 'l1', 'a', undefined);
    expect(refusal).toMatchObject({ reason: 'replied_unverified' });
    expect(refusal!.error).toBe("Not sent: a provider id cannot be matched to the CRM lead, so whether this person replied to earlier outreach cannot be checked. Send it again with the lead's profile URL as well.");
  });
  it('mark: no lead named: the lead is found by profile URL, as stored or in its canonical form; only our own leads count', async () => {
    find('a').linkedin = URL; // stored without the trailing slash
    await reply(1);
    expect(await linkedInLeadRefusal('owner', undefined, undefined, 'HTTP://linkedin.com/in/pat/?trk=x')).toMatchObject({ reason: 'replied' });
    expect(await linkedInLeadRefusal('owner', undefined, undefined, 'https://www.linkedin.com/in/someone-else')).toBeNull();
    rows = [row('x', { listId: 'theirs', userId: 'another-customer', linkedin: URL, contactStatus: 'do-not-contact' })];
    expect(await linkedInLeadRefusal('owner', undefined, undefined, URL)).toBeNull(); // another customer's lead says nothing here
  });
  it('mark: a profile URL with extra path (/overlay/contact-info/, a language segment) reaches the same person: a row stored plain is found, and refused', async () => {
    find('a').linkedin = URL; // stored plain
    await reply(1);
    for (const sent of ['https://www.linkedin.com/in/pat/overlay/contact-info/', 'https://www.linkedin.com/in/pat/en']) {
      expect(await linkedInLeadRefusal('owner', undefined, undefined, sent)).toMatchObject({ blocked: true, reason: 'replied' });
    }
    expect(db.findLeadsByLinkedinPaged).toHaveBeenCalledWith(URL, expect.anything());
    expect(db.findLeadsByLinkedinPaged).toHaveBeenCalledWith(`${URL}/`, expect.anything());
    db.findLeadsByLinkedinPaged.mockClear();
    for (const junk of ['n/a', 'linkedin.com', 'https://www.linkedin.com/company/acme']) expect(await linkedInLeadRefusal('owner', undefined, undefined, junk)).toBeNull();
    expect(db.findLeadsByLinkedinPaged).not.toHaveBeenCalled();
  });

  it('mark: without a lead or a profile URL (a provider id only) refused', async () => {
    const refusal = await linkedInLeadRefusal('owner', undefined, undefined, undefined);
    expect(refusal).toMatchObject({ blocked: true, reason: 'replied_unverified' });
    expect(refusal!.error).toBe('Not sent: without the profile URL or the CRM lead (list_id and lead_id), whether this person replied to earlier outreach cannot be checked. Send it again with the profile URL, or with list_id and lead_id.');
  });
  it.each(['off', 'detect'])('%s: exactly as before this setting: nothing read, nothing refused, not even a do-not-contact lead or a failing read', async (mode) => {
    mockMode.mockResolvedValue(mode);
    find('a').linkedin = URL;
    find('a').contactStatus = 'do-not-contact';
    await markStop('org:org', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    db.getLeadById.mockRejectedValue(new Error('down'));
    for (const [l, id, url] of [[undefined, undefined, undefined], [undefined, undefined, URL], ['l1', 'a', undefined], ['l1', 'a', URL], ['l1', 'nobody', URL]]) {
      expect(await linkedInLeadRefusal('owner', l, id, url)).toBeNull();
    }
    expect(db.findLeadsByLinkedinPaged).not.toHaveBeenCalled();
    expect(db.getLeadById).not.toHaveBeenCalled();
    expect(db.getLeadListById).not.toHaveBeenCalled();
  });
  it('mark: a read that fails refuses', async () => {
    db.getLeadById.mockRejectedValue(new Error('down'));
    const refusal = await linkedInLeadRefusal('owner', 'l1', 'a', URL);
    expect(refusal).toMatchObject({ blocked: true, reason: 'replied_unverified' });
    expect(refusal!.error).toBe('Not sent: could not check whether this person has replied to earlier outreach or is marked do-not-contact, so nothing was sent. Tell the user and let them decide; do not retry in a loop.');
  });
  it('mark: other customers\' rows never matter: 300 of them on the profile and one own row that did not reply: sent; their lists read in one batch, none one by one', async () => {
    rows.push(...Array.from({ length: 300 }, (_, i) => row(`z${i}`, { listId: `theirs${i}`, userId: 'another-customer', linkedin: URL, contactStatus: 'do-not-contact' })));
    find('a').linkedin = URL;
    expect(await linkedInLeadRefusal('owner', undefined, undefined, URL)).toBeNull();
    expect(db.getLeadListById).not.toHaveBeenCalled();
    expect(canAccessCrmList).not.toHaveBeenCalled();
    expect(db.getLeadListOwners).toHaveBeenCalledTimes(1);
    expect(db.findLeadsByLinkedinPaged).toHaveBeenCalledWith(URL, expect.objectContaining({ pageSize: 100, maxRows: 2000, attributes: expect.arrayContaining(['listId', 'email', 'contactStatus']) }));
    expect(db.findLeadsByLinkedinPaged.mock.calls[0][1].attributes).not.toContain('userId'); // never read, never trusted
    expect(getReadableOrgMemberIds).toHaveBeenCalledTimes(1); // once per check, whatever the forms and rows
  });
  it('mark: a row\'s own userId never decides whose it is (a client can set it): a forged row in one customer\'s list naming another changes nothing for either', async () => {
    // The owner's list l1 holds a row claiming to be another customer's, do-not-contact with a note, on the other customer's lead's profile.
    rows.push(row('forged', { listId: 'l1', userId: 'another-customer', linkedin: URL, email: 'victim@else.com', contactStatus: 'do-not-contact', contactStatusNote: 'private note of the owner' }));
    rows.push(row('theirs-lead', { listId: 'theirs', userId: 'another-customer', linkedin: URL, email: undefined }));
    // The other customer's LinkedIn send to their own lead: not refused, and the owner's note never reaches them.
    expect(await linkedInLeadRefusal('another-customer', undefined, undefined, URL)).toBeNull();
    // Nor does their sequence stop, though that address is stopped in their own scope.
    await markStop('user:another-customer', 'victim@else.com', { at: T(1), kind: 'replied', replyId: 'v' });
    expect(await isEnrollmentStopped({ enrollmentId: 'e-b', userId: 'another-customer', listId: 'theirs' }, find('theirs-lead'), { linkedin: true })).toBe(false);
    // And the owner's own sequence on the forged row does not read the other customer's scopes (nothing leaks to the owner).
    expect(await isEnrollmentStopped({ enrollmentId: 'e-a', userId: 'owner', listId: 'l1' }, find('forged'))).toBe(false);
    // To the owner, it is simply a row of their own list.
    expect((await linkedInLeadRefusal('owner', undefined, undefined, URL))?.reason).toBe('do_not_contact');
  });
  it('mark: an own row that replied, behind many other customers\' rows, is found and refused; a teammate\'s row counts as the caller\'s', async () => {
    rows.push(...Array.from({ length: 1500 }, (_, i) => row(`z${i}`, { listId: 'theirs', userId: 'another-customer', linkedin: URL })));
    rows.push(row('mine', { listId: 'l3', userId: 'mate', linkedin: URL }));
    await reply(1);
    expect(await linkedInLeadRefusal('owner', undefined, undefined, URL)).toMatchObject({ reason: 'replied' });
  });
  it('mark: rows without a userId (bulk-created) count through their lists, each list asked for once in one batch', async () => {
    rows.push(row('old1', { userId: undefined, listId: 'l9', linkedin: URL, contactStatus: 'do-not-contact' }), row('old2', { userId: undefined, listId: 'l9', linkedin: URL }));
    expect(await linkedInLeadRefusal('owner', undefined, undefined, URL)).toMatchObject({ reason: 'do_not_contact' });
    expect(db.getLeadListById).not.toHaveBeenCalled();
    expect(db.getLeadListOwners).toHaveBeenCalledTimes(1);
    expect(db.getLeadListOwners.mock.calls[0][0].filter((l: string) => l === 'l9')).toHaveLength(1);
  });
  it('mark: the read budget runs out before the profile\'s rows were all seen: refused in its own words, and counted', async () => {
    rows.push(...Array.from({ length: 1999 }, (_, i) => row(`z${i}`, { listId: 'theirs', userId: 'another-customer', linkedin: URL })));
    find('a').linkedin = URL;
    expect(await linkedInLeadRefusal('owner', undefined, undefined, URL)).toBeNull(); // exactly the budget: read in full
    rows.push(row('one-more', { listId: 'theirs', linkedin: URL }));
    const before = linkedInReadBudgetSpent();
    const refusal = await linkedInLeadRefusal('owner', undefined, undefined, URL);
    expect(refusal).toMatchObject({ blocked: true, reason: 'replied_unverified' });
    expect(refusal!.error).toBe('Not sent: this LinkedIn profile could not be checked in full, so whether this person replied to earlier outreach or is marked do-not-contact is not known. Tell the user and let them decide; do not retry.');
    expect(linkedInReadBudgetSpent()).toBe(before + 1);
    expect((console.warn as jest.Mock).mock.calls.flat().join(' ')).toContain('ran out of its read budget');
  });
});

describe('X messages to a lead', () => {
  beforeEach(() => {
    db.getLeadListById.mockImplementation(async (listId: string) => (listId === 'theirs' ? { listId, userId: 'another-customer' } : { listId, userId: 'owner' }));
    (canAccessCrmList as jest.Mock).mockImplementation(async (_u: string, list: any) => list.userId !== 'another-customer');
  });
  it('mark: refused for a lead who replied, named by lead_email or by list_id and lead_id; anybody else goes', async () => {
    expect(await xDmRefusal('owner', 'owner', { lead_email: PAT })).toBeNull();
    await reply(1);
    const refusal = await xDmRefusal('owner', 'owner', { lead_email: 'Pat@Acme.com' });
    expect(refusal).toMatchObject({ blocked: true, reason: 'replied' });
    expect(refusal!.error).toBe('Not sent: this person replied to one of your outreach emails, so automated outreach to them is stopped, on X too. Do not try to reach them another way. Tell the user that only a person can bring them back, on their contact page in the CRM; if they are not in the CRM yet, add them as a lead first, then bring them back on their contact page.');
    expect(await xDmRefusal('owner', 'owner', { list_id: 'l1', lead_id: 'a' })).toMatchObject({ reason: 'replied' });
    expect(await xDmRefusal('owner', 'owner', { lead_email: 'someone@else.com' })).toBeNull();
  });
  it('mark: a named lead that is missing or not the caller\'s is refused; a message by handle alone is not checked (no lead stores a handle to look up)', async () => {
    expect(await xDmRefusal('owner', 'owner', { list_id: 'theirs', lead_id: 'x' })).toMatchObject({ reason: 'replied_unverified' });
    expect(await xDmRefusal('owner', 'owner', {})).toBeNull();
  });
  it.each(['off', 'detect'])('%s: nothing is checked or read', async (mode) => {
    mockMode.mockResolvedValue(mode);
    await markStop('org:org', PAT, { at: T(1), kind: 'replied', replyId: 'r1' });
    store.calls = {};
    expect(await xDmRefusal('owner', 'owner', { lead_email: PAT, list_id: 'l1', lead_id: 'a' })).toBeNull();
    expect(store.calls).toEqual({});
    expect(db.getLeadById).not.toHaveBeenCalled();
  });
  it('a read that fails refuses', async () => {
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    expect(await xDmRefusal('owner', 'owner', { lead_email: PAT })).toMatchObject({ reason: 'replied_unverified' });
  });
});

describe('what the customer reads', () => {
  it('on the contact, from the address\'s stop even when the row has no copy', async () => {
    await reply(1);
    expect(await outreachStopNotice(['owner'], { email: PAT })).toBe('This person replied to one of your outreach emails on 18 Dec 2026, so they get no more automated outreach. You can still write to them yourself, or bring them back.');
    await reply(2, 'not_interested');
    expect(await outreachStopNotice(['owner'], { email: PAT })).toContain('Only a person on your team can bring them back.');
    expect(await outreachStopNotice(['owner'], { email: 'new@acme.com', outreachStop: { at: T(1), kind: 'replied' } })).toBeNull(); // a stale copy says nothing
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    expect(await outreachStopNotice(['owner'], { email: PAT })).toBeNull();
  });
  it('on enrolling', () => {
    expect(leftOutNote(1, 0)).toMatch(/^1 person was not enrolled because they already replied to one of your outreach emails\./);
    expect(leftOutNote(0, 2)).toMatch(/^2 people were not enrolled because they answered one of your outreach emails that they are not interested, or asked you to stop\./);
    expect(leftOutNote(2, 1)).toContain('3 people were not enrolled because they already replied to one of your outreach emails (1 of them');
  });
});

describe('ENG-3401 B1-S', () => {
  it('markOutreachStop keeps where the reply came from; repliedToUserId is the user whose outreach it answered', async () => {
    await markOutreachStop('mate', PAT, { receivedAt: T(1), kind: 'asked_to_stop', replyId: 'r1', channel: 'gmail', viaAccount: 'mate@ours.com', answeredEnrollmentId: 'e9', classifierVersion: 'v2-2026-12' });
    expect(await getStop('org:org', PAT)).toMatchObject({ kind: 'asked_to_stop', channel: 'gmail', viaAccount: 'mate@ours.com', repliedToUserId: 'mate', answeredEnrollmentId: 'e9', classifierVersion: 'v2-2026-12' });
  });

  it('test 8: with the setting unreadable after mark (unknown), the notice is the normal one', async () => {
    await reply(1);
    mockMode.mockResolvedValue('unknown');
    expect(await outreachStopNotice(['owner'], { email: PAT })).toContain('This person replied to one of your outreach emails on 18 Dec 2026');
    expect((await outreachStopView(['owner'], { email: PAT })).notice).toContain('This person replied to one of your outreach emails');
  });

  it('a request to stop reads as the stronger notice ("not interested, or asked you to stop")', async () => {
    await markOutreachStop('owner', PAT, { receivedAt: T(1), kind: 'asked_to_stop', replyId: 'r1' });
    expect(await outreachStopNotice(['owner'], { email: PAT })).toContain('that they are not interested, or asked you to stop');
  });

  it('test 9: a stop that cannot be read: no notice, outreachStopUnverified', async () => {
    await reply(1);
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    expect(await outreachStopView(['owner'], { email: PAT })).toMatchObject({ notice: null, unverified: true });
    store.fail.get = { code: 'ThrottlingException', times: 1 }; // the history read
    expect(await outreachStopView(['owner'], { email: PAT })).toMatchObject({ unverified: true });
    expect(await outreachStopView(['owner'], { email: PAT })).not.toHaveProperty('unverified');
  });

  it('the contact page gets every stop row of the address with its history, active or brought back, in every mode; the notice only while the setting stops anybody', async () => {
    await reply(1);
    await resumeOutreach(['owner'], find('a'), 'owner');
    await markOutreachStop('owner', PAT, { receivedAt: T(200), kind: 'not_interested', replyId: 'r200', channel: 'gmail' });
    for (const mode of ['detect', 'off', 'mark'] as const) {
      mockMode.mockResolvedValue(mode);
      const view = await outreachStopView(['owner'], { email: PAT });
      expect(view.notice === null).toBe(mode !== 'mark');
      expect(view.records).toEqual([expect.objectContaining({
        scope: 'organization', active: true, kind: 'not_interested', at: T(200), channel: 'gmail', resumedBy: 'owner',
        history: [expect.objectContaining({ event: 'stopped', replyId: 'r1' }), expect.objectContaining({ event: 'brought_back', by: 'owner' }), expect.objectContaining({ event: 'restopped', replyId: 'r200' })],
      })]);
      expect(JSON.stringify(view)).not.toContain('outreach-stop#'); // no key, no scope digest
    }
    expect(await outreachStopView(['owner'], { email: 'nobody@acme.com' })).toEqual({ notice: null, records: [] });
    expect(await outreachStopView(['owner'], { email: 'not an address' })).toEqual({ notice: null, records: [] });
  });

  it('activeStopsOf reads the stops whatever the setting says (stoppedRecipients does not)', async () => {
    await reply(1);
    mockMode.mockResolvedValue('detect');
    expect((await activeStopsOf(['owner'], [PAT])).get(PAT)).toMatchObject({ kind: 'replied' });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([]);
  });

  it('isEnrollmentStopped hands over the stop that decides (the strongest of a LinkedIn profile\'s leads); enrollmentStopOf returns it; none in detect', async () => {
    await reply(1);
    const got: any[] = [];
    expect(await isEnrollmentStopped({ userId: 'owner', listId: 'l1' }, find('a'), {}, (r) => got.push(r))).toBe(true);
    expect(got).toEqual([expect.objectContaining({ kind: 'replied', at: T(1) })]);
    rows.push(row('li', { email: 'other@acme.com', linkedin: 'https://www.linkedin.com/in/pat' }), row('li2', { email: undefined, linkedin: 'https://www.linkedin.com/in/pat' }));
    await markOutreachStop('owner', 'other@acme.com', { receivedAt: T(2), kind: 'asked_to_stop', replyId: 'o' });
    expect(await enrollmentStopOf({ userId: 'owner', listId: 'l1' }, find('li2'), { linkedin: true })).toMatchObject({ kind: 'asked_to_stop' });
    mockMode.mockResolvedValue('detect');
    const none: any[] = [];
    expect(await isEnrollmentStopped({ userId: 'owner', listId: 'l1' }, find('a'), {}, (r) => none.push(r))).toBe(false);
    expect(none).toEqual([]);
  });

  it('a request to stop is refused like "not interested" (stoppedRecipients kind; enrolment counts it with not interested)', async () => {
    await markOutreachStop('owner', PAT, { receivedAt: T(1), kind: 'asked_to_stop', replyId: 'r1' });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([{ address: PAT, kind: 'asked_to_stop' }]);
    const check = await enrollmentStops('owner', [{ leadEmail: PAT, listId: 'l1' }]);
    expect(check!({ leadEmail: PAT, listId: 'l1' })).toBe('asked_to_stop');
  });
});
