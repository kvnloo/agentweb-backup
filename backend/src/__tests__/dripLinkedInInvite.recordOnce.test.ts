/**
 * ENG-3261: one connection request is recorded on the contact once, whoever records it. Found on the test server's stale-pass race: pass B was still working
 * an enrollment after server A took its stale claim and sent the request; B then found A's request claim (same enrollment, same step: it reads as B's own
 * earlier attempt) and recorded the request again from its stale copy of the lead, as an id-less record. A record with LinkedIn's id after an id-less one
 * was a second "request sent" entry on the timeline; an id-less one after A's rewrote the contact's sent date and the cached request's id.
 *
 * The real connection-request step and the real CRM mirror; LinkedIn is faked, and the contact store is in memory with the table's compare-and-swap append
 * (crmDb.addLeadEngagement's expectedUpdatedAt). The request claims keep the table's promises, as in dripSequenceWorker.linkedInInvite.test.ts.
 */
jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn(), findLeadByLinkedinInList: jest.fn(), createLead: jest.fn(), updateLead: jest.fn(), addLeadEngagement: jest.fn() },
}));
jest.mock('../services/unipileSentInvitationsDb', () => ({
  getSentInvitationByProfileUrlAndAccount: jest.fn(),
  upsertSentInvitation: jest.fn(),
  profileUrlFromPublicId: (id: string) => `https://www.linkedin.com/in/${id}/`,
}));
jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: {
    resolveAccountId: jest.fn(), resolveProviderId: jest.fn(), probeAccountSession: jest.fn(), getLinkedInProfile: jest.fn(), getInviteCharLimitForAccount: jest.fn(),
    isUnderInvitationCooldown: jest.fn(), sendInvitation: jest.fn(), getAccountMemberId: jest.fn(), listUserOwnedUnipileAccountIds: jest.fn(),
  },
}));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({
  resolveLinkedInAccountForWrite: jest.fn(), paceLinkedInWrite: jest.fn(), releaseLinkedInDailySlot: jest.fn(), peekLinkedInWriteRoom: jest.fn(),
}));
jest.mock('../services/unipileConnectionsDb', () => ({ getConnectionByProfileUrlAndAccount: jest.fn(), getConnectionByMemberAndAccount: jest.fn() }));
jest.mock('../services/dripSequenceDb', () => ({
  dripSequenceDb: {},
  linkedInInviteClaimKey: { byProfile: (u: string, url: string) => `p#${u}#${url.toLowerCase()}`, byMember: (m: string, p: string) => `m#${m}#${p}` },
}));

import { sendLinkedInInviteStep, forgetUnclearBackoffs } from '../services/dripLinkedInInvite';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { crmDb } from '../services/db';
import { getSentInvitationByProfileUrlAndAccount, upsertSentInvitation } from '../services/unipileSentInvitationsDb';
import { getConnectionByMemberAndAccount, getConnectionByProfileUrlAndAccount } from '../services/unipileConnectionsDb';
import * as gate from '../services/agentMode/linkedInDailyVolumeGate';
import { forgetLinkedInBackoffs, forgetLinkedInMemberIds } from '../services/dripLinkedInReads';

const li = linkedInOutreachService as any;
const db = dripSequenceDb as any;
const crm = crmDb as any;
const NOW = Date.parse('2026-12-20T10:00:00Z');
const MIN = 60 * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const URL = 'https://www.linkedin.com/in/ada-lovelace/';
const SENT = 'linkedin.invite.sent';

const invite = { stepId: 'i', stepNumber: 1, name: 'Invite', channel: 'linkedin', delayDays: 0, linkedInAction: 'invite', messageText: 'Hi {{firstName}}, shall we connect?' };
const enrollment = (over: any = {}) => ({
  enrollmentId: 'e1', sequenceId: 'seq-1', leadId: 'lead-1', listId: 'list-1', leadEmail: 'ada@engines.io', userId: 'user-1', currentStep: 0, status: 'active',
  enrolledAt: '2026-12-10T00:00:00Z', nextSendAt: iso(NOW), ...over,
});

let clock: number; let claims: Record<string, any>; let leads: Record<string, any>; let cache: Record<string, any>; let version: number;
/** Set by a test: the next reads of the contact are held until this many have been made (two recorders that both read before either writes). */
let readers: { want: number; waiting: Array<() => void>; order?: number[] } | null;

const key = (listId: string, leadId: string) => `${listId}/${leadId}`;
const copy = (x: any) => JSON.parse(JSON.stringify(x));
const ada = (over: any = {}) => ({ leadId: 'lead-1', listId: 'list-1', linkedin: URL, email: 'ada@engines.io', firstName: 'Ada', lastName: 'Lovelace', company: 'Engines Ltd', status: 'new', ...over });
const sentOn = (leadId = 'lead-1', listId = 'list-1') => (leads[key(listId, leadId)].engagements ?? []).filter((e: any) => e.eventType === SENT);

beforeEach(() => {
  jest.resetAllMocks();
  forgetLinkedInBackoffs(); forgetLinkedInMemberIds(); forgetUnclearBackoffs();
  // Only the clock is faked (the records' times come from it); timers run as they do.
  jest.useFakeTimers({ now: NOW, doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] });
  clock = NOW;
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  claims = {}; cache = {}; version = 0; readers = null;
  leads = { [key('list-1', 'lead-1')]: { ...ada(), updatedAt: `v${version}` } };

  Object.assign(db, {
    getLinkedInInviteClaim: jest.fn(async (k: string) => claims[k] ?? null),
    claimLinkedInInvite: jest.fn(async (k: string, c: any) => { const held = claims[k]; if (held && !held.voided) return held.token === c.token ? null : held; claims[k] = c; return null; }),
    releaseLinkedInInviteClaim: jest.fn(async (k: string, token: string) => { if (claims[k]?.token === token) delete claims[k]; }),
    voidLinkedInInviteClaim: jest.fn(async () => {}),
    setEnrollmentLinkedInSender: jest.fn(async () => {}),
    setEnrollmentLinkedInProviderId: jest.fn(async () => {}),
    setLinkedInNotThisPerson: jest.fn(async () => {}),
  });

  // The contact store: every write moves updatedAt, and a guarded append lands only while updatedAt is still the one the caller read.
  crm.getLeadById.mockImplementation(async (listId: string, leadId: string) => {
    const snapshot = leads[key(listId, leadId)] ? copy(leads[key(listId, leadId)]) : null;
    if (readers) {
      const r = readers;
      await new Promise<void>((resolve) => { r.waiting.push(resolve); if (r.waiting.length === r.want) { readers = null; release(r); } });
    }
    return snapshot;
  });
  crm.findLeadByLinkedinInList.mockResolvedValue(null);
  crm.updateLead.mockImplementation(async (listId: string, leadId: string, patch: any) => {
    Object.assign(leads[key(listId, leadId)], patch, { updatedAt: `v${++version}` });
    return copy(leads[key(listId, leadId)]);
  });
  crm.addLeadEngagement.mockImplementation(async (listId: string, leadId: string, e: any, opts: any = {}) => {
    const lead = leads[key(listId, leadId)];
    if (opts.expectedUpdatedAt !== undefined && lead.updatedAt !== opts.expectedUpdatedAt) throw Object.assign(new Error('changed'), { preconditionFailed: true });
    lead.engagements = [...(lead.engagements ?? []), e];
    lead.updatedAt = `v${++version}`;
  });
  (upsertSentInvitation as jest.Mock).mockImplementation(async (inv: any) => { cache[`${inv.accountId}|${inv.invitedUserPublicId}`] = inv; });
  (getSentInvitationByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByMemberAndAccount as jest.Mock).mockResolvedValue(null);
  (gate as any).resolveLinkedInAccountForWrite.mockResolvedValue({ ownerUserId: 'user-1', configuredDailyInviteCap: 10, dailyVolumeState: null, connectedAt: null });
  li.resolveAccountId.mockResolvedValue('own-1');
  li.resolveProviderId.mockResolvedValue('prov-ada');
  li.probeAccountSession.mockResolvedValue('connected');
  li.getAccountMemberId.mockImplementation(async (id: string) => `member-of-${id}`);
  li.listUserOwnedUnipileAccountIds.mockResolvedValue(['own-1']);
  li.getLinkedInProfile.mockResolvedValue({ provider_id: 'prov-ada', public_identifier: 'ada-lovelace', first_name: 'Ada', last_name: 'Lovelace', network_distance: 'SECOND_DEGREE' });
  li.getInviteCharLimitForAccount.mockResolvedValue(200);
  li.isUnderInvitationCooldown.mockReturnValue(false);
  li.sendInvitation.mockResolvedValue({ invitation_id: 'inv-1' });
});
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

const later = (ms: number) => { clock += ms; jest.setSystemTime(clock); };

/** Lets the held reads go, in the order a test asked for (each one's recording runs to its end before the next read returns). */
function release(r: { waiting: Array<() => void>; order?: number[] }): void {
  const order = r.order ?? r.waiting.map((_, i) => i);
  void order.reduce((p, i) => p.then(async () => { r.waiting[i](); for (let t = 0; t < 20; t++) await new Promise((done) => setImmediate(done)); }), Promise.resolve());
}

/** One pass's connection-request step, as the worker runs it, from that pass's own copy of the enrollment and of the lead. */
const pass = (lead: any = copy(leads[key('list-1', 'lead-1')]), over: any = {}) => sendLinkedInInviteStep({
  enrollment: enrollment(over) as any, step: invite as any, lead, msgVars: { firstName: lead.firstName },
  resolveAccount: async () => 'own-1', pace: async () => async () => {}, stillWanted: async () => true,
});
const cached = () => cache['own-1|ada-lovelace'];

describe('a request is recorded on the contact once, whoever records it', () => {
  it('A recorded it first: B, finding A\'s claim from its stale copy, adds nothing and leaves the sent date and the cached request as A wrote them', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]); // B read the lead before A sent
    expect(await pass()).toEqual({ delivered: true });
    const aSentAt = leads[key('list-1', 'lead-1')].linkedInInviteSentAt;
    later(11 * MIN);
    expect(await pass(stale)).toEqual(expect.objectContaining({ delivered: true }));

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toEqual([expect.objectContaining({ eventData: expect.objectContaining({ invitationId: 'inv-1' }) })]);
    expect(leads[key('list-1', 'lead-1')].linkedInInviteSentAt).toBe(aSentAt);
    expect(cached()).toMatchObject({ invitationId: 'inv-1', sentAt: aSentAt });
  });

  it('B recorded it first (A was still waiting for LinkedIn\'s answer): A\'s record with LinkedIn\'s id is not a second entry, and its id is cached', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    li.sendInvitation.mockImplementationOnce(async () => {
      later(11 * MIN);
      await pass(stale); // B finds A's claim and records the request, without LinkedIn's id
      return { invitation_id: 'inv-1' };
    });
    expect(await pass()).toEqual({ delivered: true });

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toHaveLength(1);
    expect(sentOn()[0].eventData.requestKey).toBe(Object.values(claims)[0].token);
    expect(cached()).toMatchObject({ invitationId: 'inv-1' });
  });

  it.each([
    ['B writes first', [0, 1]],
    ['A writes first', [1, 0]],
  ])('both read the contact before either wrote (%s): one entry, and the cached request keeps LinkedIn\'s id', async (_name, order) => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    let b: Promise<unknown> = Promise.resolve();
    li.sendInvitation.mockImplementationOnce(async () => {
      readers = { want: 2, waiting: [], order }; // B's read of the contact comes first (it is under way already), then A's
      b = pass(stale);
      later(MIN);
      return { invitation_id: 'inv-1' };
    });
    await pass();
    await b;

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toHaveLength(1);
    expect(sentOn()[0].eventData.invitationId).toBe(order[0] === 0 ? '' : 'inv-1'); // the first writer's record is the one kept
    expect(cached()).toMatchObject({ invitationId: 'inv-1' });
    expect(leads[key('list-1', 'lead-1')].linkedInInviteSentAt).toBeDefined();
  });

  it('A died after LinkedIn took the request and before it recorded it: the next pass records it, once, and later passes add nothing', async () => {
    db.setEnrollmentLinkedInSender.mockRejectedValueOnce(new Error('process died'));
    await expect(pass()).rejects.toThrow('process died');
    expect(sentOn()).toHaveLength(0);

    later(11 * MIN);
    const stale = copy(leads[key('list-1', 'lead-1')]);
    expect(await pass(stale)).toEqual(expect.objectContaining({ delivered: true }));
    expect(sentOn()).toEqual([expect.objectContaining({ eventData: expect.objectContaining({ invitationId: '', requestKey: Object.values(claims)[0].token }) })]);
    const sentAt = leads[key('list-1', 'lead-1')].linkedInInviteSentAt;
    expect(sentAt).toBe(iso(clock));
    expect(cached()).toMatchObject({ invitationId: '', sentAt });

    later(11 * MIN);
    await pass(stale); // one more pass from a copy read before that record
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toHaveLength(1);
    expect(leads[key('list-1', 'lead-1')].linkedInInviteSentAt).toBe(sentAt);
  });

  it('two sequences for the same person on the same account: one request, recorded once; the other sequence passes it over as today', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    expect(await pass()).toEqual({ delivered: true });
    expect(await pass(stale, { enrollmentId: 'e2', sequenceId: 'seq-2' })).toEqual({ delivered: false, note: 'Connection request not sent: this person was already invited.' });
    // The same person as a contact of another list, in a third sequence.
    leads[key('list-2', 'lead-9')] = { ...ada({ leadId: 'lead-9', listId: 'list-2' }), updatedAt: 'v0' };
    expect(await pass(copy(leads[key('list-2', 'lead-9')]), { enrollmentId: 'e3', sequenceId: 'seq-3', listId: 'list-2', leadId: 'lead-9' }))
      .toEqual({ delivered: false, note: 'Connection request not sent: this person was already invited.' });

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toHaveLength(1);
    expect(sentOn('lead-9', 'list-2')).toHaveLength(0);
  });

  it('a new request days after an earlier one was withdrawn is recorded again, also when LinkedIn\'s answer to it was lost', async () => {
    // The earlier request, recorded by a sequence and withdrawn since (its claim is gone; the timeline keeps its entry).
    leads[key('list-1', 'lead-1')].engagements = [{ eventType: SENT, eventData: { note: '', accountId: 'own-1', linkedin: 'https://www.linkedin.com/in/ada-lovelace', invitationId: 'inv-old', requestKey: 'old-claim' }, createdAt: iso(NOW - 5 * 24 * 60 * MIN) }];
    li.sendInvitation.mockRejectedValueOnce(new Error('socket hang up')); // no clear answer: it may be out, so it is recorded without LinkedIn's id
    expect(await pass()).toEqual(expect.objectContaining({ delivered: true }));

    expect(sentOn()).toHaveLength(2);
    expect(sentOn()[1].eventData).toMatchObject({ invitationId: '', requestKey: Object.values(claims)[0].token });
    expect(leads[key('list-1', 'lead-1')].linkedInInviteSentAt).toBe(iso(NOW));
  });

  it('a new request days after a withdrawal, with LinkedIn\'s id: recorded again', async () => {
    leads[key('list-1', 'lead-1')].engagements = [{ eventType: SENT, eventData: { note: '', accountId: 'own-1', linkedin: 'https://www.linkedin.com/in/ada-lovelace', invitationId: 'inv-old', requestKey: 'old-claim' }, createdAt: iso(NOW - 5 * 24 * 60 * MIN) }];
    expect(await pass()).toEqual({ delivered: true });
    expect(sentOn().map((e: any) => e.eventData.invitationId)).toEqual(['inv-old', 'inv-1']);
  });
});
