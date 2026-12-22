/**
 * Call list export, the service: who may export what, which records feed a person's status, and what is written. Every reader is a fake (CallListDeps),
 * so the account boundaries are checked exactly: other accounts' enrollments and sent emails must never show up.
 */
import { runCallListExport, listCallListExports, CallListError, parseCallListRequest } from '../services/callListExport/callListExportService';
import type { CallListDeps, CallListHistoryEntry, ExpiryBooking } from '../services/callListExport/callListSources';
import { MAX_PEOPLE } from '../services/callListExport/callListModel';

jest.mock('../services/crmAccessControl', () => ({ CRM_EDITOR_REQUIRED_MESSAGE: 'Only the list owner, the org owner, or a listed CRM editor can do this.' }));

const CALLER = 'u-caller';

interface World {
  lists: Record<string, any>;
  leads: Record<string, any[]>;           // by listId
  sequences: any[];
  enrollments: any[];
  ledger: Record<string, any[]>;          // by partition
  orgs: Record<string, string>;
  editors: Record<string, string[]>;      // listId -> userIds that may edit besides the owner
  stops?: Map<string, { at?: string; kind: string }> | Error;
  /** The account-wide do-not-contact check, by lower-cased address (absent: not blocked). An Error makes the check fail. */
  verdicts?: Map<string, { blocked: boolean; optedOut: boolean; unsure: boolean }> | Error;
}

function makeDeps(w: World, over: Partial<CallListDeps> = {}) {
  const uploads: Array<{ filename: string; folder: string; text: string }> = [];
  const history: CallListHistoryEntry[] = [];
  const bookings: ExpiryBooking[] = [];
  const verdictCalls: Array<{ userIds: string[]; emails: string[] }> = [];
  const page = <T>(items: T[], start: unknown, size = 2) => {
    const from = typeof start === 'number' ? start : 0;
    return { items: items.slice(from, from + size), next: from + size < items.length ? from + size : undefined };
  };
  const deps: CallListDeps = {
    getSequence: async (id) => w.sequences.find((s) => s.sequenceId === id) ?? null,
    listSequences: async (userId) => w.sequences.filter((s) => s.userId === userId),
    pageSequenceEnrollments: async (id, start) => page(w.enrollments.filter((e) => e.sequenceId === id), start),
    pageOwnerEnrollments: async (userId, start) => page(w.enrollments.filter((e) => e.userId === userId), start),
    getLeadList: async (id) => w.lists[id] ?? null,
    canEditList: async (userId, list) => list.userId === userId || (w.editors[list.listId] ?? []).includes(userId),
    pageListLeads: async (id, start) => page(w.leads[id] ?? [], start, 200),
    batchGetLeads: async (listId, ids) => (w.leads[listId] ?? []).filter((l) => ids.includes(l.leadId)),
    getUserOrgId: async (id) => w.orgs[id],
    pageSentMessages: async (partition, start) => page(w.ledger[partition] ?? [], start),
    activeStops: async () => { if (w.stops instanceof Error) throw w.stops; return w.stops ?? new Map(); },
    addressVerdicts: async (userIds, emails) => {
      verdictCalls.push({ userIds, emails });
      if (w.verdicts instanceof Error) throw w.verdicts;
      return new Map(emails.map((e) => [e, (w.verdicts as Map<string, any> | undefined)?.get(e) ?? { blocked: false, optedOut: false, unsure: false }]));
    },
    scheduleExpiry: async (b) => { bookings.push(b); },
    fileKey: (folder, filename) => `${folder}/${filename}`,
    claimExport: async () => async () => undefined,
    upload: async (content, filename, folder) => { uploads.push({ filename, folder, text: content.toString('utf-8') }); return `${folder}/${filename}`; },
    downloadLink: async (caller, key) => (key.startsWith(`users/${caller}/`) ? `https://signed.example/${key}` : null),
    saveHistory: async (e) => { history.push(e); },
    listHistory: async (userId) => history.filter((h) => h.exportedBy === userId),
    now: () => Date.parse('2026-12-21T10:00:00.000Z'),
    randomId: () => 'r4nd0m',
    ...over,
  };
  return { deps, uploads, history, bookings, verdictCalls };
}

const lead = (listId: string, leadId: string, over: Record<string, any> = {}) => ({
  listId, leadId, email: `${leadId}@acme.io`, firstName: leadId, lastName: 'X', company: 'Acme', phone: '+1 415 555 0100', ...over,
});

function world(over: Partial<World> = {}): World {
  return {
    lists: { L1: { listId: 'L1', userId: CALLER, name: 'Fintech CFOs' }, L2: { listId: 'L2', userId: CALLER, name: 'Fintech CTOs' } },
    leads: { L1: [], L2: [] },
    sequences: [{ sequenceId: 'S1', userId: CALLER, name: 'Q1 outbound', steps: [{ channel: 'email' }, { channel: 'email' }], exitConditions: { onEmailEngagement: ['replied'] } }],
    enrollments: [],
    ledger: {},
    orgs: {},
    editors: {},
    ...over,
  };
}

const rowsOf = (text: string) => text.replace(/^\uFEFF/, '').trim().split('\r\n').slice(1);

describe('request validation', () => {
  it.each([[{}], [{ sequenceId: 'S1', listIds: ['L1'] }], [{ listIds: [] }], [{ listIds: ['ok', 5] }], [{ listIds: 'L1' }], [{ sequenceId: { $ne: 1 } }]])('refuses %j', (body) => {
    expect(() => parseCallListRequest(body as any)).toThrow(CallListError);
  });
  it('refuses more than 25 lists', () => {
    expect(() => parseCallListRequest({ listIds: Array.from({ length: 26 }, (_, i) => `L${i}`) })).toThrow(/At most 25/);
  });
});

describe('permissions', () => {
  it('refuses a sequence of another account (403) and a missing one (404)', async () => {
    const w = world({ sequences: [{ sequenceId: 'S9', userId: 'u-other', name: 'theirs' }] });
    await expect(runCallListExport(CALLER, { sequenceId: 'S9' }, makeDeps(w).deps)).rejects.toMatchObject({ status: 403 });
    await expect(runCallListExport(CALLER, { sequenceId: 'nope' }, makeDeps(w).deps)).rejects.toMatchObject({ status: 404 });
  });
  it('refuses the whole export when one list is not editable (403) or missing (404), and reads no leads', async () => {
    const w = world({ lists: { L1: { listId: 'L1', userId: CALLER, name: 'mine' }, L3: { listId: 'L3', userId: 'u-other', name: 'theirs' } }, leads: { L1: [lead('L1', 'a')], L3: [lead('L3', 'z')] } });
    const read = jest.fn();
    const { deps } = makeDeps(w, { pageListLeads: read });
    await expect(runCallListExport(CALLER, { listIds: ['L1', 'L3'] }, deps)).rejects.toMatchObject({ status: 403, message: expect.stringContaining('CRM editor') });
    await expect(runCallListExport(CALLER, { listIds: ['L1', 'L404'] }, deps)).rejects.toMatchObject({ status: 404 });
    expect(read).not.toHaveBeenCalled();
  });
  it('a CRM editor of a teammate list may export it; the list owner\'s enrollments then count', async () => {
    const w = world({
      lists: { T1: { listId: 'T1', userId: 'u-mate', name: 'Teammate list' } },
      leads: { T1: [lead('T1', 'p1')] },
      editors: { T1: [CALLER] },
      sequences: [{ sequenceId: 'SM', userId: 'u-mate', name: 'Mate seq', steps: [] }],
      enrollments: [{ enrollmentId: 'e1', userId: 'u-mate', sequenceId: 'SM', listId: 'T1', leadId: 'p1', leadEmail: 'p1@acme.io', status: 'completed', lastEmailSentAt: '2026-12-01T00:00:00.000Z' }],
    });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['T1'] }, deps);
    expect(res.callListCount).toBe(1);
    // The teammate's sequence counts for the status, but its name is theirs: not shown.
    expect(rowsOf(uploads[0].text)[0]).toContain("A teammate's sequence");
    expect(rowsOf(uploads[0].text)[0]).not.toContain('Mate seq');
  });
  it('never reads another account\'s enrollments or sent emails, even for the same address', async () => {
    const w = world({
      leads: { L1: [lead('L1', 'p1')], L2: [] },
      sequences: [{ sequenceId: 'S1', userId: CALLER, name: 'Mine', steps: [] }, { sequenceId: 'SX', userId: 'u-stranger', name: 'Stranger seq', steps: [] }],
      enrollments: [{ enrollmentId: 'ex', userId: 'u-stranger', sequenceId: 'SX', listId: 'LX', leadId: 'q', leadEmail: 'p1@acme.io', status: 'unsubscribed', lastEmailSentAt: '2026-12-01T00:00:00.000Z' }],
      orgs: { [CALLER]: 'org-1' },
      ledger: { 'org-1': [{ channel: 'email', userId: 'u-teammate-not-owner', recipients: ['P1@acme.io'], sentAt: '2026-12-02T00:00:00.000Z', providerId: 'm1' }] },
    });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res.byStatus.not_emailed).toBe(1);
    expect(uploads[0].text).not.toContain('Stranger seq');
  });
});

describe('rows and statuses', () => {
  it('merges duplicates across lists into one row and splits opted-out people into the second file', async () => {
    const w = world({
      leads: {
        L1: [lead('L1', 'ana', { email: 'Ana@acme.io', phone: '' }), lead('L1', 'bob', { contactStatus: 'unsubscribed', contactStatusReason: 'opted-out' })],
        L2: [lead('L2', 'ana2', { email: 'ana@acme.io', phone: '+44 20 7946 0000', firstName: '' }), lead('L2', 'cy', { contactStatus: 'do-not-contact', contactStatusReason: 'bounced' })],
      },
    });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1', 'L2'] }, deps);
    expect(res).toMatchObject({ callListCount: 2, doNotContactCount: 1 });
    const call = rowsOf(uploads.find((u) => u.filename.includes('call_list'))!.text);
    const ana = call.find((r) => r.includes('Ana@acme.io'))!;
    expect(ana).toContain('"Fintech CFOs; Fintech CTOs"');
    expect(ana).toContain(`"+44 20 7946 0000"`); // the phone from the second copy, as written (a phone number cannot run a formula)
    expect(call.find((r) => r.includes('cy@acme.io'))).toContain('Bounced – do not email');
    const dnc = rowsOf(uploads.find((u) => u.filename.includes('do_not_contact'))!.text);
    expect(dnc).toHaveLength(1);
    expect(dnc[0]).toContain('bob@acme.io');
    expect(res.files.map((f) => f.kind)).toEqual(['call_list', 'do_not_contact']);
  });

  it('sequence export: lead deleted after enrollment, list deleted, and leads in lists the caller can no longer edit', async () => {
    const w = world({
      lists: { L1: { listId: 'L1', userId: CALLER, name: 'Mine' }, LT: { listId: 'LT', userId: 'u-mate', name: 'Not shared any more' } },
      leads: { L1: [lead('L1', 'kept')], LT: [lead('LT', 'hidden')] },
      enrollments: [
        { enrollmentId: 'e1', userId: CALLER, sequenceId: 'S1', listId: 'L1', leadId: 'kept', leadEmail: 'kept@acme.io', status: 'active', currentStep: 0, nextSendAt: '2026-12-23T09:00:00.000Z' },
        { enrollmentId: 'e2', userId: CALLER, sequenceId: 'S1', listId: 'L1', leadId: 'deleted', leadEmail: 'deleted@acme.io', status: 'completed', lastEmailSentAt: '2026-11-02T00:00:00.000Z' },
        { enrollmentId: 'e3', userId: CALLER, sequenceId: 'S1', listId: 'LGONE', leadId: 'x', leadEmail: 'orphan@acme.io', status: 'exited', exitReason: 'manual' },
        { enrollmentId: 'e4', userId: CALLER, sequenceId: 'S1', listId: 'LT', leadId: 'hidden', leadEmail: 'hidden@acme.io', status: 'active', nextSendAt: '2026-12-23T09:00:00.000Z' },
        { enrollmentId: 'claim#e1', userId: CALLER, sequenceId: 'S1' },
      ],
    });
    const { deps, uploads } = makeDeps(w, {
      pageSequenceEnrollments: async (id, start) => ({ items: w.enrollments.filter((e) => e.sequenceId === id && !String(e.enrollmentId).startsWith('claim#')), next: start ? undefined : undefined }),
    });
    const res = await runCallListExport(CALLER, { sequenceId: 'S1' }, deps);
    expect(res.skipped.noAccess).toBe(1);
    expect(res.notes.join(' ')).toContain('lists you can no longer edit');
    const call = rowsOf(uploads[0].text);
    expect(call).toHaveLength(3);
    expect(call.find((r) => r.includes('kept@acme.io'))).toContain('Waiting for first email – scheduled 2026-12-23');
    expect(call.find((r) => r.includes('deleted@acme.io'))).toContain('No longer in your CRM');
    expect(call.find((r) => r.includes('deleted@acme.io'))).toContain('"Emailed – last 2026-11-02"');
    expect(call.find((r) => r.includes('orphan@acme.io'))).toBeDefined();
    expect(uploads[0].text).not.toContain('hidden@acme.io');
    expect(res.source).toEqual({ type: 'sequences', sequenceIds: ['S1'], names: ['Q1 outbound'] });
  });

  it('an enrollment whose sequence was deleted is named "(deleted sequence)" and its sends count', async () => {
    const w = world({
      leads: { L1: [lead('L1', 'p1')], L2: [] },
      enrollments: [{ enrollmentId: 'e1', userId: CALLER, sequenceId: 'S-GONE', listId: 'L1', leadId: 'p1', leadEmail: 'p1@acme.io', status: 'completed', lastEmailSentAt: '2026-12-03T00:00:00.000Z' }],
    });
    const { deps, uploads } = makeDeps(w);
    await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    const row = rowsOf(uploads[0].text)[0];
    expect(row).toContain('(deleted sequence)');
    expect(row).toContain('Emailed – last 2026-12-03');
  });

  it('direct sends from the ledger count (case-insensitive recipient), de-duplicated against the enrollment\'s own record', async () => {
    const w = world({
      leads: { L1: [lead('L1', 'p1')], L2: [] },
      orgs: { [CALLER]: 'org-1' },
      enrollments: [{ enrollmentId: 'e1', userId: CALLER, sequenceId: 'S1', listId: 'L1', leadId: 'p1', leadEmail: 'p1@acme.io', status: 'active', currentStep: 1, nextSendAt: '2026-12-24T00:00:00.000Z', emailSends: [{ messageId: 'm1' }], lastEmailSentAt: '2026-12-10T00:00:00.000Z' }],
      ledger: {
        'org-1': [
          { channel: 'email', userId: CALLER, recipients: ['P1@ACME.io'], sentAt: '2026-12-10T00:00:00.000Z', providerId: 'm1' },
          { channel: 'email', userId: CALLER, recipients: ['p1@acme.io', 'other@x.io'], sentAt: '2026-12-15T00:00:00.000Z', providerId: 'm2' },
        ],
        [`USER#${CALLER}`]: [{ channel: 'email', userId: CALLER, recipients: ['p1@acme.io'], sentAt: '2026-11-26T00:00:00.000Z', providerId: 'm0' }],
      },
    });
    const { deps, uploads } = makeDeps(w);
    await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    const row = rowsOf(uploads[0].text)[0];
    expect(row).toContain('Emailed – last 2026-12-15, 3 emails');
    expect(row).toContain('"2026-12-24"'); // next email scheduled
  });

  it('a ledger that cannot be read lowers counts but does not stop the export, and says so', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1')], L2: [] } });
    const { deps } = makeDeps(w, { pageSentMessages: async () => { throw Object.assign(new Error('x'), { name: 'ResourceNotFoundException' }); } });
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res.notes.join(' ')).toContain('could not be read');
  });

  it('reply stops: asked-to-stop goes to the do-not-contact file; a failed read stops the export (503) and writes nothing', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1'), lead('L1', 'p2')], L2: [] }, stops: new Map([['p1@acme.io', { at: '2026-12-11T00:00:00.000Z', kind: 'asked_to_stop' }], ['p2@acme.io', { at: '2026-12-12T00:00:00.000Z', kind: 'replied' }]]) });
    const ok = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, ok.deps);
    expect(res).toMatchObject({ callListCount: 1, doNotContactCount: 1 });
    expect(rowsOf(ok.uploads[0].text)[0]).toContain('Replied – 2026-12-12, Replied');
    const failing = makeDeps({ ...w, stops: new Error('down') });
    await expect(runCallListExport(CALLER, { listIds: ['L1'] }, failing.deps)).rejects.toMatchObject({ status: 503, code: 'status_unverified' });
    expect(failing.uploads).toHaveLength(0);
  });

  it('empty result: 400 nothing_to_export, nothing written', async () => {
    const { deps, uploads } = makeDeps(world());
    await expect(runCallListExport(CALLER, { listIds: ['L1', 'L2'] }, deps)).rejects.toMatchObject({ status: 400, code: 'nothing_to_export' });
    await expect(runCallListExport(CALLER, { sequenceId: 'S1' }, deps)).rejects.toMatchObject({ status: 400 });
    expect(uploads).toHaveLength(0);
  });

  it('everyone opted out: an empty call list (header only) and the do-not-contact file', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1', { contactStatus: 'unsubscribed' })], L2: [] } });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res).toMatchObject({ callListCount: 0, doNotContactCount: 1 });
    expect(rowsOf(uploads[0].text)).toHaveLength(0);
  });
});

describe('huge lists', () => {
  it('reads every page and keeps one row per person', async () => {
    const many = Array.from({ length: 1234 }, (_, i) => lead('L1', `p${i}`));
    const w = world({ leads: { L1: many, L2: [] } });
    const reads = jest.fn();
    const { deps } = makeDeps(w);
    const inner = deps.pageListLeads;
    deps.pageListLeads = async (id, start) => { reads(); return inner(id, start); };
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res.callListCount).toBe(1234);
    expect(reads).toHaveBeenCalledTimes(7); // 200 a page
  });
  it('refuses, with a sentence, an export past the cap (never a cut-short file)', async () => {
    const many = Array.from({ length: MAX_PEOPLE + 1 }, (_, i) => ({ listId: 'L1', leadId: `p${i}`, email: `p${i}@acme.io` }));
    const { deps, uploads } = makeDeps(world({ leads: { L1: many, L2: [] } }));
    await expect(runCallListExport(CALLER, { listIds: ['L1'] }, deps)).rejects.toMatchObject({ status: 422, code: 'too_many_contacts' });
    expect(uploads).toHaveLength(0);
  });
});

describe('storage and history', () => {
  it('writes under the caller\'s private exports folder, returns signed links, and records the export without any URL', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1')], L2: [] } });
    const { deps, uploads, history } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(uploads[0].folder).toBe(`users/${CALLER}/exports/call-lists/${Date.parse('2026-12-21T10:00:00.000Z')}-r4nd0m`);
    expect(uploads[0].filename).toMatch(/^Fintech_CFOs_call_list_2026-12-21T10-00-00-000Z\.csv$/);
    expect(res.files[0].downloadUrl).toMatch(/^https:\/\/signed\.example\//);
    expect(JSON.stringify(history)).not.toMatch(/https?:/);
    expect(history[0]).toMatchObject({ exportedBy: CALLER, callListCount: 1, source: { type: 'lists', listIds: ['L1'] } });
  });

  it('history: own exports only, filtered by sequence or list, links only for keys in the caller\'s own folder', async () => {
    const entries: CallListHistoryEntry[] = [
      { exportId: 'a', exportedAt: '2026-12-21T00:00:00.000Z', exportedBy: CALLER, source: { type: 'sequences', sequenceIds: ['S0', 'S1'], names: ['Q0', 'Q1'] }, callListCount: 1, doNotContactCount: 0, files: [{ kind: 'call_list', key: `users/${CALLER}/exports/call-lists/a/x.csv`, filename: 'x.csv', rows: 1 }] },
      { exportId: 'b', exportedAt: '2026-12-20T00:00:00.000Z', exportedBy: CALLER, source: { type: 'lists', listIds: ['L1', 'L2'], names: [] }, callListCount: 2, doNotContactCount: 0, files: [{ kind: 'call_list', key: 'users/u-other/exports/call-lists/b/y.csv', filename: 'y.csv', rows: 2 }] },
      { exportId: 'c', exportedAt: '2026-12-19T00:00:00.000Z', exportedBy: 'u-other', source: { type: 'lists', listIds: ['L1'], names: [] }, callListCount: 9, doNotContactCount: 0, files: [] },
    ];
    const { deps } = makeDeps(world(), { listHistory: async () => entries });
    expect((await listCallListExports(CALLER, {}, deps)).map((e) => e.exportId)).toEqual(['a', 'b']);
    expect((await listCallListExports(CALLER, { sequenceId: 'S1' }, deps)).map((e) => e.exportId)).toEqual(['a']);
    const byList = await listCallListExports(CALLER, { listId: 'L2' }, deps);
    expect(byList.map((e) => e.exportId)).toEqual(['b']);
    expect(byList[0].files[0].downloadUrl).toBeNull();
  });

  it('a history write that fails does not lose the export', async () => {
    const { deps } = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }), { saveHistory: async () => { throw new Error('throttled'); } });
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res.files[0].downloadUrl).toBeTruthy();
    expect(res.notes.join(' ')).toContain('will not appear under previous exports');
  });
});

describe('several sequences in one export (the account owner exporting for the reps)', () => {
  const seqWorld = () => world({
    leads: { L1: [lead('L1', 'a'), lead('L1', 'b')], L2: [lead('L2', 'c')] },
    sequences: [
      { sequenceId: 'S1', userId: CALLER, name: 'Segment A', steps: [{ channel: 'email' }] },
      { sequenceId: 'S2', userId: CALLER, name: 'Segment B', steps: [{ channel: 'email' }] },
      { sequenceId: 'SX', userId: 'u-other', name: 'Theirs', steps: [] },
    ],
    enrollments: [
      { enrollmentId: 'e1', userId: CALLER, sequenceId: 'S1', listId: 'L1', leadId: 'a', leadEmail: 'a@acme.io', status: 'active', currentStep: 0, nextSendAt: '2026-12-23T09:00:00.000Z' },
      { enrollmentId: 'e2', userId: CALLER, sequenceId: 'S2', listId: 'L1', leadId: 'a', leadEmail: 'a@acme.io', status: 'active', currentStep: 0, nextSendAt: '2026-12-24T09:00:00.000Z' },
      { enrollmentId: 'e3', userId: CALLER, sequenceId: 'S2', listId: 'L2', leadId: 'c', leadEmail: 'c@acme.io', status: 'active', currentStep: 0, nextSendAt: '2026-12-24T09:00:00.000Z' },
    ],
  });
  it('one row per person across the sequences, every sequence named', async () => {
    const { deps, uploads } = makeDeps(seqWorld());
    const res = await runCallListExport(CALLER, { sequenceIds: ['S1', 'S2'] }, deps);
    expect(res.callListCount).toBe(2);
    expect(res.source).toEqual({ type: 'sequences', sequenceIds: ['S1', 'S2'], names: ['Segment A', 'Segment B'] });
    const a = rowsOf(uploads[0].text).find((r) => r.includes('a@acme.io'))!;
    expect(a).toContain('"Segment A; Segment B"');
    expect(a).toContain('scheduled 2026-12-23');
    expect(uploads[0].filename).toMatch(/^2_sequences_call_list_/);
  });
  it('one sequence of another account refuses the whole export, before anything is read', async () => {
    const read = jest.fn();
    const { deps, uploads } = makeDeps(seqWorld(), { pageSequenceEnrollments: read });
    await expect(runCallListExport(CALLER, { sequenceIds: ['S1', 'SX'] }, deps)).rejects.toMatchObject({ status: 403 });
    await expect(runCallListExport(CALLER, { sequenceIds: ['S1', 'nope'] }, deps)).rejects.toMatchObject({ status: 404 });
    expect(read).not.toHaveBeenCalled();
    expect(uploads).toHaveLength(0);
  });
  it('request shapes: sequenceIds (deduplicated, at most 25) or one sequenceId; never mixed with lists', () => {
    expect(parseCallListRequest({ sequenceIds: ['S1', 'S1', 'S2'] })).toEqual({ type: 'sequences', sequenceIds: ['S1', 'S2'] });
    expect(parseCallListRequest({ sequenceId: 'S1' })).toEqual({ type: 'sequences', sequenceIds: ['S1'] });
    expect(() => parseCallListRequest({ sequenceIds: Array.from({ length: 26 }, (_, i) => `S${i}`) })).toThrow(/At most 25 sequences/);
    expect(() => parseCallListRequest({ sequenceIds: ['S1'], listIds: ['L1'] })).toThrow(CallListError);
    expect(() => parseCallListRequest({ sequenceIds: ['S1'], sequenceId: 'S2' })).toThrow(CallListError);
    expect(() => parseCallListRequest({ sequenceIds: [] })).toThrow(CallListError);
  });
});

describe('do-not-contact across the whole account (the check every send uses)', () => {
  it('a person opted out in a list that was not exported lands in the do-not-contact file, not the call list', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1'), lead('L1', 'p2')], L2: [] }, verdicts: new Map([['p1@acme.io', { blocked: true, optedOut: true, unsure: false }]]) });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res).toMatchObject({ callListCount: 1, doNotContactCount: 1 });
    expect(uploads[0].text).not.toContain('p1@acme.io');
    expect(rowsOf(uploads[1].text)[0]).toContain('Opted out or marked do not contact in another list');
  });
  it('a bounce elsewhere keeps the person on the call list, marked bounced', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1')], L2: [] }, verdicts: new Map([['p1@acme.io', { blocked: true, optedOut: false, unsure: false }]]) });
    const { deps, uploads } = makeDeps(w);
    await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(rowsOf(uploads[0].text)[0]).toContain('Bounced – do not email');
  });
  it('unsure, or no answer for an address: kept off the call list', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1'), lead('L1', 'p2')], L2: [] }, verdicts: new Map([['p1@acme.io', { blocked: false, optedOut: false, unsure: true }]]) });
    const { deps, uploads } = makeDeps(w, { addressVerdicts: async () => new Map([['p1@acme.io', { blocked: false, optedOut: false, unsure: true }]]) });
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res).toMatchObject({ callListCount: 0, doNotContactCount: 2 });
    expect(uploads[1].text).toContain('Could not be checked against your do-not-contact records');
  });
  it('the check is asked with the caller first (so the whole organisation counts), then the list owners, for every address', async () => {
    const w = world({ lists: { T1: { listId: 'T1', userId: 'u-mate', name: 'Teammate list' } }, leads: { T1: [lead('T1', 'p1', { email: 'P1@Acme.io' })] }, editors: { T1: [CALLER] } });
    const { deps, verdictCalls } = makeDeps(w);
    await runCallListExport(CALLER, { listIds: ['T1'] }, deps);
    expect(verdictCalls).toEqual([{ userIds: [CALLER, 'u-mate'], emails: ['p1@acme.io'] }]);
  });
  it('a check that fails stops the export (503) and writes nothing', async () => {
    const w = world({ leads: { L1: [lead('L1', 'p1')], L2: [] }, verdicts: new Error('throttled') });
    const { deps, uploads, bookings } = makeDeps(w);
    await expect(runCallListExport(CALLER, { listIds: ['L1'] }, deps)).rejects.toMatchObject({ status: 503, code: 'status_unverified', message: expect.stringContaining('must not be contacted') });
    expect(uploads).toHaveLength(0);
    expect(bookings).toHaveLength(0);
  });
});

describe('dates in the caller\'s time zone', () => {
  const w = () => world({
    leads: { L1: [lead('L1', 'p1')], L2: [] },
    enrollments: [{ enrollmentId: 'e1', userId: CALLER, sequenceId: 'S1', listId: 'L1', leadId: 'p1', leadEmail: 'p1@acme.io', status: 'completed', emailSends: [{ messageId: 'm' }], lastEmailSentAt: '2026-12-10T03:30:00.000Z' }],
  });
  it('the browser zone is used for every date, and named in the notes', async () => {
    const { deps, uploads } = makeDeps(w());
    const res = await runCallListExport(CALLER, { listIds: ['L1'], timeZone: 'America/Los_Angeles' }, deps);
    expect(rowsOf(uploads[0].text)[0]).toContain('Emailed – last 2026-12-09');
    expect(res.notes).toContain('Dates are in the America/Los_Angeles time zone.');
  });
  it('no zone, or one that does not exist: UTC, and the notes say so', async () => {
    const { deps, uploads } = makeDeps(w());
    const res = await runCallListExport(CALLER, { listIds: ['L1'], timeZone: 'Nowhere/Land' }, deps);
    expect(rowsOf(uploads[0].text)[0]).toContain('Emailed – last 2026-12-10');
    expect(res.notes).toContain('Dates are in the UTC time zone.');
  });
});

describe('retention: the files are deleted 90 days after the export', () => {
  it('the deletion is booked, for the export\'s own folder, before any file is written', async () => {
    const order: string[] = [];
    const base = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }));
    const { deps } = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }), {
      scheduleExpiry: async (b) => { order.push(`book:${b.folder}`); base.bookings.push(b); },
      upload: async (_c, filename, folder) => { order.push(`upload:${filename}`); return `${folder}/${filename}`; },
    });
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    const folder = `users/${CALLER}/exports/call-lists/${Date.parse('2026-12-21T10:00:00.000Z')}-r4nd0m`;
    expect(order[0]).toBe(`book:${folder}`);
    expect(base.bookings[0]).toMatchObject({ userId: CALLER, folder, exportedAt: '2026-12-21T10:00:00.000Z', expiresAt: '2027-03-21T10:00:00.000Z' });
    expect(res.expiresAt).toBe('2027-03-21T10:00:00.000Z');
  });
  it('a booking that cannot be written: nothing is exported', async () => {
    const { deps, uploads } = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }), { scheduleExpiry: async () => { throw new Error('throttled'); } });
    await expect(runCallListExport(CALLER, { listIds: ['L1'] }, deps)).rejects.toMatchObject({ status: 503 });
    expect(uploads).toHaveLength(0);
  });
  it('an export past its retention is no longer offered in the history', async () => {
    const entry = (exportId: string, expiresAt: string): CallListHistoryEntry => ({ exportId, exportedAt: '2026-09-01T00:00:00.000Z', exportedBy: CALLER, expiresAt, source: { type: 'lists', listIds: ['L1'], names: [] }, callListCount: 1, doNotContactCount: 0, files: [] });
    const { deps } = makeDeps(world(), { listHistory: async () => [entry('old', '2026-12-01T00:00:00.000Z'), entry('live', '2027-01-01T00:00:00.000Z')] });
    expect((await listCallListExports(CALLER, {}, deps)).map((e) => e.exportId)).toEqual(['live']);
  });
});


describe('review round 1', () => {
  it('B1: a lead marked unsubscribed after it bounced (the old reason kept) is an opt-out, not a bounce', async () => {
    const w = world({ leads: { L1: [lead('L1', 'jane', { contactStatus: 'unsubscribed', contactStatusReason: 'bounced' })], L2: [] } });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res).toMatchObject({ callListCount: 0, doNotContactCount: 1 });
    expect(uploads[1].text).toContain('jane@acme.io');
  });

  it('S1: an opted-out person cannot come back through a copy with no email that shares the LinkedIn profile or the phone', async () => {
    const w = world({ leads: {
      L1: [lead('L1', 'jane', { email: 'jane@acme.io', linkedin: 'https://www.linkedin.com/in/jane-doe/', contactStatus: 'unsubscribed', contactStatusReason: 'opted-out' }),
        lead('L1', 'bob', { email: 'bob@acme.io', phone: '+1 (415) 555-0199', linkedin: '', firstName: 'Bob' })],
      L2: [lead('L2', 'jane2', { email: '', linkedin: 'linkedin.com/in/Jane-Doe?trk=x', phone: '+1 415 555 0177' }),
        lead('L2', 'bob2', { email: '', linkedin: '', phone: '415.555.0199', firstName: 'Bob' })],
    } });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1', 'L2'] }, deps);
    expect(res).toMatchObject({ callListCount: 1, doNotContactCount: 1 });
    expect(uploads[0].text).not.toContain('jane');
    expect(rowsOf(uploads[0].text)[0]).toContain('"Fintech CFOs; Fintech CTOs"'); // bob's phone-only copy joined his row
  });

  it('S1: a merged person with two addresses is checked (stops and account-wide) on both', async () => {
    const w = world({
      leads: { L1: [lead('L1', 'a', { email: 'a@acme.io', linkedin: 'linkedin.com/in/ann' })], L2: [lead('L2', 'b', { email: 'ann@home.io', linkedin: 'https://linkedin.com/in/ann' })] },
      verdicts: new Map([['ann@home.io', { blocked: true, optedOut: true, unsure: false }]]),
    });
    const { deps, verdictCalls } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1', 'L2'] }, deps);
    expect(res).toMatchObject({ callListCount: 0, doNotContactCount: 1 });
    expect(verdictCalls[0].emails.sort()).toEqual(['a@acme.io', 'ann@home.io']);
  });

  it('S5: one export at a time per caller (429), released after the export, also after a failure', async () => {
    let held = false;
    const released: string[] = [];
    const claimExport = async () => { if (held) return null; held = true; return async () => { held = false; released.push('x'); }; };
    const { deps } = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }), { claimExport });
    held = true;
    await expect(runCallListExport(CALLER, { listIds: ['L1'] }, deps)).rejects.toMatchObject({ status: 429, code: 'export_in_progress', message: expect.stringContaining('already running') });
    held = false;
    await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    await expect(runCallListExport(CALLER, { listIds: ['L404'] }, deps)).rejects.toMatchObject({ status: 404 });
    expect(released).toHaveLength(2);
    expect(held).toBe(false);
  });

  it('S5: a claim that cannot be read refuses with 503 and reads nothing', async () => {
    const read = jest.fn();
    const { deps } = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }), { claimExport: async () => { throw new Error('throttled'); }, pageListLeads: read });
    await expect(runCallListExport(CALLER, { listIds: ['L1'] }, deps)).rejects.toMatchObject({ status: 503 });
    expect(read).not.toHaveBeenCalled();
  });

  it('S5: at most a few exports run on one server at once', async () => {
    let open = 0;
    const gate: Array<() => void> = [];
    const { deps } = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }), {
      claimExport: async () => async () => undefined,
      getLeadList: async (id) => { open++; await new Promise<void>((r) => gate.push(r)); return { listId: id, userId: CALLER, name: 'x' }; },
    });
    const running = [1, 2, 3].map(() => runCallListExport(CALLER, { listIds: ['L1'] }, deps).catch(() => undefined));
    await new Promise((r) => setImmediate(r));
    await expect(runCallListExport(CALLER, { listIds: ['L1'] }, deps)).rejects.toMatchObject({ status: 429 });
    gate.forEach((r) => r());
    await Promise.all(running);
    expect(open).toBe(3);
  });

  it('S3: the booking holds the exact keys of the files, written before them', async () => {
    const { deps, bookings, uploads } = makeDeps(world({ leads: { L1: [lead('L1', 'p1'), lead('L1', 'p2', { contactStatus: 'unsubscribed' })], L2: [] } }));
    await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(bookings).toHaveLength(1);
    expect(bookings[0].keys).toEqual(uploads.map((u) => `${u.folder}/${u.filename}`));
  });

  it('S3: a key written differently from the one booked is booked again', async () => {
    const { deps, bookings } = makeDeps(world({ leads: { L1: [lead('L1', 'p1')], L2: [] } }), { upload: async (_c, filename, folder) => `${folder}/renamed-${filename}` });
    await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(bookings).toHaveLength(2);
    expect(bookings[1].keys.some((k) => k.includes('renamed-'))).toBe(true);
  });

  it('NIT1/NIT2: a lead stored as <a@b> finds its stop; a sent email to "Name <a@b>, c@d" counts for both', async () => {
    const w = world({
      leads: { L1: [lead('L1', 'p1', { email: '<P1@Acme.io>' }), lead('L1', 'p2')], L2: [] },
      stops: new Map([['p1@acme.io', { at: '2026-12-11T00:00:00.000Z', kind: 'asked_to_stop' }]]),
      orgs: { [CALLER]: 'org-1' },
      ledger: { 'org-1': [{ channel: 'email', userId: CALLER, recipients: ['"Pat Two" <P2@acme.io>, other@x.io'], sentAt: '2026-12-15T00:00:00.000Z', providerId: 'm9' }] },
    });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res).toMatchObject({ callListCount: 1, doNotContactCount: 1 });
    expect(rowsOf(uploads[0].text)[0]).toContain('Emailed – last 2026-12-15, 1 email');
  });

  it('S7: a teammate\'s sent emails date the last email but are not counted', async () => {
    const w = world({
      lists: { T1: { listId: 'T1', userId: 'u-mate', name: 'Teammate list' } }, leads: { T1: [lead('T1', 'p1')] }, editors: { T1: [CALLER] },
      orgs: { [CALLER]: 'org-1', 'u-mate': 'org-1' },
      ledger: { 'org-1': [{ channel: 'email', userId: 'u-mate', recipients: ['p1@acme.io'], sentAt: '2026-12-15T00:00:00.000Z', providerId: 'm1' }] },
    });
    const { deps, uploads } = makeDeps(w);
    await runCallListExport(CALLER, { listIds: ['T1'] }, deps);
    const row = rowsOf(uploads[0].text)[0];
    expect(row).toContain('"Emailed – last 2026-12-15"');
    expect(row).not.toContain('1 email');
  });
});


describe('review round 2', () => {
  it('B1: people who share a placeholder or company-page LinkedIn value stay separate rows', async () => {
    for (const shared of ['N/A', 'none', 'https://www.linkedin.com/', 'linkedin.com/in/', 'https://www.linkedin.com/company/acme']) {
      const w = world({ leads: { L1: [
        lead('L1', 'alice', { linkedin: shared, phone: '+1 555 111 2222', contactStatus: 'unsubscribed' }),
        lead('L1', 'bob', { linkedin: shared, phone: '+1 555 222 3333' }),
      ], L2: [] } });
      const { deps, uploads } = makeDeps(w);
      const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
      expect([shared, res.callListCount, res.doNotContactCount]).toEqual([shared, 1, 1]);
      expect(uploads[0].text).toContain('bob@acme.io');
      expect(uploads[0].text).toContain('+1 555 222 3333');
    }
  });

  it('S1: Carol (email), Dan (phone only, asked to be removed), Erin (email) on one switchboard: Dan gets his own do-not-contact row; Carol and Erin stay, with a note on the shared number', async () => {
    const w = world({ leads: { L1: [
      lead('L1', 'carol', { firstName: 'Carol', lastName: 'C', phone: '+1 800 555 0000', linkedin: '' }),
      lead('L1', 'dan', { firstName: 'Dan', lastName: 'D', email: '', linkedin: '', phone: '1-800-555-0000', contactStatus: 'do-not-contact', contactStatusReason: 'requested-removal' }),
      lead('L1', 'erin', { firstName: 'Erin', lastName: 'E', phone: '+1 800 555 0000', linkedin: '' }),
    ], L2: [] } });
    const { deps, uploads } = makeDeps(w);
    const res = await runCallListExport(CALLER, { listIds: ['L1'] }, deps);
    expect(res).toMatchObject({ callListCount: 2, doNotContactCount: 1 });
    const dnc = rowsOf(uploads[1].text);
    expect(dnc).toHaveLength(1);
    expect(dnc[0]).toMatch(/^"Dan","D"/);
    expect(dnc[0]).toContain('Asked to be removed');
    const call = rowsOf(uploads[0].text);
    expect(call.map((r) => r.slice(0, 7))).toEqual(['"Carol"', '"Erin",']);
    for (const r of call) expect(r).toContain('also belongs to someone who asked not to be contacted');
  });

  it('N2: the do-not-contact file lists every address of a merged person', async () => {
    const w = world({ leads: {
      L1: [lead('L1', 'a', { email: 'ann@acme.io', linkedin: 'linkedin.com/in/ann' })],
      L2: [lead('L2', 'b', { email: 'ann@home.io', linkedin: 'https://linkedin.com/in/ann', contactStatus: 'unsubscribed' })],
    } });
    const { deps, uploads } = makeDeps(w);
    await runCallListExport(CALLER, { listIds: ['L1', 'L2'] }, deps);
    expect(rowsOf(uploads[1].text)[0]).toContain('"ann@acme.io; ann@home.io"');
  });
});
