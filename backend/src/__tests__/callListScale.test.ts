/**
 * Call list export at the cap (25,000 people): the account-wide do-not-contact check (the real contactGuard.leadAddressVerdicts, 16 lookups at a time)
 * runs once per address, and the whole export finishes. The index lookup is a stand-in with a fixed delay, so the time measured here is the export's own
 * cost plus rounds x delay; the projection for a real index read is printed and bounded against the load balancer's 600 s idle timeout.
 */
const LOOKUP_DELAY_MS = 2;
let inFlight = 0;
let maxInFlight = 0;
let lookups = 0;
const mockFind = jest.fn(async (address: string) => {
  lookups++;
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise((r) => setTimeout(r, LOOKUP_DELAY_MS));
  inFlight--;
  const n = Number(address.replace(/^p(\d+)@.*$/, '$1'));
  // Every 100th person opted out in a list that is not exported; every 250th bounced there.
  if (n % 100 === 0) return [{ listId: 'OTHER', leadId: `o${n}`, email: address, contactStatus: 'unsubscribed', contactStatusReason: 'opted-out' }];
  if (n % 250 === 1) return [{ listId: 'OTHER', leadId: `o${n}`, email: address, contactStatus: 'do-not-contact', contactStatusReason: 'bounced' }];
  return [{ listId: 'L1', leadId: `p${n}`, email: address }];
});
jest.mock('../services/db', () => ({
  crmDb: {
    findAllLeadsByEmail: (a: string) => mockFind(a),
    getLeadListOwners: async (ids: string[]) => new Map(ids.map((id) => [id, 'u-caller'])),
  },
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'u-caller' }) },
  orgDb: { getOrgMembers: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../services/crmAccessControl', () => ({ CRM_EDITOR_REQUIRED_MESSAGE: 'editor required' }));

import { leadAddressVerdicts } from '../services/contactGuard';
import { runCallListExport } from '../services/callListExport/callListExportService';
import { MAX_PEOPLE } from '../services/callListExport/callListModel';
import type { CallListDeps } from '../services/callListExport/callListSources';

jest.setTimeout(180_000);

it(`exports ${MAX_PEOPLE.toLocaleString('en-US')} people with the account-wide do-not-contact check, within the request time limit`, async () => {
  const CALLER = 'u-caller';
  const leads = Array.from({ length: MAX_PEOPLE }, (_, i) => ({
    listId: 'L1', leadId: `p${i}`, email: `p${i}@acme.io`, firstName: `P${i}`, lastName: 'X', company: 'Acme', phone: '+1 415 555 0100',
  }));
  let callList = '';
  let dnc = '';
  let verdictMs = 0;
  const deps: CallListDeps = {
    getSequence: async () => null,
    listSequences: async () => [],
    pageSequenceEnrollments: async () => ({ items: [] }),
    pageOwnerEnrollments: async () => ({ items: [] }),
    getLeadList: async (id) => (id === 'L1' ? { listId: 'L1', userId: CALLER, name: 'Everyone' } : null),
    canEditList: async () => true,
    pageListLeads: async (_id, start) => {
      const from = typeof start === 'number' ? start : 0;
      return { items: leads.slice(from, from + 200), next: from + 200 < leads.length ? from + 200 : undefined };
    },
    batchGetLeads: async () => [],
    getUserOrgId: async () => undefined,
    pageSentMessages: async () => ({ items: [] }),
    activeStops: async () => new Map(),
    addressVerdicts: async (userIds, emails) => {
      const t = Date.now();
      const out = await leadAddressVerdicts(userIds, emails);
      verdictMs = Date.now() - t;
      return out;
    },
    scheduleExpiry: async () => undefined,
    fileKey: (folder, filename) => `${folder}/${filename}`,
    claimExport: async () => async () => undefined,
    upload: async (content, filename, folder) => {
      if (filename.includes('do_not_contact')) dnc = content.toString('utf-8'); else callList = content.toString('utf-8');
      return `${folder}/${filename}`;
    },
    downloadLink: async () => 'https://signed.example/x',
    saveHistory: async () => undefined,
    listHistory: async () => [],
    now: () => Date.parse('2026-12-22T10:00:00.000Z'),
    randomId: () => 'ab12',
  };

  const started = Date.now();
  const res = await runCallListExport(CALLER, { listIds: ['L1'], timeZone: 'America/New_York' }, deps);
  const totalMs = Date.now() - started;

  const rounds = Math.ceil(MAX_PEOPLE / 16);
  expect(lookups).toBe(MAX_PEOPLE);
  expect(maxInFlight).toBeLessThanOrEqual(16);
  expect(res.doNotContactCount).toBe(MAX_PEOPLE / 100);
  expect(res.callListCount).toBe(MAX_PEOPLE - MAX_PEOPLE / 100);
  expect(dnc).toContain('p100@acme.io');
  expect(callList).not.toContain('"p100@acme.io"');
  expect(callList).toContain('"p1@acme.io"');
  expect(res.byStatus.bounced).toBe(100);

  // The export's own cost, without the stand-in's delay, plus a real index read per round. 25 ms is a slow GSI query with its list-owner read.
  const ownMs = Math.max(0, totalMs - rounds * LOOKUP_DELAY_MS);
  const projectedSeconds = (ownMs + rounds * 25) / 1000;
  // eslint-disable-next-line no-console
  console.log(`[call list scale] ${MAX_PEOPLE} people: total ${totalMs} ms, do-not-contact check ${verdictMs} ms over ${rounds} rounds of 16; `
    + `own cost ${ownMs} ms; projected with 25 ms lookups: ${projectedSeconds.toFixed(1)} s (load balancer idle timeout 600 s)`);
  expect(projectedSeconds).toBeLessThan(300);
});
