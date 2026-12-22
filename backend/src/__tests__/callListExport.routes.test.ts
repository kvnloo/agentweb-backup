/**
 * Call list export routes: identity is the signed-in (or delegated target) user, a share-link visitor's self-call is refused, and the service's refusals
 * reach the caller with their status and sentence.
 */
import express from 'express';
import request from 'supertest';

let currentUser: any = { userId: 'u1', email: 'u1@acme.io', isAdmin: false };
let restriction: string | undefined;
jest.mock('../middleware/auth', () => ({
  authenticateToken: (req: any, _res: any, next: any) => {
    req.user = currentUser;
    if (restriction) req.restrictionProfile = restriction;
    next();
  },
}));

const mockRun = jest.fn();
const mockList = jest.fn();
jest.mock('../services/callListExport/callListExportService', () => {
  const actual = jest.requireActual('../services/callListExport/callListExportService');
  return { ...actual, runCallListExport: (...a: any[]) => mockRun(...a), listCallListExports: (...a: any[]) => mockList(...a) };
});
jest.mock('../services/callListExport/callListSources', () => ({ defaultCallListDeps: () => ({ fake: true }) }));
jest.mock('../services/crmAccessControl', () => ({ CRM_EDITOR_REQUIRED_MESSAGE: 'editor required' }));

import router from '../routes/callListExport';
import { CallListError } from '../services/callListExport/callListExportService';

const app = express();
app.use(express.json());
app.use('/api/crm/call-list', router);

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = { userId: 'u1', email: 'u1@acme.io', isAdmin: false };
  restriction = undefined;
});

describe('POST /api/crm/call-list/export', () => {
  it('exports as the caller, passing only sequenceId/listIds', async () => {
    mockRun.mockResolvedValue({ exportId: 'x', files: [] });
    const res = await request(app).post('/api/crm/call-list/export').send({ listIds: ['L1'], userId: 'victim' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, export: { exportId: 'x', files: [] } });
    expect(mockRun).toHaveBeenCalledWith('u1', { sequenceId: undefined, sequenceIds: undefined, listIds: ['L1'], timeZone: undefined }, { fake: true });
  });

  it('passes several sequences and the browser time zone', async () => {
    mockRun.mockResolvedValue({ exportId: 'x', files: [] });
    await request(app).post('/api/crm/call-list/export').send({ sequenceIds: ['S1', 'S2'], timeZone: 'America/Chicago' });
    expect(mockRun).toHaveBeenCalledWith('u1', { sequenceId: undefined, sequenceIds: ['S1', 'S2'], listIds: undefined, timeZone: 'America/Chicago' }, { fake: true });
  });

  it('refuses a share-link visitor\'s call without running anything', async () => {
    restriction = 'share_link_visitor';
    const res = await request(app).post('/api/crm/call-list/export').send({ sequenceId: 'S1' });
    expect(res.status).toBe(403);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it('401 with no user', async () => {
    currentUser = undefined;
    const res = await request(app).post('/api/crm/call-list/export').send({ sequenceId: 'S1' });
    expect(res.status).toBe(401);
  });

  it.each([[403, 'forbidden', 'editor required'], [404, 'not_found', 'Lead list not found'], [400, 'nothing_to_export', 'nobody'], [422, 'too_many_contacts', 'too many'], [503, 'status_unverified', 'try again']])(
    'passes a %i refusal through', async (status, code, message) => {
      mockRun.mockRejectedValue(new CallListError(status, code, message));
      const res = await request(app).post('/api/crm/call-list/export').send({ listIds: ['L1'] });
      expect(res.status).toBe(status);
      expect(res.body).toEqual({ code, message });
    });

  it('an unexpected error is a 500 with no detail', async () => {
    mockRun.mockRejectedValue(new Error('secret internals'));
    const res = await request(app).post('/api/crm/call-list/export').send({ listIds: ['L1'] });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });
});

describe('GET /api/crm/call-list/exports', () => {
  it('lists the caller\'s own exports with the filter', async () => {
    mockList.mockResolvedValue([{ exportId: 'a' }]);
    const res = await request(app).get('/api/crm/call-list/exports?sequenceId=S1');
    expect(res.status).toBe(200);
    expect(res.body.history).toEqual([{ exportId: 'a' }]);
    expect(mockList).toHaveBeenCalledWith('u1', { sequenceId: 'S1', listId: undefined }, { fake: true });
  });
  it('refuses a share-link visitor', async () => {
    restriction = 'share_link_visitor';
    expect((await request(app).get('/api/crm/call-list/exports')).status).toBe(403);
  });
});
