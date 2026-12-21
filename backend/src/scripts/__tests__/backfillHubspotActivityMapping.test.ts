/** The one-off backfill: dry run by default (counts only, nothing written), mapped properties only (never the status), exact matching, idempotent. */
jest.mock('../../services/outreachStopStore', () => ({ ...jest.requireActual('../../services/outreachStopStore'), scopeOf: jest.fn(async () => 'user:u1') }));
const mockConfig = jest.fn();
jest.mock('../../services/hubspotActivitySettings', () => ({ ...jest.requireActual('../../services/hubspotActivitySettings'), getActivitySyncConfig: (...a: unknown[]) => mockConfig(...a) }));

import { backfill } from '../backfill-hubspot-activity-mapping';
import { DEFAULT_MAPPING } from '../../services/hubspotActivitySettings';

const str = (name: string) => ({ name, type: 'string', readOnlyValue: false, calculated: false, archived: false, options: [] });
function svcWith(contacts: Record<string, Array<{ id: string; properties: any }>>) {
  return {
    getContactPropertyDefinition: jest.fn(async (n: string) => str(n)),
    searchContactsForAddress: jest.fn(async (a: string) => contacts[a] ?? []),
    patchContactProperties: jest.fn(async () => undefined),
  } as any;
}
const people = new Map([
  ['a@x.com', Date.parse('2026-12-18T15:00:00Z')],
  ['b@x.com', Date.parse('2026-12-18T15:00:00Z')],
  ['c@x.com', Date.parse('2026-12-18T15:00:00Z')],
  ['d@x.com', Date.parse('2026-12-18T15:00:00Z')],
]);
const contacts = {
  'a@x.com': [{ id: '1', properties: { email: 'a@x.com', hs_lead_status: 'NEW' } }],
  'b@x.com': [{ id: '2', properties: { email: 'b@x.com', lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' } }],
  'c@x.com': [{ id: '3', properties: { email: 'c@x.com' } }, { id: '4', properties: { email: 'z@x.com', hs_additional_emails: 'c@x.com' } }],
};

beforeEach(() => { mockConfig.mockResolvedValue({ v: 1, enabled: false, timeZone: 'UTC', logTimeline: true, mapping: DEFAULT_MAPPING, hubspotAccountId: '244540068' }); jest.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

it('dry run: counts only, writes nothing', async () => {
  const svc = svcWith(contacts);
  expect(await backfill('u1', false, { svc, people, pauseMs: 0 })).toEqual({ people: 4, matched: 2, notFound: 1, ambiguous: 1, wouldWrite: 1, written: 0, unchanged: 1, failed: 0, warnings: {} });
  expect(svc.patchContactProperties).not.toHaveBeenCalled();
});

it('apply: the mapped properties of the month of the last email, never the status', async () => {
  const svc = svcWith(contacts);
  expect((await backfill('u1', true, { svc, people, pauseMs: 0 })).written).toBe(1);
  expect(svc.patchContactProperties).toHaveBeenCalledWith('1', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
});

it('refuses to run without a mapping', async () => {
  mockConfig.mockResolvedValue({ v: 1, enabled: false, timeZone: 'UTC', logTimeline: true, mapping: [] });
  await expect(backfill('u1', false, { svc: svcWith({}), people, pauseMs: 0 })).rejects.toThrow(/no property mapping/);
});
