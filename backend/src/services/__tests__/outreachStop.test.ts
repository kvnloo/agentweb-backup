/**
 * ENG-3401: who a reply to our outreach keeps out of automated outreach, on the real store (outreachStopStore) over an in-memory table that keeps DynamoDB's conditions,
 * and an in-memory CRM for the display copies.
 */
let rows: any[];
const mockMode = jest.fn();
jest.mock('../replyOptOutMode', () => ({ getReplyStopMode: () => mockMode() }));
jest.mock('../db', () => ({
  crmDb: { findAllLeadsByEmail: jest.fn(), getLeadById: jest.fn(), setLeadOutreachStop: jest.fn(), getLeadListById: jest.fn() },
  userDb: { getUserById: jest.fn() }, orgDb: { getOrgMembers: jest.fn() },
}));
jest.mock('../crmAccessControl', () => ({ canAccessCrmList: jest.fn() }));
import { crmDb, orgDb, userDb } from '../db';
import { canAccessCrmList } from '../crmAccessControl';
import {
  answeredMessage, enrollmentStops, isEnrollmentStopped, leftOutNote, linkedInLeadRefusal, markOutreachStop, outreachStopNotice, resumeOutreach, stoppedEmails, stoppedRecipients,
  type Answering,
} from '../outreachStop';
import { getStop, markStop, setOutreachStoreClient } from '../outreachStopStore';
import { fakeOutreachStoreClient, type FakeStoreClient } from './helpers/fakeOutreachStoreClient';

const db = crmDb as any;
const PAT = 'pat@acme.com';
const T = (h: number) => new Date(Date.parse('2026-12-18T00:00:00Z') + h * 3600_000).toISOString();
const row = (leadId: string, over: Record<string, unknown> = {}) => ({ listId: 'l1', leadId, userId: 'owner', email: PAT, ...over });
const find = (leadId: string) => rows.find((r) => r.leadId === leadId);
const reply = (h: number, kind: 'replied' | 'not_interested' = 'replied', replyId = `r${h}`) => markOutreachStop('owner', PAT, { receivedAt: T(h), kind, replyId });
let store: FakeStoreClient;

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
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
  });

  it('the stop itself cannot be written: failed, so the caller tries again', async () => {
    store.fail.get = { code: 'InternalServerError', times: 1 };
    expect(await reply(1)).toEqual({ stopped: 0, failed: 1 });
    expect(await reply(1)).toEqual({ stopped: 1, failed: 0 });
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
    expect(store.calls).toEqual({ get: 1 });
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

  it.each(['off', 'detect'])('setting %s: nobody is kept out, even with stops from before, and nothing is read', async (mode) => {
    await reply(1);
    store.calls = {};
    mockMode.mockResolvedValue(mode);
    expect(await isEnrollmentStopped(enrollment(), find('a'))).toBe(false);
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([]);
    expect(await enrollmentStops('owner', [{ leadEmail: PAT }])).toBeNull();
    expect(await outreachStopNotice(['owner'], find('a'))).toBeNull();
    expect(store.calls).toEqual({});
  });

  it('setting unreadable: somebody stopped is still kept out, nobody else; a failed read throws so that the send waits', async () => {
    mockMode.mockResolvedValue('unknown');
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([]);
    await reply(1);
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    await expect(stoppedRecipients(['owner'], [PAT])).rejects.toThrow();
    store.fail.get = { code: 'ThrottlingException', times: 1 };
    await expect(isEnrollmentStopped(enrollment(), find('a'))).rejects.toThrow();
  });

  it('enrolling many: one batch read for all of them, tells which, enrols when the read fails (the worker checks again), leaves a LinkedIn identity alone', async () => {
    await reply(1, 'not_interested');
    await markOutreachStop('owner', 'lee@acme.com', { receivedAt: T(1), kind: 'replied', replyId: 'l' });
    store.calls = {};
    const inputs = [PAT, 'lee@acme.com', 'new@acme.com', 'https://www.linkedin.com/in/pat/', ...Array.from({ length: 50 }, (_, i) => `n${i}@x.com`)].map((leadEmail) => ({ leadEmail }));
    const check = (await enrollmentStops('owner', inputs))!;
    expect(store.calls).toEqual({ batchGet: 1 });
    expect(inputs.slice(0, 4).map(check)).toEqual(['not_interested', 'replied', null, null]);
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    expect(await enrollmentStops('owner', inputs)).toBeNull();
  });

  it('for a push: which addresses, as given', async () => {
    await reply(1);
    expect([...(await stoppedEmails(['owner'], ['Pat@Acme.com ', 'new@acme.com']))]).toEqual(['pat@acme.com']);
  });
});

describe('an agent answering a stopped person', () => {
  const answering = (over: Partial<Answering> = {}, message: any = { id: 'r1', author: PAT, at: Date.parse(T(1)) }): Answering => ({
    accountId: 'me@ours.com', messageId: message?.id ?? 'm', unattended: false, read: jest.fn().mockResolvedValue(message), ...over,
  });

  it('the reply that stopped them, or a later message of theirs, may be answered: nobody is refused and the caller is told to claim it', async () => {
    await reply(1);
    const a = answering();
    expect(await stoppedRecipients(['owner'], [PAT], a)).toEqual([]);
    expect(a.answered).toEqual({ accountId: 'me@ours.com', messageId: 'r1' });
    const later = answering({}, { id: 'm9', author: PAT, at: Date.parse(T(9)) });
    expect(await stoppedRecipients(['owner'], [PAT], later)).toEqual([]);
  });

  it('nobody stopped: the message is not read and nothing is claimed', async () => {
    const a = answering();
    expect(await stoppedRecipients(['owner'], [PAT], a)).toEqual([]);
    expect(a.read).not.toHaveBeenCalled();
    expect(a.answered).toBeUndefined();
  });

  it.each([
    ['in an unattended run', { unattended: true }, undefined],
    ['an older message of theirs, from before the stop', {}, { id: 'old', author: PAT, at: Date.parse(T(0)) }],
    ['a message somebody else wrote', {}, { id: 'r1x', author: 'eve@evil.example', at: Date.parse(T(9)) }],
    ['a message whose author could not be verified', {}, { id: 'r1x', author: null, at: Date.parse(T(9)) }],
    ['a message that could not be read', {}, null],
  ])('refused %s', async (_n, over, message) => {
    await reply(1);
    const a = answering(over, message === undefined ? { id: 'r1', author: PAT, at: Date.parse(T(1)) } : message);
    expect(await stoppedRecipients(['owner'], [PAT], a)).toEqual([PAT]);
    expect(a.answered).toBeUndefined();
  });

  it('refused when they said they are not interested, even answering that very reply', async () => {
    await reply(1, 'not_interested');
    expect(await stoppedRecipients(['owner'], [PAT], answering())).toEqual([PAT]);
  });

  it('refused when somebody else stopped is also a recipient', async () => {
    await reply(1);
    await markOutreachStop('owner', 'bob@acme.com', { receivedAt: T(1), kind: 'replied', replyId: 'b' });
    expect(await stoppedRecipients(['owner'], [PAT, 'Bob <bob@acme.com>', ['new@x.com']], answering())).toEqual(['bob@acme.com']);
  });

  describe('answeredMessage', () => {
    const AUTH = 'mx.google.com; dkim=pass header.i=@acme.com header.s=s header.b=b; spf=pass smtp.mailfrom=pat@acme.com; dmarc=pass (p=NONE) header.from=acme.com';
    const gmail = (over = {}) => ({ getInboundMessage: jest.fn().mockResolvedValue({ id: 'm1', fromHeaders: [`Pat <${PAT}>`], authenticationResults: AUTH, receivedAt: T(3), ...over }), getEmails: jest.fn() }) as any;
    it.each([
      ['their own message', {}, PAT], ['a forged From', { authenticationResults: AUTH.replace('dmarc=pass', 'dmarc=fail') }, null], ['our own sent message (no result from Google)', { authenticationResults: undefined }, null],
      ['two From headers', { fromHeaders: [PAT, 'eve@evil.example'] }, null],
    ])('Gmail: %s', async (_n, over, author) => expect(await answeredMessage(gmail(over), 'owner', 'me', 'm1')).toEqual({ id: 'm1', author, at: Date.parse(T(3)) }));
    it('Gmail: another message than asked for is nothing', async () => expect(await answeredMessage(gmail({ id: 'm2' }), 'owner', 'me', 'm1')).toBeNull());
    it('Outlook: its one plain From and its time; an error, a missing id or no message is nothing', async () => {
      const outlook = (result: any) => ({ getEmails: jest.fn().mockResolvedValue(result) }) as any;
      expect(await answeredMessage(outlook([{ id: 'm1', from: `Pat <${PAT}>`, date: T(4) }]), 'o', 'me', 'm1')).toEqual({ id: 'm1', author: PAT, at: Date.parse(T(4)) });
      expect(await answeredMessage(outlook([{ id: 'm1', error: 'gone' }]), 'o', 'me', 'm1')).toBeNull();
      expect(await answeredMessage({ getEmails: jest.fn().mockRejectedValue(new Error('x')) } as any, 'o', 'me', 'm1')).toBeNull();
      expect(await answeredMessage(outlook([]), 'o', 'me', undefined)).toBeNull();
    });
  });
});

describe('bringing back', () => {
  it('for the whole organisation: the stop is lifted, who is recorded, the display copies cleared; the old reply read again (a restart) does not stop them', async () => {
    await reply(1, 'not_interested');
    expect(await resumeOutreach(['mate'], find('c'), 'person-1')).toEqual({ resumed: 1, failed: 0 });
    expect(await getStop('org:org', PAT)).toMatchObject({ resumedBy: 'person-1', resumedAt: T(100) });
    for (const id of ['a', 'b', 'c']) expect(find(id).outreachStop).toBeUndefined();
    expect(await reply(1, 'not_interested')).toEqual({ stopped: 0, failed: 0, lifted: true });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([]);
  });

  it('they reply after being brought back: stopped again', async () => {
    await reply(1, 'not_interested');
    await resumeOutreach(['owner'], find('a'), 'p');
    jest.setSystemTime(Date.parse(T(120)));
    await reply(110);
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
    expect(find('a').outreachStop).toEqual({ at: T(110), kind: 'replied' });
  });

  it('a reply recorded between the read and the write wins and is reported', async () => {
    await reply(1);
    const update = store.update;
    store.update = (p: any) => ({ promise: async () => { await markStop('org:org', PAT, { at: T(99), kind: 'replied', replyId: 'late' }); return update(p).promise(); } });
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 0, failed: 1 });
    expect(await stoppedRecipients(['owner'], [PAT])).toEqual([PAT]);
  });

  it('nothing to lift: nothing changes', async () => {
    expect(await resumeOutreach(['owner'], find('a'), 'p')).toEqual({ resumed: 0, failed: 0 });
  });
});

describe('LinkedIn sends to a lead', () => {
  beforeEach(() => {
    db.getLeadListById.mockResolvedValue({ listId: 'l1', userId: 'owner' });
    (canAccessCrmList as jest.Mock).mockResolvedValue(true);
  });
  it('refused for somebody who replied, or who is do-not-contact; goes for anybody else', async () => {
    expect(await linkedInLeadRefusal('owner', 'l1', 'a')).toBeNull();
    await reply(1);
    expect(await linkedInLeadRefusal('owner', 'l1', 'a')).toMatchObject({ blocked: true, reason: 'replied' });
    find('b').contactStatus = 'do-not-contact';
    find('b').listId = 'l1';
    expect(await linkedInLeadRefusal('owner', 'l1', 'b')).toMatchObject({ blocked: true, reason: 'do_not_contact' });
  });
  it('no lead named, or a list the caller cannot see: nothing to check here', async () => {
    await reply(1);
    expect(await linkedInLeadRefusal('owner', undefined, 'a')).toBeNull();
    (canAccessCrmList as jest.Mock).mockResolvedValue(false);
    expect(await linkedInLeadRefusal('owner', 'l1', 'a')).toBeNull();
  });
  it('a read that fails refuses', async () => {
    db.getLeadById.mockRejectedValue(new Error('down'));
    expect(await linkedInLeadRefusal('owner', 'l1', 'a')).toMatchObject({ blocked: true, reason: 'replied_unverified' });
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
