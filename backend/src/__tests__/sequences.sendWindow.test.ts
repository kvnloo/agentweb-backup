/**
 * Send window on the sequence routes (what the portal and the tool call): a new sequence gets the default window unless the body sets one or sends
 * null; an update sets, keeps or removes it; an invalid window is refused (400) before anything is written.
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
  dripSequenceDb.createSequence.mockImplementation(async (input: any) => seq(input.steps ?? [], { sendWindow: input.sendWindow ?? undefined }));
  dripSequenceDb.updateSequence.mockImplementation(async (_id: string, _u: string, input: any) => seq([goodStep], { sendWindow: input.sendWindow ?? undefined }));
});

const NY = { days: [1, 2, 3, 4, 5], startHour: 9, endHour: 17, timezone: 'America/New_York', timezoneMode: 'recipient' };

describe('POST / (create)', () => {
  it('no sendWindow in the body: no window (any hour, as before), so welcome and onboarding mail is never held back', async () => {
    const res = await request(app).post('/').send({ name: 'S', steps: [goodStep] });
    expect(res.status).toBe(201);
    expect(dripSequenceDb.createSequence.mock.calls[0][0].sendWindow).toBeNull();
  });
  it('null: no window (any hour, unpaced)', async () => {
    await request(app).post('/').send({ name: 'S', steps: [goodStep], sendWindow: null });
    expect(dripSequenceDb.createSequence.mock.calls[0][0].sendWindow).toBeNull();
  });
  it('a given window is validated and stored as a fresh object', async () => {
    await request(app).post('/').send({ name: 'S', steps: [goodStep], sendWindow: { days: [6, 0], startHour: 10, endHour: 14, timezone: 'Europe/Paris', timezoneMode: 'sequence', admin: true } });
    expect(dripSequenceDb.createSequence.mock.calls[0][0].sendWindow).toEqual({ days: [0, 6], startHour: 10, endHour: 14, timezone: 'Europe/Paris', timezoneMode: 'sequence' });
  });
  it.each([
    [{ days: [1], startHour: 17, endHour: 9, timezone: 'UTC' }],
    [{ days: [], startHour: 9, endHour: 17, timezone: 'UTC' }],
    [{ days: [1], startHour: 9, endHour: 17, timezone: 'Atlantis/Lost' }],
    ['every day'],
  ])('refuses an invalid window with 400 and writes nothing (%j)', async (sendWindow) => {
    const res = await request(app).post('/').send({ name: 'S', steps: [goodStep], sendWindow });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_send_window');
    expect(dripSequenceDb.createSequence).not.toHaveBeenCalled();
  });
});

describe('PUT /:id (update)', () => {
  it('not in the body: the window is left as it is', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep], { sendWindow: NY }));
    await request(app).put('/seq_1').send({ name: 'Renamed' });
    expect('sendWindow' in dripSequenceDb.updateSequence.mock.calls[0][2]).toBe(false);
  });
  it('null removes it', async () => {
    await request(app).put('/seq_1').send({ sendWindow: null });
    expect(dripSequenceDb.updateSequence.mock.calls[0][2].sendWindow).toBeNull();
  });
  it('a window without a timezone keeps the stored zone and mode', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep], { sendWindow: { ...NY, timezone: 'Asia/Tokyo', timezoneMode: 'sequence' } }));
    await request(app).put('/seq_1').send({ sendWindow: { days: [1, 2], startHour: 8, endHour: 12 } });
    expect(dripSequenceDb.updateSequence.mock.calls[0][2].sendWindow).toEqual({ days: [1, 2], startHour: 8, endHour: 12, timezone: 'Asia/Tokyo', timezoneMode: 'sequence' });
  });
  it('a partial window changes only what it names; the rest keeps the stored values', async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep], { sendWindow: { ...NY, timezone: 'Asia/Kolkata', timezoneMode: 'sequence' } }));
    await request(app).put('/seq_1').send({ sendWindow: { startHour: 8 } });
    expect(dripSequenceDb.updateSequence.mock.calls[0][2].sendWindow).toEqual({ ...NY, startHour: 8, timezone: 'Asia/Kolkata', timezoneMode: 'sequence' });
  });
  it("another user's stored zone is never read into the window", async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep], { userId: 'someone-else', sendWindow: { ...NY, timezone: 'Asia/Tokyo' } }));
    await request(app).put('/seq_1').send({ sendWindow: { days: [1], startHour: 8, endHour: 12 } });
    expect(dripSequenceDb.updateSequence.mock.calls[0][2].sendWindow.timezone).toBe('America/New_York');
  });
  it("a partial window is never completed from another user's stored window", async () => {
    dripSequenceDb.getSequence.mockResolvedValue(seq([goodStep], { userId: 'someone-else', sendWindow: { ...NY, days: [0, 6] } }));
    const res = await request(app).put('/seq_1').send({ sendWindow: { startHour: 8 } });
    expect(res.status).toBe(400);
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled();
  });
  it('refuses an invalid window with 400 and writes nothing', async () => {
    const res = await request(app).put('/seq_1').send({ sendWindow: { days: [9], startHour: 9, endHour: 17 } });
    expect(res.status).toBe(400);
    expect(dripSequenceDb.updateSequence).not.toHaveBeenCalled();
  });
});
