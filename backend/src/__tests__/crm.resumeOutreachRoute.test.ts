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
jest.mock('../services/replyOptOutMode', () => ({ getReplyStopMode: () => mockMode(), getReplyStopModeForUsers: () => mockMode(), markScopesListed: async () => false })); // CAN: nothing listed
let who: Record<string, unknown>;
jest.mock('../middleware/auth', () => ({ authenticateToken: (req: any, _res: any, next: any) => { Object.assign(req, who); next(); }, AuthenticatedRequest: {} }));

import express from 'express';
import request from 'supertest';
import router from '../routes/crm';
import { crmDb } from '../services/db';
import { getStop, markStop, setOutreachStoreClient } from '../services/outreachStopStore';
import { fakeOutreachStoreClient, type FakeStoreClient } from '../services/__tests__/helpers/fakeOutreachStoreClient';

const app = express();
app.use(express.json());
app.use('/api/crm', router);
const db = crmDb as any;
const SCOPE = 'user:user-A'; // the account has no organisation
const lead = (over = {}) => ({ listId: 'l1', leadId: 'a', userId: 'user-A', email: 'Pat@Acme.com', outreachStop: { at: '2026-12-18T01:00:00.000Z', kind: 'not_interested' }, ...over });
const resume = () => request(app).post('/api/crm/lists/l1/leads/a/resume-outreach').send({});
let store: FakeStoreClient;

beforeEach(async () => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  store = fakeOutreachStoreClient();
  setOutreachStoreClient(store as any);
  await markStop(SCOPE, 'pat@acme.com', { at: '2026-12-18T01:00:00.000Z', kind: 'not_interested', replyId: 'r1' });
  who = { user: { userId: 'user-A' } };
  mockAllowed.mockResolvedValue(true);
  mockMode.mockResolvedValue('mark');
  db.getLeadListById.mockResolvedValue({ listId: 'l1', userId: 'user-A' });
  db.getLeadById.mockImplementation(async () => lead());
  db.findAllLeadsByEmail.mockResolvedValue([lead()]);
  db.setLeadOutreachStop.mockResolvedValue(true);
});
afterEach(() => setOutreachStoreClient(null));

describe('POST resume-outreach', () => {
  it('a person brings them back: the address\'s stop is lifted (who did it is recorded, a delegated admin as the admin) and the contact\'s copy is cleared', async () => {
    expect(await resume()).toMatchObject({ status: 200, body: { resumed: 1 } });
    expect(await getStop(SCOPE, 'pat@acme.com')).toMatchObject({ resumedBy: 'user-A' });
    expect(db.setLeadOutreachStop).toHaveBeenCalledWith(expect.objectContaining({ listId: 'l1', leadId: 'a' }), null);
    await markStop(SCOPE, 'pat@acme.com', { at: '2099-01-01T00:00:00.000Z', kind: 'replied', replyId: 'r2' }); // a later reply
    who = { user: { userId: 'user-A' }, delegateInfo: { adminUserId: 'admin-1', isDelegated: true } };
    expect(await resume()).toMatchObject({ status: 200, body: { resumed: 1 } });
    expect(await getStop(SCOPE, 'pat@acme.com')).toMatchObject({ resumedBy: 'admin-1' });
  });

  it('an agent or an API key cannot, whatever the reply was, and is told where a person can', async () => {
    who = { user: { userId: 'user-A' }, isSelfCall: true };
    expect(await resume()).toMatchObject({ status: 403, body: { code: 'person_only', message: 'Only a person can bring this contact back, on the contact page in the CRM.' } });
    expect(await getStop(SCOPE, 'pat@acme.com')).not.toHaveProperty('resumedAt');
  });

  it('nor can somebody without edit rights on the list, and a missing lead or list is a 404', async () => {
    mockAllowed.mockResolvedValue(false);
    expect((await resume()).status).toBe(403);
    mockAllowed.mockResolvedValue(true);
    db.getLeadById.mockResolvedValueOnce(null);
    expect((await resume()).status).toBe(404);
    db.getLeadListById.mockResolvedValueOnce(null);
    expect((await resume()).status).toBe(404);
    expect(await getStop(SCOPE, 'pat@acme.com')).not.toHaveProperty('resumedAt');
  });

  it('says so when they are still kept out: a reply arrived meanwhile, or the stop could not be read', async () => {
    store.fail.update = { code: 'ConditionalCheckFailedException', times: 1 };
    expect(await resume()).toMatchObject({ status: 503, body: { code: 'not_resumed', failed: 1 } });
    store.fail.batchGet = { code: 'InternalServerError', times: 10 }; // the stops are read in one batch per scope
    expect(await resume()).toMatchObject({ status: 503, body: { code: 'not_resumed', failed: 1 } });
    delete store.fail.batchGet;
    db.getLeadById.mockRejectedValueOnce(new Error('down'));
    expect((await resume()).status).toBe(500);
    expect(await getStop(SCOPE, 'pat@acme.com')).not.toHaveProperty('resumedAt');
  });
});

describe('GET the contact', () => {
  const get = async () => (await request(app).get('/api/crm/lists/l1/leads/a')).body;
  it('says in plain words why they are kept out, read from the address\'s stop (not the row\'s copy); nothing new while the setting stops nobody', async () => {
    expect((await get()).outreachStopNotice).toContain('answered one of your outreach emails on 18 Dec 2026 that they are not interested');
    db.getLeadById.mockImplementation(async () => lead({ outreachStop: undefined })); // a contact imported again: no copy, still kept out
    expect((await get()).outreachStopNotice).toContain('that they are not interested');
    mockMode.mockResolvedValue('detect');
    expect(await get()).not.toHaveProperty('outreachStopNotice');
  });

  it('ENG-3401 B1-S: the stop rows and their history come with the contact in every mode; a contact nobody stopped gets exactly the lead, as before', async () => {
    for (const mode of ['mark', 'detect', 'off']) {
      mockMode.mockResolvedValue(mode);
      expect((await get()).outreachStopRecords).toEqual([expect.objectContaining({
        scope: 'user', active: true, kind: 'not_interested', history: [expect.objectContaining({ event: 'stopped', replyId: 'r1' })],
      })]);
    }
    db.getLeadById.mockImplementation(async () => lead({ email: 'nobody@acme.com', outreachStop: undefined }));
    for (const mode of ['mark', 'detect']) {
      mockMode.mockResolvedValue(mode);
      const body = await get();
      expect(Object.keys(body).filter((k) => k.startsWith('outreachStop'))).toEqual([]);
    }
  });

  it('ENG-3401 B1-S test 9: when the stop cannot be read the contact says so (outreachStopUnverified), and still loads', async () => {
    store.fail.batchGet = { code: 'ThrottlingException', times: 1 };
    store.fail.get = { code: 'ThrottlingException', times: 2 };
    const res = await request(app).get('/api/crm/lists/l1/leads/a');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ leadId: 'a', outreachStopUnverified: true });
    expect(res.body).not.toHaveProperty('outreachStopNotice');
  });
});
