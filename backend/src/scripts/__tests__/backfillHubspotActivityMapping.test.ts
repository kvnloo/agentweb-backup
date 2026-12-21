/** The one-off backfill: dry run by default (counts only, nothing written), mapped properties only (never the status), exact matching, idempotent. */
jest.mock('../../services/outreachStopStore', () => ({ ...jest.requireActual('../../services/outreachStopStore'), scopeOf: jest.fn(async () => 'user:u1') }));
const mockConfig = jest.fn();
jest.mock('../../services/hubspotActivitySettings', () => ({ ...jest.requireActual('../../services/hubspotActivitySettings'), getActivitySyncConfig: (...a: unknown[]) => mockConfig(...a) }));

import { backfill } from '../backfill-hubspot-activity-mapping';
import { DEFAULT_MAPPING } from '../../services/hubspotActivitySettings';

const str = (name: string) => ({ name, type: 'string', readOnlyValue: false, calculated: false, archived: false, options: [] });
function svcWith(contacts: Record<string, Array<{ id: string; properties: any }>>, appCreated: any = { contacts: [], capped: false }) {
  return {
    getContactPropertyDefinition: jest.fn(async (n: string) => str(n)),
    searchContactsForAddress: jest.fn(async (a: string) => contacts[a] ?? []),
    patchContactProperties: jest.fn(async () => undefined),
    listContactsCreatedBySource: typeof appCreated === 'function' ? jest.fn(appCreated) : jest.fn(async () => appCreated),
  } as any;
}
// Last email 2026-12-18 15:00 UTC = 07:00 in Los Angeles: December.
const T = Date.parse('2026-12-18T15:00:00Z');
const people = new Map(['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com', 'f@x.com'].map((a) => [a, T]));
const contacts = {
  'a@x.com': [{ id: '1', properties: { email: 'a@x.com', hs_lead_status: 'NEW' } }],                                                              // empty -> set both
  'b@x.com': [{ id: '2', properties: { email: 'b@x.com', lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' } }], // same -> nothing
  'c@x.com': [{ id: '3', properties: { email: 'c@x.com' } }, { id: '4', properties: { email: 'z@x.com', hs_additional_emails: 'c@x.com' } }],        // ambiguous
  'e@x.com': [{ id: '5', properties: { email: 'e@x.com', lead_source___campaign: 'Penguin BDR', outreach_campaign: 'Penguin Program Dec 2026' } }],  // another campaign -> untouched
  'f@x.com': [{ id: '6', properties: { email: 'f@x.com', lead_source___campaign: 'Penguin BDR' } }],                                                  // one set, one skipped
};
const config = (over: any = {}) => ({ v: 1, enabled: false, timeZone: 'America/Los_Angeles', logTimeline: true, mapping: DEFAULT_MAPPING, hubspotAccountId: '244540068', ...over });

beforeEach(() => { mockConfig.mockResolvedValue(config()); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

it('dry run: counts split by would-set, skipped_existing, already set, not found, ambiguous; nothing written', async () => {
  const svc = svcWith(contacts, { contacts: [{ id: '1', addresses: ['a@x.com'] }, { id: '9', addresses: ['never@x.com'] }, { id: '8', addresses: ['other@x.com', 'F@x.com'] }], capped: false });
  expect(await backfill('u1', false, { svc, people, pauseMs: 0 })).toEqual({
    inputs: { emailedBySequences: 6 },
    wouldSet: 2, skippedExisting: 1, alreadySet: 1, notFound: 1, ambiguous: 1, failed: 0, written: 0,
    perProperty: {
      lead_source___campaign: { wouldSet: 1, skippedExisting: 2, alreadySet: 1 },
      outreach_campaign: { wouldSet: 2, skippedExisting: 1, alreadySet: 1 },
    },
    warnings: {},
    createdByApp: { sourceId: '42952843', total: 3, alsoEmailed: 2, neverEmailed: 1, capped: false },
  });
  expect(svc.patchContactProperties).not.toHaveBeenCalled();
  expect(svc.listContactsCreatedBySource).toHaveBeenCalledWith('42952843');
});

it('apply: fills only empty values, in the month of the last email (Los Angeles), never the status; another campaign\'s value is kept', async () => {
  const svc = svcWith(contacts);
  expect((await backfill('u1', true, { svc, people, pauseMs: 0 })).written).toBe(2);
  expect(svc.patchContactProperties).toHaveBeenCalledWith('1', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.patchContactProperties).toHaveBeenCalledWith('6', { outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.patchContactProperties).toHaveBeenCalledTimes(2);
});

it('overwrite mappings replace another value', async () => {
  mockConfig.mockResolvedValue(config({ mapping: DEFAULT_MAPPING.map((m) => ({ ...m, mode: 'overwrite' })) }));
  const svc = svcWith(contacts);
  await backfill('u1', true, { svc, people, pauseMs: 0, appSourceId: null });
  expect(svc.patchContactProperties).toHaveBeenCalledWith('5', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.listContactsCreatedBySource).not.toHaveBeenCalled();
});

it('the app-created report failing does not fail the run', async () => {
  const svc = svcWith(contacts, async () => { throw Object.assign(new Error('bad'), { response: { status: 400 } }); });
  expect((await backfill('u1', false, { svc, people, pauseMs: 0 })).createdByApp).toEqual({ sourceId: '42952843', unavailable: 'http 400' });
});

it('refuses to run without a mapping or without a chosen HubSpot account', async () => {
  mockConfig.mockResolvedValue(config({ mapping: [] }));
  await expect(backfill('u1', false, { svc: svcWith({}), people, pauseMs: 0 })).rejects.toThrow(/no property mapping/);
  mockConfig.mockResolvedValue(config({ hubspotAccountId: undefined }));
  await expect(backfill('u1', false, { svc: svcWith({}), people, pauseMs: 0 })).rejects.toThrow(/no HubSpot account chosen/);
});
