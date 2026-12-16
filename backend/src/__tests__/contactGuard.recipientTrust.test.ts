/** ENG-3401 — what the CRM knows about whether each recipient can receive mail, for addresses that are leads of ours only. */
const mockFind = jest.fn();
const mockListById = jest.fn();
jest.mock('../services/db', () => ({
  crmDb: { findAllLeadsByEmail: (...a: any[]) => mockFind(...a), getLeadListById: (...a: any[]) => mockListById(...a) },
  userDb: { getUserById: jest.fn().mockResolvedValue({ userId: 'u1' }) },
  orgDb: { getOrgMembers: jest.fn().mockResolvedValue([]) },
}));

import { recipientTrust } from '../services/contactGuard';

const lead = (over: Record<string, unknown>) => ({ leadId: 'l', listId: 'list-1', userId: 'u1', ...over });
const valid = (status: string) => ({ customFields: { email_validation: { status } } });

beforeEach(() => { mockFind.mockReset(); mockListById.mockReset(); });

describe('recipientTrust', () => {
  it('reports each address that is a lead of ours, by what validation found', async () => {
    mockFind.mockImplementation(async (a: string) => ({
      'a@x.com': [lead(valid('deliverable'))], 'b@x.com': [lead({})], 'c@x.com': [lead(valid('undeliverable'))], 'd@x.com': [lead(valid('risky'))],
    } as any)[a] ?? []);
    expect(await recipientTrust(['u1'], 'a@x.com, b@x.com', 'c@x.com', ['d@x.com'] as any, 'stranger@x.com')).toEqual([
      { address: 'a@x.com', trust: 'deliverable' }, { address: 'b@x.com', trust: 'unvalidated' },
      { address: 'c@x.com', trust: 'undeliverable' }, { address: 'd@x.com', trust: 'risky' },
    ]);
  });

  it('leaves out an address that is only another customer\'s lead', async () => {
    mockFind.mockResolvedValue([lead({ userId: 'someone-else', ...valid('undeliverable') })]);
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([]);
  });

  it('a lead with no owner recorded is resolved through its list', async () => {
    mockFind.mockResolvedValue([{ leadId: 'l', listId: 'list-9', ...valid('deliverable') }]);
    mockListById.mockResolvedValue({ userId: 'u1' });
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([{ address: 'a@x.com', trust: 'deliverable' }]);
  });

  it('one undeliverable copy of an address holds for the address', async () => {
    mockFind.mockResolvedValue([lead(valid('deliverable')), lead({ listId: 'list-2', ...valid('undeliverable') })]);
    expect(await recipientTrust(['u1'], 'a@x.com')).toEqual([{ address: 'a@x.com', trust: 'undeliverable' }]);
  });

  it('does not guess: an address shared by so many contacts that ours may be missing throws', async () => {
    mockFind.mockResolvedValue(new Array(200).fill(lead({})));
    await expect(recipientTrust(['u1'], 'a@x.com')).rejects.toThrow('too many contacts share this address');
  });

  it('does not guess: a recipient too long to read throws', async () => {
    await expect(recipientTrust(['u1'], 'x'.repeat(700))).rejects.toThrow('too long');
  });

  it('names nothing when there is no recipient', async () => {
    expect(await recipientTrust(['u1'], undefined, '')).toEqual([]);
    expect(mockFind).not.toHaveBeenCalled();
  });

  it('refuses a recipient with a line break in it (it would add headers the check never sees)', async () => {
    await expect(recipientTrust(['u1'], 'Me <me@ours.com>\r\nBcc: dead@lead.com')).rejects.toThrow('could not be read');
    await expect(recipientTrust(['u1'], ['ok@x.com', 'a@b.com\nBcc: c@d.com'])).rejects.toThrow('could not be read');
  });

  it('refuses a piece that yields no address (a quoted local part the parser cannot read)', async () => {
    await expect(recipientTrust(['u1'], '"dead"@lead.com')).rejects.toThrow('could not be read');
    await expect(recipientTrust(['u1'], 'just a name')).rejects.toThrow('could not be read');
  });
});
