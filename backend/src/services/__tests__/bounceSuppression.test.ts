jest.mock('../db', () => ({ crmDb: { getLeadById: jest.fn(), getLeadListById: jest.fn(), canOrgMemberAccessList: jest.fn(), getLeadListsByUserId: jest.fn(), getLeadByEmail: jest.fn(), updateLead: jest.fn() } }));
jest.mock('../contactGuard', () => ({ ourLeadRowsFor: jest.fn() }));
import { crmDb } from '../db';
import { ourLeadRowsFor } from '../contactGuard';
import { suppressAddress, suppressBouncedAddress } from '../bounceSuppression';

const db = crmDb as jest.Mocked<typeof crmDb>;
const m = (f: unknown) => f as jest.Mock;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('suppressBouncedAddress', () => {
  it('marks the lead in every list of the owner, skipping one that is already do-not-contact', async () => {
    m(db.getLeadListsByUserId).mockResolvedValue([{ listId: 'a' }, { listId: 'b' }, { listId: 'c' }]);
    m(db.getLeadByEmail).mockImplementation(async (listId: string) => (listId === 'c' ? null : listId === 'b' ? { leadId: 'lb', contactStatus: 'do-not-contact' } : { leadId: 'la' }));
    const r = await suppressBouncedAddress({ userId: 'u1' }, ' Pat@Example.com ', 'why');
    expect(r).toEqual({ flagged: 1, failed: 0 });
    expect(db.getLeadByEmail).toHaveBeenCalledWith('a', 'pat@example.com');
    expect(db.updateLead).toHaveBeenCalledTimes(1);
    expect(db.updateLead).toHaveBeenCalledWith('a', 'la', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusNote: 'why', unsubscribedFromGroupEmail: true }));
  });

  it('marks the enrolled row first (only when it carries the address) and does not mark it twice', async () => {
    m(db.getLeadById).mockResolvedValue({ leadId: 'l1', email: 'Pat@Example.com' });
    m(db.getLeadListById).mockResolvedValue({ listId: 'a', userId: 'u1' });
    m(db.getLeadListsByUserId).mockResolvedValue([{ listId: 'a' }]);
    m(db.getLeadByEmail).mockResolvedValue({ leadId: 'l1', email: 'pat@example.com' });
    const r = await suppressBouncedAddress({ userId: 'u1', listId: 'a', leadId: 'l1' }, 'pat@example.com', 'n');
    expect(r).toEqual({ flagged: 1, failed: 0 });
    expect(db.updateLead).toHaveBeenCalledTimes(1);
  });

  it('does not mark an enrolled row whose address is not the bounced one', async () => {
    m(db.getLeadById).mockResolvedValue({ leadId: 'l1', email: 'other@example.com' });
    m(db.getLeadListById).mockResolvedValue({ listId: 'a', userId: 'u1' });
    m(db.getLeadListsByUserId).mockResolvedValue([]);
    expect(await suppressBouncedAddress({ userId: 'u1', listId: 'a', leadId: 'l1' }, 'pat@example.com', 'n')).toEqual({ flagged: 0, failed: 0 });
    expect(db.updateLead).not.toHaveBeenCalled();
  });

  it('also sweeps the lists of the owner of the enrolled list (a teammate\'s shared list), each list once', async () => {
    m(db.getLeadListById).mockResolvedValue({ listId: 'shared', userId: 'u2' });
    m(db.canOrgMemberAccessList).mockResolvedValue(true);
    m(db.getLeadListsByUserId).mockImplementation(async (owner: string) => (owner === 'u1' ? [{ listId: 'a' }] : [{ listId: 'shared' }, { listId: 'a' }]));
    m(db.getLeadByEmail).mockImplementation(async (listId: string) => ({ leadId: `l-${listId}` }));
    const r = await suppressBouncedAddress({ userId: 'u1', listId: 'shared', leadId: 'x' }, 'pat@example.com', 'n');
    expect(r.flagged).toBe(2);
    expect(db.getLeadListsByUserId).toHaveBeenCalledWith('u2');
    expect(db.getLeadByEmail).toHaveBeenCalledTimes(2); // 'a' once even though both owners list it
  });

  it('a list the sequence owner can no longer access (sharing or membership ended) is neither swept nor marked', async () => {
    m(db.getLeadListById).mockResolvedValue({ listId: 'shared', userId: 'u2' });
    m(db.canOrgMemberAccessList).mockResolvedValue(false);
    m(db.getLeadById).mockResolvedValue({ leadId: 'x', email: 'pat@example.com' });
    m(db.getLeadListsByUserId).mockResolvedValue([{ listId: 'a' }]);
    m(db.getLeadByEmail).mockResolvedValue(null);
    const r = await suppressBouncedAddress({ userId: 'u1', listId: 'shared', leadId: 'x' }, 'pat@example.com', 'n');
    expect(r).toEqual({ flagged: 0, failed: 0 });
    expect(db.getLeadListsByUserId).toHaveBeenCalledTimes(1);
    expect(db.getLeadListsByUserId).toHaveBeenCalledWith('u1');
    expect(db.updateLead).not.toHaveBeenCalled();
  });

  it('keeps going when one step fails and reports it', async () => {
    m(db.getLeadListsByUserId).mockResolvedValue([{ listId: 'a' }, { listId: 'b' }]);
    m(db.getLeadByEmail).mockImplementation(async (listId: string) => ({ leadId: `l${listId}` }));
    m(db.updateLead).mockRejectedValueOnce(new Error('throttled')).mockResolvedValue(undefined);
    expect(await suppressBouncedAddress({ userId: 'u1' }, 'pat@example.com', 'n')).toEqual({ flagged: 1, failed: 1 });
  });

  it.each([['', 'u1'], ['https://www.linkedin.com/in/pat', 'u1'], ['pat@example.com', '']])('ignores %j for owner %j (nothing to look up)', async (address, owner) => {
    expect(await suppressBouncedAddress({ userId: owner }, address, 'n')).toEqual({ flagged: 0, failed: 0 });
    expect(db.getLeadListsByUserId).not.toHaveBeenCalled();
  });
});

describe('suppressAddress for an opt-out', () => {
  const rows = ourLeadRowsFor as jest.Mock;
  const ASKED = '2026-12-17T10:00:00.000Z';
  const optOut = () => suppressAddress({ userId: 'u1' }, 'Pat@Example.com', { reason: 'opted-out', note: 'asked', askedAt: ASKED });
  const store = (table: Record<string, any>) => m(db.getLeadById).mockImplementation(async (listId: string, leadId: string) => table[`${listId}|${leadId}`] ?? null);
  beforeEach(() => {
    m(db.getLeadListsByUserId).mockResolvedValue([{ listId: 'a' }]);
    m(db.getLeadByEmail).mockResolvedValue({ listId: 'a', leadId: 'l1', email: 'pat@example.com' });
  });

  it('marks every row of ours with the reason opted-out: the own list, a second row in it and a teammate\'s list, each once', async () => {
    rows.mockResolvedValue([{ listId: 'a', leadId: 'l1' }, { listId: 'a', leadId: 'l2' }, { listId: 'team', leadId: 'l3' }]);
    store({ 'a|l2': { email: 'pat@example.com' }, 'team|l3': { email: 'Pat@example.com' } });
    expect(await optOut()).toEqual({ flagged: 3, failed: 0 });
    expect(rows).toHaveBeenCalledWith(['u1'], 'pat@example.com');
    expect(m(db.updateLead).mock.calls.map((c) => `${c[0]}|${c[1]}`)).toEqual(['a|l1', 'a|l2', 'team|l3']);
    for (const c of m(db.updateLead).mock.calls) expect(c[2]).toMatchObject({ contactStatus: 'do-not-contact', contactStatusReason: 'opted-out', contactStatusNote: 'asked', contactStatusUpdatedBy: 'system', unsubscribedFromGroupEmail: true });
  });

  it('leaves alone a row that is gone (it would be created again), has another address now, or is marked already', async () => {
    m(db.getLeadByEmail).mockResolvedValue(null);
    rows.mockResolvedValue([{ listId: 'b', leadId: 'gone' }, { listId: 'b', leadId: 'moved' }, { listId: 'b', leadId: 'dnc' }]);
    store({ 'b|moved': { email: 'new@example.com' }, 'b|dnc': { email: 'pat@example.com', contactStatus: 'unsubscribed' } });
    expect(await optOut()).toEqual({ flagged: 0, failed: 0 });
    expect(db.updateLead).not.toHaveBeenCalled();
  });

  it('a row made active again after the person asked stays active; one that was active before is marked', async () => {
    rows.mockResolvedValue([]);
    m(db.getLeadByEmail).mockResolvedValue({ leadId: 'l1', contactStatus: 'active', contactStatusUpdatedAt: '2026-12-17T11:00:00.000Z' });
    expect(await optOut()).toEqual({ flagged: 0, failed: 0 });
    m(db.getLeadByEmail).mockResolvedValue({ leadId: 'l1', contactStatus: 'active', contactStatusUpdatedAt: '2026-12-16T11:00:00.000Z' });
    expect(await optOut()).toEqual({ flagged: 1, failed: 0 });
  });

  it('a lookup that cannot be trusted (the row cap) counts as failed, and the own list is marked all the same', async () => {
    rows.mockRejectedValue(new Error('Too many contacts share this address to find ours'));
    expect(await optOut()).toEqual({ flagged: 1, failed: 1 });
  });

  it('a bounce never looks at the organisation\'s rows (as before)', async () => {
    expect(await suppressBouncedAddress({ userId: 'u1' }, 'pat@example.com', 'n')).toEqual({ flagged: 1, failed: 0 });
    expect(rows).not.toHaveBeenCalled();
  });
});
