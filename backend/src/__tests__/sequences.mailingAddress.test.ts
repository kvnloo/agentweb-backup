/**
 * CAN-SPAM: activating a sequence that sends email needs the account's company mailing address (services/mailingAddress, real here; the settings store
 * is in memory). A sequence that is already active is never stopped or blocked from saving by it; the list and detail say when it is missing.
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
  settingsService: { getSetting: jest.fn(), setSetting: jest.fn(), deleteSetting: jest.fn() },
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

const ADDRESS_KEY = 'outreach_mailing_address:user:user-123';
const store = new Map<string, string>();
const flags = { addressReadFails: false };
const SENDERS = JSON.stringify({ senders: [{ id: 'snd-1', email: 'me@acme.io' }], defaultSenderId: 'snd-1' });
const emailStep = { name: 'Intro', delayDays: 0, channel: 'email', subject: 'Hi {{firstName}}', bodyHtml: '<p>Hi</p>' };
const linkedInStep = { name: 'LI', delayDays: 0, channel: 'linkedin', messageText: 'Hi {{firstName}}' };

function seq(steps: any[], over: Record<string, any> = {}) {
  return {
    sequenceId: 'seq_1', userId: 'user-123', name: 'S', campaignType: 'custom', enrollmentTrigger: { type: 'manual' },
    exitConditions: { onUnsubscribe: true }, status: 'draft', steps: steps.map((s, i) => ({ stepId: `s${i}`, stepNumber: i + 1, ...s })),
    createdAt: 'x', updatedAt: 'x', ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  flags.addressReadFails = false;
  settingsService.getSetting.mockImplementation(async (name: string) => {
    if (name === ADDRESS_KEY) {
      if (flags.addressReadFails) throw new Error('dynamo down');
      return store.has(name) ? { settingValue: store.get(name) } : null;
    }
    return { settingValue: SENDERS };
  });
  dripSequenceDb.createSequence.mockImplementation(async (input: any) => seq(input.steps ?? [], { status: input.status ?? 'draft' }));
  dripSequenceDb.updateSequence.mockImplementation(async () => seq([emailStep], { status: 'active' }));
  (dripSequenceDb as any).listSequences = jest.fn().mockResolvedValue([seq([emailStep], { status: 'active' })]);
});
const setAddress = () => store.set(ADDRESS_KEY, JSON.stringify({ address: 'Acme Inc.\n1 Main St, Austin TX 78701', updatedAt: 'x', updatedBy: 'user-123' }));

describe('activating needs the company mailing address', () => {
  it('create active with an email step and no address: 422 mailing_address_required, nothing written', async () => {
    const res = await request(app).post('/').send({ name: 'S', status: 'active', steps: [emailStep] });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('mailing_address_required');
    expect(res.body.error).toMatch(/company mailing address/);
    expect(dripSequenceDb.createSequence).not.toHaveBeenCalled();
  });

  it('update status -> active with no address: 422 (stored steps judged), nothing written', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([emailStep]));
    const res = await request(app).put('/seq_1').send({ status: 'active' });
    expect([res.status, res.body.code]).toEqual([422, 'mailing_address_required']);
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled();
  });

  it('the address unreadable: 503 mailing_address_unverified, nothing written', async () => {
    flags.addressReadFails = true;
    const res = await request(app).post('/').send({ name: 'S', status: 'active', steps: [emailStep] });
    expect([res.status, res.body.code]).toEqual([503, 'mailing_address_unverified']);
    expect(dripSequenceDb.createSequence).not.toHaveBeenCalled();
  });

  it('with the address set, activation goes ahead (create and update)', async () => {
    setAddress();
    expect((await request(app).post('/').send({ name: 'S', status: 'active', steps: [emailStep] })).status).toBe(201);
    dripSequenceDb.getSequence.mockResolvedValue(seq([emailStep]));
    expect((await request(app).put('/seq_1').send({ status: 'active' })).status).toBe(200);
  });

  it('a LinkedIn-only sequence and a draft need no address', async () => {
    expect((await request(app).post('/').send({ name: 'S', status: 'active', steps: [linkedInStep] })).status).toBe(201);
    expect((await request(app).post('/').send({ name: 'S', steps: [emailStep] })).status).toBe(201);
    dripSequenceDb.getSequence.mockResolvedValue(seq([linkedInStep]));
    expect((await request(app).put('/seq_1').send({ status: 'active' })).status).toBe(200);
  });

  it('an ACTIVE LinkedIn-only sequence given its first email step (no status, or status sent back): 422, or 503 when unreadable; nothing written', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([linkedInStep], { status: 'active' }));
    for (const body of [{ steps: [linkedInStep, emailStep] }, { steps: [linkedInStep, emailStep], status: 'active' }]) {
      const res = await request(app).put('/seq_1').send(body);
      expect([res.status, res.body.code]).toEqual([422, 'mailing_address_required']);
      expect(res.body.error).toMatch(/add email steps to this active sequence/);
    }
    flags.addressReadFails = true;
    expect((await request(app).put('/seq_1').send({ steps: [linkedInStep, emailStep] })).body.code).toBe('mailing_address_unverified');
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled();
  });

  it('first email step: allowed with the address, on a paused or draft sequence, and LinkedIn-only saves stay unchanged', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([linkedInStep], { status: 'active' }));
    expect((await request(app).put('/seq_1').send({ steps: [linkedInStep, linkedInStep] })).status).toBe(200);
    dripSequenceDb.getSequence.mockResolvedValue(seq([linkedInStep], { status: 'paused' }));
    expect((await request(app).put('/seq_1').send({ steps: [linkedInStep, emailStep] })).status).toBe(200);
    dripSequenceDb.getSequence.mockResolvedValue(seq([linkedInStep], { status: 'active' }));
    setAddress();
    expect((await request(app).put('/seq_1').send({ steps: [linkedInStep, emailStep] })).status).toBe(200);
  });

  it('activating with new steps judges the new steps (email steps added to a LinkedIn sequence need it)', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([linkedInStep]));
    expect((await request(app).put('/seq_1').send({ status: 'active', steps: [linkedInStep, emailStep] })).status).toBe(422);
  });
});

describe('an already active sequence is never stopped or blocked by it', () => {
  it('saving steps, renaming, sending status:active back and pausing all go through with no address', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([emailStep], { status: 'active' }));
    expect((await request(app).put('/seq_1').send({ steps: [emailStep] })).status).toBe(200);
    expect((await request(app).put('/seq_1').send({ name: 'Renamed', status: 'active' })).status).toBe(200);
    expect((await request(app).put('/seq_1').send({ status: 'paused' })).status).toBe(200);
    expect(settingsService.getSetting).not.toHaveBeenCalledWith(ADDRESS_KEY);
  });
});

describe('the list and detail say when the address is missing', () => {
  it('GET / and GET /:id: mailingAddressMissing true without it, false with it, false (not "missing") when it cannot be read', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([emailStep], { status: 'active' }));
    expect((await request(app).get('/')).body.mailingAddressMissing).toBe(true);
    expect((await request(app).get('/seq_1')).body.mailingAddressMissing).toBe(true);
    setAddress();
    expect((await request(app).get('/')).body.mailingAddressMissing).toBe(false);
    expect((await request(app).get('/seq_1')).body.mailingAddressMissing).toBe(false);
    flags.addressReadFails = true;
    const list = await request(app).get('/');
    expect([list.status, list.body.mailingAddressMissing, list.body.sequences.length]).toEqual([200, false, 1]);
  });

  it('only when an email sequence is in play: LinkedIn-only or archived sequences raise no flag, and the detail of such a sequence does not read the address', async () => {
    (dripSequenceDb as any).listSequences.mockResolvedValue([seq([linkedInStep], { status: 'active' }), seq([emailStep], { status: 'archived' })]);
    expect((await request(app).get('/')).body.mailingAddressMissing).toBe(false);
    (dripSequenceDb as any).listSequences.mockResolvedValue([seq([emailStep], { status: 'draft' })]);
    expect((await request(app).get('/')).body.mailingAddressMissing).toBe(true);
    (dripSequenceDb as any).listSequences.mockResolvedValue([seq([emailStep], { status: 'paused' })]);
    expect((await request(app).get('/')).body.mailingAddressMissing).toBe(true);
    (settingsService.getSetting as jest.Mock).mockClear();
    dripSequenceDb.getSequence.mockResolvedValue(seq([linkedInStep], { status: 'active' }));
    expect((await request(app).get('/seq_1')).body.mailingAddressMissing).toBe(false);
    expect(settingsService.getSetting).not.toHaveBeenCalledWith(ADDRESS_KEY);
  });
});
