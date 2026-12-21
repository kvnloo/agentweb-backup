/**
 * Call list export: builds one export from a sequence (all its enrollments) or from several lead lists, writes the call list and the do-not-contact file
 * to the caller's private storage, records the export in the caller's own history, and returns short-lived download links.
 *
 * Permissions are the existing CRM export's: a list must be one the caller may edit (canDestructiveCrmList); a sequence must be the caller's own (the
 * sequence routes' rule). Statuses are read in the scopes of the caller and of the owners of the lists the people are in (as group email does), and never
 * from anyone else: sent-message rows of other people in the same organisation are ignored.
 */
import {
  HISTORY_LIMIT, MAX_PEOPLE, PeopleBook, buildCsvFiles, emailKey, personKey, summarizeEnrollment, type Person,
} from './callListModel';
import type { CallListDeps, CallListHistoryEntry } from './callListSources';
import { CRM_EDITOR_REQUIRED_MESSAGE } from '../crmAccessControl';

export const MAX_LISTS = 25;
const MAX_ENROLLMENT_PAGES = 2000;
const MAX_LEAD_PAGES = 5000;
const MAX_LEDGER_PAGES = 500;
const BATCH_GET = 100;

export class CallListError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) { super(message); }
}

export interface CallListExportRequest { sequenceId?: unknown; listIds?: unknown }

export interface CallListExportResult {
  exportId: string;
  exportedAt: string;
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

export function parseCallListRequest(body: CallListExportRequest | null | undefined): { type: 'sequence'; sequenceId: string } | { type: 'lists'; listIds: string[] } {
  const hasSequence = body?.sequenceId !== undefined && body?.sequenceId !== null && body?.sequenceId !== '';
  const hasLists = body?.listIds !== undefined && body?.listIds !== null;
  if (hasSequence === hasLists) throw new CallListError(400, 'invalid_request', 'Send either sequenceId or listIds (one of them, not both).');
  if (hasSequence) {
    const id = plainId(body!.sequenceId);
    if (!id) throw new CallListError(400, 'invalid_request', 'sequenceId must be a sequence id.');
    return { type: 'sequence', sequenceId: id };
  }
  if (!Array.isArray(body!.listIds) || body!.listIds.length === 0) throw new CallListError(400, 'invalid_request', 'listIds must be a non-empty list of lead list ids.');
  const ids = body!.listIds.map(plainId);
  if (ids.some((id) => !id)) throw new CallListError(400, 'invalid_request', 'Every entry of listIds must be a lead list id.');
  const unique = [...new Set(ids as string[])];
  if (unique.length > MAX_LISTS) throw new CallListError(400, 'invalid_request', `At most ${MAX_LISTS} lists can be exported at once.`);
  return { type: 'lists', listIds: unique };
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

  if (request.type === 'sequence') {
    const sequence = await deps.getSequence(request.sequenceId);
    if (!sequence) throw new CallListError(404, 'not_found', 'Sequence not found');
    if (sequence.userId !== callerId) throw new CallListError(403, 'forbidden', 'Forbidden');
    source = { type: 'sequence', sequenceId: request.sequenceId, name: String(sequence.name ?? '') };
    baseName = String(sequence.name ?? 'sequence');

    // Only the ids are kept of each enrollment here; the full rows are read again with the owner's enrollments below.
    const byList = new Map<string, Array<{ leadId: string; leadEmail: string }>>();
    let count = 0;
    await eachPage((start) => deps.pageSequenceEnrollments(request.sequenceId, start), MAX_ENROLLMENT_PAGES, (items) => {
      for (const e of items) {
        const listId = String(e?.listId ?? '');
        const refs = byList.get(listId) ?? [];
        refs.push({ leadId: String(e?.leadId ?? ''), leadEmail: String(e?.leadEmail ?? '') });
        byList.set(listId, refs);
        if (++count > MAX_PEOPLE * 4) throw tooMany(); // re-enrolments make rows exceed people; this bounds memory before merging
      }
    }, 'the sequence enrollments');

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
    throw new CallListError(503, 'status_unverified', 'Nothing was exported: we could not check who replied or asked us to stop. Try again in a minute.');
  }
  for (const p of book.all()) {
    const stop = stops.get(emailKey(p.email));
    if (stop) {
      const at = Date.parse(String(stop.at ?? ''));
      p.stop = { at: Number.isFinite(at) ? at : undefined, kind: stop.kind };
    }
  }

  if (skipped.noAccess > 0) {
    notes.push(`${skipped.noAccess} enrolled contact${skipped.noAccess === 1 ? ' is' : 's are'} in lists you can no longer edit, so ${skipped.noAccess === 1 ? 'it was' : 'they were'} left out.`);
  }

  const files = buildCsvFiles(book.all());
  const now = deps.now();
  const exportedAt = new Date(now).toISOString();
  const exportId = `${now}-${deps.randomId()}`;
  const stamp = exportedAt.replace(/[:.]/g, '-');
  const folder = `users/${callerId}/exports/call-lists/${exportId}`;
  const base = safeBase(baseName);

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
    exportId, exportedAt, exportedBy: callerId, source: source!, callListCount: files.callListRows, doNotContactCount: files.doNotContactRows, files: written,
  };
  try {
    await deps.saveHistory(entry);
  } catch (err) {
    console.warn('[callListExport] history not saved:', (err as Error)?.name ?? 'error');
    notes.push('This export will not appear under previous exports (it could not be recorded); download it now.');
  }

  return {
    exportId, exportedAt, source: source!, callListCount: files.callListRows, doNotContactCount: files.doNotContactRows,
    byStatus: files.byCategory, skipped, notes,
    files: await Promise.all(written.map(async (f) => ({ kind: f.kind, filename: f.filename, rows: f.rows, downloadUrl: await deps.downloadLink(callerId, f.key, f.filename) }))),
  };
}

/** The caller's own recent exports, newest first, optionally only those of one sequence or one list, with fresh download links. */
export async function listCallListExports(callerId: string, filter: { sequenceId?: string; listId?: string }, deps: CallListDeps) {
  const entries = (await deps.listHistory(callerId)).filter((e) => e.exportedBy === callerId).filter((e) => {
    if (filter.sequenceId) return e.source?.type === 'sequence' && e.source.sequenceId === filter.sequenceId;
    if (filter.listId) return e.source?.type === 'lists' && Array.isArray(e.source.listIds) && e.source.listIds.includes(filter.listId);
    return true;
  }).slice(0, HISTORY_LIMIT);
  return Promise.all(entries.map(async (e) => ({
    exportId: e.exportId, exportedAt: e.exportedAt, source: e.source, callListCount: e.callListCount, doNotContactCount: e.doNotContactCount,
    files: await Promise.all((e.files ?? []).map(async (f) => ({
      kind: f.kind, filename: f.filename, rows: f.rows,
      // The key was written by this server under the caller's own folder; the storage policy is asked again anyway.
      downloadUrl: typeof f.key === 'string' && f.key.startsWith(`users/${callerId}/exports/call-lists/`) ? await deps.downloadLink(callerId, f.key, f.filename) : null,
    }))),
  })));
}
