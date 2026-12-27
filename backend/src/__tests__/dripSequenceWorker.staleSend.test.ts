/**
 * ENG-3261, the two items the review of PR #4562 left open:
 * 1. A pass that outlived its enrollment claim (another server took it after the 10-minute stale window) could reach a LinkedIn message's send after the other
 *    server had sent that message, and send it again: nothing checked the claim right before the send. The email send had the same gap.
 * 2. Moving on after an email step this pass did not send (passed over: no address, a Smartlead marker, ...) was unguarded, so a stale pass could move a row on
 *    after another server had already moved it (rewinding it, or moving it past a step whose send that server was about to record).
 *
 * Now the pass renews its own claim right before each email or LinkedIn message (renewEnrollmentClaim: only while the row is active, at its step and under its
 * claim), and sends and writes nothing when it is refused; a step passed over is moved on only under the pass's claim, a sent one at its step.
 *
 * Played through the real worker pass and the real enrollment writes of dripSequenceDb against the strict in-memory table (helpers/fakeEnrollmentTable), as
 * dripSequenceWorker.linkedInStalePass.test.ts does. Server A is played by making its writes through the same module and table.
 */
// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null), carryOrgPauseToMembers: jest.fn(async () => []) }));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/db', () => ({ crmDb: { getLeadById: jest.fn(), updateLead: jest.fn(), addLeadEngagement: jest.fn(), findAllLeadsByEmail: jest.fn() }, userDb: { getUserById: jest.fn() } }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() } }));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), getSettingConsistent: jest.fn() } }));
jest.mock('../services/linkedInInviteCrmMirror', () => ({ mirrorLinkedInInviteToCrm: jest.fn() }));
jest.mock('../services/unipileSentInvitationsDb', () => ({
  getSentInvitationByProfileUrlAndAccount: jest.fn(),
  upsertSentInvitation: jest.fn(),
  profileUrlFromPublicId: (id: string) => `https://www.linkedin.com/in/${id}/`,
}));
jest.mock('../services/contactGuard', () => ({ ...jest.requireActual('../services/contactGuard'), leadAddressVerdicts: jest.fn() }));
jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({
  resolveLinkedInAccountForWrite: jest.fn(), paceLinkedInWrite: jest.fn(), releaseLinkedInDailySlot: jest.fn(), peekLinkedInWriteRoom: jest.fn(),
}));
jest.mock('../services/sendAsSender', () => ({ sendAsSender: jest.fn(), SenderDailyLimitExceededError: class extends Error { senderId = 'sender-1'; } }));
jest.mock('../services/unipileConnectionsDb', () => ({ getConnectionByProfileUrlAndAccount: jest.fn(), getConnectionByMemberAndAccount: jest.fn() }));
jest.mock('aws-sdk', () => {
  const actual = jest.requireActual('aws-sdk');
  const { FakeEnrollmentTable } = jest.requireActual('./helpers/fakeEnrollmentTable');
  const table = new FakeEnrollmentTable();
  const DynamoDB = Object.assign(function DynamoDB() {}, actual.DynamoDB, { DocumentClient: jest.fn(() => table) });
  const aws = { ...actual, DynamoDB };
  return { __esModule: true, ...aws, default: aws };
});
jest.mock('../services/dripSequenceDb', () => ({ ...jest.requireActual('../services/dripSequenceDb'), dripSequenceDb: {} }));

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { linkedInOutreachService } from '../services/linkedInOutreachService';
import { crmDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { sendAsSender, SenderDailyLimitExceededError } from '../services/sendAsSender';
import { leadAddressVerdicts } from '../services/contactGuard';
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
const send = sendAsSender as jest.Mock;
const NOW = Date.parse('2026-12-20T10:00:00Z');
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const iso = (ms: number) => new Date(ms).toISOString();

let seqs: Record<string, any>; let rows: Record<string, any>; let leads: Record<string, any>; let clock: number;

const PERSON = 'ACoAAPerson000000000000000000000000000001';
const lee = { leadId: 'lee', firstName: 'Lee', lastName: 'Growth', company: 'Globex', linkedin: 'https://www.linkedin.com/in/lee-growth', email: 'lee@globex.io' };
const request = { stepId: 'r', stepNumber: 1, name: 'Request', channel: 'linkedin', delayDays: 0, linkedInAction: 'invite', messageText: 'Hi Lee' };
const email = (n: number, delayDays: number) => ({ stepId: `m${n}`, stepNumber: n, name: `Email ${n}`, channel: 'email', delayDays, subject: 'Hi', bodyHtml: '<p>Hi</p>' });
const message = (n: number) => ({ stepId: `l${n}`, stepNumber: n, name: `Message ${n}`, channel: 'linkedin', delayDays: 0, linkedInAction: 'message', messageText: 'Hi Lee' });

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  forgetLinkedInBackoffs(); forgetLinkedInMemberIds(); forgetUnclearBackoffs();
  clock = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  for (const k of Object.keys(table.rows)) delete table.rows[k];
  seqs = {}; rows = table.rows; leads = {};
  jest.spyOn(li, 'getClient').mockResolvedValue({ users: { sendInvitation: jest.fn() }, request: { send: jest.fn() } });
  jest.spyOn(li, 'resolveAccountId').mockResolvedValue('own-1');
  jest.spyOn(li, 'probeAccountSession').mockResolvedValue('connected');
  jest.spyOn(li, 'listUserOwnedUnipileAccountIds').mockResolvedValue(['own-1']);
  jest.spyOn(li, 'getLinkedInProfile').mockResolvedValue({ provider_id: PERSON, public_identifier: 'lee-growth', network_distance: 'FIRST_DEGREE' });
  jest.spyOn(li, 'getAccountMemberId').mockResolvedValue('ACoAAOwnAccount00000000000000000000000001');
  jest.spyOn(li, 'getMessagesWithContact').mockResolvedValue([]);
  jest.spyOn(li, 'resolveProviderId').mockResolvedValue(PERSON);
  jest.spyOn(li, 'sendMessage').mockResolvedValue({});

  for (const name of REAL) db[name] = jest.fn((...args: any[]) => real[name](...args));
  Object.assign(db, {
    getAllDueEnrollments: jest.fn(async () => Object.values(rows).filter((r: any) => r.status === 'active' && Date.parse(r.nextSendAt) <= clock).map((r: any) => ({ ...r }))),
    getSequence: jest.fn(async (id: string) => seqs[id]),
    setEnrollmentLinkedInProviderId: jest.fn(async (id: string, p: string) => { rows[id].linkedInProviderId = p; }),
    setLinkedInMessageFault: jest.fn(async () => {}),
    setEnrollmentLinkedInSender: jest.fn(async (id: string, s: any) => { Object.assign(rows[id], { linkedInAccountId: s.accountId }); }),
  });
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 'owner@acme.io', emailDomain: 'acme.io', defaultSenderUsername: 'owner' });
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => (leads[id] ? { ...leads[id] } : null));
  (crmDb.addLeadEngagement as jest.Mock).mockResolvedValue(undefined);
  (crmDb.findAllLeadsByEmail as jest.Mock).mockResolvedValue([]);
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  (leadAddressVerdicts as jest.Mock).mockImplementation(async (_u: string[], addresses: string[]) => new Map(addresses.map((a) => [a.toLowerCase(), { blocked: false, unsure: false, trust: 'deliverable' }])));
  send.mockResolvedValue({ provider: 'resend', messageId: 'msg-1' });
  (getSentInvitationByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByMemberAndAccount as jest.Mock).mockResolvedValue(null);
  g.resolveLinkedInAccountForWrite.mockImplementation(async (_u: string, id: string) => (id === 'own-1' ? { ownerUserId: 'user-1', configuredDailyInviteCap: 10, dailyVolumeState: null, connectedAt: null } : null));
  g.paceLinkedInWrite.mockResolvedValue({ refusal: null, reservedWindowStartedAt: 1 });
  g.releaseLinkedInDailySlot.mockResolvedValue(undefined);
});
afterEach(() => { jest.restoreAllMocks(); });

const setUp = (steps: any[], over: Record<string, any> = {}) => {
  seqs.s1 = { sequenceId: 's1', userId: 'user-1', name: 's1', status: 'active', campaignType: 'custom', enrollmentTrigger: { type: 'manual' }, exitConditions: { onLinkedInReply: true, onUnsubscribe: true }, allowUnvalidated: true, steps };
  leads.lee = { ...lee };
  rows.e1 = { enrollmentId: 'e1', sequenceId: 's1', leadId: 'lee', listId: 'list-1', leadEmail: lee.email, userId: 'user-1', currentStep: 0, status: 'active', enrolledAt: iso(NOW - DAY), nextSendAt: iso(NOW), ...over };
};

/** Pass B's claim went stale while it worked: server A takes it now, 11 minutes on. */
const aTakesTheClaim = async () => {
  clock += 11 * MIN;
  expect(await db.claimEnrollment('e1', 'server-A', undefined, rows.e1.currentStep, iso(clock))).toBe(true);
};
/** Server A sent the step it took and moved the enrollment on, as its pass writes it. */
const aMovesOn = async (to: number, dueIn: number, channel = 'email') => {
  expect(await db.advanceEnrollment('e1', to, iso(clock + dueIn), channel, true, channel === 'email' ? { provider: 'resend', messageId: `a-${to}`, to: lee.email } : undefined, { step: to - 1 })).toBe(true);
};
/** Runs `then` in B's pass after the lead was read and before the email step decides (the owner's user record is read in between). */
const beforeTheEmailStep = (then: () => Promise<void>) => (userDb.getUserById as jest.Mock).mockImplementationOnce(async () => {
  await then();
  return { userId: 'user-1', email: 'owner@acme.io', emailDomain: 'acme.io', defaultSenderUsername: 'owner' };
});
/** Runs `then` in B's pass after the LinkedIn slot was taken, the last step before the message's claim check and send. */
const beforeTheMessage = (then: () => Promise<void>) => g.paceLinkedInWrite.mockImplementationOnce(async () => {
  await then();
  return { refusal: null, reservedWindowStartedAt: 1 };
});

describe('one server: an email step goes as before', () => {
  it('sent: once, recorded at its step (a send record needs the step only), its claim renewed right before the send', async () => {
    setUp([email(1, 0), email(2, 1)]);
    const stats = await processDueEnrollments();
    expect(send).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ processed: 1, sent: 1, skipped: 0, errors: 0 });
    expect(db.renewEnrollmentClaim).toHaveBeenCalledWith('e1', { step: 0, claimedAt: iso(NOW) }, iso(NOW));
    expect(db.advanceEnrollment.mock.calls[0][6]).toEqual({ step: 0 });
    expect(rows.e1).toMatchObject({ currentStep: 1, lastEmailSentAt: expect.any(String), emailSends: [expect.objectContaining({ messageId: 'msg-1' })] });
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('passed over (no address): moved on under its own claim, nothing sent and no claim renewed', async () => {
    setUp([email(1, 0), email(2, 1)]);
    leads.lee.email = '';
    const stats = await processDueEnrollments();
    expect(send).not.toHaveBeenCalled();
    expect(db.renewEnrollmentClaim).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ processed: 1, sent: 0, skipped: 1 });
    expect(db.advanceEnrollment.mock.calls[0][6]).toEqual({ step: 0, claimedAt: iso(NOW) });
    expect(rows.e1).toMatchObject({ currentStep: 1 });
    expect(rows.e1).not.toHaveProperty('lastEmailSentAt');
  });

  it('the last step passed over: completed (no sends) under its own claim', async () => {
    setUp([email(1, 0)]);
    leads.lee.email = '';
    await processDueEnrollments();
    expect(db.completeEnrollment.mock.calls[0][6]).toEqual({ step: 0, claimedAt: iso(NOW) }); // after the exit note (ENG-3401)
    expect(rows.e1).toMatchObject({ status: 'completed', exitReason: 'completed_no_sends' });
  });

  it('a pass that ran 25 minutes with nobody taking its claim still sends and records its email (its claim is still its own)', async () => {
    setUp([email(1, 0), email(2, 1)]);
    beforeTheEmailStep(async () => { clock += 25 * MIN; });
    await processDueEnrollments();
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, lastEmailSentAt: expect.any(String) });
  });

  it('a refusal after the claim was renewed (the mailbox\'s daily limit) is written under the renewed claim: the snooze lands', async () => {
    setUp([email(1, 0), email(2, 1)]);
    beforeTheEmailStep(async () => { clock += 5 * MIN; }); // renewed 5 minutes after the claim: a write under the old claim would be refused
    send.mockRejectedValueOnce(new (SenderDailyLimitExceededError as any)('daily limit'));
    await processDueEnrollments();
    expect(db.snoozeEnrollment.mock.calls[0][5]).toEqual({ step: 0, claimedAt: iso(NOW + 5 * MIN) });
    expect(rows.e1).toMatchObject({ currentStep: 0, nextSendAt: db.snoozeEnrollment.mock.calls[0][1] }); // the next UTC midnight
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });
});

describe('a pass that outlived its claim at an email step sends nothing and writes nothing', () => {
  it('A took the claim and is working the step: B does not send the email, and A\'s claim stays; the email goes out once', async () => {
    setUp([email(1, 0), email(2, 1)]);
    beforeTheEmailStep(aTakesTheClaim);
    const stats = await processDueEnrollments();
    expect(send).not.toHaveBeenCalled();
    expect(stats).toMatchObject({ processed: 1, sent: 0, skipped: 0, errors: 0 });
    expect(rows.e1).toMatchObject({ currentStep: 0, nextSendAt: iso(NOW), claimedAt: iso(NOW + 11 * MIN), claimedBy: 'server-A' });
    for (const w of ['advanceEnrollment', 'snoozeEnrollment', 'releaseEnrollmentClaim', 'exitEnrollment', 'completeEnrollment']) expect(db[w]).not.toHaveBeenCalled();
    clock += 11 * MIN; // A died before it sent: its claim goes stale, and the next pass sends the email, once
    await processDueEnrollments();
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1 });
  });

  it('A already sent the email and moved on: B does not send it again, nor touch the row', async () => {
    setUp([email(1, 0), email(2, 1)]);
    let afterA: any;
    beforeTheEmailStep(async () => { await aTakesTheClaim(); await aMovesOn(1, DAY); afterA = { ...rows.e1 }; });
    await processDueEnrollments();
    expect(send).not.toHaveBeenCalled();
    expect(rows.e1).toEqual(afterA);
    expect(rows.e1).toMatchObject({ currentStep: 1, nextSendAt: iso(NOW + 11 * MIN + DAY), emailSends: [expect.objectContaining({ messageId: 'a-1' })] });
  });

  it('a renewed claim holds through the send: a server that comes when the old claim would have gone stale cannot take the step and send it again', async () => {
    setUp([email(1, 0), email(2, 1)]);
    beforeTheEmailStep(async () => { clock += 9.5 * MIN; }); // B reaches the send 9.5 minutes after it claimed
    let aClaimed: boolean | undefined;
    send.mockImplementationOnce(async () => {
      clock += MIN; // the send takes a minute: B's first claim is now more than 10 minutes old
      aClaimed = await db.claimEnrollment('e1', 'server-A', undefined, 0, iso(clock));
      return { provider: 'resend', messageId: 'msg-1' };
    });
    await processDueEnrollments();
    expect(aClaimed).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, emailSends: [expect.objectContaining({ messageId: 'msg-1' })] });
  });
});

describe('a pass that outlived its claim never moves on an email step it passed over', () => {
  it('A sent the step and moved on (and on again): B\'s pass-over neither rewinds the row nor writes over it', async () => {
    setUp([email(1, 0), email(2, 0), email(3, 1)]);
    leads.lee.email = ''; // B read the lead with no address
    let afterA: any;
    beforeTheEmailStep(async () => {
      await aTakesTheClaim(); await aMovesOn(1, 0); await aMovesOn(2, DAY); // A (and a later pass) sent steps 1 and 2
      afterA = { ...rows.e1 };
    });
    const stats = await processDueEnrollments();
    expect(rows.e1).toEqual(afterA); // step 3 is still a day away, not pulled back to step 2 (which would send it again)
    expect(db.advanceEnrollment.mock.calls.at(-1)[6]).toEqual({ step: 0, claimedAt: iso(NOW) }); // B tried, under its claim
    expect(stats).toMatchObject({ sent: 0, skipped: 0 }); // refused: not B's to count
  });

  it('A holds the claim and is sending the step: B\'s pass-over does not move the row past it, so A\'s send is recorded', async () => {
    setUp([email(1, 0), email(2, 1)]);
    leads.lee.email = ''; // B read the lead before it had an address; A read it after
    beforeTheEmailStep(aTakesTheClaim);
    await processDueEnrollments();
    expect(rows.e1).toMatchObject({ currentStep: 0, nextSendAt: iso(NOW), claimedAt: iso(NOW + 11 * MIN) });
    await aMovesOn(1, DAY); // A's send is recorded at its step
    expect(rows.e1).toMatchObject({ currentStep: 1, emailSends: [expect.objectContaining({ messageId: 'a-1' })] });
  });

  it('the last step: B\'s pass-over does not complete a row A is sending', async () => {
    setUp([email(1, 0)]);
    leads.lee.email = '';
    beforeTheEmailStep(aTakesTheClaim);
    await processDueEnrollments();
    expect(rows.e1).toMatchObject({ status: 'active', currentStep: 0, claimedAt: iso(NOW + 11 * MIN) });
    expect(rows.e1).not.toHaveProperty('exitReason');
  });
});

describe('a LinkedIn message: the claim is checked right before the send', () => {
  const connected = () => (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: PERSON });
  const afterRequest = { currentStep: 1, lastLinkedInSentAt: iso(NOW - DAY), linkedInAccountId: 'own-1', linkedInProviderId: PERSON };

  it('one server, messages only: sent once, its claim renewed right before the send, recorded at its step', async () => {
    setUp([message(1), email(2, 1)]);
    await processDueEnrollments();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    expect(db.renewEnrollmentClaim).toHaveBeenCalledWith('e1', { step: 0, claimedAt: iso(NOW) }, iso(NOW));
    expect(db.renewEnrollmentClaim.mock.invocationCallOrder[0]).toBeLessThan(li.sendMessage.mock.invocationCallOrder[0]);
    expect(rows.e1).toMatchObject({ currentStep: 1, lastLinkedInSentAt: expect.any(String) });
  });

  it('one server, after a request: sent once', async () => {
    setUp([request, message(2), email(3, 1)], afterRequest);
    connected();
    await processDueEnrollments();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 2 });
  });

  it('messages only: A took the claim while B waited for its slot: B does not send, gives its slot back and writes nothing', async () => {
    setUp([message(1), email(2, 1)]);
    beforeTheMessage(aTakesTheClaim);
    const stats = await processDueEnrollments();
    expect(li.sendMessage).not.toHaveBeenCalled();
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    expect(stats).toMatchObject({ sent: 0, skipped: 0, errors: 0 });
    expect(rows.e1).toMatchObject({ currentStep: 0, nextSendAt: iso(NOW), claimedAt: iso(NOW + 11 * MIN), claimedBy: 'server-A' });
    for (const w of ['advanceEnrollment', 'snoozeEnrollment', 'waitForLinkedIn', 'releaseEnrollmentClaim', 'setEnrollmentStepNotes']) expect(db[w]).not.toHaveBeenCalled();
  });

  it('after a request: A already sent the message and moved on to the email a day later: B does not send it again, and the email stays a day later', async () => {
    setUp([request, message(2), email(3, 1)], afterRequest);
    connected();
    beforeTheMessage(async () => { await aTakesTheClaim(); await aMovesOn(2, DAY, 'linkedin'); });
    await processDueEnrollments();
    expect(li.sendMessage).not.toHaveBeenCalled();
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 2, nextSendAt: iso(NOW + 11 * MIN + DAY) });
    expect(rows.e1).not.toHaveProperty('linkedInWaitReason');
    for (let m = 5; m <= 60; m += 5) { clock = NOW + 11 * MIN + m * MIN; await processDueEnrollments(); }
    expect(send).not.toHaveBeenCalled();
  });

  it('after a request whose wait is used up: B, refused, is not passed over either (no "not sent after 3 days" note, no move)', async () => {
    setUp([request, message(2), email(3, 1)], { ...afterRequest, linkedInWaitSince: iso(NOW - 4 * DAY), linkedInWaitStep: 1, nextSendAt: iso(NOW) });
    connected();
    beforeTheMessage(aTakesTheClaim);
    await processDueEnrollments();
    expect(li.sendMessage).not.toHaveBeenCalled();
    expect(rows.e1).toMatchObject({ currentStep: 1, claimedAt: iso(NOW + 11 * MIN) });
    expect(rows.e1).not.toHaveProperty('stepNotes');
  });

  it('a renewed claim holds through the send: a server that comes when the old claim would have gone stale cannot take the step', async () => {
    setUp([message(1), email(2, 1)]);
    beforeTheMessage(async () => { clock += 9.5 * MIN; });
    let aClaimed: boolean | undefined;
    li.sendMessage.mockImplementationOnce(async () => {
      clock += MIN;
      aClaimed = await db.claimEnrollment('e1', 'server-A', undefined, 0, iso(clock));
      return {};
    });
    await processDueEnrollments();
    expect(aClaimed).toBe(false);
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1 });
  });
});

describe('crash points around the renewed claim', () => {
  it('a server that dies after renewing and before sending: the step is taken by the next pass once the renewed claim is stale (10 minutes), not before', async () => {
    setUp([email(1, 0), email(2, 1)]);
    expect(await db.claimEnrollment('e1', 'server-B', undefined, 0, iso(NOW))).toBe(true);
    clock += 5 * MIN;
    expect(await db.renewEnrollmentClaim('e1', { step: 0, claimedAt: iso(NOW) }, iso(clock))).toBe(true); // B renews, then dies
    clock = NOW + 12 * MIN; // B's first claim would be stale now; its renewed one is not
    expect(await db.claimEnrollment('e1', 'server-A', undefined, 0, iso(clock))).toBe(false);
    await processDueEnrollments();
    expect(send).not.toHaveBeenCalled();
    clock = NOW + 16 * MIN; // more than 10 minutes after the renewal
    await processDueEnrollments();
    expect(send).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1 });
  });

  it('a renewal is refused on a row that ended, moved on or is under another claim; it never creates a row', async () => {
    setUp([email(1, 0), email(2, 1)], { claimedAt: iso(NOW) });
    expect(await db.renewEnrollmentClaim('e1', { step: 1, claimedAt: iso(NOW) }, iso(NOW + MIN))).toBe(false);
    expect(await db.renewEnrollmentClaim('e1', { step: 0, claimedAt: iso(NOW - MIN) }, iso(NOW + MIN))).toBe(false);
    rows.e1.status = 'exited';
    expect(await db.renewEnrollmentClaim('e1', { step: 0, claimedAt: iso(NOW) }, iso(NOW + MIN))).toBe(false);
    expect(rows.e1.claimedAt).toBe(iso(NOW));
    expect(await db.renewEnrollmentClaim('nope', { step: 0, claimedAt: iso(NOW) }, iso(NOW + MIN))).toBe(false);
    expect(rows).not.toHaveProperty('nope');
  });
});

describe('the review of ENG-3261 (n2): a step sent on an enrollment that ended during the send keeps its send record, and the exit stays', () => {
  /** Ended while the step was being sent (a reply webhook, an unsubscribe, a manual exit, the LinkedIn reply watch), as those write it. */
  const endsDuringTheSend = (reason = 'manual') => async () => { expect(await db.exitEnrollment('e1', reason)).toBe(true); };
  const exitOf = () => ({ status: rows.e1.status, exitReason: rows.e1.exitReason, completedAt: rows.e1.completedAt, currentStep: rows.e1.currentStep });

  it('an email, not the last step: the exit is kept, the email is recorded at its step (sent time and ids), and it is never sent again', async () => {
    setUp([email(1, 0), email(2, 1)]);
    let exit: any;
    send.mockImplementationOnce(async () => { await endsDuringTheSend('engagement')(); exit = exitOf(); return { provider: 'resend', messageId: 'msg-1' }; });
    const stats = await processDueEnrollments();
    expect(exit).toMatchObject({ status: 'exited', exitReason: 'engagement', currentStep: 0 });
    expect(exitOf()).toEqual(exit); // status, reason, end time and step as the exit wrote them
    expect(rows.e1).toMatchObject({ lastEmailSentAt: expect.any(String), emailSends: [expect.objectContaining({ messageId: 'msg-1' })] });
    expect(stats).toMatchObject({ processed: 1, sent: 1, skipped: 0, errors: 0 });
    clock += 2 * DAY;
    await processDueEnrollments();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('an email, the last step: the exit is not overwritten with "completed", and the email is recorded', async () => {
    setUp([email(1, 0)]);
    let exit: any;
    send.mockImplementationOnce(async () => { await endsDuringTheSend('unsubscribed')(); exit = exitOf(); return { provider: 'resend', messageId: 'msg-1' }; });
    await processDueEnrollments();
    expect(exit).toMatchObject({ status: 'unsubscribed', exitReason: 'unsubscribed' });
    expect(exitOf()).toEqual(exit);
    expect(rows.e1).toMatchObject({ lastEmailSentAt: expect.any(String), emailSends: [expect.objectContaining({ messageId: 'msg-1' })] });
  });

  it('a LinkedIn message, the reply watch ending the enrollment during the send: the exit is kept, the message is recorded', async () => {
    setUp([message(1), email(2, 1)]);
    let exit: any;
    li.sendMessage.mockImplementationOnce(async () => { await endsDuringTheSend('engagement')(); exit = exitOf(); return {}; });
    await processDueEnrollments();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    expect(exitOf()).toEqual(exit);
    expect(rows.e1).toMatchObject({ status: 'exited', exitReason: 'engagement', currentStep: 0, lastLinkedInSentAt: expect.any(String) });
    expect(rows.e1).not.toHaveProperty('emailSends');
  });

  it('another server sent the step again and moved the row on while this send hung past the renewed claim: nothing is written over it (as before)', async () => {
    setUp([email(1, 0), email(2, 1)]);
    let afterA: any;
    send.mockImplementationOnce(async () => {
      await aTakesTheClaim(); await aMovesOn(1, DAY); afterA = { ...rows.e1 };
      return { provider: 'resend', messageId: 'msg-1' };
    });
    const stats = await processDueEnrollments();
    expect(rows.e1).toEqual(afterA); // A's record at step 1 only: B's refused move adds none
    expect(rows.e1.emailSends).toEqual([expect.objectContaining({ messageId: 'a-1' })]);
    expect(db.recordStepSent).toHaveBeenCalledWith('e1', 0, 'email', expect.objectContaining({ messageId: 'msg-1' }));
    expect(stats).toMatchObject({ sent: 0, skipped: 0 });
  });

  it('another server took the claim during a long send but has not moved on: the send is recorded at its step by the move itself (as before)', async () => {
    setUp([email(1, 0), email(2, 1)]);
    send.mockImplementationOnce(async () => { await aTakesTheClaim(); return { provider: 'resend', messageId: 'msg-1' }; });
    await processDueEnrollments();
    expect(db.recordStepSent).not.toHaveBeenCalled();
    expect(rows.e1).toMatchObject({ status: 'active', currentStep: 1, emailSends: [expect.objectContaining({ messageId: 'msg-1' })] });
    expect(rows.e1).not.toHaveProperty('claimedAt');
  });

  it('a step passed over (no address) on an enrollment that ended meanwhile: nothing is recorded, the exit stays', async () => {
    setUp([email(1, 0), email(2, 1)]);
    leads.lee.email = '';
    let exit: any;
    beforeTheEmailStep(async () => { await endsDuringTheSend()(); exit = { ...rows.e1 }; });
    await processDueEnrollments();
    expect(send).not.toHaveBeenCalled();
    expect(db.recordStepSent).not.toHaveBeenCalled();
    expect(rows.e1).toEqual(exit);
  });

  it('the record cannot be written (a database error): the pass does not fail, the email is not sent again, and the exit stays', async () => {
    setUp([email(1, 0), email(2, 1)]);
    send.mockImplementationOnce(async () => { await endsDuringTheSend()(); return { provider: 'resend', messageId: 'msg-1' }; });
    db.recordStepSent.mockRejectedValueOnce(new Error('ProvisionedThroughputExceededException'));
    const stats = await processDueEnrollments();
    expect(stats).toMatchObject({ processed: 1, sent: 0, errors: 0 });
    expect(rows.e1).toMatchObject({ status: 'exited', exitReason: 'manual', currentStep: 0 });
    expect(rows.e1).not.toHaveProperty('lastEmailSentAt');
    clock += 2 * DAY;
    await processDueEnrollments();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('recordStepSent writes only the send record, only at its step, and never creates a row', async () => {
    setUp([email(1, 0), email(2, 1)], { status: 'exited', exitReason: 'manual', completedAt: iso(NOW - MIN), claimedAt: iso(NOW - 2 * MIN), emailSends: [{ provider: 'resend', messageId: 'old' }] });
    const before = { ...rows.e1 };
    expect(await db.recordStepSent('e1', 1, 'email', { provider: 'resend', messageId: 'msg-1' })).toBe(false); // at another step
    expect(rows.e1).toEqual(before);
    expect(await db.recordStepSent('e1', 0, 'email', { provider: 'resend', messageId: 'msg-1' })).toBe(true);
    expect(rows.e1).toEqual({ ...before, lastEmailSentAt: expect.any(String), emailSends: [{ provider: 'resend', messageId: 'old' }, { provider: 'resend', messageId: 'msg-1' }] });
    expect(await db.recordStepSent('e1', 0, 'linkedin')).toBe(true);
    expect(rows.e1).toEqual({ ...before, lastEmailSentAt: expect.any(String), lastLinkedInSentAt: expect.any(String), emailSends: expect.any(Array) });
    expect(rows.e1.emailSends).toHaveLength(2);
    expect(await db.recordStepSent('nope', 0, 'email')).toBe(false);
    expect(rows).not.toHaveProperty('nope');
  });
});
