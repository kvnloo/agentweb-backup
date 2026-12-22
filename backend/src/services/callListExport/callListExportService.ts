/**
 * Call list export: builds one export from one or more sequences (all their enrollments) or from several lead lists, writes the call list and the
 * do-not-contact file to the caller's private storage, records the export in the caller's own history, and returns short-lived download links. The files
 * are deleted EXPORT_RETENTION_DAYS after the export (callListSources.sweepExpiredCallListExports).
 *
 * Who it is for: the account owner exports for their sales reps (several sequences at once: an account may run one per segment); a list editor may export
 * lists. Permissions are the existing CRM export's: a list must be one the caller may edit (canDestructiveCrmList); a sequence must be the caller's own
 * (the sequence routes' rule). Statuses are read in the scopes of the caller and of the owners of the lists the people are in (as group email does), and
 * never from anyone else: sent-message rows of other people in the same organisation are ignored. Do-not-contact is checked account-wide, with the same
 * check every send uses (contactGuard.leadAddressVerdicts), so a person who opted out in a list that was not exported is still left off the call list.
 */
import {
  EXPORT_RETENTION_DAYS, HISTORY_LIMIT, MAX_PEOPLE, PeopleBook, buildCsvFiles, emailKey, knownTimeZone, personKey, summarizeEnrollment, type Person,
} from './callListModel';
import type { CallListDeps, CallListHistoryEntry } from './callListSources';
import { CRM_EDITOR_REQUIRED_MESSAGE } from '../crmAccessControl';

export const MAX_LISTS = 25;
export const MAX_SEQUENCES = 25;
const MAX_ENROLLMENT_PAGES = 2000;
const MAX_LEAD_PAGES = 5000;
const MAX_LEDGER_PAGES = 500;
const BATCH_GET = 100;

export class CallListError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

export interface CallListExportRequest { sequenceId?: unknown; sequenceIds?: unknown; listIds?: unknown; timeZone?: unknown }

export interface CallListExportResult {
  exportId: string;
  exportedAt: string;
  /** When the files are deleted (EXPORT_RETENTION_DAYS after the export). */
  expiresAt: string;
  source: CallListHistoryEntry['source'];
  callListCount: number;
  doNotContactCount: number;
  byStatus: Record<string, number>;
  skipped: { noAccess: number };
  notes: string[];
  files: Array<{ kind: 'call_list' | 'do_not_contact'; filename: string; rows: number; downloadUrl: string | null }>;
}

const plainId = (v: unknown): string | null => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s && s.length <= 200 ? s : null;
};

const tooMany = () => new CallListError(422, 'too_many_contacts',
  `This export would hold more than ${MAX_PEOPLE.toLocaleString('en-US')} people, the most one call list can hold. Export fewer lists at a time.`);

const unverified = () => new CallListError(503, 'status_unverified',
  'Nothing was exported: we could not check who replied or asked us to stop. Try again in a minute.');

const incomplete = (what: string) => new CallListError(503, 'status_unverified',
  `Nothing was exported: ${what} could not be read in full, so some outreach statuses would be wrong. Try again in a minute.`);

/** Reads every page of a paged source, at most `maxPages` (past that the read is refused, never cut short). */
async function eachPage<T>(read: (start?: unknown) => Promise<{ items: T[]; next?: unknown }>, maxPages: number, onItems: (items: T[]) => void | Promise<void>, what: string): Promise<void> {
  let start: unknown;
  let pages = 0;
  do {
    if (pages >= maxPages) throw incomplete(what);
    const page = await read(start);
    await onItems(page.items ?? []);
    start = page.next;
    pages++;
  } while (start);
}

type ParsedRequest = { type: 'sequences'; sequenceIds: string[] } | { type: 'lists'; listIds: string[] };

function idList(value: unknown, what: string, max: number): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new CallListError(400, 'invalid_request', `${what} must be a non-empty list of ids.`);
  const ids = value.map(plainId);
  if (ids.some((id) => !id)) throw new CallListError(400, 'invalid_request', `Every entry of ${what} must be an id.`);
  const unique = [...new Set(ids as string[])];
  if (unique.length > max) throw new CallListError(400, 'invalid_request', `At most ${max} ${what === 'listIds' ? 'lists' : 'sequences'} can be exported at once.`);
  return unique;
}

/** Exactly one source: `sequenceIds` (or one `sequenceId`), or `listIds`. */
export function parseCallListRequest(body: CallListExportRequest | null | undefined): ParsedRequest {
  const given = (v: unknown) => v !== undefined && v !== null && v !== '';
  const sources = [given(body?.sequenceId), given(body?.sequenceIds), given(body?.listIds)].filter(Boolean).length;
  if (sources !== 1) throw new CallListError(400, 'invalid_request', 'Send one of sequenceIds or listIds (not both).');
  if (given(body!.sequenceId)) {
    const id = plainId(body!.sequenceId);
    if (!id) throw new CallListError(400, 'invalid_request', 'sequenceId must be a sequence id.');
    return { type: 'sequences', sequenceIds: [id] };
  }
  if (given(body!.sequenceIds)) return { type: 'sequences', sequenceIds: idList(body!.sequenceIds, 'sequenceIds', MAX_SEQUENCES) };
  return { type: 'lists', listIds: idList(body!.listIds, 'listIds', MAX_LISTS) };
}

const safeBase = (name: string) => (name || 'contacts').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50) || 'contacts';

export async function runCallListExport(callerId: string, body: CallListExportRequest, deps: CallListDeps): Promise<CallListExportResult> {
  const request = parseCallListRequest(body);
  const book = new PeopleBook();
  const owners = new Set<string>([callerId]);
  const byRef = new Map<string, Person>(); // `${listId}|${leadId}` -> person
  const skipped = { noAccess: 0 };
  const notes: string[] = [];
  let source: CallListHistoryEntry['source'];
  let baseName: string;

  const addLead = (lead: any, listName: string) => {
    if (book.wouldOverflow(personKey(lead?.email, lead?.linkedin, String(lead?.listId ?? ''), String(lead?.leadId ?? '')))) throw tooMany();
    const p = book.addLead(lead, listName);
    byRef.set(`${lead?.listId}|${lead?.leadId}`, p);
  };

  const timeZone = knownTimeZone(body?.timeZone) ?? 'UTC';

  if (request.type === 'sequences') {
    // Every sequence is checked before anything is read: one that is missing or not the caller's refuses the whole export.
    const chosen: any[] = [];
    for (const id of request.sequenceIds) {
      const sequence = await deps.getSequence(id);
      if (!sequence) throw new CallListError(404, 'not_found', 'Sequence not found');
      if (sequence.userId !== callerId) throw new CallListError(403, 'forbidden', 'Forbidden');
      chosen.push(sequence);
    }
    const names = chosen.map((q) => String(q.name ?? ''));
    source = { type: 'sequences', sequenceIds: request.sequenceIds, names };
    baseName = chosen.length === 1 ? names[0] || 'sequence' : `${chosen.length}_sequences`;

    // Only the ids are kept of each enrollment here; the full rows are read again with the owner's enrollments below.
    const byList = new Map<string, Array<{ leadId: string; leadEmail: string }>>();
    let count = 0;
    for (const sequenceId of request.sequenceIds) {
      await eachPage((start) => deps.pageSequenceEnrollments(sequenceId, start), MAX_ENROLLMENT_PAGES, (items) => {
        for (const e of items) {
          const listId = String(e?.listId ?? '');
          const refs = byList.get(listId) ?? [];
          refs.push({ leadId: String(e?.leadId ?? ''), leadEmail: String(e?.leadEmail ?? '') });
          byList.set(listId, refs);
          if (++count > MAX_PEOPLE * 4) throw tooMany(); // re-enrolments make rows exceed people; this bounds memory before merging
        }
      }, 'the sequence enrollments');
    }

    for (const [listId, refs] of byList) {
      const list = listId ? await deps.getLeadList(listId) : null;
      if (list && !(await deps.canEditList(callerId, list))) { skipped.noAccess += refs.length; continue; }
      const listName = list ? String(list.name ?? '') : '';
      if (list?.userId) owners.add(String(list.userId));
      const seen = new Set<string>();
      const unique = refs.filter((r) => r.leadId && !seen.has(r.leadId) && seen.add(r.leadId));
      const found = new Map<string, any>();
      if (list) {
        for (let i = 0; i < unique.length; i += BATCH_GET) {
          const leads = await deps.batchGetLeads(listId, unique.slice(i, i + BATCH_GET).map((r) => r.leadId));
          for (const lead of leads ?? []) if (lead?.listId === listId && lead?.leadId) found.set(String(lead.leadId), lead);
        }
      }
      for (const r of unique) {
        const lead = found.get(r.leadId);
        if (lead) { addLead(lead, listName); continue; }
        // The lead (or its whole list) was deleted after it was enrolled: the address the enrollment holds is all that is left.
        const key = personKey(emailKey(r.leadEmail) ? r.leadEmail : '', emailKey(r.leadEmail) ? '' : r.leadEmail, listId, r.leadId);
        if (book.wouldOverflow(key)) throw tooMany();
        byRef.set(`${listId}|${r.leadId}`, book.addMissingLead({ listId, leadId: r.leadId, leadEmail: r.leadEmail }, listName));
      }
    }
  } else {
    const lists: any[] = [];
    for (const listId of request.listIds) {
      const list = await deps.getLeadList(listId);
      if (!list) throw new CallListError(404, 'not_found', 'Lead list not found');
      if (!(await deps.canEditList(callerId, list))) throw new CallListError(403, 'forbidden', CRM_EDITOR_REQUIRED_MESSAGE);
      lists.push(list);
    }
    for (const list of lists) {
      if (list.userId) owners.add(String(list.userId));
      const listName = String(list.name ?? '');
      await eachPage((start) => deps.pageListLeads(list.listId, start), MAX_LEAD_PAGES, (items) => {
        for (const lead of items) if (lead?.listId === list.listId) addLead(lead, listName);
      }, 'the lead list');
    }
    source = { type: 'lists', listIds: request.listIds, names: lists.map((l) => String(l.name ?? '')) };
    baseName = lists.length === 1 ? String(lists[0].name ?? 'list') : `${lists.length}_lists`;
  }

  if (book.size === 0) throw new CallListError(400, 'nothing_to_export', 'There is nobody to export: no contacts were found in what you chose.');

  const ownerIds = [...owners];

  // Enrollments of every owner, matched by address (any copy of the person) or by list and lead id (a person with no address).
  const sequences = new Map<string, any>();
  for (const owner of ownerIds) for (const s of await deps.listSequences(owner)) if (s?.sequenceId && s.userId === owner) sequences.set(s.sequenceId, s);
  const seenEnrollments = new Set<string>();
  for (const owner of ownerIds) {
    await eachPage((start) => deps.pageOwnerEnrollments(owner, start), MAX_ENROLLMENT_PAGES, (items) => {
      for (const row of items) {
        const id = String(row?.enrollmentId ?? '');
        if (!id || seenEnrollments.has(id) || row?.userId !== owner) continue;
        const e = emailKey(row?.leadEmail);
        const p = (e ? book.get(`e:${e}`) : undefined) ?? byRef.get(`${row?.listId}|${row?.leadId}`);
        if (!p) continue;
        seenEnrollments.add(id);
        const summary = summarizeEnrollment(row, sequences.get(String(row?.sequenceId ?? '')));
        p.enrollments.push(summary);
        if (!p.sequences.includes(summary.sequenceName)) p.sequences.push(summary.sequenceName);
      }
    }, 'the sequence enrollments');
  }

  // Sends recorded in the sent-message ledger (since 2026-11-25), only those the caller or a list owner made. A ledger that cannot be read lowers the
  // email counts but changes no one's do-not-contact status, so the export goes on and says so.
  try {
    const partitions = new Set<string>();
    for (const owner of ownerIds) {
      const orgId = await deps.getUserOrgId(owner);
      if (orgId) partitions.add(orgId);
      partitions.add(`USER#${owner}`);
    }
    for (const partition of partitions) {
      await eachPage((start) => deps.pageSentMessages(partition, start), MAX_LEDGER_PAGES, (items) => {
        for (const row of items) {
          if (row?.channel !== 'email' || !owners.has(String(row?.userId ?? ''))) continue;
          const at = Date.parse(String(row?.sentAt ?? ''));
          if (!Number.isFinite(at)) continue;
          const id = typeof row?.providerId === 'string' && row.providerId ? row.providerId : undefined;
          const recipients: unknown[] = Array.isArray(row?.recipients) ? row.recipients : [];
          const hit = new Set<Person>();
          for (const r of recipients) {
            const p = book.get(`e:${emailKey(r)}`);
            if (p && !hit.has(p)) { hit.add(p); p.ledger.push({ at, ...(id ? { id } : {}) }); }
          }
        }
      }, 'the sent-email record');
    }
  } catch (err) {
    console.warn('[callListExport] sent-message ledger unreadable:', (err as Error)?.name ?? 'error');
    for (const p of book.all()) p.ledger = [];
    notes.push('Our record of individual emails could not be read, so email counts and dates come from sequences only and may be low.');
  }

  // Reply stops: a person who asked us to stop must never land on the call list because a read failed, so a failure stops the export.
  const emails = book.all().map((p) => emailKey(p.email)).filter(Boolean);
  let stops: Map<string, { at?: string; kind: string }>;
  try {
    stops = await deps.activeStops(ownerIds, emails);
  } catch (err) {
    console.warn('[callListExport] reply stops unreadable:', (err as Error)?.name ?? 'error');
    throw unverified();
  }
  for (const p of book.all()) {
    const stop = stops.get(emailKey(p.email));
    if (stop) {
      const at = Date.parse(String(stop.at ?? ''));
      p.stop = { at: Number.isFinite(at) ? at : undefined, kind: stop.kind };
    }
  }

  // Do-not-contact across the whole account (every copy of each address, also in lists not exported and in teammates' lists): the check every send uses.
  // The caller first, so the caller's organisation is included. A failed check stops the export, like a failed stop read: an opted-out person must never
  // reach the call list because a read failed.
  let verdicts: Map<string, { blocked: boolean; optedOut: boolean; unsure: boolean }>;
  try {
    verdicts = await deps.addressVerdicts([callerId, ...ownerIds.filter((o) => o !== callerId)], emails);
  } catch (err) {
    console.warn('[callListExport] do-not-contact check failed:', (err as Error)?.name ?? 'error');
    throw new CallListError(503, 'status_unverified', 'Nothing was exported: we could not check who must not be contacted. Try again in a minute.');
  }
  for (const p of book.all()) {
    const e = emailKey(p.email);
    if (!e) continue;
    const v = verdicts.get(e);
    // An address the check did not answer for is not assumed safe.
    if (!v) { p.verdict = { optedOut: false, bounced: false, unsure: true }; continue; }
    p.verdict = { optedOut: v.optedOut, bounced: v.blocked && !v.optedOut, unsure: v.unsure };
  }

  if (skipped.noAccess > 0) {
    notes.push(`${skipped.noAccess} enrolled contact${skipped.noAccess === 1 ? ' is' : 's are'} in lists you can no longer edit, so ${skipped.noAccess === 1 ? 'it was' : 'they were'} left out.`);
  }

  notes.push(`Dates are in the ${timeZone} time zone.`);
  const files = buildCsvFiles(book.all(), { timeZone });
  const now = deps.now();
  const exportedAt = new Date(now).toISOString();
  const exportId = `${now}-${deps.randomId()}`;
  const stamp = exportedAt.replace(/[:.]/g, '-');
  const folder = `users/${callerId}/exports/call-lists/${exportId}`;
  const base = safeBase(baseName);
  const expiresAt = new Date(now + EXPORT_RETENTION_DAYS * 86_400_000).toISOString();

  // The deletion is booked before any file is written, so no file can outlive its retention because a later write failed.
  try {
    await deps.scheduleExpiry({ userId: callerId, exportId, exportedAt, folder, expiresAt });
  } catch (err) {
    console.warn('[callListExport] expiry not booked:', (err as Error)?.name ?? 'error');
    throw new CallListError(503, 'storage_failed', 'Nothing was exported: the files could not be set up. Try again in a minute.');
  }

  const written: CallListHistoryEntry['files'] = [];
  const callName = `${base}_call_list_${stamp}.csv`;
  const callKey = await deps.upload(Buffer.from(files.callList, 'utf-8'), callName, folder);
  if (!callKey) throw new CallListError(500, 'storage_failed', 'Failed to save the call list file. Try again.');
  written.push({ kind: 'call_list', key: callKey, filename: callName, rows: files.callListRows });
  if (files.doNotContactRows > 0) {
    const dncName = `${base}_do_not_contact_${stamp}.csv`;
    const dncKey = await deps.upload(Buffer.from(files.doNotContact, 'utf-8'), dncName, folder);
    if (!dncKey) throw new CallListError(500, 'storage_failed', 'Failed to save the do-not-contact file. Try again.');
    written.push({ kind: 'do_not_contact', key: dncKey, filename: dncName, rows: files.doNotContactRows });
  }

  const entry: CallListHistoryEntry = {
    exportId, exportedAt, exportedBy: callerId, expiresAt, source: source!, callListCount: files.callListRows, doNotContactCount: files.doNotContactRows, files: written,
  };
  try {
    await deps.saveHistory(entry);
  } catch (err) {
    console.warn('[callListExport] history not saved:', (err as Error)?.name ?? 'error');
    notes.push('This export will not appear under previous exports (it could not be recorded); download it now.');
  }

  return {
    exportId, exportedAt, expiresAt, source: source!, callListCount: files.callListRows, doNotContactCount: files.doNotContactRows,
    byStatus: files.byCategory, skipped, notes,
    files: await Promise.all(written.map(async (f) => ({ kind: f.kind, filename: f.filename, rows: f.rows, downloadUrl: await deps.downloadLink(callerId, f.key, f.filename) }))),
  };
}

/** The caller's own recent exports, newest first, optionally only those of one sequence or one list, with fresh download links. */
export async function listCallListExports(callerId: string, filter: { sequenceId?: string; listId?: string }, deps: CallListDeps) {
  const now = deps.now();
  const entries = (await deps.listHistory(callerId)).filter((e) => e.exportedBy === callerId).filter((e) => {
    // Past its retention the files are deleted (or about to be): the export is no longer offered.
    if (typeof e.expiresAt === 'string' && Date.parse(e.expiresAt) <= now) return false;
    if (filter.sequenceId) return e.source?.type === 'sequences' && Array.isArray(e.source.sequenceIds) && e.source.sequenceIds.includes(filter.sequenceId);
    if (filter.listId) return e.source?.type === 'lists' && Array.isArray(e.source.listIds) && e.source.listIds.includes(filter.listId);
    return true;
  }).slice(0, HISTORY_LIMIT);
  return Promise.all(entries.map(async (e) => ({
    exportId: e.exportId, exportedAt: e.exportedAt, expiresAt: e.expiresAt, source: e.source, callListCount: e.callListCount, doNotContactCount: e.doNotContactCount,
    files: await Promise.all((e.files ?? []).map(async (f) => ({
      kind: f.kind, filename: f.filename, rows: f.rows,
      // The key was written by this server under the caller's own folder; the storage policy is asked again anyway.
      downloadUrl: typeof f.key === 'string' && f.key.startsWith(`users/${callerId}/exports/call-lists/`) ? await deps.downloadLink(callerId, f.key, f.filename) : null,
    }))),
  })));
}
