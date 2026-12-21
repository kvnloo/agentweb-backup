/** The one-off backfill: dry run by default (counts only, nothing written), mapped properties only (never the status), exact matching, idempotent. */
const mockListSequences = jest.fn();
jest.mock('../../services/dripSequenceDb', () => ({ dripSequenceDb: { listSequences: (...a: unknown[]) => mockListSequences(...a) } }));
jest.mock('../../services/db', () => ({ crmDb: {}, userDb: { getUserById: jest.fn() } }));
jest.mock('../../services/outreachStopStore', () => ({ ...jest.requireActual('../../services/outreachStopStore'), scopeOf: jest.fn(async () => 'user:u1') }));
const mockConfig = jest.fn();
const mockKill = jest.fn(async () => false);
jest.mock('../../services/hubspotActivitySettings', () => ({ ...jest.requireActual('../../services/hubspotActivitySettings'), getActivitySyncConfig: (...a: unknown[]) => mockConfig(...a), isKillSwitchOn: () => mockKill() }));
const mockLockContact = jest.fn();
jest.mock('../../services/hubspotActivityStore', () => ({ ...jest.requireActual('../../services/hubspotActivityStore'), lockContact: (...a: unknown[]) => mockLockContact(...a) }));
jest.mock('../../services/hubspotService', () => ({ HubSpotService: { create: jest.fn() } }));

import { backfill, companyDomainsOf, DEFAULT_UNDO_DIR, gitCheckoutOf, openUndoFile, parseUndoFile, prepareUndoDir, undoBackfill, type UndoRow, enrollmentPeople, leadEngagementPeople, onlyLeads, parseEmailsFile, sentMessagePeople, unionPeople, withoutOwn } from '../backfill-hubspot-activity-mapping';
import { KEENSIGHT_MAPPING } from '../../services/hubspotActivitySettings';

const str = (name: string) => ({ name, type: 'string', readOnlyValue: false, calculated: false, archived: false, options: [] });
function svcWith(contacts: Record<string, Array<{ id: string; properties: any }>>, appCreated: any = { contacts: [], capped: false }) {
  return {
    getContactPropertyDefinition: jest.fn(async (n: string) => str(n)),
    searchContactsForAddress: jest.fn(async (a: string) => contacts[a] ?? []),
    // The direct read: the contact as stored (tests may make search stale).
    getContactForActivity: jest.fn(async (id: string) => { const c = Object.values(contacts).flat().find((x) => x.id === id); return { id, properties: { ...(c?.properties ?? {}) } }; }),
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
const config = (over: any = {}) => ({ v: 1, enabled: false, timeZone: 'America/Los_Angeles', logTimeline: true, mapping: KEENSIGHT_MAPPING, hubspotAccountId: '244540068', ...over });

const released: string[] = [];
const undoRows: UndoRow[] = [];
beforeEach(() => {
  mockConfig.mockResolvedValue(config());
  mockKill.mockResolvedValue(false);
  released.length = 0;
  undoRows.length = 0;
  mockLockContact.mockReset().mockImplementation(async (_portal: string, id: string) => ({ release: async () => { released.push(id); } }));
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

it('dry run: counts split by would-set, skipped_existing, already set, not found, ambiguous; nothing written', async () => {
  const svc = svcWith(contacts, { contacts: [{ id: '1', addresses: ['a@x.com'] }, { id: '9', addresses: ['never@x.com'] }, { id: '8', addresses: ['other@x.com', 'F@x.com'] }], capped: false });
  expect(await backfill('u1', false, { svc, sources: { enrollments: people }, pauseMs: 0 })).toEqual({
    inputs: {
      perSource: { enrollments: 6, sentMessages: 0, leadEngagements: 0, emailsFile: 0 }, onlyIn: { enrollments: 6, sentMessages: 0, leadEngagements: 0, emailsFile: 0 }, union: 6, inSeveralSources: 0,
      excluded: { sentMessagesOtherRows: 0, sentMessagesNotALead: 0, ownMailboxOrDomain: 0 },
    },
    wouldSet: 2, skippedExisting: 1, alreadySet: 1, notFound: 1, ambiguous: 1, failed: 0, lockBusy: 0, written: 0,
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
  expect((await backfill('u1', true, { undoLog: (r: UndoRow) => undoRows.push(r), svc, sources: { enrollments: people }, pauseMs: 0 })).written).toBe(2);
  expect(svc.patchContactProperties).toHaveBeenCalledWith('1', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.patchContactProperties).toHaveBeenCalledWith('6', { outreach_campaign: 'AgentWeb Email December 2026' });
  expect(svc.patchContactProperties).toHaveBeenCalledTimes(2);
});

it('overwrite mappings replace another value', async () => {
  mockConfig.mockResolvedValue(config({ mapping: KEENSIGHT_MAPPING.map((m) => ({ ...m, mode: 'overwrite' })) }));
  const svc = svcWith(contacts);
  await backfill('u1', true, { undoLog: (r: UndoRow) => undoRows.push(r), svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null });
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
      undoLog: (r: UndoRow) => undoRows.push(r), svc, pauseMs: 0, appSourceId: null,
      sources: { enrollments: new Map([['a@x.com', D('2026-11-20T10:00:00Z')]]), sentMessages: new Map([['a@x.com', D('2026-12-16T10:00:00Z')]]) },
      undated: new Set(['z@x.com']), file: { lines: 1, withMonth: 0, withoutMonth: 1, noMonth: 0, invalidLines: [] },
    });
    expect(svc.patchContactProperties).toHaveBeenCalledWith('1', { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' });
    expect(out.inputs).toMatchObject({ union: 1, inSeveralSources: 1, perSource: { enrollments: 1, sentMessages: 1 }, file: { withoutMonth: 1, noMonth: 1 } });
  });
});

describe('S4: the sent-messages source is narrowed; the account\'s own addresses are left out', () => {
  it('sent messages count only for leads of the user\'s own lists (a Cc\'d colleague or a test send to staff is not one)', () => {
    expect(onlyLeads(new Map([['lead@clinic.com', 1], ['colleague@partner.com', 2]]), new Set(['lead@clinic.com']))).toEqual({ kept: new Map([['lead@clinic.com', 1]]), dropped: 1 });
  });

  it('own mailboxes and company domains are left out; a free-mail domain is never treated as the company\'s', () => {
    const own = { mailboxes: new Set(['rep@keensight.com', 'me@gmail.com']), domains: companyDomainsOf(['rep@keensight.com', 'me@gmail.com']) };
    expect(own.domains).toEqual(new Set(['keensight.com']));
    const r = withoutOwn(new Map([['rep@keensight.com', 1], ['nurse@keensight.com', 1], ['me@gmail.com', 1], ['patient@gmail.com', 1], ['lead@clinic.com', 1]]), own);
    expect([...r.kept.keys()]).toEqual(['patient@gmail.com', 'lead@clinic.com']);
    expect(r.dropped).toBe(3);
  });

  it('sent-message rows of others, other channels or other senders are counted as skipped', async () => {
    const db = { query: jest.fn(() => ({ promise: async () => ({ Items: [
      { userId: 'u1', channel: 'email', adapter: 'sendAsSender:gmail', recipients: ['a@x.com'], sentAt: '2026-12-16T00:00:00Z' },
      { userId: 'u2', channel: 'email', adapter: 'sendAsSender:gmail', recipients: ['b@x.com'], sentAt: '2026-12-16T00:00:00Z' },
      { userId: 'u1', channel: 'email', adapter: 'groupEmail', recipients: ['c@x.com'], sentAt: '2026-12-16T00:00:00Z' },
    ] }) })) } as any;
    const skipped = { rows: 0 };
    expect([...(await sentMessagePeople('u1', db, null, skipped)).keys()]).toEqual(['a@x.com']);
    expect(skipped.rows).toBe(2);
  });

  it('the run reports what was left out, by reason, and never writes an own address', async () => {
    const svc = svcWith({ 'rep@keensight.com': [{ id: '9', properties: { email: 'rep@keensight.com' } }], 'a@x.com': contacts['a@x.com'] });
    const out = await backfill('u1', true, {
      undoLog: (r: UndoRow) => undoRows.push(r), svc, pauseMs: 0, appSourceId: null, sources: { enrollments: new Map([['rep@keensight.com', T], ['a@x.com', T]]) },
      own: { mailboxes: new Set(['rep@keensight.com']), domains: new Set(['keensight.com']) }, excluded: { sentMessagesOtherRows: 4, sentMessagesNotALead: 7 },
    });
    expect(out.inputs.excluded).toEqual({ sentMessagesOtherRows: 4, sentMessagesNotALead: 7, ownMailboxOrDomain: 1 });
    expect(svc.patchContactProperties).toHaveBeenCalledTimes(1);
    expect(svc.patchContactProperties).toHaveBeenCalledWith('1', expect.any(Object));
  });
});

describe('M8 / B1 in the backfill: kill switch, the live sync\'s lock, the direct read', () => {
  it('--apply is refused while the kill switch is on; a dry run still reports (and takes no lock)', async () => {
    mockKill.mockResolvedValue(true);
    await expect(backfill('u1', true, { undoLog: (r: UndoRow) => undoRows.push(r), svc: svcWith(contacts), sources: { enrollments: people }, pauseMs: 0, appSourceId: null })).rejects.toThrow(/kill switch/);
    const svc = svcWith(contacts);
    expect((await backfill('u1', false, { svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null })).wouldSet).toBe(2);
    expect(svc.patchContactProperties).not.toHaveBeenCalled();
    expect(mockLockContact).not.toHaveBeenCalled();
  });

  it('--apply writes each contact under the contact lock the live sync takes, and releases it; a busy contact is skipped and counted', async () => {
    mockLockContact.mockImplementation(async (portal: string, id: string) => (id === '6' ? null : { release: async () => { released.push(id); } }));
    const svc = svcWith(contacts);
    svc.portalId = '244540068';
    const out = await backfill('u1', true, { undoLog: (r: UndoRow) => undoRows.push(r), svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null });
    expect(mockLockContact).toHaveBeenCalledWith('portal:244540068', '1', expect.any(Number));
    expect(out).toMatchObject({ written: 1, lockBusy: 1 });
    expect(svc.patchContactProperties).not.toHaveBeenCalledWith('6', expect.anything());
    expect(released).toEqual(expect.arrayContaining(['1', '2', '5']));
  });

  it('decisions come from the direct read, not the (stale) search: a value set meanwhile is not filled again', async () => {
    const svc = svcWith(contacts);
    svc.searchContactsForAddress.mockImplementation(async (a: string) => (a === 'b@x.com' ? [{ id: '2', properties: { email: 'b@x.com' } }] : (contacts as any)[a] ?? []));
    await backfill('u1', true, { undoLog: (r: UndoRow) => undoRows.push(r), svc, sources: { enrollments: new Map([['b@x.com', T]]) }, pauseMs: 0, appSourceId: null });
    expect(svc.patchContactProperties).not.toHaveBeenCalled();
  });

  it('more search results than a page: counted ambiguous, nothing written', async () => {
    const svc = svcWith(contacts);
    svc.searchContactsForAddress.mockResolvedValue(Object.assign([{ id: '1', properties: { email: 'a@x.com' } }], { truncated: true }));
    expect((await backfill('u1', true, { undoLog: (r: UndoRow) => undoRows.push(r), svc, sources: { enrollments: new Map([['a@x.com', T]]) }, pauseMs: 0, appSourceId: null })).ambiguous).toBe(1);
    expect(svc.patchContactProperties).not.toHaveBeenCalled();
  });
});

describe('decision 4: undo file and --undo', () => {
  it('--apply records every write BEFORE making it (portal, contact id, property, previous, new; no address); a dry run records nothing', async () => {
    const order: string[] = [];
    const svc = svcWith(contacts);
    svc.portalId = '244540068';
    svc.patchContactProperties.mockImplementation(async (id: string) => { order.push(`patch:${id}`); });
    await backfill('u1', true, { undoLog: (r: UndoRow) => { undoRows.push(r); order.push(`undo:${r.contactId}`); }, svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null });
    expect(undoRows).toEqual(expect.arrayContaining([
      { portal: '244540068', contactId: '1', property: 'lead_source___campaign', previous: '', value: 'AgentWeb' },
      { portal: '244540068', contactId: '1', property: 'outreach_campaign', previous: '', value: 'AgentWeb Email December 2026' },
      { portal: '244540068', contactId: '6', property: 'outreach_campaign', previous: '', value: 'AgentWeb Email December 2026' },
    ]));
    expect(undoRows).toHaveLength(3);
    expect(order.indexOf('undo:1')).toBeLessThan(order.indexOf('patch:1'));
    expect(JSON.stringify(undoRows)).not.toContain('@');
    undoRows.length = 0;
    await backfill('u1', false, { undoLog: (r: UndoRow) => undoRows.push(r), svc: svcWith(contacts), sources: { enrollments: people }, pauseMs: 0, appSourceId: null });
    expect(undoRows).toEqual([]);
  });

  it('a failing undo record stops that write (no write without its record)', async () => {
    const svc = svcWith(contacts);
    svc.portalId = '244540068';
    const out = await backfill('u1', true, { undoLog: () => { throw new Error('disk full'); }, svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null });
    expect(svc.patchContactProperties).not.toHaveBeenCalled();
    expect(out.written).toBe(0);
  });

  it('the undo file is created new, owner-only, and never overwrites one', () => {
    const fs = jest.requireActual('fs');
    const os = jest.requireActual('os');
    const path = jest.requireActual('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-undo-'));
    try {
      const file = path.join(dir, 'u.jsonl');
      const log = openUndoFile(file);
      log({ portal: '1', contactId: '2', property: 'outreach_campaign', previous: '', value: 'AgentWeb Email December 2026' });
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(parseUndoFile(fs.readFileSync(file, 'utf8'))).toEqual([{ portal: '1', contactId: '2', property: 'outreach_campaign', previous: '', value: 'AgentWeb Email December 2026' }]);
      expect(() => openUndoFile(file)).toThrow();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('a malformed or dangerous line refuses the whole file', () => {
    const good = JSON.stringify({ portal: '1', contactId: '2', property: 'outreach_campaign', previous: '', value: 'x' });
    expect(() => parseUndoFile(`${good}\nnot json`)).toThrow(/line\(s\) 2/);
    expect(() => parseUndoFile(JSON.stringify({ portal: '1', contactId: '2', property: 'hs_lead_status', previous: 'NEW', value: 'x' }))).toThrow(/line/);
    expect(() => parseUndoFile(JSON.stringify({ portal: '1', contactId: 'abc', property: 'outreach_campaign', previous: '', value: 'x' }))).toThrow(/line/);
  });

  it('--undo restores the previous value only where the contact still holds exactly what we wrote; other portals refused; dry run by default', async () => {
    const live = {
      '1': { email: 'a@x.com', lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email December 2026' },
      '6': { email: 'f@x.com', outreach_campaign: 'Edited by JC' },
    } as Record<string, Record<string, string>>;
    const svc: any = {
      portalId: '244540068',
      getContactForActivity: jest.fn(async (id: string) => { if (!live[id]) throw Object.assign(new Error('nf'), { response: { status: 404 } }); return { id, properties: { ...live[id] } }; }),
      patchContactProperties: jest.fn(async () => undefined),
    };
    const rows: UndoRow[] = [
      { portal: '244540068', contactId: '1', property: 'lead_source___campaign', previous: '', value: 'AgentWeb' },
      { portal: '244540068', contactId: '1', property: 'outreach_campaign', previous: 'AgentWeb Email November 2026', value: 'AgentWeb Email December 2026' },
      { portal: '244540068', contactId: '6', property: 'outreach_campaign', previous: '', value: 'AgentWeb Email December 2026' },
      { portal: '244540068', contactId: '77', property: 'outreach_campaign', previous: '', value: 'x' },
      { portal: '999', contactId: '1', property: 'outreach_campaign', previous: '', value: 'x' },
      { portal: '244540068', contactId: '1', property: 'firstname', previous: 'Patricia', value: 'Pat' }, // not a mapped property: refused (r2-4)
    ];
    const dry = await undoBackfill('u1', false, rows, { svc, pauseMs: 0 });
    expect(dry).toMatchObject({ rows: 6, contacts: 3, wouldRestore: 2, restored: 0, changedSince: 1, otherPortal: 1, notMapped: 1, notFound: 1 });
    expect(svc.patchContactProperties).not.toHaveBeenCalled();
    expect(mockLockContact).not.toHaveBeenCalled();
    const done = await undoBackfill('u1', true, rows, { svc, pauseMs: 0 });
    expect(done).toMatchObject({ restored: 2, changedSince: 1 });
    expect(svc.patchContactProperties).toHaveBeenCalledTimes(1);
    expect(svc.patchContactProperties).toHaveBeenCalledWith('1', { lead_source___campaign: '', outreach_campaign: 'AgentWeb Email November 2026' });
    expect(mockLockContact).toHaveBeenCalledWith('portal:244540068', '1', expect.any(Number));
  });
});

describe('r2-4: the undo file lives in a private directory outside any git checkout', () => {
  const fs = jest.requireActual('fs');
  const os = jest.requireActual('os');
  const path = jest.requireActual('path');
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hs-undo-dir-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('default is $HOME/.agentweb-hubspot-undo', () => expect(DEFAULT_UNDO_DIR).toBe(path.join(os.homedir(), '.agentweb-hubspot-undo')));

  it('a directory inside a git checkout is refused (this repo, or any parent holding .git)', () => {
    expect(gitCheckoutOf(__dirname)).not.toBeNull();
    expect(() => prepareUndoDir(path.join(__dirname, 'undo'))).toThrow(/inside a git checkout/);
    fs.mkdirSync(path.join(dir, 'repo', '.git'), { recursive: true });
    expect(() => prepareUndoDir(path.join(dir, 'repo', 'a', 'b'))).toThrow(/inside a git checkout/);
    expect(fs.existsSync(path.join(dir, 'repo', 'a'))).toBe(false); // refused before anything is created
  });

  it('r3-2: a missing directory is created 700; an existing one is never changed: used only if it is already private, else refused', () => {
    const made = prepareUndoDir(path.join(dir, 'new', 'undo'));
    expect(fs.statSync(made).mode & 0o777).toBe(0o700);
    expect(prepareUndoDir(made)).toBe(made); // existing, private, ours: used as is
    const open = path.join(dir, 'open');
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o755);
    expect(() => prepareUndoDir(open)).toThrow(/not a private \(700\) directory owned by you/);
    expect(fs.statSync(open).mode & 0o777).toBe(0o755); // untouched (e.g. --undo-dir /tmp is refused, not locked down)
    expect(() => prepareUndoDir(os.tmpdir())).toThrow(/not a private/);
  });

  it('r3-2: a symlink that points into a git checkout is refused (the real path is checked)', () => {
    const link = path.join(dir, 'link-into-repo');
    fs.symlinkSync(__dirname, link);
    expect(() => prepareUndoDir(link)).toThrow(/inside a git checkout/);
    expect(() => prepareUndoDir(path.join(link, 'not-yet', 'undo'))).toThrow(/inside a git checkout/);
    expect(fs.existsSync(path.join(__dirname, 'not-yet'))).toBe(false);
  });

  it('--apply without a recorder writes its undo file into --undo-dir (owner-only), and refuses a directory inside the repo before writing anything', async () => {
    const svc = svcWith(contacts);
    svc.portalId = '244540068';
    await expect(backfill('u1', true, { undoDir: path.join(__dirname, 'undo'), svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null })).rejects.toThrow(/inside a git checkout/);
    expect(svc.patchContactProperties).not.toHaveBeenCalled();
    const out = await backfill('u1', true, { undoDir: path.join(dir, 'u'), svc, sources: { enrollments: people }, pauseMs: 0, appSourceId: null });
    expect(path.dirname(out.undoFile!)).toBe(path.join(dir, 'u'));
    expect(fs.statSync(out.undoFile!).mode & 0o777).toBe(0o600);
    expect(parseUndoFile(fs.readFileSync(out.undoFile!, 'utf8'))).toHaveLength(3);
  });
});
