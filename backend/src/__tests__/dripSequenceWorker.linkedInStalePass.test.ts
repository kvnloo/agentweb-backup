/**
 * ENG-3261, found on the test server: two passes both get past the enrollment claim when one (B) is still working the enrollment after its 10-minute claim
 * went stale and another server (A) took it. A sent the connection request and moved the enrollment on to the follow-up email, due a day later; B then
 * stopped at "the contact or the sequence changed" and its wait pulled that email back to five minutes later, with B's step-0 wait reason left on a row at
 * step 1. Never a second request, but the email went out minutes after the request.
 *
 * Played through the real worker pass, the real connection-request step and the real enrollment writes of dripSequenceDb (claim, wait, snooze, release,
 * exit, move on, complete, notes, read), with Unipile's client faked. Those writes run against an in-memory table that keeps DynamoDB's promises
 * (helpers/fakeEnrollmentTable: the real ConditionExpression decides, and a request with a name or value it does not use is refused). Server A (and C) are
 * played by making their pass's writes through the same module and table.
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
jest.mock('aws-sdk', () => {
  const actual = jest.requireActual('aws-sdk');
  const { FakeEnrollmentTable } = jest.requireActual('./helpers/fakeEnrollmentTable');
  const table = new FakeEnrollmentTable();
  const DynamoDB = Object.assign(function DynamoDB() {}, actual.DynamoDB, { DocumentClient: jest.fn(() => table) });
  const aws = { ...actual, DynamoDB };
  return { __esModule: true, ...aws, default: aws };
});
jest.mock('../services/dripSequenceDb', () => ({
  ...jest.requireActual('../services/dripSequenceDb'),
  dripSequenceDb: {},
  linkedInInviteClaimKey: { byProfile: (u: string, url: string) => `p#${u}#${url.toLowerCase()}`, byMember: (m: string, p: string) => `m#${m}#${p}` },
}));

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { mirrorLinkedInInviteToCrm } from '../services/linkedInInviteCrmMirror';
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
import AWS from 'aws-sdk';
import type { FakeEnrollmentTable } from './helpers/fakeEnrollmentTable';

/** The enrollment writes and reads that run as they are, against the table. */
const REAL = ['claimEnrollment', 'renewEnrollmentClaim', 'releaseEnrollmentClaim', 'exitEnrollment', 'completeEnrollment', 'advanceEnrollment', 'snoozeEnrollment', 'waitForLinkedIn', 'getEnrollment', 'setEnrollmentStepNotes', 'recordStepSent'] as const;
const real = jest.requireActual('../services/dripSequenceDb').dripSequenceDb;
const table = new AWS.DynamoDB.DocumentClient() as unknown as FakeEnrollmentTable;

const li = linkedInOutreachService as any;
const db = dripSequenceDb as any;
const g = gate as any;
const NOW = Date.parse('2026-12-20T10:00:00Z');
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

let seqs: Record<string, any>; let rows: Record<string, any>; let claims: Record<string, any>; let leads: Record<string, any>; let clock: number;
let posts: any[];

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  forgetLinkedInBackoffs(); forgetLinkedInMemberIds(); forgetUnclearBackoffs();
  process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = '30';
  clock = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  for (const k of Object.keys(table.rows)) delete table.rows[k];
  seqs = {}; rows = table.rows; claims = {}; leads = {}; posts = [];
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
  jest.spyOn(li, 'sendMessage').mockResolvedValue({});

  for (const name of REAL) db[name] = jest.fn((...args: any[]) => real[name](...args));
  Object.assign(db, {
    getAllDueEnrollments: jest.fn(async () => Object.values(rows).filter((r: any) => r.status === 'active' && Date.parse(r.nextSendAt) <= clock).map((r: any) => ({ ...r }))),
    getSequence: jest.fn(async (id: string) => seqs[id]),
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
const WRITES: Record<string, string> = { wait: 'waitForLinkedIn', notes: 'setEnrollmentStepNotes', advance: 'advanceEnrollment', snooze: 'snoozeEnrollment', release: 'releaseEnrollmentClaim', exit: 'exitEnrollment' };
/** The worker did try that write, under a guard (and the table refused it: each test checks the row). */
const unwritten = (what: string) => expect(db[WRITES[what]].mock.calls.some((c: any[]) => c.some((a) => a && typeof a === 'object' && 'step' in a))).toBe(true);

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
    const stats = await processDueEnrollments();
    unwritten('advance');
    expect(stats).toMatchObject({ processed: 1, sent: 0, skipped: 0 }); // m4: a move that was refused is not B's to count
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
    // Passed over, nothing sent: under this pass's own claim (the review of ENG-3261: a pass that outlived its claim never moves on a step another server
    // is sending). A send record needs the step only (next test).
    expect(db.advanceEnrollment.mock.calls[0][6]).toEqual({ step: 0, claimedAt: iso(NOW) });
    expect(db.setEnrollmentStepNotes.mock.calls[0].slice(2)).toEqual([{ step: 0, claimedAt: iso(NOW) }, 0]);
  });

  it('a request that went out: its record and the move on need the step only', async () => {
    setUp([request, email(2, 1)]);
    await processDueEnrollments();
    expect(posts).toHaveLength(1);
    expect(db.advanceEnrollment.mock.calls[0][6]).toEqual({ step: 0 });
    expect(rows.e1).toMatchObject({ currentStep: 1, lastLinkedInSentAt: expect.any(String) });
  });
});

describe('the review of ENG-3261: a stale pass at a message step, an email step, and every write of its error handling (M1, m3)', () => {
  const message = (n: number) => ({ stepId: `l${n}`, stepNumber: n, name: `Message ${n}`, channel: 'linkedin', delayDays: 0, linkedInAction: 'message', messageText: 'Hi Lee' });
  /** On the connection list: a sequence with a request writes only to a person who is. */
  const connected = () => (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: PERSON });
  const aDue = () => iso(NOW + 11 * MIN + DAY);

  it('M1: B\'s message is refused by the pacer after A sent it and moved on to the email a day later: the email stays a day later', async () => {
    setUp([request, message(2), email(3, 1)], { currentStep: 1, lastLinkedInSentAt: iso(NOW - DAY), linkedInAccountId: 'own-1', linkedInProviderId: PERSON });
    connected();
    g.paceLinkedInWrite.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(2, DAY); // A sent the message
      return { refusal: { gate: 'write_pacer', error: 'hourly pace reached', retryAfterMs: 10 * MIN }, reservedWindowStartedAt: 1 }; // quite possibly because of A's send
    });
    await processDueEnrollments();
    unwritten('snooze');
    expect(li.sendMessage).not.toHaveBeenCalled();
    expect(rows.e1).toMatchObject({ currentStep: 2, nextSendAt: aDue() });
    for (let m = 5; m <= 60; m += 5) { clock = NOW + 11 * MIN + m * MIN; await processDueEnrollments(); }
    expect(sendAsSender).not.toHaveBeenCalled(); // the email is not sent minutes after the message
  });

  it('M1: a generic error in B\'s message step while A works the step never removes A\'s claim, so no third server sends the message again', async () => {
    setUp([message(1), email(2, 1)]); // a messages-only sequence: no error of its message step is bounded
    g.paceLinkedInWrite.mockImplementationOnce(async () => {
      await aTakesTheClaim(); // A is sending the message now
      throw new Error('the pacer table could not be read');
    });
    const stats = await processDueEnrollments();
    unwritten('release');
    expect(stats.errors).toBe(1);
    expect(rows.e1).toMatchObject({ currentStep: 0, claimedAt: iso(NOW + 11 * MIN), claimedBy: 'server-A' });
    clock += MIN; // server C's pass: A's claim is still A's
    await processDueEnrollments();
    expect(li.sendMessage).not.toHaveBeenCalled();
  });

  it('M1: "not a 1st-degree connection" for B after A moved on: its 6-hour snooze does not pull the email back', async () => {
    setUp([message(1), email(2, 1)]);
    li.sendMessage.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(1, DAY);
      throw new Error('Recipient is not a 1st-degree connection');
    });
    await processDueEnrollments();
    unwritten('snooze');
    expect(rows.e1).toMatchObject({ currentStep: 1, nextSendAt: aDue() });
  });

  it('M1: an email step held (no validation result) after A sent it and moved on: B\'s hold does not pull the next step back', async () => {
    setUp([email(1, 0), email(2, 1)], { leadEmail: 'lee@globex.io' });
    leads.lee = { ...lee, email: 'lee@globex.io' }; // an address that can be sent to: only its validation is missing
    (userDb.getUserById as jest.Mock).mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(1, DAY, 'email');
      return { userId: 'user-1', email: 'owner@acme.io' };
    });
    await processDueEnrollments();
    unwritten('snooze');
    expect(rows.e1).toMatchObject({ currentStep: 1, nextSendAt: aDue() });
    expect(rows.e1).not.toHaveProperty('heldReason');
  });

  // ENG-3401 B1-M: B no longer gives up after 3 days (no timer exit); its hold of the unreadable conversation is what must not land on A's row.
  it('m3: B, whose LinkedIn conversation read failed after 3 days of failures, writes nothing once A moved on: no exit, no hold on A\'s row', async () => {
    setUp([request, email(2, 1), email(3, 1)], {
      currentStep: 1, lastLinkedInSentAt: iso(NOW - 4 * DAY), linkedInAccountId: 'own-1', linkedInProviderId: PERSON,
      linkedInDeferredSince: iso(NOW - 4 * DAY), linkedInDeferredAt: iso(NOW - 30 * MIN),
    });
    li.getMessagesWithContact.mockImplementationOnce(async () => {
      await aTakesTheClaim();
      await aMovesOn(2, DAY, 'email'); // A read it, sent step 2 and moved on
      throw Object.assign(new Error('Not found'), { status: 404 });
    });
    const stats = await processDueEnrollments();
    unwritten('snooze');
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(stats.exited).toBe(0);
    expect(rows.e1).toMatchObject({ status: 'active', currentStep: 2, nextSendAt: aDue() });
  });

  it('a single server: a generic error releases its own claim (retried next tick), even after more than 10 minutes alone', async () => {
    setUp([message(1), email(2, 1)]);
    g.paceLinkedInWrite.mockImplementationOnce(async () => { clock += 25 * MIN; throw new Error('the pacer table could not be read'); });
    await processDueEnrollments();
    expect(rows.e1).not.toHaveProperty('claimedAt');
    clock += 5 * MIN;
    await processDueEnrollments();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1 });
  });

  it('a single server: the pacer\'s refusal snoozes to its retry time, as before', async () => {
    setUp([request, message(2), email(3, 1)], { currentStep: 1, lastLinkedInSentAt: iso(NOW - DAY), linkedInAccountId: 'own-1', linkedInProviderId: PERSON });
    connected();
    g.paceLinkedInWrite.mockResolvedValueOnce({ refusal: { gate: 'write_pacer', error: 'hourly pace reached', retryAfterMs: 10 * MIN }, reservedWindowStartedAt: 1 });
    await processDueEnrollments();
    expect(db.snoozeEnrollment).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, nextSendAt: db.snoozeEnrollment.mock.calls[0][1] }); // the pacer's retry time
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });
});

describe('the review of ENG-3261: a stale pass and a request claim of its own step (M2)', () => {
  const PROFILE_KEY = `p#user-1#${lee.linkedin.toLowerCase()}`;
  /** A took B's stale claim and wrote its request claim: it is waiting for LinkedIn's answer now. */
  const aClaimsTheRequest = async () => {
    await aTakesTheClaim();
    claims[PROFILE_KEY] = { claimedEnrollmentId: 'e1', claimedStep: 0, accountId: 'own-1', providerId: PERSON, senderMemberId: 'ACoAAOwnAccount00000000000000000000000001', token: 'token-of-A' };
    return claims[PROFILE_KEY];
  };
  /** A's request is refused: it lets its claim go and passes the step over, under its claim. */
  const aIsRefused = async () => {
    delete claims[PROFILE_KEY];
    await db.advanceEnrollment('e1', 1, iso(clock + DAY), 'linkedin', false, undefined, { step: 0, claimedAt: iso(NOW + 11 * MIN) });
  };
  const nothingRecordedByB = () => {
    expect(mirrorLinkedInInviteToCrm).not.toHaveBeenCalled();
    expect(leads.lee).not.toHaveProperty('linkedInInviteSentAt');
    expect(rows.e1.stepNotes ?? []).toEqual([]);
    expect(rows.e1).not.toHaveProperty('lastLinkedInSentAt');
    expect(posts).toEqual([]);
  };

  it('B finds A\'s request claim when it claims the request: it records, notes and moves on nothing; A\'s send is refused, and the contact shows no request', async () => {
    setUp([request, email(2, 1)]);
    db.claimLinkedInInvite.mockImplementationOnce(async () => aClaimsTheRequest());
    await processDueEnrollments();
    nothingRecordedByB();
    expect(db.advanceEnrollment).not.toHaveBeenCalled();
    expect(rows.e1).toMatchObject({ currentStep: 0, claimedAt: iso(NOW + 11 * MIN) }); // A's claim, untouched
    await aIsRefused();
    expect(rows.e1).toMatchObject({ currentStep: 1, status: 'active' });
    nothingRecordedByB();
  });

  it('B finds A\'s request claim at the start of its step: the same, nothing written', async () => {
    setUp([request, email(2, 1)]);
    db.getLinkedInInviteClaim.mockImplementationOnce(async () => aClaimsTheRequest());
    await processDueEnrollments();
    nothingRecordedByB();
    expect(rows.e1).toMatchObject({ currentStep: 0, claimedAt: iso(NOW + 11 * MIN) });
  });

  it('A\'s send succeeds: only A records it; B leaves no "may have been sent" note', async () => {
    setUp([request, email(2, 1)]);
    db.claimLinkedInInvite.mockImplementationOnce(async () => aClaimsTheRequest());
    await processDueEnrollments();
    leads.lee.linkedInInviteSentAt = iso(clock); // A records its request
    await db.advanceEnrollment('e1', 1, iso(clock + DAY), 'linkedin', true, undefined, { step: 0 });
    expect(mirrorLinkedInInviteToCrm).not.toHaveBeenCalled();
    expect(rows.e1.stepNotes ?? []).toEqual([]);
    expect(rows.e1).toMatchObject({ currentStep: 1, lastLinkedInSentAt: expect.any(String) });
  });

  it('B outlived its claim before it claimed the request: it sends nothing and writes no request claim (A decides the step)', async () => {
    setUp([request, email(2, 1)]);
    g.paceLinkedInWrite.mockImplementationOnce(async () => { await aTakesTheClaim(); return { refusal: null, reservedWindowStartedAt: 1 }; });
    await processDueEnrollments();
    expect(posts).toEqual([]);
    expect(claims).toEqual({});
    expect(rows.e1).toMatchObject({ currentStep: 0, claimedAt: iso(NOW + 11 * MIN), claimedBy: 'server-A' });
    expect(rows.e1).not.toHaveProperty('linkedInWaitReason');
  });

  it('no clear answer to B\'s request after A took its claim: B records nothing; the next pass that holds the enrollment records it once and moves on', async () => {
    setUp([request, email(2, 1)]);
    const client = await li.getClient();
    client.users.sendInvitation.mockImplementationOnce(async (body: any) => {
      posts.push(body);
      await aTakesTheClaim();
      throw new Error('socket hang up');
    });
    await processDueEnrollments();
    expect(mirrorLinkedInInviteToCrm).not.toHaveBeenCalled();
    expect(rows.e1).toMatchObject({ currentStep: 0, claimedBy: 'server-A' });
    expect(Object.values(claims)).toHaveLength(2); // B's request claims stay: the request may be out
    clock += 11 * MIN; // A died: its claim is stale
    await processDueEnrollments();
    expect(posts).toHaveLength(1);
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledTimes(1);
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledWith(expect.objectContaining({ invitationId: '', requestKey: Object.values(claims)[0].token }));
    expect(rows.e1).toMatchObject({ currentStep: 1, lastLinkedInSentAt: expect.any(String) });
  });
});

describe('the review of ENG-3261: notes of two servers at one step (m2)', () => {
  it('B\'s final note after A added a hold note at the same step: both are kept', async () => {
    setUp([{ ...request, messageText: '{{company}}', onNoteRefused: 'send_without_note' }, email(2, 1)]);
    leads.lee = { ...lee, company: '' };
    const client = await li.getClient();
    client.users.sendInvitation.mockImplementationOnce(async (body: any) => {
      await aTakesTheClaim();
      const hold = [{ stepNumber: 1, stepName: 'Request', note: 'Connection request on hold: from A', at: iso(clock), hold: true }];
      expect(await db.setEnrollmentStepNotes('e1', hold, { step: 0, claimedAt: iso(clock) }, 0)).toBe(true);
      posts.push(body);
      return { object: 'UserInvitationSent', invitation_id: 'inv-b' };
    });
    await processDueEnrollments();
    expect(posts).toHaveLength(1);
    expect(rows.e1.stepNotes).toEqual([
      expect.objectContaining({ note: 'Connection request on hold: from A', hold: true }),
      expect.objectContaining({ note: 'Connection request sent without the note: the note is empty for this contact.' }),
    ]);
    expect(rows.e1).toMatchObject({ currentStep: 1 });
  });

  it('a pass whose copy missed a hold note on the row adds its final note after it, once', async () => {
    setUp([request, email(2, 1)], { stepNotes: [] });
    li.getLinkedInProfile.mockImplementationOnce(async () => {
      rows.e1.stepNotes = [{ stepNumber: 1, stepName: 'Request', note: 'an earlier hold', at: iso(NOW - DAY), hold: true }]; // the copy was read before it
      return profile({ provider_id: undefined });
    });
    await processDueEnrollments();
    expect(rows.e1.stepNotes.map((n: any) => n.note)).toEqual(['an earlier hold', expect.stringContaining('Connection request not sent')]);
  });
});

describe('the review of ENG-3261 (n1): the connection request renews the claim right before it is sent, as an email or a message does', () => {
  /** Runs `then` in B's pass after the LinkedIn slot was taken: the last thing before the step checks it is still wanted and sends. */
  const afterTheSlot = (then: () => Promise<void>) => g.paceLinkedInWrite.mockImplementationOnce(async () => {
    await then();
    return { refusal: null, reservedWindowStartedAt: 1 };
  });

  it('one server: the claim is renewed after the last checks and before the request, which is sent once and recorded at its step', async () => {
    setUp([request, email(2, 1)]);
    afterTheSlot(async () => { clock += 5 * MIN; });
    const client = await li.getClient();
    await processDueEnrollments();
    expect(db.renewEnrollmentClaim).toHaveBeenCalledTimes(1);
    expect(db.renewEnrollmentClaim).toHaveBeenCalledWith('e1', { step: 0, claimedAt: iso(NOW) }, iso(NOW + 5 * MIN));
    expect(db.renewEnrollmentClaim.mock.invocationCallOrder[0]).toBeLessThan(db.claimLinkedInInvite.mock.invocationCallOrder[0]);
    expect(db.renewEnrollmentClaim.mock.invocationCallOrder[0]).toBeLessThan(client.users.sendInvitation.mock.invocationCallOrder[0]);
    expect(posts).toHaveLength(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, lastLinkedInSentAt: expect.any(String) });
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('a renewed claim holds through the request: a server that comes when the old claim would have gone stale cannot take the step and decide it', async () => {
    setUp([request, email(2, 1)]);
    afterTheSlot(async () => { clock += 9.5 * MIN; }); // B reaches the request 9.5 minutes after it claimed
    const client = await li.getClient();
    let aClaimed: boolean | undefined;
    client.users.sendInvitation.mockImplementationOnce(async (body: any) => {
      clock += MIN; // the request takes a minute: B's first claim is now more than 10 minutes old
      aClaimed = await db.claimEnrollment('e1', 'server-A', undefined, 0, iso(clock));
      posts.push(body);
      return { object: 'UserInvitationSent', invitation_id: 'inv-b' };
    });
    await processDueEnrollments();
    expect(aClaimed).toBe(false);
    expect(posts).toHaveLength(1);
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, lastLinkedInSentAt: expect.any(String) });
    expect(rows.e1).not.toHaveProperty('claimedBy', 'server-A');
  });

  it('A took the claim after B read the row and before B renewed it: B sends no request, writes no request claim, gives its slot back and writes nothing', async () => {
    setUp([request, email(2, 1)]);
    db.renewEnrollmentClaim.mockImplementationOnce(async (...args: any[]) => { await aTakesTheClaim(); return real.renewEnrollmentClaim(...args); });
    const stats = await processDueEnrollments();
    expect(posts).toEqual([]);
    expect(claims).toEqual({});
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ sent: 0, skipped: 0 });
    expect(rows.e1).toMatchObject({ currentStep: 0, nextSendAt: iso(NOW), claimedAt: iso(NOW + 11 * MIN), claimedBy: 'server-A' });
    expect(rows.e1).not.toHaveProperty('linkedInWaitReason');
    expect(rows.e1.stepNotes ?? []).toEqual([]);
  });

  it('the pass\'s later writes are made under the renewed claim: a request LinkedIn refuses is passed over and the row moves on', async () => {
    setUp([request, email(2, 1)]);
    afterTheSlot(async () => { clock += 5 * MIN; });
    const client = await li.getClient();
    client.users.sendInvitation.mockImplementationOnce(async () => { throw Object.assign(new Error('Cannot send invite: already invited'), { status: 422 }); });
    await processDueEnrollments();
    expect(db.advanceEnrollment.mock.calls[0][6]).toEqual({ step: 0, claimedAt: iso(NOW + 5 * MIN) });
    expect(rows.e1).toMatchObject({ currentStep: 1 });
    expect(rows.e1).not.toHaveProperty('lastLinkedInSentAt');
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('the renewal fails (a database error): nothing is sent, the request claims and the slot are given back, and the step waits to be tried again', async () => {
    setUp([request, email(2, 1)]);
    db.renewEnrollmentClaim.mockRejectedValueOnce(new Error('ProvisionedThroughputExceededException'));
    await processDueEnrollments();
    expect(posts).toEqual([]);
    expect(claims).toEqual({});
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ status: 'active', currentStep: 0 });
    expect(Date.parse(rows.e1.nextSendAt)).toBeGreaterThan(NOW);
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });
});

describe('the review of ENG-3261 (n2): a connection request sent on an enrollment that ended during the send', () => {
  it('the exit is kept, the request is recorded at its step on the enrollment (and on the contact, once)', async () => {
    setUp([request, email(2, 1)]);
    const client = await li.getClient();
    let exit: any;
    client.users.sendInvitation.mockImplementationOnce(async (body: any) => {
      expect(await db.exitEnrollment('e1', 'manual')).toBe(true);
      exit = { status: rows.e1.status, exitReason: rows.e1.exitReason, completedAt: rows.e1.completedAt };
      posts.push(body);
      return { object: 'UserInvitationSent', invitation_id: 'inv-b' };
    });
    const stats = await processDueEnrollments();
    expect(posts).toHaveLength(1);
    expect(rows.e1).toMatchObject({ ...exit, status: 'exited', exitReason: 'manual', currentStep: 0, lastLinkedInSentAt: expect.any(String) });
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledTimes(1); // the contact's record of the request
    expect(stats).toMatchObject({ sent: 1, errors: 0 });
    clock += 2 * DAY;
    await processDueEnrollments();
    expect(posts).toHaveLength(1);
  });
});
