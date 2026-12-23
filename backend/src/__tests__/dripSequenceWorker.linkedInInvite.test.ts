/**
 * ENG-3261: the connection-request step and the LinkedIn reply check, driven through the real worker pass. The sequence store is an in-memory one that keeps
 * the same promises as the table (claims are conditional), so restarts, double ticks and two instances can be played out. LinkedIn itself is the only fake.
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
jest.mock('../services/linkedInOutreachService', () => ({
  linkedInOutreachService: {
    resolveAccountId: jest.fn(), resolveProviderId: jest.fn(), sendMessage: jest.fn(), getMessagesWithContact: jest.fn(), probeAccountSession: jest.fn(),
    getLinkedInProfile: jest.fn(), getInviteCharLimitForAccount: jest.fn(), isUnderInvitationCooldown: jest.fn(), sendInvitation: jest.fn(),
    getAccountMemberId: jest.fn(), listUserOwnedUnipileAccountIds: jest.fn(),
  },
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
import { mirrorLinkedInInviteToCrm } from '../services/linkedInInviteCrmMirror';
import { getSentInvitationByProfileUrlAndAccount, upsertSentInvitation } from '../services/unipileSentInvitationsDb';
import * as gate from '../services/agentMode/linkedInDailyVolumeGate';
import { getConnectionByMemberAndAccount, getConnectionByProfileUrlAndAccount } from '../services/unipileConnectionsDb';
import { forgetLinkedInBackoffs, forgetLinkedInMemberIds, PROFILE_READS_PER_PASS } from '../services/dripLinkedInReads';
import { forgetUnclearBackoffs } from '../services/dripLinkedInInvite';
import { __resetWritePacerForTests, reserveWriteSlot } from '../services/linkedInWritePacer';

const li = linkedInOutreachService as any;
const db = dripSequenceDb as any;
const g = gate as any;
const HOUR = 3600 * 1000;
const NOW = Date.parse('2026-12-20T10:00:00Z');
const URL = 'https://www.linkedin.com/in/ada-lovelace/';

const invite = (over = {}) => ({ stepId: 'i', stepNumber: 1, name: 'Invite', channel: 'linkedin', delayDays: 0, linkedInAction: 'invite', messageText: 'Hi {{firstName}}, shall we connect?', ...over });
const dm = (over = {}) => ({ stepId: 'm', stepNumber: 2, name: 'DM', channel: 'linkedin', delayDays: 0, messageText: 'Thanks {{firstName}}', ...over });
const profile = (over = {}) => ({ provider_id: 'prov-ada', public_identifier: 'ada-lovelace', first_name: 'Ada', last_name: 'Lovelace', headline: 'Engineer at Engines Ltd', network_distance: 'SECOND_DEGREE', ...over });

let seq: any; let rows: Record<string, any>; let claims: Record<string, any>; let lead: any; let replies: any[]; let clock: number;

const enrollment = (over: any = {}) => ({
  enrollmentId: 'e1', sequenceId: 'seq-1', leadId: 'lead-1', listId: 'list-1', leadEmail: 'ada@engines.io', userId: 'user-1', currentStep: 0, status: 'active',
  enrolledAt: '2026-12-10T00:00:00Z', nextSendAt: '2026-12-20T09:00:00Z', ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  forgetLinkedInBackoffs();
  forgetLinkedInMemberIds();
  forgetUnclearBackoffs();
  process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX = '30';
  clock = NOW;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
  seq = { sequenceId: 'seq-1', userId: 'user-1', name: 'S', status: 'active', campaignType: 'custom', enrollmentTrigger: { type: 'manual' }, exitConditions: { onUnsubscribe: true, onLinkedInReply: true }, steps: [invite(), dm()] };
  rows = { e1: enrollment() };
  claims = {};
  lead = { leadId: 'lead-1', linkedin: URL, email: 'ada@engines.io', firstName: 'Ada', lastName: 'Lovelace', company: 'Engines Ltd' };
  replies = [];

  Object.assign(db, {
    getAllDueEnrollments: jest.fn(async () => Object.values(rows).filter((r: any) => r.status === 'active' && Date.parse(r.nextSendAt) <= clock).map((r: any) => ({ ...r }))),
    getSequence: jest.fn(async () => seq),
    // As the table does: only while the row is still at the caller's step and still due; the claim's time is kept on the row (the pass checks it holds it).
    claimEnrollment: jest.fn(async (id: string, _i: string, _s?: number, atStep?: number, claimAt?: string) => {
      if (atStep !== undefined && !(rows[id]?.currentStep === atStep && Date.parse(rows[id].nextSendAt) <= clock)) return false;
      if (rows[id] && claimAt) rows[id].claimedAt = claimAt;
      return true;
    }),
    releaseEnrollmentClaim: jest.fn(async () => {}),
    // As the table does (ENG-3261): renewed only while the row is active, at the pass's step and under its claim.
    renewEnrollmentClaim: jest.fn(async (id: string, guard: { step: number; claimedAt?: string }, renewAt: string) => {
      const row = rows[id];
      if (!row || row.status !== 'active' || row.currentStep !== guard.step || (guard.claimedAt && row.claimedAt !== guard.claimedAt)) return false;
      row.claimedAt = renewAt;
      return true;
    }),
    exitEnrollment: jest.fn(async (id: string, why: string) => { rows[id].status = `exited:${why}`; }),
    completeEnrollment: jest.fn(async (id: string, status: string, _r: any, _c: any, delivered: boolean) => { rows[id].status = status; delete rows[id].linkedInWaitReason; if (delivered) rows[id].lastLinkedInSentAt = new Date(clock).toISOString(); }),
    advanceEnrollment: jest.fn(async (id: string, step: number, next: string, channel: string, delivered: boolean) => {
      Object.assign(rows[id], { currentStep: step, nextSendAt: next });
      delete rows[id].linkedInWaitSince;
      delete rows[id].linkedInWaitStep;
      delete rows[id].linkedInWaitReason;
      if (delivered && channel === 'linkedin') rows[id].lastLinkedInSentAt = new Date(clock).toISOString();
    }),
    snoozeEnrollment: jest.fn(async (id: string, at: string) => { rows[id].nextSendAt = at; }),
    waitForLinkedIn: jest.fn(async (id: string, at: string, since: string, step: number, pausedMs = 0, why?: string) => { Object.assign(rows[id], { nextSendAt: at, linkedInWaitSince: since, linkedInWaitStep: step, linkedInWaitPausedMs: pausedMs, linkedInWaitReason: why }); }),
    getEnrollment: jest.fn(async (id: string) => ({ ...rows[id] })),
    setEnrollmentStepNotes: jest.fn(async (id: string, stepNotes: any[]) => { rows[id].stepNotes = stepNotes; }),
    setEnrollmentLinkedInProviderId: jest.fn(async (id: string, p: string) => { rows[id].linkedInProviderId = p; }),
    setLinkedInNotThisPerson: jest.fn(async (id: string, u: string) => { rows[id].linkedInNotThisPerson = u; }),
    setLinkedInMessageFault: jest.fn(async (id: string, f: any) => { rows[id].linkedInMessageFault = f; }),
    setEnrollmentLinkedInSender: jest.fn(async (id: string, s: any) => {
      Object.assign(rows[id], { linkedInAccountId: s.accountId, linkedInSenderMemberId: s.senderMemberId ?? undefined, ...(s.providerId ? { linkedInProviderId: s.providerId } : {}) });
    }),
    getLinkedInInviteClaim: jest.fn(async (key: string) => claims[key] ?? null),
    claimLinkedInInvite: jest.fn(async (key: string, c: any) => { const held = claims[key]; if (held && !held.voided) return held.token === c.token ? null : held; claims[key] = c; return null; }),
    releaseLinkedInInviteClaim: jest.fn(async (key: string, token: string) => { if (claims[key]?.token === token) delete claims[key]; }),
    voidLinkedInInviteClaim: jest.fn(async (key: string, token: string) => { if (claims[key]?.token === token) claims[key] = { ...claims[key], voided: true }; }),
  });

  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 's@acme.io' });
  (crmDb.getLeadById as jest.Mock).mockImplementation(async () => lead);
  (crmDb.updateLead as jest.Mock).mockResolvedValue(undefined);
  (crmDb.addLeadEngagement as jest.Mock).mockResolvedValue(undefined);
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([]);
  (mirrorLinkedInInviteToCrm as jest.Mock).mockResolvedValue(undefined);
  (getSentInvitationByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue(null);
  (getConnectionByMemberAndAccount as jest.Mock).mockResolvedValue(null);
  g.resolveLinkedInAccountForWrite.mockImplementation(async (_u: string, id: string) => (id.startsWith('own') ? { ownerUserId: 'user-1', configuredDailyInviteCap: 10, dailyVolumeState: null, connectedAt: null } : null));
  g.paceLinkedInWrite.mockResolvedValue({ refusal: null, reservedWindowStartedAt: 1 });
  li.resolveAccountId.mockResolvedValue('own-1');
  li.resolveProviderId.mockResolvedValue('prov-ada');
  li.probeAccountSession.mockResolvedValue('connected');
  li.getAccountMemberId.mockImplementation(async (id: string) => `member-of-${id}`);
  li.listUserOwnedUnipileAccountIds.mockResolvedValue(['own-1']);
  li.getLinkedInProfile.mockImplementation(async () => profile());
  li.getInviteCharLimitForAccount.mockResolvedValue(200);
  li.isUnderInvitationCooldown.mockReturnValue(false);
  li.sendInvitation.mockResolvedValue({ invitation_id: 'inv-1' });
  li.sendMessage.mockResolvedValue(undefined);
  li.getMessagesWithContact.mockImplementation(async () => replies);
});
afterEach(() => { jest.restoreAllMocks(); delete process.env.LINKEDIN_DAILY_INVITE_ABSOLUTE_MAX; });

/** One worker pass at the time the enrollment is next due. */
const tick = async (at?: number) => { clock = at ?? Math.max(clock, Date.parse(rows.e1.nextSendAt)); return processDueEnrollments(); };
const passedOver = () => { expect(li.sendInvitation).not.toHaveBeenCalled(); expect(rows.e1.currentStep).toBe(1); expect(rows.e1.lastLinkedInSentAt).toBeUndefined(); };
/** What the owner reads, on the enrollment and on the contact's timeline. */
const told = (sentence: string | RegExp) => {
  const note = rows.e1.stepNotes?.at(-1)?.note;
  if (typeof sentence === 'string') expect(note).toBe(sentence); else expect(note).toMatch(sentence);
  const [listId, leadId, event] = (crmDb.addLeadEngagement as jest.Mock).mock.calls.at(-1);
  expect([listId, leadId, event.eventType]).toEqual(['list-1', 'lead-1', 'linkedin.sequence.note']);
  expect(event.eventData.message).toBe(`${note} (Sequence step ${rows.e1.stepNotes.at(-1).stepNumber})`);
  expect(`${event.eventType} ${JSON.stringify(event.eventData)}`).not.toMatch(/open|click|repl|receiv|respon/i); // words that would mark the contact as engaged
};
const waiting = () => { expect(rows.e1.currentStep).toBe(0); expect(rows.e1.status).toBe('active'); expect(rows.e1.linkedInWaitSince).toBeDefined(); };
const apiError = (message: string, status?: number) => Object.assign(new Error(message), { structuredError: { message, status } });

describe('the account-level outreach pause is asked again right before a connection request (ENG-3401)', () => {
  it('a pause that lands after the step started sends no request, gives the daily slot and claims back, and holds the step (keeping earlier hold reasons)', async () => {
    const pause = jest.requireMock('../services/outreachPause');
    pause.assertOutreachNotPaused
      .mockImplementationOnce(async () => undefined) // the check at the top of the step
      .mockImplementationOnce(async () => { throw new pause.OutreachPausedError('sequence'); }); // right before the request
    const stats = await tick();
    expect(stats.errors).toBe(0);
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(db.claimLinkedInInvite).not.toHaveBeenCalled();
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1); // the daily slot taken for this request is given back
    expect(db.snoozeEnrollment).toHaveBeenCalledWith('e1', expect.any(String), 'keep_hold', undefined, 'mailbox', expect.anything());
    expect(rows.e1.currentStep).toBe(0);
    expect(rows.e1.linkedInWaitSince).toBeUndefined(); // a pause is not a LinkedIn wait: the 3-day clock does not start
  });
});

describe('sending a connection request', () => {
  it('sends the note filled in for the lead, through the shared limit, and remembers who wrote to whom', async () => {
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(li.sendInvitation.mock.calls[0].slice(0, 4)).toEqual(['own-1', 'prov-ada', false, 'Hi Ada, shall we connect?']);
    expect(li.sendInvitation.mock.calls[0][5]).toEqual({ onNoteQuota: 'skip', targetChecked: true });
    expect(g.paceLinkedInWrite).toHaveBeenCalledWith('send-invite', expect.anything(), 'own-1');
    expect(rows.e1).toMatchObject({ currentStep: 1, linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada', linkedInSenderMemberId: 'member-of-own-1' });
    expect(rows.e1.lastLinkedInSentAt).toBeDefined();
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledWith(expect.objectContaining({ invitationId: 'inv-1', note: 'Hi Ada, shall we connect?', accountId: 'own-1' }));
    expect(li.sendMessage).not.toHaveBeenCalled();
  });

  it.each([['absent', undefined], ['empty', ''], ['only spaces and invisible characters', ' \u200b\u2060 ']])('a step whose note is %s sends a plain request', async (_n, messageText) => {
    seq.steps[0] = invite({ messageText });
    await tick();
    expect(li.sendInvitation.mock.calls[0][3]).toBeUndefined();
  });

  it('a request that is out stays sent when the CRM records cannot be written', async () => {
    (mirrorLinkedInInviteToCrm as jest.Mock).mockRejectedValue(new Error('table down'));
    (crmDb.updateLead as jest.Mock).mockRejectedValue(new Error('table down'));
    await tick();
    expect(rows.e1.currentStep).toBe(1);
    expect(rows.e1.lastLinkedInSentAt).toBeDefined();
  });

  it('an action this version does not know is passed over, never sent as a message', async () => {
    seq.steps[0] = invite({ linkedInAction: 'follow' });
    await tick();
    passedOver();
    expect(li.sendMessage).not.toHaveBeenCalled();
  });
});

describe('a person gets one request, and only the right person', () => {
  const NO_PROFILE = 'Connection request not sent: this contact has no personal LinkedIn profile saved.';
  const INVITED = 'Connection request not sent: this person was already invited.';
  it.each([
    ['a company page', { linkedin: 'https://www.linkedin.com/company/engines' }, NO_PROFILE],
    ['no profile', { linkedin: undefined }, NO_PROFILE],
    ['an address with more behind the profile', { linkedin: 'https://www.linkedin.com/in/ada-lovelace/detail/contact-info' }, NO_PROFILE],
    ['text around the address', { linkedin: 'https://www.linkedin.com/in/ada-lovelace, call first' }, NO_PROFILE],
    ['a company page, with a profile in a custom field', { linkedin: 'https://www.linkedin.com/company/engines', customFields: { linkedin: URL } }, NO_PROFILE],
    ['only the company\'s address in a custom field', { linkedin: '', customFields: { 'Company Linkedin Url': URL } }, NO_PROFILE],
    ['two different profiles in custom fields', { linkedin: '', customFields: { linkedin: URL, 'Person Linkedin Url': 'https://linkedin.com/in/somebody-else' } }, NO_PROFILE],
    ['invited by hand from the CRM (also when withdrawn since)', { linkedInInviteSentAt: '2026-12-01T00:00:00Z' }, INVITED],
  ])('%s: passed over, and the owner is told why', async (_n, over, sentence) => {
    lead = { ...lead, ...over };
    await tick();
    passedOver();
    told(sentence);
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
  });

  it.each(['Person Linkedin Url', 'linkedin', 'LinkedIn Profile', 'li_url'])('the profile is in the custom field "%s": used, and saved on the contact for the records that need it', async (name) => {
    lead = { ...lead, linkedin: '', customFields: { [name]: 'https://linkedin.com/in/ada-lovelace?trk=x', 'Company Linkedin Url': 'https://linkedin.com/company/engines' } };
    await tick();
    expect(li.getLinkedInProfile).toHaveBeenCalledWith(URL, 'own-1');
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(crmDb.updateLead).toHaveBeenCalledWith('list-1', 'lead-1', { linkedin: URL });
  });

  const CONNECTED = 'Connection request not sent: you are already connected to this person.';
  const WRONG = 'Connection request not sent: the LinkedIn profile does not appear to belong to this contact.';
  const GONE = 'Connection request not sent: LinkedIn does not show this profile. It may have been removed or renamed.';
  it.each([
    ['already connected', { network_distance: 'FIRST_DEGREE' }, CONNECTED],
    ['already connected (other spelling)', { network_distance: 'DISTANCE_1' }, CONNECTED],
    ['a request pending on LinkedIn itself', { invitation: { type: 'SENT', status: 'PENDING' } }, INVITED],
    ['a request withdrawn on LinkedIn itself', { invitation: { type: 'SENT', status: 'WITHDRAWN' } }, INVITED],
    ['a request the person declined', { invitation: { type: 'SENT', status: 'IGNORED' } }, INVITED],
    ['another person\'s profile', { first_name: 'Charles', last_name: 'Babbage' }, WRONG],
    ['another company', { headline: 'Baker at Bread Inc' }, WRONG],
    ['no id', { provider_id: undefined }, GONE],
  ])('%s: passed over, no slot used', async (_n, over, sentence) => {
    li.getLinkedInProfile.mockImplementation(async () => profile(over));
    await tick();
    passedOver();
    told(sentence);
    expect(g.paceLinkedInWrite).not.toHaveBeenCalled();
  });

  it('a profile that is gone (404): passed over', async () => {
    li.getLinkedInProfile.mockRejectedValue(apiError('not found', 404));
    await tick();
    passedOver();
    told(GONE);
  });

  it.each([
    ['opted out', () => { lead = { ...lead, contactStatus: 'do-not-contact' }; }, 'exited:unsubscribed'],
    ['was deleted or moved', () => { lead = null; }, 'exited:manual'],
    ['was invited by hand', () => { lead = { ...lead, linkedInInviteSentAt: 'x' }; }, 'active'],
    ['replied by email', () => { (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockResolvedValue([{ eventType: 'email.received', createdAt: '2026-12-20T10:00:30Z', emailDomain: 'acme.io' }]); }, 'exited:engagement'],
    ['no longer meets the sequence\'s condition', () => { seq.enrollmentCondition = { field: 'company', operator: 'equals', value: 'Engines Ltd' }; lead = { ...lead, company: 'Bread Inc' }; }, 'exited:manual'],
  ])('the contact %s while the request was being prepared: nothing is sent, the slot is given back, and the next look decides', async (_n, change, status) => {
    seq.exitConditions.onEmailEngagement = ['replied'];
    (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: 'user-1', email: 's@acme.io', emailDomain: 'acme.io' });
    g.paceLinkedInWrite.mockImplementation(async () => { change(); return { refusal: null, reservedWindowStartedAt: 1 }; });
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    expect(claims).toEqual({});
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(rows.e1.status).toBe(status);
  });

  it.each([
    ['paused', () => { seq = { ...seq, status: 'paused' }; }],
    ['archived', () => { seq = { ...seq, status: 'archived' }; }],
    ['edited', () => { seq = { ...seq, steps: [invite({ messageText: 'New words' }), dm()] }; }],
    ['left by the contact (removed by the owner)', () => { rows.e1.status = 'exited:manual'; }],
    ['moved on by another instance', () => { rows.e1.currentStep = 1; }],
  ])('the sequence is %s while the request was being prepared: the old request is not sent', async (_n, change) => {
    g.paceLinkedInWrite.mockImplementationOnce(async () => { change(); return { refusal: null, reservedWindowStartedAt: 1 }; });
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(claims).toEqual({});
  });

  it('the profile is read once per request: the connection check, the identity check and the request use that one read', async () => {
    await tick();
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1);
    expect(li.resolveProviderId).not.toHaveBeenCalled();
    expect(li.sendInvitation.mock.calls[0][5]).toMatchObject({ targetChecked: true }); // the send makes no read of its own
  });

  it('a mismatch is refused on the one read', async () => {
    li.getLinkedInProfile.mockResolvedValueOnce(profile({ first_name: 'Charles', last_name: 'Babbage' })).mockRejectedValue(new Error('a second read'));
    await tick();
    passedOver();
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['connected', () => (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'ACoAAB1234567890abcdefghijklmnopqrstuvw' }), CONNECTED],
    ['already invited', () => (getSentInvitationByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ invitationId: 'x' }), INVITED],
  ])('our own records say %s: passed over without reading the profile, and the conversation is watched', async (_n, arrange, sentence) => {
    arrange();
    await tick();
    passedOver();
    told(sentence);
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
    expect(rows.e1.linkedInAccountId).toBe('own-1');
  });

  it('a request pending under the profile\'s present address is found', async () => {
    li.getLinkedInProfile.mockImplementation(async () => profile({ public_identifier: 'ada-renamed' }));
    (getSentInvitationByProfileUrlAndAccount as jest.Mock).mockImplementation(async (url: string) => (url.includes('ada-renamed') ? { invitationId: 'x' } : null));
    await tick();
    passedOver();
  });

  it('tracking parameters in the saved address do not make it another person', async () => {
    lead.linkedin = 'linkedin.com/in/Ada-Lovelace?utm_source=x&miniProfileUrn=urn%3Ali#about';
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(Object.keys(claims)).toHaveLength(2); // by the address, and by the LinkedIn member and person
    rows = { e1: enrollment(), e2: enrollment({ enrollmentId: 'e2' }) };
    lead.linkedin = URL;
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1); // the claim of the first one covers both
  });

  it('only the profile name is taken from an address on another site, and the profile still has to be the lead\'s', async () => {
    lead.linkedin = 'https://linkedin.com.evil.io/in/ada-lovelace';
    li.getLinkedInProfile.mockImplementation(async () => profile({ first_name: 'Charles', last_name: 'Babbage' }));
    await tick();
    passedOver();
    expect(li.getLinkedInProfile).toHaveBeenCalledWith(URL, 'own-1');
  });

  it('two sequences with the same person: one request, and the second one still watches the conversation the first one started', async () => {
    rows.e2 = enrollment({ enrollmentId: 'e2' });
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e2).toMatchObject({ currentStep: 1, linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada' });
    expect(rows.e2.lastLinkedInSentAt).toBeUndefined();
  });

  it('a contact who opted out gets nothing', async () => {
    lead.contactStatus = 'do-not-contact';
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(rows.e1.status).toBe('exited:unsubscribed');
  });
});

describe('the note', () => {
  it.each([
    ['empty for this lead', { messageText: '{{company}}' }, { company: '' }, 'the note is empty for this contact'],
    ['too long for this lead', { messageText: 'Hi {{firstName}} {{lastName}} {{company}}' }, { firstName: 'A'.repeat(80), lastName: 'L'.repeat(80), company: 'C'.repeat(80) }, 'the note is too long for this contact (245 characters, your LinkedIn account allows 200)'],
  ])('%s: passed over by default, sent without a note when the step says so; never cut; told both times', async (_n, step, over, why) => {
    lead = { ...lead, ...over, linkedinIdentityVerifiedAt: 'x', linkedinIdentityVerifiedUrl: URL };
    seq.steps[0] = invite(step);
    await tick();
    passedOver();
    told(`Connection request not sent: ${why}.`);
    rows.e1 = enrollment();
    seq.steps[0] = invite({ ...step, onNoteRefused: 'send_without_note' });
    await tick();
    expect(li.sendInvitation.mock.calls[0][3]).toBeUndefined();
    told(`Connection request sent without the note: ${why}.`);
  });

  it('LinkedIn refuses the note: passed over, the slot and the person are given back', async () => {
    li.sendInvitation.mockRejectedValue(Object.assign(new Error('note quota'), { noteQuotaExceeded: true }));
    await tick();
    expect(rows.e1).toMatchObject({ currentStep: 1 });
    expect(rows.e1.lastLinkedInSentAt).toBeUndefined();
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    expect(claims).toEqual({});
    told('Connection request not sent: LinkedIn did not accept a note from your account. Free accounts can add a note to only a few requests a month.');
  });

  it('with Premium the same account may send up to 300 characters', async () => {
    lead = { ...lead, customFields: { hook: 'x'.repeat(80) } };
    seq.steps[0] = invite({ messageText: `${'y'.repeat(170)}{{customFields.hook}}` });
    li.getInviteCharLimitForAccount.mockResolvedValue(300);
    await tick();
    expect(li.sendInvitation.mock.calls[0][3]).toHaveLength(250);
  });

  it('LinkedIn refuses the note and the step allows none: the timeline does not claim the note was sent', async () => {
    seq.steps[0] = invite({ onNoteRefused: 'send_without_note' });
    li.sendInvitation.mockResolvedValue({ invitation_id: 'inv-1', note_dropped: true });
    await tick();
    expect(li.sendInvitation.mock.calls[0][5]).toEqual({ onNoteQuota: 'send_without_note', targetChecked: true });
    expect((mirrorLinkedInInviteToCrm as jest.Mock).mock.calls[0][0].note).toBeUndefined();
    told(/^Connection request sent without the note: LinkedIn did not accept a note/);
  });

  it.each(['Hi {{nope}}', 'Hi {{', '{{ firstName | upper }}'])('%s: braces never reach a person', async (messageText) => {
    seq.steps[0] = invite({ messageText });
    await tick();
    for (const call of li.sendInvitation.mock.calls) expect(call[3] ?? '').not.toMatch(/\{\{.*\}\}/);
  });
});

describe('waiting is bounded at 3 days, and nothing is asked of LinkedIn while the limit is used up', () => {
  const full = (windowStartedAt: number) => g.resolveLinkedInAccountForWrite.mockImplementation(async () => ({
    ownerUserId: 'user-1', configuredDailyInviteCap: 10, connectedAt: null, dailyVolumeState: { invite: { count: 10, windowStartedAt } },
  }));

  it('waits until the window renews, then sends', async () => {
    full(NOW - 20 * HOUR);
    await tick();
    waiting();
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
    expect(Date.parse(rows.e1.nextSendAt)).toBe(NOW + 4 * HOUR);
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e1.linkedInWaitSince).toBeUndefined();
  });

  // Opslane run 3187: a step that was waiting showed only when it would be looked at again; why was in the server log alone.
  it('a waiting step says why on the enrollment, the latest reason when it changes, and nothing once it is done with', async () => {
    full(NOW - 20 * HOUR);
    await tick();
    expect(rows.e1.linkedInWaitReason).toBe('the daily limit of your LinkedIn account was used up');
    g.resolveLinkedInAccountForWrite.mockResolvedValue(null); // the account was disconnected meanwhile
    await tick();
    expect(rows.e1.linkedInWaitReason).toBe('your LinkedIn account is not connected');
    g.resolveLinkedInAccountForWrite.mockImplementation(async () => ({ ownerUserId: 'user-1', configuredDailyInviteCap: 10, dailyVolumeState: null, connectedAt: null }));
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e1.linkedInWaitReason).toBeUndefined();
  });

  it('a step passed over after waiting, as the last step, keeps no reason to wait', async () => {
    seq.steps = [invite()];
    for (let i = 0; i < 50 && rows.e1.status === 'active'; i++) {
      clock = Math.max(clock, Date.parse(rows.e1.nextSendAt));
      full(clock - HOUR);
      await tick();
    }
    expect(rows.e1.status).toBe('completed_no_sends');
    expect(rows.e1.linkedInWaitReason).toBeUndefined();
  });

  it('tries one last time at 3 days, then passes over and goes on', async () => {
    for (let i = 0; i < 50 && rows.e1.currentStep === 0; i++) {
      clock = Math.max(clock, Date.parse(rows.e1.nextSendAt));
      full(clock - HOUR);
      await tick();
    }
    passedOver();
    expect(clock - NOW).toBe(72 * HOUR);
    told('Connection request not sent after 3 days of trying: the daily limit of your LinkedIn account was used up.');
  });

  it.each([
    ['a limit of 0 set by the owner', { configuredDailyInviteCap: 0 }],
    ['an account still warming up (connected yesterday, 5 sent today)', { configuredDailyInviteCap: 10, connectedAt: new Date(NOW - 24 * HOUR).toISOString(), dailyVolumeState: { invite: { count: 5, windowStartedAt: NOW } } }],
  ])('%s: waits', async (_n, over) => {
    g.resolveLinkedInAccountForWrite.mockResolvedValue({ ownerUserId: 'user-1', dailyVolumeState: null, connectedAt: null, ...over });
    await tick();
    waiting();
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
  });

  it('time the sequence was paused is not a wait: the 3 days begin again', async () => {
    full(NOW);
    await tick();
    seq.status = 'paused';
    await tick(NOW + 5 * 24 * HOUR);
    seq.status = 'active';
    full(NOW + 10 * 24 * HOUR);
    await tick(NOW + 10 * 24 * HOUR);
    waiting();
    expect(Date.parse(rows.e1.linkedInWaitSince)).toBe(NOW + 10 * 24 * HOUR);
  });

  it.each([['unreadable', 'not a date'], ['in the future (another server\'s clock)', '2027-01-01T00:00:00Z'], ['with a time zone, the same moment', '2026-12-17T15:30:00+05:30']])('a start of the wait that is %s', async (n, linkedInWaitSince) => {
    rows.e1 = enrollment({ linkedInWaitSince, linkedInWaitStep: 0, nextSendAt: new Date(NOW).toISOString() });
    full(NOW);
    await tick();
    if (n.startsWith('with')) passedOver(); else waiting();
  });

  it.each([
    ['no account of their own', () => li.resolveAccountId.mockResolvedValue(null), 'your LinkedIn account is not connected'],
    ['a pinned account that is gone (disconnected, or connected again under a new id)', () => { seq.steps[0] = invite({ linkedInAccountId: 'gone' }); }, 'your LinkedIn account is not connected'],
    ['an account that is signed out', () => li.getLinkedInProfile.mockRejectedValue(apiError('disconnected', 401)), 'LinkedIn is not accepting new requests from your account for now'],
    ['a LinkedIn outage', () => li.getLinkedInProfile.mockRejectedValue(new Error('timed out')), 'LinkedIn could not be read'],
    ['the invitation cooldown', () => li.isUnderInvitationCooldown.mockReturnValue(true), 'LinkedIn is not accepting new requests from your account for now'],
    ['the write pacer', () => g.paceLinkedInWrite.mockResolvedValue({ refusal: { gate: 'write_pacer', error: 'busy' } }), 'your LinkedIn account had sent as many as it may in an hour'],
    ['a refusal to invite again for weeks', () => li.sendInvitation.mockRejectedValue(apiError('Cannot resend yet', 422)), 'LinkedIn is not accepting new requests from your account for now'],
    ['a rate limit at the send', () => li.sendInvitation.mockRejectedValue(apiError('Too many requests', 429)), 'LinkedIn is not accepting new requests from your account for now'],
    ['merge fields nothing can fill', () => { seq.steps[0] = invite({ messageText: 'Hi {{nope}}' }); }, 'the note has merge fields that cannot be filled'],
    ['our own table failing', () => db.claimLinkedInInvite.mockRejectedValue(new Error('throttled')), 'it could not be checked or sent because of a technical problem'],
  ])('%s: waits, then passes over, and nobody is left claimed', async (_n, arrange, why) => {
    arrange();
    await tick();
    waiting();
    for (let i = 0; i < 200 && rows.e1.currentStep === 0; i++) await tick();
    expect(rows.e1.currentStep).toBe(1);
    expect(clock - NOW).toBe(72 * HOUR);
    expect(claims).toEqual({});
    expect(rows.e1.lastLinkedInSentAt).toBeUndefined();
    told(`Connection request not sent after 3 days of trying: ${why}.`);
  });

  it('a person LinkedIn refuses is passed over at once and the slot is given back', async () => {
    li.sendInvitation.mockRejectedValue(apiError('Should delay new invitation to this recipient', 422));
    await tick();
    expect(rows.e1.currentStep).toBe(1);
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    told('Connection request not sent: LinkedIn refused the request for this person.');
  });
});

describe('never two requests to one person, whatever fails', () => {
  it('the process dies after LinkedIn accepted and before anything was saved: not sent again, recorded on the contact, and the lead is watched', async () => {
    db.setEnrollmentLinkedInSender.mockRejectedValueOnce(new Error('process died'));
    await tick();
    expect(rows.e1.currentStep).toBe(0);
    expect(mirrorLinkedInInviteToCrm).not.toHaveBeenCalled();
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada' });
    expect(rows.e1.lastLinkedInSentAt).toBeDefined();
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledTimes(1);
    told('LinkedIn did not confirm the connection request. It may have been sent, so it will not be sent again.');
  });

  it.each(['socket hang up', 'timed out after 30000ms'])('no clear answer (%s): counted as sent, the slot stays used, recorded on the contact', async (message) => {
    li.sendInvitation.mockRejectedValue(new Error(message));
    await tick();
    expect(rows.e1.currentStep).toBe(1);
    expect(rows.e1.lastLinkedInSentAt).toBeDefined();
    expect(g.releaseLinkedInDailySlot).not.toHaveBeenCalled();
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledWith(expect.objectContaining({ linkedinUrl: URL, invitationId: '', accountId: 'own-1' }));
    told('LinkedIn did not confirm the connection request. It may have been sent, so it will not be sent again.');
  });

  it('a claim written by this very attempt whose answer was lost is ours: the request goes out once', async () => {
    const real = db.claimLinkedInInvite.getMockImplementation();
    db.claimLinkedInInvite.mockImplementationOnce(async (key: string, c: any) => { await real(key, c); return real(key, c); });
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e1.stepNotes).toBeUndefined();
  });

  it('two owners who share one LinkedIn account: the person gets one request', async () => {
    rows.e2 = enrollment({ enrollmentId: 'e2', userId: 'user-2', sequenceId: 'seq-1' });
    g.resolveLinkedInAccountForWrite.mockImplementation(async () => ({ ownerUserId: 'user-1', configuredDailyInviteCap: 10, dailyVolumeState: null, connectedAt: null }));
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e2.currentStep).toBe(1);
    expect(rows.e2.stepNotes[0].note).toBe('Connection request not sent: this person was already invited.');
    expect(Object.keys(claims).sort()).toEqual(['m#member-of-own-1#prov-ada', `p#user-1#${URL}`]);
  });

  // Every write the step makes, failing once: before it took effect, and after (the answer was lost).
  it.each(['getLinkedInInviteClaim', 'claimLinkedInInvite', 'setEnrollmentLinkedInSender', 'setEnrollmentStepNotes', 'advanceEnrollment', 'waitForLinkedIn', 'getEnrollment', 'getSequence'].flatMap((m) => [[m, 'before'], [m, 'after']]))('%s fails once, %s taking effect: one request in the end, and the sequence goes on', async (method, when) => {
    const real = db[method].getMockImplementation();
    let left = 1;
    db[method].mockImplementation(async (...a: any[]) => {
      if (left-- > 0) { if (when === 'after') await real(...a); throw new Error('table down'); }
      return real(...a);
    });
    seq.steps = [invite(), dm({ delayDays: 30 })];
    for (let i = 0; i < 4 && rows.e1.currentStep === 0; i++) { clock += 10 * 60 * 1000; await tick(); }
    expect(li.sendInvitation.mock.calls.length).toBe(1);
    expect(rows.e1.currentStep).toBe(1);
  });

  it('a pass that died after telling the owner does not tell them twice', async () => {
    lead.linkedin = undefined;
    db.advanceEnrollment.mockRejectedValueOnce(new Error('table down'));
    await tick(); await tick();
    expect(rows.e1.currentStep).toBe(1);
    expect(rows.e1.stepNotes).toHaveLength(1);
    expect(crmDb.addLeadEngagement).toHaveBeenCalledTimes(1);
  });

  it('an owner who cannot be told (the contact\'s record is full or gone) still has the sequence go on', async () => {
    lead.linkedin = undefined;
    (crmDb.addLeadEngagement as jest.Mock).mockRejectedValue(new Error('item too large'));
    await tick();
    expect(rows.e1.currentStep).toBe(1);
    expect(rows.e1.stepNotes).toHaveLength(1);
  });

  it('two instances at the same moment: the second one finds the claim and gives its slot back', async () => {
    db.getLinkedInInviteClaim.mockResolvedValueOnce(null);
    claims[`p#user-1#${URL}`] = { claimedEnrollmentId: 'other', claimedStep: 0, accountId: 'own-1', providerId: 'prov-ada', senderMemberId: null, token: 'theirs' };
    await tick();
    passedOver();
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
  });

  it('two leads with the same profile: one request', async () => {
    rows.e2 = enrollment({ enrollmentId: 'e2', leadId: 'lead-2', leadEmail: 'a.lovelace@engines.io' });
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(Object.values(rows).map((r: any) => r.currentStep)).toEqual([1, 1]);
  });

  it('a request step alone in a sequence, passed over: the contact can be enrolled again', async () => {
    seq.steps = [invite()];
    lead.linkedin = undefined;
    await tick();
    expect(db.completeEnrollment).toHaveBeenCalledWith('e1', 'completed_no_sends', 'completed', 'linkedin', false, undefined, { step: 0, claimedAt: expect.any(String) }); // passed over: under this pass's claim (ENG-3261 review)
  });

  it('a step put in before the request after it went out: the request is not sent again from its new place', async () => {
    await tick();
    seq.steps = [dm({ delayDays: 0 }), invite(), dm()];
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e1.currentStep).toBe(2);
  });

  it('a second request step of the same sequence is passed over', async () => {
    seq.steps = [invite(), invite({ stepNumber: 2 })];
    await tick(); await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e1.status).toBe('completed');
  });
});

describe('a message step after a request', () => {
  const notConnected = () => li.sendMessage.mockRejectedValue(new Error('Recipient is not a 1st-degree connection'));
  beforeEach(() => { rows.e1 = enrollment({ currentStep: 1, lastLinkedInSentAt: '2026-12-19T00:00:00Z', linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada', linkedInSenderMemberId: 'member-of-own-1' }); });

  it('with steps after it: waits 3 days for the acceptance, then goes on', async () => {
    seq.steps = [invite(), dm(), dm({ stepNumber: 3 })];
    notConnected();
    for (let i = 0; i < 50 && rows.e1.currentStep === 1; i++) await tick();
    expect(rows.e1.currentStep).toBe(2);
    expect(clock - NOW).toBe(72 * HOUR);
    told('LinkedIn message not sent after 3 days of trying: this person is not connected to you yet.');
  });

  const accepted = () => (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'prov-ada' });

  it('accepted in time: the message goes out, to their LinkedIn id, with no profile read', async () => {
    accepted();
    await tick();
    expect(li.sendMessage).toHaveBeenCalledWith('own-1', 'prov-ada', false, 'Thanks Ada', { targetChecked: true, sendTimeoutMs: 30_000 });
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
    expect(rows.e1.stepNotes).toBeUndefined();
  });

  it('a later LinkedIn step sends from the account that wrote to the lead, not the default one', async () => {
    accepted();
    li.resolveAccountId.mockResolvedValue('own-2');
    await tick();
    expect(li.sendMessage).toHaveBeenCalledWith('own-1', 'prov-ada', false, 'Thanks Ada', { targetChecked: true, sendTimeoutMs: 30_000 });
  });

  it('the profile is only in a custom field: the message goes to the profile the request went to', async () => {
    accepted();
    lead = { ...lead, linkedin: '', customFields: { 'Person Linkedin Url': URL } };
    await tick();
    expect(li.sendMessage).toHaveBeenCalledWith('own-1', 'prov-ada', false, 'Thanks Ada', { targetChecked: true, sendTimeoutMs: 30_000 });
  });

  it('as the last step: waits 3 days too (never a 6-hour loop without end), then the step is passed over', async () => {
    notConnected();
    for (let i = 0; i < 50 && rows.e1.status === 'active'; i++) await tick();
    expect(clock - NOW).toBe(72 * HOUR);
    expect(rows.e1.status).not.toBe('active');
    expect(li.sendMessage.mock.calls.length).toBeLessThanOrEqual(4);
    told('LinkedIn message not sent after 3 days of trying: this person is not connected to you yet.');
  });

  it('in a sequence without a request step: keeps waiting, as today', async () => {
    seq.steps = [dm(), dm(), dm()];
    notConnected();
    for (let i = 0; i < 20; i++) await tick();
    expect(rows.e1).toMatchObject({ currentStep: 1, status: 'active' });
    expect(db.waitForLinkedIn).not.toHaveBeenCalled();
  });
});

describe('a LinkedIn reply stops the sequence', () => {
  const reply = { id: 'm1', provider_id: 'pm1', is_sender: 0, sender_id: 'prov-ada', chat_type: 0, text: 'Yes please', timestamp: '2026-12-19T12:00:00Z' };
  const written = (over = {}) => enrollment({ currentStep: 1, lastLinkedInSentAt: '2026-12-19T00:00:00Z', linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada', linkedInSenderMemberId: 'member-of-own-1', ...over });
  const held = (hours: number) => { expect(li.sendMessage).not.toHaveBeenCalled(); expect(rows.e1).toMatchObject({ status: 'active', currentStep: 1 }); expect(Date.parse(rows.e1.nextSendAt) - clock).toBe(hours * HOUR); };
  /** Our own member id on own-1, in the form LinkedIn shows in a conversation. */
  const ME = 'ACoAAMe00000000000000000000000000000001';
  beforeEach(() => {
    rows.e1 = written();
    li.getAccountMemberId.mockImplementation(async (id: string) => (id === 'own-1' ? ME : `member-of-${id}`));
    // Once the request is behind them, they accepted it: the next message may go. (Not for a test that starts before the request.)
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockImplementation(async () => ((rows.e1?.currentStep ?? 0) >= 1 ? { memberId: 'prov-ada' } : null));
  });

  it('is read on the account that wrote, not on the default one', async () => {
    li.resolveAccountId.mockResolvedValue('own-2');
    replies = [reply];
    await tick();
    expect(li.getMessagesWithContact).toHaveBeenCalledWith('prov-ada', 'own-1', { oneToOne: true });
    expect(rows.e1.status).toBe('exited:engagement');
    expect(li.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['our own note in the conversation', { is_sender: 1, sender_id: ME }],
    ['our own message reported as inbound', { sender_id: ME }],
    ['our own message reported as inbound, in a conversation whose type is not given', { sender_id: ME, chat_type: undefined }],
    ['somebody else, in a conversation whose type is not given', { sender_id: 'prov-somebody', chat_type: undefined }],
    ['a group the lead is in', { chat_type: 1 }],
    ['a group, from the lead', { chat_type: 2, sender_id: 'prov-ada' }],
    ['a message without a sender', { sender_id: undefined }],
    ['a notice', { is_event: 1 }],
    ['flagged as ours, its sender id in another form than our own', { is_sender: 1, sender_id: 'ACoAAus-in-another-form' }],
    ['a message from before the enrollment', { timestamp: '2026-12-01T00:00:00Z' }],
  ])('%s is not a reply', async (_n, over) => {
    replies = [{ ...reply, ...over }];
    await tick();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the lead\'s id in another form than the one we keep', { sender_id: 'ACoAAAlead-in-another-form' }],
  ])('in a conversation with only the lead, a message not from us is theirs: %s', async (_n, over) => {
    replies = [{ ...reply, ...over }];
    await tick();
    expect(rows.e1.status).toBe('exited:engagement');
    expect(li.sendMessage).not.toHaveBeenCalled();
  });

  it('our own id is the one the account has now: a message from it is ours, even when the id stored when we wrote differs', async () => {
    rows.e1 = written({ linkedInSenderMemberId: 'ACoAAOld0000000000000000000000000000001' });
    replies = [{ ...reply, sender_id: ME }];
    await tick();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    expect(rows.e1.status).toBe('completed');
  });

  it('the live lookup fails: the id stored when we wrote is used', async () => {
    rows.e1 = written({ linkedInSenderMemberId: ME });
    li.getAccountMemberId.mockResolvedValue(null);
    replies = [{ ...reply, sender_id: ME }];
    await tick();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    rows.e1 = written({ linkedInSenderMemberId: ME });
    replies = [{ ...reply, sender_id: 'ACoAAlead-in-another-form' }];
    await tick();
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it('our own id is of another form than a conversation shows: only a message under the lead\'s own id counts', async () => {
    li.getAccountMemberId.mockResolvedValue('urn:li:member:12345');
    replies = [{ ...reply, sender_id: 'ACoAAsomebody' }];
    await tick();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    rows.e1 = written();
    replies = [reply];
    await tick();
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it('our own member id not known (LinkedIn slow): only a message under the lead\'s own id counts', async () => {
    rows.e1 = written({ linkedInSenderMemberId: undefined });
    li.getAccountMemberId.mockResolvedValue(null);
    replies = [{ ...reply, sender_id: 'ACoAAAsomebody' }];
    await tick();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
    rows.e1 = written({ linkedInSenderMemberId: undefined });
    replies = [reply];
    await tick();
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it.each([
    ['the read fails', () => li.getMessagesWithContact.mockRejectedValue(new Error('timed out')), 6],
    ['the session cannot be checked', () => li.probeAccountSession.mockResolvedValue('unknown'), 6],
    ['the account is signed out', () => li.probeAccountSession.mockResolvedValue('disconnected'), 6],
    ['LinkedIn refuses this one person', () => li.getMessagesWithContact.mockRejectedValue(apiError('bad request', 400)), 0.5],
  ])('%s: the step waits, nothing is sent on a guess', async (_n, arrange, hours) => {
    arrange();
    await tick();
    held(hours);
  });

  it('LinkedIn connected again under a new account id: the same member is found and the reply is read there', async () => {
    g.resolveLinkedInAccountForWrite.mockImplementation(async (_u: string, id: string) => (id === 'own-new' ? { ownerUserId: 'user-1' } : null));
    li.listUserOwnedUnipileAccountIds.mockResolvedValue(['own-other', 'own-new']);
    li.getAccountMemberId.mockImplementation(async (id: string) => (id === 'own-new' ? 'member-of-own-1' : 'somebody-else'));
    li.resolveAccountId.mockResolvedValue('own-new'); // the owner's live account, as the lookup finds it
    replies = [reply];
    await tick();
    expect(li.getMessagesWithContact).toHaveBeenCalledWith('prov-ada', 'own-new', { oneToOne: true });
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it.each([
    ['several replies', () => [{ ...reply, id: 'm2', timestamp: '2026-12-19T13:00:00Z' }, reply]],
    ['a file or picture without text', () => [{ ...reply, text: null }]],
    ['a reply in a conversation older than the sequence', () => [{ ...reply, id: 'm0', timestamp: '2025-01-01T00:00:00Z' }, reply]],
  ])('%s: the sequence stops', async (_n, messages) => {
    replies = messages();
    await tick();
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it('the profile was removed from the contact, or changed, since: the conversation is still watched', async () => {
    lead.linkedin = undefined;
    replies = [reply];
    await tick();
    expect(li.getMessagesWithContact).toHaveBeenCalledWith('prov-ada', 'own-1', { oneToOne: true });
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it('an enrollment from before this version, written to from an account nobody noted: read on the owner\'s live account, and held when there is none', async () => {
    rows.e1 = written({ linkedInAccountId: undefined, linkedInSenderMemberId: undefined });
    li.resolveAccountId.mockResolvedValue(null);
    await tick();
    held(0.5); // no account to send from: the message step waits for one (looked at every 30 minutes), with no LinkedIn read
    expect(li.getMessagesWithContact).not.toHaveBeenCalled();
    li.resolveAccountId.mockResolvedValue('own-1');
    replies = [reply];
    await tick();
    expect(li.resolveAccountId).toHaveBeenLastCalledWith('user-1', { ownOnly: true, verifiedOnly: true });
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it('only another member\'s account is left: it proves nothing, the step waits', async () => {
    g.resolveLinkedInAccountForWrite.mockResolvedValue(null);
    li.listUserOwnedUnipileAccountIds.mockResolvedValue(['own-other']);
    li.getAccountMemberId.mockResolvedValue('somebody-else');
    await tick();
    expect(li.getMessagesWithContact).not.toHaveBeenCalled();
    held(0.5); // no account of the owner's own can send it: the step waits for one (every 30 minutes), with no LinkedIn read
  });

  it('before anybody was written to: no profile lookup for the whole list, and nothing is held', async () => {
    rows.e1 = enrollment();
    li.getMessagesWithContact.mockRejectedValue(new Error('down'));
    await tick();
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1); // the request's own read, nothing for the reply check
    expect(li.getMessagesWithContact).not.toHaveBeenCalled();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
  });

  it('passed over on the connection list: the person\'s LinkedIn id is kept from it, so the reply check reads no profile', async () => {
    const id = 'ACoAAB1234567890abcdefghijklmnopqrstuvw';
    expect(id).toHaveLength(39);
    rows.e1 = enrollment();
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: id });
    await tick();
    expect(rows.e1).toMatchObject({ currentStep: 1, linkedInProviderId: id, linkedInAccountId: 'own-1' });
    replies = [{ ...reply, sender_id: id }];
    await tick();
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
    expect(li.getMessagesWithContact).toHaveBeenCalledWith(id, 'own-1', { oneToOne: true });
    expect(rows.e1.status).toBe('exited:engagement');
  });

  it('passed over on our own records with no usable id: the reply check\'s reads count in the per-pass cap', async () => {
    const people = Array.from({ length: PROFILE_READS_PER_PASS + 3 }, (_v, i) => `e${i}`);
    rows = Object.fromEntries(people.map((id) => [id, enrollment({ enrollmentId: id, leadId: `lead-${id}`, currentStep: 1, linkedInAccountId: 'own-1', linkedInSenderMemberId: 'member-of-own-1' })]));
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => ({ ...lead, leadId: id, linkedin: `https://www.linkedin.com/in/person-${id}/` }));
    await tick(NOW);
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(PROFILE_READS_PER_PASS);
    expect(people.filter((id) => rows[id].linkedInProviderId)).toHaveLength(PROFILE_READS_PER_PASS);
  });

  it('on the connection list under an id of another form (an older row): one read finds their LinkedIn id, so the reply watch follows them; no more reads', async () => {
    rows.e1 = enrollment();
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'x' }); // a public name, not a person id
    await tick();
    told('Connection request not sent: you are already connected to this person.');
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada' });
    // The reply watch (which follows only people whose id it has) now lists them, also once the sequence has no step left.
    const { watchedConversations } = await import('../services/linkedInReplyWatch');
    Object.assign(dripSequenceDb, { getSequencesThatInvite: jest.fn(async () => [seq]), listWatchedLinkedInEnrollments: jest.fn(async () => [rows.e1]) });
    const watched = await watchedConversations();
    expect([...watched.values()].flat().map((w) => w.enrollment.enrollmentId)).toEqual(['e1']);
    replies = [reply];
    await tick();
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1);
    expect(rows.e1.linkedInProviderId).toBe('prov-ada');
    expect(rows.e1.status).toBe('exited:engagement');
    expect(li.sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['gone from LinkedIn (404)', () => li.getLinkedInProfile.mockRejectedValue(apiError('Not found', 404))],
    ['the account refused (401)', () => li.getLinkedInProfile.mockRejectedValue(apiError('disconnected', 401))],
    ['an unclear failure (500)', () => li.getLinkedInProfile.mockRejectedValue(apiError('Server error', 500))],
  ])('on the connection list under an id of another form, the read fails (%s): passed over as connected at once, account watched, id unknown', async (_n, arrange) => {
    rows.e1 = enrollment();
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'x' });
    arrange();
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    told('Connection request not sent: you are already connected to this person.');
    expect(rows.e1).toMatchObject({ currentStep: 1, linkedInAccountId: 'own-1' });
    expect(rows.e1.linkedInProviderId).toBeUndefined();
  });

  it('on the connection list under an id of another form while this enrollment already watches a LinkedIn conversation: no read (nothing to gain)', async () => {
    rows.e1 = { ...enrollment(), linkedInAccountId: 'own-1', linkedInProviderId: 'prov-earlier' };
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'x' });
    await tick();
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    told('Connection request not sent: you are already connected to this person.');
    expect(rows.e1).toMatchObject({ currentStep: 1, linkedInAccountId: 'own-1', linkedInProviderId: 'prov-earlier' });
  });

  it('a person passed over as already connected is still watched', async () => {
    rows.e1 = enrollment();
    li.getLinkedInProfile.mockImplementation(async () => profile({ network_distance: 'FIRST_DEGREE' }));
    await tick();
    expect(rows.e1).toMatchObject({ currentStep: 1, linkedInProviderId: 'prov-ada' });
    replies = [reply];
    await tick();
    expect(rows.e1.status).toBe('exited:engagement');
  });

  describe('a sequence with messages only', () => {
    beforeEach(() => { seq.steps = [dm(), dm()]; });
    it('goes on when LinkedIn cannot be read, as before', async () => {
      li.getMessagesWithContact.mockRejectedValue(new Error('timed out'));
      await tick();
      expect(li.sendMessage).toHaveBeenCalledTimes(1);
    });
    it('reads the account its step is pinned to', async () => {
      seq.steps = [dm({ linkedInAccountId: 'own-9' }), dm()];
      rows.e1 = written({ linkedInAccountId: undefined, linkedInSenderMemberId: undefined });
      await tick();
      expect(li.getMessagesWithContact).toHaveBeenCalledWith('prov-ada', 'own-9');
    });
    it('reads the owner\'s own account when nothing is remembered, never a shared one', async () => {
      rows.e1 = written({ linkedInAccountId: undefined, linkedInSenderMemberId: undefined });
      li.resolveAccountId.mockResolvedValue(null);
      await tick();
      expect(li.resolveAccountId).toHaveBeenCalledWith('user-1', { ownOnly: true });
      expect(li.getMessagesWithContact).not.toHaveBeenCalled();
    });
  });

  it('onLinkedInReply off: LinkedIn is not read at all', async () => {
    seq.exitConditions.onLinkedInReply = false;
    await tick();
    expect(li.getMessagesWithContact).not.toHaveBeenCalled();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('a message step with no account of the owner\'s own', () => {
  it.each([
    ['a sequence with messages only, as its last step', () => [dm({ stepNumber: 1 })]],
    ['a sequence with messages only, steps after it', () => [dm({ stepNumber: 1 }), { stepId: 'e', stepNumber: 2, name: 'Email', channel: 'email', delayDays: 0, subject: 'Hi', messageText: 'Hello' }]],
  ])('%s: waits 3 days, the owner is told once, then it is passed over', async (_n, steps) => {
    seq.steps = steps();
    li.resolveAccountId.mockResolvedValue(null);
    for (let i = 0; i < 400 && rows.e1.currentStep === 0 && rows.e1.status === 'active'; i++) await tick();
    expect(clock - NOW).toBe(72 * HOUR);
    expect(li.sendMessage).not.toHaveBeenCalled();
    expect(rows.e1.stepNotes).toHaveLength(1);
    told('LinkedIn message not sent after 3 days of trying: your LinkedIn account is not connected.');
  });
});

describe('profile reads are few', () => {
  const people = Array.from({ length: PROFILE_READS_PER_PASS + 2 }, (_v, i) => i);
  beforeEach(() => {
    rows = Object.fromEntries(people.map((i) => [`e${i}`, enrollment({ enrollmentId: `e${i}`, leadId: `lead-${i}` })]));
    rows.e1 = rows.e1 ?? enrollment();
    seq.steps = [invite(), dm({ delayDays: 30 })]; // the message much later: these passes are about the requests (a message try shares the 5 calls)
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => ({ ...lead, leadId: id, linkedin: `https://www.linkedin.com/in/person-${id}/` }));
    li.getLinkedInProfile.mockImplementation(async (url: string) => profile({ provider_id: `prov-${url}`, public_identifier: url.split('/in/')[1].replace('/', '') }));
    // The pending-request list keeps what was sent, as the table does: the message step after the request finds it there, with no profile read.
    const sent = new Set<string>();
    (upsertSentInvitation as jest.Mock).mockImplementation(async (inv: any) => { sent.add(`${inv.publicProfileUrl}|${inv.accountId}`); });
    (getSentInvitationByProfileUrlAndAccount as jest.Mock).mockImplementation(async (url: string, acc: string) => (sent.has(`${url}|${acc}`) ? { publicProfileUrl: url } : null));
  });

  it(`at most ${PROFILE_READS_PER_PASS} per account in one pass; the rest wait for the next pass, nothing is lost`, async () => {
    await tick();
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(PROFILE_READS_PER_PASS);
    expect(li.sendInvitation).toHaveBeenCalledTimes(PROFILE_READS_PER_PASS);
    await tick(clock + 5 * 60 * 1000);
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(people.length);
    expect(li.sendInvitation).toHaveBeenCalledTimes(people.length);
  });

  it('LinkedIn refuses the account (rate limit): no more reads on it for an hour, for anybody', async () => {
    li.getLinkedInProfile.mockRejectedValueOnce(apiError('Too many requests', 429));
    await tick();
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1);
    expect(li.sendInvitation).not.toHaveBeenCalled();
    await tick(clock + 30 * 60 * 1000);
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1);
    await tick(NOW + HOUR + 1000);
    expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1 + PROFILE_READS_PER_PASS);
  });
});

describe('the wait and the unreadable streaks', () => {
  it('a wait that was for another step (a step was put in above it) begins again', async () => {
    rows.e1 = enrollment({ linkedInWaitSince: new Date(NOW - 71 * HOUR).toISOString(), linkedInWaitStep: 3, nextSendAt: new Date(NOW).toISOString() });
    li.isUnderInvitationCooldown.mockReturnValue(true);
    await tick();
    waiting();
    expect(Date.parse(rows.e1.linkedInWaitSince)).toBe(NOW);
    expect(db.waitForLinkedIn).toHaveBeenCalledWith('e1', expect.any(String), new Date(NOW).toISOString(), 0, 0, 'LinkedIn is not accepting new requests from your account for now', { step: 0, claimedAt: expect.any(String) });
  });

  // ENG-3401 B1-M changed this on purpose: an unreadable conversation used to feed its own 72-hour streak and then end the enrollment ('manual'); it is now
  // held as message_unreadable (visible, retried, never ended by time). The mailbox streak still ends (the hold removes every streak).
  it('an unreadable LinkedIn conversation is held as message_unreadable with its account (never ended by time); the mailbox streak ends', async () => {
    rows.e1 = enrollment({ currentStep: 1, lastLinkedInSentAt: '2026-12-19T00:00:00Z', linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada', linkedInSenderMemberId: 'member-of-own-1',
      mailDeferredSince: new Date(NOW - 80 * HOUR).toISOString(), mailDeferredAt: new Date(NOW - HOUR).toISOString() });
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'prov-ada' }); // accepted: the message would go, so the conversation is read first
    li.getMessagesWithContact.mockRejectedValue(apiError('bad request', 400));
    await tick();
    expect(rows.e1.status).toBe('active');
    expect(db.snoozeEnrollment).toHaveBeenCalledWith('e1', expect.any(String), undefined, 'message_unreadable', 'mailbox', { step: 1, claimedAt: expect.any(String) },
      { detail: 'linkedin_conversation', account: { provider: 'linkedin', accountId: 'own-1', label: 'your LinkedIn Outreach account' } });
    expect(db.exitEnrollment).not.toHaveBeenCalled();
  });
});

describe('merge values in a note', () => {
  it('are put in as written, and on one line', async () => {
    lead = { ...lead, firstName: 'A$&b$`c', company: 'Engines\nLtd\u0007', linkedinIdentityVerifiedAt: 'x', linkedinIdentityVerifiedUrl: URL };
    seq.steps[0] = invite({ messageText: 'Hi {{firstName}} of {{company}}' });
    await tick();
    expect(li.sendInvitation.mock.calls[0][3]).toBe('Hi A$&b$`c of Engines Ltd');
  });

  it('a custom field is bounded only by the whole note\'s limit: a long one that fits goes out whole, one that does not makes the note too long', async () => {
    lead = { ...lead, customFields: { hook: `Saw your talk on engines ${'y'.repeat(120)}` }, linkedinIdentityVerifiedAt: 'x', linkedinIdentityVerifiedUrl: URL };
    seq.steps[0] = invite({ messageText: 'Hi {{firstName}}, {{customFields.hook}}' });
    await tick();
    expect(li.sendInvitation.mock.calls[0][3]).toBe(`Hi Ada, ${lead.customFields.hook}`);
    rows.e1 = enrollment();
    claims = {};
    li.sendInvitation.mockClear();
    lead = { ...lead, customFields: { hook: 'z'.repeat(250) } };
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    told('Connection request not sent: the note is too long for this contact (258 characters, your LinkedIn account allows 200).');
  });

  it('a name, company or other contact field longer than 80 characters is never cut: the note is too long for this contact, and the step\'s choice decides', async () => {
    const why = 'the note is too long for this contact (a name, company or other contact field in it has more than 80 characters)';
    lead = { ...lead, company: `Engines ${'x'.repeat(80)}`, linkedinIdentityVerifiedAt: 'x', linkedinIdentityVerifiedUrl: URL };
    seq.steps[0] = invite({ messageText: 'Hi {{firstName}} of {{company}}' });
    await tick();
    passedOver();
    told(`Connection request not sent: ${why}.`);
    rows.e1 = enrollment();
    seq.steps[0] = invite({ messageText: 'Hi {{firstName}} of {{company}}', onNoteRefused: 'send_without_note' });
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(li.sendInvitation.mock.calls[0][3]).toBeUndefined();
    told(`Connection request sent without the note: ${why}.`);
  });

  it('a value that looks like a merge field is not filled in again', async () => {
    lead = { ...lead, firstName: '{{lastName}}', linkedinIdentityVerifiedAt: 'x', linkedinIdentityVerifiedUrl: URL };
    seq.steps[0] = invite({ messageText: 'Hi {{firstName}}' });
    await tick();
    expect(li.sendInvitation.mock.calls[0][3]).toBe('Hi {{lastName}}');
  });
});

describe('round 2 of the review', () => {
  it('the step read again in another key order, or with a field that sends nothing (a spam-check time), is the same step: the request goes out', async () => {
    g.paceLinkedInWrite.mockImplementation(async () => {
      const { messageText, ...rest } = seq.steps[0];
      seq = { ...seq, steps: [{ spamCheckedAt: '2026-12-20T09:59:00Z', messageText, ...rest }, ...seq.steps.slice(1)] };
      return { refusal: null, reservedWindowStartedAt: 1 };
    });
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
  });

  it('the step\'s text changed while the request was being prepared: not sent', async () => {
    g.paceLinkedInWrite.mockImplementation(async () => {
      seq = { ...seq, steps: [{ ...seq.steps[0], messageText: 'Something else' }, ...seq.steps.slice(1)] };
      return { refusal: null, reservedWindowStartedAt: 1 };
    });
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
  });

  it('after a refusal the claims go first, even when giving the slot back fails', async () => {
    g.releaseLinkedInDailySlot.mockRejectedValue(new Error('table down'));
    li.sendInvitation.mockRejectedValue(apiError('Cannot send invite: bad request', 400));
    await tick();
    expect(claims).toEqual({});
    expect(rows.e1).toMatchObject({ currentStep: 1, status: 'active' });
    told('Connection request not sent: LinkedIn refused the request for this person.');
  });

  it('after a refusal, one claim that cannot be released does not keep the other, and the step is still passed over', async () => {
    const real = db.releaseLinkedInInviteClaim;
    db.releaseLinkedInInviteClaim = jest.fn(async (key: string, token: string) => { if (key.startsWith('p#')) throw new Error('table down'); return real(key, token); });
    li.sendInvitation.mockRejectedValue(apiError('Cannot send invite: bad request', 400));
    await tick();
    expect(Object.keys(claims)).toEqual([`p#user-1#${URL}`]);
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    expect(rows.e1).toMatchObject({ currentStep: 1, status: 'active' });
    told('Connection request not sent: LinkedIn refused the request for this person.');
  });

  it('our own member id cannot be looked up (LinkedIn slow): the step waits, no profile read, nothing sent, no claim', async () => {
    li.getAccountMemberId.mockResolvedValue(null);
    await tick();
    expect(li.getLinkedInProfile).not.toHaveBeenCalled();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(claims).toEqual({});
    waiting();
    li.getAccountMemberId.mockImplementation(async (id: string) => `member-of-${id}`);
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(Object.keys(claims).sort()).toEqual([`m#member-of-own-1#prov-ada`, `p#user-1#${URL}`]);
  });

  it('a step pinned to an account sends from its pin, not from the account that wrote before', async () => {
    seq.steps = [invite(), dm({ linkedInAccountId: 'own-9' })];
    await tick();
    expect(rows.e1.linkedInAccountId).toBe('own-1');
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'prov-ada' });
    await tick();
    expect(li.sendMessage).toHaveBeenCalledWith('own-9', 'prov-ada', false, 'Thanks Ada', { targetChecked: true, sendTimeoutMs: 30_000 });
  });

  it('a pinned account that is gone: the step waits, then is passed over and the owner told; the account that wrote is not used instead', async () => {
    seq.steps = [invite(), dm({ linkedInAccountId: 'gone-9' }), dm()];
    await tick();
    for (let i = 0; i < 200 && rows.e1.currentStep === 1; i++) await tick();
    expect(rows.e1.currentStep).toBe(2);
    expect(li.sendMessage).not.toHaveBeenCalled();
    expect(rows.e1.stepNotes.at(-1).note).toMatch(/^LinkedIn message not sent after 3 days of trying: /);
  });
});

describe('round 4 of the review', () => {
  it('one member-id lookup per account for the life of the process, however many people are due', async () => {
    rows = Object.fromEntries(['e0', 'e1', 'e2', 'e3'].map((id, i) => [id, enrollment({ enrollmentId: id, leadId: `lead-${i}` })]));
    (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => ({ ...lead, leadId: id, linkedin: `https://www.linkedin.com/in/person-${id}/` }));
    li.getLinkedInProfile.mockImplementation(async (url: string) => profile({ provider_id: `prov-${url}`, public_identifier: url.split('/in/')[1].replace('/', '') }));
    await tick(NOW);
    expect(li.sendInvitation).toHaveBeenCalledTimes(4);
    expect(li.getAccountMemberId.mock.calls.filter((c: any[]) => c[0] === 'own-1')).toHaveLength(1);
    await tick(NOW + 60_000);
    expect(li.getAccountMemberId.mock.calls.filter((c: any[]) => c[0] === 'own-1')).toHaveLength(1); // a new pass does not ask again (a found id does not change)
  });

  it('a failed lookup is not asked again in the same pass', async () => {
    rows = Object.fromEntries(['e0', 'e1', 'e2'].map((id, i) => [id, enrollment({ enrollmentId: id, leadId: `lead-${i}` })]));
    li.getAccountMemberId.mockResolvedValue(null);
    await tick(NOW);
    expect(li.getAccountMemberId).toHaveBeenCalledTimes(1);
    expect(li.sendInvitation).not.toHaveBeenCalled();
  });
});

describe('final review', () => {
  /** One worker pass at the time the first of the given enrollments is next due. */
  const passAll = async () => {
    const due = Object.values(rows).filter((r: any) => r.status === 'active').map((r: any) => Date.parse(r.nextSendAt));
    clock = Math.max(clock, Math.min(...due));
    await processDueEnrollments();
  };

  it('a sequence whose condition is on the contact status goes on after the request: the request does not change the status', async () => {
    seq.enrollmentCondition = { field: 'status', operator: 'eq', value: 'new' };
    lead = { ...lead, status: 'new' };
    // As the CRM records it: an invite from the CRM button or Emma marks the contact contacted; one from the sequence's own step does not.
    (mirrorLinkedInInviteToCrm as jest.Mock).mockImplementation(async (p: any) => { if (p.advanceStatus !== false) lead = { ...lead, status: 'contacted' }; });
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledWith(expect.objectContaining({ advanceStatus: false }));
    expect(lead.status).toBe('new');
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'prov-ada' });
    await tick();
    expect(db.exitEnrollment).not.toHaveBeenCalled();
    expect(li.sendMessage).toHaveBeenCalledTimes(1);
  });

  describe('a message step waiting for the acceptance', () => {
    const N = 200;
    const refused = (code: string, status: number) => Object.assign(new Error(code), { structuredError: { code, status } });
    const idOf = (i: number) => `ACoAAB${String(i).padStart(33, '0')}`;
    /** `n` people the request went to (their LinkedIn id kept on the enrollment by the request step), waiting at the message step. */
    const waitingLeads = (n: number, address: (i: number) => string = (i) => `https://www.linkedin.com/in/person-lead-${i}/`) => {
      seq.steps = [invite(), dm(), dm({ stepNumber: 3, messageText: 'And a third step' })];
      rows = Object.fromEntries(Array.from({ length: n }, (_v, i) => [`e${i}`, enrollment({
        enrollmentId: `e${i}`, leadId: `lead-${i}`, currentStep: 1, lastLinkedInSentAt: '2026-12-19T00:00:00Z', linkedInAccountId: 'own-1', linkedInSenderMemberId: 'member-of-own-1', linkedInProviderId: idOf(i),
      })]));
      (crmDb.getLeadById as jest.Mock).mockImplementation(async (_l: string, id: string) => ({ ...lead, leadId: id, linkedin: address(Number(id.split('-')[1])) }));
    };
    /** Every call to LinkedIn the worker made: sends, profile reads, conversation reads. */
    const linkedInCalls = () => li.sendMessage.mock.calls.length + li.getLinkedInProfile.mock.calls.length + li.getMessagesWithContact.mock.calls.length
      + (li.getMessagesInChat?.mock.calls.length ?? 0) + li.resolveProviderId.mock.calls.length;
    const onList = (ids: Set<string>) => (getConnectionByMemberAndAccount as jest.Mock).mockImplementation(async (_a: string, member: string) => (ids.has(member) ? { memberId: member } : null));
    const second = () => li.sendMessage.mock.calls.filter((c: any[]) => c[3] !== 'And a third step').length;

    /** A pass every half hour (the worker runs every 5 minutes; the waits are hours long). */
    const halfHourly = async (until: () => boolean, most = 400) => {
      for (let i = 0; i < most && !until(); i++) {
        clock += 30 * 60 * 1000;
        await processDueEnrollments();
      }
    };

    it(`${N} people who have not accepted: no LinkedIn call at all (no send, no profile read, no reply check) until they are on the list; passed over after 3 days`, async () => {
      waitingLeads(N);
      li.sendMessage.mockResolvedValue(undefined);
      await processDueEnrollments();
      await halfHourly(() => (Object.values(rows) as any[]).every((r) => r.currentStep !== 1));
      expect(linkedInCalls()).toBe(0);
      for (const r of Object.values(rows) as any[]) {
        expect(r.currentStep).toBeGreaterThanOrEqual(2);
        expect(r.stepNotes[0].note).toBe('LinkedIn message not sent after 3 days of trying: this person is not connected to you yet.');
      }
    });

    it('the waits are spread: 6 hours to 6.5 hours, not all at once', async () => {
      waitingLeads(20);
      await passAll();
      const at = (Object.values(rows) as any[]).map((r) => Date.parse(r.nextSendAt) - clock);
      expect(Math.min(...at)).toBeGreaterThanOrEqual(6 * HOUR);
      expect(Math.max(...at)).toBeLessThanOrEqual(6.5 * HOUR);
      expect(new Set(at).size).toBeGreaterThan(1);
    });

    it('accepted: on the list by the id the request kept (the address changed since): messaged on the next look, with a reply check first', async () => {
      waitingLeads(3, (i) => `https://www.linkedin.com/in/new-name-${i}/`);
      await passAll();
      expect(linkedInCalls()).toBe(0);
      onList(new Set([idOf(0), idOf(1), idOf(2)]));
      li.sendMessage.mockResolvedValue(undefined);
      const start = clock;
      await halfHourly(() => second() === 3);
      expect(clock - start).toBeLessThanOrEqual(6.5 * HOUR); // the next look of each, from the list
      expect(second()).toBe(3);
      expect(li.sendMessage.mock.calls.map((c: any[]) => c[1]).slice(0, 3).sort()).toEqual([idOf(0), idOf(1), idOf(2)]);
      expect(li.getMessagesWithContact).toHaveBeenCalled(); // the reply check, only on the pass that sends
      expect(li.getLinkedInProfile).not.toHaveBeenCalled();
    });

    it('a person never invited (the request was passed over): no LinkedIn call, passed over after 3 days', async () => {
      seq.steps = [invite(), dm()];
      rows.e1 = enrollment({ currentStep: 1 }); // nothing written to them, no LinkedIn id
      li.sendMessage.mockResolvedValue(undefined);
      for (let i = 0; i < 50 && rows.e1.currentStep === 1; i++) await tick();
      expect(linkedInCalls()).toBe(0);
      expect(clock - NOW).toBe(72 * HOUR);
      told('LinkedIn message not sent after 3 days of trying: this person is not connected to you yet.');
    });

    it('the request found the profile is someone else\'s: the message step passes over at once, also when that profile is on the connection list', async () => {
      seq.steps = [invite(), dm()];
      li.getLinkedInProfile.mockImplementation(async () => profile({ first_name: 'Charles', last_name: 'Babbage' }));
      await tick();
      expect(rows.e1.currentStep).toBe(1);
      expect(li.sendInvitation).not.toHaveBeenCalled();
      (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'ACoAAB000000000000000000000000000000009' });
      li.sendMessage.mockResolvedValue(undefined);
      await tick();
      expect(li.sendMessage).not.toHaveBeenCalled();
      told('LinkedIn message not sent: the LinkedIn profile does not appear to belong to this contact.');
    });

    it('LinkedIn refuses the account (429): one call, then nothing at all on that account for anybody for an hour', async () => {
      waitingLeads(8);
      onList(new Set(Array.from({ length: 8 }, (_v, i) => idOf(i))));
      li.sendMessage.mockRejectedValue(refused('errors/too_many_requests', 429));
      await passAll();
      expect(li.sendMessage).toHaveBeenCalledTimes(1);
      const before = linkedInCalls();
      for (let t = 5; t < 60; t += 5) {
        clock = NOW + t * 60 * 1000;
        await processDueEnrollments();
      }
      expect(linkedInCalls()).toBe(before); // not even a reply check
      for (const r of Object.values(rows) as any[]) expect(r.currentStep).toBe(1);
      clock = NOW + HOUR + 1000;
      li.sendMessage.mockResolvedValue(undefined);
      await processDueEnrollments();
      expect(li.sendMessage.mock.calls.length).toBeGreaterThan(1);
    });

    const attempted = (error: any) => Object.assign(error, { sendAttempted: true });

    it('a send that hangs (given up after 30 seconds, once the send was called): counted as sent with a note, keeps its daily slot, never sent again', async () => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: idOf(1) } };
      onList(new Set([idOf(1)]));
      li.sendMessage.mockRejectedValue(attempted(Object.assign(new Error('LinkedIn did not answer within 30 seconds'), { isTimeout: true, structuredError: { code: 'ETIMEDOUT', isTimeout: true } })));
      await tick();
      expect(li.sendMessage).toHaveBeenCalledWith('own-1', idOf(1), false, expect.any(String), { targetChecked: true, sendTimeoutMs: 30_000 });
      expect(rows.e1.currentStep).toBe(2);
      told('LinkedIn message may not have been sent: LinkedIn did not confirm it. It is not sent again, so this person never gets it twice.');
      expect(g.releaseLinkedInDailySlot).not.toHaveBeenCalled();
      expect(db.setEnrollmentLinkedInSender).toHaveBeenCalled(); // the conversation is watched as after a send
      expect(li.sendMessage).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a failure before the send (the send was never called)', () => refused('errors/unexpected_error', 500)],
      ['a network error before the send', () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', structuredError: { code: 'ECONNREFUSED' } })],
      ['a 503 from the send (not taken)', () => attempted(refused('errors/service_unavailable', 503))],
      ['a refused connection from the send', () => attempted(Object.assign(new Error('connect ECONNREFUSED'), { structuredError: { code: 'ECONNREFUSED' } }))],
      ['an unknown host from the send', () => attempted(Object.assign(new Error('getaddrinfo ENOTFOUND'), { structuredError: { code: 'ENOTFOUND' } }))],
    ])('%s: not sent, waits 30 minutes (the account backs off for the hour), the daily slot given back; sent once LinkedIn answers', async (_n, error) => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: idOf(1) } };
      onList(new Set([idOf(1)]));
      li.sendMessage.mockRejectedValueOnce(error());
      await tick();
      expect(rows.e1.currentStep).toBe(1);
      expect(Date.parse(rows.e1.nextSendAt) - clock).toBe(30 * 60 * 1000);
      expect(rows.e1.stepNotes).toBeUndefined();
      expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
      await tick();
      expect(li.sendMessage).toHaveBeenCalledTimes(1); // still backing off
      li.sendMessage.mockResolvedValue(undefined);
      clock = NOW + HOUR + 1000;
      await processDueEnrollments();
      expect(li.sendMessage).toHaveBeenCalledTimes(2);
      expect(rows.e1.currentStep).toBe(2);
    });

    it('an unclear answer once the send was called, with no status (a gateway page): counted as maybe sent, never sent again', async () => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: idOf(1) } };
      onList(new Set([idOf(1)]));
      li.sendMessage.mockRejectedValue(attempted(Object.assign(new Error('<html><body>Bad Gateway</body></html>'), { structuredError: { message: '<html>' } })));
      await tick();
      expect(rows.e1.currentStep).toBe(2);
      told('LinkedIn message may not have been sent: LinkedIn did not confirm it. It is not sent again, so this person never gets it twice.');
      expect(g.releaseLinkedInDailySlot).not.toHaveBeenCalled();
      await tick();
      expect(li.sendMessage.mock.calls.filter((c: any[]) => c[1] === idOf(1) && c[3] !== 'And a third step')).toHaveLength(1);
    });

    it.each([
      ['a 408 before the send', () => refused('errors/request_timeout', 408), 'wait'],
      ['a 408 once the send was called', () => attempted(refused('errors/request_timeout', 408)), 'maybe'],
      ['a failed name lookup from the send', () => attempted(Object.assign(new Error('getaddrinfo EAI_AGAIN'), { structuredError: { code: 'EAI_AGAIN' } })), 'wait'],
      ['a connect timeout from the send', () => attempted(Object.assign(new Error('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' }, structuredError: { message: 'fetch failed' } })), 'wait'],
      ['a connection never made (dual-stack connect: ETIMEDOUT, every attempt failed at connect)', () => attempted(Object.assign(new Error('fetch failed'), {
        // The shape of Node's AggregateError (the type is not in this project's TypeScript lib).
        cause: Object.assign(new Error(''), { name: 'AggregateError', code: 'ETIMEDOUT', errors: [Object.assign(new Error('connect ETIMEDOUT 10.0.0.1:443'), { syscall: 'connect', code: 'ETIMEDOUT' }), Object.assign(new Error('connect ENETUNREACH ::1:443'), { syscall: 'connect', code: 'ENETUNREACH' })] }),
        structuredError: { message: 'fetch failed' },
      })), 'wait'],
      ['a timeout on a made connection (ETIMEDOUT, no failed connect attempts)', () => attempted(Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' }, structuredError: { message: 'fetch failed' } })), 'maybe'],
    ])('%s', async (_n, error, outcome) => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: idOf(1) } };
      onList(new Set([idOf(1)]));
      li.sendMessage.mockRejectedValueOnce(error());
      await tick();
      if (outcome === 'maybe') {
        expect(rows.e1.currentStep).toBe(2);
        told('LinkedIn message may not have been sent: LinkedIn did not confirm it. It is not sent again, so this person never gets it twice.');
      } else {
        expect(rows.e1.currentStep).toBe(1);
        expect(Date.parse(rows.e1.nextSendAt) - clock).toBe(30 * 60 * 1000);
      }
    });

    it('one person whose send keeps failing unclearly makes the account back off once, not every hour: the others go after the first hour', async () => {
      waitingLeads(2);
      onList(new Set([idOf(0), idOf(1)]));
      li.sendMessage.mockImplementation(async (_a: string, id: string) => { if (id === idOf(0)) throw refused('errors/unexpected_error', 500); });
      await passAll(); // e0 fails before the send was called: the account backs off; e1 waits
      expect(rows.e1.currentStep).toBe(1);
      clock = NOW + HOUR + 1000;
      await processDueEnrollments(); // e0 fails again (no new back-off); e1 goes in the same pass
      expect(rows.e0.currentStep).toBe(1);
      expect(rows.e1.currentStep).toBe(2);
    });

    it('a person whose read failed unclearly (the account backed off) and whose send then goes unanswered: the account backs off again, nobody else is sent in that hour', async () => {
      waitingLeads(2);
      rows.e0.linkedInProviderId = undefined;
      seq.exitConditions.onLinkedInReply = false;
      (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'ada-lovelace' });
      onList(new Set([idOf(1)]));
      li.getLinkedInProfile.mockRejectedValueOnce(apiError('Server error', 500)).mockResolvedValue(profile({ provider_id: idOf(0) }));
      let e1SentAt = 0;
      li.sendMessage.mockImplementation(async (_a: string, id: string) => {
        if (id === idOf(1)) e1SentAt = clock;
        if (id === idOf(0)) throw attempted(Object.assign(new Error('LinkedIn did not answer within 30 seconds'), { isTimeout: true, structuredError: { message: 'timed out', isTimeout: true } }));
      });
      await passAll(); // e0's read fails: the account backs off for the hour; e1 waits
      expect(li.sendMessage).not.toHaveBeenCalled();
      clock = NOW + HOUR + 1000;
      await processDueEnrollments(); // e0 is read and sent, unanswered: may have gone out, the account backs off again; e1 waits
      expect(rows.e0.currentStep).toBe(2);
      expect(rows.e1.currentStep).toBe(1);
      await halfHourly(() => rows.e1.currentStep === 2); // e1 goes once that hour is over, not within it
      expect(rows.e1.currentStep).toBe(2);
      expect(e1SentAt).toBeGreaterThanOrEqual(NOW + 2 * HOUR + 1000);
    });

    describe('the one profile read for a person on the list by the address under an id of another form', () => {
      beforeEach(() => {
        waitingLeads(1);
        rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: undefined } };
        seq.exitConditions.onLinkedInReply = false;
        (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'ada-lovelace' });
        li.sendMessage.mockResolvedValue(undefined);
      });
      it('the account is refused (401): waits for the hour, nothing sent', async () => {
        li.getLinkedInProfile.mockRejectedValue(apiError('disconnected', 401));
        await tick();
        expect(rows.e1.currentStep).toBe(1);
        expect(Date.parse(rows.e1.nextSendAt) - clock).toBe(HOUR);
        expect(li.sendMessage).not.toHaveBeenCalled();
      });
      it('the profile is gone (404): passed over at once', async () => {
        li.getLinkedInProfile.mockRejectedValue(apiError('Not found', 404));
        await tick();
        expect(rows.e1.currentStep).toBe(2);
        told('LinkedIn message not sent: LinkedIn does not show this profile. It may have been removed or renamed.');
        expect(li.sendMessage).not.toHaveBeenCalled();
      });
      it('an unclear failure (500): waits 30 minutes, the account backs off, nothing sent', async () => {
        li.getLinkedInProfile.mockRejectedValue(apiError('Server error', 500));
        await tick();
        expect(rows.e1.currentStep).toBe(1);
        expect(Date.parse(rows.e1.nextSendAt) - clock).toBe(30 * 60 * 1000);
        expect(li.sendMessage).not.toHaveBeenCalled();
      });
      it('the pass has used its reads: waits 5 minutes, no read, nothing sent', async () => {
        const reads = await import('../services/dripLinkedInReads');
        reads.startLinkedInPass();
        li.getLinkedInProfile.mockResolvedValue(profile());
        for (let i = 0; i < PROFILE_READS_PER_PASS; i++) await reads.readLinkedInProfile(`https://www.linkedin.com/in/other-${i}/`, 'own-1');
        li.getLinkedInProfile.mockClear();
        const { linkedInIdFromProfile } = await import('../services/dripLinkedInInvite');
        await expect(linkedInIdFromProfile('https://www.linkedin.com/in/person-lead-1/', 'own-1')).rejects.toMatchObject({ retryMs: 5 * 60 * 1000, why: 'more contacts were waiting than your LinkedIn account can check at once' });
        expect(li.getLinkedInProfile).not.toHaveBeenCalled();
      });
    });

    it('an outage (502 from the send for everybody): one person counted as maybe sent, the rest wait for the hour; then they are sent', async () => {
      waitingLeads(10);
      onList(new Set(Array.from({ length: 10 }, (_v, i) => idOf(i))));
      li.sendMessage.mockRejectedValue(attempted(refused('errors/unexpected_error', 502)));
      await passAll();
      expect(li.sendMessage).toHaveBeenCalledTimes(1);
      const maybe = (Object.values(rows) as any[]).filter((r) => r.currentStep === 2);
      expect(maybe).toHaveLength(1);
      expect(maybe[0].stepNotes[0].note).toBe('LinkedIn message may not have been sent: LinkedIn did not confirm it. It is not sent again, so this person never gets it twice.');
      for (let t = 5; t < 60; t += 5) {
        clock = NOW + t * 60 * 1000;
        await processDueEnrollments();
      }
      expect(li.sendMessage).toHaveBeenCalledTimes(1);
      li.sendMessage.mockResolvedValue(undefined);
      clock = NOW + HOUR + 1000;
      await processDueEnrollments();
      expect(second()).toBe(10);
      expect((Object.values(rows) as any[]).every((r) => r.currentStep >= 2)).toBe(true);
    });

    it('waiting on the account\'s hourly pace or daily limit: no reply check and no send at any look, nothing reserved', async () => {
      waitingLeads(3);
      onList(new Set([idOf(0), idOf(1), idOf(2)]));
      g.peekLinkedInWriteRoom.mockReturnValue({ gate: 'write_pacer', reason: 'paced' });
      for (let i = 0; i < 6; i++) await passAll();
      expect(li.getMessagesWithContact).not.toHaveBeenCalled();
      expect(li.sendMessage).not.toHaveBeenCalled();
      expect(g.paceLinkedInWrite).not.toHaveBeenCalled();
      expect((Object.values(rows) as any[]).every((r) => r.currentStep === 1)).toBe(true);
      g.peekLinkedInWriteRoom.mockReturnValue(null);
      li.sendMessage.mockResolvedValue(undefined);
      await halfHourly(() => second() === 3);
      expect(li.getMessagesWithContact).toHaveBeenCalled();
    });

    it('ENG-3401: a message held on this pass is not checked for a reply stop (a failed check would pull the hold back to 30 minutes and count toward the 72-hour stop); the pass that may send checks it first', async () => {
      const outreachStop = require('../services/outreachStop');
      const notCheckable = Object.assign(new Error('too many rows share this profile'), { name: 'ProfileNotCheckable' });
      const stop = jest.spyOn(outreachStop, 'isEnrollmentStopped').mockRejectedValue(notCheckable);
      try {
        waitingLeads(1);
        onList(new Set([idOf(0)]));
        g.peekLinkedInWriteRoom.mockReturnValue({ gate: 'write_pacer', reason: 'paced' });
        for (let i = 0; i < 4; i++) await passAll();
        expect(stop).not.toHaveBeenCalled();
        expect(db.snoozeEnrollment.mock.calls.filter((c: any[]) => c[4] === 'profile' || c[2] === 'keep')).toEqual([]); // no profile streak, no 'keep'
        expect(db.exitEnrollment).not.toHaveBeenCalled();
        // The room is back: this pass may send, so the stop is read first, and a person who replied gets nothing.
        g.peekLinkedInWriteRoom.mockReturnValue(null);
        li.sendMessage.mockResolvedValue(undefined);
        stop.mockResolvedValue(true);
        await passAll();
        expect(stop).toHaveBeenCalled();
        expect(db.exitEnrollment).toHaveBeenCalledWith(expect.any(String), 'replied', undefined, undefined, expect.objectContaining({ cause: 'reply_rule' })); // B1-S: with the rule's cause
        expect(li.sendMessage).not.toHaveBeenCalled();
      } finally {
        stop.mockRestore();
      }
    });

    it('waiting on the daily limit, with the window\'s real renewal known: due then, spread over the half hour after it', async () => {
      waitingLeads(20);
      onList(new Set(Array.from({ length: 20 }, (_v, i) => idOf(i))));
      g.peekLinkedInWriteRoom.mockReturnValue({ gate: 'daily_volume', reason: 'used up', retryAfterMs: 3 * HOUR });
      const real = new Date().getTime(); // the worker's snooze reads the real clock (only Date.now is mocked here)
      await passAll();
      const at = (Object.values(rows) as any[]).map((r) => Date.parse(r.nextSendAt) - real);
      expect(Math.min(...at)).toBeGreaterThanOrEqual(3 * HOUR - 5000);
      expect(Math.max(...at)).toBeLessThan(3.5 * HOUR + 5000);
      expect(new Set(at).size).toBeGreaterThan(1);
    });

    it('the hourly pace\'s short gap between two writes is not a refusal (the real pacer, the gap on): 20 accepted people all go in one pass, paced', async () => {
      const env = { gap: process.env.LINKEDIN_WRITE_MIN_GAP_MS, hour: process.env.LINKEDIN_WRITE_MAX_PER_HOUR };
      process.env.LINKEDIN_WRITE_MIN_GAP_MS = '5000';
      process.env.LINKEDIN_WRITE_MAX_PER_HOUR = '120';
      __resetWritePacerForTests();
      try {
        const real = jest.requireActual('../services/agentMode/linkedInDailyVolumeGate');
        g.peekLinkedInWriteRoom.mockImplementation(real.peekLinkedInWriteRoom);
        // The send's own pacing, through the real pacer, with its waits taken on the test clock.
        g.paceLinkedInWrite.mockImplementation(async (_a: string, _acc: any, id: string) => {
          const slot = await reserveWriteSlot(id, { now: () => clock, sleep: async (ms: number) => { clock += ms; }, random: () => 0 });
          return slot.allowed ? { refusal: null, reservedWindowStartedAt: 1 } : { refusal: { gate: 'write_pacer', error: slot.reason } };
        });
        waitingLeads(20);
        onList(new Set(Array.from({ length: 20 }, (_v, i) => idOf(i))));
        li.sendMessage.mockResolvedValue(undefined);
        await passAll();
        expect(second()).toBe(20);
        expect((Object.values(rows) as any[]).every((r) => r.currentStep >= 2)).toBe(true);
      } finally {
        process.env.LINKEDIN_WRITE_MIN_GAP_MS = env.gap;
        process.env.LINKEDIN_WRITE_MAX_PER_HOUR = env.hour;
        if (env.gap === undefined) delete process.env.LINKEDIN_WRITE_MIN_GAP_MS;
        if (env.hour === undefined) delete process.env.LINKEDIN_WRITE_MAX_PER_HOUR;
        __resetWritePacerForTests();
      }
    });

    it('the room check cannot read the account (a table error): it does not hold the step; the reply check runs and the step decides', async () => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: idOf(1) } };
      onList(new Set([idOf(1)]));
      li.sendMessage.mockResolvedValue(undefined);
      let calls = 0;
      g.resolveLinkedInAccountForWrite.mockImplementation(async () => { calls += 1; if (calls === 2) throw new Error('table unavailable'); return { ownerUserId: 'user-1' }; });
      await tick();
      expect(li.getMessagesWithContact).toHaveBeenCalled();
      expect(li.sendMessage).toHaveBeenCalledTimes(1);
      expect(rows.e1.currentStep).toBe(2);
    });

    it('at the account\'s hourly ceiling (the real pacer): deferred with no reply check', async () => {
      const env = { hour: process.env.LINKEDIN_WRITE_MAX_PER_HOUR };
      process.env.LINKEDIN_WRITE_MAX_PER_HOUR = '2';
      __resetWritePacerForTests();
      try {
        await reserveWriteSlot('own-1', { now: () => clock, sleep: async () => {}, random: () => 0 });
        await reserveWriteSlot('own-1', { now: () => clock, sleep: async () => {}, random: () => 0 });
        g.peekLinkedInWriteRoom.mockImplementation(jest.requireActual('../services/agentMode/linkedInDailyVolumeGate').peekLinkedInWriteRoom);
        waitingLeads(3);
        onList(new Set([idOf(0), idOf(1), idOf(2)]));
        await passAll();
        expect(li.getMessagesWithContact).not.toHaveBeenCalled();
        expect(li.sendMessage).not.toHaveBeenCalled();
      } finally {
        process.env.LINKEDIN_WRITE_MAX_PER_HOUR = env.hour;
        if (env.hour === undefined) delete process.env.LINKEDIN_WRITE_MAX_PER_HOUR;
        __resetWritePacerForTests();
      }
    });

    it('waiting on the daily limit: the leads come due spread over the half hour after midnight UTC', async () => {
      waitingLeads(20);
      onList(new Set(Array.from({ length: 20 }, (_v, i) => idOf(i))));
      g.peekLinkedInWriteRoom.mockReturnValue({ gate: 'daily_volume', reason: 'used up' });
      await passAll();
      const today = new Date(); // the worker's snooze reads the real clock (only Date.now is mocked here)
      const midnight = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + 1);
      const at = (Object.values(rows) as any[]).map((r) => Date.parse(r.nextSendAt) - midnight);
      expect(Math.min(...at)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...at)).toBeLessThan(30 * 60 * 1000);
      expect(new Set(at).size).toBeGreaterThan(1);
    });

    it('two servers, one with a copy read before the other sent the step: the message goes once', async () => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-0' } };
      onList(new Set([idOf(0)]));
      li.sendMessage.mockResolvedValue(undefined);
      const stale = { ...rows.e1 };
      await tick(); // server A sends and moves on (its claim let go)
      expect(second()).toBe(1);
      rows.e1.nextSendAt = new Date(clock - 1000).toISOString(); // the next step is due too: only the step number tells the copies apart
      delete rows.e1.claimedAt;
      (db.getAllDueEnrollments as jest.Mock).mockResolvedValueOnce([stale]); // server B, with its old copy
      await processDueEnrollments();
      expect(second()).toBe(1);
    });

    describe('what a refused message means', () => {
      beforeEach(() => {
        waitingLeads(1);
        rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1' } };
        rows.e1.linkedInProviderId = idOf(1);
        onList(new Set([idOf(1)]));
      });
      it.each([
        ['the profile is gone (404)', refused('errors/resource_not_found', 404), 'LinkedIn message not sent: LinkedIn does not show this profile. It may have been removed or renamed.'],
        ['an invalid id', refused('errors/invalid_recipient', 422), 'LinkedIn message not sent: LinkedIn does not show this profile. It may have been removed or renamed.'],
        ['blocked', refused('errors/blocked_recipient', 422), 'LinkedIn message not sent: LinkedIn says this person is blocked, so they cannot get messages from your account.'],
        ['blocked, answered with a 403', refused('errors/blocked_recipient', 403), 'LinkedIn message not sent: LinkedIn says this person is blocked, so they cannot get messages from your account.'],
        ['unreachable', refused('errors/user_unreachable', 422), 'LinkedIn message not sent: LinkedIn says this person cannot be reached.'],
        ['cannot be messaged', refused('errors/cant_send_message', 422), 'LinkedIn message not sent: LinkedIn does not let your account send this person a message.'],
        ['invalid parameters', refused('errors/invalid_parameters', 400), 'LinkedIn message not sent: LinkedIn refused the message for this person (invalid_parameters).'],
        ['any other refusal about this person', refused('errors/unprocessable_entity', 422), 'LinkedIn message not sent: LinkedIn refused the message for this person (unprocessable_entity).'],
      ])('%s: passed over at once, told, never tried again', async (_n, error, note) => {
        li.sendMessage.mockRejectedValue(error);
        await tick();
        expect(rows.e1.currentStep).toBe(2);
        told(note);
        expect(li.sendMessage).toHaveBeenCalledTimes(1);
        expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['no credits', refused('errors/insufficient_credits', 422)],
        ['a payment problem', refused('errors/payment_error', 422)],
        ['the account is not valid', refused('errors/invalid_account', 422)],
        ['restricted', refused('errors/account_restricted', 403)],
      ])('%s: the account backs off for an hour', async (_n, error) => {
        li.sendMessage.mockRejectedValue(error);
        await tick();
        expect(rows.e1.currentStep).toBe(1);
        expect(Date.parse(rows.e1.nextSendAt) - clock).toBe(HOUR);
      });

      it.each([
        ['too many characters', 'errors/too_many_characters', 400],
        ['too large', 'errors/content_too_large', 400],
        ['not a valid message', 'errors/invalid_message', 422],
      ])('the message as written (%s): held with no LinkedIn call, told once, passed over after 3 days; the steps after it go on', async (_n, code, status) => {
        seq.steps = [invite(), dm(), { stepId: 'e', stepNumber: 3, name: 'Email', channel: 'email', delayDays: 0, subject: 'Hi', bodyHtml: '<p>Hello</p>' }];
        li.sendMessage.mockRejectedValueOnce(refused(code, status));
        await tick();
        expect(rows.e1.currentStep).toBe(1);
        expect(rows.e1.stepNotes.at(-1)).toMatchObject({ hold: true, note: `LinkedIn message on hold: LinkedIn refused the message as written for this contact (${code.replace('errors/', '')}). It is sent once the step is edited, or passed over after 3 days.` });
        const calls = linkedInCalls();
        for (let i = 0; i < 200 && rows.e1.currentStep === 1; i++) await tick();
        expect(linkedInCalls()).toBe(calls);
        expect(clock - NOW).toBe(72 * HOUR);
        expect(rows.e1.stepNotes.filter((n: any) => n.stepNumber === 2)).toHaveLength(2);
        expect(rows.e1.stepNotes.at(-1).note).toBe(`LinkedIn message not sent after 3 days of trying: LinkedIn refused the message as written (${code.replace('errors/', '')}).`);
        expect(rows.e1).toMatchObject({ currentStep: 2, status: 'active' });
      });

      it('the message as written, then the step is edited: sent on the next look', async () => {
        li.sendMessage.mockRejectedValueOnce(refused('errors/too_many_characters', 400));
        await tick();
        expect(li.sendMessage).toHaveBeenCalledTimes(1);
        await tick();
        expect(li.sendMessage).toHaveBeenCalledTimes(1);
        seq.steps = [invite(), dm({ messageText: 'Thanks, {{firstName}}' }), dm({ stepNumber: 3 })];
        li.sendMessage.mockResolvedValue(undefined);
        await tick();
        expect(li.sendMessage).toHaveBeenCalledTimes(2);
        expect(rows.e1.currentStep).toBe(2);
      });

      it('not connected yet (LinkedIn\'s no_connection_with_recipient, the list was wrong): waits about 6 hours', async () => {
        li.sendMessage.mockRejectedValue(new Error('Cannot send message: target is not a 1st-degree connection. Use the send-invite action first to connect.'));
        await tick();
        expect(rows.e1.currentStep).toBe(1);
        expect(Date.parse(rows.e1.nextSendAt) - clock).toBeGreaterThanOrEqual(6 * HOUR);
        expect(Date.parse(rows.e1.nextSendAt) - clock).toBeLessThanOrEqual(6.5 * HOUR);
      });
    });

    it('on the list by the address (their id in the form a conversation shows), no id kept: sent with no profile read', async () => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: undefined } };
      seq.exitConditions.onLinkedInReply = false;
      (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'ACoAAB000000000000000000000000000000001' });
      li.sendMessage.mockResolvedValue(undefined);
      await tick();
      expect(li.sendMessage).toHaveBeenCalledWith('own-1', 'ACoAAB000000000000000000000000000000001', false, expect.any(String), { targetChecked: true, sendTimeoutMs: 30_000 });
      expect(li.getLinkedInProfile).not.toHaveBeenCalled();
      expect(rows.e1.currentStep).toBe(2);
    });

    it('on the list by the address under an id of another form: one profile read, counted in the pass, then sent to the id it gives', async () => {
      waitingLeads(1);
      rows = { e1: { ...rows.e0, enrollmentId: 'e1', leadId: 'lead-1', linkedInProviderId: undefined } };
      seq.exitConditions.onLinkedInReply = false;
      (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'ada-lovelace' });
      li.getLinkedInProfile.mockResolvedValue(profile({ provider_id: 'ACoAAB000000000000000000000000000000007', network_distance: 'FIRST_DEGREE' }));
      li.sendMessage.mockResolvedValue(undefined);
      await tick();
      expect(li.getLinkedInProfile).toHaveBeenCalledTimes(1);
      expect(li.sendMessage).toHaveBeenCalledWith('own-1', 'ACoAAB000000000000000000000000000000007', false, expect.any(String), { targetChecked: true, sendTimeoutMs: 30_000 });
      expect(rows.e1.currentStep).toBe(2);
    });

    it('a wait keeps the sequence\'s paused total', async () => {
      seq.steps = [invite(), dm()];
      seq.pausedMs = 5 * HOUR;
      rows.e1 = enrollment({ currentStep: 1, lastLinkedInSentAt: '2026-12-19T00:00:00Z', linkedInAccountId: 'own-1', linkedInProviderId: 'prov-ada', linkedInSenderMemberId: 'member-of-own-1' });
      await tick();
      expect(db.waitForLinkedIn).toHaveBeenCalledWith('e1', expect.any(String), expect.any(String), 1, 5 * HOUR, 'this person is not connected to you yet', { step: 1, claimedAt: expect.any(String) });
    });
  });

  describe('a claim that could not be removed after LinkedIn refused the request', () => {
    beforeEach(() => {
      li.sendInvitation.mockRejectedValueOnce(apiError('Too many requests', 429)); // the account: nothing was sent, the step waits an hour
      db.releaseLinkedInInviteClaim.mockRejectedValue(new Error('the table is busy'));
    });

    it('is marked void: the next attempt sends, and only that real request is recorded', async () => {
      await tick();
      waiting();
      expect(Object.values(claims).length).toBeGreaterThan(0);
      expect(Object.values(claims).every((c: any) => c.voided === true)).toBe(true);
      expect(mirrorLinkedInInviteToCrm).not.toHaveBeenCalled();
      await tick(NOW + HOUR + 1000);
      expect(li.sendInvitation).toHaveBeenCalledTimes(2);
      expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledTimes(1);
      expect(rows.e1.currentStep).toBe(1);
      expect(rows.e1.stepNotes).toBeUndefined();
    });

    it('cannot be marked void either: the step waits, nothing is recorded as sent', async () => {
      db.voidLinkedInInviteClaim.mockRejectedValue(new Error('the table is busy'));
      await tick();
      await tick(NOW + HOUR + 1000);
      expect(li.sendInvitation).toHaveBeenCalledTimes(1);
      expect(mirrorLinkedInInviteToCrm).not.toHaveBeenCalled();
      expect(upsertSentInvitation).not.toHaveBeenCalled();
      expect(rows.e1.lastLinkedInSentAt).toBeUndefined();
      waiting();
      // The table works again: the claim goes, and the request is sent.
      db.releaseLinkedInInviteClaim.mockImplementation(async (key: string, token: string) => { if (claims[key]?.token === token) delete claims[key]; });
      await tick();
      await tick();
      expect(li.sendInvitation).toHaveBeenCalledTimes(2);
      expect(mirrorLinkedInInviteToCrm).toHaveBeenCalledTimes(1);
    });
  });

  it('time paused is not counted in the 3 days, also a pause shorter than a day', async () => {
    g.resolveLinkedInAccountForWrite.mockResolvedValue({ ownerUserId: 'user-1', configuredDailyInviteCap: 10, connectedAt: null });
    g.paceLinkedInWrite.mockResolvedValue({ refusal: { gate: 'write_pacer', error: 'busy' } });
    await tick();
    waiting();
    const since = Date.parse(rows.e1.linkedInWaitSince);
    expect(rows.e1.linkedInWaitPausedMs).toBe(0);
    seq.pausedMs = 6 * HOUR; // paused for 6 hours, then resumed; the step is looked at again after that
    await tick(NOW + 7 * HOUR);
    expect(Date.parse(rows.e1.linkedInWaitSince)).toBe(since + 6 * HOUR);
    expect(rows.e1.linkedInWaitPausedMs).toBe(6 * HOUR);
    await tick();
    expect(Date.parse(rows.e1.linkedInWaitSince)).toBe(since + 6 * HOUR); // counted once
  });

  it('they sent the owner a connection request: nothing is sent, the owner is told to accept it; accepted, they are connected', async () => {
    li.getLinkedInProfile.mockResolvedValue(profile({ invitation: { type: 'RECEIVED' } }));
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    waiting();
    expect(Date.parse(rows.e1.nextSendAt) - clock).toBe(6 * HOUR);
    told('Connection request on hold: this person has already sent you a connection request; accept it in LinkedIn. The sequence goes on once you do, or after 3 days.');
    (getConnectionByProfileUrlAndAccount as jest.Mock).mockResolvedValue({ memberId: 'prov-ada' });
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(rows.e1.currentStep).toBe(1);
    // The note told while it waited, then the step's own final note.
    expect(rows.e1.stepNotes.map((n: any) => [n.note, !!n.hold])).toEqual([
      ['Connection request on hold: this person has already sent you a connection request; accept it in LinkedIn. The sequence goes on once you do, or after 3 days.', true],
      ['Connection request not sent: you are already connected to this person.', false],
    ]);
  });
});

describe('ENG-3261 with ENG-3401: the reply rule is read again just before the request goes out', () => {
  const CHANGED = /changed while the request was being prepared/;
  let stop: jest.SpyInstance;
  let repliedNow: boolean;
  beforeEach(() => {
    repliedNow = false;
    stop = jest.spyOn(require('../services/outreachStop'), 'isEnrollmentStopped').mockImplementation(async () => repliedNow);
  });
  afterEach(() => stop.mockRestore());

  it('a reply recorded after the pass read the rule, while the request was being prepared: no request, no request claim, the slot given back; the next pass exits as replied', async () => {
    g.paceLinkedInWrite.mockImplementation(async () => { repliedNow = true; return { refusal: null, reservedWindowStartedAt: 1 }; }); // the reply lands here
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(db.claimLinkedInInvite).not.toHaveBeenCalled();
    expect(claims).toEqual({});
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    waiting();
    expect(rows.e1.linkedInWaitReason).toMatch(CHANGED);
    expect(rows.e1.lastLinkedInSentAt).toBeUndefined();
    await tick();
    expect(rows.e1.status).toBe('exited:replied');
    expect(li.sendInvitation).not.toHaveBeenCalled();
  });

  it('read again on the lead as it is now, by everyone on its profile (a LinkedIn step), after the pass\'s own read', async () => {
    const before = lead;
    g.paceLinkedInWrite.mockImplementation(async () => { lead = { ...lead, email: 'ada@new-address.io' }; return { refusal: null, reservedWindowStartedAt: 1 }; });
    await tick();
    expect(stop.mock.calls[0][1]).toBe(before);
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(2); // the pass's read, then the last check before the request
    const [enr, readLead, scope] = stop.mock.calls[1];
    expect(enr).toMatchObject({ enrollmentId: 'e1' });
    expect(readLead).toBe(lead);
    expect(scope).toEqual({ linkedin: true });
    expect(stop.mock.invocationCallOrder[1]).toBeLessThan(li.sendInvitation.mock.invocationCallOrder[0]);
  });

  it('the rule cannot be read at the last check: not sent, nothing claimed, the slot given back; sent on a later pass that reads it', async () => {
    let calls = 0;
    stop.mockImplementation(async () => { calls++; if (calls === 2) throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' }); return false; });
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(claims).toEqual({});
    expect(g.releaseLinkedInDailySlot).toHaveBeenCalledTimes(1);
    waiting();
    expect(rows.e1.linkedInWaitReason).toMatch(CHANGED);
    await tick();
    expect(li.sendInvitation).toHaveBeenCalledTimes(1);
    expect(rows.e1.currentStep).toBe(1);
  });

  it('a lead\'s profile that cannot be checked at all, found only at the last check: not sent, the step waits', async () => {
    let calls = 0;
    stop.mockImplementation(async () => { calls++; if (calls === 2) throw Object.assign(new Error('too many rows share this profile'), { name: 'ProfileNotCheckable' }); return false; });
    await tick();
    expect(li.sendInvitation).not.toHaveBeenCalled();
    expect(claims).toEqual({});
    waiting();
  });
});
