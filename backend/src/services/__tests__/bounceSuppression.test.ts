jest.mock('../db', () => ({ crmDb: { getLeadListsByUserId: jest.fn(), getLeadByEmail: jest.fn(), updateLead: jest.fn() } }));
import { crmDb } from '../db';
import { suppressBouncedAddress } from '../bounceSuppression';

const db = crmDb as jest.Mocked<typeof crmDb>;

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('suppressBouncedAddress', () => {
  it('marks the lead in every list of the owner, skipping one that is already do-not-contact', async () => {
    (db.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'a' }, { listId: 'b' }, { listId: 'c' }]);
    (db.getLeadByEmail as jest.Mock).mockImplementation(async (listId: string) => (listId === 'c' ? null : listId === 'b' ? { leadId: 'lb', contactStatus: 'do-not-contact' } : { leadId: 'la' }));
    const r = await suppressBouncedAddress('u1', ' Pat@Example.com ', 'why');
    expect(r).toEqual({ flagged: 1, failed: 0 });
    expect(db.getLeadByEmail).toHaveBeenCalledWith('a', 'pat@example.com');
    expect(db.updateLead).toHaveBeenCalledTimes(1);
    expect(db.updateLead).toHaveBeenCalledWith('a', 'la', expect.objectContaining({ contactStatus: 'do-not-contact', contactStatusReason: 'bounced', contactStatusNote: 'why', unsubscribedFromGroupEmail: true }));
  });

  it('keeps going when one list fails and reports it', async () => {
    (db.getLeadListsByUserId as jest.Mock).mockResolvedValue([{ listId: 'a' }, { listId: 'b' }]);
    (db.getLeadByEmail as jest.Mock).mockImplementation(async (listId: string) => ({ leadId: `l${listId}` }));
    (db.updateLead as jest.Mock).mockRejectedValueOnce(new Error('throttled')).mockResolvedValue(undefined);
    expect(await suppressBouncedAddress('u1', 'pat@example.com', 'n')).toEqual({ flagged: 1, failed: 1 });
  });

  it.each([['', 'u1'], ['https://www.linkedin.com/in/pat', 'u1'], ['pat@example.com', '']])('ignores %j for owner %j (nothing to look up)', async (address, owner) => {
    expect(await suppressBouncedAddress(owner, address, 'n')).toEqual({ flagged: 0, failed: 0 });
    expect(db.getLeadListsByUserId).not.toHaveBeenCalled();
  });
});
