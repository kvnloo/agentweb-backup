/**
 * HubSpot activity sync admin routes: admin only; writes only from a person's own session (not a self-call, an agent or a delegate);
 * enabling validates against the portal and refuses a mapping that does not fit; Keensight's defaults are used when none is given;
 * Emma's read-only GET_STATUS works without a HubSpot connection.
 */
jest.mock('../services/db', () => ({ userDb: { getUserById: jest.fn() } }));
jest.mock('../services/outreachStopStore', () => ({ scopeOf: jest.fn(async (u: string) => `org:o-${u}`) }));
const mockGetSetting = jest.fn();
const mockSetSetting = jest.fn();
jest.mock('../services/settingsService', () => ({ settingsService: { getSettingConsistent: (...a: unknown[]) => mockGetSetting(...a), setSetting: (...a: unknown[]) => mockSetSetting(...a) } }));
jest.mock('../services/hubspotActivityStore', () => ({ ...jest.requireActual('../services/hubspotActivityStore'), pendingActivityCount: jest.fn(async () => 3) }));

import express from 'express';
import request from 'supertest';
import { isAdmin } from '../middleware/admin';
import { createAdminHubspotActivityRouter } from '../routes/adminHubspotActivitySync';
import { clearActivitySettingsCache, KEENSIGHT_MAPPING } from '../services/hubspotActivitySettings';

const leadStatus = { name: 'hs_lead_status', type: 'enumeration', readOnlyValue: false, calculated: false, archived: false, options: ['NEW', 'ATTEMPTED_TO_CONTACT', 'CONNECTED'].map((v) => ({ value: v, label: v, hidden: false })) };
const str = (name: string) => ({ name, type: 'string', readOnlyValue: false, calculated: false, archived: false, options: [] });
const portal = (defs: Record<string, any>) => ({ portalId: '244540068', grantedScopes: ['crm.objects.contacts.write'], getContactPropertyDefinition: jest.fn(async (n: string) => defs[n] ?? null) });

const fakeAuth = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
  const id = req.header('x-test-user');
  const r = req as any;
  r.user = id ? { userId: id, email: `${id}@x.test`, isAdmin: req.header('x-test-admin') === '1' } : null;
  if (req.header('x-test-selfcall') === '1') r.isSelfCall = true;
  next();
};
function appWith(createHubSpot: any = jest.fn()) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', createAdminHubspotActivityRouter({ auth: [fakeAuth, isAdmin as any], createHubSpot, userExists: async (u) => u !== 'ghost' }));
  return app;
}
const admin = { 'x-test-user': 'admin-1', 'x-test-admin': '1' };

beforeEach(() => {
  mockGetSetting.mockReset().mockResolvedValue(null);
  mockSetSetting.mockReset().mockResolvedValue({});
  clearActivitySettingsCache();
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('not an admin: refused', async () => {
  const res = await request(appWith()).get('/api/admin/hubspot-activity-sync/u1').set({ 'x-test-user': 'u1' });
  expect(res.status).toBe(403);
});

it('reads OFF by default, with the kill switch and the queue size', async () => {
  const res = await request(appWith()).get('/api/admin/hubspot-activity-sync/u1').set(admin);
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({ scope: 'org:o-u1', config: { enabled: false, mapping: [] }, killSwitch: false, pending: 3 });
});

it('an unknown user or a malformed id is refused', async () => {
  expect((await request(appWith()).get('/api/admin/hubspot-activity-sync/ghost').set(admin)).status).toBe(404);
  expect((await request(appWith()).get('/api/admin/hubspot-activity-sync/a%20b').set(admin)).status).toBe(400);
});

it('M7: enabling without a mapping writes the status only (no mapping is applied by default, Keensight\'s included); the portal is pinned', async () => {
  const create = jest.fn(async () => portal({ hs_lead_status: leadStatus, lead_source___campaign: str('lead_source___campaign'), outreach_campaign: str('outreach_campaign') }));
  const res = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true });
  expect(res.status).toBe(200);
  expect(res.body.config).toMatchObject({ enabled: true, hubspotAccountId: '244540068', timeZone: 'America/Los_Angeles', mapping: [] });
  expect(mockSetSetting).toHaveBeenCalledWith('hubspot_activity_sync:org:o-u1', expect.any(String), expect.any(String), 'admin-1@x.test');
});

it('Keensight\'s mapping set explicitly is validated against the portal and stored (fill if empty)', async () => {
  const create = jest.fn(async () => portal({ hs_lead_status: leadStatus, lead_source___campaign: str('lead_source___campaign'), outreach_campaign: str('outreach_campaign') }));
  const res = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true, mapping: KEENSIGHT_MAPPING });
  expect(res.status).toBe(200);
  expect(res.body.config.mapping).toEqual([{ property: 'lead_source___campaign', valueTemplate: 'AgentWeb', mode: 'if_empty' }, { property: 'outreach_campaign', valueTemplate: 'AgentWeb Email {Month} {YYYY}', mode: 'if_empty' }]);
});

it('M4: every answer says who the setting covers: an org-wide setting names the org, the portal and how members reach it', async () => {
  const create = jest.fn(async () => portal({ hs_lead_status: leadStatus }));
  const put = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true });
  expect(put.body.appliesTo).toMatch(/^Every member of organisation o-u1: .*HubSpot account 244540068 .*own connection to it or the organisation's shared one.*no_hubspot/);
  mockGetSetting.mockResolvedValue(null);
  const get = await request(appWith()).get('/api/admin/hubspot-activity-sync/u1').set(admin);
  expect(get.body.appliesTo).toContain('Every member of organisation o-u1');
});

it('a portal that lacks a mapped property is refused with the reason; nothing is stored', async () => {
  const create = jest.fn(async () => portal({ hs_lead_status: leadStatus, lead_source___campaign: str('lead_source___campaign') }));
  const res = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true, mapping: KEENSIGHT_MAPPING });
  expect(res.status).toBe(400);
  expect(res.body.problems).toEqual(['property_missing:outreach_campaign']);
  expect(mockSetSetting).not.toHaveBeenCalled();
});

it('several HubSpot accounts and none chosen: enabling is refused with the reason; with one chosen it is validated against that one', async () => {
  const create = jest.fn(async (_u: string, accountId?: string) => {
    if (!accountId) throw new Error('Multiple HubSpot accounts found: [agentweb.pro (ID: 245645888), argusoft.com (ID: 245815183), argusoft.com (ID: 245820641)]. Specify account_id.');
    return { ...portal({ hs_lead_status: leadStatus, lead_source___campaign: str('lead_source___campaign'), outreach_campaign: str('outreach_campaign') }), portalId: accountId };
  });
  const refused = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true });
  expect(refused.status).toBe(400);
  expect(refused.body.problems[0]).toMatch(/Multiple HubSpot accounts/);
  const ok = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true, hubspotAccountId: '245820641' });
  expect(ok.status).toBe(200);
  expect(create).toHaveBeenLastCalledWith('u1', '245820641');
  expect(ok.body.config.hubspotAccountId).toBe('245820641');
});

it('no HubSpot connected: enabling is refused', async () => {
  const create = jest.fn(async () => { throw new Error('HubSpot account not connected. Please connect your HubSpot account in Settings.'); });
  const res = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true });
  expect(res.status).toBe(400);
  expect(mockSetSetting).not.toHaveBeenCalled();
});

it('bad input is refused before anything is called', async () => {
  const create = jest.fn();
  const res = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: 'yes', timeZone: 'Mars/Base', mapping: [{ property: 'hs_lead_status', valueTemplate: 'x' }], hubspotAccountId: 'abc' });
  expect(res.status).toBe(400);
  expect(res.body.problems).toHaveLength(4);
  expect(create).not.toHaveBeenCalled();
});

it('createMissingContacts: off unless set; a boolean is stored and returned; anything else is refused', async () => {
  const create = jest.fn(async () => portal({ hs_lead_status: leadStatus }));
  const off = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true });
  expect(off.body.config.createMissingContacts).toBe(false);
  const on = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true, createMissingContacts: true });
  expect(on.status).toBe(200);
  expect(on.body.config.createMissingContacts).toBe(true);
  expect(JSON.parse(mockSetSetting.mock.calls.at(-1)[1]).createMissingContacts).toBe(true);
  const bad = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: true, createMissingContacts: 'yes' });
  expect(bad.status).toBe(400);
});

it('disabling needs no portal', async () => {
  const create = jest.fn();
  const res = await request(appWith(create)).put('/api/admin/hubspot-activity-sync/u1').set(admin).send({ enabled: false });
  expect(res.status).toBe(200);
  expect(create).not.toHaveBeenCalled();
});

it('a self-call (an agent acting with an admin token) cannot change settings or the kill switch', async () => {
  const self = { ...admin, 'x-test-selfcall': '1' };
  expect((await request(appWith()).put('/api/admin/hubspot-activity-sync/u1').set(self).send({ enabled: false })).status).toBe(403);
  expect((await request(appWith()).put('/api/admin/hubspot-activity-sync-kill-switch').set(self).send({ on: true })).status).toBe(403);
});

it('the kill switch', async () => {
  expect((await request(appWith()).put('/api/admin/hubspot-activity-sync-kill-switch').set(admin).send({ on: 'true' })).status).toBe(400);
  const res = await request(appWith()).put('/api/admin/hubspot-activity-sync-kill-switch').set(admin).send({ on: true });
  expect(res.body).toEqual({ killSwitch: true });
  expect(mockSetSetting).toHaveBeenCalledWith('hubspot_activity_sync_kill_switch', 'on', expect.any(String), 'admin-1@x.test');
});
