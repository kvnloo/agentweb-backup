/**
 * HubSpot activity sync: the rules (lead status ordering, exact matching, property plan, timeline content) and the worker end to end against a
 * stand-in HubSpot and an in-memory queue that keeps the store's conditional semantics (one admission per event, one lease at a time, one lock per person).
 */
jest.mock('../hubspotService', () => ({ HubSpotService: { create: jest.fn() } }));
jest.mock('../outreachStopStore', () => ({
  stopAddress: jest.requireActual('../outreachStopStore').stopAddress,
  scopeOf: jest.fn(async (u: string) => `user:${u}`),
}));
jest.mock('../hubspotActivitySettings', () => ({
  ...jest.requireActual('../hubspotActivitySettings'),
  getActivitySyncConfig: jest.fn(),
  getActivitySyncStatus: jest.fn(async () => ({})),
  isKillSwitchOn: jest.fn(async () => false),
  recordActivityOutcome: jest.fn(async () => undefined),
}));

// In-memory queue with the store's conditions.
const mockQueue = new Map<string, any>();
const mockLedger = new Map<string, any>();
const mockLocks = new Map<string, number>();
jest.mock('../hubspotActivityStore', () => {
  const actual = jest.requireActual('../hubspotActivityStore');
  return {
    ...actual,
    enqueueActivity: jest.fn(async (eventKey: string, payload: any) => {
      const id = actual.eventIdOf(eventKey);
      if (mockLedger.has(id)) return { admitted: false, id };
      mockLedger.set(id, { outcome: 'queued' });
      mockQueue.set(id, { id, ...payload, tries: 0, nextAttemptAt: 0 });
      return { admitted: true, id };
    }),
    claimActivity: jest.fn(async (id: string, leaseMs: number) => {
      const q = mockQueue.get(id);
      const now = Date.now();
      if (!q || q.nextAttemptAt > now || (q.claimedUntil ?? 0) >= now) return null;
      q.claimedUntil = now + leaseMs; q.tries += 1;
      return { ...q };
    }),
    saveProgress: jest.fn(async (id: string, p: any) => { const q = mockQueue.get(id); if (q) Object.assign(q, p); }),
    rescheduleActivity: jest.fn(async (id: string, next: number, why: string) => { const q = mockQueue.get(id); if (q) { q.nextAttemptAt = next; q.lastError = why; delete q.claimedUntil; } }),
    deferActivity: jest.fn(async (id: string, next: number, why: string) => { const q = mockQueue.get(id); if (q) { q.nextAttemptAt = next; q.lastError = why; q.tries -= 1; delete q.claimedUntil; } }),
    finishActivity: jest.fn(async (id: string, outcome: string, result: any) => { mockLedger.set(id, { outcome, result }); mockQueue.delete(id); }),
    dueActivities: jest.fn(async () => [...mockQueue.values()].filter((q) => q.nextAttemptAt <= Date.now() && !((q.claimedUntil ?? 0) >= Date.now())).map((q) => ({ ...q }))),
    lockPerson: jest.fn(async (scope: string, address: string) => {
      const k = `${scope}|${address}`;
      if ((mockLocks.get(k) ?? 0) > Date.now()) return null;
      mockLocks.set(k, Date.now() + 90_000);
      return async () => { mockLocks.delete(k); };
    }),
  };
});

import { HubSpotService } from '../hubspotService';
import { DEFAULT_TIME_ZONE, getActivitySyncConfig, isKillSwitchOn, recordActivityOutcome } from '../hubspotActivitySettings';
import { enqueueActivity } from '../hubspotActivityStore';
import {
  classifyFailure, decideLeadStatus, emailEngagementProperties, exactMatches, noteEngagementProperties, notifyHubSpotActivity, planContactWrite, planMappingWrite, runHubSpotActivitySweep,
  runOne, splitAddresses, validateAgainstPortal, getHubSpotActivityView, __drainHubSpotActivityForTests, __enableHubSpotActivityInJestForTests, __resetHubSpotActivityStateForTests, MAX_TRIES,
} from '../hubspotActivitySync';

const LEAD = 'pat@clinic.com';
const LEAD_STATUS_DEF = { name: 'hs_lead_status', type: 'enumeration', fieldType: 'select', readOnlyValue: false, calculated: false, archived: false,
  options: ['NEW', 'OPEN', 'IN_PROGRESS', 'OPEN_DEAL', 'UNQUALIFIED', 'ATTEMPTED_TO_CONTACT', 'CONNECTED', 'BAD_TIMING'].map((v) => ({ value: v, label: v, hidden: false })) };
const stringDef = (name: string) => ({ name, type: 'string', fieldType: 'text', readOnlyValue: false, calculated: false, archived: false, options: [] });
const enumDef = (name: string, values: string[]) => ({ name, type: 'enumeration', fieldType: 'select', readOnlyValue: false, calculated: false, archived: false, options: values.map((v) => ({ value: v.toLowerCase().replace(/\s+/g, '_'), label: v, hidden: false })) });

const CONFIG = {
  v: 1 as const, enabled: true, timeZone: 'UTC', logTimeline: true, hubspotAccountId: '244540068',
  mapping: [
    { property: 'lead_source___campaign', valueTemplate: 'AgentWeb', mode: 'if_empty' as const },
    { property: 'outreach_campaign', valueTemplate: 'AgentWeb Email {Month} {YYYY}', mode: 'if_empty' as const },
  ],
};

type Contact = { id: string; properties: Record<string, any> };
function fakeHubSpot(contacts: Contact[], defs: Record<string, any> = {}) {
  const allDefs: Record<string, any> = { hs_lead_status: LEAD_STATUS_DEF, lead_source___campaign: stringDef('lead_source___campaign'), outreach_campaign: stringDef('outreach_campaign'), ...defs };
  return {
    portalId: '244540068',
    grantedScopes: ['crm.objects.contacts.read', 'crm.objects.contacts.write'] as readonly string[],
    searchContactsForAddress: jest.fn(async () => contacts.map((c) => ({ id: c.id, properties: { ...c.properties } }))),
    getContactPropertyDefinition: jest.fn(async (name: string) => (name in allDefs ? allDefs[name] : null)),
    patchContactProperties: jest.fn(async (id: string, props: Record<string, string>) => { const c = contacts.find((x) => x.id === id); if (c) Object.assign(c.properties, props); }),
    createEmailEngagement: jest.fn(async () => 'email-1'),
    createNoteEngagement: jest.fn(async () => 'note-1'),
    findEngagementAt: jest.fn(async () => null as string | null),
  };
}
const httpError = (status: number, headers: Record<string, string> = {}, data: any = {}) => Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, response: { status, headers, data } });

const sentAt = '2027-01-15T10:00:00.000Z';
async function queue(kind: 'sent' | 'replied', key = 'k1', over: Record<string, any> = {}) {
  const { id } = await (enqueueActivity as jest.Mock)(`${kind}|user:u1|${LEAD}|${key}`, { kind, userId: 'u1', scope: 'user:u1', address: LEAD, at: sentAt, subject: 'Quick question', text: 'Hi Pat', mailbox: 'rep@keensight.com', ...over });
  return id as string;
}
const outcomeOf = (id: string) => mockLedger.get(id)?.outcome;

beforeEach(() => {
  mockQueue.clear(); mockLedger.clear(); mockLocks.clear();
  jest.clearAllMocks();
  __resetHubSpotActivityStateForTests();
  (getActivitySyncConfig as jest.Mock).mockResolvedValue(CONFIG);
  (isKillSwitchOn as jest.Mock).mockResolvedValue(false);
  for (const m of ['log', 'warn', 'error'] as const) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); __enableHubSpotActivityInJestForTests(false); });

describe('lead status ordering (never downgrade)', () => {
  it.each<[string, 'sent' | 'replied', string | null]>([
    ['', 'sent', 'ATTEMPTED_TO_CONTACT'], ['NEW', 'sent', 'ATTEMPTED_TO_CONTACT'], ['open', 'sent', 'ATTEMPTED_TO_CONTACT'],
    ['ATTEMPTED_TO_CONTACT', 'sent', null], ['CONNECTED', 'sent', null], ['IN_PROGRESS', 'sent', null], ['OPEN_DEAL', 'sent', null],
    ['UNQUALIFIED', 'sent', null], ['BAD_TIMING', 'sent', null], ['SOME_CUSTOM_STAGE', 'sent', null],
    ['', 'replied', 'CONNECTED'], ['NEW', 'replied', 'CONNECTED'], ['ATTEMPTED_TO_CONTACT', 'replied', 'CONNECTED'],
    ['CONNECTED', 'replied', null], ['IN_PROGRESS', 'replied', null], ['OPEN_DEAL', 'replied', null], ['UNQUALIFIED', 'replied', null], ['BAD_TIMING', 'replied', null], ['SOME_CUSTOM_STAGE', 'replied', null],
  ])('%s + %s -> %s', (current, kind, expected) => expect(decideLeadStatus(kind, current)).toBe(expected));
});

describe('matching', () => {
  it('matches the primary email or an additional email exactly, case-insensitively', () => {
    const c = [
      { id: '1', properties: { email: 'Pat@Clinic.com' } },
      { id: '2', properties: { email: 'other@x.com', hs_additional_emails: 'a@b.com;PAT@clinic.com' } },
      { id: '3', properties: { email: 'patrick@clinic.com', hs_additional_emails: 'xpat@clinic.com' } }, // fuzzy search hit, not a match
    ];
    expect(exactMatches(c, LEAD).map((x) => x.id)).toEqual(['1', '2']);
  });

  it('splits display-name and list forms into plain addresses', () => {
    expect(splitAddresses(['Pat <pat@clinic.com>, b@x.com', ['c@y.com;d@z.com']])).toEqual(['pat@clinic.com', 'b@x.com', 'c@y.com', 'd@z.com']);
  });
});

describe('property plan', () => {
  const defs = (over: Record<string, any> = {}) => new Map<string, any>(Object.entries({ hs_lead_status: LEAD_STATUS_DEF, lead_source___campaign: stringDef('lead_source___campaign'), outreach_campaign: stringDef('outreach_campaign'), ...over }));
  const at = new Date(sentAt);

  it('a send writes Attempted to contact, the lead source and this month\'s campaign', () => {
    expect(planContactWrite('sent', { hs_lead_status: 'NEW' }, defs(), CONFIG, at)).toEqual({
      properties: { hs_lead_status: 'ATTEMPTED_TO_CONTACT', lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email January 2027' }, warnings: [], skippedExisting: [],
    });
  });

  it('a reply writes only the status (never the mapping)', () => {
    expect(planContactWrite('replied', { hs_lead_status: 'ATTEMPTED_TO_CONTACT' }, defs(), CONFIG, at)).toEqual({ properties: { hs_lead_status: 'CONNECTED' }, warnings: [], skippedExisting: [] });
  });

  it('a property missing in the portal is reported and the rest is still written', () => {
    const r = planContactWrite('sent', {}, defs({ outreach_campaign: null }), CONFIG, at);
    expect(r.properties).toEqual({ hs_lead_status: 'ATTEMPTED_TO_CONTACT', lead_source___campaign: 'AgentWeb' });
    expect(r.warnings).toEqual(['property_missing:outreach_campaign']);
  });

  it('a dropdown takes the option by value or label; a value with no option is reported, not written', () => {
    const r = planContactWrite('sent', {}, defs({ lead_source___campaign: enumDef('lead_source___campaign', ['AgentWeb', 'Trade show']), outreach_campaign: enumDef('outreach_campaign', ['Penguin BDR']) }), CONFIG, at);
    expect(r.properties.lead_source___campaign).toBe('agentweb');
    expect(r.properties.outreach_campaign).toBeUndefined();
    expect(r.warnings).toEqual(['invalid_option:outreach_campaign']);
  });

  it('fill only when empty (the default): empty -> set', () => {
    expect(planMappingWrite({ lead_source___campaign: '', outreach_campaign: '  ' }, defs(), CONFIG, at))
      .toEqual({ properties: { lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email January 2027' }, warnings: [], skippedExisting: [] });
  });

  it('fill only when empty: the same value -> no write, not counted as skipped', () => {
    expect(planMappingWrite({ lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email January 2027' }, defs(), CONFIG, at))
      .toEqual({ properties: {}, warnings: [], skippedExisting: [] });
  });

  it('fill only when empty: another campaign\'s value -> untouched and counted skipped_existing (the status is still written)', () => {
    expect(planContactWrite('sent', { hs_lead_status: 'NEW', lead_source___campaign: 'Penguin Program Dec 2026', outreach_campaign: 'AgentWeb Email December' }, defs(), CONFIG, at))
      .toEqual({ properties: { hs_lead_status: 'ATTEMPTED_TO_CONTACT' }, warnings: [], skippedExisting: ['lead_source___campaign', 'outreach_campaign'] });
  });

  it('a multi-checkbox already holding another option is skipped under if_empty, merged under overwrite', () => {
    const multi = { ...enumDef('lead_source___campaign', ['AgentWeb', 'Penguin']), fieldType: 'checkbox' };
    const cfg = (mode: 'if_empty' | 'overwrite') => ({ ...CONFIG, mapping: [{ ...CONFIG.mapping[0], mode }] });
    expect(planMappingWrite({ lead_source___campaign: 'penguin' }, defs({ lead_source___campaign: multi }), cfg('if_empty'), at).skippedExisting).toEqual(['lead_source___campaign']);
    expect(planMappingWrite({ lead_source___campaign: 'penguin;agentweb' }, defs({ lead_source___campaign: multi }), cfg('if_empty'), at)).toEqual({ properties: {}, warnings: [], skippedExisting: [] });
    expect(planMappingWrite({ lead_source___campaign: 'penguin' }, defs({ lead_source___campaign: multi }), cfg('overwrite'), at).properties).toEqual({ lead_source___campaign: 'penguin;agentweb' });
  });

  it('overwrite (explicit, per mapping) replaces another value; the same value is still not sent again', () => {
    const cfg = { ...CONFIG, mapping: CONFIG.mapping.map((m) => ({ ...m, mode: 'overwrite' as const })) };
    expect(planMappingWrite({ lead_source___campaign: 'Penguin BDR', outreach_campaign: 'AgentWeb Email January 2027' }, defs(), cfg, at))
      .toEqual({ properties: { lead_source___campaign: 'AgentWeb' }, warnings: [], skippedExisting: [] });
  });

  it('the month is read in America/Los_Angeles by default: 23:30 on Dec 31 is December, 00:30 on Jan 1 is January', () => {
    const la = { ...CONFIG, timeZone: DEFAULT_TIME_ZONE };
    expect(planMappingWrite({}, defs(), la, new Date('2026-12-31T23:30:00-08:00')).properties.outreach_campaign).toBe('AgentWeb Email December 2026');
    expect(planMappingWrite({}, defs(), la, new Date('2027-01-01T00:30:00-08:00')).properties.outreach_campaign).toBe('AgentWeb Email January 2027');
  });

  it('a portal without the status option is reported', () => {
    const r = planContactWrite('replied', {}, defs({ hs_lead_status: { ...LEAD_STATUS_DEF, options: [{ value: 'NEW', label: 'New', hidden: false }] } }), CONFIG, at);
    expect(r).toEqual({ properties: {}, warnings: ['lead_status_option_missing'], skippedExisting: [] });
  });

  it('a read-only or calculated property is never written', () => {
    const r = planContactWrite('sent', {}, defs({ outreach_campaign: { ...stringDef('outreach_campaign'), readOnlyValue: true } }), CONFIG, at);
    expect(r.warnings).toEqual(['property_read_only:outreach_campaign']);
  });
});

describe('timeline content', () => {
  const item = { kind: 'replied' as const, at: sentAt, subject: 'Re: <b>hi</b>', text: 'Call me <script>alert(1)</script>\nThanks', address: LEAD, mailbox: 'rep@keensight.com' };
  it('a note escapes every value from the email and says it is an email log', () => {
    const body = noteEngagementProperties(item).hs_note_body;
    expect(body).toContain('Reply received (detected by AgentWeb)');
    expect(body).not.toContain('<script>');
    expect(body).not.toContain('<b>hi</b>');
    expect(body).toContain('&lt;script&gt;');
  });
  it('an email engagement is plain text with the right direction and time', () => {
    const p = emailEngagementProperties(item);
    expect(p).toMatchObject({ hs_email_direction: 'INCOMING_EMAIL', hs_email_status: 'SENT', hs_timestamp: String(Date.parse(sentAt)) });
    expect(JSON.parse(p.hs_email_headers)).toEqual({ from: { email: LEAD }, to: [{ email: 'rep@keensight.com' }] });
    expect(emailEngagementProperties({ ...item, kind: 'sent' }).hs_email_direction).toBe('EMAIL');
  });
});

describe('failure classification', () => {
  it.each<[any, boolean, string]>([
    [httpError(429, { 'retry-after': '7' }), true, 'rate_limited'],
    [httpError(502), true, 'hubspot_unavailable'],
    [httpError(401), true, 'reconnect_required'],
    [httpError(403), false, 'scope_missing'],
    [httpError(404), false, 'contact_not_found'],
    [httpError(400), false, 'invalid_property'],
    [Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' }), true, 'network'],
    [new Error('Your HubSpot account needs to be reconnected. Go to Settings → Connected Accounts and reconnect HubSpot.'), true, 'reconnect_required'],
    [new Error('HubSpot account not connected. Please connect your HubSpot account in Settings.'), false, 'no_hubspot'],
    [new Error('Multiple HubSpot accounts found: [a, b]. Specify account_id.'), false, 'multiple_hubspot_accounts'],
  ])('%#', (err, retry, code) => expect(classifyFailure(err)).toMatchObject({ retry, code }));
  it('honours Retry-After', () => expect(classifyFailure(httpError(429, { 'retry-after': '7' })).waitMs).toBe(7000));
});

describe('the worker', () => {
  it('send: status, mapping and an email engagement on the one matching contact', async () => {
    const contact: Contact = { id: 'c1', properties: { email: LEAD, hs_lead_status: 'NEW' } };
    const hs = fakeHubSpot([contact]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const id = await queue('sent');
    expect(await runOne(id)).toBe('done');
    expect(hs.patchContactProperties).toHaveBeenCalledWith('c1', { hs_lead_status: 'ATTEMPTED_TO_CONTACT', lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email January 2027' });
    expect(hs.createEmailEngagement).toHaveBeenCalledWith('c1', expect.objectContaining({ hs_email_direction: 'EMAIL', hs_email_subject: 'Quick question' }));
    expect(hs.createNoteEngagement).not.toHaveBeenCalled();
    expect(mockQueue.has(id)).toBe(false);
    expect(recordActivityOutcome).toHaveBeenCalledWith('user:u1', 'done', expect.objectContaining({ timelineMode: 'email' }));
  });

  it('never creates a contact: none found = nothing written', async () => {
    const hs = fakeHubSpot([]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const id = await queue('sent');
    expect(await runOne(id)).toBe('contact_not_found');
    expect(hs.patchContactProperties).not.toHaveBeenCalled();
    expect(hs.createEmailEngagement).not.toHaveBeenCalled();
  });

  it('two contacts hold the address (primary and additional): nothing is written', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }, { id: 'c2', properties: { email: 'x@y.com', hs_additional_emails: LEAD } }]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const id = await queue('sent');
    expect(await runOne(id)).toBe('ambiguous_contact');
    expect(mockLedger.get(id).result).toEqual({ matches: 2 });
    expect(hs.patchContactProperties).not.toHaveBeenCalled();
  });

  it('uses exactly the HubSpot account chosen for this account (a user may have several connected)', async () => {
    (HubSpotService.create as jest.Mock).mockResolvedValue(fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]));
    (getActivitySyncConfig as jest.Mock).mockResolvedValue({ ...CONFIG, hubspotAccountId: '245820641' });
    expect(await runOne(await queue('sent'))).toBe('done');
    expect(HubSpotService.create).toHaveBeenCalledWith('u1', '245820641');
  });

  it('no HubSpot account chosen: does nothing and says so (never guesses among several)', async () => {
    const { hubspotAccountId: _drop, ...noPortal } = CONFIG;
    (getActivitySyncConfig as jest.Mock).mockResolvedValue(noPortal);
    expect(await runOne(await queue('sent'))).toBe('no_hubspot_account_chosen');
    expect(HubSpotService.create).not.toHaveBeenCalled();
  });

  it('the chosen HubSpot account was disconnected: stops with no_hubspot', async () => {
    (HubSpotService.create as jest.Mock).mockRejectedValue(new Error('HubSpot account "245820641" not found. Please reconnect your account.'));
    expect(await runOne(await queue('sent'))).toBe('no_hubspot');
  });

  it('no HubSpot connected: stops at once with no_hubspot', async () => {
    (HubSpotService.create as jest.Mock).mockRejectedValue(new Error('HubSpot account not connected. Please connect your HubSpot account in Settings.'));
    const id = await queue('sent');
    expect(await runOne(id)).toBe('no_hubspot');
    expect(mockQueue.has(id)).toBe(false);
  });

  it('a revoked grant is retried (the customer may reconnect), then fails after the last try', async () => {
    (HubSpotService.create as jest.Mock).mockRejectedValue(new Error('Your HubSpot account needs to be reconnected. Go to Settings → Connected Accounts and reconnect HubSpot.'));
    const id = await queue('sent');
    expect(await runOne(id)).toBe('retry:reconnect_required');
    expect(mockQueue.get(id).nextAttemptAt).toBeGreaterThan(Date.now());
    for (let i = 1; i < MAX_TRIES; i++) mockQueue.get(id).nextAttemptAt = 0, await runOne(id);
    expect(outcomeOf(id)).toBe('failed:reconnect_required');
  });

  it('missing contacts write scope (403 on the update): stops with scope_missing', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]);
    hs.patchContactProperties.mockRejectedValue(httpError(403, {}, { category: 'MISSING_SCOPES' }));
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const id = await queue('sent');
    expect(await runOne(id)).toBe('scope_missing');
  });

  it('email engagements refused (403): a note that is clearly an email log; the portal is remembered', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]);
    hs.createEmailEngagement.mockRejectedValue(httpError(403));
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    expect(await runOne(await queue('sent', 'a'))).toBe('done');
    expect(hs.createNoteEngagement).toHaveBeenCalledWith('c1', expect.objectContaining({ hs_note_body: expect.stringContaining('Email sent by AgentWeb') }));
    expect(recordActivityOutcome).toHaveBeenLastCalledWith('user:u1', 'done', expect.objectContaining({ timelineMode: 'note' }));
    // The next event goes straight to a note.
    expect(await runOne(await queue('sent', 'b'))).toBe('done');
    expect(hs.createEmailEngagement).toHaveBeenCalledTimes(1);
  });

  it('notes refused too: status is still written, outcome timeline_scope_missing', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD, hs_lead_status: '' } }]);
    hs.createEmailEngagement.mockRejectedValue(httpError(403));
    hs.createNoteEngagement.mockRejectedValue(httpError(403));
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    expect(await runOne(await queue('sent'))).toBe('timeline_scope_missing');
    expect(hs.patchContactProperties).toHaveBeenCalled();
  });

  it('a property missing in the portal: the status and the other property are still written, with a warning', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }], { outreach_campaign: null });
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    expect(await runOne(await queue('sent'))).toBe('done');
    expect(hs.patchContactProperties).toHaveBeenCalledWith('c1', { hs_lead_status: 'ATTEMPTED_TO_CONTACT', lead_source___campaign: 'AgentWeb' });
    expect(recordActivityOutcome).toHaveBeenCalledWith('user:u1', 'done', expect.objectContaining({ warnings: ['property_missing:outreach_campaign'] }));
  });

  it('a contact holding another campaign\'s attribution: the status is written, the attribution is not, the skip is counted in the status', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD, hs_lead_status: 'NEW', lead_source___campaign: 'Penguin BDR' } }]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    expect(await runOne(await queue('sent'))).toBe('done');
    expect(hs.patchContactProperties).toHaveBeenCalledWith('c1', { hs_lead_status: 'ATTEMPTED_TO_CONTACT', outreach_campaign: 'AgentWeb Email January 2027' });
    expect(recordActivityOutcome).toHaveBeenCalledWith('user:u1', 'done', expect.objectContaining({ skippedExisting: 1 }));
  });

  it('the portal rejects a mapped value (400): once more with the status alone', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]);
    hs.patchContactProperties.mockRejectedValueOnce(httpError(400, {}, { category: 'VALIDATION_ERROR' })).mockResolvedValueOnce(undefined);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    expect(await runOne(await queue('sent'))).toBe('done');
    expect(hs.patchContactProperties).toHaveBeenLastCalledWith('c1', { hs_lead_status: 'ATTEMPTED_TO_CONTACT' });
  });

  it('already CONNECTED: a reply writes no status but is logged; a send never moves it back', async () => {
    const contact: Contact = { id: 'c1', properties: { email: LEAD, hs_lead_status: 'CONNECTED', lead_source___campaign: 'AgentWeb', outreach_campaign: 'AgentWeb Email January 2027' } };
    const hs = fakeHubSpot([contact]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    expect(await runOne(await queue('replied', 'r1'))).toBe('done');
    expect(await runOne(await queue('sent', 's1'))).toBe('done');
    expect(hs.patchContactProperties).not.toHaveBeenCalled();
    expect(contact.properties.hs_lead_status).toBe('CONNECTED');
    expect(hs.createEmailEngagement).toHaveBeenCalledTimes(2);
  });

  it('UNQUALIFIED + a genuine reply: the status stays, the reply goes on the timeline', async () => {
    const contact: Contact = { id: 'c1', properties: { email: LEAD, hs_lead_status: 'UNQUALIFIED' } };
    const hs = fakeHubSpot([contact]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    expect(await runOne(await queue('replied', 'r1'))).toBe('done');
    expect(hs.patchContactProperties).not.toHaveBeenCalled();
    expect(hs.createEmailEngagement).toHaveBeenCalledWith('c1', expect.objectContaining({ hs_email_direction: 'INCOMING_EMAIL' }));
  });

  it('a reply before any send was logged: CONNECTED; the late send event does not move it back', async () => {
    const contact: Contact = { id: 'c1', properties: { email: LEAD, hs_lead_status: 'NEW' } };
    const hs = fakeHubSpot([contact]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const sendId = await queue('sent', 's1');
    const replyId = await queue('replied', 'r1');
    expect(await runOne(replyId)).toBe('done');
    expect(contact.properties.hs_lead_status).toBe('CONNECTED');
    expect(await runOne(sendId)).toBe('done');
    expect(contact.properties.hs_lead_status).toBe('CONNECTED');
    expect(contact.properties.outreach_campaign).toBe('AgentWeb Email January 2027'); // the mapping still lands
  });

  it('a 5xx is retried; the retry finds the timeline entry the first try created and does not log it twice', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]);
    hs.createEmailEngagement.mockRejectedValueOnce(httpError(504)); // HubSpot may have created it anyway
    hs.findEngagementAt.mockResolvedValueOnce('email-existing');
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const id = await queue('sent');
    expect(await runOne(id)).toBe('retry:hubspot_unavailable');
    expect(mockQueue.get(id)).toMatchObject({ statusDone: true, timelineAttempted: true });
    mockQueue.get(id).nextAttemptAt = 0;
    expect(await runOne(id)).toBe('done');
    expect(hs.patchContactProperties).toHaveBeenCalledTimes(1); // the status step is not redone
    expect(hs.createEmailEngagement).toHaveBeenCalledTimes(1);
    expect(mockLedger.get(id).result).toMatchObject({ timelineId: 'email-existing' });
  });

  it('429: retried after Retry-After, and that portal is paused on this instance', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]);
    hs.searchContactsForAddress.mockRejectedValueOnce(httpError(429, { 'retry-after': '40' }));
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const id = await queue('sent', 'a');
    expect(await runOne(id)).toBe('retry:rate_limited');
    expect(mockQueue.get(id).nextAttemptAt).toBeGreaterThanOrEqual(Date.now() + 39_000);
    const other = await queue('sent', 'b');
    expect(await runOne(other)).toBe('rate_limited'); // deferred without spending a try
    expect(mockQueue.get(other).tries).toBe(0);
  });

  it('the same event twice (a resend, a second instance, the next pass) is admitted once', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    const a = await (enqueueActivity as jest.Mock)(`sent|user:u1|${LEAD}|drip:e1:2`, { kind: 'sent', userId: 'u1', scope: 'user:u1', address: LEAD, at: sentAt });
    const b = await (enqueueActivity as jest.Mock)(`sent|user:u1|${LEAD}|drip:e1:2`, { kind: 'sent', userId: 'u1', scope: 'user:u1', address: LEAD, at: sentAt });
    expect([a.admitted, b.admitted]).toEqual([true, false]);
    // Two instances run it at once: one claims, the other gets nothing.
    const [r1, r2] = await Promise.all([runOne(a.id), runOne(a.id)]);
    expect([r1, r2].sort()).toEqual(['done', 'not_claimed']);
    expect(hs.createEmailEngagement).toHaveBeenCalledTimes(1);
  });

  it('a send and a reply for the same person never interleave (the lock defers the second without spending a try)', async () => {
    mockLocks.set(`user:u1|${LEAD}`, Date.now() + 60_000);
    (HubSpotService.create as jest.Mock).mockResolvedValue(fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]));
    const id = await queue('replied');
    expect(await runOne(id)).toBe('lock_busy');
    expect(mockQueue.get(id).tries).toBe(0);
  });

  it('feature switched off after queueing: finished as feature_off, nothing written', async () => {
    const hs = fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]);
    (HubSpotService.create as jest.Mock).mockResolvedValue(hs);
    (getActivitySyncConfig as jest.Mock).mockResolvedValue({ ...CONFIG, enabled: false });
    expect(await runOne(await queue('sent'))).toBe('feature_off');
    expect(HubSpotService.create).not.toHaveBeenCalled();
  });

  it('kill switch on: the event waits (not dropped, no try spent)', async () => {
    (isKillSwitchOn as jest.Mock).mockResolvedValue(true);
    const id = await queue('sent');
    expect(await runOne(id)).toBe('kill_switch');
    expect(mockQueue.get(id)).toMatchObject({ tries: 0, lastError: 'kill_switch' });
    expect(HubSpotService.create).not.toHaveBeenCalled();
  });

  it('the sweep picks up what is due', async () => {
    (HubSpotService.create as jest.Mock).mockResolvedValue(fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]));
    const id = await queue('sent');
    expect(await runHubSpotActivitySweep()).toEqual({ processed: 1 });
    expect(outcomeOf(id)).toBe('done');
  });
});

describe('the hook', () => {
  beforeEach(() => __enableHubSpotActivityInJestForTests(true));

  it('feature off: nothing is queued at all', async () => {
    (getActivitySyncConfig as jest.Mock).mockResolvedValue({ ...CONFIG, enabled: false });
    notifyHubSpotActivity({ kind: 'sent', userId: 'u1', addresses: [LEAD], dedupeKey: 'm1' });
    await __drainHubSpotActivityForTests();
    expect(enqueueActivity).not.toHaveBeenCalled();
  });

  it('kill switch on: nothing is queued', async () => {
    (isKillSwitchOn as jest.Mock).mockResolvedValue(true);
    notifyHubSpotActivity({ kind: 'sent', userId: 'u1', addresses: [LEAD], dedupeKey: 'm1' });
    await __drainHubSpotActivityForTests();
    expect(enqueueActivity).not.toHaveBeenCalled();
  });

  it('on: queues one event per lead address and processes it; the caller never waits and never sees an error', async () => {
    (HubSpotService.create as jest.Mock).mockResolvedValue(fakeHubSpot([{ id: 'c1', properties: { email: LEAD } }]));
    const ret = notifyHubSpotActivity({ kind: 'sent', userId: 'u1', addresses: `Pat <${LEAD}>, not-an-address`, dedupeKey: 'm1', html: '<p>Hello <b>Pat</b></p>', subject: 'S' });
    expect(ret).toBeUndefined();
    await __drainHubSpotActivityForTests();
    expect(enqueueActivity).toHaveBeenCalledTimes(1);
    expect((enqueueActivity as jest.Mock).mock.calls[0][1]).toMatchObject({ address: LEAD, text: expect.stringContaining('Hello Pat') });
    expect([...mockLedger.values()][0].outcome).toBe('done');
  });

  it('a storage failure is swallowed and counted', async () => {
    (enqueueActivity as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }));
    expect(() => notifyHubSpotActivity({ kind: 'replied', userId: 'u1', addresses: [LEAD], dedupeKey: 'r1' })).not.toThrow();
    await __drainHubSpotActivityForTests();
  });

  it('ignores malformed notices', async () => {
    notifyHubSpotActivity({ kind: 'sent', userId: '', addresses: [LEAD], dedupeKey: 'm1' });
    notifyHubSpotActivity({ kind: 'sent', userId: 'u1', addresses: [LEAD], dedupeKey: '' });
    notifyHubSpotActivity({ kind: 'sent', userId: 'u1', addresses: ['nope'], dedupeKey: 'm1' });
    notifyHubSpotActivity(null as any);
    await __drainHubSpotActivityForTests();
    expect(enqueueActivity).not.toHaveBeenCalled();
  });
});

describe('portal validation and the read-only view', () => {
  it('refuses a mapping the portal cannot take, naming each problem', async () => {
    const hs = fakeHubSpot([], { outreach_campaign: null, hs_lead_status: { ...LEAD_STATUS_DEF, options: [{ value: 'NEW', label: 'New', hidden: false }] } });
    const r = await validateAgainstPortal(hs as any, CONFIG);
    expect(r.problems).toEqual(['hs_lead_status has no ATTEMPTED_TO_CONTACT option', 'hs_lead_status has no CONNECTED option', 'property_missing:outreach_campaign']);
    expect(r.timeline).toBe('email_or_note_unverified');
  });

  it('accepts Keensight\'s mapping on a portal that has both properties', async () => {
    const r = await validateAgainstPortal(fakeHubSpot([]) as any, CONFIG);
    expect(r.problems).toEqual([]);
  });

  it('the view carries config and outcomes, no contact data', async () => {
    const v = await getHubSpotActivityView('u1');
    expect(v).toMatchObject({ enabled: true, paused_by_operator: false, mapping: CONFIG.mapping });
  });
});
