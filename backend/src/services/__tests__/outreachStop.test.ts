/** ENG-3401: the mark that keeps a person who replied out of automated outreach, against an in-memory CRM whose writer keeps the real one's conditions. */
let rows: any[];
let users: Record<string, any>;
const mockMode = jest.fn();
jest.mock('../replyOptOutMode', () => ({ getReplyStopMode: () => mockMode() }));
jest.mock('../db', () => ({
  crmDb: { findAllLeadsByEmail: jest.fn(), getLeadById: jest.fn(), setLeadOutreachStop: jest.fn(), getLeadListById: jest.fn() },
  userDb: { getUserById: jest.fn() }, orgDb: { getOrgMembers: jest.fn() },
}));
import { crmDb, orgDb, userDb } from '../db';
import { activeStop, authorOfMessage, enrollmentStopCheck, isEnrollmentStopped, leftOutNote, markOutreachStop, outreachStopNotice, resumeOutreach, stoppedRecipients } from '../outreachStop';

const db = crmDb as any;
const PAT = 'pat@acme.com';
const T = (h: number) => new Date(Date.parse('2026-12-18T00:00:00Z') + h * 3600_000).toISOString();
const row = (leadId: string, over: Record<string, unknown> = {}) => ({ listId: 'l1', leadId, userId: 'owner', email: PAT, ...over });
const find = (leadId: string) => rows.find((r) => r.leadId === leadId);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const reply = (h: number, kind: 'replied' | 'not_interested' = 'replied') => markOutreachStop('owner', PAT, { receivedAt: T(h), kind });

beforeEach(() => {
  jest.resetAllMocks();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  jest.useFakeTimers({ now: Date.parse(T(100)), doNotFake: ['setImmediate', 'nextTick'] });
  mockMode.mockResolvedValue('mark');
  users = { owner: { orgId: 'org' } };
  (userDb.getUserById as jest.Mock).mockImplementation(async (id: string) => users[id]);
  (orgDb.getOrgMembers as jest.Mock).mockResolvedValue([{ userId: 'owner' }, { userId: 'mate' }]);
  rows = [row('a'), row('b', { listId: 'l2' }), row('c', { listId: 'l3', userId: 'mate' }), row('x', { listId: 'theirs', userId: 'another-customer' })];
  db.findAllLeadsByEmail.mockImplementation(async (email: string) => structuredClone(rows.filter((r) => r.email === email)));
  db.getLeadById.mockImplementation(async (listId: string, leadId: string) => structuredClone(rows.find((r) => r.listId === listId && r.leadId === leadId) ?? null));
  db.setLeadOutreachStop.mockImplementation(async (read: any, stop: any) => {
    const r = rows.find((x) => x.listId === read.listId && x.leadId === read.leadId);
    if (!r || r.email !== read.email || !same(r.outreachStop, read.outreachStop)) return false;
    r.outreachStop = stop;
    return true;
  });
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('marking', () => {
  it('several lists, and two owners in one organisation: every row of ours is marked, another customer\'s never; letter case does not matter', async () => {
    expect(await markOutreachStop('owner', 'Pat@Acme.com', { receivedAt: T(1), kind: 'replied' })).toEqual({ stopped: 3, failed: 0 });
    for (const id of ['a', 'b', 'c']) expect(find(id).outreachStop).toEqual({ at: T(1), kind: 'replied' });
    expect(find('x').outreachStop).toBeUndefined();
  });

  it('the same reply read twice, or by two instances at once, writes the same mark', async () => {
    await Promise.all([reply(1), reply(1)]);
    const before = structuredClone(rows);
    expect(await reply(1)).toEqual({ stopped: 0, failed: 0 });
    expect(rows).toEqual(before);
  });

  it('replies that disagree: "not interested" is never softened by a later or an earlier reply, and the time is the latest one\'s', async () => {
    await reply(1, 'not_interested');
    await reply(5, 'replied');
    expect(find('a').outreachStop).toEqual({ at: T(5), kind: 'not_interested' });
    rows.forEach((r) => delete r.outreachStop);
    await reply(5, 'replied'); // the mailbox is read newest first
    await reply(1, 'not_interested');
    expect(find('a').outreachStop).toEqual({ at: T(5), kind: 'not_interested' });
  });

  it('marking that half-fails reports it, the person is stopped already, and the next try completes it', async () => {
    const write = db.setLeadOutreachStop.getMockImplementation();
    db.setLeadOutreachStop.mockImplementation(async (r: any, s: any) => { if (r.leadId === 'b') throw new Error('throttled'); return write(r, s); });
    expect(await reply(1)).toEqual({ stopped: 2, failed: 1 });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
    db.setLeadOutreachStop.mockImplementation(write);
    expect(await reply(1)).toEqual({ stopped: 1, failed: 0 });
  });

  it('a row deleted, or given another address, after the lookup is neither written nor created', async () => {
    const stale = structuredClone(rows);
    db.findAllLeadsByEmail.mockResolvedValue(stale);
    rows = rows.filter((r) => r.leadId !== 'a');
    find('b').email = 'other@acme.com';
    expect(await reply(1)).toEqual({ stopped: 1, failed: 0 });
    expect(find('a')).toBeUndefined();
    expect(find('b').outreachStop).toBeUndefined();
  });

  it('a row that changes under the write is read again', async () => {
    db.setLeadOutreachStop.mockImplementationOnce(async () => false);
    expect(await reply(1)).toEqual({ stopped: 3, failed: 0 });
  });

  it('a lookup that fails, or is full, throws: the caller tries again', async () => {
    db.findAllLeadsByEmail.mockRejectedValueOnce(new Error('down'));
    await expect(reply(1)).rejects.toThrow();
    db.findAllLeadsByEmail.mockResolvedValueOnce(Array.from({ length: 200 }, (_, i) => row(`n${i}`)));
    await expect(reply(1)).rejects.toThrow();
  });
});

describe('activeStop', () => {
  it.each([
    ['no mark', undefined, null], ['null', null, null], ['a reply', { at: T(1), kind: 'replied' }, 'replied'], ['brought back', { at: T(1), kind: 'replied', resumedAt: T(2) }, null],
    ['a reply after being brought back', { at: T(3), kind: 'replied', resumedAt: T(2) }, 'replied'], ['an unreadable value', 'yes', 'not_interested'], ['no time, brought back', { kind: 'replied', resumedAt: T(2) }, 'replied'],
    ['an unreadable resume', { at: T(1), kind: 'replied', resumedAt: 'soon' }, 'replied'], ['an unknown kind', { at: T(1), kind: '?' }, 'not_interested'],
  ])('%s', (_n, outreachStop, kind) => expect(activeStop({ outreachStop })?.kind ?? null).toBe(kind));
});

describe('bringing back', () => {
  it('clears every row, records who, and reading the old reply again (a restart) does not stop them, not even on a row imported since', async () => {
    await reply(1, 'not_interested');
    expect(await resumeOutreach(['owner'], find('a'), 'person-1')).toEqual({ resumed: 3, failed: 0 });
    expect(find('b').outreachStop).toEqual({ at: T(1), kind: 'not_interested', resumedAt: T(100), resumedBy: 'person-1' });
    rows.push(row('new', { listId: 'l9' }));
    expect(await reply(1, 'not_interested')).toEqual({ stopped: 0, failed: 0, lifted: true });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([]);
  });

  it('they reply again: stopped again; also when that reply came before they were brought back and nobody had read it yet', async () => {
    await reply(1, 'not_interested');
    await resumeOutreach(['owner'], find('a'), 'p');
    await reply(50); // before the resume at 100, not counted until now
    expect(find('a').outreachStop).toEqual({ at: T(50), kind: 'replied' });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
  });

  it('a row that fails, or a reply that arrives meanwhile, is reported and keeps them out', async () => {
    await reply(1);
    const write = db.setLeadOutreachStop.getMockImplementation();
    db.setLeadOutreachStop.mockImplementation(async (r: any, s: any) => { if (r.leadId === 'b') find('b').outreachStop = { at: T(99), kind: 'replied' }; return write(r, s); });
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 2, failed: 1 });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
  });

  it('a mark nobody can read can still be lifted by a person', async () => {
    find('a').outreachStop = 'garbage';
    await resumeOutreach(['owner'], find('a'), 'p');
    expect(activeStop(find('a'))).toBeNull();
  });
});

describe('who is kept out', () => {
  const enrollment = (over = {}) => ({ userId: 'owner', enrolledAt: T(0), ...over });

  it('imported again into another list: kept out, and the new row shows why', async () => {
    await reply(1);
    rows.push(row('new', { listId: 'l9' }));
    expect(await isEnrollmentStopped(enrollment({ enrolledAt: T(9) }), find('new'))).toBe(true);
    expect(find('new').outreachStop).toEqual({ at: T(1), kind: 'replied' });
  });

  it('rows deleted or merged: one row left is enough; the row itself is enough when its address was changed', async () => {
    await reply(1);
    rows = rows.filter((r) => r.leadId === 'c');
    expect(await isEnrollmentStopped(enrollment(), row('merged', { listId: 'l7' }))).toBe(true);
    find('c').email = 'pat.new@acme.com';
    expect(await isEnrollmentStopped(enrollment(), find('c'))).toBe(true);
    expect(await isEnrollmentStopped(enrollment(), { ...find('c'), email: undefined })).toBe(true);
  });

  it('a form they fill in afterwards goes on; one from before the reply does not, and they stay out of everything else', async () => {
    await reply(5);
    expect(await isEnrollmentStopped(enrollment({ inbound: true, enrolledAt: T(6) }), find('a'))).toBe(false);
    expect(await isEnrollmentStopped(enrollment({ autoEnrolled: true, enrolledAt: T(6) }), find('a'))).toBe(false);
    expect(await isEnrollmentStopped(enrollment({ inbound: true, enrolledAt: T(5) }), find('a'))).toBe(true);
    expect(await isEnrollmentStopped(enrollment({ inbound: true, enrolledAt: 'x' }), find('a'))).toBe(true);
    expect(await isEnrollmentStopped(enrollment({ enrolledAt: T(6) }), find('a'))).toBe(true);
    await reply(7); // they answer the form's sequence
    expect(await isEnrollmentStopped(enrollment({ inbound: true, enrolledAt: T(6) }), find('a'))).toBe(true);
  });

  it.each(['off', 'detect'])('setting %s: nobody is kept out, even with marks from before, and nothing is looked up', async (mode) => {
    await reply(1);
    jest.clearAllMocks();
    mockMode.mockResolvedValue(mode);
    expect(await isEnrollmentStopped(enrollment(), find('a'))).toBe(false);
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([]);
    expect(await enrollmentStopCheck('owner')).toBeNull();
    expect(await outreachStopNotice(find('a'))).toBeNull();
    expect(db.findAllLeadsByEmail).not.toHaveBeenCalled();
  });

  it('setting unreadable: somebody marked is still kept out, nobody else; a failed lookup throws so that the send waits', async () => {
    mockMode.mockResolvedValue('unknown');
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([]);
    await reply(1);
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
    db.findAllLeadsByEmail.mockRejectedValue(new Error('down'));
    await expect(stoppedRecipients(['owner'], [PAT])).rejects.toThrow();
    await expect(isEnrollmentStopped(enrollment(), find('a'))).rejects.toThrow();
  });

  it('enrolling: tells which, skips nobody when the lookup fails (the worker checks again), and leaves a LinkedIn identity alone', async () => {
    await reply(1, 'not_interested');
    const check = (await enrollmentStopCheck('owner'))!;
    expect(await check({ listId: 'l1', leadId: 'a', leadEmail: PAT })).toBe('not_interested');
    expect(await check({ listId: 'l1', leadId: 'a', leadEmail: 'https://www.linkedin.com/in/pat/' })).toBeNull();
    db.findAllLeadsByEmail.mockRejectedValue(new Error('down'));
    expect(await check({ listId: 'l1', leadId: 'a', leadEmail: PAT })).toBeNull();
  });

  it('answering them is allowed only when every stopped recipient is the author, who is read only when somebody is stopped', async () => {
    const author = jest.fn().mockResolvedValue(PAT);
    expect(await stoppedRecipients(['owner'], [PAT], author)).toEqual([]);
    expect(author).not.toHaveBeenCalled();
    await reply(1);
    rows.push(row('bob', { email: 'bob@acme.com', outreachStop: { at: T(1), kind: 'replied' } }));
    expect(await stoppedRecipients(['owner'], [PAT, ['new@x.com']], author)).toEqual([]);
    expect(await stoppedRecipients(['owner'], [PAT, 'Bob <bob@acme.com>'], author)).toEqual([PAT, 'bob@acme.com']);
    expect(await stoppedRecipients(['owner'], [PAT], async () => null)).toEqual([PAT]);
  });
});

describe('authorOfMessage', () => {
  const AUTH = 'mx.google.com; dkim=pass header.i=@acme.com header.s=s header.b=b; spf=pass smtp.mailfrom=pat@acme.com; dmarc=pass (p=NONE) header.from=acme.com';
  const gmail = (over = {}) => ({ getInboundMessage: jest.fn().mockResolvedValue({ id: 'm1', fromHeaders: [`Pat <${PAT}>`], authenticationResults: AUTH, ...over }), getEmails: jest.fn() }) as any;
  it.each([
    ['their own message', {}, PAT], ['a forged From', { authenticationResults: AUTH.replace('dmarc=pass', 'dmarc=fail') }, null], ['our own sent message (no result from Google)', { authenticationResults: undefined }, null],
    ['two From headers', { fromHeaders: [PAT, 'eve@evil.example'] }, null], ['another message than asked for', { id: 'm2' }, null],
  ])('Gmail: %s', async (_n, over, expected) => expect(await authorOfMessage(gmail(over), 'owner', 'me', 'm1')).toBe(expected));
  it('Outlook: its one plain From; an error, a missing id or no message is nobody', async () => {
    const outlook = (result: any) => ({ getEmails: jest.fn().mockResolvedValue(result) }) as any;
    expect(await authorOfMessage(outlook([{ id: 'm1', from: `Pat <${PAT}>` }]), 'o', 'me', 'm1')).toBe(PAT);
    expect(await authorOfMessage(outlook([{ id: 'm1', error: 'gone' }]), 'o', 'me', 'm1')).toBeNull();
    expect(await authorOfMessage({ getEmails: jest.fn().mockRejectedValue(new Error('x')) } as any, 'o', 'me', 'm1')).toBeNull();
    expect(await authorOfMessage(outlook([]), 'o', 'me', undefined)).toBeNull();
  });
});

describe('what the customer reads', () => {
  it('on the contact', async () => {
    expect(await outreachStopNotice({ outreachStop: { at: T(1), kind: 'replied' } })).toBe('This person replied to one of your outreach emails on 18 Dec 2026, so they get no more automated outreach. You can still write to them yourself, or bring them back.');
    expect(await outreachStopNotice({ outreachStop: { at: T(1), kind: 'not_interested' } })).toContain('Only a person on your team can bring them back.');
    expect(await outreachStopNotice({})).toBeNull();
  });
  it('on enrolling', () => {
    expect(leftOutNote(1, 0)).toMatch(/^1 person was not enrolled because they already replied to one of your outreach emails\./);
    expect(leftOutNote(0, 2)).toMatch(/^2 people were not enrolled because they answered one of your outreach emails that they are not interested, or asked you to stop\./);
    expect(leftOutNote(2, 1)).toContain('3 people were not enrolled because they already replied to one of your outreach emails (1 of them');
  });
});
