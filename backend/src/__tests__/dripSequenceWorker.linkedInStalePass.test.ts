/**
 * ENG-3261, found on the test server: two passes both get past the enrollment claim when one (B) is still working the enrollment after its 10-minute claim
 * went stale and another server (A) took it. A sent the connection request and moved the enrollment on to the follow-up email, due a day later; B then
 * stopped at "the contact or the sequence changed" and its wait pulled that email back to five minutes later, with B's step-0 wait reason left on a row at
 * step 1. Never a second request, but the email went out minutes after the request.
 *
 * Played through the real worker pass and the real connection-request step, with Unipile's client faked. The store is in memory and keeps the table's
 * promises: a claim is conditional, and a write made under a pass guard lands only while the row is still active, at the guard's step and (when the guard
 * names one) under its claim, as dripSequenceDb's ConditionExpression does (see dripSequenceDb.passGuard.test.ts). A write without a guard lands always, as
 * it did before the fix. Server A (and C) are played by writing what their pass writes, through the same store.
 */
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
import { sendAsSender } from '../services/sendAsSender';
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
const DAY = 24 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

let seqs: Record<string, any>; let rows: Record<string, any>; let claims: Record<string, any>; let leads: Record<string, any>; let clock: number;
let posts: any[];
/** Every guard a write was made under, by write: what the worker asked of the table. */
let guards: Record<string, any[]>;

/** As the table does under dripSequenceDb's pass guard; a write with none lands always. */
const lands = (what: string, id: string, guard?: { step: number; claimedAt?: string }): boolean => {
  (guards[what] ??= []).push(guard);
  if (!guard) return true;
  const r = rows[id];
  return r.status === 'active' && r.currentStep === guard.step && (!guard.claimedAt || r.claimedAt === guard.claimedAt);
};

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  forgetLinkedInBackoffs(); forgetLinkedInMemberIds(); forgetUnclearBackoffs();
  process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = '30';
  clock = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  seqs = {}; rows = {}; claims = {}; leads = {}; posts = []; guards = {};
  const client = {
    users: { sendInvitation: jest.fn(async (body: any) => { posts.push(body); return { object: 'UserInvitationSent', invitation_id: `inv-${posts.length}` }; }) },
    request: { send: jest.fn() },
  };
  jest.spyOn(li, 'getClient').mockResolvedValue(client);
  jest.spyOn(li, 'resolveAccountId').mockResolvedValue('own-1');
  jest.spyOn(li, 'probeAccountSession').mockResolvedValue('connected');
  jest.spyOn(li, 'getAccountMemberId').mockResolvedValue('ACoAAOwnAccount00000000000000000000000001');
  jest.spyOn(li, 'listUserOwnedUnipileAccountIds').mockResolvedValue(['own-1']);
  jest.spyOn(li, 'getInviteCharLimitForAccount').mockResolvedValue(300);
  jest.spyOn(li, 'getMessagesWithContact').mockResolvedValue([]);
  jest.spyOn(li, 'getLinkedInProfile').mockImplementation(async () => profile());

  Object.assign(db, {
    getAllDueEnrollments: jest.fn(async () => Object.values(rows).filter((r: any) => r.status === 'active' && Date.parse(r.nextSendAt) <= clock).map((r: any) => ({ ...r }))),
    getSequence: jest.fn(async (id: string) => seqs[id]),
    // As the table does: not while another pass holds it (10 minutes), and only while the row is still at the caller's step and still due. The claim's
    // time is the caller's when it gives one (the worker keeps it as its claim).
    claimEnrollment: jest.fn(async (id: string, by: string, _s?: number, atStep?: number, claimAt: string = iso(clock)) => {
      const r = rows[id];
      if (r.claimedAt && Date.parse(r.claimedAt) > clock - 10 * MIN) return false;
      if (atStep !== undefined && !(r.currentStep === atStep && Date.parse(r.nextSendAt) <= clock)) return false;
      Object.assign(r, { claimedAt: claimAt, claimedBy: by });
      return true;
    }),
    releaseEnrollmentClaim: jest.fn(async (id: string) => { delete rows[id].claimedAt; }),
    exitEnrollment: jest.fn(async (id: string, why: string) => { rows[id].status = `exited:${why}`; delete rows[id].claimedAt; }),
    completeEnrollment: jest.fn(async (id: string, status: string, _r: any, _c: any, delivered: boolean, guard?: any) => {
      if (!lands('complete', id, guard)) return;
      Object.assign(rows[id], { status }, delivered ? { lastLinkedInSentAt: iso(clock) } : {});
      delete rows[id].claimedAt; delete rows[id].linkedInWaitReason;
    }),
    advanceEnrollment: jest.fn(async (id: string, step: number, next: string, channel: string, delivered: boolean, _send?: any, guard?: any) => {
      if (!lands('advance', id, guard)) return;
      Object.assign(rows[id], { currentStep: step, nextSendAt: next }, delivered && channel === 'linkedin' ? { lastLinkedInSentAt: iso(clock) } : {});
      for (const k of ['claimedAt', 'linkedInWaitSince', 'linkedInWaitStep', 'linkedInWaitReason', 'linkedInDeferredSince', 'linkedInDeferredAt']) delete rows[id][k];
    }),
    snoozeEnrollment: jest.fn(async (id: string, at: string, streak?: string, _held?: string, unreadable = 'mailbox', guard?: any) => {
      if (!lands('snooze', id, guard)) return;
      rows[id].nextSendAt = at;
      if (streak && unreadable === 'linkedIn') Object.assign(rows[id], { linkedInDeferredAt: iso(clock), linkedInDeferredSince: rows[id].linkedInDeferredSince ?? iso(clock) });
      delete rows[id].claimedAt;
    }),
    waitForLinkedIn: jest.fn(async (id: string, at: string, since: string, step: number, pausedMs = 0, why?: string, guard?: any) => {
      if (!lands('wait', id, guard)) return false;
      Object.assign(rows[id], { nextSendAt: at, linkedInWaitSince: since, linkedInWaitStep: step, linkedInWaitPausedMs: pausedMs, linkedInWaitReason: why });
      delete rows[id].claimedAt;
      return true;
    }),
    getEnrollment: jest.fn(async (id: string) => ({ ...rows[id] })),
    setEnrollmentStepNotes: jest.fn(async (id: string, n: any[], guard?: any) => {
      if (!lands('notes', id, guard)) return false;
      rows[id].stepNotes = n;
      return true;
    }),
    setEnrollmentLinkedInProviderId: jest.fn(async (id: string, p: string) => { rows[id].linkedInProviderId = p; }),
    setLinkedInNotThisPerson: jest.fn(async () => {}),
    setLinkedInMessageFault: jest.fn(async () => {}),
    setEnrollmentLinkedInSender: jest.fn(async (id: string, s: any) => {
      Object.assign(rows[id], { linkedInAccountId: s.accountId }, s.providerId ? { linkedInProviderId: s.providerId } : {});
    }),
    getLinkedInInviteClaim: jest.fn(async (key: string) => claims[key] ?? null),
    claimLinkedInInvite: jest.fn(async (key: string, c: any) => { const held = claims[key]; if (held && !held.voided) return held.token === c.token ? null : held; claims[key] = c; return null; }),
    releaseLinkedInInviteClaim: jest.fn(async (key: string, token: string) => { if (claims[key]?.token === token) delete claims[key]; }),
    voidLinkedInInviteClaim: jest.fn(async () => {}),
  });
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 'owner@acme.io' });
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => (leads[id] ? { ...leads[id] } : null));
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

const PERSON = 'ACoAAPerson000000000000000000000000000001';
const profile = (over: Record<string, any> = {}) => ({ provider_id: PERSON, public_identifier: 'lee-growth', first_name: 'Lee', last_name: 'Growth', network_distance: 'SECOND_DEGREE', ...over });
const lee = { leadId: 'lee', firstName: 'Lee', lastName: 'Growth', company: 'Globex', linkedin: 'https://www.linkedin.com/in/lee-growth', email: 'lee@example.com' };
const request = { stepId: 'r', stepNumber: 1, name: 'Request', channel: 'linkedin', delayDays: 0, linkedInAction: 'invite', messageText: 'Hi Lee' };
const email = (n: number, delayDays: number) => ({ stepId: `m${n}`, stepNumber: n, name: `Email ${n}`, channel: 'email', delayDays, subject: 'Hi', bodyHtml: '<p>Hi</p>' });

const setUp = (steps: any[], over: Record<string, any> = {}) => {
  seqs.s1 = { sequenceId: 's1', userId: 'user-1', name: 's1', status: 'active', campaignType: 'custom', enrollmentTrigger: { type: 'manual' }, exitConditions: { onLinkedInReply: true, onUnsubscribe: true }, steps };
  leads.lee = { ...lee };
  rows.e1 = { enrollmentId: 'e1', sequenceId: 's1', leadId: 'lee', listId: 'list-1', leadEmail: lee.email, userId: 'user-1', currentStep: 0, status: 'active', enrolledAt: iso(NOW - DAY), nextSendAt: iso(NOW), ...over };
};

/** Pass B's claim went stale while it worked: server A takes it now, 11 minutes on. */
const aTakesTheClaim = async () => {
  clock += 11 * MIN;
  expect(await db.claimEnrollment('e1', 'server-A', undefined, rows.e1.currentStep, iso(clock))).toBe(true);
};
/** Server A sent the step it took and moved the enrollment on, as its pass writes it. */
const aMovesOn = async (to: number, dueIn: number, channel = 'linkedin') => {
  await db.advanceEnrollment('e1', to, iso(clock + dueIn), channel, true, undefined, { step: to - 1 });
};
const unwritten = (what: string) => expect(guards[what]?.length ?? 0).toBeGreaterThan(0); // the worker did try that write, under its guard

describe('a pass that outlived its claim never writes over an enrollment another server moved on', () => {
  it('the race found on the test server: A sent the request and moved on to the email a day later; B\'s "changed" wait leaves it so, and no email goes out minutes later', async () => {
    setUp([request, email(2, 1)]);
    // B is held up in the LinkedIn pacer; meanwhile A takes B's stale claim, sends the request and moves on.
    g.paceLinkedInWrite.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      leads.lee.linkedInInviteSentAt = iso(clock);
      await aMovesOn(1, DAY);
      return { refusal: null, reservedWindowStartedAt: 1 };
    });
    await processDueEnrollments();
    const aDue = iso(NOW + 11 * MIN + DAY);

    expect(db.waitForLinkedIn).toHaveBeenCalledTimes(1); // B did stop at "changed" and tried to wait
    expect(db.waitForLinkedIn.mock.calls[0][6]).toEqual({ step: 0, claimedAt: iso(NOW) });
    expect(posts).toEqual([]); // B sent nothing
    expect(rows.e1).toMatchObject({ currentStep: 1, status: 'active', nextSendAt: aDue });
    for (const k of ['linkedInWaitReason', 'linkedInWaitStep', 'linkedInWaitSince']) expect(rows.e1).not.toHaveProperty(k);

    // The passes of the next half hour leave the email for tomorrow.
    for (let m = 5; m <= 30; m += 5) { clock = NOW + 11 * MIN + m * MIN; await processDueEnrollments(); }
    expect(sendAsSender).not.toHaveBeenCalled();
    expect(rows.e1).toMatchObject({ currentStep: 1, nextSendAt: aDue });
  });

  it('A holds the stale claim and is still working the step when B waits: B neither writes its wait nor removes A\'s claim', async () => {
    setUp([request, email(2, 1)]);
    li.getLinkedInProfile.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      throw Object.assign(new Error('Too many requests'), { status: 429 }); // B is told to back off: it waits
    });
    await processDueEnrollments();
    unwritten('wait');
    expect(rows.e1).toMatchObject({ currentStep: 0, nextSendAt: iso(NOW), claimedAt: iso(NOW + 11 * MIN), claimedBy: 'server-A' });
    expect(rows.e1).not.toHaveProperty('linkedInWaitReason');
  });

  it('B\'s hold note ("they invited you") after A moved on: neither the note nor the wait is written, and the contact\'s timeline is not told', async () => {
    setUp([request, email(2, 1)]);
    li.getLinkedInProfile.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(1, DAY);
      return profile({ invitation: { type: 'RECEIVED' } });
    });
    await processDueEnrollments();
    unwritten('notes');
    unwritten('wait');
    expect(rows.e1).not.toHaveProperty('stepNotes');
    expect(crmDb.addLeadEngagement).not.toHaveBeenCalledWith('list-1', 'lee', expect.objectContaining({ eventType: 'linkedin.sequence.note' }));
    expect(rows.e1).toMatchObject({ currentStep: 1, nextSendAt: iso(NOW + 11 * MIN + DAY) });
    expect(rows.e1).not.toHaveProperty('linkedInWaitReason');
  });

  it('B passes the request over after A moved on and a later pass already sent the next step (no delay): B neither moves the enrollment back nor notes it', async () => {
    setUp([request, email(2, 0), email(3, 1)]);
    li.getLinkedInProfile.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(1, 0);
      await aMovesOn(2, DAY, 'email'); // server C sent the email of step 2 and moved on
      return profile({ provider_id: undefined }); // B finds the profile gone: passed over
    });
    await processDueEnrollments();
    unwritten('advance');
    expect(rows.e1).toMatchObject({ currentStep: 2, nextSendAt: iso(NOW + 11 * MIN + DAY) }); // step 2's email is not sent again
    expect(rows.e1).not.toHaveProperty('stepNotes');
  });

  it('B could not read the LinkedIn conversation (the account) after A moved on: its snooze does not pull the next step back', async () => {
    setUp([request, email(2, 1), email(3, 1)], { currentStep: 1, lastLinkedInSentAt: iso(NOW - DAY), linkedInAccountId: 'own-1', linkedInProviderId: PERSON });
    li.getMessagesWithContact.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(2, DAY, 'email');
      throw Object.assign(new Error('Too many requests'), { status: 429 });
    });
    await processDueEnrollments();
    unwritten('snooze');
    expect(rows.e1).toMatchObject({ currentStep: 2, nextSendAt: iso(NOW + 11 * MIN + DAY) });
  });

  it('B could not read the LinkedIn conversation (not the account) after A moved on: its streak snooze does not pull the next step back nor start a streak', async () => {
    setUp([request, email(2, 1), email(3, 1)], { currentStep: 1, lastLinkedInSentAt: iso(NOW - DAY), linkedInAccountId: 'own-1', linkedInProviderId: PERSON });
    li.getMessagesWithContact.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(2, DAY, 'email');
      throw Object.assign(new Error('Not found'), { status: 404 });
    });
    await processDueEnrollments();
    unwritten('snooze');
    expect(rows.e1).toMatchObject({ currentStep: 2, nextSendAt: iso(NOW + 11 * MIN + DAY) });
    expect(rows.e1).not.toHaveProperty('linkedInDeferredSince');
  });
});

describe('a pass whose claim still holds writes as before', () => {
  it('the normal wait: written with the reason, the step and the start of the wait, under this pass\'s own claim', async () => {
    setUp([request, email(2, 1)]);
    li.getLinkedInProfile.mockImplementationOnce(async () => { throw Object.assign(new Error('Too many requests'), { status: 429 }); });
    await processDueEnrollments();
    expect(db.waitForLinkedIn.mock.calls[0][6]).toEqual({ step: 0, claimedAt: iso(NOW) });
    expect(rows.e1).toMatchObject({ currentStep: 0, linkedInWaitStep: 0, linkedInWaitSince: iso(NOW), linkedInWaitReason: 'LinkedIn is not accepting new requests from your account for now' });
    expect(Date.parse(rows.e1.nextSendAt)).toBeGreaterThan(NOW);
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('a pass that ran 25 minutes with nobody taking its claim over still writes its wait', async () => {
    setUp([request, email(2, 1)]);
    li.getLinkedInProfile.mockImplementationOnce(async () => {
      clock += 25 * MIN;
      throw Object.assign(new Error('Too many requests'), { status: 429 });
    });
    await processDueEnrollments();
    expect(rows.e1).toMatchObject({ currentStep: 0, linkedInWaitReason: 'LinkedIn is not accepting new requests from your account for now' });
    expect(Date.parse(rows.e1.nextSendAt)).toBeGreaterThan(NOW + 25 * MIN);
  });

  it('B\'s request went out while A took its claim and waited at the same step: B still records the send, so the request is never sent again', async () => {
    setUp([request, email(2, 1)]);
    const client = await li.getClient();
    client.users.sendInvitation.mockImplementationOnce(async (body: any) => {
      await aTakesTheClaim();
      await db.waitForLinkedIn('e1', iso(clock + 60 * MIN), iso(clock), 0, 0, 'your LinkedIn account had sent as many as it may in an hour', { step: 0, claimedAt: iso(clock) });
      posts.push(body);
      return { object: 'UserInvitationSent', invitation_id: 'inv-b' };
    });
    await processDueEnrollments();
    expect(posts).toHaveLength(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, lastLinkedInSentAt: expect.any(String) });
    for (let m = 60; m <= 120; m += 5) { clock = NOW + m * MIN; await processDueEnrollments(); }
    expect(posts).toHaveLength(1);
  });

  it('a pass-over\'s note and the move to the next step land at the pass\'s step', async () => {
    setUp([request, email(2, 1)]);
    li.getLinkedInProfile.mockImplementationOnce(async () => profile({ provider_id: undefined }));
    await processDueEnrollments();
    expect(rows.e1).toMatchObject({ currentStep: 1, stepNotes: [expect.objectContaining({ stepNumber: 1, note: expect.stringContaining('Connection request not sent') })] });
    expect(guards.advance).toEqual([{ step: 0 }]); // a send record never needs the claim (see passGuard)
    expect(guards.notes).toEqual([{ step: 0 }]);
  });
});
