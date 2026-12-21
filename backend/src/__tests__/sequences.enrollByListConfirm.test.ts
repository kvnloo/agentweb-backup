/**
 * Tests for the by-list enroll endpoint's missing-variable warning gating.
 *
 * The endpoint checks the sequence's template variables (email subject/body +
 * LinkedIn messageText) against the list's leads. If any supported variable is
 * missing for a lead and `confirm` is not set, it returns needsConfirmation
 * WITHOUT enrolling. An unsupported token ({{phone}}) is no longer a warning that
 * `confirm` can override: since ENG-3401 it is refused with 422 (see
 * sequences.unsupportedVariables.test.ts), so the fixture here holds supported
 * variables only.
 */

import request from 'supertest';
import express from 'express';
import sequenceRoutes from '../routes/sequences';

jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = { userId: 'user-123', email: 'test@acme.io' };
    next();
  },
}));

jest.mock('../services/db', () => ({
  crmDb: {
    getLeadListById: jest.fn().mockResolvedValue({ listId: 'list-1', userId: 'user-123' }),
    canOrgMemberAccessList: jest.fn().mockResolvedValue(true),
    getLeadById: jest.fn(),
    getAllLeadsByListId: jest.fn().mockResolvedValue([]),
    getLeadsByStatus: jest.fn().mockResolvedValue([]),
  },
  userDb: {
    getUserById: jest.fn().mockResolvedValue({ userId: 'user-123', email: 'test@acme.io' }),
  },
}));

jest.mock('../services/dripSequenceDb', () => {
  class SequenceNotFoundError extends Error {}
  class SequenceAuthError extends Error {}
  return {
    dripSequenceDb: {
      getSequence: jest.fn(),
      bulkEnroll: jest.fn().mockResolvedValue({ enrolled: 0, skipped: 0 }),
      updateSequence: jest.fn().mockResolvedValue({}),
    },
    SequenceNotFoundError,
    SequenceAuthError,
  };
});

const { dripSequenceDb } = require('../services/dripSequenceDb');
const { crmDb } = require('../services/db');

const app = express();
app.use(express.json());
app.use('/', sequenceRoutes);

function seqWith(steps: any[]) {
  return {
    sequenceId: 'seq_1',
    userId: 'user-123',
    name: 'Seq',
    campaignType: 'custom',
    enrollmentTrigger: { type: 'manual' },
    exitConditions: { onUnsubscribe: true },
    status: 'active',
    autoEnrollListIds: ['list-1'],
    steps,
  };
}

const emailStepWithGaps = {
  stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email',
  subject: 'Hi {{firstName}} {{customFields.region}}', bodyHtml: '<p>Hello</p>',
};

const threeLeads = [
  { leadId: 'l1', email: 'a@acme.io', firstName: 'A', customFields: { region: 'X' } },
  { leadId: 'l2', email: 'b@acme.io', firstName: 'B', customFields: { region: 'Y' } },
  { leadId: 'l3', email: 'c@acme.io', firstName: 'C' },
];

// The same three leads, reachable on LinkedIn. Enrollability is derived from the
// sequence's own channels now, so a LinkedIn-step sequence cannot reach a lead that has
// only an address — the worker's sendLinkedInStep needs `lead.linkedin` and throws
// without it. The original fixture gave these leads emails only and was written when
// enrollability was email-only regardless of channel.
const threeLeadsOnLinkedIn = threeLeads.map((l) => ({
  ...l, linkedin: `https://linkedin.com/in/${l.leadId}`,
}));

beforeEach(() => {
  jest.clearAllMocks();
  crmDb.getLeadListById.mockResolvedValue({ listId: 'list-1', userId: 'user-123' });
  crmDb.canOrgMemberAccessList.mockResolvedValue(true);
  dripSequenceDb.bulkEnroll.mockResolvedValue({ enrolled: 3, skipped: 0 });
  dripSequenceDb.updateSequence.mockResolvedValue({});
});

describe('POST /:sequenceId/enrollments/by-list — variable-warning gating', () => {
  it('without confirm and with gaps: returns needsConfirmation and does NOT enroll', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([emailStepWithGaps]));
    crmDb.getAllLeadsByListId.mockResolvedValue(threeLeads);

    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });

    expect(res.status).toBe(200);
    expect(res.body.needsConfirmation).toBe(true);
    expect(res.body.leadCount).toBe(3);
    expect(res.body.warnings.unsupported).toEqual([]);
    expect(res.body.warnings.missing).toEqual([
      { variable: 'customFields.region', missing: 1, present: 2 },
    ]);
    expect(dripSequenceDb.bulkEnroll).not.toHaveBeenCalled();
  });

  it('includes variables that appear only in a LinkedIn messageText step', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([
      { stepId: 's1', stepNumber: 1, name: 'LI', delayDays: 0, channel: 'linkedin',
        messageText: 'Hey {{customFields.region}}' },
    ]));
    crmDb.getAllLeadsByListId.mockResolvedValue(threeLeadsOnLinkedIn);

    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });

    expect(res.body.needsConfirmation).toBe(true);
    expect(res.body.warnings.missing).toEqual([
      { variable: 'customFields.region', missing: 1, present: 2 },
    ]);
  });

  it('never flags senderName / senderEmail', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([
      { stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email',
        subject: 'Hi {{firstName}} from {{senderName}} {{senderEmail}}', bodyHtml: '<p>x</p>' },
    ]));
    crmDb.getAllLeadsByListId.mockResolvedValue([
      { leadId: 'l1', email: 'a@acme.io', firstName: 'A' },
    ]);

    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });

    // firstName present on all leads, sender vars excluded → clean → enrolls immediately
    expect(res.body.needsConfirmation).toBeFalsy();
    expect(dripSequenceDb.bulkEnroll).toHaveBeenCalled();
  });

  it('the confirm dialog counts only the leads that will actually be enrolled', async () => {
    // The filter has to run BEFORE the coverage loop. Applied at the mapper instead, the
    // response described one population and enrolled another: leadCount included leads that
    // were never candidates, and needsConfirmation could fire over a variable missing only
    // on those leads — asking the user to confirm a warning about rows nothing would send to.
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([
      { stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email',
        subject: 'Hi {{firstName}}', bodyHtml: 'Hello' },
    ]));
    crmDb.getAllLeadsByListId.mockResolvedValue([
      { leadId: 'l1', email: 'a@acme.io', firstName: 'A' },
      { leadId: 'l2', email: 'b@acme.io', firstName: 'B' },
      // No email AND no firstName — it must not be counted, and must not be the reason
      // the confirmation gate fires.
      { leadId: 'l3', phone: '4155550142' },
    ]);

    const res = await request(app)
      .post('/seq_1/enrollments/by-list')
      .send({ listId: 'list-1' });

    expect(res.status).toBe(200);
    // Both remaining leads have firstName, so there is nothing to warn about at all.
    expect(res.body.needsConfirmation).toBeFalsy();
    expect(dripSequenceDb.bulkEnroll).toHaveBeenCalledTimes(1);
    const [inputs] = dripSequenceDb.bulkEnroll.mock.calls[0];
    expect(inputs).toHaveLength(2);
  });

  it('never enrols a lead with no email address', async () => {
    // leadEmail feeds sendAsSender({ to }) in dripSequenceWorker, which RETHROWS on failure,
    // so an undefined address makes the enrollment retry forever. It is also the
    // leadEmail-index partition key, so the row is invisible to getActiveEnrollment and is
    // re-created on every run. Email-less leads were already reachable (LinkedIn imports,
    // the invite mirror); ENG-2082 made a whole list type produce them. crm.ts's identical
    // mapper has always filtered — this one did not.
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([
      { stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email',
        subject: 'Hi', bodyHtml: 'Hello' },
    ]));
    crmDb.getAllLeadsByListId.mockResolvedValue([
      { leadId: 'l1', email: 'a@acme.io', firstName: 'A' },
      { leadId: 'l2', phone: '4155550142', firstName: 'PhoneOnly' },
      { leadId: 'l3', email: '', firstName: 'Empty' },
    ]);

    const res = await request(app)
      .post('/seq_1/enrollments/by-list')
      .send({ listId: 'list-1', confirm: true });

    expect(res.status).toBe(200);
    const [inputs] = dripSequenceDb.bulkEnroll.mock.calls[0];
    expect(inputs).toHaveLength(1);
    expect(inputs[0].leadId).toBe('l1');
    expect(inputs.every((i: any) => !!i.leadEmail)).toBe(true);
  });

  it('with confirm:true and gaps: enrolls and returns the bulkEnroll result', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([emailStepWithGaps]));
    crmDb.getAllLeadsByListId.mockResolvedValue(threeLeads);

    const res = await request(app)
      .post('/seq_1/enrollments/by-list')
      .send({ listId: 'list-1', confirm: true });

    expect(res.status).toBe(200);
    expect(res.body.enrolled).toBe(3);
    expect(dripSequenceDb.bulkEnroll).toHaveBeenCalledTimes(1);
  });

  it('clean list (all supported vars populated): enrolls on first call', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([
      { stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email',
        subject: 'Hi {{firstName}}', bodyHtml: '<p>hi</p>' },
    ]));
    crmDb.getAllLeadsByListId.mockResolvedValue(threeLeads);

    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });

    expect(res.body.needsConfirmation).toBeFalsy();
    expect(res.body.enrolled).toBe(3);
    expect(dripSequenceDb.bulkEnroll).toHaveBeenCalledTimes(1);
  });

  it('before the gate date nothing is reported as held (enrolments made now are not held)', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([{ stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi', bodyHtml: '<p>hi</p>' }]));
    crmDb.getAllLeadsByListId.mockResolvedValue(threeLeads);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] }); jest.setSystemTime(Date.parse('2026-12-16T00:00:00Z'));
    try {
      const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
      expect(res.body.held).toBeUndefined();
    } finally { jest.useRealTimers(); }
  });

  describe('after the gate date', () => {
    beforeEach(() => { jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] }); jest.setSystemTime(Date.parse('2026-12-18T00:00:00Z')); });
    afterEach(() => { jest.useRealTimers(); });

    it('explicit enrol: counts only the leads whose OWN row has no passing validation (a validated lead is not reported as held)', async () => {
      dripSequenceDb.getSequence.mockResolvedValue(seqWith([{ stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi', bodyHtml: '<p>hi</p>' }]));
      dripSequenceDb.bulkEnroll.mockResolvedValue({ enrolled: 2, skipped: 0 });
      crmDb.getLeadById.mockImplementation(async (_listId: string, leadId: string) => (
        leadId === 'l1'
          ? { leadId, email: 'a@acme.io', customFields: { email_validation: { status: 'deliverable' } } }
          : { leadId, email: 'b@acme.io' }));
      const res = await request(app).post('/seq_1/enrollments').send({ leads: [{ listId: 'list-1', leadId: 'l1', leadEmail: 'a@acme.io' }, { listId: 'list-1', leadId: 'l2', leadEmail: 'b@acme.io' }] });
      expect(res.body.enrolled).toBe(2);
      expect(res.body.held).toBe(1);
      expect(res.body.heldNote).toMatch(/Up to 1 of the 2 newly enrolled leads/);
    });

    it('counts only the leads this call really enrolled (the already-enrolled unvalidated ones are skipped, not held) and names the date boundary', async () => {
      dripSequenceDb.getSequence.mockResolvedValue(seqWith([{ stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi', bodyHtml: '<p>hi</p>' }]));
      crmDb.getAllLeadsByListId.mockResolvedValue([
        { ...threeLeads[0], customFields: { region: 'X', email_validation: { status: 'deliverable' } } },
        threeLeads[1], // unvalidated but already enrolled: skipped
        threeLeads[2], // unvalidated and newly enrolled
      ]);
      dripSequenceDb.bulkEnroll.mockResolvedValue({ enrolled: 2, skipped: 1, enrolledLeadIds: ['l1', 'l3'] });
      const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
      expect(res.body.held).toBe(1);
      expect(res.body.heldNote).toMatch(/^1 of the 2 newly enrolled leads/);
      expect(res.body.heldNote).toMatch(/enrolled before 17 Dec 2026/);
    });

    it('names a newly enrolled lead whose address validation found undeliverable (it is skipped for good, not held), with or without held leads', async () => {
      dripSequenceDb.getSequence.mockResolvedValue(seqWith([{ stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi', bodyHtml: '<p>hi</p>' }]));
      crmDb.getAllLeadsByListId.mockResolvedValue([
        { ...threeLeads[0], customFields: { email_validation: { status: 'deliverable' } } },
        { ...threeLeads[1], customFields: { email_validation: { status: 'undeliverable' } } },
        threeLeads[2], // unvalidated
      ]);
      dripSequenceDb.bulkEnroll.mockResolvedValue({ enrolled: 3, skipped: 0, enrolledLeadIds: ['l1', 'l2', 'l3'] });
      const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
      expect(res.body.held).toBe(1); // only the unvalidated one is held
      expect(res.body.heldNote).toMatch(/^1 of the 3 newly enrolled leads have no passing email validation/);
      expect(res.body.heldNote).toMatch(/1 of the 3 newly enrolled leads have an address that email validation found undeliverable: they will not be emailed/);

      crmDb.getAllLeadsByListId.mockResolvedValue([
        { ...threeLeads[0], customFields: { email_validation: { status: 'deliverable' } } },
        { ...threeLeads[1], customFields: { email_validation: { status: 'undeliverable' } } },
      ]);
      dripSequenceDb.bulkEnroll.mockResolvedValue({ enrolled: 2, skipped: 0, enrolledLeadIds: ['l1', 'l2'] });
      const only = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
      expect(only.body.held).toBeUndefined();
      expect(only.body.heldNote).toMatch(/^1 of the 2 newly enrolled leads have an address that email validation found undeliverable/);
    });

    it('says nothing is held when nothing new was enrolled (everything skipped as already enrolled)', async () => {
      dripSequenceDb.getSequence.mockResolvedValue(seqWith([{ stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi', bodyHtml: '<p>hi</p>' }]));
      dripSequenceDb.bulkEnroll.mockResolvedValue({ enrolled: 0, skipped: 3 });
      crmDb.getAllLeadsByListId.mockResolvedValue(threeLeads);
      const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
      expect(res.body.held).toBeUndefined();
    });
  });

  it('says how many newly enrolled leads are held for want of an email validation (enrolled is not "being emailed")', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval'] }); jest.setSystemTime(Date.parse('2026-12-18T00:00:00Z'));
    try {
    const seq = seqWith([{ stepId: 's1', stepNumber: 1, name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi {{firstName}}', bodyHtml: '<p>hi</p>' }]);
    dripSequenceDb.getSequence.mockResolvedValue(seq);
    crmDb.getAllLeadsByListId.mockResolvedValue([
      { ...threeLeads[0], customFields: { region: 'X', email_validation: { status: 'deliverable' } } },
      threeLeads[1],
      threeLeads[2],
    ]);
    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
    expect(res.body.enrolled).toBe(3);
    expect(res.body.held).toBe(2);
    expect(res.body.heldNote).toMatch(/held \(nothing is sent to them\)/);

    dripSequenceDb.getSequence.mockResolvedValue({ ...seq, allowUnvalidated: true });
    const open = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
    expect(open.body.held).toBeUndefined();
    } finally { jest.useRealTimers(); }
  });

  it('returns 403 when the caller cannot access the list', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seqWith([emailStepWithGaps]));
    crmDb.canOrgMemberAccessList.mockResolvedValue(false);

    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });

    expect(res.status).toBe(403);
    expect(dripSequenceDb.bulkEnroll).not.toHaveBeenCalled();
  });
});
