/**
 * ENG-3401 (Keensight): a sequence step held {{companyName}}, which the worker does not fill, and leads received the
 * literal braces. These are the route refusals: enrolling (per lead and by list, where `confirm` no longer reaches past
 * an unsupported token), activating (create or update), and saving a step whose senderId is not one of the caller's
 * senders (the worker silently fell back to the account's legacy default address). The supported path is unchanged.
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

jest.mock('../services/settingsService', () => ({
  settingsService: { getSetting: jest.fn(), setSetting: jest.fn() },
}));

// The account has a company mailing address here: activation's address check is tested in sequences.mailingAddress.test.ts.
jest.mock('../services/mailingAddress', () => ({
  ...jest.requireActual('../services/mailingAddress'),
  mailingAddressRefusal: jest.fn().mockResolvedValue(null),
  isMailingAddressMissing: jest.fn().mockResolvedValue(false),
  getMailingAddressOrNull: jest.fn().mockResolvedValue('Acme, 1 Main St, Austin TX'),
}));

jest.mock('../services/agentMode/linkedInDailyVolumeGate', () => ({
  resolveLinkedInAccountForWrite: jest.fn().mockResolvedValue({ ok: true }),
}));

jest.mock('../services/db', () => ({
  crmDb: {
    getLeadListById: jest.fn(),
    canOrgMemberAccessList: jest.fn(),
    getLeadById: jest.fn(),
    getAllLeadsByListId: jest.fn(),
    getLeadsByStatus: jest.fn().mockResolvedValue([]),
  },
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'user-123', email: 'test@acme.io' }) },
}));

jest.mock('../services/dripSequenceDb', () => {
  class SequenceNotFoundError extends Error {}
  class SequenceAuthError extends Error {}
  return {
    dripSequenceDb: {
      getSequence: jest.fn(),
      createSequence: jest.fn(),
      updateSequence: jest.fn(),
      bulkEnroll: jest.fn(),
    },
    SequenceNotFoundError,
    SequenceAuthError,
  };
});

const { dripSequenceDb } = require('../services/dripSequenceDb');
const { crmDb } = require('../services/db');
const { settingsService } = require('../services/settingsService');

const app = express();
app.use(express.json());
app.use('/', sequenceRoutes);

const goodStep = { name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi {{firstName}}', bodyHtml: '<p>From {{senderName}} at {{company}}. {{customFields.region}} <a href="{{unsubscribeUrl}}">unsubscribe</a></p>' };
const badStep = { name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi {{firstName}}', bodyHtml: '<p>Loved {{companyName}}</p><p>{{signature}}</p>' };

function seq(steps: any[], over: Record<string, any> = {}) {
  return {
    sequenceId: 'seq_1', userId: 'user-123', name: 'S', campaignType: 'custom', enrollmentTrigger: { type: 'manual' },
    exitConditions: { onUnsubscribe: true }, status: 'draft', steps: steps.map((s, i) => ({ stepId: `s${i}`, stepNumber: i + 1, ...s })),
    createdAt: 'x', updatedAt: 'x', ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  settingsService.getSetting.mockResolvedValue({ settingValue: JSON.stringify({ senders: [{ id: 'snd-1', email: 'me@acme.io' }], defaultSenderId: 'snd-1' }) });
  crmDb.getLeadListById.mockResolvedValue({ listId: 'list-1', userId: 'user-123' });
  crmDb.canOrgMemberAccessList.mockResolvedValue(true);
  crmDb.getLeadById.mockResolvedValue({ leadId: 'l1', email: 'a@acme.io', firstName: 'A', company: 'Acme', customFields: { region: 'X' } });
  crmDb.getAllLeadsByListId.mockResolvedValue([{ leadId: 'l1', email: 'a@acme.io', firstName: 'A', company: 'Acme', customFields: { region: 'X' } }]);
  dripSequenceDb.bulkEnroll.mockResolvedValue({ enrolled: 1, skipped: 0 });
  dripSequenceDb.createSequence.mockImplementation(async (input: any) => seq(input.steps ?? [], { status: input.status ?? 'draft' }));
  dripSequenceDb.updateSequence.mockImplementation(async () => seq([goodStep]));
});

describe('enrolling into a sequence with an unsupported token', () => {
  it('per-lead enroll: 422 unsupported_variables naming the tokens and the supported spellings; nothing enrolled', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([badStep]));
    const res = await request(app).post('/seq_1/enrollments').send({ leads: [{ listId: 'list-1', leadId: 'l1' }] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('unsupported_variables');
    expect(res.body.unsupported).toEqual(['{{companyName}}', '{{signature}}']);
    expect(res.body.supported).toEqual(expect.arrayContaining(['{{firstName}}', '{{company}}', '{{customFields.<field name>}}']));
    expect(res.body.message).toMatch(/\{\{companyName\}\}/);
    expect(dripSequenceDb.bulkEnroll).not.toHaveBeenCalled();
  });

  it('by-list enroll: 422 even with confirm:true (confirm overrides missing values only)', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([badStep]));
    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1', confirm: true });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('unsupported_variables');
    expect(dripSequenceDb.bulkEnroll).not.toHaveBeenCalled();
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled(); // the list is not bound for auto-enrolment either
  });

  it('a token in a later step, or only in the subject, is refused too', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep, { ...goodStep, subject: 'Re: {{company_name}}' }]));
    const res = await request(app).post('/seq_1/enrollments').send({ leads: [{ listId: 'list-1', leadId: 'l1' }] });
    expect(res.status).toBe(422);
    expect(res.body.unsupported).toEqual(['{{company_name}}']);
  });

  it('a LinkedIn step with an unsupported token is refused (the worker renders messageText the same way)', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([{ name: 'LI', delayDays: 0, channel: 'linkedin', messageText: 'Hey {{companyName}}' }]));
    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
    expect(res.status).toBe(422);
    expect(res.body.unsupported).toEqual(['{{companyName}}']);
  });

  it('supported path unchanged: per-lead and by-list enrol', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep], { status: 'active' }));
    const a = await request(app).post('/seq_1/enrollments').send({ leads: [{ listId: 'list-1', leadId: 'l1' }] });
    expect(a.status).toBe(200);
    expect(a.body.enrolled).toBe(1);
    const b = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
    expect(b.status).toBe(200);
    expect(b.body.needsConfirmation).toBeFalsy();
    expect(dripSequenceDb.bulkEnroll).toHaveBeenCalledTimes(2);
  });

  it('by-list with only a missing value still asks for confirmation (not 422)', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep]));
    crmDb.getAllLeadsByListId.mockResolvedValue([{ leadId: 'l1', email: 'a@acme.io', firstName: 'A' }]);
    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
    expect(res.status).toBe(200);
    expect(res.body.needsConfirmation).toBe(true);
    expect(res.body.warnings.unsupported).toEqual([]);
  });
});

describe('activating a sequence with an unsupported token', () => {
  it('create with status active: 422, nothing written', async () => {
    const res = await request(app).post('/').send({ name: 'S', status: 'active', steps: [badStep] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('unsupported_variables');
    expect(dripSequenceDb.createSequence).not.toHaveBeenCalled();
  });

  it('create as draft with the token is allowed (a draft sends nothing; it is refused at activation)', async () => {
    const res = await request(app).post('/').send({ name: 'S', steps: [badStep] });
    expect(res.status).toBe(201);
  });

  it('update status -> active judges the STORED steps: 422, nothing written', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([badStep]));
    const res = await request(app).put('/seq_1').send({ status: 'active' });
    expect(res.status).toBe(422);
    expect(res.body.unsupported).toEqual(['{{companyName}}', '{{signature}}']);
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled();
  });

  it('update status -> active with new clean steps replacing bad stored ones is allowed', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([badStep]));
    const res = await request(app).put('/seq_1').send({ status: 'active', steps: [goodStep] });
    expect(res.status).toBe(200);
    expect(dripSequenceDb.updateSequence).toHaveBeenCalled();
  });

  it('new bad steps saved onto an already ACTIVE sequence: 422', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep], { status: 'active' }));
    const res = await request(app).put('/seq_1').send({ steps: [badStep] });
    expect(res.status).toBe(422);
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled();
  });

  it('pausing or renaming an older active sequence that holds a token is NOT refused', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([badStep], { status: 'active' }));
    expect((await request(app).put('/seq_1').send({ status: 'paused' })).status).toBe(200);
    expect((await request(app).put('/seq_1').send({ name: 'Renamed' })).status).toBe(200);
  });

  it('a client that sends the status back with a rename of an active sequence is not refused; resuming a paused one still is', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([{ ...badStep, senderId: 'deleted' }], { status: 'active' }));
    expect((await request(app).put('/seq_1').send({ name: 'Renamed', status: 'active' })).status).toBe(200);
    const steps = await request(app).put('/seq_1').send({ status: 'active', steps: [badStep] });
    expect([steps.status, steps.body.code]).toEqual([422, 'unsupported_variables']);
    dripSequenceDb.getSequence.mockResolvedValue(seq([badStep], { status: 'paused' }));
    expect((await request(app).put('/seq_1').send({ name: 'Renamed', status: 'active' })).status).toBe(422);
  });

  it("another user's sequence: no 422 (its stored steps are not judged or echoed); updateSequence decides", async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([badStep], { userId: 'someone-else' }));
    await request(app).put('/seq_1').send({ status: 'active' });
    expect(dripSequenceDb.updateSequence).toHaveBeenCalled();
  });

  it('activating clean stored steps is allowed', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep]));
    const res = await request(app).put('/seq_1').send({ status: 'active' });
    expect(res.status).toBe(200);
  });
});

describe('saving a step whose senderId is not one of the caller senders', () => {
  it('create: 422 unknown_sender naming the id', async () => {
    const res = await request(app).post('/').send({ name: 'S', steps: [{ ...goodStep, senderId: 'snd-typo' }] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('unknown_sender');
    expect(res.body.unknownSenderIds).toEqual(['snd-typo']);
    expect(dripSequenceDb.createSequence).not.toHaveBeenCalled();
  });

  it('update: 422 unknown_sender; a non-string senderId is unknown too', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep]));
    const res = await request(app).put('/seq_1').send({ steps: [{ ...goodStep, senderId: { $ne: null } }] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('unknown_sender');
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled();
  });

  it('no sender settings at all: any pinned sender is unknown', async () => {
    settingsService.getSetting.mockResolvedValue(null);
    const res = await request(app).post('/').send({ name: 'S', steps: [{ ...goodStep, senderId: 'snd-1' }] });
    expect(res.status).toBe(422);
  });

  it('a known senderId, an empty one, or none is accepted; a senderId left on a LinkedIn step is not judged', async () => {
    const ok = await request(app).post('/').send({ name: 'S', steps: [
      { ...goodStep, senderId: 'snd-1' },
      { ...goodStep, senderId: '' },
      goodStep,
      { name: 'LI', delayDays: 1, channel: 'LinkedIn', messageText: 'hi {{firstName}}', senderId: 'stale' },
    ] });
    expect(ok.status).toBe(201);
  });

  it('update: a sender deleted since does not block an unrelated edit, but a new unknown one does, and so does activating', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([{ ...goodStep, senderId: 'deleted' }]));
    dripSequenceDb.updateSequence.mockResolvedValue(seq([goodStep]));
    expect((await request(app).put('/seq_1').send({ name: 'R', steps: [{ ...goodStep, senderId: 'deleted' }] })).status).toBe(200);
    const added = await request(app).put('/seq_1').send({ steps: [{ ...goodStep, senderId: 'deleted' }, { ...goodStep, senderId: 'typo' }] });
    expect([added.status, added.body.unknownSenderIds]).toEqual([422, ['typo']]);
    for (const body of [{ status: 'active' }, { status: 'active', steps: [{ ...goodStep, senderId: 'deleted' }] }]) {
      const res = await request(app).put('/seq_1').send(body);
      expect([res.status, res.body.code]).toEqual([422, 'unknown_sender']);
    }
    expect((await request(app).put('/seq_1').send({ status: 'paused' })).status).toBe(200);
  });

  it("another user's stored senders are neither trusted nor echoed", async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([{ ...goodStep, senderId: 'theirs' }], { userId: 'someone-else' }));
    const res = await request(app).put('/seq_1').send({ steps: [{ ...goodStep, senderId: 'theirs' }] });
    expect(res.status).toBe(422);
    dripSequenceDb.updateSequence.mockResolvedValue(seq([goodStep]));
    const act = await request(app).put('/seq_1').send({ status: 'active' });
    expect(JSON.stringify(act.body)).not.toContain('theirs');
  });

  it('by-list enroll: {{first name}} counts as firstName, so a lead without one still asks for confirmation', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([{ ...goodStep, subject: 'Hi {{first name}}', bodyHtml: '<p>{{First Name}}</p>' }], { allowUnvalidated: true }));
    crmDb.getAllLeadsByListId.mockResolvedValue([{ leadId: 'l1', listId: 'list-1', email: 'a@x.com', firstName: 'Ann' }, { leadId: 'l2', listId: 'list-1', email: 'b@x.com' }]);
    const res = await request(app).post('/seq_1/enrollments/by-list').send({ listId: 'list-1' });
    expect(res.status).toBe(200);
    expect(res.body.needsConfirmation).toBe(true);
    expect(res.body.warnings.missing).toEqual([{ variable: 'firstName', missing: 1, present: 1 }]);
    expect(dripSequenceDb.bulkEnroll).not.toHaveBeenCalled();
  });
});
