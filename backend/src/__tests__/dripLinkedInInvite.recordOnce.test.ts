/**
 * ENG-3261: one connection request is recorded on the contact once, whoever records it. Found on the test server's stale-pass race: pass B was still working
 * an enrollment after server A took its stale claim and sent the request; B then found A's request claim (same enrollment, same step: it reads as B's own
 * earlier attempt) and recorded the request again from its stale copy of the lead, as an id-less record. A record with LinkedIn's id after an id-less one
 * was a second "request sent" entry on the timeline; an id-less one after A's rewrote the contact's sent date and the cached request's id.
 *
 * The review of ENG-3261 (M2): a pass records a request claim of its own step only while it still holds the enrollment's claim. B, having outlived its
 * claim, records nothing: the server holding the enrollment's claim (A sending it, or C after A's claim went stale) is the one that records. When C recorded
 * it without LinkedIn's id while A was still waiting for LinkedIn's answer, A's record puts the id on C's entry (m1), so a later re-mirror by id (the
 * reconciliation, Emma's send-time check) adds nothing.
 *
 * The real connection-request step and the real CRM mirror; LinkedIn is faked, and the contact store is in memory with the table's compare-and-swap append
 * (crmDb.addLeadEngagement's expectedUpdatedAt, crmDb.setLeadEngagementInvitationId). The request claims keep the table's promises, as in
 * dripSequenceWorker.linkedInInvite.test.ts; the enrollment's claim is the row the step reads consistently.
 */
jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn(), findLeadByLinkedinInList: jest.fn(), createLead: jest.fn(), updateLead: jest.fn(), addLeadEngagement: jest.fn(), setLeadEngagementInvitationId: jest.fn() },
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

import { sendLinkedInInviteStep, forgetUnclearBackoffs, LinkedInStepWaitError } from '../services/dripLinkedInInvite';
import { mirrorLinkedInInviteToCrm } from '../services/linkedInInviteCrmMirror';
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

let clock: number; let claims: Record<string, any>; let leads: Record<string, any>; let cache: Record<string, any>; let version: number; let events: number;
/** The enrollment as the table has it: whose claim it is under now. */
let row: { status: string; currentStep: number; claimedAt?: string };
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
  claims = {}; cache = {}; version = 0; events = 0; readers = null;
  row = { status: 'active', currentStep: 0, claimedAt: CLAIM_A };
  leads = { [key('list-1', 'lead-1')]: { ...ada(), updatedAt: `v${version}` } };

  Object.assign(db, {
    getLinkedInInviteClaim: jest.fn(async (k: string) => claims[k] ?? null),
    claimLinkedInInvite: jest.fn(async (k: string, c: any) => { const held = claims[k]; if (held && !held.voided) return held.token === c.token ? null : held; claims[k] = c; return null; }),
    releaseLinkedInInviteClaim: jest.fn(async (k: string, token: string) => { if (claims[k]?.token === token) delete claims[k]; }),
    voidLinkedInInviteClaim: jest.fn(async () => {}),
    setEnrollmentLinkedInSender: jest.fn(async () => {}),
    setEnrollmentLinkedInProviderId: jest.fn(async () => {}),
    setLinkedInNotThisPerson: jest.fn(async () => {}),
    getEnrollment: jest.fn(async () => ({ enrollmentId: 'e1', ...row })),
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
    lead.engagements = [...(lead.engagements ?? []), { ...e, eventId: `ev-${++events}` }];
    lead.updatedAt = `v${++version}`;
  });
  crm.setLeadEngagementInvitationId.mockImplementation(async (listId: string, leadId: string, index: number, eventId: string, invitationId: string, expected: string) => {
    const lead = leads[key(listId, leadId)];
    if (lead.updatedAt !== expected || lead.engagements?.[index]?.eventId !== eventId) throw Object.assign(new Error('changed'), { preconditionFailed: true });
    lead.engagements[index].eventData.invitationId = invitationId;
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
/** The claims of the enrollment: A's pass, then (A's claim gone stale) C's, then B's. */
const CLAIM_A = iso(NOW); const CLAIM_C = iso(NOW + 11 * MIN); const CLAIM_B = iso(NOW + 22 * MIN);
/** Another server's pass takes the enrollment's claim (the one before it outlived its own). */
const takes = (claim: string) => { row.claimedAt = claim; };

/** Lets the held reads go, in the order a test asked for (each one's recording runs to its end before the next read returns). */
function release(r: { waiting: Array<() => void>; order?: number[] }): void {
  const order = r.order ?? r.waiting.map((_, i) => i);
  void order.reduce((p, i) => p.then(async () => { r.waiting[i](); for (let t = 0; t < 20; t++) await new Promise((done) => setImmediate(done)); }), Promise.resolve());
}

/** One pass's connection-request step, as the worker runs it, from that pass's own copy of the enrollment and of the lead. */
const pass = (lead: any = copy(leads[key('list-1', 'lead-1')]), over: any = {}) => sendLinkedInInviteStep({
  enrollment: enrollment({ claimedAt: row.claimedAt, ...over }) as any, step: invite as any, lead, msgVars: { firstName: lead.firstName },
  resolveAccount: async () => 'own-1', pace: async () => async () => {}, stillWanted: async () => true,
});
const cached = () => cache['own-1|ada-lovelace'];

describe('a request is recorded on the contact once, whoever records it', () => {
  it('A recorded it first (and died before moving on): C, holding the enrollment now and finding A\'s claim from its stale copy, adds nothing and leaves the sent date and the cached request as A wrote them', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]); // C read the lead before A sent
    expect(await pass()).toEqual({ delivered: true });
    const aSentAt = leads[key('list-1', 'lead-1')].linkedInInviteSentAt;
    later(11 * MIN);
    takes(CLAIM_C);
    expect(await pass(stale)).toEqual(expect.objectContaining({ delivered: true }));

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toEqual([expect.objectContaining({ eventData: expect.objectContaining({ invitationId: 'inv-1' }) })]);
    expect(leads[key('list-1', 'lead-1')].linkedInInviteSentAt).toBe(aSentAt);
    expect(cached()).toMatchObject({ invitationId: 'inv-1', sentAt: aSentAt });
  });

  it('C recorded it first (A had outlived its claim and was still waiting for LinkedIn\'s answer): A\'s record is not a second entry, and puts LinkedIn\'s id on C\'s (m1)', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    li.sendInvitation.mockImplementationOnce(async () => {
      later(11 * MIN);
      takes(CLAIM_C);
      await pass(stale); // C holds the enrollment, finds A's claim and records the request, without LinkedIn's id
      return { invitation_id: 'inv-1' };
    });
    expect(await pass()).toEqual({ delivered: true });

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toHaveLength(1);
    expect(sentOn()[0].eventData).toMatchObject({ requestKey: Object.values(claims)[0].token, invitationId: 'inv-1' });
    expect(cached()).toMatchObject({ invitationId: 'inv-1' });
  });

  it('m1: after that, the reconciliation and Emma\'s send-time check re-mirror the request by its id: nothing is added', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    li.sendInvitation.mockImplementationOnce(async () => {
      later(11 * MIN);
      takes(CLAIM_C);
      await pass(stale);
      return { invitation_id: 'inv-1' };
    });
    await pass();
    crm.findLeadByLinkedinInList.mockImplementation(async (listId: string) => (listId === 'list-1' ? copy(leads[key('list-1', 'lead-1')]) : null));
    const { sentAt } = cached();
    // The reconciliation (linkedInConnectionSyncCron): the cached request, by the account's list, with no lead and no key.
    expect(await mirrorLinkedInInviteToCrm({ userId: 'user-1', listId: 'list-1', linkedinUrl: 'https://www.linkedin.com/in/ada-lovelace/', firstName: 'Ada', lastName: 'Lovelace', accountId: 'own-1', invitationId: 'inv-1', sentAt }))
      .toMatchObject({ created: false, engagementLogged: false });
    // Emma's send-time check: the same request, with the lead it was asked about.
    expect(await mirrorLinkedInInviteToCrm({ userId: 'user-1', listId: 'list-1', linkedinUrl: URL, leadId: 'lead-1', accountId: 'own-1', invitationId: 'inv-1', sentAt }))
      .toMatchObject({ created: false, engagementLogged: false });
    expect(sentOn()).toHaveLength(1);
    expect(sentOn()[0].eventData.invitationId).toBe('inv-1');
  });

  it('m1: the id is put on C\'s entry also when the contact changed under the first try (read again), and never on another request\'s entry', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    // An earlier request of another key, withdrawn since and recorded without an id: never given this request's id.
    leads[key('list-1', 'lead-1')].engagements = [{ eventType: SENT, eventId: 'ev-old', eventData: { note: '', accountId: 'own-1', linkedin: 'https://www.linkedin.com/in/ada-lovelace', invitationId: '', requestKey: 'old-claim' }, createdAt: iso(NOW - 5 * 24 * 60 * MIN) }];
    li.sendInvitation.mockImplementationOnce(async () => {
      later(11 * MIN);
      takes(CLAIM_C);
      await pass(stale);
      return { invitation_id: 'inv-1' };
    });
    crm.setLeadEngagementInvitationId.mockImplementationOnce(async () => {
      leads[key('list-1', 'lead-1')].updatedAt = `v${++version}`; // someone wrote to the contact meanwhile
      throw Object.assign(new Error('changed'), { preconditionFailed: true });
    });
    await pass();
    expect(crm.setLeadEngagementInvitationId).toHaveBeenCalledTimes(2);
    expect(sentOn().map((e: any) => [e.eventData.requestKey, e.eventData.invitationId])).toEqual([['old-claim', ''], [Object.values(claims)[0].token, 'inv-1']]);
  });

  it('M2: B, which outlived its claim, finds the request claim of C (holding the enrollment, waiting for LinkedIn): B records nothing; C\'s request is refused, and the contact shows no request', async () => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    let b: Promise<unknown> = Promise.resolve();
    takes(CLAIM_C);
    li.sendInvitation.mockImplementationOnce(async () => {
      b = pass(stale, { claimedAt: CLAIM_A }).catch((e) => e); // B's pass, under the claim it no longer holds
      await b;
      throw Object.assign(new Error('LinkedIn refused the note'), { noteQuotaExceeded: true }); // C's request is clearly refused
    });
    expect(await pass()).toEqual({ delivered: false, note: expect.stringContaining('Connection request not sent') });
    expect(await b).toBeInstanceOf(LinkedInStepWaitError);

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toEqual([]);
    expect(leads[key('list-1', 'lead-1')]).not.toHaveProperty('linkedInInviteSentAt');
    expect(cached()).toBeUndefined();
    expect(db.setEnrollmentLinkedInSender).not.toHaveBeenCalled();
    expect(claims).toEqual({}); // C let its claims go: a later request may be sent
  });

  it.each([
    ['C writes first', [0, 1]],
    ['A writes first', [1, 0]],
  ])('both read the contact before either wrote (%s): one entry, with LinkedIn\'s id, and the cached request keeps it', async (_name, order) => {
    const stale = copy(leads[key('list-1', 'lead-1')]);
    let b: Promise<unknown> = Promise.resolve();
    li.sendInvitation.mockImplementationOnce(async () => {
      readers = { want: 2, waiting: [], order }; // C's read of the contact comes first (it is under way already), then A's
      takes(CLAIM_C); // A outlived its claim: C holds the enrollment and records what it finds
      b = pass(stale);
      later(MIN);
      return { invitation_id: 'inv-1' };
    });
    await pass();
    await b;

    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(sentOn()).toHaveLength(1);
    expect(sentOn()[0].eventData.invitationId).toBe('inv-1'); // the first writer's record is the one kept, with LinkedIn's id (m1)
    expect(cached()).toMatchObject({ invitationId: 'inv-1' });
    expect(leads[key('list-1', 'lead-1')].linkedInInviteSentAt).toBeDefined();
  });

  it('A died after LinkedIn took the request and before it recorded it: the next pass records it, once, and later passes add nothing', async () => {
    db.setEnrollmentLinkedInSender.mockRejectedValueOnce(new Error('process died'));
    await expect(pass()).rejects.toThrow('process died');
    expect(sentOn()).toHaveLength(0);

    later(11 * MIN);
    takes(CLAIM_C); // the next pass holds the enrollment: it records the request
    const stale = copy(leads[key('list-1', 'lead-1')]);
    expect(await pass(stale)).toEqual(expect.objectContaining({ delivered: true }));
    expect(sentOn()).toEqual([expect.objectContaining({ eventData: expect.objectContaining({ invitationId: '', requestKey: Object.values(claims)[0].token }) })]);
    const sentAt = leads[key('list-1', 'lead-1')].linkedInInviteSentAt;
    expect(sentAt).toBe(iso(clock));
    expect(cached()).toMatchObject({ invitationId: '', sentAt });

    later(11 * MIN);
    takes(CLAIM_B);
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
