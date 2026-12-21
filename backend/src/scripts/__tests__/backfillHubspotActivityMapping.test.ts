/** The one-off backfill: dry run by default (counts only, nothing written), mapped properties only (never the status), exact matching, idempotent. */
const mockListSequences = jest.fn();
jest.mock('../../services/dripSequenceDb', () => ({ dripSequenceDb: { listSequences: (...a: unknown[]) => mockListSequences(...a) } }));
jest.mock('../../services/db', () => ({ crmDb: {}, userDb: { getUserById: jest.fn() } }));
jest.mock('../../services/outreachStopStore', () => ({ ...jest.requireActual('../../services/outreachStopStore'), scopeOf: jest.fn(async () => 'user:u1') }));
const mockConfig = jest.fn();
jest.mock('../../services/hubspotActivitySettings', () => ({ ...jest.requireActual('../../services/hubspotActivitySettings'), getActivitySyncConfig: (...a: unknown[]) => mockConfig(...a) }));

import { backfill, enrollmentPeople, leadEngagementPeople, parseEmailsFile, sentMessagePeople, unionPeople } from '../backfill-hubspot-activity-mapping';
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
  expect(await backfill('u1', false, { svc, sources: { enrollments: people }, pauseMs: 0 })).toEqual({
    inputs: { perSource: { enrollments: 6, sentMessages: 0, leadEngagements: 0, emailsFile: 0 }, onlyIn: { enrollments: 6, sentMessages: 0, leadEngagements: 0, emailsFile: 0 }, union: 6, inSeveralSources: 0 },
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
  expect((await backfill('u1', true, { svc, sources: { enrollments: people }, pauseMs: 0 })).written).toBe(2);
  expect(svc.patchContactProperties).toHaveBeenCalledWith('1', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.patchContactProperties).toHaveBeenCalledWith('6', { outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.patchContactProperties).toHaveBeenCalledTimes(2);
});

it('overwrite mappings replace another value', async () => {
  mockConfig.mockResolvedValue(config({ mapping: DEFAULT_MAPPING.map((m) => ({ ...m, mode: 'overwrite' })) }));
  const svc = svcWith(contacts);
  await backfill('u1', true, { svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null });
  expect(svc.patchContactProperties).toHaveBeenCalledWith('5', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.listContactsCreatedBySource).not.toHaveBeenCalled();
});

it('the app-created report failing does not fail the run', async () => {
  const svc = svcWith(contacts, async () => { throw Object.assign(new Error('bad'), { response: { status: 400 } }); });
  expect((await backfill('u1', false, { svc, sources: { enrollments: people }, pauseMs: 0 })).createdByApp).toEqual({ sourceId: '42952843', unavailable: 'http 400' });
});

it('refuses to run without a mapping or without a chosen HubSpot account', async () => {
  mockConfig.mockResolvedValue(config({ mapping: [] }));
  await expect(backfill('u1', false, { svc: svcWith({}), sources: { enrollments: people }, pauseMs: 0 })).rejects.toThrow(/no property mapping/);
  mockConfig.mockResolvedValue(config({ hubspotAccountId: undefined }));
  await expect(backfill('u1', false, { svc: svcWith({}), sources: { enrollments: people }, pauseMs: 0 })).rejects.toThrow(/no HubSpot account chosen/);
});

// ─── Inputs: each source, then the union ────────────────────────────────

/** A DocumentClient whose query answers from pages keyed by the partition value, following ExclusiveStartKey. */
function fakeDb(pages: Record<string, any[][]>) {
  const query = jest.fn((params: any) => ({
    promise: async () => {
      const key = String(Object.values(params.ExpressionAttributeValues)[0]);
      const list = pages[key] ?? [[]];
      const i = params.ExclusiveStartKey ? Number(params.ExclusiveStartKey.i) : 0;
      return { Items: list[i] ?? [], ...(i + 1 < list.length ? { LastEvaluatedKey: { i: i + 1 } } : {}) };
    },
  }));
  return { query } as any;
}
const D = (iso: string) => Date.parse(iso);

describe('sources', () => {
  it('enrollments: emailed enrollments only, every send address (else the lead email), latest time, all pages', async () => {
    mockListSequences.mockResolvedValue([{ sequenceId: 's1' }, { sequenceId: 's2' }]);
    const db = fakeDb({
      s1: [[{ lastEmailSentAt: '2026-12-14T10:00:00Z', leadEmail: 'A@x.com' }, { leadEmail: 'never@x.com' }],
           [{ lastEmailSentAt: '2026-12-15T10:00:00Z', leadEmail: 'old@x.com', emailSends: [{ to: 'b@x.com' }] }]],
      s2: [[{ lastEmailSentAt: '2026-12-18T10:00:00Z', leadEmail: 'a@x.com' }]],
    });
    expect(await enrollmentPeople('u1', db)).toEqual(new Map([['a@x.com', D('2026-12-18T10:00:00Z')], ['b@x.com', D('2026-12-15T10:00:00Z')]]));
  });

  it('sent messages: the user\'s partition and their org\'s, only their own email sends through sendAsSender, every recipient, latest time', async () => {
    const db = fakeDb({
      'USER#u1': [[{ userId: 'u1', channel: 'email', adapter: 'sendAsSender:gmail', recipients: ['Pat <Pat@clinic.com>', 'cc@clinic.com'], sentAt: '2026-12-16T18:00:00Z' }],
                  [{ userId: 'u1', channel: 'email', adapter: 'sendAsSender:resend', recipients: ['pat@clinic.com'], sentAt: '2026-12-18T18:00:00Z' }]],
      'org-1': [[
        { userId: 'u1', channel: 'email', adapter: 'sendAsSender:gmail', recipients: ['q@clinic.com'], sentAt: '2026-12-16T19:00:00Z' },
        { userId: 'someone-else', channel: 'email', adapter: 'sendAsSender:gmail', recipients: ['not-ours@x.com'], sentAt: '2026-12-16T19:00:00Z' },
        { userId: 'u1', channel: 'linkedin', adapter: 'sendAsSender:gmail', recipients: ['li@x.com'], sentAt: '2026-12-16T19:00:00Z' },
        { userId: 'u1', channel: 'email', adapter: 'reportMailer', recipients: ['report@x.com'], sentAt: '2026-12-16T19:00:00Z' },
      ]],
    });
    const people = await sentMessagePeople('u1', db, 'org-1');
    expect(people).toEqual(new Map([['pat@clinic.com', D('2026-12-18T18:00:00Z')], ['cc@clinic.com', D('2026-12-16T18:00:00Z')], ['q@clinic.com', D('2026-12-16T19:00:00Z')]]));
    expect(db.query.mock.calls[0][0]).toMatchObject({ KeyConditionExpression: 'orgId = :o AND begins_with(sk, :p)', ExpressionAttributeValues: { ':o': 'USER#u1', ':p': 'SENT#' } });
  });

  it('lead engagements: custom.email_sent on leads of the user\'s own lists, at its createdAt', async () => {
    const crm = {
      getLeadListsByUserId: jest.fn(async () => [{ listId: 'l1' }, { listId: 'l2' }, {}]),
      getAllLeadsByListId: jest.fn(async (l: string) => l === 'l1'
        ? [{ email: 'R@x.com', engagements: [{ eventType: 'custom.email_sent', createdAt: '2026-12-15T09:00:00Z' }, { eventType: 'custom.email_sent', createdAt: '2026-11-01T09:00:00Z' }] },
           { email: 's@x.com', engagements: [{ eventType: 'status.changed', createdAt: '2026-12-14T09:00:00Z', eventData: { note: 'Batch 1 outreach dispatched Dec 14' } }] },
           { email: 'bad-address', engagements: [{ eventType: 'custom.email_sent', createdAt: '2026-12-15T09:00:00Z' }] }]
        : [{ email: 't@x.com', engagements: [{ eventType: 'custom.email_sent', eventData: { timestamp: '2026-12-15T11:00:00Z' } }] }]),
    };
    expect(await leadEngagementPeople('u1', crm)).toEqual(new Map([['r@x.com', D('2026-12-15T09:00:00Z')], ['t@x.com', D('2026-12-15T11:00:00Z')]]));
  });

  it('emails file: address with an optional month; comments and blanks ignored; bad lines reported by number', () => {
    const { dated, undated, report } = parseEmailsFile('# verified 2026-12-21\nU@x.com,2026-12\n\nv@x.com\nw@x.com,2026-13\nnot-an-email,2026-12\nx@x.com,2026-12,extra\n');
    expect(dated).toEqual(new Map([['u@x.com', D('2026-12-15T12:00:00Z')]]));
    expect(undated).toEqual(new Set(['v@x.com']));
    expect(report).toEqual({ lines: 5, withMonth: 1, withoutMonth: 1, noMonth: 0, invalidLines: [5, 6, 7] });
  });

  it('union: deduplicated by address, latest time wins, counts per source / only in / several; an undated file line takes the other sources\' month or is dropped', () => {
    const { people, inputs, noMonth } = unionPeople({
      enrollments: new Map([['a@x.com', D('2026-11-20T10:00:00Z')]]),
      sentMessages: new Map([['a@x.com', D('2026-12-16T10:00:00Z')], ['b@x.com', D('2026-12-16T10:00:00Z')]]),
      leadEngagements: new Map([['c@x.com', D('2026-12-15T10:00:00Z')]]),
      emailsFile: new Map([['d@x.com', D('2026-12-15T12:00:00Z')]]),
    }, new Set(['b@x.com', 'e@x.com']));
    expect(people).toEqual(new Map([['a@x.com', D('2026-12-16T10:00:00Z')], ['b@x.com', D('2026-12-16T10:00:00Z')], ['c@x.com', D('2026-12-15T10:00:00Z')], ['d@x.com', D('2026-12-15T12:00:00Z')]]));
    expect(inputs).toEqual({
      perSource: { enrollments: 1, sentMessages: 2, leadEngagements: 1, emailsFile: 2 },
      onlyIn: { enrollments: 0, sentMessages: 0, leadEngagements: 1, emailsFile: 1 },
      union: 4, inSeveralSources: 2,
    });
    expect(noMonth).toBe(1);
  });

  it('backfill over the union: the month is that of the latest record; the dry run reports the sources and the file', async () => {
    const svc = svcWith({ 'a@x.com': [{ id: '1', properties: { email: 'a@x.com' } }] });
    const out = await backfill('u1', true, {
      svc, pauseMs: 0, appSourceId: null,
      sources: { enrollments: new Map([['a@x.com', D('2026-11-20T10:00:00Z')]]), sentMessages: new Map([['a@x.com', D('2026-12-16T10:00:00Z')]]) },
      undated: new Set(['z@x.com']), file: { lines: 1, withMonth: 0, withoutMonth: 1, noMonth: 0, invalidLines: [] },
    });
    expect(svc.patchContactProperties).toHaveBeenCalledWith('1', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
    expect(out.inputs).toMatchObject({ union: 1, inSeveralSources: 1, perSource: { enrollments: 1, sentMessages: 1 }, file: { withoutMonth: 1, noMonth: 1 } });
  });
});
