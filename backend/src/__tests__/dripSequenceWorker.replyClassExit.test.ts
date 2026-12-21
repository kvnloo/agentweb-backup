/**
 * ENG-3401 AR, Opslane run 3279: the drip worker's exit pass, run for real, over email.received rows in the exact shape production writes
 * (emailEventsDb.addEmailEvent, then emailEventsDb.setReplyClass adding replyClass / replySignals / classifierVersion).
 *
 * P1 (reported: an automatic reply and a read receipt took their leads out, one with exitReason 'manual'): with the rows production writes, only the
 * person's reply exits. The two ways the reported outcome arises are shown below: a row whose class was never stored (the classification could not read
 * the email, so the reply counts, by design) exits as 'engagement', and an enrollment whose CRM lead does not exist exits as 'manual' (as on main).
 * P2: a delivery report stored as replyClass 'bounce' for the lead's own address ends the enrollment as bounced when it is a dead-address or unreadable
 * report about this lead; a temporary or policy report, or one about another recipient, does not.
 */

import { processDueEnrollments } from '../services/dripSequenceWorker';
import { dripSequenceDb } from '../services/dripSequenceDb';
import { crmDb, userDb } from '../services/db';
import { emailEventsDb } from '../services/emailEventsDb';
import { settingsService } from '../services/settingsService';

// ENG-3401: the account-level outreach pause is off here (it is tested in services/__tests__/outreachPause*.test.ts).
jest.mock('../services/outreachPause', () => ({ ...jest.requireActual('../services/outreachPause'), assertOutreachNotPaused: jest.fn(async () => undefined), outreachPauseRefusal: jest.fn(async () => null) }));
jest.mock('../services/dripSequenceDb', () => ({
  dripSequenceDb: {
    getAllDueEnrollments: jest.fn(),
    getSequence: jest.fn(),
    exitEnrollment: jest.fn(),
    completeEnrollment: jest.fn(),
    advanceEnrollment: jest.fn(),
    claimEnrollment: jest.fn(),
    releaseEnrollmentClaim: jest.fn(),
    snoozeEnrollment: jest.fn(),
  },
}));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/db', () => ({
  crmDb: { getLeadById: jest.fn(), findAllLeadsByEmail: async () => [] },
  userDb: { getUserById: jest.fn() },
}));
jest.mock('../services/emailEventsDb', () => ({
  emailEventsDb: { getEventsByEmailDomainAndLeadEmail: jest.fn() },
}));
jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn() } }));
jest.mock('../services/linkedInOutreachService', () => ({ linkedInOutreachService: {} }));
jest.mock('../utils/emailVariables', () => ({
  substituteVariables: jest.fn((s: string) => s),
  injectUnsubscribeUrl: jest.fn((s: string) => s),
  rewriteS3ImageUrls: jest.fn((s: string) => s),
  normalizeYoutubeUrls: jest.fn((s: string) => s),
  unsupportedVariablesInStep: jest.requireActual('../utils/emailVariables').unsupportedVariablesInStep,
}));

const USER_ID = 'user-1';
const DOMAIN = 'mail.ourco.com';
const ENROLLED_AT = '2026-12-20T11:43:33.877Z';
const REPLIED_AT = '2026-12-20T13:42:33.909Z';

const LEADS: Record<string, string> = { 'lead-auto': 'auto@acme.com', 'lead-receipt': 'receipt@acme.com', 'lead-human': 'human@acme.com', 'lead-a': 'lead-a@acme.com' };
const enrollmentFor = (leadId: string) => ({
  enrollmentId: `enr-${leadId}`, sequenceId: 'seq-1', userId: USER_ID, listId: 'list-1', leadId, leadEmail: LEADS[leadId],
  currentStep: 0, status: 'active', enrolledAt: ENROLLED_AT, lastEmailSentAt: '2026-12-20T11:44:00.000Z',
});

/** The row production writes for an inbound email: addEmailEvent's item, then setReplyClass's three attributes (omitted when no class was stored). */
const receivedRow = (from: string, verdict?: { cls: string; signals: string[] }, extra: Record<string, unknown> = {}) => ({
  eventId: `ev-${from}`,
  emailId: `em-${from}`,
  emailDomain: DOMAIN,
  eventType: 'email.received',
  createdAt: REPLIED_AT,
  data: { email_id: `em-${from}`, from: `Someone <${from}>`, to: [`me@${DOMAIN}`], subject: 'Re: Step 1', created_at: REPLIED_AT },
  processedAt: REPLIED_AT,
  leadEmail: from,
  ...(verdict ? { replyClass: verdict.cls, replySignals: verdict.signals, classifierVersion: 'v2-2026-12' } : {}),
  ...extra,
});

let rows: any[] = [];
let missingLeads = new Set<string>();

beforeEach(() => {
  jest.clearAllMocks();
  rows = [];
  missingLeads = new Set();
  (dripSequenceDb.getSequence as jest.Mock).mockResolvedValue({
    sequenceId: 'seq-1', status: 'active', allowUnvalidated: true, exitConditions: { onEmailEngagement: ['replied'], onUnsubscribe: false },
    steps: [{ stepNumber: 1, channel: 'email', subject: 'Step 1', bodyHtml: '<p>hi</p>' }, { stepNumber: 2, channel: 'email', subject: 'Step 2', bodyHtml: '<p>hi</p>' }],
  });
  (dripSequenceDb.claimEnrollment as jest.Mock).mockResolvedValue(true);
  (dripSequenceDb.exitEnrollment as jest.Mock).mockResolvedValue(undefined);
  (dripSequenceDb.advanceEnrollment as jest.Mock).mockResolvedValue(undefined);
  (dripSequenceDb.completeEnrollment as jest.Mock).mockResolvedValue(undefined);
  (dripSequenceDb.releaseEnrollmentClaim as jest.Mock).mockResolvedValue(undefined);
  (dripSequenceDb.snoozeEnrollment as jest.Mock).mockResolvedValue(undefined);
  (crmDb.getLeadById as jest.Mock).mockImplementation(async (_listId: string, leadId: string) => (missingLeads.has(leadId) ? null : { leadId, email: LEADS[leadId] }));
  (userDb.getUserById as jest.Mock).mockResolvedValue({ userId: USER_ID, emailDomain: DOMAIN });
  (settingsService.getSetting as jest.Mock).mockResolvedValue(null); // no sender: a due step that is not exited stays active
  (emailEventsDb.getEventsByEmailDomainAndLeadEmail as jest.Mock).mockImplementation(async (domain: string, leadEmail: string) =>
    rows.filter((r) => r.emailDomain === domain && r.leadEmail === leadEmail.toLowerCase()));
});

const exits = () => Object.fromEntries((dripSequenceDb.exitEnrollment as jest.Mock).mock.calls.map((c) => [c[0], c[1]]));

describe('P1: an automatic reply and a read receipt keep their leads in the sequence (rows as production writes them)', () => {
  const three = () => {
    (dripSequenceDb.getAllDueEnrollments as jest.Mock).mockResolvedValue(['lead-auto', 'lead-receipt', 'lead-human'].map(enrollmentFor));
    rows.push(
      receivedRow('auto@acme.com', { cls: 'auto_reply', signals: ['auto_submitted'] }),
      receivedRow('receipt@acme.com', { cls: 'receipt', signals: ['receipt_subject', 'empty_body'] }),
      receivedRow('human@acme.com', { cls: 'human', signals: ['human_body'] }),
    );
  };

  it('only the person\'s reply exits, as engagement', async () => {
    three();
    await processDueEnrollments();
    expect(exits()).toEqual({ 'enr-lead-human': 'engagement' });
  });

  it('the same over three passes (the 5-minute pass repeats): still only the person\'s reply', async () => {
    three();
    await processDueEnrollments();
    await processDueEnrollments();
    await processDueEnrollments();
    expect(new Set((dripSequenceDb.exitEnrollment as jest.Mock).mock.calls.map((c) => `${c[0]}:${c[1]}`))).toEqual(new Set(['enr-lead-human:engagement']));
  });

  it('how the reported outcome arises (1): rows whose class was never stored (the email could not be read) count as replies, by design', async () => {
    (dripSequenceDb.getAllDueEnrollments as jest.Mock).mockResolvedValue(['lead-auto', 'lead-receipt', 'lead-human'].map(enrollmentFor));
    rows.push(receivedRow('auto@acme.com'), receivedRow('receipt@acme.com'), receivedRow('human@acme.com', { cls: 'human', signals: ['human_body'] }));
    await processDueEnrollments();
    expect(exits()).toEqual({ 'enr-lead-auto': 'engagement', 'enr-lead-receipt': 'engagement', 'enr-lead-human': 'engagement' });
  });

  it('how the reported outcome arises (2): an enrollment whose CRM lead does not exist exits as manual after the exit check (unchanged from main)', async () => {
    three();
    missingLeads = new Set(['lead-auto', 'lead-receipt']);
    await processDueEnrollments();
    expect(exits()).toEqual({ 'enr-lead-auto': 'manual', 'enr-lead-receipt': 'manual', 'enr-lead-human': 'engagement' });
  });
});

describe('P2: a delivery report stored as a bounce for the lead\'s own address', () => {
  const onlyLeadA = (verdict: { cls: string; signals: string[] }, extra: Record<string, unknown> = {}) => {
    (dripSequenceDb.getAllDueEnrollments as jest.Mock).mockResolvedValue([enrollmentFor('lead-a')]);
    rows.push(receivedRow('lead-a@acme.com', verdict, extra));
  };
  const BOUNCE = { cls: 'bounce', signals: ['content_type_delivery_status', 'daemon_sender'] };

  it('Opslane\'s row (class bounce, no detail): the enrollment ends as bounced, not left active', async () => {
    onlyLeadA(BOUNCE);
    await processDueEnrollments();
    expect(exits()).toEqual({ 'enr-lead-a': 'bounced' });
  });

  it.each([
    ['a dead address (5.1.1) about this lead', { kind: 'hard', recipients: ['lead-a@acme.com'] }, 'bounced'],
    ['an unreadable report about this lead', { kind: 'unknown', recipients: ['lead-a@acme.com'] }, 'bounced'],
    ['a dead-address report that names no recipient', { kind: 'hard', recipients: [] }, 'bounced'],
    ['a report whose recipient is the lead in another case', { kind: 'hard', recipients: ['LEAD-A@ACME.COM'] }, 'bounced'],
  ])('%s ends the enrollment as bounced', async (_n, replyBounce, reason) => {
    onlyLeadA(BOUNCE, { replyBounce });
    await processDueEnrollments();
    expect(exits()).toEqual({ 'enr-lead-a': reason });
  });

  it.each([
    ['a temporary failure (4.2.2, mailbox full)', { kind: 'soft', recipients: ['lead-a@acme.com'] }],
    ['a policy refusal (5.7.1): the address may be good', { kind: 'policy', recipients: ['lead-a@acme.com'] }],
    ['a dead-address report about ANOTHER recipient', { kind: 'hard', recipients: ['someone-else@acme.com'] }],
  ])('%s does not end it (nothing more is read into it; the step goes on)', async (_n, replyBounce) => {
    onlyLeadA(BOUNCE, { replyBounce });
    await processDueEnrollments();
    expect(exits()).toEqual({});
  });

  it('a bounce ends the enrollment even when the sequence does not stop on replies (a dead address always stops it)', async () => {
    (dripSequenceDb.getSequence as jest.Mock).mockResolvedValue({
      sequenceId: 'seq-1', status: 'active', allowUnvalidated: true, exitConditions: { onEmailEngagement: ['opened'], onUnsubscribe: false },
      steps: [{ stepNumber: 1, channel: 'email', subject: 'Step 1', bodyHtml: '<p>hi</p>' }],
    });
    onlyLeadA(BOUNCE, { replyBounce: { kind: 'hard', recipients: ['lead-a@acme.com'] } });
    await processDueEnrollments();
    expect(exits()).toEqual({ 'enr-lead-a': 'bounced' });
  });

  it('control: the same row classed human exits as engagement', async () => {
    onlyLeadA({ cls: 'human', signals: ['human_body'] });
    await processDueEnrollments();
    expect(exits()).toEqual({ 'enr-lead-a': 'engagement' });
  });

  it('an automatic reply and a receipt still do not end it', async () => {
    (dripSequenceDb.getAllDueEnrollments as jest.Mock).mockResolvedValue([enrollmentFor('lead-a')]);
    rows.push(receivedRow('lead-a@acme.com', { cls: 'auto_reply', signals: ['auto_submitted'] }), { ...receivedRow('lead-a@acme.com', { cls: 'receipt', signals: ['mdn'] }), eventId: 'ev-2' });
    await processDueEnrollments();
    expect(exits()).toEqual({});
  });
});
