jest.mock('../db', () => ({ crmDb: { getLeadById: jest.fn(), getLeadListById: jest.fn(), canOrgMemberAccessList: jest.fn(), getLeadListsByUserId: jest.fn(), getLeadByEmail: jest.fn(), updateLead: jest.fn() } }));
import { crmDb } from '../db';
import { suppressBouncedAddress } from '../bounceSuppression';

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
