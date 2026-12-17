/** ENG-3401: the route with which a person brings back somebody who replied, and what the contact says while they are kept out. */
jest.mock('../server', () => ({
  io: { to: jest.fn().mockReturnValue({ emit: jest.fn() }), emit: jest.fn() },
  app: {},
}));

jest.mock('../controllers/templates', () => ({
  createTemplate: jest.fn(),
  getTemplates: jest.fn(),
  getTemplate: jest.fn(),
  updateTemplate: jest.fn(),
  deleteTemplate: jest.fn(),
  publishTemplate: jest.fn(),
}));

jest.mock('../config/aws', () => ({
  dynamodb: {
    get: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    put: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    update: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    delete: jest.fn().mockReturnValue({ promise: () => Promise.resolve({}) }),
    query: jest.fn().mockReturnValue({ promise: () => Promise.resolve({ Items: [] }) }),
    scan: jest.fn().mockReturnValue({ promise: () => Promise.resolve({ Items: [] }) }),
  },
}));

jest.mock('../services/db', () => ({
  crmDb: { getLeadListById: jest.fn(), getLeadById: jest.fn(), findAllLeadsByEmail: jest.fn(), setLeadOutreachStop: jest.fn() },
  taskDb: {},
  subscriberDb: {},
  userDb: { getUserById: jest.fn().mockResolvedValue(null) },
  orgDb: {},
}));

jest.mock('../services/settingsService', () => ({ settingsService: { getSetting: jest.fn(), setSetting: jest.fn() } }));
jest.mock('../services/resendService', () => ({ resendService: { sendEmail: jest.fn() } }));
jest.mock('../services/leadListAlertService', () => ({ leadListAlertService: {} }));
jest.mock('../services/contactSyncService', () => ({ syncContact: jest.fn() }));
jest.mock('../services/internalEnrichmentService', () => ({
  enrichContact: jest.fn(),
  defaultEnrichmentCache: {},
}));
jest.mock('../services/contactDedupService', () => ({ dedupContactsForUser: jest.fn() }));
jest.mock('../services/emailEventsDb', () => ({ emailEventsDb: {} }));

const mockAllowed = jest.fn();
jest.mock('../services/crmAccessControl', () => ({ ...jest.requireActual('../services/crmAccessControl'), canDestructiveCrmList: () => mockAllowed(), canAccessCrmList: () => mockAllowed() }));
const mockMode = jest.fn();
jest.mock('../services/replyOptOutMode', () => ({ getReplyStopMode: () => mockMode() }));
let who: Record<string, unknown>;
jest.mock('../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { Object.assign(req, who); next(); }, AuthenticatedRequest: {} }));

import express from 'express';
import request from 'supertest';
import router from '../routes/crm';
import { crmDb } from '../services/db';

const app = express();
app.use(express.json());
app.use('/api/crm', router);
const db = crmDb as any;
const STOP = { at: '2026-12-18T01:00:00.000Z', kind: 'not_interested' };
const lead = (over = {}) => ({ listId: 'l1', leadId: 'a', userId: 'user-A', email: 'pat@acme.com', outreachStop: STOP, ...over });
const resume = () => request(app).post('/api/crm/lists/l1/leads/a/resume-outreach').send({});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  who = { user: { userId: 'user-A' } };
  mockAllowed.mockResolvedValue(true);
  mockMode.mockResolvedValue('mark');
  db.getLeadListById.mockResolvedValue({ listId: 'l1', userId: 'user-A' });
  db.getLeadById.mockImplementation(async () => lead());
  db.findAllLeadsByEmail.mockResolvedValue([lead()]);
  db.setLeadOutreachStop.mockResolvedValue(true);
});

describe('POST resume-outreach', () => {
  it('a person brings them back; a delegated admin is recorded as who did it', async () => {
    expect(await resume()).toMatchObject({ status: 200, body: { resumed: 1 } });
    expect(db.setLeadOutreachStop.mock.calls[0][1]).toMatchObject({ ...STOP, resumedBy: 'user-A' });
    who = { user: { userId: 'user-A' }, delegateInfo: { adminUserId: 'admin-1', isDelegated: true } };
    await resume();
    expect(db.setLeadOutreachStop.mock.calls[1][1]).toMatchObject({ resumedBy: 'admin-1' });
  });

  it('an agent or an API key cannot, whatever the reply was', async () => {
    who = { user: { userId: 'user-A' }, isSelfCall: true };
    expect(await resume()).toMatchObject({ status: 403, body: { code: 'person_only' } });
    expect(db.setLeadOutreachStop).not.toHaveBeenCalled();
  });

  it('nor can somebody without edit rights on the list, and a missing lead or list is a 404', async () => {
    mockAllowed.mockResolvedValue(false);
    expect((await resume()).status).toBe(403);
    mockAllowed.mockResolvedValue(true);
    db.getLeadById.mockResolvedValueOnce(null);
    expect((await resume()).status).toBe(404);
    db.getLeadListById.mockResolvedValueOnce(null);
    expect((await resume()).status).toBe(404);
    expect(db.setLeadOutreachStop).not.toHaveBeenCalled();
  });

  it('says so when they are still kept out', async () => {
    db.setLeadOutreachStop.mockResolvedValue(false);
    expect(await resume()).toMatchObject({ status: 503, body: { code: 'not_resumed', failed: 1 } });
    db.findAllLeadsByEmail.mockRejectedValue(new Error('down'));
    expect((await resume()).status).toBe(500);
  });
});

describe('GET the contact', () => {
  const get = async () => (await request(app).get('/api/crm/lists/l1/leads/a')).body;
  it('says in plain words why they are kept out, and nothing new while the setting stops nobody', async () => {
    expect((await get()).outreachStopNotice).toContain('answered one of your outreach emails on 18 Dec 2026 that they are not interested');
    mockMode.mockResolvedValue('detect');
    expect(await get()).not.toHaveProperty('outreachStopNotice');
    mockMode.mockClear();
    db.getLeadById.mockResolvedValue(lead({ outreachStop: undefined }));
    expect(await get()).not.toHaveProperty('outreachStopNotice');
    expect(mockMode).not.toHaveBeenCalled();
  });
});
