/**
 * ENG-3261, Opslane run 3187: its two setups played through the real worker pass, the real connection-request step and the real
 * linkedInOutreachService.sendInvitation, with only Unipile's client faked: every request that reaches Unipile's invite endpoint is counted.
 * The store is in memory and keeps the table's promises (claims are conditional), as in dripSequenceWorker.linkedInInvite.test.ts.
 */
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null), carryOrgPauseToMembers: jest.fn(async () => []) }));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/db', () => ({ crmDb: { getLeadById: jest.fn(), updateLead: jest.fn(), addLeadEngagement: jest.fn() }, userDb: { getUserById: jest.fn() } }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() } }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), getSettingConsistent: jest.fn() } }));
jest.mock('../services/linkedInInviteCrmMirror', () => ({ mirrorLinkedInInviteToCrm: jest.fn() }));
jest.mock('../services/unipileSentInvitationsDb', () => ({
  getSentInvitationByProfileUrlAndAccount: jest.fn(),
  upsertSentInvitation: jest.fn(),
  profileUrlFromPublicId: (id: string) => `https://www.linkedin.com/in/${id}/`,
}));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({
  resolveLinkedInAccountForWrite: jest.fn(), paceLinkedInWrite: jest.fn(), releaseLinkedInDailySlot: jest.fn(), peekLinkedInWriteRoom: jest.fn(),
}));
jest.mock('../services/sendAsSender', () => ({ sendAsSender: jest.fn(), SenderDailyLimitExceededError: class extends Error {}, SenderLimitUnverifiedError: class extends Error {} }));
jest.mock('../services/unipileConnectionsDb', () => ({ getConnectionByProfileUrlAndAccount: jest.fn(), getConnectionByMemberAndAccount: jest.fn() }));
jest.mock('../services/dripSequenceDb', () => ({
  dripSequenceDb: {},
  linkedInInviteClaimKey: { byProfile: (u: string, url: string) => `p#${u}#${url.toLowerCase()}`, byMember: (m: string, p: string) => `m#${m}#${p}` },
}));

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { crmDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { getSentInvitationByProfileUrlAndAccount } from '../services/unipileSentInvitationsDb';
import * as gate from '../services/agentMode/linkedInDailyVolumeGate';
import { getConnectionByMemberAndAccount, getConnectionByProfileUrlAndAccount } from '../services/unipileConnectionsDb';
import { forgetLinkedInBackoffs, forgetLinkedInMemberIds } from '../services/dripLinkedInReads';
import { forgetUnclearBackoffs } from '../services/dripLinkedInInvite';

const li = linkedInOutreachService as any;
const db = dripSequenceDb as any;
const g = gate as any;
const NOW = Date.parse('2026-12-20T10:00:00Z');
const MIN = 60 * 1000;

let seqs: Record<string, any>; let rows: Record<string, any>; let claims: Record<string, any>; let leads: Record<string, any>; let clock: number;
/** Every request that reached Unipile's invite endpoint, and how it was answered. */
let posts: Array<{ body: any; answered: 'ok' | 'refused' }>;
let answer: (body: any) => Promise<any>;

/** An answer of Unipile's SDK to a request it did not take (UnsuccessfulRequestError carries the response body). */
const refused = (status: number, title: string, type?: string) => Object.assign(new Error('UnsuccessfulRequestError'), { body: { status, title, ...(type ? { type } : {}) } });
const NOTE_REFUSED = refused(422, 'Invalid parameters', 'errors/invalid_parameters'); // what LinkedIn gives a note once a free account's notes are used up
const TAKEN = async () => ({ object: 'UserInvitationSent', invitation_id: `inv-${posts.length}` });

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  forgetLinkedInBackoffs(); forgetLinkedInMemberIds(); forgetUnclearBackoffs();
  process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = '30';
  clock = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  seqs = {}; rows = {}; claims = {}; leads = {}; posts = [];
  answer = TAKEN;
  const client = {
    users: {
      sendInvitation: jest.fn(async (body: any) => {
        const entry: { body: any; answered: 'ok' | 'refused' } = { body: { ...body }, answered: 'ok' };
        posts.push(entry);
        try { return await answer(body); } catch (err) { entry.answered = 'refused'; throw err; }
      }),
    },
    request: { send: jest.fn() },
  };
  jest.spyOn(li, 'getClient').mockResolvedValue(client);
  jest.spyOn(li, 'resolveAccountId').mockResolvedValue('own-1');
  jest.spyOn(li, 'probeAccountSession').mockResolvedValue('connected');
  jest.spyOn(li, 'getAccountMemberId').mockResolvedValue('ACoAAOpslaneAcct000000000000000000000001');
  jest.spyOn(li, 'listUserOwnedUnipileAccountIds').mockResolvedValue(['own-1']);
  jest.spyOn(li, 'getInviteCharLimitForAccount').mockResolvedValue(200); // a free account, as in the run
  jest.spyOn(li, 'getMessagesWithContact').mockResolvedValue([]);
  jest.spyOn(li, 'getLinkedInProfile').mockImplementation(async (url: any) => {
    const slug = String(url).split('/in/')[1].replace(/\/$/, '');
    const [first, last] = slug.split('-');
    return { provider_id: `ACoAAOpslanePerson-${slug}`, public_identifier: slug, first_name: first, last_name: last, network_distance: 'SECOND_DEGREE' };
  });

  Object.assign(db, {
    getAllDueEnrollments: jest.fn(async () => Object.values(rows).filter((r: any) => r.status === 'active' && Date.parse(r.nextSendAt) <= clock).map((r: any) => ({ ...r }))),
    getSequence: jest.fn(async (id: string) => seqs[id]),
    // As the table does: not while another pass holds it (10 minutes), and only while the row is still at the caller's step and still due.
    claimEnrollment: jest.fn(async (id: string, by: string, _s?: number, atStep?: number) => {
      const r = rows[id];
      if (r.claimedAt && Date.parse(r.claimedAt) > clock - 10 * MIN) return false;
      if (atStep !== undefined && !(r.currentStep === atStep && Date.parse(r.nextSendAt) <= clock)) return false;
      Object.assign(r, { claimedAt: new Date(clock).toISOString(), claimedBy: by });
      return true;
    }),
    // As the table does (renewEnrollmentClaim): only while the row is active, at the pass's step and under its claim.
    renewEnrollmentClaim: jest.fn(async (id: string, guard: { step: number; claimedAt?: string }, renewAt: string) => {
      const row = rows[id];
      if (!row || row.status !== 'active' || row.currentStep !== guard.step || (guard.claimedAt && row.claimedAt !== guard.claimedAt)) return false;
      row.claimedAt = renewAt;
      return true;
    }),
    releaseEnrollmentClaim: jest.fn(async (id: string) => { delete rows[id].claimedAt; }),
    exitEnrollment: jest.fn(async (id: string, why: string) => { rows[id].status = `exited:${why}`; delete rows[id].claimedAt; }),
    completeEnrollment: jest.fn(async (id: string, status: string, _r: any, _c: any, delivered: boolean) => {
      Object.assign(rows[id], { status }, delivered ? { lastLinkedInSentAt: new Date(clock).toISOString() } : {});
      delete rows[id].claimedAt; delete rows[id].linkedInWaitReason;
    }),
    advanceEnrollment: jest.fn(async (id: string, step: number, next: string, channel: string, delivered: boolean) => {
      Object.assign(rows[id], { currentStep: step, nextSendAt: next }, delivered && channel === 'linkedin' ? { lastLinkedInSentAt: new Date(clock).toISOString() } : {});
      for (const k of ['claimedAt', 'linkedInWaitSince', 'linkedInWaitStep', 'linkedInWaitReason']) delete rows[id][k];
    }),
    snoozeEnrollment: jest.fn(async (id: string, at: string) => { rows[id].nextSendAt = at; delete rows[id].claimedAt; }),
    waitForLinkedIn: jest.fn(async (id: string, at: string, since: string, step: number, _p = 0, why?: string) => {
      Object.assign(rows[id], { nextSendAt: at, linkedInWaitSince: since, linkedInWaitStep: step, linkedInWaitReason: why });
      delete rows[id].claimedAt;
    }),
    getEnrollment: jest.fn(async (id: string) => ({ ...rows[id] })),
    setEnrollmentStepNotes: jest.fn(async (id: string, n: any[]) => { rows[id].stepNotes = n; }),
    setEnrollmentLinkedInProviderId: jest.fn(async (id: string, p: string) => { rows[id].linkedInProviderId = p; }),
    setLinkedInNotThisPerson: jest.fn(async () => {}),
    setLinkedInMessageFault: jest.fn(async () => {}),
    setEnrollmentLinkedInSender: jest.fn(async (id: string, s: any) => {
      Object.assign(rows[id], { linkedInAccountId: s.accountId, linkedInSenderMemberId: s.senderMemberId ?? undefined }, s.providerId ? { linkedInProviderId: s.providerId } : {});
    }),
    getLinkedInInviteClaim: jest.fn(async (key: string) => claims[key] ?? null),
    claimLinkedInInvite: jest.fn(async (key: string, c: any) => { const held = claims[key]; if (held && !held.voided) return held.token === c.token ? null : held; claims[key] = c; return null; }),
    releaseLinkedInInviteClaim: jest.fn(async (key: string, token: string) => { if (claims[key]?.token === token) delete claims[key]; }),
    voidLinkedInInviteClaim: jest.fn(async (key: string, token: string) => { if (claims[key]?.token === token) claims[key] = { ...claims[key], voided: true }; }),
  });
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 'owner@acme.io' });
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => leads[id]);
  (crmDb.updateLead as jest.Mock).mockImplementation(async (_l: string, id: string, patch: any) => { Object.assign(leads[id], patch); });
  (crmDb.addLeadEngagement as jest.Mock).mockResolvedValue(undefined);
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  (getSentInvitationByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByMemberAndAccount as jest.Mock).mockResolvedValue(null);
  g.resolveLinkedInAccountForWrite.mockImplementation(async (_u: string, id: string) => (id === 'own-1' ? { ownerUserId: 'user-1', configuredDailyInviteCap: 10, dailyVolumeState: null, connectedAt: null } : null));
  g.paceLinkedInWrite.mockResolvedValue({ refusal: null, reservedWindowStartedAt: 1 });
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX; });

const sequence = (id: string, steps: any[]) => {
  seqs[id] = { sequenceId: id, userId: 'user-1', name: id, status: 'active', campaignType: 'custom', enrollmentTrigger: { type: 'manual' }, exitConditions: { onLinkedInReply: true, onUnsubscribe: true }, steps };
};
const enrol = (enrollmentId: string, sequenceId: string, lead: any) => {
  leads[lead.leadId] = lead;
  rows[enrollmentId] = {
    enrollmentId, sequenceId, leadId: lead.leadId, listId: 'list-1', leadEmail: lead.email, userId: 'user-1', currentStep: 0, status: 'active',
    enrolledAt: new Date(clock).toISOString(), nextSendAt: new Date(clock).toISOString(),
  };
};
/** The server's passes over `minutes`: one soon after the enrollment, then one every 5 minutes. */
const passesFor = async (minutes: number) => {
  for (let at = 0.5; at <= minutes; at += 5) { clock = NOW + at * MIN; await processDueEnrollments(); }
};
const request = (over = {}) => ({ stepId: 'r', stepNumber: 1, name: 'Request', channel: 'linkedin', delayDays: 0, linkedInAction: 'invite', ...over });
const followUp = { stepId: 'f', stepNumber: 2, name: 'Follow-up email', channel: 'email', delayDays: 1, subject: 'Following up', bodyHtml: '<p>Hi {{firstName}}</p>' };
const lastNote = (id: string) => rows[id].stepNotes?.at(-1)?.note;

describe('AC1: a request with a note, then an email a day later: one request reaches LinkedIn for the person', () => {
  const lee = { leadId: 'lee', firstName: 'Lee', lastName: 'Growth', company: 'Globex', linkedin: 'https://www.linkedin.com/in/lee-growth', email: 'lee@verify.opslane.com' };
  beforeEach(() => {
    sequence('s1', [request({ messageText: 'Hi Lee, good to meet you.' }), followUp]);
    enrol('e1', 's1', lee);
  });

  it('LinkedIn takes it: one request, with the note, and the sequence moves on to the email', async () => {
    await passesFor(30);
    expect(posts).toEqual([{ body: { account_id: 'own-1', provider_id: 'ACoAAOpslanePerson-lee-growth', message: 'Hi Lee, good to meet you.' }, answered: 'ok' }]);
    expect(rows.e1).toMatchObject({ currentStep: 1, status: 'active', linkedInAccountId: 'own-1', lastLinkedInSentAt: new Date(NOW + 0.5 * MIN).toISOString() });
    expect(db.advanceEnrollment).toHaveBeenCalledTimes(1); // to the email step, due a day later; no pass looked at the request again
    expect(rows.e1.stepNotes).toBeUndefined();
  });

  it('LinkedIn does not answer clearly: one request, never sent again, and the owner is told it was not confirmed', async () => {
    answer = async () => { throw refused(500, 'Internal server error'); };
    await passesFor(30);
    expect(posts).toHaveLength(1);
    expect(rows.e1.currentStep).toBe(1);
    expect(lastNote('e1')).toBe('LinkedIn did not confirm the connection request. It may have been sent, so it will not be sent again.');
  });

  it('LinkedIn refuses the note and the step keeps the default: one request, refused, and the person is passed over (never sent without the note)', async () => {
    answer = async (b) => { if (b.message) throw NOTE_REFUSED; return TAKEN(); };
    await passesFor(30);
    expect(posts).toEqual([{ body: expect.objectContaining({ message: 'Hi Lee, good to meet you.' }), answered: 'refused' }]);
    expect(rows.e1).toMatchObject({ currentStep: 1, status: 'active' });
    expect(rows.e1.lastLinkedInSentAt).toBeUndefined();
    expect(lastNote('e1')).toBe('Connection request not sent: LinkedIn did not accept a note from your account. Free accounts can add a note to only a few requests a month.');
  });

  it('LinkedIn refuses the account: one request, refused; the step waits, says why, and nothing is sent for an hour', async () => {
    answer = async () => { throw refused(429, 'Too many requests'); };
    await passesFor(55);
    expect(posts).toEqual([expect.objectContaining({ answered: 'refused' })]);
    expect(rows.e1).toMatchObject({ currentStep: 0, status: 'active', linkedInWaitReason: 'LinkedIn is not accepting new requests from your account for now' });
  });

  it('the step is set to send without the note and LinkedIn refuses the note: the refused request, then one without the note, and never a third', async () => {
    seqs.s1.steps[0] = request({ messageText: 'Hi Lee, good to meet you.', onNoteRefused: 'send_without_note' });
    answer = async (b) => { if (b.message) throw NOTE_REFUSED; return TAKEN(); };
    await passesFor(30);
    expect(posts).toEqual([
      { body: expect.objectContaining({ message: 'Hi Lee, good to meet you.' }), answered: 'refused' },
      { body: { account_id: 'own-1', provider_id: 'ACoAAOpslanePerson-lee-growth', message: undefined }, answered: 'ok' },
    ]);
    expect(rows.e1.currentStep).toBe(1);
    expect(lastNote('e1')).toBe('Connection request sent without the note: LinkedIn did not accept a note from your account. Free accounts can add a note to only a few requests a month.');
  });
});

describe('AC2: a note made too long for the contact by a custom field', () => {
  const longNote = 'x'.repeat(260);
  beforeEach(() => {
    sequence('keeps-default', [request({ messageText: '{{customFields.LongNote}}' })]);
    sequence('send-without', [request({ messageText: '{{customFields.LongNote}}', onNoteRefused: 'send_without_note' })]);
    enrol('jo', 'keeps-default', { leadId: 'jo', firstName: 'Jo', lastName: 'Designer', company: 'Acme Analytics', linkedin: 'https://www.linkedin.com/in/jo-designer', email: 'jo@verify.opslane.com', customFields: { LongNote: longNote } });
    enrol('sam', 'send-without', { leadId: 'sam', firstName: 'Sam', lastName: 'Founder', company: 'Acme Analytics', linkedin: 'https://www.linkedin.com/in/sam-founder', email: 'sam@verify.opslane.com', customFields: { LongNote: longNote } });
  });

  it('nothing is decided before a pass looks at them; the first pass passes one over and sends the other without the note', async () => {
    expect(rows.jo).not.toHaveProperty('claimedBy'); // what the run read two minutes after enrolling, with no pass in between
    await passesFor(1);
    expect(posts).toEqual([{ body: { account_id: 'own-1', provider_id: 'ACoAAOpslanePerson-sam-founder', message: undefined }, answered: 'ok' }]);
    expect(rows.jo).toMatchObject({ status: 'completed_no_sends' });
    expect(lastNote('jo')).toBe('Connection request not sent: the note is too long for this contact (260 characters, your LinkedIn account allows 200).');
    expect(rows.sam).toMatchObject({ status: 'completed', linkedInAccountId: 'own-1' });
    expect(lastNote('sam')).toBe('Connection request sent without the note: the note is too long for this contact (260 characters, your LinkedIn account allows 200).');
  });
});
