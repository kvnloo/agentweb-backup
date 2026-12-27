/** ENG-3866: search_leads answered "Found 0" for an operator it doesn't know, so an agent reported that no such leads exist. */
jest.mock('../services/db', () => ({ crmDb: { getLeadListById: jest.fn(), getLeadsByListId: jest.fn(), canOrgMemberAccessList: jest.fn() } }));

import { searchLeads } from '../emma/impl/leads';
import { crmDb } from '../services/db';

const db = crmDb as jest.Mocked<typeof crmDb>;
const search = (filters: unknown, limit?: unknown) => searchLeads('list-A', filters as any, 'user-1', limit as any);

beforeEach(() => {
  jest.clearAllMocks();
  (db.canOrgMemberAccessList as jest.Mock).mockResolvedValue(true);
  db.getLeadListById.mockImplementation(async (id: string) => ({ listId: id, userId: 'user-1', name: id }) as any);
  db.getLeadsByListId.mockImplementation(async (id: string) => {
    const all = Array.from({ length: 150 }, (_, i) => ({ leadId: `${id}-${i}`, listId: id, email: `u${i}@x.com`, company: i < 3 ? 'Acme' : 'Other', customFields: {} }));
    return { items: all, lastEvaluatedKey: null } as any;
  });
});

it.each(['eq', 'is', 'EQUALS', '', undefined, null, 7])('refuses the operator %p and names the ones that exist', async (operator) => {
  const result = await search([{ field: 'company', operator: 'equals', value: 'Acme' }, { field: 'email', operator, value: 'x' }]);
  expect(result.success).toBe(false);
  expect(result.error).toContain('filters[1].operator must be one of equals, contains,');
  expect(result.leads).toBeUndefined();
  expect(db.getLeadsByListId).not.toHaveBeenCalled();
});

it.each([[{ company: 'Acme' }], ['company = Acme'], [[null]], [[{ operator: 'equals', value: 'Acme' }]]])(
  'refuses filters it cannot use: %j', async (filters) => {
    expect((await search(filters)).success).toBe(false);
    expect(db.getLeadsByListId).not.toHaveBeenCalled();
  });

it.each([
  ['equals', 'acme', 3], ['not_equals', 'Other', 3], ['contains', 'cm', 3], ['starts_with', 'Ac', 3], ['ilike', 'a%', 3], ['less_than', 'B', 3],
  ['greater_than', 'B', 100], ['is_empty', undefined, 0], ['is_not_empty', undefined, 100], ['in', ['Acme'], 3], ['not_in', ['Other'], 3],
])('%s still works', async (operator, value, count) => {
  const result = await search([{ field: 'company', operator, value }], 100);
  expect(result.success).toBe(true);
  expect(result.matchCount).toBe(count);
});

it.each([undefined, null, []])('without filters (%j) it still pages through the list', async (filters) => {
  expect((await search(filters)).matchCount).toBe(20);
});

it.each([['abc', 20], [undefined, 20], ['5', 5], [1000, 100], [-3, 1]])('limit %p returns %i leads', async (limit, count) => {
  expect((await search([], limit)).leads).toHaveLength(count);
});
